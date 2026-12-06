#!/usr/bin/env bun
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { AiconError, ExitCode, usageError } from "./errors.ts";
import { EventSink, printHintsToStdout, type OutputMode } from "./events/events.ts";
import { MAX_INPUT_FILE_BYTES } from "./manifest/parse.ts";
import { findProjectDir, loadProjectManifest } from "./manifest/project.ts";
import { validatePackage } from "./manifest/validate.ts";
import { resolveAgent } from "./package/resolve.ts";
import {
  aiconHome, readAliases, readLockFile, resolveAgentSource, sameLockEntry, verifyCached, writeAliases, writeLockFile,
} from "./package/store.ts";
import { museMcpWorkspaceWarning } from "./runtime/muse.ts";
import { probeVersion } from "./runtime/process.ts";
import { executeAgent } from "./session/session.ts";
import { serveTeamMcp } from "./team/mcp-server.ts";
import { resumeWorkflow, runWorkflow, type WorkflowRunOptions } from "./workflow/workflow.ts";
import { checkRequires, requireHints } from "./requirements.ts";
import { buildChildEnv } from "./trust/env.ts";
import { approve, isTrusted, revoke } from "./trust/trust.ts";
import type { LockFile } from "./manifest/types.ts";
import type { ResolvedAgent, ResolvedChild } from "./package/store.ts";

const VERSION = "0.1.0";

const HELP = `aicon ${VERSION} - declare AI agents as code, run them on existing CLI agents

Usage:
  aicon validate PATH                     Validate an Agentfile/package (no network, no execution)
  aicon pull REF --as NAME                Fetch a package (github:/git:/local path) and register an alias
  aicon install [--locked]                Resolve aicon.yml into aicon.lock.json (or verify with --locked)
  aicon list                              List available agents
  aicon inspect NAME [--json]             Show resolved definition and trust state
  aicon run NAME [--file PATH] [-- PROMPT]      Start an interactive session (TTY required)
  aicon exec NAME [--stdin | --file PATH] [--output text|jsonl] [--timeout SEC] [-- PROMPT]
                                          Run a non-interactive session
  aicon update NAME [--yes]               Re-resolve an agent source and update alias/lock
  aicon trust approve NAME [--yes]        Approve the exact resolved configuration
  aicon trust revoke NAME                 Revoke approval
  aicon doctor [NAME]                     Diagnose tools and (optionally) an agent's requirements
  aicon workflow run NAME [--output text|jsonl] [--timeout SEC] [--yes]
                                          Run a workflow declared in aicon.yml
  aicon workflow resume RUN_ID [--output text|jsonl] [--timeout SEC] [--yes]
                                          Resume a paused or failed workflow run
  aicon sessions list                     List past session metadata
  aicon sessions show ID                  Show one session's metadata
  aicon --help | --version

REQUIRE hints: "REQUIRE <cmd> -- <comment>" attaches a free-form comment
(e.g. "-- refer https://…" or "-- internal tool for my org: https://…").
When the command is missing, aicon prints the comment to stdout (or in the
request.failed JSONL event) so the calling agent can set the tool up itself.

Environment:
  AICON_HOME        State directory (default: ~/.aicon)
  AICON_CODEX_BIN   Override the codex executable (used by tests)
  AICON_CLAUDE_BIN  Override the claude executable (used by tests)
  AICON_MUSE_BIN    Override the muse executable (used by tests)
  AICON_MUSE_TRUST_FILE  Override muse's trust.json path (used by tests)
`;

interface ParsedArgs {
  positionals: string[];
  flags: Map<string, string | true>;
  afterDashDash: string[];
}

function parseArgs(argv: string[], valueFlags: Set<string>): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | true>();
  const after: string[] = [];
  let seenDashDash = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (seenDashDash) { after.push(arg); continue; }
    if (arg === "--") { seenDashDash = true; continue; }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      if (eq !== -1) {
        flags.set(name, arg.slice(eq + 1));
      } else if (valueFlags.has(name)) {
        const v = argv[++i];
        if (v === undefined) throw usageError(`--${name} requires a value`);
        flags.set(name, v);
      } else {
        flags.set(name, true);
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags, afterDashDash: after };
}

