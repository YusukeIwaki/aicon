import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeAdapter } from "../../src/runtime/claude.ts";
import type { SessionSpec } from "../../src/runtime/types.ts";

const adapter = new ClaudeAdapter();

function spec(mcp: SessionSpec["mcp"]): SessionSpec {
  return {
    id: "test-session",
    cwd: "/tmp",
    model: "default",
    prompt: "combined prompt",
    instructions: "package instructions",
    userInput: "user input",
    skillDirs: [],
    mcp,
    env: {},
    tempDir: mkdtempSync(join(tmpdir(), "aicon-claude-test-")),
    timeoutMs: null,
  };
}

describe("ClaudeAdapter.parseHeadlessOutput", () => {
  test("normal result JSON", () => {
    const out = JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "done" });
    expect(adapter.parseHeadlessOutput(out)).toEqual({ text: "done", messages: ["done"] });
  });

  test("spend limit: is_error result becomes an error, never result text", () => {
    // Real shape observed on macOS (Claude Code 2.1.337, exit 1):
    // subtype stays "success"; is_error/api_error_status carry the failure.
    const out = JSON.stringify({
      type: "result", subtype: "success", is_error: true,
      api_error_status: 429, api_error_type: "rate_limit_error",
      api_error: "usage_limit_reached",
      result: "You've hit your individual spend limit · run /usage-credits to raise it",
    });
    const parsed = adapter.parseHeadlessOutput(out);
    expect(parsed.text).toBe("");
    expect(parsed.messages).toEqual([]);
    expect(parsed.error).toContain("spend limit");
  });

  test("plain stdout still falls back to text (fake CLIs)", () => {
    expect(adapter.parseHeadlessOutput("plain result\n")).toEqual({
      text: "plain result",
      messages: ["plain result"],
    });
  });
});

describe("ClaudeAdapter MCP tool permission (declared servers, #25)", () => {
  const declared: SessionSpec["mcp"] = [
    { name: "probe", transport: "stdio", argv: ["python3", "server.py"], line: 1 },
    { name: "docs", transport: "http", url: "https://example.com/mcp", line: 2 },
  ];

  test("headless allows exactly the declared MCP servers and nothing broader", async () => {
    const plan = await adapter.prepareHeadless(spec(declared));
    expect(plan.argv).toContain("--allowedTools=mcp__probe,mcp__docs");
    expect(plan.argv).toContain("--mcp-config");
    expect(plan.argv.some((a) => a.includes("dangerously"))).toBe(false);
    expect(plan.argv.filter((a) => a.startsWith("--allowedTools"))).toHaveLength(1);
  });

  test("interactive keeps Claude's per-call prompts (no auto-allow)", async () => {
    const plan = await adapter.prepareInteractive(spec(declared));
    expect(plan.argv.some((a) => a.startsWith("--allowedTools"))).toBe(false);
    expect(plan.argv).toContain("--mcp-config");
  });

  test("headless without MCP passes no allowedTools", async () => {
    const plan = await adapter.prepareHeadless(spec([]));
    expect(plan.argv.some((a) => a.startsWith("--allowedTools"))).toBe(false);
  });

  test("existing servers are allowed but never written into --mcp-config (#32)", async () => {
    const s = spec([
      { name: "oyobidashi", transport: "existing", line: 1 },
      { name: "probe", transport: "stdio", argv: ["python3", "s.py"], line: 2 },
    ]);
    const plan = await adapter.prepareHeadless(s);
    expect(plan.argv).toContain("--allowedTools=mcp__oyobidashi,mcp__probe");
    expect(plan.argv).toContain("--mcp-config");
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const cfg = JSON.parse(readFileSync(join(s.tempDir, "mcp-config.json"), "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    expect(Object.keys(cfg.mcpServers)).toEqual(["probe"]);

    const onlyExisting = await adapter.prepareHeadless(spec([
      { name: "oyobidashi", transport: "existing", line: 1 },
    ]));
    expect(onlyExisting.argv).toContain("--allowedTools=mcp__oyobidashi");
    expect(onlyExisting.argv).not.toContain("--mcp-config");
  });
});
