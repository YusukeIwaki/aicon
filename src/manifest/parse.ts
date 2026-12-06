import { AiconError, ExitCode } from "../errors.ts";
import type { AgentManifest, AgentRef, McpSpec, RequireSpec, SkillRef } from "./types.ts";

export const MAX_AGENTFILE_BYTES = 64 * 1024;
export const MAX_PACKAGE_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_INPUT_FILE_BYTES = 5 * 1024 * 1024;

const NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]*$/;
const KNOWN = new Set([
  "VERSION", "FROM", "NAME", "DESCRIPTION", "REQUIRE",
  "ENV", "SECRET", "SKILL", "MCP", "AGENT", "PROMPT",
]);

function err(line: number, message: string): AiconError {
  return new AiconError(`Agentfile:${line}: ${message}`, ExitCode.Usage);
}

/** Package-relative path: no absolute paths, no escaping the package root. */
export function assertPackageRelative(p: string, line: number, what: string): void {
  if (p.length === 0) throw err(line, `${what} must not be empty`);
  if (p.startsWith("/") || p.startsWith("~") || /^[A-Za-z]:/.test(p)) {
    throw err(line, `${what} must be a package-relative path, got: ${p}`);
  }
  if (/\s/.test(p)) throw err(line, `${what} must not contain whitespace: ${p}`);
  const parts = p.split("/");
  let depth = 0;
  for (const part of parts) {
    if (part === "..") {
      depth--;
      if (depth < 0) throw err(line, `${what} escapes the package directory: ${p}`);
    } else if (part !== "." && part !== "") {
      depth++;
    }
  }
}

function parseJsonArgv(text: string, line: number, what: string): string[] {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw err(line, `${what} must be a JSON array of strings`);
  }
  if (!Array.isArray(value) || value.length === 0 || value.some((v) => typeof v !== "string" || v.length === 0)) {
    throw err(line, `${what} must be a non-empty JSON array of strings`);
  }
  return value as string[];
}

/**
 * Parse `REQUIRE <cmd>` or `REQUIRE <cmd> -- <comment...>`.
 * A standalone `--` starts a free-form comment: everything after it is kept
 * verbatim as the requirement's hint (e.g. "-- refer https://…",
 * "-- refer: https://…", "-- internal tool for my org: https://…").
 * aicon does not interpret the comment; it only surfaces it on failure.
 */
function parseRequire(rest: string, line: number): RequireSpec {
  const trimmed = rest.trim();
  const withComment = trimmed.match(/^(\S+)\s+--\s+(\S[\s\S]*)$/);
  if (withComment) {
    return { command: withComment[1]!, hint: withComment[2]!.trim(), line };
  }
  if (/^\S+\s+--\s*$/.test(trimmed)) {
    throw err(line, `REQUIRE comment after "--" must not be empty`);
  }
  if (/\s/.test(trimmed) || trimmed.length === 0) {
    throw err(line, `REQUIRE expects one command name, optionally followed by "-- <comment>"`);
  }
  return { command: trimmed, line };
}

