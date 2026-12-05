import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { AiconError, ExitCode } from "../errors.ts";
import { MAX_PACKAGE_FILE_BYTES } from "../manifest/parse.ts";

const MAX_PACKAGE_FILES = 2000;

/** List regular files under dir (posix relative paths, sorted). Symlinks rejected. */
export function listPackageFiles(rootDir: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".git") continue;
      const full = join(dir, entry.name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        throw new AiconError(`symlinks are not allowed in a package: ${relative(rootDir, full)}`, ExitCode.Usage);
      }
      if (st.isDirectory()) walk(full);
      else if (st.isFile()) out.push(relative(rootDir, full).split("\\").join("/"));
    }
  };
  walk(rootDir);
  out.sort();
  if (out.length > MAX_PACKAGE_FILES) {
    throw new AiconError(`package has too many files (>${MAX_PACKAGE_FILES})`, ExitCode.Usage);
  }
  return out;
}

/**
 * Canonical package digest (ADR-0002): sha256 over sorted entries of
 * `<posix-relative-path>\0<mode>\0<sha256hex(content)>\n`,
 * where mode is "x" when any execute bit is set, otherwise "-".
 */
export function computeDigest(rootDir: string): string {
  const files = listPackageFiles(rootDir);
  const h = createHash("sha256");
  for (const rel of files) {
    const full = join(rootDir, rel);
    const st = lstatSync(full);
    if (st.size > MAX_PACKAGE_FILE_BYTES) {
      throw new AiconError(`file exceeds ${MAX_PACKAGE_FILE_BYTES} bytes: ${rel}`, ExitCode.Usage);
    }
    const contentHash = createHash("sha256").update(readFileSync(full)).digest("hex");
    const mode = (st.mode & 0o111) !== 0 ? "x" : "-";
    h.update(`${rel}\0${mode}\0${contentHash}\n`);
  }
  return `sha256:${h.digest("hex")}`;
}

export function digestHex(digest: string): string {
  return digest.replace(/^sha256:/, "");
}
