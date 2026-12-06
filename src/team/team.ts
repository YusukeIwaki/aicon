import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentManifest, LockChildEntry, McpSpec } from "../manifest/types.ts";
import { withFileLock, type ResolvedAgent } from "../package/store.ts";
import type { EventSink } from "../events/events.ts";

/** Fixed Team budget defaults (ADR-0008: no declaration surface in v1). */
export const MAX_TEAM_CALLS = 16;
export const MAX_TEAM_OUTPUT_BYTES = 256 * 1024;

/** Reserved MCP server name for aicon's own Team server. */
export const TEAM_MCP_NAME = "aicon";

/** aicon's own operational env, carried into the Team server via its config. */
const AICON_ENV_PASSTHROUGH = [
  "AICON_HOME", "AICON_CODEX_BIN", "AICON_CLAUDE_BIN", "AICON_MUSE_BIN", "AICON_MUSE_TRUST_FILE",
] as const;

/** On-disk config for one session's Team MCP server (session temp dir). */
export interface TeamServerConfig {
  version: 1;
  /** Session that owns this server (the calling parent session). */
  sessionId: string;
  rootSessionId: string;
  /** Depth of the parent session (root = 0); children run at depth + 1. */
  depth: number;
  cwd: string;
  deadlineEpochMs: number | null;
  budgetFile: string;
  eventsFile: string;
  children: LockChildEntry[];
  env: Record<string, string>;
}

/** Where a session's Team run keeps its shared files (root temp dir). */
export interface TeamRunFiles {
  budgetFile: string;
  eventsFile: string;
  deadlineEpochMs: number | null;
}

/**
 * Argv that re-invokes this aicon binary/script. Under `bun src/cli.ts` the
 * entry script path is needed; in the compiled binary the executable is
 * aicon itself and `Bun.main` points into the virtual $bunfs.
 */
export function selfArgv(extra: string[]): string[] {
  const main = Bun.main;
  if (main.startsWith("$bunfs") || main.startsWith("/$bunfs")) {
    return [process.execPath, ...extra];
  }
  return [process.execPath, main, ...extra];
}

/**
 * Initialize (for a root session) or reuse (for a child session) the shared
 * budget/events files, write this session's MCP server config, and return
 * the McpSpec to inject into the runtime plus the shared files.
 */
export function prepareTeamMcp(args: {
  agent: ResolvedAgent;
  sessionId: string;
  rootSessionId: string;
  depth: number;
  cwd: string;
  timeoutMs: number | null;
  tempDir: string;
  inherited?: TeamRunFiles;
}): { spec: McpSpec; files: TeamRunFiles } {
  const files: TeamRunFiles = args.inherited ?? {
    budgetFile: join(args.tempDir, "team-budget.json"),
    eventsFile: join(args.tempDir, "team-events.jsonl"),
    deadlineEpochMs: args.timeoutMs === null ? null : Date.now() + args.timeoutMs,
  };
  if (!args.inherited) {
    writeFileSync(files.budgetFile, JSON.stringify({ calls: 0 }) + "\n");
    writeFileSync(files.eventsFile, "");
  }
  const env: Record<string, string> = {};
  for (const name of AICON_ENV_PASSTHROUGH) {
    const v = process.env[name];
    if (v !== undefined) env[name] = v;
  }
  const config: TeamServerConfig = {
    version: 1,
    sessionId: args.sessionId,
    rootSessionId: args.rootSessionId,
    depth: args.depth,
    cwd: args.cwd,
    deadlineEpochMs: files.deadlineEpochMs,
    budgetFile: files.budgetFile,
    eventsFile: files.eventsFile,
    children: args.agent.entry.agents ?? [],
    env,
  };
  const configPath = join(args.tempDir, "team-mcp.json");
  writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
  return {
    spec: {
      name: TEAM_MCP_NAME,
      transport: "stdio",
      argv: selfArgv(["mcp-serve", "--config", configPath]),
      line: 0,
    },
    files,
  };
}

/**
 * Manifest view whose ENV/SECRET lists cover the whole resolved subtree.
 * The Team server inherits the parent runtime's environment, so descendant
 * declarations must be present there for child sessions to receive them;
 * redaction at the root likewise needs every descendant's secret values.
 */
export function treeManifestView(agent: ResolvedAgent): AgentManifest {
  const env = new Set<string>();
  const secrets = new Set<string>();
  const walk = (m: AgentManifest, children: ResolvedAgent["children"]): void => {
    for (const n of m.env) env.add(n);
    for (const n of m.secrets) secrets.add(n);
    for (const c of children) walk(c.manifest, c.children);
  };
  walk(agent.manifest, agent.children);
  return { ...agent.manifest, env: [...env], secrets: [...secrets] };
}

/**
 * Consume one call from the shared budget. Sequential in practice (ADR-0008),
 * but the counter file is updated under the store lock because nested Team
 * servers are separate processes sharing the same file.
 */
export function consumeTeamCall(budgetFile: string): { ok: boolean; calls: number } {
  return withFileLock(`team-budget:${budgetFile}`, () => {
    let calls = 0;
    if (existsSync(budgetFile)) {
      try {
        calls = (JSON.parse(readFileSync(budgetFile, "utf8")) as { calls?: number }).calls ?? 0;
      } catch {
        calls = 0;
      }
    }
    if (calls >= MAX_TEAM_CALLS) return { ok: false, calls };
    writeFileSync(budgetFile, JSON.stringify({ calls: calls + 1 }) + "\n");
    return { ok: true, calls: calls + 1 };
  });
}

export interface TeamCallEvent {
  type: "team.call.started" | "team.call.completed" | "team.call.failed";
  alias: string;
  child_session_id: string;
  root_session_id: string;
  parent_session_id: string;
  depth: number;
  ts: string;
  exit_code?: number;
  error?: string;
}

export function appendTeamEvent(eventsFile: string, event: TeamCallEvent): void {
  appendFileSync(eventsFile, JSON.stringify(event) + "\n");
}

/** Replay recorded team.call events into the root session's JSONL stream. */
export function drainTeamEvents(sink: EventSink, eventsFile: string): void {
  if (!existsSync(eventsFile)) return;
  for (const line of readFileSync(eventsFile, "utf8").split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try {
      const e = JSON.parse(t) as TeamCallEvent;
      const { type, ts: _ts, ...fields } = e;
      sink.emit(type, { ...fields, child_ts: e.ts });
    } catch { /* a torn final line from a killed server is not an event */ }
  }
}

/** Truncate to at most `maxBytes` of UTF-8, on a character boundary. */
export function truncateUtf8(text: string, maxBytes: number): string {
  const buf = new TextEncoder().encode(text);
  if (buf.length <= maxBytes) return text;
  const marker = "\n[truncated by aicon: team output budget]";
  const budget = maxBytes - new TextEncoder().encode(marker).length;
  let end = budget;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return new TextDecoder().decode(buf.subarray(0, end)) + marker;
}