export function parseAgentfile(text: string): AgentManifest {
  if (new TextEncoder().encode(text).length > MAX_AGENTFILE_BYTES) {
    throw new AiconError(`Agentfile exceeds ${MAX_AGENTFILE_BYTES} bytes`, ExitCode.Usage);
  }
  const lines = text.split(/\r\n|\r|\n/);
  let version: number | undefined;
  let engine: AgentManifest["engine"] | undefined;
  let model: string | undefined;
  let name: string | undefined;
  let description: string | undefined;
  let promptPath: string | undefined;
  const requires: RequireSpec[] = [];
  const requireSeen = new Set<string>();
  const env: string[] = [];
  const secrets: string[] = [];
  const envSeen = new Set<string>();
  const skills: SkillRef[] = [];
  const mcp: McpSpec[] = [];
  const mcpSeen = new Set<string>();
  const agents: AgentRef[] = [];
  const agentSeen = new Set<string>();

  lines.forEach((raw, i) => {
    const line = i + 1;
    const trimmed = raw.trim();
    if (trimmed === "" || trimmed.startsWith("#")) return;
    const spaceAt = trimmed.search(/\s/);
    const keyword = spaceAt === -1 ? trimmed : trimmed.slice(0, spaceAt);
    const rest = spaceAt === -1 ? "" : trimmed.slice(spaceAt + 1).trim();
    if (!KNOWN.has(keyword)) throw err(line, `unknown instruction: ${keyword}`);

    switch (keyword) {
      case "VERSION": {
        if (version !== undefined) throw err(line, "duplicate VERSION");
        if (rest !== "1") throw err(line, `unsupported VERSION: ${rest || "(empty)"} (only 1 is supported)`);
        version = 1;
        break;
      }
      case "FROM": {
        if (engine !== undefined) throw err(line, "duplicate FROM");
        const colon = rest.indexOf(":");
        const eng = colon === -1 ? rest : rest.slice(0, colon);
        const mod = colon === -1 ? "default" : rest.slice(colon + 1);
        if (eng !== "codex" && eng !== "claude" && eng !== "muse") {
          throw err(line, `FROM engine must be "codex", "claude" or "muse", got: ${eng || "(empty)"}`);
        }
        if (mod.length === 0 || /\s/.test(rest)) throw err(line, `invalid FROM: ${rest}`);
        engine = eng;
        model = mod;
        break;
      }
      case "NAME": {
        if (name !== undefined) throw err(line, "duplicate NAME");
        if (!NAME_RE.test(rest)) throw err(line, `NAME must match ${NAME_RE.source}, got: ${rest}`);
        name = rest;
        break;
      }
      case "DESCRIPTION": {
        if (description !== undefined) throw err(line, "duplicate DESCRIPTION");
        if (rest.length === 0) throw err(line, "DESCRIPTION must not be empty");
        description = rest;
        break;
      }
      case "REQUIRE": {
        const req = parseRequire(rest, line);
        if (requireSeen.has(req.command)) throw err(line, `duplicate REQUIRE: ${req.command}`);
        requireSeen.add(req.command);
        requires.push(req);
        break;
      }
      case "ENV":
      case "SECRET": {
        if (!ENV_NAME_RE.test(rest)) throw err(line, `${keyword} must be an environment variable name, got: ${rest}`);
        if (envSeen.has(rest)) throw err(line, `duplicate environment variable declaration: ${rest}`);
        envSeen.add(rest);
        (keyword === "ENV" ? env : secrets).push(rest);
        break;
      }
      case "SKILL": {
        if (rest.length === 0 || /\s/.test(rest)) throw err(line, `SKILL expects one path or git ref`);
        const kind = rest.startsWith("github:") || rest.startsWith("git:") ? "git" : "local";
        if (kind === "local") assertPackageRelative(rest, line, "SKILL");
        skills.push({ source: rest, kind, line });
        break;
      }
      case "MCP": {
        const parts = rest.split(/\s+/);
        const [mcpName, transport, ...tail] = parts;
        if (!mcpName || !NAME_RE.test(mcpName)) throw err(line, `MCP name must match ${NAME_RE.source}`);
        if (mcpSeen.has(mcpName)) throw err(line, `duplicate MCP name: ${mcpName}`);
        mcpSeen.add(mcpName);
        if (transport === "stdio") {
          mcp.push({ name: mcpName, transport: "stdio", argv: parseJsonArgv(tail.join(" "), line, "MCP stdio argv"), line });
        } else if (transport === "existing") {
          if (tail.length > 0) throw err(line, "MCP existing takes no further arguments");
          mcp.push({ name: mcpName, transport: "existing", line });
        } else if (transport === "http") {
          const url = tail.join(" ");
          let parsed: URL;
          try {
            parsed = new URL(url);
          } catch {
            throw err(line, `MCP http expects a URL, got: ${url}`);
          }
          if (parsed.protocol !== "https:") throw err(line, `MCP http URL must use https, got: ${url}`);
          if (parsed.username || parsed.password) throw err(line, `MCP http URL must not embed credentials`);
          mcp.push({ name: mcpName, transport: "http", url, line });
        } else {
          throw err(line, `MCP transport must be "stdio", "http" or "existing", got: ${transport ?? "(empty)"}`);
        }
        break;
      }
      case "AGENT": {
        const parts = rest.split(/\s+/).filter((p) => p.length > 0);
        if (parts.length !== 2) throw err(line, "AGENT expects an alias and one source ref");
        const [alias, source] = parts as [string, string];
        if (!NAME_RE.test(alias)) throw err(line, `AGENT alias must match ${NAME_RE.source}, got: ${alias}`);
        if (agentSeen.has(alias)) throw err(line, `duplicate AGENT alias: ${alias}`);
        agentSeen.add(alias);
        // Like SKILL: git refs are external; anything else is a child package
        // bundled inside this package and must stay package-relative.
        const kind = source.startsWith("github:") || source.startsWith("git:") ? "git" : "local";
        if (kind === "local") assertPackageRelative(source, line, "AGENT");
        agents.push({ alias, source, kind, line });
        break;
      }
      case "PROMPT": {
        if (promptPath !== undefined) throw err(line, "duplicate PROMPT");
        assertPackageRelative(rest, line, "PROMPT");
        promptPath = rest;
        break;
      }
    }
  });

  if (version === undefined) throw err(lines.length, "missing required VERSION");
  if (engine === undefined || model === undefined) throw err(lines.length, "missing required FROM");
  if (name === undefined) throw err(lines.length, "missing required NAME");
  if (promptPath === undefined) throw err(lines.length, "missing required PROMPT");
  // Team runs inject aicon's own MCP server under the reserved name "aicon";
  // a user-declared server with that name would collide (ADR-0008).
  const reserved = agents.length > 0 ? mcp.find((m) => m.name === "aicon") : undefined;
  if (reserved) throw err(reserved.line, 'MCP name "aicon" is reserved when AGENT is declared');

  return {
    version: 1, engine, model, name, description, requires,
    env, secrets, skills, mcp, agents, promptPath,
  };
}
