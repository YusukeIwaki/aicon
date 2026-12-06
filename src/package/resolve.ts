import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { AiconError, ExitCode } from "../errors.ts";
import { findProjectDir, loadProjectManifest } from "../manifest/project.ts";
import { skillDirOf, validatePackage } from "../manifest/validate.ts";
import {
  packageDir, readAliases, readLockFile, resolveAgentSource, verifyCached,
} from "./store.ts";
import type { AgentManifest, LockAgentEntry } from "../manifest/types.ts";
import type { ResolvedAgent, ResolvedChild } from "./store.ts";

function resolveChildren(manifest: AgentManifest, entry: LockAgentEntry): ResolvedChild[] {
  const locked = entry.agents ?? [];
  return manifest.agents.map((decl, i) => {
    const childEntry = locked[i];
    if (!childEntry || childEntry.alias !== decl.alias) {
      throw new AiconError(
        `child agent is not resolved in the lock/alias entry: ${decl.alias} (run pull/install)`,
        ExitCode.Resolution,
      );
    }
    const dir = verifyCached(childEntry.digest);
    const { manifest: childManifest } = validatePackage(dir);
    return {
      alias: decl.alias,
      entry: childEntry,
      packageDir: dir,
      manifest: childManifest,
      children: resolveChildren(childManifest, childEntry),
    };
  });
}

/** Build a ResolvedAgent from a locked entry (also used for Team children). */
export function resolveLockedEntry(
  alias: string,
  entry: LockAgentEntry,
  origin: "project" | "global",
  projectInstructionPath?: string,
): ResolvedAgent {
  const dir = verifyCached(entry.digest);
  const { manifest, promptText } = validatePackage(dir);
  const skillDirs: string[] = [];
  let gitSkillIdx = 0;
  for (const skill of manifest.skills) {
    if (skill.kind === "local") {
      skillDirs.push(skillDirOf(dir, skill.source));
    } else {
      const locked = entry.skills[gitSkillIdx++];
      if (!locked) {
        throw new AiconError(`skill is not resolved in the lock/alias entry: ${skill.source}`, ExitCode.Resolution);
      }
      skillDirs.push(verifyCached(locked.digest));
    }
  }
  return {
    alias, entry, packageDir: dir, manifest, promptText,
    projectInstructionPath, origin, skillDirs,
    children: resolveChildren(manifest, entry),
  };
}

/**
 * Resolve an agent name: project alias (aicon.yml + aicon.lock.json) first,
 * then a global alias, then a local package path for development use.
 */
export function resolveAgent(name: string, cwd: string): ResolvedAgent {
  const projectDir = findProjectDir(cwd);
  if (projectDir) {
    const project = loadProjectManifest(projectDir);
    const found = project.agents.find((a) => a.alias === name);
    if (found) {
      const lock = readLockFile(projectDir);
      const entry = lock?.agents[name];
      if (!entry) {
        throw new AiconError(
          `agent "${name}" is declared in aicon.yml but not locked; run "aicon install" first`,
          ExitCode.Resolution,
        );
      }
      if (entry.source !== found.from) {
        throw new AiconError(
          `aicon.lock.json is out of date for "${name}" (locked: ${entry.source}, declared: ${found.from}); run "aicon install"`,
          ExitCode.Resolution,
        );
      }
      const instruction = found.instruction ? join(projectDir, found.instruction) : undefined;
      if (instruction && !existsSync(instruction)) {
        throw new AiconError(`project instruction file not found: ${found.instruction}`, ExitCode.Usage);
      }
      return resolveLockedEntry(name, entry, "project", instruction);
    }
  }

  const aliases = readAliases();
  const entry = aliases[name];
  if (entry) return resolveLockedEntry(name, entry, "global");

  const asPath = resolve(cwd, name);
  if ((name.includes("/") || name.startsWith(".")) && existsSync(asPath)) {
    const resolvedEntry = resolveAgentSource(name, cwd);
    return resolveLockedEntry(resolvedEntry.source, resolvedEntry, "global");
  }

  throw new AiconError(`unknown agent: ${name} (see "aicon list")`, ExitCode.Usage);
}
