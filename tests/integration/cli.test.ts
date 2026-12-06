import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../..");
const CLI = join(ROOT, "src/cli.ts");
const FAKE = join(ROOT, "tests/fixtures/fake-cli.ts");
const AGENTS = join(ROOT, "tests/fixtures/agents");

interface RunOut { code: number; stdout: string; stderr: string }

let work: string;
let home: string;
let record: string;

function run(args: string[], opts: { cwd?: string; env?: Record<string, string>; input?: string; home?: string } = {}): RunOut {
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    AICON_HOME: opts.home ?? home,
    AICON_CODEX_BIN: FAKE,
    AICON_CLAUDE_BIN: FAKE,
    AICON_MUSE_BIN: FAKE,
    FAKE_RECORD: record,
    FAKE_EXIT: "0",
    FAKE_SLEEP_MS: "0",
    FAKE_LEAK_VAR: "__none__",
    FAKE_ORPHAN_MS: "0",
    FAKE_IS_ERROR: "0",
    FAKE_TRANSIENT_ERROR: "0",
    TEST_SECRET: "topsecret-value",
    ...(opts.env ?? {}),
  };
  const r = spawnSync("bun", [CLI, ...args], {
    cwd: opts.cwd ?? work, env, encoding: "utf8", input: opts.input, timeout: 60_000,
  });
  return { code: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), "aicon-it-"));
  home = join(work, "home");
  record = join(work, "record.jsonl");
});

afterAll(() => rmSync(work, { recursive: true, force: true }));

