import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { AiconError, ExitCode } from "../errors.ts";

export type SourceRef =
  | { kind: "git"; url: string; subdir: string; ref: string; raw: string }
  | { kind: "local"; path: string; subdir: string; ref: string | null; raw: string };

/**
 * Source references:
 *   github:owner/repo//subdir@ref   (ref required; resolved to a commit)
 *   git:<url-or-path>//subdir@ref   (ref required)
 *   ./local/path  or  /abs/path      (local directory; `@ref` optional)
 */
export function parseSourceRef(raw: string, cwd: string): SourceRef {
  if (raw.startsWith("github:")) {
    const rest = raw.slice("github:".length);
    const { head, subdir, ref } = splitSubdirRef(rest, raw);
    const parts = head.split("/");
    if (parts.length !== 2 || parts.some((p) => p.length === 0)) {
      throw new AiconError(`invalid github ref (expected github:owner/repo//subdir@ref): ${raw}`, ExitCode.Usage);
    }
    const base = process.env["AICON_GITHUB_BASE"] ?? "https://github.com";
    return { kind: "git", url: `${base}/${parts[0]}/${parts[1]}.git`, subdir, ref, raw };
  }
  if (raw.startsWith("git:")) {
    const rest = raw.slice("git:".length);
    const { head, subdir, ref } = splitSubdirRef(rest, raw);
    if (head.length === 0) throw new AiconError(`invalid git ref: ${raw}`, ExitCode.Usage);
    const url = head.includes("://") || head.includes("@") ? head : resolve(cwd, head);
    return { kind: "git", url, subdir, ref, raw };
  }
  const at = raw.lastIndexOf("@");
  const hasRef = at > 0 && !raw.slice(at + 1).includes("/") && existsSync(resolve(cwd, raw.slice(0, at)));
  const pathPart = hasRef ? raw.slice(0, at) : raw;
  const path = resolve(cwd, pathPart);
  if (!existsSync(path)) {
    throw new AiconError(`source not found (expected github:/git: ref or local path): ${raw}`, ExitCode.Usage);
  }
  return { kind: "local", path, subdir: "", ref: hasRef ? raw.slice(at + 1) : null, raw };
}

function splitSubdirRef(rest: string, raw: string): { head: string; subdir: string; ref: string } {
  const at = rest.lastIndexOf("@");
  if (at === -1 || at === rest.length - 1) {
    throw new AiconError(`git refs require an explicit @ref (tag, branch or commit): ${raw}`, ExitCode.Usage);
  }
  const ref = rest.slice(at + 1);
  const beforeRef = rest.slice(0, at);
  const dd = beforeRef.indexOf("//", beforeRef.indexOf("://") === -1 ? 0 : beforeRef.indexOf("://") + 3);
  if (dd === -1) return { head: beforeRef, subdir: "", ref };
  return { head: beforeRef.slice(0, dd), subdir: beforeRef.slice(dd + 2), ref };
}
