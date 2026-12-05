import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { aiconHome, ensureHome } from "../package/store.ts";
import type { ResolvedAgent } from "../package/store.ts";

/**
 * Configuration digest covered by a trust approval (spec section 11):
 * package digest + resolved skills + project instruction content +
 * MCP definitions + declared env/secret names + engine/model.
 * Any change invalidates the approval.
 */
export function configDigest(agent: ResolvedAgent): string {
  const h = createHash("sha256");
  h.update(agent.entry.digest + "\n");
  for (const s of agent.entry.skills) h.update(`skill:${s.source}@${s.digest}\n`);
  const m = agent.manifest;
  h.update(`engine:${m.engine}:${m.model}\n`);
  for (const mcp of m.mcp) {
    h.update(mcp.transport === "stdio"
      ? `mcp:${mcp.name}:stdio:${JSON.stringify(mcp.argv)}\n`
      : `mcp:${mcp.name}:http:${mcp.url}\n`);
  }
  for (const name of m.env) h.update(`env:${name}\n`);
  for (const name of m.secrets) h.update(`secret:${name}\n`);
  for (const argv of m.run) h.update(`run:${JSON.stringify(argv)}\n`);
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