function flagStr(p: ParsedArgs, name: string): string | undefined {
  const v = p.flags.get(name);
  return typeof v === "string" ? v : undefined;
}

async function confirm(question: string, yes: boolean): Promise<boolean> {
  if (yes) return true;
  if (!process.stdin.isTTY) {
    throw usageError("this action needs confirmation: run it in a terminal, or pass --yes after reviewing with inspect");
  }
  process.stdout.write(`${question} [y/N] `);
  for await (const line of consoleIn()) {
    return line.trim().toLowerCase() === "y";
  }
  return false;
}

async function* consoleIn(): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buf = "";
  for await (const chunk of Bun.stdin.stream()) {
    buf += decoder.decode(chunk as Uint8Array);
    const nl = buf.indexOf("\n");
    if (nl !== -1) { yield buf.slice(0, nl); return; }
  }
  if (buf) yield buf;
}

function readInputFile(path: string, cwd: string): string {
  const abs = resolve(cwd, path);
  if (!existsSync(abs)) throw usageError(`input file not found: ${path}`);
  const st = statSync(abs);
  if (!st.isFile()) throw usageError(`input file is not a regular file: ${path}`);
  if (st.size > MAX_INPUT_FILE_BYTES) throw usageError(`input file exceeds ${MAX_INPUT_FILE_BYTES} bytes: ${path}`);
  const buf = readFileSync(abs);
  if (buf.includes(0)) throw usageError(`input file looks like binary (UTF-8 text only in MVP): ${path}`);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    throw usageError(`input file is not valid UTF-8: ${path}`);
  }
}

function cmdValidate(p: ParsedArgs): number {
  const path = p.positionals[0];
  if (!path) throw usageError("usage: aicon validate PATH");
  const { manifest } = validatePackage(resolve(process.cwd(), path));
  process.stdout.write(`ok: ${manifest.name} (${manifest.engine}:${manifest.model})\n`);
  return ExitCode.Ok;
}

function cmdPull(p: ParsedArgs, cwd: string): number {
  const ref = p.positionals[0];
  if (!ref) throw usageError("usage: aicon pull REF --as NAME");
  const entry = resolveAgentSource(ref, cwd);
  const { manifest } = validatePackage(verifyCached(entry.digest));
  const alias = flagStr(p, "as") ?? manifest.name;
  if (!/^[a-z0-9][a-z0-9-]*$/.test(alias)) throw usageError(`invalid alias: ${alias}`);
  const aliases = readAliases();
  const existing = aliases[alias];
  if (existing && existing.digest !== entry.digest) {
    throw new AiconError(
      `alias "${alias}" already exists with a different package; use "aicon update ${alias}"`,
      ExitCode.Resolution,
    );
  }
  aliases[alias] = entry;
  writeAliases(aliases);
  process.stdout.write(`pulled ${alias} ${entry.digest}${entry.commit ? ` (${entry.commit.slice(0, 12)})` : ""}\n`);
  process.stdout.write(`next: aicon inspect ${alias} && aicon trust approve ${alias}\n`);
  return ExitCode.Ok;
}

function cmdInstall(p: ParsedArgs, cwd: string): number {
  const locked = p.flags.has("locked");
  const projectDir = findProjectDir(cwd) ?? cwd;
  const project = loadProjectManifest(projectDir);
  const existing = readLockFile(projectDir);
  if (locked && !existing) {
    throw new AiconError("--locked requires an existing aicon.lock.json; run \"aicon install\" first", ExitCode.Resolution);
  }
  const resolved: LockFile = { version: 1, agents: {} };
  for (const agent of project.agents) {
    const entry = resolveAgentSource(agent.from, projectDir);
    resolved.agents[agent.alias] = entry;
    if (locked) {
      const want = existing!.agents[agent.alias];
      if (!want) throw new AiconError(`agent "${agent.alias}" is missing from aicon.lock.json (--locked)`, ExitCode.Resolution);
      if (!sameLockEntry(want, entry)) {
        throw new AiconError(
          `lock mismatch for "${agent.alias}": locked ${want.digest} / ${want.commit}, resolved ${entry.digest} / ${entry.commit} (--locked does not update)`,
          ExitCode.Resolution,
        );
      }
    }
  }
  if (!locked) writeLockFile(projectDir, resolved);
  process.stdout.write(locked ? "lock verified\n" : `installed ${project.agents.length} agent(s); wrote aicon.lock.json\n`);
  return ExitCode.Ok;
}

