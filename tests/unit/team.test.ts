import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleTeamRpc, type TeamHandlerConfig, type TeamRunChild } from "../../src/team/mcp-server.ts";
import { MAX_TEAM_CALLS, MAX_TEAM_OUTPUT_BYTES } from "../../src/team/team.ts";

function makeConfig(over: Partial<TeamHandlerConfig> = {}): TeamHandlerConfig {
  const dir = mkdtempSync(join(tmpdir(), "aicon-team-handler-"));
  return {
    tools: [
      { alias: "reviewer", description: "Reviews things" },
      { alias: "checker", description: "Checks things" },
    ],
    budgetFile: join(dir, "budget.json"),
    eventsFile: join(dir, "events.jsonl"),
    deadlineEpochMs: null,
    rootSessionId: "s-root",
    parentSessionId: "s-parent",
    depth: 0,
    ...over,
  };
}

function rpc(method: string, params?: unknown, id: unknown = 1): Record<string, unknown> {
  return { jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) };
}

const okRunner: TeamRunChild = async (alias, prompt) => ({
  text: `child-result:${alias}:${prompt}`,
  exitCode: 0,
});

describe("team MCP handler (ADR-0008 steps 4-5)", () => {
  test("initialize and tools/list expose one tool per child with its description", async () => {
    const cfg = makeConfig();
    const init = await handleTeamRpc(cfg, rpc("initialize", { protocolVersion: "2024-11-05" }), okRunner);
    expect(init).toMatchObject({ jsonrpc: "2.0", id: 1, result: { serverInfo: { name: "aicon" } } });
    const list = await handleTeamRpc(cfg, rpc("tools/list"), okRunner) as {
      result: { tools: Array<{ name: string; description: string; inputSchema: unknown }> };
    };
    expect(list.result.tools.map((t) => t.name)).toEqual(["reviewer", "checker"]);
    expect(list.result.tools[0]!.description).toContain("Reviews things");
    // Notifications get no response.
    expect(await handleTeamRpc(cfg, { jsonrpc: "2.0", method: "notifications/initialized" }, okRunner)).toBeNull();
  });

  test("tools/call runs the child, returns its text, and records budget + events", async () => {
    const cfg = makeConfig();
    const res = await handleTeamRpc(cfg, rpc("tools/call", {
      name: "reviewer", arguments: { prompt: "look at this" },
    }), okRunner) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(res.result.isError).not.toBe(true);
    expect(res.result.content[0]!.text).toBe("child-result:reviewer:look at this");
    expect(JSON.parse(readFileSync(cfg.budgetFile, "utf8"))).toEqual({ calls: 1 });
    const events = readFileSync(cfg.eventsFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { type: string });
    expect(events.map((e) => e.type)).toEqual(["team.call.started", "team.call.completed"]);
  });

  test("child failure becomes a tool error, not a protocol error", async () => {
    const cfg = makeConfig();
    const failing: TeamRunChild = async () => ({ error: "child blew up", exitCode: 6 });
    const res = await handleTeamRpc(cfg, rpc("tools/call", {
      name: "checker", arguments: {},
    }), failing) as { result: { isError: boolean; content: Array<{ text: string }> } };
    expect(res.result.isError).toBe(true);
    expect(res.result.content[0]!.text).toContain("child blew up");
    const events = readFileSync(cfg.eventsFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { type: string });
    expect(events.map((e) => e.type)).toEqual(["team.call.started", "team.call.failed"]);
  });

  test("unknown tool is a JSON-RPC error; unknown method too", async () => {
    const cfg = makeConfig();
    const bad = await handleTeamRpc(cfg, rpc("tools/call", { name: "nope", arguments: {} }), okRunner) as {
      error: { code: number };
    };
    expect(bad.error.code).toBe(-32602);
    const badMethod = await handleTeamRpc(cfg, rpc("no/such"), okRunner) as { error: { code: number } };
    expect(badMethod.error.code).toBe(-32601);
  });

  test("budget exhaustion refuses before running the child", async () => {
    const cfg = makeConfig();
    writeFileSync(cfg.budgetFile, JSON.stringify({ calls: MAX_TEAM_CALLS }));
    let ran = false;
    const runner: TeamRunChild = async () => { ran = true; return { text: "x", exitCode: 0 }; };
    const res = await handleTeamRpc(cfg, rpc("tools/call", {
      name: "reviewer", arguments: { prompt: "hi" },
    }), runner) as { result: { isError: boolean; content: Array<{ text: string }> } };
    expect(res.result.isError).toBe(true);
    expect(res.result.content[0]!.text).toContain("budget");
    expect(ran).toBe(false);
  });

  test("an expired shared deadline refuses before running the child", async () => {
    const cfg = makeConfig({ deadlineEpochMs: Date.now() - 1000 });
    let ran = false;
    const runner: TeamRunChild = async () => { ran = true; return { text: "x", exitCode: 0 }; };
    const res = await handleTeamRpc(cfg, rpc("tools/call", {
      name: "reviewer", arguments: {},
    }), runner) as { result: { isError: boolean; content: Array<{ text: string }> } };
    expect(res.result.isError).toBe(true);
    expect(res.result.content[0]!.text).toContain("budget");
    expect(ran).toBe(false);
  });

  test("oversized child output is truncated with an explicit marker", async () => {
    const cfg = makeConfig();
    const big: TeamRunChild = async () => ({ text: "x".repeat(MAX_TEAM_OUTPUT_BYTES + 5000), exitCode: 0 });
    const res = await handleTeamRpc(cfg, rpc("tools/call", {
      name: "reviewer", arguments: {},
    }), big) as { result: { content: Array<{ text: string }> } };
    const text = res.result.content[0]!.text;
    expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(MAX_TEAM_OUTPUT_BYTES + 100);
    expect(text).toContain("truncated");
  });

  test("non-object arguments are a tool error, never a crash", async () => {
    const cfg = makeConfig();
    const res = await handleTeamRpc(cfg, rpc("tools/call", {
      name: "reviewer", arguments: { prompt: 42 },
    }), okRunner) as { result: { isError: boolean } };
    expect(res.result.isError).toBe(true);
    expect(existsSync(cfg.budgetFile)).toBe(false);
  });
});
