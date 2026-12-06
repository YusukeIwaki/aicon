#!/usr/bin/env bun
// Fake runtime CLI used by tests via AICON_CODEX_BIN / AICON_CLAUDE_BIN.
// Behavior is driven by env vars that the fixture Agentfiles declare:
//   FAKE_RECORD    append a JSON record {argv, cwd, env} to this file
//   FAKE_EXIT      exit code (default 0)
//   FAKE_SLEEP_MS  sleep before answering
//   FAKE_LEAK_VAR  print the value of the named env var (redaction tests)
//   FAKE_ORPHAN_MS spawn a detached grandchild holding stdout, then sleep
//   FAKE_IS_ERROR  emit a structured runtime error (Claude spend-limit shape)
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";

const argv = process.argv.slice(2);
if (argv.includes("--version")) {
  process.stdout.write("fake-cli 1.0.0\n");
  process.exit(0);
}
if (argv.includes("--list-models")) {
  process.stdout.write("fake-model\nmuse-wonder-full-1.0\nmuse-spark-1.3\n");
  process.exit(0);
}

const record = process.env["FAKE_RECORD"];
if (record) {
  const env: Record<string, string> = {};
  for (const name of ["FAKE_RECORD", "TEST_SECRET", "UNRELATED_SECRET", "MYTOOL_CHECK", "PATH"]) {
    if (process.env[name] !== undefined) env[name] = process.env[name]!;
  }
  appendFileSync(record, JSON.stringify({ argv, cwd: process.cwd(), env }) + "\n");
}

const orphanMs = Number(process.env["FAKE_ORPHAN_MS"] ?? "0");
if (orphanMs > 0) {
  // Detached grandchild in its own process group, inheriting our stdout:
  // simulates a runtime helper that survives a group kill and holds the pipe.
  const g = spawn("bun", ["-e", `Bun.sleepSync(${orphanMs})`], { detached: true, stdio: ["ignore", "inherit", "inherit"] });
  g.unref();
}

const sleepMs = Number(process.env["FAKE_SLEEP_MS"] ?? "0");
if (sleepMs > 0) Bun.sleepSync(sleepMs);

let result = "fake-agent-result";
const leakVar = process.env["FAKE_LEAK_VAR"];
if (leakVar && process.env[leakVar]) result += ` leaked=${process.env[leakVar]}`;

if (argv.includes("--prompt-file")) {
  // Muse-style MSP JSONL records (muse exec --json).
  const rec = (payloadType: string, payload: unknown) =>
    process.stdout.write(JSON.stringify({ schema_version: 1, payload_type: payloadType, payload }) + "\n");
  if (process.env["FAKE_IS_ERROR"] === "1") {
    rec("run.terminal.failed", {
      kind: "run_terminal", terminal: "failed", text: "",
      reason: "usage limit reached for this tier; resets at 2026-12-07T07:00:00Z (fake)",
    });
  } else {
    rec("run.output.delta", { kind: "run_output_delta", text: result });
    rec("run.terminal.completed", { kind: "run_terminal", terminal: "completed", text: result, reason: null });
  }
} else if (argv.includes("--json")) {
  // Codex-style JSONL event stream.
  process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "fake" }) + "\n");
  process.stdout.write(JSON.stringify({ type: "turn.started" }) + "\n");
  if (process.env["FAKE_IS_ERROR"] === "1") {
    const message = "You've hit your usage limit. Try again later. (fake)";
    process.stdout.write(JSON.stringify({ type: "error", message }) + "\n");
    process.stdout.write(JSON.stringify({ type: "turn.failed", error: { message } }) + "\n");
  } else {
    if (process.env["FAKE_TRANSIENT_ERROR"] === "1") {
      process.stdout.write(JSON.stringify({ type: "error", message: "stream disconnected, retrying (fake)" }) + "\n");
    }
    process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: result } }) + "\n");
    process.stdout.write(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }) + "\n");
  }
} else if (argv.includes("--output-format")) {
  // Claude-style single JSON result.
  if (process.env["FAKE_IS_ERROR"] === "1") {
    process.stdout.write(JSON.stringify({
      type: "result", subtype: "success", is_error: true,
      api_error_status: 429, api_error_type: "rate_limit_error",
      api_error: "usage_limit_reached",
      result: "You've hit your individual spend limit (fake)",
    }) + "\n");
  } else {
    process.stdout.write(JSON.stringify({ type: "result", result, is_error: false }) + "\n");
  }
} else {
  process.stdout.write(result + "\n");
}
process.stderr.write("fake-cli stderr\n");
process.exit(Number(process.env["FAKE_EXIT"] ?? "0"));