function cmdList(cwd: string): number {
  const lines: string[] = [];
  const projectDir = findProjectDir(cwd);
  if (projectDir) {
    const project = loadProjectManifest(projectDir);
    const lock = readLockFile(projectDir);
    for (const a of project.agents) {
      const e = lock?.agents[a.alias];
      lines.push(`[project] ${a.alias}\t${a.from}\t${e ? `${e.digest.slice(0, 19)}… commit=${(e.commit ?? "-").slice(0, 12)}` : "not locked (run: aicon install)"}`);
    }
    for (const wf of project.workflows) {
      lines.push(`[workflow] ${wf.name}\t${wf.steps.length} step(s): ${wf.steps.map((s) => s.id).join(" -> ")}`);
    }
  }
  for (const [alias, e] of Object.entries(readAliases()).sort()) {
    lines.push(`[global] ${alias}\t${e.source}\t${e.digest.slice(0, 19)}… commit=${(e.commit ?? "-").slice(0, 12)}`);
  }
  process.stdout.write(lines.length ? lines.join("\n") + "\n" : "no agents registered (see: aicon pull)\n");
  return ExitCode.Ok;
}

interface ChildInspectData {
  alias: string;
  source: string;
  commit: string | null;
  digest: string;
  name: string;
  engine: string;
  model: string;
  description: string | null;
  agents: ChildInspectData[];
}

function childInspectData(child: ResolvedChild): ChildInspectData {
  return {
    alias: child.alias,
    source: child.entry.source,
    commit: child.entry.commit,
    digest: child.entry.digest,
    name: child.manifest.name,
    engine: child.manifest.engine,
    model: child.manifest.model,
    description: child.manifest.description ?? null,
    agents: child.children.map(childInspectData),
  };
}

function pushAgentTree(out: string[], children: ChildInspectData[], indent: string): void {
  for (const child of children) {
    out.push(`${indent}agent: ${child.alias} -> ${child.name} (${child.engine}:${child.model}) ${child.digest.slice(0, 19)}…`);
    pushAgentTree(out, child.agents, indent + "  ");
  }
}

function cmdInspect(p: ParsedArgs, cwd: string): number {
  const name = p.positionals[0];
  if (!name) throw usageError("usage: aicon inspect NAME [--json]");
  const agent = resolveAgent(name, cwd);
  const m = agent.manifest;
  const env = buildChildEnv(m, process.env);
  const missing = new Set(checkRequires(m, env["PATH"] ?? "").map((x) => x.spec.command));
  const data = {
    name: agent.alias,
    origin: agent.origin,
    source: agent.entry.source,
    commit: agent.entry.commit,
    digest: agent.entry.digest,
    engine: m.engine,
    model: m.model,
    description: m.description ?? null,
    trusted: isTrusted(agent),
    requires: m.requires.map((r) => ({ command: r.command, hint: r.hint ?? null, found: !missing.has(r.command) })),
    env: m.env,
    secrets: m.secrets,
    skills: agent.entry.skills.map((s) => s.source).concat(
      m.skills.filter((s) => s.kind === "local").map((s) => s.source),
    ),
    mcp: m.mcp.map((x) => x.transport === "stdio"
      ? { name: x.name, transport: x.transport, argv: x.argv }
      : x.transport === "http"
        ? { name: x.name, transport: x.transport, url: x.url }
        : { name: x.name, transport: x.transport }),
    prompt: m.promptPath,
    projectInstruction: agent.projectInstructionPath ?? null,
    agents: agent.children.map(childInspectData),
  };
  if (p.flags.has("json")) {
    process.stdout.write(JSON.stringify(data, null, 2) + "\n");
    return ExitCode.Ok;
  }
  const out: string[] = [
    `${data.name} (${data.origin})`,
    `  source: ${data.source}`,
    `  commit: ${data.commit ?? "-"}`,
    `  digest: ${data.digest}`,
    `  runtime: ${data.engine}:${data.model}`,
    `  trusted: ${data.trusted}`,
  ];
  if (data.description) out.push(`  description: ${data.description}`);
  for (const r of data.requires) {
    out.push(`  require: ${r.command} ${r.found ? "(found)" : "(MISSING)"}${r.hint ? ` -- ${r.hint}` : ""}`);
  }
  for (const e of data.env) out.push(`  env: ${e}`);
  for (const s of data.secrets) out.push(`  secret: ${s} (value hidden)`);
  for (const s of data.skills) out.push(`  skill: ${s}`);
  for (const x of data.mcp) {
    out.push(x.transport === "stdio"
      ? `  mcp: ${x.name} stdio ${JSON.stringify(x.argv)}`
      : x.transport === "http"
        ? `  mcp: ${x.name} http ${x.url}`
        : `  mcp: ${x.name} existing (runtime-configured)`);
  }
  pushAgentTree(out, data.agents, "  ");
  out.push(`  prompt: ${data.prompt}`);
  process.stdout.write(out.join("\n") + "\n");
  return ExitCode.Ok;
}

