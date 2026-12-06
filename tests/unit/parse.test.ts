import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseAgentfile } from "../../src/manifest/parse.ts";
import { validatePackage } from "../../src/manifest/validate.ts";

const VALID = `VERSION 1
FROM codex:default
NAME attendance-checker
DESCRIPTION 工数管理システムの作業記録と勤怠記録の整合性チェック
REQUIRE git
REQUIRE gh
REQUIRE my-org-cli -- refer https://github.com/myorg/mycli
ENV TIME_TRACKING_USERNAME
SECRET TIME_TRACKING_PASSWORD
SKILL skills/review
MCP playwright stdio ["npx", "-y", "@playwright/mcp@0.0.1"]
MCP atlassian http https://mcp.example.com/v2/mcp
PROMPT ./instructions.md
`;

describe("A01 parseAgentfile: valid input becomes typed IR", () => {
  test("all instructions", () => {
    const m = parseAgentfile(VALID);
    expect(m.name).toBe("attendance-checker");
    expect(m.engine).toBe("codex");
    expect(m.model).toBe("default");
    expect(m.requires.map((r) => r.command)).toEqual(["git", "gh", "my-org-cli"]);
    expect(m.env).toEqual(["TIME_TRACKING_USERNAME"]);
    expect(m.secrets).toEqual(["TIME_TRACKING_PASSWORD"]);
    expect(m.skills).toHaveLength(1);
    expect(m.mcp[0]).toMatchObject({ name: "playwright", transport: "stdio" });
    expect(m.mcp[1]).toMatchObject({ name: "atlassian", transport: "http" });
    expect(m.promptPath).toBe("./instructions.md");
  });

  test("REQUIRE -- <comment> is kept verbatim as a recovery hint", () => {
    const m = parseAgentfile(VALID);
    const internal = m.requires.find((r) => r.command === "my-org-cli");
    expect(internal?.hint).toBe("refer https://github.com/myorg/mycli");
    const gh = m.requires.find((r) => r.command === "gh");
    expect(gh?.hint).toBeUndefined();
  });

  test("REQUIRE accepts free-form comments, not only \"refer\"", () => {
    const free = parseAgentfile(VALID.replace(
      "REQUIRE my-org-cli -- refer https://github.com/myorg/mycli",
      "REQUIRE my-org-cli -- internal tool for accessing my org: https://github.com/myorg/mycli",
    ));
    expect(free.requires.find((r) => r.command === "my-org-cli")?.hint)
      .toBe("internal tool for accessing my org: https://github.com/myorg/mycli");

    const colon = parseAgentfile(VALID.replace(
      "-- refer https://github.com/myorg/mycli",
      "-- refer: https://github.com/myorg/mycli",
    ));
    expect(colon.requires.find((r) => r.command === "my-org-cli")?.hint)
      .toBe("refer: https://github.com/myorg/mycli");
  });

  test("MCP <name> existing references a runtime-configured server (#32)", () => {
    const m = parseAgentfile(VALID + "MCP oyobidashi existing\n");
    expect(m.mcp[2]).toEqual({ name: "oyobidashi", transport: "existing", line: 14 });
    expect(() => parseAgentfile(VALID + "MCP oyobidashi existing extra\n")).toThrow(/Agentfile:\d+:/);
  });

  test("CRLF and comments are accepted", () => {
    const m = parseAgentfile(VALID.replaceAll("\n", "\r\n"));
    expect(m.name).toBe("attendance-checker");
  });

  test("model can be specified", () => {
    const m = parseAgentfile(VALID.replace("codex:default", "claude:sonnet"));
    expect(m.engine).toBe("claude");
    expect(m.model).toBe("sonnet");
  });
});

describe("A02 parseAgentfile: errors carry line numbers", () => {
  const cases: Array<[string, string]> = [
    ["unknown instruction", VALID + "FROBNICATE x\n"],
    ["duplicate FROM", VALID + "FROM codex:default\n"],
    ["missing PROMPT", VALID.replace("PROMPT ./instructions.md\n", "")],
    ["broken JSON argv", VALID.replace('MCP playwright stdio ["npx", "-y", "@playwright/mcp@0.0.1"]', "MCP playwright stdio [npx, -y]")],
    ["RUN is unknown", VALID + 'RUN ["sh", "./setup.sh"]\n'],
    ["PATH is unknown", VALID + "PATH bin\n"],
    ["missing VERSION", VALID.replace("VERSION 1\n", "")],
    ["duplicate REQUIRE", VALID + "REQUIRE git\n"],
    ["empty comment after --", VALID.replace("-- refer https://github.com/myorg/mycli", "--")],
    ["http MCP without https", VALID.replace("https://mcp.example.com", "http://mcp.example.com")],
    ["absolute PROMPT path", VALID.replace("PROMPT ./instructions.md", "PROMPT /etc/passwd")],
    ["escaping PROMPT path", VALID.replace("PROMPT ./instructions.md", "PROMPT ../outside.md")],
    ["bad NAME", VALID.replace("NAME attendance-checker", "NAME Bad_Name")],
  ];
  for (const [label, text] of cases) {
    test(label, () => {
      expect(() => parseAgentfile(text)).toThrow(/Agentfile:\d+:/);
    });
  }
});

