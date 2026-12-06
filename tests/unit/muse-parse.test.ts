import { describe, expect, test } from "bun:test";
import { MuseAdapter } from "../../src/runtime/muse.ts";

const adapter = new MuseAdapter();

function record(payloadType: string, payload: unknown): string {
  return JSON.stringify({ schema_version: 1, payload_type: payloadType, payload });
}

describe("MuseAdapter.parseHeadlessOutput (shapes verified against muse 1.4.25 + muse schema)", () => {
  test("run.terminal.completed carries the final text", () => {
    const out = [
      record("run.output.delta", { kind: "run_output_delta", text: "Hello" }),
      record("run.terminal.completed", { kind: "run_terminal", terminal: "completed", text: "Hello", reason: null }),
    ].join("\n");
    expect(adapter.parseHeadlessOutput(out)).toEqual({ text: "Hello", messages: ["Hello"] });
  });

  test("run.terminal.failed becomes an error, never result text (quota/limit class)", () => {
    const out = [
      record("run.terminal.failed", {
        kind: "run_terminal", terminal: "failed", text: "",
        reason: "usage limit reached for this tier; resets at 2026-12-07T07:00:00Z",
      }),
    ].join("\n");
    const parsed = adapter.parseHeadlessOutput(out);
    expect(parsed.text).toBe("");
    expect(parsed.messages).toEqual([]);
    expect(parsed.error).toContain("usage limit reached");
  });

  test("partial stream without a terminal falls back to output deltas", () => {
    const out = [
      record("run.output.delta", { kind: "run_output_delta", text: "par" }),
      record("run.output.delta", { kind: "run_output_delta", text: "tial" }),
    ].join("\n");
    expect(adapter.parseHeadlessOutput(out).text).toBe("partial");
  });

  test("plain stdout still falls back to text (fake CLIs)", () => {
    expect(adapter.parseHeadlessOutput("plain result\n")).toEqual({
      text: "plain result",
      messages: ["plain result"],
    });
  });
});