async function cmdRunExec(kind: "run" | "exec", p: ParsedArgs, cwd: string): Promise<number> {
  const name = p.positionals[0];
  if (!name) throw usageError(`usage: aicon ${kind} NAME [-- PROMPT]`);
  const file = flagStr(p, "file");
  const useStdin = p.flags.has("stdin");
  if (useStdin && file) throw usageError("--stdin and --file cannot be used together");
  if (kind === "run" && useStdin) throw usageError("--stdin is only supported by exec");
  const outputRaw = flagStr(p, "output") ?? "text";
  if (outputRaw !== "text" && outputRaw !== "jsonl") throw usageError(`--output must be text or jsonl, got: ${outputRaw}`);
  if (kind === "run" && outputRaw === "jsonl") throw usageError("--output jsonl is only supported by exec in the MVP");
  const output = outputRaw as OutputMode;

  if (kind === "run" && !(process.stdin.isTTY && process.stdout.isTTY)) {
    throw usageError("run requires a TTY; use exec for non-interactive use");
  }
  let inputText: string | undefined;
  if (file) inputText = readInputFile(file, cwd);
  if (useStdin) inputText = await Bun.stdin.text();

  const agent = resolveAgent(name, cwd);
  const timeoutSec = flagStr(p, "timeout");
  const timeoutMs = timeoutSec === undefined ? null : Number(timeoutSec) * 1000;
  if (timeoutMs !== null && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
    throw usageError(`--timeout must be a positive number of seconds`);
  }
  return executeAgent(agent, {
    mode: kind === "run" ? "interactive" : "headless",
    userPrompt: p.afterDashDash.join(" "),
    inputText,
    output,
    timeoutMs,
    cwd,
  });
}

async function cmdUpdate(p: ParsedArgs, cwd: string): Promise<number> {
  const name = p.positionals[0];
  if (!name) throw usageError("usage: aicon update NAME [--yes]");
  const current = resolveAgent(name, cwd);
  const fresh = resolveAgentSource(current.entry.source, cwd);
  if (sameLockEntry(fresh, current.entry)) {
    process.stdout.write(`up to date: ${name} ${fresh.digest}\n`);
    return ExitCode.Ok;
  }
  process.stdout.write(
    `update ${name}:\n  commit: ${current.entry.commit ?? "-"} -> ${fresh.commit ?? "-"}\n  digest: ${current.entry.digest} -> ${fresh.digest}\n`,
  );
  if (!(await confirm("Apply this update? (re-approval will be required)", p.flags.has("yes")))) {
    process.stdout.write("update cancelled; existing alias/lock kept\n");
    return ExitCode.Ok;
  }
  if (current.origin === "project") {
    const projectDir = findProjectDir(cwd)!;
    const lock = readLockFile(projectDir) ?? { version: 1 as const, agents: {} };
    lock.agents[name] = fresh;
    writeLockFile(projectDir, lock);
  } else {
    const aliases = readAliases();
    aliases[name] = fresh;
    writeAliases(aliases);
  }
  process.stdout.write(`updated: ${name}\n`);
  return ExitCode.Ok;
}

