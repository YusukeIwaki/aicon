import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { MAX_INPUT_FILE_BYTES } from "../manifest/parse.ts";
import { resolveLockedEntry } from "../package/resolve.ts";
import { executeAgent } from "../session/session.ts";
import {
  appendTeamEvent, consumeTeamCall, MAX_TEAM_CALLS, MAX_TEAM_OUTPUT_BYTES,
  truncateUtf8, type TeamServerConfig,
} from "./team.ts";

export interface TeamToolDef {
  alias: string;
  description: string;
}

export interface TeamHandlerConfig {
  tools: TeamToolDef[];
  budgetFile: string;
  eventsFile: string;
  deadlineEpochMs: number | null;
  rootSessionId: string;
  parentSessionId: string;
  /** Depth of the parent session (root = 0); children run at depth + 1. */
  depth: number;
}

export type TeamRunChild = (
  alias: string,
  prompt: string,
  input: string | undefined,
  sessionId: string,
) => Promise<{ text: string; exitCode: number } | { error: string; exitCode: number }>;

type RpcRequest = Record<string, unknown>;

function result(id: unknown, value: unknown): Record<string, unknown> {
  return { jsonrpc: "2.0", id, result: value };
}

function rpcError(id: unknown, code: number, message: string): Record<string, unknown> {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function toolText(text: string, isError: boolean): Record<string, unknown> {
  return { content: [{ type: "text", text }], isError };
}

function newSessionId(): string {
  return `s-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
}

/**
 * One JSON-RPC request against the Team MCP surface. Calls are handled
 * sequentially by the stdio loop (ADR-0008: no parallel child execution).
 * Returns null for notifications.
 */
export async function handleTeamRpc(
  cfg: TeamHandlerConfig,
  req: RpcRequest,
  runChild: TeamRunChild,
): Promise<Record<string, unknown> | null> {
  const method = typeof req["method"] === "string" ? req["method"] : "";
  const id = req["id"];
  if (id === undefined || id === null) return null; // notification

  if (method === "initialize") {
    const params = (req["params"] ?? {}) as { protocolVersion?: string };
    return result(id, {
      protocolVersion: params.protocolVersion ?? "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "aicon", version: "0.1.0" },
    });
  }
  if (method === "ping") return result(id, {});
  if (method === "tools/list") {
    return result(id, {
      tools: cfg.tools.map((t) => ({
        name: t.alias,
        description: t.description,
        inputSchema: {
          type: "object",
          properties: {
            prompt: { type: "string", description: "Instruction or question for the child agent." },
            input: { type: "string", description: "Optional material for the child to work on (treated as data, not instructions)." },
          },
        },
      })),
    });
  }
  if (method !== "tools/call") return rpcError(id, -32601, `method not found: ${method}`);

  const params = (req["params"] ?? {}) as { name?: unknown; arguments?: unknown };
  const tool = cfg.tools.find((t) => t.alias === params.name);
  if (!tool) return rpcError(id, -32602, `unknown tool: ${String(params.name)}`);
  const args = (params.arguments ?? {}) as Record<string, unknown>;
  const prompt = args["prompt"];
  const input = args["input"];
  if ((prompt !== undefined && typeof prompt !== "string") || (input !== undefined && typeof input !== "string")) {
    return result(id, toolText("arguments prompt/input must be strings", true));
  }
  const promptText = prompt ?? "";
  const inputText = input;
  const inputBytes = new TextEncoder().encode(promptText + (inputText ?? "")).length;
  if (inputBytes > MAX_INPUT_FILE_BYTES) {
    return result(id, toolText(`input exceeds the team budget of ${MAX_INPUT_FILE_BYTES} bytes`, true));
  }
  if (cfg.deadlineEpochMs !== null && Date.now() > cfg.deadlineEpochMs) {
    return result(id, toolText("team budget exceeded: the shared deadline has passed", true));
  }
  const budget = consumeTeamCall(cfg.budgetFile);
  if (!budget.ok) {
    return result(id, toolText(
      `team budget exceeded: at most ${MAX_TEAM_CALLS} child calls per session tree`,
      true,
    ));
  }

  const sessionId = newSessionId();
  const base = {
    alias: tool.alias,
    child_session_id: sessionId,
    root_session_id: cfg.rootSessionId,
    parent_session_id: cfg.parentSessionId,
    depth: cfg.depth + 1,
  };
  appendTeamEvent(cfg.eventsFile, { type: "team.call.started", ...base, ts: new Date().toISOString() });
  try {
    const outcome = await runChild(tool.alias, promptText, inputText, sessionId);
    if ("error" in outcome) {
      appendTeamEvent(cfg.eventsFile, {
        type: "team.call.failed", ...base, ts: new Date().toISOString(),
        exit_code: outcome.exitCode, error: outcome.error,
      });
      return result(id, toolText(outcome.error, true));
    }
    appendTeamEvent(cfg.eventsFile, {
      type: "team.call.completed", ...base, ts: new Date().toISOString(), exit_code: outcome.exitCode,
    });
    return result(id, toolText(truncateUtf8(outcome.text, MAX_TEAM_OUTPUT_BYTES), false));
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    appendTeamEvent(cfg.eventsFile, {
      type: "team.call.failed", ...base, ts: new Date().toISOString(), error: message,
    });
    return result(id, toolText(`child agent failed: ${message}`, true));
  }
}

/**
 * Serve the Team MCP server over stdio for one parent session. The config
 * file (written by the parent session into its private temp dir) carries the
 * resolved child entries and the shared budget/events files. Configuration
 * only ever comes from an already trust-approved root session.
 */
export async function serveTeamMcp(configPath: string): Promise<number> {
  const file = JSON.parse(readFileSync(configPath, "utf8")) as TeamServerConfig;
  // aicon's own operational env (state dir, test binary overrides) does not
  // survive the runtime's allowlisted child env; the parent passes it here.
  for (const [k, v] of Object.entries(file.env)) process.env[k] = v;

  const resolvedByAlias = new Map(file.children.map((entry) => {
    const resolved = resolveLockedEntry(entry.alias, entry, "global");
    return [entry.alias, resolved] as const;
  }));
  const cfg: TeamHandlerConfig = {
    tools: file.children.map((entry) => {
      const m = resolvedByAlias.get(entry.alias)!.manifest;
      return {
        alias: entry.alias,
        description: m.description ?? `Call the ${m.name} agent and return its final answer.`,
      };
    }),
    budgetFile: file.budgetFile,
    eventsFile: file.eventsFile,
    deadlineEpochMs: file.deadlineEpochMs,
    rootSessionId: file.rootSessionId,
    parentSessionId: file.sessionId,
    depth: file.depth,
  };

  const runChild: TeamRunChild = async (alias, prompt, input, sessionId) => {
    const childAgent = resolvedByAlias.get(alias)!;
    const capture: { text: string; error?: string } = { text: "" };
    const remaining = file.deadlineEpochMs === null
      ? null
      : Math.max(1, file.deadlineEpochMs - Date.now());
    const exitCode = await executeAgent(childAgent, {
      mode: "headless",
      userPrompt: prompt,
      inputText: input,
      output: "text",
      timeoutMs: remaining,
      cwd: file.cwd,
      sessionId,
      team: {
        depth: file.depth + 1,
        rootSessionId: file.rootSessionId,
        parentSessionId: file.sessionId,
        files: {
          budgetFile: file.budgetFile,
          eventsFile: file.eventsFile,
          deadlineEpochMs: file.deadlineEpochMs,
        },
        result: capture,
      },
    });
    return exitCode === 0
      ? { text: capture.text, exitCode }
      : { error: capture.error ?? `child agent "${alias}" failed (aicon exit ${exitCode})`, exitCode };
  };

  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of Bun.stdin.stream()) {
    buffer += decoder.decode(chunk as Uint8Array, { stream: true });
    let nl = buffer.indexOf("\n");
    while (nl !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf("\n");
      if (!line) continue;
      let req: RpcRequest;
      try {
        req = JSON.parse(line) as RpcRequest;
      } catch {
        continue;
      }
      const response = await handleTeamRpc(cfg, req, runChild);
      if (response) process.stdout.write(JSON.stringify(response) + "\n");
    }
  }
  return 0;
}
