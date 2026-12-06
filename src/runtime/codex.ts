import type { Capabilities, LaunchPlan, RuntimeAdapter, SessionSpec } from "./types.ts";
import { probeVersion } from "./process.ts";

/**
 * Codex adapter (verified against codex-cli 0.172.0 `--help`).
 * - Interactive: `codex [PROMPT]` with inherited stdio.
 * - Headless: `codex exec --json [PROMPT]`; the JSONL event stream is
 *   normalized to agent messages. Plain stdout is accepted as a fallback
 *   (used by the fake CLI in tests).
 * - MCP servers are passed with `-c mcp_servers.<name>.*` overrides.
 * - No approval/sandbox weakening flags are ever added.
 */
export class CodexAdapter implements RuntimeAdapter {
  readonly engine = "codex";
  private readonly executable: string;

  constructor(executable?: string) {
    this.executable = executable ?? process.env["AICON_CODEX_BIN"] ?? "codex";
  }

  async probe(): Promise<Capabilities> {
    const version = probeVersion(this.executable);
    return {
      executable: version ? (Bun.which(this.executable) ?? this.executable) : null,
      version,
      interactive: true,
      headless: true,
      mcpStdio: true,
      mcpHttp: true,
    };
  }

  private mcpArgs(spec: SessionSpec): string[] {
    const args: string[] = [];
    for (const m of spec.mcp) {
      if (m.transport === "existing") continue; // the runtime's own entry is used
      if (m.transport === "stdio") {
        args.push("-c", `mcp_servers.${m.name}.command=${JSON.stringify(m.argv[0])}`);
        if (m.argv.length > 1) {
          args.push("-c", `mcp_servers.${m.name}.args=${JSON.stringify(m.argv.slice(1))}`);
        }
      } else {
        args.push("-c", `mcp_servers.${m.name}.url=${JSON.stringify(m.url)}`);
      }
    }
    return args;
  }

  private modelArgs(spec: SessionSpec): string[] {
    return spec.model === "default" ? [] : ["-m", spec.model];
  }

  async prepareInteractive(spec: SessionSpec): Promise<LaunchPlan> {
    const argv = [...this.modelArgs(spec), ...this.mcpArgs(spec)];
    if (spec.prompt) argv.push(spec.prompt);
    return { executable: this.executable, argv, cwd: spec.cwd, env: spec.env };
  }

  async prepareHeadless(spec: SessionSpec): Promise<LaunchPlan> {
    const argv = ["exec", "--json", ...this.modelArgs(spec), ...this.mcpArgs(spec)];
    let stdinText: string | undefined;
    if (spec.prompt.length > 100_000) {
      argv.push("-");
      stdinText = spec.prompt;
    } else if (spec.prompt) {
      argv.push(spec.prompt);
    }
    return { executable: this.executable, argv, cwd: spec.cwd, env: spec.env, stdinText };
  }

  parseHeadlessOutput(stdout: string): { text: string; messages: string[]; error?: string } {
    const messages: string[] = [];
    const plainLines: string[] = [];
    // Codex emits "error" events for retryable stream errors too (the
    // app-server marks them will_retry, but the exec JSONL schema drops
    // that flag), so an error event alone is not conclusive. Keep it as a
    // candidate: turn.failed confirms it, turn.completed discards it.
    let candidateError: string | undefined;
    let failedError: string | undefined;
    let sawTurnCompleted = false;
    for (const line of stdout.split("\n")) {
      const t = line.trim();
      if (!t.startsWith("{")) {
        if (t) plainLines.push(line);
        continue;
      }
      try {
        const ev = JSON.parse(t) as {
          type?: string; message?: string;
          item?: { type?: string; text?: string };
          error?: { message?: string };
        };
        if (ev.type === "error" && typeof ev.message === "string") candidateError = ev.message;
        if (ev.type === "turn.completed") sawTurnCompleted = true;
        if (ev.type === "turn.failed") {
          failedError = typeof ev.error?.message === "string" ? ev.error.message : (candidateError ?? "turn failed");
        }
        if (ev.item?.type === "agent_message" && typeof ev.item.text === "string") {
          messages.push(ev.item.text);
        }
        // Structured event line: never surface raw JSON as result text
        // (e.g. a partial stream after a timeout kill).
      } catch {
        plainLines.push(line);
      }
    }
    const error = failedError ?? (sawTurnCompleted ? undefined : candidateError);
    if (messages.length > 0) return { text: messages[messages.length - 1]!, messages, error };
    const text = plainLines.join("\n").trim();
    return { text, messages: text ? [text] : [], error };
  }
}
