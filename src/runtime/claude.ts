import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Capabilities, LaunchPlan, RuntimeAdapter, SessionSpec } from "./types.ts";
import { probeVersion } from "./process.ts";

/**
 * Claude Code adapter (verified against Claude Code 2.1.334 `--help`).
 * - Package instructions go to `--append-system-prompt` so user input stays
 *   a separate positional prompt.
 * - Headless: `claude -p --output-format json`; plain stdout is accepted as
 *   a fallback (used by the fake CLI in tests).
 * - MCP servers are passed via a session-scoped `--mcp-config` file.
 * - Headless only: tools of the MCP servers declared in the (trust-approved)
 *   Agentfile are allowed via `--allowedTools mcp__<name>[,...]`; without it
 *   `claude -p` can list the tools but never call them. Interactive runs keep
 *   Claude's per-call permission prompts. This is scoped to declared servers
 *   only — permission-bypass flags are never added.
 * - Skills are materialized under `<tempDir>/.claude/skills` and the temp
 *   dir is added with `--add-dir`; paths are also named in the prompt.
 */
export class ClaudeAdapter implements RuntimeAdapter {
  readonly engine = "claude";
  private readonly executable: string;

  constructor(executable?: string) {
    this.executable = executable ?? process.env["AICON_CLAUDE_BIN"] ?? "claude";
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

  private commonArgs(spec: SessionSpec): string[] {
    const args: string[] = [];
    if (spec.model !== "default") args.push("--model", spec.model);
    // "existing" servers are the runtime's own configured entries: they are
    // never written into the session config (its login must be reused).
    const injected = spec.mcp.filter((m) => m.transport !== "existing");
    if (injected.length > 0) {
      const servers: Record<string, unknown> = {};
      for (const m of injected) {
        servers[m.name] = m.transport === "stdio"
          ? { command: m.argv[0], args: m.argv.slice(1) }
          : { type: "http", url: m.url };
      }
      const path = join(spec.tempDir, "mcp-config.json");
      writeFileSync(path, JSON.stringify({ mcpServers: servers }, null, 2));
      args.push("--mcp-config", path);
    }
    if (spec.skillDirs.length > 0) args.push("--add-dir", spec.tempDir);
    return args;
  }

  async prepareInteractive(spec: SessionSpec): Promise<LaunchPlan> {
    const argv = [...this.commonArgs(spec)];
    if (spec.instructions) argv.push("--append-system-prompt", spec.instructions);
    if (spec.userInput) argv.push(spec.userInput);
    return { executable: this.executable, argv, cwd: spec.cwd, env: spec.env };
  }

  async prepareHeadless(spec: SessionSpec): Promise<LaunchPlan> {
    const argv = ["-p", "--output-format", "json", ...this.commonArgs(spec)];
    if (spec.mcp.length > 0) {
      // Trust approval already covered these exact server definitions; allow
      // their tools (and nothing else) so headless calls can actually happen.
      // `--flag=value` form: the bare flag is variadic and would swallow the
      // following prompt argument.
      argv.push(`--allowedTools=${spec.mcp.map((m) => `mcp__${m.name}`).join(",")}`);
    }
    if (spec.instructions) argv.push("--append-system-prompt", spec.instructions);
    let stdinText: string | undefined;
    const body = spec.userInput || "";
    if (body.length > 100_000) {
      stdinText = body;
    } else if (body) {
      argv.push(body);
    } else {
      argv.push("Follow your instructions and complete the task.");
    }
    return { executable: this.executable, argv, cwd: spec.cwd, env: spec.env, stdinText };
  }

  parseHeadlessOutput(stdout: string): { text: string; messages: string[]; error?: string } {
    const trimmed = stdout.trim();
    try {
      const parsed = JSON.parse(trimmed) as {
        result?: string; is_error?: boolean;
        api_error_status?: number; api_error_type?: string; api_error?: string;
      };
      if (parsed.is_error) {
        // e.g. spend limit: subtype stays "success", exit code is 1, and the
        // human-readable reason rides in `result`. It is an error, not output.
        const reason = typeof parsed.result === "string" && parsed.result
          ? parsed.result
          : `claude reported an error${parsed.api_error ? `: ${parsed.api_error}` : ""}${parsed.api_error_status ? ` (HTTP ${parsed.api_error_status})` : ""}`;
        return { text: "", messages: [], error: reason };
      }
      if (typeof parsed.result === "string") {
        return { text: parsed.result, messages: parsed.result ? [parsed.result] : [] };
      }
    } catch { /* fall through to plain text */ }
    return { text: trimmed, messages: trimmed ? [trimmed] : [] };
  }
}
