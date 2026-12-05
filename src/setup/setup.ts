import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AiconError, ExitCode } from "../errors.ts";
import { digestHex } from "../package/digest.ts";
import { setupDir, withFileLock } from "../package/store.ts";
import type { ResolvedAgent } from "../package/store.ts";
import { buildSetupEnv } from "../trust/env.ts";

interface SetupMarker {
  digest: string;
  at: string;
}

export function isSetUp(agent: ResolvedAgent): boolean {
  if (agent.manifest.run.length === 0 && agent.manifest.pathDirs.length === 0) return true;
  const marker = join(setupDir(agent.entry.digest), "ok.json");
  if (!existsSync(marker)) return false;
  try {
    return (JSON.parse(readFileSync(marker, "utf8")) as SetupMarker).digest === agent.entry.digest;
  } catch {
    return false;
  }
}

/** Absolute PATH directories contributed by a completed setup stage. */
export function setupPathDirs(agent: ResolvedAgent): string[] {
  const stage = join(setupDir(agent.entry.digest), "stage");
  return agent.manifest.pathDirs.map((d) => join(stage, d));
}

/**
 * Run the Agentfile RUN commands in a private stage copied from the
 * immutable package (spec section 08). Only called from `aicon setup`
 * after trust approval; pull/install never execute anything.
 */
export function runSetup(agent: ResolvedAgent, force: boolean): "done" | "already" {
  return withFileLock(`setup-${digestHex(agent.entry.digest)}`, () => {
    if (!force && isSetUp(agent)) return "already" as const;
    const dir = setupDir(agent.entry.digest);
    const stage = join(dir, "stage");
    rmSync(stage, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    cpSync(agent.packageDir, stage, { recursive: true });

    const env = buildSetupEnv(agent.manifest, process.env, setupPathDirs(agent));
    for (const argv of agent.manifest.run) {
      const [cmd, ...args] = argv;
      const r = spawnSync(cmd!, args, { cwd: stage, env, stdio: "inherit" });
      if (r.error) {
        throw new AiconError(`setup command failed to start: ${argv.join(" ")} (${r.error.message})`, ExitCode.Runtime);
      }
      if (r.status !== 0) {
        rmSync(join(dir, "ok.json"), { force: true });
        throw new AiconError(
          `setup command failed with exit code ${r.status}: ${argv.join(" ")}`,
          ExitCode.Runtime,
          { runtimeExitCode: r.status ?? undefined },
        );
      }
    }
    const marker: SetupMarker = { digest: agent.entry.digest, at: new Date().toISOString() };
    writeFileSync(join(dir, "ok.json"), JSON.stringify(marker, null, 2) + "\n");
    return "done" as const;
  });
}