describe("validate (A01-A03 via CLI)", () => {
  test("valid package passes without execution", () => {
    const r = run(["validate", join(AGENTS, "simple-reviewer")]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("simple-reviewer");
  });
  test("needs-tool parses a free-form REQUIRE comment", () => {
    const r = run(["validate", join(AGENTS, "needs-tool")]);
    expect(r.code).toBe(0);
  });
});

describe("pull -> trust -> exec lifecycle (S01, R03, R06)", () => {
  test("P01 pull registers an alias without running anything", () => {
    const r = run(["pull", join(AGENTS, "simple-reviewer"), "--as", "rev"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("pulled rev sha256:");
    expect(existsSync(record)).toBe(false);
  });

  test("S01 untrusted exec fails with 4 and never launches the runtime", () => {
    const r = run(["exec", "rev", "--", "review this"]);
    expect(r.code).toBe(4);
    expect(r.stderr).toContain("not trusted");
    expect(existsSync(record)).toBe(false);
  });

  test("trust approve --yes, then exec returns the agent result on stdout only", () => {
    expect(run(["trust", "approve", "rev", "--yes"]).code).toBe(0);
    const r = run(["exec", "rev", "--", "review this"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("fake-agent-result");
    expect(r.stderr).toContain("fake-cli stderr");
    const rec = JSON.parse(readFileSync(record, "utf8").trim().split("\n").pop()!) as { cwd: string; env: Record<string, string> };
    expect(rec.cwd).toBe(realpathSync(work));
    expect(rec.env["TEST_SECRET"]).toBe("topsecret-value");
    expect(rec.env["UNRELATED_SECRET"]).toBeUndefined();
  });

  test("R03 stdin material reaches the runtime; --stdin+--file is a usage error", () => {
    const r = run(["exec", "rev", "--stdin"], { input: "DIFF-DATA-123" });
    expect(r.code).toBe(0);
    const rec = readFileSync(record, "utf8");
    expect(rec).toContain("DIFF-DATA-123");
    writeFileSync(join(work, "in.md"), "hello");
    expect(run(["exec", "rev", "--stdin", "--file", "in.md"]).code).toBe(2);
  });

  test("R06 jsonl output is normalized events with exactly one terminal event", () => {
    const r = run(["exec", "rev", "--output", "jsonl", "--", "go"]);
    expect(r.code).toBe(0);
    const events = r.stdout.trim().split("\n").map((l) => JSON.parse(l) as { type: string });
    expect(events[0]?.type).toBe("session.started");
    expect(events.filter((e) => e.type === "session.completed")).toHaveLength(1);
    expect(events.some((e) => e.type === "agent.message")).toBe(true);
  });

  test("S05 leaked secret values are masked", () => {
    const r = run(["exec", "rev"], { env: { FAKE_LEAK_VAR: "TEST_SECRET" } });
    expect(r.code).toBe(0);
    expect(r.stdout).not.toContain("topsecret-value");
    expect(r.stdout).toContain("***");
  });

  test("R05 timeout maps to exit code 7", () => {
    const started = Date.now();
    const r = run(["exec", "rev", "--timeout", "1"], { env: { FAKE_SLEEP_MS: "8000" } });
    expect(r.code).toBe(7);
    expect(Date.now() - started).toBeLessThan(6000);
  });

  test("R05 timeout still finishes promptly when a detached grandchild holds stdout", () => {
    const started = Date.now();
    const r = run(["exec", "rev", "--timeout", "1"], {
      env: { FAKE_SLEEP_MS: "8000", FAKE_ORPHAN_MS: "15000" },
    });
    expect(r.code).toBe(7);
    expect(Date.now() - started).toBeLessThan(9000);
  }, 15_000);

  test("R08 run without a TTY is a usage error; sessions are listed", () => {
    expect(run(["run", "rev"]).code).toBe(2);
    const r = run(["sessions", "list"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("agent=rev");
    expect(r.stdout).not.toContain("topsecret-value");
  });
});

describe("runtime structured errors (e.g. Claude spend limit)", () => {
  test("is_error is not printed as a result; reason goes to stderr with exit 6", () => {
    expect(run(["pull", join(AGENTS, "claude-reviewer"), "--as", "crev"]).code).toBe(0);
    expect(run(["trust", "approve", "crev", "--yes"]).code).toBe(0);
    const r = run(["exec", "crev"], { env: { FAKE_IS_ERROR: "1", FAKE_EXIT: "1" } });
    expect(r.code).toBe(6);
    expect(r.stdout).not.toContain("spend limit");
    expect(r.stderr).toContain("spend limit");
  });

  test("is_error wins even when the runtime exits 0", () => {
    const r = run(["exec", "crev"], { env: { FAKE_IS_ERROR: "1", FAKE_EXIT: "0" } });
    expect(r.code).toBe(6);
    expect(r.stdout).not.toContain("spend limit");
  });

  test("codex usage limit (error + turn.failed) fails with the reason on stderr only", () => {
    const r = run(["exec", "rev"], { env: { FAKE_IS_ERROR: "1", FAKE_EXIT: "1" } });
    expect(r.code).toBe(6);
    expect(r.stdout).not.toContain("usage limit");
    expect(r.stderr).toContain("usage limit");
  });

  test("codex transient error followed by success stays a success", () => {
    const r = run(["exec", "rev"], { env: { FAKE_TRANSIENT_ERROR: "1", FAKE_EXIT: "0" } });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("fake-agent-result");
  });

  test("jsonl: error rides session.failed, not agent.message", () => {
    const r = run(["exec", "crev", "--output", "jsonl"], { env: { FAKE_IS_ERROR: "1", FAKE_EXIT: "1" } });
    expect(r.code).toBe(6);
    const events = r.stdout.trim().split("\n").map((l) => JSON.parse(l) as { type: string; text?: string; error?: string });
    expect(events.filter((e) => e.type === "agent.message")).toHaveLength(0);
    const failed = events.filter((e) => e.type === "session.failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]?.error).toContain("spend limit");
  });
});

describe("muse engine (exec, quota failure, unknown model)", () => {
  test("validate + exec return the terminal text via --prompt-file", () => {
    expect(run(["validate", join(AGENTS, "muse-reviewer")]).code).toBe(0);
    expect(run(["pull", join(AGENTS, "muse-reviewer"), "--as", "mrev"]).code).toBe(0);
    expect(run(["trust", "approve", "mrev", "--yes"]).code).toBe(0);
    const r = run(["exec", "mrev", "--", "review this"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("fake-agent-result");
    const rec = JSON.parse(readFileSync(record, "utf8").trim().split("\n").pop()!) as { argv: string[] };
    expect(rec.argv).toContain("--prompt-file");
    expect(rec.argv).toContain("--workspace");
  });

  test("quota failure (run.terminal.failed) exits 6 with the reason on stderr only", () => {
    const r = run(["exec", "mrev"], { env: { FAKE_IS_ERROR: "1", FAKE_EXIT: "1" } });
    expect(r.code).toBe(6);
    expect(r.stdout).not.toContain("usage limit");
    expect(r.stderr).toContain("usage limit");
  });

  test("jsonl: quota failure rides session.failed, not agent.message", () => {
    const r = run(["exec", "mrev", "--output", "jsonl"], { env: { FAKE_IS_ERROR: "1", FAKE_EXIT: "1" } });
    expect(r.code).toBe(6);
    const events = r.stdout.trim().split("\n").map((l) => JSON.parse(l) as { type: string; error?: string });
    expect(events.filter((e) => e.type === "agent.message")).toHaveLength(0);
    expect(events.filter((e) => e.type === "session.failed")[0]?.error).toContain("usage limit");
  });

  test("R04 unknown muse model is rejected before launch (no silent fallback)", () => {
    expect(run(["pull", join(AGENTS, "muse-bad-model"), "--as", "mbad"]).code).toBe(0);
    expect(run(["trust", "approve", "mbad", "--yes"]).code).toBe(0);
    const r = run(["exec", "mbad", "--output", "jsonl"]);
    expect(r.code).toBe(6);
    expect(r.stderr).toContain("definitely-not-a-model");
    const first = JSON.parse(r.stdout.trim().split("\n")[0]!) as { type: string };
    expect(first.type).toBe("request.failed");
  });
});

describe("REQUIRE comment hints (added spec)", () => {
  test("exec fails with 5 and prints the comment hint to stdout", () => {
    expect(run(["pull", join(AGENTS, "needs-tool"), "--as", "needs"]).code).toBe(0);
    expect(run(["trust", "approve", "needs", "--yes"]).code).toBe(0);
    const r = run(["exec", "needs"]);
    expect(r.code).toBe(5);
    expect(r.stdout).toContain("hint: internal tool for accessing my org: https://github.com/myorg/mycli");
    expect(r.stderr).toContain("my-org-cli");
  });

  test("jsonl mode carries the hint in request.failed instead of plain stdout", () => {
    const r = run(["exec", "needs", "--output", "jsonl"]);
    expect(r.code).toBe(5);
    const ev = JSON.parse(r.stdout.trim().split("\n").pop()!) as { type: string; hints: Array<{ hint?: string }> };
    expect(ev.type).toBe("request.failed");
    expect(ev.hints[0]?.hint).toContain("https://github.com/myorg/mycli");
  });

  test("doctor reports the missing tool with its hint", () => {
    const r = run(["doctor", "needs"]);
    expect(r.code).toBe(5);
    expect(r.stdout).toContain("hint: internal tool for accessing my org: https://github.com/myorg/mycli");
  });
});

describe("removed surface", () => {
  test("there is no setup command", () => {
    const r = run(["setup", "rev"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("unknown command");
  });
});

describe("git sources, project install and --locked (P01, P02)", () => {
  test("github: refs and aicon.yml install resolve to identical locked digests", () => {
    const src = join(work, "agents-src");
    mkdirSync(join(src, "agents"), { recursive: true });
    cpSync(join(AGENTS, "simple-reviewer"), join(src, "agents", "rev"), { recursive: true });
    const git = (args: string[], cwd: string) =>
      spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
    git(["init", "-q"], src);
    git(["add", "-A"], src);
    git(["commit", "-qm", "fixture"], src);
    git(["tag", "v1"], src);
    const bareParent = join(work, "ghbase", "example-org");
    mkdirSync(bareParent, { recursive: true });
    git(["clone", "-q", "--bare", src, join(bareParent, "agents.git")], work);

    const proj = join(work, "proj");
    mkdirSync(proj, { recursive: true });
    writeFileSync(join(proj, "aicon.yml"), `version: 1
agents:
  reviewer:
    from: github:example-org/agents//agents/rev@v1
`);
    const ghEnv = { AICON_GITHUB_BASE: join(work, "ghbase") };
    expect(run(["install"], { cwd: proj, env: ghEnv }).code).toBe(0);
    const lock1 = readFileSync(join(proj, "aicon.lock.json"), "utf8");

    const otherHome = join(work, "home2");
    const r = run(["install", "--locked"], { cwd: proj, env: ghEnv, home: otherHome });
    expect(r.code).toBe(0);
    expect(readFileSync(join(proj, "aicon.lock.json"), "utf8")).toBe(lock1);
    const lock = JSON.parse(lock1) as { agents: Record<string, { commit: string; digest: string }> };
    expect(lock.agents["reviewer"]?.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(lock.agents["reviewer"]?.digest).toMatch(/^sha256:/);

    // Project alias wins and inspect shows the resolved source.
    const insp = run(["inspect", "reviewer", "--json"], { cwd: proj, env: ghEnv, home: otherHome });
    expect(insp.code).toBe(0);
    expect(JSON.parse(insp.stdout).origin).toBe("project");
  });
});

describe("muse workspace-trust warning for declared MCP (#26)", () => {
  const trustFile = () => join(work, "muse-trust.json");

  test("doctor and exec warn when the workspace is not trusted in muse", () => {
    writeFileSync(trustFile(), JSON.stringify({ schema_version: 1, projects: {} }));
    const env = { AICON_MUSE_TRUST_FILE: trustFile() };
    expect(run(["pull", join(AGENTS, "muse-mcp-reviewer"), "--as", "mmcp"], { env }).code).toBe(0);
    expect(run(["trust", "approve", "mmcp", "--yes"], { env }).code).toBe(0);

    const doc = run(["doctor", "mmcp"], { env });
    expect(doc.code).toBe(0);
    expect(doc.stdout).toContain("warning:");
    expect(doc.stdout).toContain("not trusted in muse");

    const ex = run(["exec", "mmcp", "--output", "jsonl"], { env });
    expect(ex.code).toBe(0);
    expect(ex.stderr).toContain("not trusted in muse");
    // stdout stays JSON-only in jsonl mode (the warning rides stderr).
    for (const line of ex.stdout.trim().split("\n")) {
      expect(() => JSON.parse(line)).not.toThrow();
    }
  });

  test("no warning once the workspace is trusted in muse", () => {
    writeFileSync(trustFile(), JSON.stringify({
      schema_version: 1,
      projects: { [realpathSync(work)]: { decision: "trusted" }, [resolve(work)]: { decision: "trusted" } },
    }));
    const doc = run(["doctor", "mmcp"], { env: { AICON_MUSE_TRUST_FILE: trustFile() } });
    expect(doc.code).toBe(0);
    expect(doc.stdout).not.toContain("not trusted in muse");
  });
});

describe("Team: resolution, lock, trust and execution (#27-#30)", () => {
  interface ChildEntry {
    alias: string; source: string; commit: string | null; digest: string;
    agents?: ChildEntry[];
  }

  test("pull resolves bundled children recursively into the alias entry", () => {
    const r = run(["pull", join(AGENTS, "team-parent"), "--as", "team"]);
    expect(r.code).toBe(0);
    const aliases = JSON.parse(readFileSync(join(home, "aliases.json"), "utf8")) as {
      team: { digest: string; agents: ChildEntry[] };
    };
    expect(aliases.team.agents.map((a) => a.alias)).toEqual(["reviewer", "checker"]);
    for (const child of aliases.team.agents) expect(child.digest).toMatch(/^sha256:/);
    const reviewer = aliases.team.agents[0]!;
    expect(reviewer.agents).toHaveLength(1);
    expect(reviewer.agents![0]!.alias).toBe("helper");
    expect(reviewer.agents![0]!.digest).toMatch(/^sha256:/);
    // Bundled children are pinned independently of the parent digest.
    expect(reviewer.digest).not.toBe(aliases.team.digest);
  });

  test("inspect shows the agent tree in text and JSON", () => {
    const text = run(["inspect", "team"]);
    expect(text.code).toBe(0);
    expect(text.stdout).toContain("agent: reviewer");
    expect(text.stdout).toContain("team-reviewer");
    expect(text.stdout).toContain("agent: helper");
    expect(text.stdout).toContain("agent: checker");

    const json = run(["inspect", "team", "--json"]);
    expect(json.code).toBe(0);
    const data = JSON.parse(json.stdout) as {
      agents: Array<{ alias: string; name: string; engine: string; agents: Array<{ name: string }> }>;
    };
    expect(data.agents.map((a) => a.alias)).toEqual(["reviewer", "checker"]);
    expect(data.agents[0]).toMatchObject({ name: "team-reviewer", engine: "claude" });
    expect(data.agents[0]!.agents[0]!.name).toBe("team-helper");
    expect(data.agents[1]).toMatchObject({ name: "team-checker", engine: "muse" });
  });

  test("changing a child invalidates the parent approval until re-approved (step 3)", () => {
    const src = join(work, "team-src");
    cpSync(join(AGENTS, "team-parent"), src, { recursive: true });
    expect(run(["pull", src, "--as", "teamx"]).code).toBe(0);
    expect(run(["trust", "approve", "teamx", "--yes"]).code).toBe(0);
    const trustedOf = () => (JSON.parse(run(["inspect", "teamx", "--json"]).stdout) as { trusted: boolean }).trusted;
    expect(trustedOf()).toBe(true);

    writeFileSync(join(src, "children", "checker", "instructions.md"), "Changed checker instructions.\n");
    expect(run(["update", "teamx", "--yes"]).code).toBe(0);
    expect(trustedOf()).toBe(false);
    expect(run(["trust", "approve", "teamx", "--yes"]).code).toBe(0);
    expect(trustedOf()).toBe(true);
  });

  test("exec injects the Team MCP server for the parent runtime (steps 4-5)", () => {
    expect(run(["trust", "approve", "team", "--yes"]).code).toBe(0);
    const teamRecord = join(work, "team-record.jsonl");
    const r = run(["exec", "team"], { env: { FAKE_RECORD: teamRecord } });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("fake-agent-result");
    const rec = JSON.parse(readFileSync(teamRecord, "utf8").trim().split("\n").pop()!) as { argv: string[] };
    const joined = rec.argv.join(" ");
    expect(joined).toContain("mcp_servers.aicon.command=");
    expect(joined).toContain("mcp-serve");
  });

  test("mcp-serve runs children end to end (fake runtimes) with budget and session tree", () => {
    const aliases = JSON.parse(readFileSync(join(home, "aliases.json"), "utf8")) as {
      team: { agents: ChildEntry[] };
    };
    const budgetFile = join(work, "team-budget.json");
    const eventsFile = join(work, "team-events.jsonl");
    const configPath = join(work, "team-mcp-config.json");
    writeFileSync(configPath, JSON.stringify({
      version: 1,
      sessionId: "s-parent-test",
      rootSessionId: "s-root-test",
      depth: 0,
      cwd: work,
      deadlineEpochMs: null,
      budgetFile,
      eventsFile,
      children: aliases.team.agents,
      env: {},
    }));
    const input = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "checker", arguments: { prompt: "check it" } } }),
      JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "reviewer", arguments: { prompt: "review it" } } }),
    ].join("\n") + "\n";
    const r = run(["mcp-serve", "--config", configPath], { input });
    expect(r.code).toBe(0);
    const responses = r.stdout.trim().split("\n").map((l) => JSON.parse(l) as {
      id: number; result?: { tools?: Array<{ name: string }>; content?: Array<{ text: string }>; isError?: boolean };
    });
    expect(responses.find((x) => x.id === 2)?.result?.tools?.map((t) => t.name)).toEqual(["reviewer", "checker"]);
    for (const id of [3, 4]) {
      const call = responses.find((x) => x.id === id);
      expect(call?.result?.isError).not.toBe(true);
      expect(call?.result?.content?.[0]?.text).toContain("fake-agent-result");
    }
    expect(JSON.parse(readFileSync(budgetFile, "utf8"))).toEqual({ calls: 2 });
    const events = readFileSync(eventsFile, "utf8").trim().split("\n")
      .map((l) => (JSON.parse(l) as { type: string }).type);
    expect(events).toEqual([
      "team.call.started", "team.call.completed", "team.call.started", "team.call.completed",
    ]);

    // Child sessions are recorded as a tree under the root session.
    const sessionsDir = join(home, "sessions");
    const metas = readdirSync(sessionsDir)
      .map((id) => JSON.parse(readFileSync(join(sessionsDir, id, "meta.json"), "utf8")) as {
        agent: string; parentSessionId?: string; rootSessionId?: string; depth?: number; status: string;
      })
      .filter((m) => m.rootSessionId === "s-root-test");
    expect(metas).toHaveLength(2);
    expect(metas.map((m) => m.agent).sort()).toEqual(["checker", "reviewer"]);
    for (const m of metas) {
      expect(m.parentSessionId).toBe("s-parent-test");
      expect(m.depth).toBe(1);
      expect(m.status).toBe("success");
    }
  });

  test("resolution refuses nesting beyond the depth cap", () => {
    const r = run(["pull", join(AGENTS, "team-too-deep"), "--as", "deep"]);
    expect(r.code).toBe(3);
    expect(r.stderr).toContain("depth");
  });

  test("workflow runs steps in topo order, pauses at approval, and resumes (#34-#36)", () => {
    const proj = join(work, "wf-proj");
    mkdirSync(join(proj, "agents"), { recursive: true });
    cpSync(join(AGENTS, "simple-reviewer"), join(proj, "agents", "rev"), { recursive: true });
    cpSync(join(AGENTS, "claude-reviewer"), join(proj, "agents", "chk"), { recursive: true });
    writeFileSync(join(proj, "aicon.yml"), `version: 1
agents:
  rev:
    from: ./agents/rev
  chk:
    from: ./agents/chk
workflows:
  flow:
    steps:
      - id: first
        agent: rev
        prompt: "first pass"
      - id: second
        agent: chk
        needs: [first]
        input: "{{steps.first.output}}"
        approve: true
`);
    expect(run(["install"], { cwd: proj }).code).toBe(0);
    expect(run(["trust", "approve", "rev", "--yes"], { cwd: proj }).code).toBe(0);
    expect(run(["trust", "approve", "chk", "--yes"], { cwd: proj }).code).toBe(0);

    // Non-TTY run: first step completes, approval gate pauses the run.
    const paused = run(["workflow", "run", "flow", "--output", "jsonl"], { cwd: proj });
    expect(paused.code).toBe(0);
    const events1 = paused.stdout.trim().split("\n").map((l) => JSON.parse(l) as { type: string; session_id: string });
    expect(events1.map((e) => e.type)).toEqual([
      "workflow.started", "workflow.step.started", "workflow.step.completed", "workflow.paused",
    ]);
    const runId = events1[0]!.session_id;
    const stateOf = () => JSON.parse(readFileSync(join(home, "workflows", runId, "state.json"), "utf8")) as {
      status: string; steps: Record<string, { status: string; output?: string }>;
    };
    expect(stateOf().status).toBe("paused");
    expect(stateOf().steps["first"]).toMatchObject({ status: "completed" });
    expect(stateOf().steps["first"]!.output).toContain("fake-agent-result");
    expect(stateOf().steps["second"]!.status).toBe("awaiting-approval");

    // Resume with approval: the run completes without redoing the first step.
    const resumed = run(["workflow", "resume", runId, "--yes"], { cwd: proj });
    expect(resumed.code).toBe(0);
    expect(resumed.stdout).toContain("completed");
    expect(stateOf().status).toBe("completed");
    expect(stateOf().steps["second"]).toMatchObject({ status: "completed" });
    expect(() => run(["workflow", "resume", runId, "--yes"], { cwd: proj })).not.toThrow();
    expect(run(["workflow", "resume", runId, "--yes"], { cwd: proj }).code).toBe(2);
  });

  test("a failed step stops the workflow and can be retried by resume", () => {
    const proj = join(work, "wf-fail-proj");
    mkdirSync(join(proj, "agents"), { recursive: true });
    cpSync(join(AGENTS, "simple-reviewer"), join(proj, "agents", "rev"), { recursive: true });
    writeFileSync(join(proj, "aicon.yml"), `version: 1
agents:
  rev:
    from: ./agents/rev
workflows:
  flow:
    steps:
      - id: only
        agent: rev
`);
    expect(run(["install"], { cwd: proj }).code).toBe(0);
    expect(run(["trust", "approve", "rev", "--yes"], { cwd: proj }).code).toBe(0);

    const failed = run(["workflow", "run", "flow"], { cwd: proj, env: { FAKE_EXIT: "1" } });
    expect(failed.code).toBe(6);
    const runId = /\(w-[a-z0-9-]+\)|w-[a-z0-9]+-[a-z0-9]+/.exec(failed.stdout)?.[0].replace(/[()]/g, "");
    expect(runId).toBeTruthy();
    const state = JSON.parse(readFileSync(join(home, "workflows", runId!, "state.json"), "utf8")) as {
      status: string; steps: Record<string, { status: string }>;
    };
    expect(state.status).toBe("failed");
    expect(state.steps["only"]!.status).toBe("failed");

    const retried = run(["workflow", "resume", runId!], { cwd: proj });
    expect(retried.code).toBe(0);
    const after = JSON.parse(readFileSync(join(home, "workflows", runId!, "state.json"), "utf8")) as {
      status: string;
    };
    expect(after.status).toBe("completed");
  });

  test("project install locks children and --locked deep-compares them", () => {
    const proj = join(work, "team-proj");
    mkdirSync(join(proj, "agents"), { recursive: true });
    cpSync(join(AGENTS, "team-parent"), join(proj, "agents", "team-parent"), { recursive: true });
    writeFileSync(join(proj, "aicon.yml"), "version: 1\nagents:\n  team:\n    from: ./agents/team-parent\n");
    expect(run(["install"], { cwd: proj }).code).toBe(0);
    const lockPath = join(proj, "aicon.lock.json");
    const lock = JSON.parse(readFileSync(lockPath, "utf8")) as {
      agents: Record<string, { agents: ChildEntry[] }>;
    };
    expect(lock.agents["team"]!.agents.map((a) => a.alias)).toEqual(["reviewer", "checker"]);
    expect(run(["install", "--locked"], { cwd: proj }).code).toBe(0);

    // Tamper only with a child digest: the top-level digest still matches,
    // so only a deep comparison can catch this.
    lock.agents["team"]!.agents[0]!.digest = "sha256:" + "0".repeat(64);
    writeFileSync(lockPath, JSON.stringify(lock, null, 2) + "\n");
    const bad = run(["install", "--locked"], { cwd: proj });
    expect(bad.code).toBe(3);
    expect(bad.stderr).toContain("lock mismatch");
  });
});
