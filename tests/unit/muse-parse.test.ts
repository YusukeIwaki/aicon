import { describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import type { SessionSpec } from "../../src/runtime/types.ts";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MuseAdapter, museMcpWorkspaceWarning, museWorkspaceTrust } from "../../src/runtime/muse.ts";
import type { AgentManifest } from "../../src/manifest/types.ts";

const adapter = new MuseAdapter();

function record(payloadType: string, payload: unknown): string {
  return JSON.stringify({ schema_version: 1, payload_type: payloadType, payload });
}

describe("MuseAdapter.parseHeadlessOutput (shapes verified against muse 1.4.25 + muse schema)", () => {
  test("run.terminal.completed carries the final text", () => {
    const out = [
      record("run.output.delta", { kind: "run_output_delta", text: "Hello" }),
      record("run.terminal.completed", { kind: "run_terminal", terminal: "completed", text: "Hello", reason: null }),
    ].join("\n");
    expect(adapter.parseHeadlessOutput(out)).toEqual({ text: "Hello", messages: ["Hello"] });
  });

  test("run.terminal.failed becomes an error, never result text (quota/limit class)", () => {
    const out = [
      record("run.terminal.failed", {
        kind: "run_terminal", terminal: "failed", text: "",
        reason: "usage limit reached for this tier; resets at 2026-12-07T07:00:00Z",
      }),
    ].join("\n");
    const parsed = adapter.parseHeadlessOutput(out);
    expect(parsed.text).toBe("");
    expect(parsed.messages).toEqual([]);
    expect(parsed.error).toContain("usage limit reached");
  });

  test("partial stream without a terminal falls back to output deltas", () => {
    const out = [
      record("run.output.delta", { kind: "run_output_delta", text: "par" }),
      record("run.output.delta", { kind: "run_output_delta", text: "tial" }),
    ].join("\n");
    expect(adapter.parseHeadlessOutput(out).text).toBe("partial");
  });

  test("plain stdout still falls back to text (fake CLIs)", () => {
    expect(adapter.parseHeadlessOutput("plain result\n")).toEqual({
      text: "plain result",
      messages: ["plain result"],
    });
  });

  test("existing MCP servers get no -c injection; muse uses its own login (#32)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aicon-muse-existing-"));
    const spec: SessionSpec = {
      id: "t", cwd: "/tmp", model: "default", prompt: "p", instructions: "i",
      userInput: "u", skillDirs: [], env: {}, tempDir: dir, timeoutMs: null,
      mcp: [
        { name: "oyobidashi", transport: "existing", line: 1 },
        { name: "probe", transport: "stdio", argv: ["python3", "s.py"], line: 2 },
      ],
    };
    const plan = await adapter.prepareHeadless(spec);
    const joined = plan.argv.join(" ");
    expect(joined).not.toContain("mcpServers.oyobidashi");
    expect(joined).toContain("mcpServers.probe.command=");
  });
});

describe("museWorkspaceTrust / museMcpWorkspaceWarning (#26)", () => {
  const dir = mkdtempSync(join(tmpdir(), "aicon-muse-trust-"));
  const trustFile = join(dir, "trust.json");
  const manifest: AgentManifest = {
    version: 1, engine: "muse", model: "default", name: "probe",
    requires: [], env: [], secrets: [], skills: [], agents: [],
    mcp: [{ name: "probe", transport: "stdio", argv: ["fake-mcp"], line: 1 }],
    promptPath: "./instructions.md",
  };

  test("missing trust file means untrusted, warning names the MCP servers", () => {
    expect(museWorkspaceTrust(dir, trustFile)).toBe("untrusted");
    const w = museMcpWorkspaceWarning(manifest, dir, trustFile);
    expect(w).toContain("not trusted in muse");
    expect(w).toContain("probe");
  });

  test("a trusted decision for the workspace silences the warning", () => {
    writeFileSync(trustFile, JSON.stringify({
      schema_version: 1,
      projects: { [resolve(dir)]: { decision: "trusted" } },
    }));
    expect(museWorkspaceTrust(dir, trustFile)).toBe("trusted");
    expect(museMcpWorkspaceWarning(manifest, dir, trustFile)).toBeNull();
  });

  test("a symlinked cwd resolves to the trusted real path", () => {
    const link = join(dir, "link-to-self-target");
    const target = mkdtempSync(join(tmpdir(), "aicon-muse-trust-target-"));
    writeFileSync(trustFile, JSON.stringify({
      schema_version: 1,
      projects: { [realpathSync(target)]: { decision: "trusted" } },
    }));
    symlinkSync(target, link);
    expect(museWorkspaceTrust(link, trustFile)).toBe("trusted");
  });

  test("a non-trusted decision and a missing entry are both untrusted", () => {
    writeFileSync(trustFile, JSON.stringify({
      schema_version: 1,
      projects: { [resolve(dir)]: { decision: "untrusted" } },
    }));
    expect(museWorkspaceTrust(dir, trustFile)).toBe("untrusted");
    expect(museWorkspaceTrust(join(dir, "elsewhere"), trustFile)).toBe("untrusted");
  });

  test("corrupt trust file is unknown (no warning: fail open for a warning)", () => {
    writeFileSync(trustFile, "{not json");
    expect(museWorkspaceTrust(dir, trustFile)).toBe("unknown");
    expect(museMcpWorkspaceWarning(manifest, dir, trustFile)).toBeNull();
  });

  test("no MCP declared or non-muse engine never warns", () => {
    writeFileSync(trustFile, JSON.stringify({ schema_version: 1, projects: {} }));
    expect(museMcpWorkspaceWarning({ ...manifest, mcp: [] }, dir, trustFile)).toBeNull();
    expect(museMcpWorkspaceWarning({ ...manifest, engine: "codex" }, dir, trustFile)).toBeNull();
  });
});
