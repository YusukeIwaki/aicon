import {
  cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { AiconError, ExitCode } from "../errors.ts";
import type { LockAgentEntry, LockChildEntry, LockFile, LockSkillEntry } from "../manifest/types.ts";
import { computeDigest, digestHex } from "./digest.ts";
import { fetchSource } from "./git.ts";
import { parseSourceRef } from "./ref.ts";
import { resolveInside, validatePackage } from "../manifest/validate.ts";
import type { AgentManifest } from "../manifest/types.ts";

/** Maximum Team nesting depth: root agent is depth 0 (ADR-0008). */
export const MAX_TEAM_DEPTH = 2;

export function aiconHome(): string {
  return process.env["AICON_HOME"] ?? join(homedir(), ".aicon");
}

export function ensureHome(): void {
  const home = aiconHome();
  for (const sub of ["packages/sha256", "sessions", "tmp"]) {
    mkdirSync(join(home, sub), { recursive: true });
  }
}

export function packageDir(digest: string): string {
  return join(aiconHome(), "packages", "sha256", digestHex(digest));
}


function readJson<T>(path: string, fallback: T): T {
  if (!existsSync(path)) return fallback;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    throw new AiconError(`corrupt JSON file: ${path}`, ExitCode.Resolution);
  }
}

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Math.floor(Math.random() * 1e9)}`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n");
  renameSync(tmp, path);
}

export type Aliases = Record<string, LockAgentEntry>;

export function readAliases(): Aliases {
  return readJson<Aliases>(join(aiconHome(), "aliases.json"), {});
}

export function writeAliases(aliases: Aliases): void {
  ensureHome();
  writeJsonAtomic(join(aiconHome(), "aliases.json"), aliases);
}

export function readLockFile(dir: string): LockFile | null {
  const path = join(dir, "aicon.lock.json");
  if (!existsSync(path)) return null;
  const lock = readJson<LockFile>(path, { version: 1, agents: {} });
  if (lock.version !== 1 || typeof lock.agents !== "object") {
    throw new AiconError(`invalid aicon.lock.json: ${path}`, ExitCode.Resolution);
  }
  return lock;
}

export function writeLockFile(dir: string, lock: LockFile): void {
  writeJsonAtomic(join(dir, "aicon.lock.json"), lock);
}

/** mkdir-based per-key lock; guards concurrent cache installs of one digest. */
export function withFileLock<T>(key: string, fn: () => T): T {
  ensureHome();
  const lockDir = join(aiconHome(), "tmp", `lock-${key.replace(/[^a-zA-Z0-9_-]/g, "_")}`);
  const deadline = Date.now() + 60_000;
  for (;;) {
    try {
      mkdirSync(lockDir);
      break;
    } catch {
      if (Date.now() > deadline) {
        throw new AiconError(`timed out waiting for lock: ${key}`, ExitCode.Resolution);
      }
      Bun.sleepSync(50);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lockDir, { recursive: true, force: true });
  }
}

export interface InstalledPackage {
  commit: string | null;
  digest: string;
  dir: string;
}

/** Copy a directory into the immutable package cache under its digest. */
function installDirToCache(sourceDir: string, commit: string | null): InstalledPackage {
  const digest = computeDigest(sourceDir);
  const dir = packageDir(digest);
  return withFileLock(digestHex(digest), () => {
    if (!existsSync(dir)) {
      ensureHome();
      const tmp = `${dir}.tmp-${process.pid}-${Math.floor(Math.random() * 1e9)}`;
      cpSync(sourceDir, tmp, { recursive: true });
      renameSync(tmp, dir);
    }
    return { commit, digest, dir };
  });
}

/** Fetch a source into the immutable package cache. Nothing is executed. */
export function installSource(raw: string, cwd: string): InstalledPackage {
  const ref = parseSourceRef(raw, cwd);
  const fetched = fetchSource(ref);
  try {
    return installDirToCache(fetched.stagingDir, fetched.commit);
  } finally {
    fetched.cleanup();
  }
}

/** Verify a cached package still matches its digest (tamper detection). */
export function verifyCached(digest: string): string {
  const dir = packageDir(digest);
  if (!existsSync(dir)) {
    throw new AiconError(`package not in cache (run pull/install first): ${digest}`, ExitCode.Resolution);
  }
  const actual = computeDigest(dir);
  if (actual !== digest) {
    throw new AiconError(`cached package digest mismatch (expected ${digest}, got ${actual})`, ExitCode.Resolution);
  }
  return dir;
}

export interface ResolvedChild {
  alias: string;
  entry: LockChildEntry;
  packageDir: string;
  manifest: AgentManifest;
  children: ResolvedChild[];
}

export interface ResolvedAgent {
  alias: string;
  entry: LockAgentEntry;
  packageDir: string;
  manifest: AgentManifest;
  promptText: string;
  /** Absolute path of the project instruction file, when the alias came from aicon.yml. */
  projectInstructionPath?: string;
  origin: "project" | "global";
  /** Resolved local skill directories by manifest order (git skills point into the cache). */
  skillDirs: string[];
  /** Resolved Team children by declaration order (ADR-0008). */
  children: ResolvedChild[];
}

function resolveInstalledEntry(
  source: string,
  installed: InstalledPackage,
  cwd: string,
  depth: number,
): LockAgentEntry {
  const { manifest } = validatePackage(installed.dir);
  const skills: LockSkillEntry[] = [];
  for (const skill of manifest.skills) {
    if (skill.kind !== "git") continue;
    const s = installSource(skill.source, cwd);
    skills.push({ source: skill.source, commit: s.commit, digest: s.digest });
  }
  const agents: LockChildEntry[] = [];
  for (const child of manifest.agents) {
    if (depth >= MAX_TEAM_DEPTH) {
      throw new AiconError(
        `AGENT nesting exceeds the maximum depth of ${MAX_TEAM_DEPTH}: "${child.alias}" declared by ${manifest.name}`,
        ExitCode.Resolution,
      );
    }
    let childEntry: LockAgentEntry;
    if (child.kind === "git") {
      childEntry = resolveInstalledEntry(child.source, installSource(child.source, cwd), cwd, depth + 1);
    } else {
      // Bundled child: pin its subtree as its own cached package. It ships
      // with the parent, so it shares the parent's commit.
      const childDir = resolveInside(installed.dir, child.source, "AGENT");
      const childInstalled = installDirToCache(childDir, installed.commit);
      childEntry = resolveInstalledEntry(child.source, childInstalled, cwd, depth + 1);
    }
    agents.push({ alias: child.alias, ...childEntry });
  }
  return { source, commit: installed.commit, digest: installed.digest, skills, agents };
}

/**
 * Resolve an agent source (its git skills and Team children, recursively)
 * into a lock entry, installing everything into the cache.
 */
export function resolveAgentSource(source: string, cwd: string): LockAgentEntry {
  return resolveInstalledEntry(source, installSource(source, cwd), cwd, 0);
}

/** Deep equality for lock entries, including skills and Team children. */
export function sameLockEntry(a: LockAgentEntry, b: LockAgentEntry): boolean {
  if (a.source !== b.source || a.commit !== b.commit || a.digest !== b.digest) return false;
  if (a.skills.length !== b.skills.length) return false;
  for (let i = 0; i < a.skills.length; i++) {
    const x = a.skills[i]!;
    const y = b.skills[i]!;
    if (x.source !== y.source || x.commit !== y.commit || x.digest !== y.digest) return false;
  }
  const ac = a.agents ?? [];
  const bc = b.agents ?? [];
  if (ac.length !== bc.length) return false;
  for (let i = 0; i < ac.length; i++) {
    if (ac[i]!.alias !== bc[i]!.alias || !sameLockEntry(ac[i]!, bc[i]!)) return false;
  }
  return true;
}
