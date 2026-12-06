import { describe, expect, test } from "bun:test";
import { parseAgentfile } from "../../src/manifest/parse.ts";

const VALID = `VERSION 1
FROM codex:default
NAME attendance-checker
DESCRIPTION 工数管理システムの作業記録と勤怠記録の整合性チェック
REQUIRE git
REQUIRE gh
REQUIRE my-org-cli -- refer https://github.com/myorg/mycli
PATH bin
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
    expect(m.pathDirs).toEqual(["bin"]);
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
    ["RUN removed with migration guidance", VALID + 'RUN ["sh", "./setup.sh"]\n'],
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
