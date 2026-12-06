import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approve, configDigest, isTrusted } from "../../src/trust/trust.ts";
import type { ResolvedAgent, ResolvedChild } from "../../src/package/store.ts";
import type { AgentManifest } from "../../src/manifest/types.ts";

function manifest(over: Partial<AgentManifest> = {}): AgentManifest {
  return {
    version: 1, engine: "claude", model: "default", name: "golden",
    requires: [], env: ["GOLDEN_ENV"], secrets: ["GOLDEN_SECRET"], skills: [], agents: [],
    mcp: [{ name: "probe", transport: "stdio", argv: ["fake-mcp"], line: 1 }],
    promptPath: "./instructions.md",
    ...over,
  };
}

function entry(digestChar: string, over: Record<string, unknown> = {}) {
  return {
    source: "github:example-org/agents//golden@v1",
    commit: "a".repeat(40),
    digest: "sha256:" + digestChar.repeat(64),
    skills: [{ source: "github:example-org/skills//s@v1", commit: "b".repeat(40), digest: "sha256:" + "2".repeat(64) }],
    agents: [],
    ...over,
  };
}

function child(alias: string, digestChar: string, opts: {
  manifestOver?: Partial<AgentManifest>;
  entryOver?: Record<string, unknown>;
  children?: ResolvedChild[];
} = {}): ResolvedChild {
  return {
    alias,
    entry: { alias, ...entry(digestChar, opts.entryOver) } as ResolvedChild["entry"],
    packageDir: "/tmp",
    manifest: manifest(opts.manifestOver),
    children: opts.children ?? [],
  };
}

function agent(children: ResolvedChild[] = []): ResolvedAgent {
  return {
    alias: "golden",
    entry: entry("1") as ResolvedAgent["entry"],
    packageDir: "/tmp",
    manifest: manifest(),
    promptText: "probe",
    origin: "global",
    skillDirs: [],
    children,
  } as ResolvedAgent;
}

describe("configDigest: Team children are covered recursively (#28)", () => {
  test("childless digest is unchanged from the pre-Team formula (approvals stay valid)", () => {
    // Golden value recorded from the implementation before child hashing.
    expect(configDigest(agent())).toBe(
      "sha256:6fb088c5c33700ba67a8cc514f25eacc85b2744f02be6d8468b8683e7e956ed0",
    );
  });

  test("deterministic for identical trees", () => {
    const a = agent([child("rev", "3", { children: [child("help", "4")] })]);
    const b = agent([child("rev", "3", { children: [child("help", "4")] })]);
    expect(configDigest(a)).toBe(configDigest(b));
    expect(configDigest(a)).not.toBe(configDigest(agent()));
  });

  test("child package digest change changes the parent digest", () => {
    expect(configDigest(agent([child("rev", "3")])))
      .not.toBe(configDigest(agent([child("rev", "9")])));
  });

  test("child MCP definition change matters even with the same child package digest", () => {
    const base = configDigest(agent([child("rev", "3")]));
    const changed = configDigest(agent([child("rev", "3", {
      manifestOver: { mcp: [{ name: "probe", transport: "stdio", argv: ["other-mcp", "--flag"], line: 1 }] },
    })]));
    expect(changed).not.toBe(base);
  });

  test("child ENV/SECRET names and engine/model are covered", () => {
    const base = configDigest(agent([child("rev", "3")]));
    expect(configDigest(agent([child("rev", "3", { manifestOver: { env: ["OTHER_ENV"] } })]))).not.toBe(base);
    expect(configDigest(agent([child("rev", "3", { manifestOver: { secrets: ["OTHER_SECRET"] } })]))).not.toBe(base);
    expect(configDigest(agent([child("rev", "3", { manifestOver: { engine: "codex" } })]))).not.toBe(base);
    expect(configDigest(agent([child("rev", "3", { manifestOver: { model: "sonnet" } })]))).not.toBe(base);
  });

  test("child git-skill digest and alias binding are covered", () => {
    const base = configDigest(agent([child("rev", "3")]));
    const skillChanged = configDigest(agent([child("rev", "3", {
      entryOver: { skills: [{ source: "github:example-org/skills//s@v1", commit: "b".repeat(40), digest: "sha256:" + "8".repeat(64) }] },
    })]));
    expect(skillChanged).not.toBe(base);
    expect(configDigest(agent([child("renamed", "3")]))).not.toBe(base);
  });

  test("grandchild (depth 2) changes are covered recursively", () => {
    const base = configDigest(agent([child("rev", "3", { children: [child("help", "4")] })]));
    const changed = configDigest(agent([child("rev", "3", { children: [child("help", "7")] })]));
    expect(changed).not.toBe(base);
  });

  test("nesting beyond the depth cap is refused, never silently trusted", () => {
    const deep = agent([child("a", "3", { children: [child("b", "4", { children: [child("c", "5")] })] })]);
    expect(() => configDigest(deep)).toThrow(/depth/);
  });

  test("approval covers the exact tree: any child change requires re-approval", () => {
    const prev = process.env["AICON_HOME"];
    process.env["AICON_HOME"] = mkdtempSync(join(tmpdir(), "aicon-trust-test-"));
    try {
      const approved = agent([child("rev", "3")]);
      expect(isTrusted(approved)).toBe(false);
      approve(approved);
      expect(isTrusted(approved)).toBe(true);

      const mutated = agent([child("rev", "3", {
        manifestOver: { mcp: [{ name: "probe", transport: "http", url: "https://example.com/mcp", line: 1 }] },
      })]);
      expect(isTrusted(mutated)).toBe(false);
      approve(mutated);
      expect(isTrusted(mutated)).toBe(true);
      // The earlier composition is a different approval object.
      expect(configDigest(mutated)).not.toBe(configDigest(approved));
    } finally {
      if (prev === undefined) delete process.env["AICON_HOME"];
      else process.env["AICON_HOME"] = prev;
    }
  });
});
