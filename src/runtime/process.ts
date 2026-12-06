import { spawn, spawnSync } from "node:child_process";
import type { LaunchPlan, RunResult } from "./types.ts";

const MAX_CAPTURE_BYTES = 16 * 1024 * 1024;
const KILL_GRACE_MS = 2000;

export function probeVersion(executable: string): string | null {
  const found = Bun.which(executable);
  if (!found) return null;
  const r = spawnSync(found, ["--version"], { encoding: "utf8", timeout: 10_000 });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim();
  return out.split("\n")[0] ?? null;
}

/** Interactive run: hand the terminal to the child (inherited stdio). */
export function runInteractive(plan: LaunchPlan): Promise<{ exitCode: number | null; signal: string | null }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(plan.executable, plan.argv, {
      cwd: plan.cwd,
      env: plan.env,
      stdio: "inherit",
    });
    // The terminal delivers SIGINT to the foreground group (child included);
    // swallow it in the parent so aicon survives to clean up.
    const swallow = (): void => {};
    process.on("SIGINT", swallow);
    child.on("error", (e) => {
      process.removeListener("SIGINT", swallow);
      reject(e);
    });
    child.on("close", (code, signal) => {
      process.removeListener("SIGINT", swallow);
      resolvePromise({ exitCode: code, signal });
    });
  });
}

export interface HeadlessOutcome {
  status: RunResult["status"];
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

/** Headless run in its own process group so timeout/cancel can stop descendants. */
export function runHeadless(plan: LaunchPlan, timeoutMs: number | null): Promise<HeadlessOutcome> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(plan.executable, plan.argv, {
      cwd: plan.cwd,
      env: plan.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });

    let stdout = "";
    let stderr = "";
    let stopReason: "timeout" | "cancelled" | null = null;
    let exitCodeSeen: number | null = null;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let forceTimer: ReturnType<typeof setTimeout> | undefined;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    };
    const outcome = (): HeadlessOutcome => ({
      status: stopReason === "timeout" ? "timeout"
        : stopReason === "cancelled" ? "cancelled"
        : exitCodeSeen === 0 ? "success" : "failed",
      exitCode: exitCodeSeen,
      stdout,
      stderr,
    });

    const stopGroup = (signal: NodeJS.Signals): void => {
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, signal);
          return;
        } catch { /* group already gone */ }
      }
      try { child.kill(signal); } catch { /* ignore */ }
    };
    const beginStop = (reason: "timeout" | "cancelled"): void => {
      if (stopReason) return;
      stopReason = reason;
      stopGroup("SIGTERM");
      killTimer = setTimeout(() => {
        stopGroup("SIGKILL");
        // A descendant in its own process group (e.g. a sandbox helper) can
        // survive the group kill and hold our stdio pipes, which would delay
        // 'close' indefinitely. Force-settle after a second grace period.
        forceTimer = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          child.stdin?.destroy();
          settle(() => resolvePromise(outcome()));
        }, KILL_GRACE_MS);
      }, KILL_GRACE_MS);
    };
    const onSigint = (): void => beginStop("cancelled");
    const onSigterm = (): void => beginStop("cancelled");
    process.on("SIGINT", onSigint);
    process.on("SIGTERM", onSigterm);
    if (timeoutMs !== null && timeoutMs > 0) {
      timeoutTimer = setTimeout(() => beginStop("timeout"), timeoutMs);
    }

    child.stdout?.on("data", (d: Buffer) => {
      if (stdout.length < MAX_CAPTURE_BYTES) stdout += d.toString("utf8");
    });
    child.stderr?.on("data", (d: Buffer) => {
      if (stderr.length < MAX_CAPTURE_BYTES) stderr += d.toString("utf8");
      process.stderr.write(d);
    });
    child.on("exit", (code) => { exitCodeSeen = code; });
    child.on("error", (e) => settle(() => reject(e)));
    child.on("close", () => settle(() => resolvePromise(outcome())));
    const cleanup = (): void => {
      process.removeListener("SIGINT", onSigint);
      process.removeListener("SIGTERM", onSigterm);
      if (killTimer) clearTimeout(killTimer);
      if (forceTimer) clearTimeout(forceTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
    };

    if (plan.stdinText !== undefined) child.stdin?.write(plan.stdinText);
    child.stdin?.end();
  });
}