async function cmdTrust(p: ParsedArgs, cwd: string): Promise<number> {
  const [action, name] = p.positionals;
  if ((action !== "approve" && action !== "revoke") || !name) {
    throw usageError("usage: aicon trust approve NAME [--yes] | aicon trust revoke NAME");
  }
  const agent = resolveAgent(name, cwd);
  if (action === "revoke") {
    process.stdout.write(revoke(agent) ? `trust revoked: ${name}\n` : `no trust record for: ${name}\n`);
    return ExitCode.Ok;
  }
  cmdInspect({ positionals: [name], flags: new Map(), afterDashDash: [] }, cwd);
  if (!(await confirm(`Trust this exact configuration of "${name}"?`, p.flags.has("yes")))) {
    process.stdout.write("not approved\n");
    return ExitCode.Trust;
  }
  const digest = approve(agent);
  process.stdout.write(`trusted: ${name} (${digest})\n`);
  return ExitCode.Ok;
}

function cmdDoctor(p: ParsedArgs, cwd: string): number {
  const rows: Array<[string, string]> = [
    ["aicon", VERSION],
    ["bun", Bun.version],
    ["AICON_HOME", aiconHome()],
    ["git", probeVersion("git") ?? "NOT FOUND"],
    ["codex", probeVersion(process.env["AICON_CODEX_BIN"] ?? "codex") ?? "not found"],
    ["claude", probeVersion(process.env["AICON_CLAUDE_BIN"] ?? "claude") ?? "not found"],
    ["muse", probeVersion(process.env["AICON_MUSE_BIN"] ?? "muse") ?? "not found"],
  ];
  for (const [k, v] of rows) process.stdout.write(`${k}: ${v}\n`);
  const name = p.positionals[0];
  if (name) {
    const agent = resolveAgent(name, cwd);
    const env = buildChildEnv(agent.manifest, process.env);
    const missing = checkRequires(agent.manifest, env["PATH"] ?? "");
    process.stdout.write(`agent ${agent.alias}: engine=${agent.manifest.engine} trusted=${isTrusted(agent)}\n`);
    if (missing.length > 0) {
      throw new AiconError(
        `missing required command(s): ${missing.map((x) => x.spec.command).join(", ")}`,
        ExitCode.MissingDependency,
        { hints: requireHints(missing) },
      );
    }
    process.stdout.write("requires: all found\n");
    const mcpWarning = museMcpWorkspaceWarning(agent.manifest, cwd);
    if (mcpWarning) process.stdout.write(`warning: ${mcpWarning}\n`);
  }
  if (rows.find(([k]) => k === "git")?.[1] === "NOT FOUND") return ExitCode.MissingDependency;
  return ExitCode.Ok;
}

function cmdSessions(p: ParsedArgs): number {
  const [action, id] = p.positionals;
  const base = join(aiconHome(), "sessions");
  if (action === "list" || action === undefined) {
    if (!existsSync(base)) { process.stdout.write("no sessions\n"); return ExitCode.Ok; }
    const rows: string[] = [];
    for (const entry of readdirSync(base).sort()) {
      const meta = join(base, entry, "meta.json");
      if (!existsSync(meta)) continue;
      const m = JSON.parse(readFileSync(meta, "utf8")) as Record<string, unknown>;
      rows.push(`${m["id"]}\tagent=${m["agent"]} status=${m["status"]} exit=${m["exitCode"]} started=${m["startedAt"]}`);
    }
    process.stdout.write(rows.length ? rows.join("\n") + "\n" : "no sessions\n");
    return ExitCode.Ok;
  }
  if (action === "show") {
    if (!id) throw usageError("usage: aicon sessions show ID");
    const meta = join(base, id, "meta.json");
    if (!existsSync(meta)) throw usageError(`session not found: ${id}`);
    process.stdout.write(readFileSync(meta, "utf8"));
    return ExitCode.Ok;
  }
  throw usageError("usage: aicon sessions list | aicon sessions show ID");
}

