import { AiconError, ExitCode, type Hint } from "../errors.ts";
import type { AgentManifest, RequireSpec } from "../manifest/types.ts";

export interface MissingRequirement {
  spec: RequireSpec;
}

/** Check that every REQUIRE command exists on the given PATH value. */
export function checkRequires(manifest: AgentManifest, pathValue: string): MissingRequirement[] {
  return manifest.requires
    .filter((spec) => !Bun.which(spec.command, { PATH: pathValue }))
    .map((spec) => ({ spec }));
}

export function requireHints(missing: MissingRequirement[]): Hint[] {
  return missing.map(({ spec }) => ({
    command: spec.command,
    refer: spec.refer,
    message: spec.refer
      ? `required command not found: ${spec.command} (refer: ${spec.refer})`
      : `required command not found: ${spec.command}`,
  }));
}

/**
 * Fail with exit code 5 when a REQUIRE command is missing.
 *
 * When the Agentfile declares `REQUIRE <cmd> -- refer <ref>`, the reference
 * travels in the error hints and is printed to stdout by the CLI (or embedded
 * in the `request.failed` JSONL event), so an AI agent driving aicon can
 * read it and set the tool up on its own. aicon does not perform recovery.
 */
export function assertRequires(manifest: AgentManifest, pathValue: string): void {
  const missing = checkRequires(manifest, pathValue);
  if (missing.length === 0) return;
  const names = missing.map((m) => m.spec.command).join(", ");
  throw new AiconError(`missing required command(s): ${names}`, ExitCode.MissingDependency, {
    hints: requireHints(missing),
  });
}
