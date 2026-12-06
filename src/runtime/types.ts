import type { McpSpec } from "../manifest/types.ts";

export interface Capabilities {
  executable: string | null;
  version: string | null;
  interactive: boolean;
  headless: boolean;
  mcpStdio: boolean;
  mcpHttp: boolean;
}

export interface SessionSpec {
  id: string;
  cwd: string;
  model: string;
  /** Fully composed prompt (package instructions, project note, user input). */
  prompt: string;
  /** Package instructions only (for system-prompt style delivery when supported). */
  instructions: string;
  /** User-supplied prompt/input only, may be empty. */
  userInput: string;
  /** Materialized skill directories inside tempDir. */
  skillDirs: string[];
  mcp: McpSpec[];
  env: Record<string, string>;
  tempDir: string;
  timeoutMs: number | null;
}

export interface LaunchPlan {
  executable: string;
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  stdinText?: string;
}

export interface RunResult {
  status: "success" | "failed" | "cancelled" | "timeout";
  exitCode: number | null;
  text: string;
  messages: string[];
  stderrText: string;
}

export interface RuntimeAdapter {
  readonly engine: string;
  probe(): Promise<Capabilities>;
  /** Optional pre-launch model check (reject unknown ids; no silent fallback). */
  checkModel?(model: string): Promise<void>;
  prepareInteractive(spec: SessionSpec): Promise<LaunchPlan>;
  prepareHeadless(spec: SessionSpec): Promise<LaunchPlan>;
  /**
   * Convert raw headless stdout into final text + messages.
   * When the runtime reports a structured error (e.g. Claude's
   * `is_error: true` on a spend limit), return it as `error` instead of
   * passing the error wording off as agent output.
   */
  parseHeadlessOutput(stdout: string): { text: string; messages: string[]; error?: string };
}
