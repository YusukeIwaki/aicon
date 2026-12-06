export type RuntimeEngine = "codex" | "claude" | "muse";

export interface RequireSpec {
  command: string;
  /**
   * Optional free-form comment after `--`, e.g.
   * `REQUIRE mycli -- internal tool for my org: https://github.com/myorg/mycli`
   * (`-- refer <url>` is just one common phrasing; the text is kept verbatim).
   * Printed to stdout when the requirement check fails so that an AI agent
   * calling aicon can read it and recover (e.g. install the tool) on its own.
   * aicon itself only prints it; recovery is the caller's job.
   */
  hint?: string;
  line: number;
}

export type McpSpec =
  | { name: string; transport: "stdio"; argv: string[]; line: number }
  | { name: string; transport: "http"; url: string; line: number }
  /**
   * Reference to a server the runtime CLI already has configured (and, for
   * OAuth servers, logged in) under this name. aicon injects no config and
   * holds no credentials; the runtime's own entry is used as-is (#32).
   */
  | { name: string; transport: "existing"; line: number };

export interface SkillRef {
  /** Raw token as written: a package-relative path or a `github:`/`git:` ref. */
  source: string;
  kind: "local" | "git";
  line: number;
}

/** A callable child agent declared for Team runs (Phase 2, ADR-0008). */
export interface AgentRef {
  alias: string;
  /**
   * Raw source ref as written: a `github:`/`git:` ref, or a package-relative
   * path to a child package bundled inside this package.
   */
  source: string;
  kind: "local" | "git";
  line: number;
}

/** Normalized, typed form of an Agentfile (spec section 04). */
export interface AgentManifest {
  version: 1;
  engine: RuntimeEngine;
  /** Model id, or "default" to use the runtime CLI's own default. */
  model: string;
  name: string;
  description?: string;
  requires: RequireSpec[];
  env: string[];
  secrets: string[];
  skills: SkillRef[];
  mcp: McpSpec[];
  agents: AgentRef[];
  promptPath: string;
}

export interface ProjectAgent {
  alias: string;
  from: string;
  instruction?: string;
}

/** One step of a declared workflow: run one project agent (Phase 3, ADR-0009). */
export interface WorkflowStep {
  id: string;
  /** Project agent alias declared in the same aicon.yml. */
  agent: string;
  prompt?: string;
  /** Step ids that must complete first, in declaration order. */
  needs: string[];
  /** Material template; may reference {{steps.<id>.output}} (runtime, later step). */
  input?: string;
  /** Pause for human approval before this step (runtime, later step). */
  approve: boolean;
  line: number;
}

export interface WorkflowDef {
  name: string;
  steps: WorkflowStep[];
  line: number;
}

export interface ProjectManifest {
  version: 1;
  agents: ProjectAgent[];
  workflows: WorkflowDef[];
  /** Directory containing aicon.yml. */
  dir: string;
}

export interface LockSkillEntry {
  source: string;
  commit: string | null;
  digest: string;
}

export interface LockAgentEntry {
  source: string;
  commit: string | null;
  digest: string;
  skills: LockSkillEntry[];
  /** Resolved Team children in declaration order (absent in older locks). */
  agents?: LockChildEntry[];
}

/** A resolved Team child: a lock entry plus its declared alias (ADR-0008). */
export interface LockChildEntry extends LockAgentEntry {
  alias: string;
}

export interface LockFile {
  version: 1;
  agents: Record<string, LockAgentEntry>;
}
