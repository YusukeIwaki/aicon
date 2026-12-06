import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { AiconError, ExitCode } from "../errors.ts";
import { MAX_PACKAGE_FILE_BYTES, parseAgentfile } from "./parse.ts";
import type { AgentManifest } from "./types.ts";

export interface ValidatedPackage {
  dir: string;
  manifest: AgentManifest;
  promptText: string;
}

function readUtf8File(path: string, what: string): string {
  const st = statSync(path);
  if (!st.isFile()) throw new AiconError(`${what} is not a regular file: ${path}`, ExitCode.Usage);
  if (st.size > MAX_PACKAGE_FILE_BYTES) {
    throw new AiconError(`${what} exceeds ${MAX_PACKAGE_FILE_BYTES} bytes: ${path}`, ExitCode.Usage);
  }
  const buf = readFileSync(path);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    throw new AiconError(`${what} is not valid UTF-8: ${path}`, ExitCode.Usage);
  }
}

/** Resolve a package-relative path and ensure the real path stays inside. */
export function resolveInside(rootDir: string, rel: string, what: string): string {
  const rootReal = realpathSync(rootDir);
  const target = resolve(rootReal, rel);
  if (target !== rootReal && !target.startsWith(rootReal + sep)) {
    throw new AiconError(`${what} escapes the package directory: ${rel}`, ExitCode.Usage);
  }
  if (existsSync(target)) {
    const real = realpathSync(target);
    if (real !== rootReal && !real.startsWith(rootReal + sep)) {
      throw new AiconError(`${what} resolves outside the package directory: ${rel}`, ExitCode.Usage);
    }
    return real;
  }
  return target;
}

export function rejectSymlink(path: string, what: string): void {
  if (lstatSync(path).isSymbolicLink()) {
    throw new AiconError(`${what} must not be a symlink: ${path}`, ExitCode.Usage);
  }
}

/**
 * Validate a package directory (or a direct Agentfile path) without any
 * network access or execution (spec: `aicon validate`).
 */
export function validatePackage(inputPath: string): ValidatedPackage {
  return validatePackageInner(inputPath, new Set());
}

function validatePackageInner(inputPath: string, ancestors: Set<string>): ValidatedPackage {
  const abs = resolve(inputPath);
  if (!existsSync(abs)) throw new AiconError(`path not found: ${inputPath}`, ExitCode.Usage);
  const isFile = statSync(abs).isFile();
  const dir = isFile ? resolve(abs, "..") : abs;
  const agentfile = isFile ? abs : join(dir, "Agentfile");
  if (!existsSync(agentfile)) throw new AiconError(`Agentfile not found in: ${dir}`, ExitCode.Usage);
  rejectSymlink(agentfile, "Agentfile");

  const manifest = parseAgentfile(readUtf8File(agentfile, "Agentfile"));

  const promptAbs = resolveInside(dir, manifest.promptPath, "PROMPT");
  if (!existsSync(promptAbs)) {
    throw new AiconError(`PROMPT file not found: ${manifest.promptPath}`, ExitCode.Usage);
  }
  rejectSymlink(promptAbs, "PROMPT file");
  const promptText = readUtf8File(promptAbs, "PROMPT file");

  for (const skill of manifest.skills) {
    if (skill.kind !== "local") continue;
    const skillAbs = resolveInside(dir, skill.source, "SKILL");
    if (!existsSync(skillAbs)) throw new AiconError(`SKILL not found: ${skill.source}`, ExitCode.Usage);
    rejectSymlink(skillAbs, "SKILL");
    const skillMd = statSync(skillAbs).isDirectory() ? join(skillAbs, "SKILL.md") : skillAbs;
    if (!existsSync(skillMd)) {
      throw new AiconError(`SKILL.md not found for skill: ${skill.source}`, ExitCode.Usage);
    }
    readUtf8File(skillMd, "SKILL.md");
  }

  // Bundled Team children are validated recursively (git children are only
  // fetched at resolve time, like git skills). The ancestor set by real path
  // turns a self-referencing AGENT declaration into an explicit cycle error.
  if (manifest.agents.some((a) => a.kind === "local")) {
    const dirReal = realpathSync(dir);
    const chain = new Set(ancestors).add(dirReal);
    for (const child of manifest.agents) {
      if (child.kind !== "local") continue;
      const childDir = resolveInside(dir, child.source, "AGENT");
      if (!existsSync(childDir)) {
        throw new AiconError(`AGENT child not found: ${child.source}`, ExitCode.Usage);
      }
      rejectSymlink(childDir, "AGENT");
      if (chain.has(realpathSync(childDir))) {
        throw new AiconError(`AGENT cycle detected at: ${child.source}`, ExitCode.Usage);
      }
      validatePackageInner(childDir, chain);
    }
  }

  return { dir, manifest, promptText };
}

export function skillDirOf(packageDir: string, source: string): string {
  const abs = resolveInside(packageDir, source, "SKILL");
  return statSync(abs).isDirectory() ? abs : resolve(abs, "..");
}
