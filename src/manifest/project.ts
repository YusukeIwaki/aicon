import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { AiconError, ExitCode } from "../errors.ts";
import type { ProjectAgent, ProjectManifest } from "./types.ts";

/**
 * Minimal parser for the fixed aicon.yml shape (spec section 04):
 *
 *   version: 1
 *   agents:
 *     <alias>:
 *       from: <ref>
 *       instruction: <path>   # optional
 *
 * Unknown keys are errors. A general YAML engine is intentionally not used:
 * the schema is fixed and small, and strictness is a feature here.
 */
export function parseProjectManifest(text: string, dir: string): ProjectManifest {
  const lines = text.split(/\r\n|\r|\n/);
  let version: number | undefined;
  const agents: ProjectAgent[] = [];
  const aliasSeen = new Set<string>();
  let inAgents = false;
  let current: { alias: string; from?: string; instruction?: string; line: number } | undefined;

  const flush = () => {
    if (!current) return;
    if (!current.from) {
      throw new AiconError(`aicon.yml:${current.line}: agent "${current.alias}" is missing "from"`, ExitCode.Usage);
    }
    agents.push({ alias: current.alias, from: current.from, instruction: current.instruction });
    current = undefined;
  };

  lines.forEach((raw, i) => {
    const line = i + 1;
    if (raw.includes("\t")) throw new AiconError(`aicon.yml:${line}: tabs are not supported`, ExitCode.Usage);
    const trimmed = raw.trim();
    if (trimmed === "" || trimmed.startsWith("#")) return;
    const indent = raw.length - raw.trimStart().length;
    const colon = trimmed.indexOf(":");
    if (colon === -1) throw new AiconError(`aicon.yml:${line}: expected "key: value"`, ExitCode.Usage);
    const key = trimmed.slice(0, colon).trim();
    const value = trimmed.slice(colon + 1).trim().replace(/^["']|["']$/g, "");

    if (indent === 0) {
      flush();
      inAgents = false;
      if (key === "version") {
        if (value !== "1") throw new AiconError(`aicon.yml:${line}: unsupported version: ${value}`, ExitCode.Usage);
        version = 1;
      } else if (key === "agents") {
        if (value !== "") throw new AiconError(`aicon.yml:${line}: "agents" must be a mapping`, ExitCode.Usage);
        inAgents = true;
      } else {
        throw new AiconError(`aicon.yml:${line}: unknown key: ${key}`, ExitCode.Usage);
      }
    } else if (indent === 2 && inAgents) {
      flush();
      if (!/^[a-z0-9][a-z0-9-]*$/.test(key)) {
        throw new AiconError(`aicon.yml:${line}: invalid agent alias: ${key}`, ExitCode.Usage);
      }
      if (aliasSeen.has(key)) throw new AiconError(`aicon.yml:${line}: duplicate agent alias: ${key}`, ExitCode.Usage);
      aliasSeen.add(key);
      if (value !== "") throw new AiconError(`aicon.yml:${line}: agent "${key}" must be a mapping`, ExitCode.Usage);
      current = { alias: key, line };
    } else if (indent === 4 && current) {
      if (key === "from") {
        if (current.from !== undefined) throw new AiconError(`aicon.yml:${line}: duplicate "from"`, ExitCode.Usage);
        if (value === "") throw new AiconError(`aicon.yml:${line}: "from" must not be empty`, ExitCode.Usage);
        current.from = value;
      } else if (key === "instruction") {
        if (current.instruction !== undefined) throw new AiconError(`aicon.yml:${line}: duplicate "instruction"`, ExitCode.Usage);
        if (value === "" || value.startsWith("/")) {
          throw new AiconError(`aicon.yml:${line}: "instruction" must be a relative path`, ExitCode.Usage);
        }
        current.instruction = value;
      } else {
        throw new AiconError(`aicon.yml:${line}: unknown key: ${key}`, ExitCode.Usage);
      }
    } else {
      throw new AiconError(`aicon.yml:${line}: unexpected indentation`, ExitCode.Usage);
    }
  });
  flush();
  if (version === undefined) throw new AiconError("aicon.yml: missing \"version: 1\"", ExitCode.Usage);
  return { version: 1, agents, dir };
}

export function loadProjectManifest(dir: string): ProjectManifest {
  const path = join(dir, "aicon.yml");
  if (!existsSync(path)) throw new AiconError(`aicon.yml not found in: ${dir}`, ExitCode.Usage);
  return parseProjectManifest(readFileSync(path, "utf8"), dir);
}

/** Walk up from startDir; stop at the first aicon.yml and never cross a Git root. */
export function findProjectDir(startDir: string): string | null {
  let dir = resolve(startDir);
  for (;;) {
    if (existsSync(join(dir, "aicon.yml"))) return dir;
    if (existsSync(join(dir, ".git"))) return null;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}
