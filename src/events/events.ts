import { redact } from "../trust/env.ts";
import type { Hint } from "../errors.ts";

export type OutputMode = "text" | "jsonl";

/** Versioned JSONL event sink (spec section 12). stdout carries JSON only. */
export class EventSink {
  private seq = 0;
  constructor(
    private readonly mode: OutputMode,
    private readonly sessionId: string | null,
    private readonly secrets: string[] = [],
    private readonly write: (line: string) => void = (l) => process.stdout.write(l),
  ) {}

  emit(type: string, fields: Record<string, unknown> = {}): void {
    if (this.mode !== "jsonl") return;
    this.seq++;
    const event: Record<string, unknown> = {
      version: 1,
      seq: this.seq,
      session_id: this.sessionId,
      type,
      ts: new Date().toISOString(),
      ...fields,
    };
    this.write(redact(JSON.stringify(event), this.secrets) + "\n");
  }

  requestFailed(message: string, exitCode: number, hints: Hint[]): void {
    this.seq++;
    const event = {
      version: 1,
      seq: this.seq,
      session_id: null,
      type: "request.failed",
      ts: new Date().toISOString(),
      error: redact(message, this.secrets),
      exit_code: exitCode,
      hints: hints.map((h) => ({ command: h.command, refer: h.refer, message: h.message })),
    };
    if (this.mode === "jsonl") this.write(JSON.stringify(event) + "\n");
  }
}

/**
 * Print failure hints to stdout in text mode. REQUIRE `refer` references are
 * stdout output by design: an AI agent calling aicon reads stdout, follows
 * the reference, and can set the missing tool up on its own.
 */
export function printHintsToStdout(hints: Hint[]): void {
  for (const h of hints) {
    if (h.command && h.refer) {
      process.stdout.write(`require: ${h.command} not found\nrefer: ${h.refer}\n`);
    } else if (h.command) {
      process.stdout.write(`require: ${h.command} not found\n`);
    } else {
      process.stdout.write(`${h.message}\n`);
    }
  }
}