async function cmdWorkflow(p: ParsedArgs, cwd: string): Promise<number> {
  const [action, name] = p.positionals;
  if ((action !== "run" && action !== "resume") || !name) {
    throw usageError("usage: aicon workflow run NAME [--output text|jsonl] [--timeout SEC] [--yes] | aicon workflow resume RUN_ID [--yes]");
  }
  const outputRaw = flagStr(p, "output") ?? "text";
  if (outputRaw !== "text" && outputRaw !== "jsonl") {
    throw usageError(`--output must be text or jsonl, got: ${outputRaw}`);
  }
  const timeoutSec = flagStr(p, "timeout");
  const timeoutMs = timeoutSec === undefined ? null : Number(timeoutSec) * 1000;
  if (timeoutMs !== null && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
    throw usageError("--timeout must be a positive number of seconds");
  }
  const opts: WorkflowRunOptions = {
    output: outputRaw as OutputMode,
    timeoutMs,
    yes: p.flags.has("yes"),
    confirm: (question) => confirm(question, false),
    isTty: Boolean(process.stdin.isTTY && process.stdout.isTTY),
  };
  return action === "run"
    ? runWorkflow(cwd, name, opts)
    : resumeWorkflow(name, cwd, opts);
}

async function dispatch(argv: string[]): Promise<number> {
  const cwd = process.cwd();
  const [command, ...rest] = argv;
  if (command === "--version" || command === "-v") { process.stdout.write(`aicon ${VERSION}\n`); return ExitCode.Ok; }
  if (command === undefined || command === "--help" || command === "-h" || command === "help") {
    process.stdout.write(HELP);
    return command === undefined ? ExitCode.Usage : ExitCode.Ok;
  }
  switch (command) {
    case "validate": return cmdValidate(parseArgs(rest, new Set()));
    case "pull": return cmdPull(parseArgs(rest, new Set(["as"])), cwd);
    case "install": return cmdInstall(parseArgs(rest, new Set()), cwd);
    case "list": return cmdList(cwd);
    case "inspect": return cmdInspect(parseArgs(rest, new Set()), cwd);
    case "run": return cmdRunExec("run", parseArgs(rest, new Set(["file", "output", "timeout"])), cwd);
    case "exec": return cmdRunExec("exec", parseArgs(rest, new Set(["file", "output", "timeout"])), cwd);
    case "update": return cmdUpdate(parseArgs(rest, new Set()), cwd);
    case "trust": return cmdTrust(parseArgs(rest, new Set()), cwd);
    case "doctor": return cmdDoctor(parseArgs(rest, new Set()), cwd);
    case "workflow": return cmdWorkflow(parseArgs(rest, new Set(["output", "timeout"])), cwd);
    case "sessions": return cmdSessions(parseArgs(rest, new Set()));
    // Internal: Team MCP server for one parent session (ADR-0008). Spawned
    // by runtime CLIs via the injected MCP config, not run by hand.
    case "mcp-serve": {
      const p = parseArgs(rest, new Set(["config"]));
      const config = flagStr(p, "config");
      if (!config) throw usageError("usage: aicon mcp-serve --config PATH");
      return serveTeamMcp(resolve(cwd, config));
    }
    default:
      process.stderr.write(`aicon: unknown command: ${command}\n\n${HELP}`);
      return ExitCode.Usage;
  }
}

function requestedJsonl(argv: string[]): boolean {
  return argv[0] === "exec" && argv.some((a, i) =>
    a === "--output=jsonl" || (a === "--output" && argv[i + 1] === "jsonl"));
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  try {
    process.exitCode = await dispatch(argv);
  } catch (e) {
    if (e instanceof AiconError) {
      process.stderr.write(`aicon: ${e.message}\n`);
      if (requestedJsonl(argv)) {
        new EventSink("jsonl", null).requestFailed(e.message, e.exitCode, e.hints);
      } else {
        // REQUIRE comment hints go to stdout by design (see requirements.ts).
        printHintsToStdout(e.hints);
      }
      process.exitCode = e.exitCode;
    } else {
      process.stderr.write(`aicon: unexpected error: ${e instanceof Error ? e.message : String(e)}\n`);
      process.exitCode = ExitCode.Runtime;
    }
  }
}

await main();

