import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { AiconError, ExitCode } from "../errors.ts";
import type { SourceRef } from "./ref.ts";

function git(args: string[], cwd: string, what: string): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  if (r.error) throw new AiconError(`failed to run git (${what}): ${r.error.message}`, ExitCode.Resolution);
  if (r.status !== 0) {
    const detail = (r.stderr ?? "").trim().split("\n").slice(0, 3).join(" ");
    throw new AiconError(`git ${what} failed: ${detail}`, ExitCode.Resolution);
  }
  return (r.stdout ?? "").trim();
}

export interface FetchedPackage {
  /** Staging directory holding the package files (caller installs & cleans up). */
  stagingDir: string;
  commit: string | null;
  cleanup: () => void;
}

/**
 * Fetch a source into a fresh staging directory. Nothing is executed.
 * Git sources are cloned and checked out at the commit the ref resolves to;
 * only the requested subdirectory is taken as the package.
 */
export function fetchSource(ref: SourceRef): FetchedPackage {
  const staging = mkdtempSync(join(tmpdir(), "aicon-fetch-"));
  const cleanup = () => rmSync(staging, { recursive: true, force: true });
  try {
    if (ref.kind === "local") {
      const src = ref.subdir ? join(ref.path, ref.subdir) : ref.path;
      if (!existsSync(src)) throw new AiconError(`local source not found: ${src}`, ExitCode.Resolution);
      let commit: string | null = null;
      if (existsSync(join(ref.path, ".git"))) {
        commit = git(["rev-parse", `${ref.ref ?? "HEAD"}^{commit}`], ref.path, "rev-parse");
        if (ref.ref) {
          const work = join(staging, ".work");
          git(["clone", "--no-checkout", "--quiet", ref.path, work], staging, "clone");
          git(["checkout", "--quiet", commit], work, "checkout");
          copyTree(join(work, ref.subdir), join(staging, "pkg"));
          rmSync(work, { recursive: true, force: true });
        } else {
          copyTree(src, join(staging, "pkg"));
        }
      } else {
        copyTree(src, join(staging, "pkg"));
      }
      return { stagingDir: join(staging, "pkg"), commit, cleanup };
    }
    const work = join(staging, ".work");
    git(["clone", "--no-checkout", "--quiet", ref.url, work], staging, "clone");
    const commit = git(["rev-parse", `${ref.ref}^{commit}`], work, "rev-parse");
    git(["checkout", "--quiet", commit], work, "checkout");
    const srcDir = ref.subdir ? join(work, ref.subdir) : work;
    const srcReal = resolve(srcDir);
    if (!srcReal.startsWith(resolve(work) + sep) && srcReal !== resolve(work)) {
      throw new AiconError(`subdir escapes the repository: ${ref.subdir}`, ExitCode.Resolution);
    }
    if (!existsSync(srcDir)) throw new AiconError(`subdir not found in repository: ${ref.subdir}`, ExitCode.Resolution);
    copyTree(srcDir, join(staging, "pkg"));
    rmSync(work, { recursive: true, force: true });
    return { stagingDir: join(staging, "pkg"), commit, cleanup };
  } catch (e) {
    cleanup();
    throw e;
  }
}

function copyTree(src: string, dst: string): void {
  cpSync(src, dst, {
    recursive: true,
    filter: (s) => !s.split(sep).includes(".git"),
  });
}
