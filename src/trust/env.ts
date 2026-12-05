import { AiconError, ExitCode } from "../errors.ts";
import type { AgentManifest } from "../manifest/types.ts";

/**
 * Variables always passed to runtime children (spec section 11):
 * terminal/locale basics plus the variables the existing CLI logins need.
 * Everything else on the host is withheld unless the Agentfile declares it
 * via ENV/SECRET. Values are never printed by aicon.
 */
export const BASE_ENV_ALLOWLIST = [
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM",
  "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME",
  "SSH_AUTH_SOCK", "COLORTERM",
  // Existing CLI authentication/configuration (login reuse is a Phase 1 requirement).
  "CODEX_HOME", "CLAUDE_CONFIG_DIR", "OPENAI_API_KEY", "ANTHROPIC_API_KEY",
] as const;

export function missingDeclaredEnv(manifest: AgentManifest, hostEnv: NodeJS.ProcessEnv): string[] {
  return [...manifest.env, ...manifest.secrets].filter((name) => !hostEnv[name]);
}

export function assertDeclaredEnv(manifest: AgentManifest, hostEnv: NodeJS.ProcessEnv): void {
  const missing = missingDeclaredEnv(manifest, hostEnv);
  if (missing.length > 0) {
    throw new AiconError(
      `missing required environment variable(s): ${missing.join(", ")}`,
      ExitCode.MissingDependency,
    );
  }
}

export function buildChildEnv(
  manifest: AgentManifest,
  hostEnv: NodeJS.ProcessEnv,
  extraPathDirs: string[],
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of BASE_ENV_ALLOWLIST) {
    const v = hostEnv[name];
    if (v !== undefined) env[name] = v;
  }
  for (const name of [...manifest.env, ...manifest.secrets]) {
    const v = hostEnv[name];
    if (v !== undefined) env[name] = v;
  }
  if (extraPathDirs.length > 0) {
    env["PATH"] = [...extraPathDirs, env["PATH"] ?? ""].filter(Boolean).join(":");
  }
  return env;
}

/** Setup runs without business secrets (spec section 11). */
export function buildSetupEnv(
  manifest: AgentManifest,
  hostEnv: NodeJS.ProcessEnv,
  extraPathDirs: string[],
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of BASE_ENV_ALLOWLIST) {
    const v = hostEnv[name];
    if (v !== undefined) env[name] = v;
  }
  for (const name of manifest.env) {
    const v = hostEnv[name];
    if (v !== undefined) env[name] = v;
  }
  delete env["OPENAI_API_KEY"];
  delete env["ANTHROPIC_API_KEY"];
  if (extraPathDirs.length > 0) {
    env["PATH"] = [...extraPathDirs, env["PATH"] ?? ""].filter(Boolean).join(":");
  }
  return env;
}

/** Values that must be masked in events/errors: declared secrets + API keys. */
export function secretValues(manifest: AgentManifest, hostEnv: NodeJS.ProcessEnv): string[] {
  const names = [...manifest.secrets, "OPENAI_API_KEY", "ANTHROPIC_API_KEY"];
  return names.map((n) => hostEnv[n]).filter((v): v is string => !!v && v.length >= 4);
}

export function redact(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets) out = out.split(s).join("***");
  return out;
}