describe("AGENT declarations (Team, Phase 2 step 1)", () => {
  const TEAM = VALID.replace(
    "PROMPT ./instructions.md\n",
    "AGENT reviewer github:example-org/agents//rails-reviewer@v1.2.0\nAGENT checker ./local/checker\nPROMPT ./instructions.md\n",
  );

  test("AGENT lines become typed refs in order", () => {
    const m = parseAgentfile(TEAM);
    expect(m.agents).toEqual([
      { alias: "reviewer", source: "github:example-org/agents//rails-reviewer@v1.2.0", kind: "git", line: 13 },
      { alias: "checker", source: "./local/checker", kind: "local", line: 14 },
    ]);
    expect(parseAgentfile(VALID).agents).toEqual([]);
  });

  test("local AGENT sources must stay inside the package", () => {
    expect(() => parseAgentfile(TEAM.replace("./local/checker", "../outside"))).toThrow(/Agentfile:\d+:/);
    expect(() => parseAgentfile(TEAM.replace("./local/checker", "/abs/path"))).toThrow(/Agentfile:\d+:/);
  });

  test("duplicate alias, bad alias, and wrong arity are line-numbered errors", () => {
    expect(() => parseAgentfile(TEAM + "AGENT reviewer github:o/r@v1\n")).toThrow(/Agentfile:\d+: duplicate AGENT alias/);
    expect(() => parseAgentfile(TEAM.replace("AGENT reviewer", "AGENT Bad_Alias"))).toThrow(/Agentfile:\d+:/);
    expect(() => parseAgentfile(TEAM.replace("AGENT reviewer github:example-org/agents//rails-reviewer@v1.2.0", "AGENT reviewer"))).toThrow(/Agentfile:\d+:/);
    expect(() => parseAgentfile(TEAM.replace("AGENT checker ./local/checker", "AGENT checker ./a ./b"))).toThrow(/Agentfile:\d+:/);
  });

  test('MCP name "aicon" is reserved only when AGENT is declared', () => {
    const clash = TEAM.replace('MCP playwright stdio ["npx", "-y", "@playwright/mcp@0.0.1"]', 'MCP aicon stdio ["x"]');
    expect(() => parseAgentfile(clash)).toThrow(/reserved/);
    const noTeam = VALID.replace('MCP playwright stdio ["npx", "-y", "@playwright/mcp@0.0.1"]', 'MCP aicon stdio ["x"]');
    expect(parseAgentfile(noTeam).mcp[0]?.name).toBe("aicon");
  });

  test("validatePackage accepts bundled AGENT children and validates them (step 2)", () => {
    const dir = mkdtempSync(join(tmpdir(), "aicon-team-step2-"));
    mkdirSync(join(dir, "local", "checker"), { recursive: true });
    // VALID also declares a SKILL that is not materialized in this temp package.
    writeFileSync(join(dir, "Agentfile"), TEAM.replace("SKILL skills/review\n", ""));
    writeFileSync(join(dir, "instructions.md"), "probe\n");
    writeFileSync(join(dir, "local", "checker", "Agentfile"),
      "VERSION 1\nFROM muse:default\nNAME team-checker\nPROMPT ./instructions.md\n");
    writeFileSync(join(dir, "local", "checker", "instructions.md"), "probe\n");
    const { manifest } = validatePackage(dir);
    expect(manifest.agents.map((a) => a.alias)).toEqual(["reviewer", "checker"]);
  });

  test("validatePackage rejects a missing bundled child and an AGENT cycle", () => {
    const missing = mkdtempSync(join(tmpdir(), "aicon-team-missing-"));
    writeFileSync(join(missing, "Agentfile"), TEAM.replace("SKILL skills/review\n", ""));
    writeFileSync(join(missing, "instructions.md"), "probe\n");
    expect(() => validatePackage(missing)).toThrow(/Agentfile not found|AGENT/);

    const cyclic = mkdtempSync(join(tmpdir(), "aicon-team-cycle-"));
    writeFileSync(join(cyclic, "Agentfile"),
      "VERSION 1\nFROM codex:default\nNAME loopy\nAGENT self .\nPROMPT ./instructions.md\n");
    writeFileSync(join(cyclic, "instructions.md"), "probe\n");
    expect(() => validatePackage(cyclic)).toThrow(/cycle/);
  });
});
