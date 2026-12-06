import { describe, expect, test } from "bun:test";
import { ClaudeAdapter } from "../../src/runtime/claude.ts";

const adapter = new ClaudeAdapter();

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
