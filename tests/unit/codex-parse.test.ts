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

  test("plain stdout still falls back to text (fake CLIs, non-JSON errors)", () => {
    expect(adapter.parseHeadlessOutput("plain result\n")).toEqual({
      text: "plain result",
      messages: ["plain result"],
    });
  });
});
