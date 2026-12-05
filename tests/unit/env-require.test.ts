import { describe, expect, test } from "bun:test";
import { AiconError } from "../../src/errors.ts";
import { parseAgentfile } from "../../src/manifest/parse.ts";
import { assertRequires, checkRequires, requireHints } from "../../src/setup/require.ts";
import { buildChildEnv, buildSetupEnv, redact, secretValues } from "../../src/trust/env.ts";

const MANIFEST = parseAgentfile(`VERSION 1
FROM codex:default
NAME x-agent
REQUIRE git
REQUIRE my-org-cli -- internal tool for my org: https://github.com/myorg/mycli
ENV PUBLIC_NAME
SECRET TEST_SECRET
PROMPT ./instructions.md
`);

describe("S04 child environment is an allowlist", () => {
  const host = {
    PATH: process.env["PATH"] ?? "",
    HOME: "/home/u",
    PUBLIC_NAME: "ok",
    TEST_SECRET: "s3cr3t-value",
    UNRELATED_SECRET: "must-not-leak",
  } as NodeJS.ProcessEnv;

  test("declared vars pass, unrelated secrets do not", () => {
    const env = buildChildEnv(MANIFEST, host, []);
    expect(env["PUBLIC_NAME"]).toBe("ok");
    expect(env["TEST_SECRET"]).toBe("s3cr3t-value");
    expect(env["UNRELATED_SECRET"]).toBeUndefined();
  });

  test("setup env excludes secrets and API keys", () => {
    const env = buildSetupEnv(MANIFEST, { ...host, ANTHROPIC_API_KEY: "k" }, []);
    expect(env["TEST_SECRET"]).toBeUndefined();
    expect(env["ANTHROPIC_API_KEY"]).toBeUndefined();
    expect(env["PUBLIC_NAME"]).toBe("ok");
  });

  test("extra PATH dirs are prepended for the child only", () => {
    const env = buildChildEnv(MANIFEST, host, ["/stage/bin"]);
    expect(env["PATH"]?.startsWith("/stage/bin:")).toBe(true);
  });

  test("S05 secret values are masked in output", () => {
    const secrets = secretValues(MANIFEST, host);
    expect(redact("value is s3cr3t-value ok", secrets)).toBe("value is *** ok");
  });
});

describe("REQUIRE failure carries the comment hint (added spec)", () => {
  test("missing command is reported with its hint", () => {
    const missing = checkRequires(MANIFEST, process.env["PATH"] ?? "");
    expect(missing.map((m) => m.spec.command)).toEqual(["my-org-cli"]);
    const hints = requireHints(missing);
    expect(hints[0]?.hint).toBe("internal tool for my org: https://github.com/myorg/mycli");
    expect(hints[0]?.message).toContain("https://github.com/myorg/mycli");
  });

  test("assertRequires throws exit code 5 with hints", () => {
    try {
      assertRequires(MANIFEST, process.env["PATH"] ?? "");
      throw new Error("should have thrown");
    } catch (e) {
      expect(e).toBeInstanceOf(AiconError);
      const err = e as AiconError;
      expect(err.exitCode).toBe(5);
      expect(err.hints[0]?.hint).toContain("https://github.com/myorg/mycli");
    }
  });
});
