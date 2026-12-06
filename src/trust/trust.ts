import { createHash, type Hash } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AiconError, ExitCode } from "../errors.ts";
import type { AgentManifest, LockAgentEntry } from "../manifest/types.ts";
import { aiconHome, ensureHome, MAX_TEAM_DEPTH } from "../package/store.ts";
import type { ResolvedAgent, ResolvedChild } from "../package/store.ts";

/**
 * Hash one resolved agent's trust-relevant configuration, then its Team
 * children recursively (ADR-0008 step 3): approving a parent approves the
 * exact resolved tree. The depth cap is enforced again here so a hand-made
 * lock entry can never make an over-deep tree look approved.
 */
function hashResolved(
  h: Hash,
  manifest: AgentManifest,
  entry: LockAgentEntry,
  children: ResolvedChild[],
  depth: number,
): void {
  if (depth > MAX_TEAM_DEPTH) {
    throw new AiconError(
      `AGENT nesting exceeds the maximum depth of ${MAX_TEAM_DEPTH}: ${manifest.name}`,
      ExitCode.Resolution,
    );
  }
  h.update(entry.digest + "\n");
  for (const s of entry.skills) h.update(`skill:${s.source}@${s.digest}\n`);
  h.update(`engine:${manifest.engine}:${manifest.model}\n`);
  for (const mcp of manifest.mcp) {
    h.update(mcp.transport === "stdio"
      ? `mcp:${mcp.name}:stdio:${JSON.stringify(mcp.argv)}\n`
      : mcp.transport === "http"
        ? `mcp:${mcp.name}:http:${mcp.url}\n`
        : `mcp:${mcp.name}:existing\n`);
  }
  for (const name of manifest.env) h.update(`env:${name}\n`);
  for (const name of manifest.secrets) h.update(`secret:${name}\n`);
  for (const child of children) {
    h.update(`agent:${child.alias}:${child.entry.source}\n`);
    hashResolved(h, child.manifest, child.entry, child.children, depth + 1);
  }
}

/**
 * Configuration digest covered by a trust approval (spec section 11):
 * package digest + resolved skills + project instruction content +
 * MCP definitions + declared env/secret names + engine/model, plus the
 * same for every resolved Team child, recursively. Any change invalidates
 * the approval. Childless agents hash exactly as before Team existed.
 */
export function configDigest(agent: ResolvedAgent): string {
  const h = createHash("sha256");
  hashResolved(h, agent.manifest, agent.entry, agent.children, 0);
  if (agent.projectInstructionPath && existsSync(agent.projectInstructionPath)) {
    h.update("instruction:\n");
    h.update(readFileSync(agent.projectInstructionPath));
  }
  return `sha256:${h.digest("hex")}`;
}

interface TrustRecord {
  alias: string;
  configDigest: string;
  packageDigest: string;
  approvedAt: string;
}

function trustPath(): string {
  return join(aiconHome(), "trust.json");
}

function readTrust(): TrustRecord[] {
  if (!existsSync(trustPath())) return [];
  return JSON.parse(readFileSync(trustPath(), "utf8")) as TrustRecord[];
}

function writeTrust(records: TrustRecord[]): void {
  ensureHome();
  const tmp = `${trustPath()}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(records, null, 2) + "\n");
  renameSync(tmp, trustPath());
}

export function isTrusted(agent: ResolvedAgent): boolean {
  const digest = configDigest(agent);
  return readTrust().some((r) => r.configDigest === digest);
}

export function approve(agent: ResolvedAgent): string {
  const digest = configDigest(agent);
  const records = readTrust().filter((r) => r.configDigest !== digest);
  records.push({
    alias: agent.alias,
    configDigest: digest,
    packageDigest: agent.entry.digest,
    approvedAt: new Date().toISOString(),
  });
  writeTrust(records);
  return digest;
}

export function revoke(agent: ResolvedAgent): boolean {
  const digest = configDigest(agent);
  const records = readTrust();
  const kept = records.filter((r) => r.configDigest !== digest && r.packageDigest !== agent.entry.digest);
  writeTrust(kept);
  return kept.length !== records.length;
}
