import { describe, expect, test } from "bun:test";
import { CodexAdapter } from "../../src/runtime/codex.ts";

const adapter = new CodexAdapter();

describe("CodexAdapter.parseHeadlessOutput", () => {
  test("extracts agent messages from the JSONL event stream", () => {
    const out = [
      JSON.stringify({ type: "thread.started", thread_id: "t" }),
      JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "hello" } }),
    ].join("\n");
    expect(adapter.parseHeadlessOutput(out)).toEqual({ text: "hello", messages: ["hello"] });
  });

  test("a partial JSONL stream (e.g. killed by timeout) yields no raw JSON as text", () => {
    const out = [
      JSON.stringify({ type: "thread.started", thread_id: "t" }),
      JSON.stringify({ type: "turn.started" }),
    ].join("\n");
    const parsed = adapter.parseHeadlessOutput(out);
    expect(parsed.text).toBe("");
    expect(parsed.messages).toEqual([]);
  });

  test("usage limit: error + turn.failed becomes an error with no result text", () => {
    const out = [
      JSON.stringify({ type: "thread.started", thread_id: "t" }),
      JSON.stringify({ type: "turn.started" }),
      JSON.stringify({ type: "error", message: "You've hit your usage limit. Try again later." }),
      JSON.stringify({ type: "turn.failed", error: { message: "You've hit your usage limit. Try again later." } }),
    ].join("\n");
    const parsed = adapter.parseHeadlessOutput(out);
    expect(parsed.text).toBe("");
    expect(parsed.messages).toEqual([]);
    expect(parsed.error).toContain("usage limit");
  });

  test("transient error followed by turn.completed is NOT a failure (will_retry stream errors)", () => {
    // codex's JSONL processor emits "error" events for retryable errors too;
    // only turn.failed / process exit code is conclusive (openai/codex:
    // app-server will_retry, exec lib.rs error_seen).
    const out = [
      JSON.stringify({ type: "thread.started", thread_id: "t" }),
      JSON.stringify({ type: "turn.started" }),
      JSON.stringify({ type: "error", message: "stream disconnected, retrying" }),
      JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "recovered" } }),
      JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }),
    ].join("\n");
    const parsed = adapter.parseHeadlessOutput(out);
    expect(parsed.error).toBeUndefined();
    expect(parsed.text).toBe("recovered");
  });

  test("error event without turn.completed/turn.failed stays the failure reason (e.g. auth failure)", () => {
    const out = [
      JSON.stringify({ type: "thread.started", thread_id: "t" }),
      JSON.stringify({ type: "error", message: "401 Unauthorized" }),
    ].join("\n");
    expect(adapter.parseHeadlessOutput(out).error).toContain("401");
  });

  test("an error ITEM mid-turn does not become a message or a failure", () => {
    const out = [
      JSON.stringify({ type: "item.completed", item: { id: "i1", type: "error", message: "tool warning" } }),
      JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "done" } }),
      JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }),
    ].join("\n");
    const parsed = adapter.parseHeadlessOutput(out);
    expect(parsed.error).toBeUndefined();
    expect(parsed.text).toBe("done");
  });

  test("plain stdout still falls back to text (fake CLIs, non-JSON errors)", () => {
    expect(adapter.parseHeadlessOutput("plain result\n")).toEqual({
      text: "plain result",
      messages: ["plain result"],
    });
  });
});
