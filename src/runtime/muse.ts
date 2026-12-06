import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { AiconError, ExitCode } from "../errors.ts";
import type { Capabilities, LaunchPlan, RuntimeAdapter, SessionSpec } from "./types.ts";
import { probeVersion } from "./process.ts";

/**
 * Muse adapter (verified against Muse Code 1.4.25
 * `muse exec --help`, `muse schema`, and live `--json` runs on macOS).
 * - Interactive: `muse [--model X] [--workspace CWD] [PROMPT]` (TUI).
 * - Headless: `muse exec --json --prompt-file <file> --workspace CWD`.
 *   The JSONL stream is made of MSP records; the final answer rides in
 *   `run.terminal.*` payloads ({terminal: completed|failed|cancelled,
 *   text, reason}). Limits/quota surface as terminal "failed" with the
 *   human-readable reason (typed QuotaDetail exists at the MSP level but
 *   is not present in exec records), and the process exits 1.
 * - MCP servers are injected per run with field-wise `-c mcpServers.*`
 *   settings (whole-map assignment is refused by muse).
 * - Unknown model ids are accepted silently by muse, so the adapter
 *   checks `--list-models` before launch (no silent fallback).
 * - Approval/sandbox defaults are never weakened (--yolo etc. not passed).
 */
export class MuseAdapter implements RuntimeAdapter {
  readonly engine = "muse";
  private readonly executable: string;

  constructor(executable?: string) {
    this.executable = executable ?? process.env["AICON_MUSE_BIN"] ?? "muse";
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

  /** Reject model ids muse cannot discover, when listing is possible. */
  async checkModel(model: string): Promise<void> {
    if (model === "default") return;
    const found = Bun.which(this.executable) ?? this.executable;
    const r = spawnSync(found, ["exec", "--list-models"], { encoding: "utf8", timeout: 15_000 });
    if (r.error || r.status !== 0) return; // cannot verify; let muse decide
    const ids = (r.stdout ?? "").split("\n").map((s) => s.trim()).filter(Boolean);
    if (ids.length > 0 && !ids.includes(model)) {
      throw new AiconError(
        `model "${model}" is not available for muse (see: muse exec --list-models); refusing to fall back silently`,
        ExitCode.Runtime,
      );
    }
  }

  private commonArgs(spec: SessionSpec): string[] {
    const args: string[] = ["--workspace", spec.cwd];
    if (spec.model !== "default") args.push("--model", spec.model);
    for (const m of spec.mcp) {
      if (m.transport === "stdio") {
        args.push("-c", `mcpServers.${m.name}.command=${JSON.stringify(m.argv[0])}`);
        args.push("-c", `mcpServers.${m.name}.args=${JSON.stringify(m.argv.slice(1))}`);
      } else {
        args.push("-c", `mcpServers.${m.name}.url=${JSON.stringify(m.url)}`);
      }
    }
    return args;
  }

  async prepareInteractive(spec: SessionSpec): Promise<LaunchPlan> {
    const argv = [...this.commonArgs(spec)];
    if (spec.prompt) argv.push(spec.prompt);
    return { executable: this.executable, argv, cwd: spec.cwd, env: spec.env };
  }

  async prepareHeadless(spec: SessionSpec): Promise<LaunchPlan> {
    const promptPath = join(spec.tempDir, "prompt.md");
    writeFileSync(promptPath, spec.prompt);
    const argv = ["exec", "--json", "--prompt-file", promptPath, ...this.commonArgs(spec)];
    return { executable: this.executable, argv, cwd: spec.cwd, env: spec.env };
  }

  parseHeadlessOutput(stdout: string): { text: string; messages: string[]; error?: string } {
    const deltas: string[] = [];
    const plainLines: string[] = [];
    let terminal: { terminal?: string; text?: string; reason?: string | null } | undefined;
    for (const line of stdout.split("\n")) {
      const t = line.trim();
      if (!t.startsWith("{")) {
        if (t) plainLines.push(line);
        continue;
      }
      try {
        const rec = JSON.parse(t) as {
          payload_type?: string;
          payload?: { kind?: string; text?: string; terminal?: string; reason?: string | null };
        };
        const p = rec.payload;
        if (!p) continue;
        if (p.kind === "run_terminal") terminal = p;
        else if (rec.payload_type === "run.output.delta" && typeof p.text === "string") deltas.push(p.text);
      } catch {
        plainLines.push(line);
      }
    }
    if (terminal) {
      const text = typeof terminal.text === "string" ? terminal.text : "";
      if (terminal.terminal === "completed") {
        const finalText = text || deltas.join("");
        return { text: finalText, messages: finalText ? [finalText] : [] };
      }
      // failed / cancelled / future terminal kinds: the reason is an error,
      // never a result (quota and spend limits land here).
      const reason = (typeof terminal.reason === "string" && terminal.reason) || text
        || `muse run ended with terminal "${terminal.terminal ?? "unknown"}"`;
      return { text: "", messages: [], error: reason };
    }
    if (deltas.length > 0) {
      const text = deltas.join("");
      return { text, messages: text ? [text] : [] };
    }
    const text = plainLines.join("\n").trim();
    return { text, messages: text ? [text] : [] };
  }
}
