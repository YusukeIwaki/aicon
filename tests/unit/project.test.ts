import { describe, expect, test } from "bun:test";
import { parseProjectManifest } from "../../src/manifest/project.ts";

describe("parseProjectManifest", () => {
  test("valid manifest", () => {
    const m = parseProjectManifest(`version: 1
agents:
  reviewer:
    from: github:example-org/agents//rails-reviewer@v1.2.0
    instruction: ./review-context.md
  architect:
    from: ./local-architect
`, "/proj");
    expect(m.agents).toHaveLength(2);
    expect(m.agents[0]).toEqual({
      alias: "reviewer",
      from: "github:example-org/agents//rails-reviewer@v1.2.0",
      instruction: "./review-context.md",
    });
    expect(m.agents[1]?.instruction).toBeUndefined();
  });

  test("unknown key is an error", () => {
    expect(() => parseProjectManifest(`version: 1
agents:
  reviewer:
    from: ./x
    model: other
`, "/proj")).toThrow(/unknown key/);
  });

  test("missing from is an error", () => {
    expect(() => parseProjectManifest(`version: 1
agents:
  reviewer:
    instruction: ./x.md
`, "/proj")).toThrow(/missing "from"/);
  });

  test("manifests without workflows parse with an empty list", () => {
    const m = parseProjectManifest("version: 1\nagents:\n  r:\n    from: ./x\n", "/proj");
    expect(m.workflows).toEqual([]);
  });
});

describe("parseProjectManifest workflows (Phase 3 step 1, ADR-0009)", () => {
  const WF = `version: 1
agents:
  reviewer:
    from: github:example-org/agents//rails-reviewer@v1.2.0
  security:
    from: ./local-security
workflows:
  review-flow:
    steps:
      - id: first-pass
        agent: reviewer
        prompt: "差分を一次レビューしてください"
      - id: security-check
        agent: security
        needs: [first-pass]
        input: "{{steps.first-pass.output}}"
        approve: true
      - id: summary
        agent: reviewer
        needs: first-pass
`;

  test("workflows become typed IR with defaults applied", () => {
    const m = parseProjectManifest(WF, "/proj");
    expect(m.workflows).toHaveLength(1);
    const wf = m.workflows[0]!;
    expect(wf.name).toBe("review-flow");
    expect(wf.steps.map((s) => s.id)).toEqual(["first-pass", "security-check", "summary"]);
    expect(wf.steps[0]).toMatchObject({ agent: "reviewer", prompt: "差分を一次レビューしてください", needs: [], approve: false });
    expect(wf.steps[1]).toMatchObject({
      agent: "security", needs: ["first-pass"],
      input: "{{steps.first-pass.output}}", approve: true,
    });
    expect(wf.steps[2]?.needs).toEqual(["first-pass"]);
  });

  const bad: Array<[string, string, RegExp]> = [
    ["duplicate step id", WF.replace("- id: summary", "- id: first-pass"), /duplicate step id/],
    ["unknown step key", WF.replace("approve: true", "retries: 3"), /unknown key/],
    ["missing agent", WF.replace("        agent: security\n", ""), /missing "agent"/],
    ["undeclared agent", WF.replace("agent: security", "agent: nobody"), /unknown agent/],
    ["unknown needs", WF.replace("needs: [first-pass]", "needs: [ghost]"), /unknown step/],
    ["self need", WF.replace("needs: [first-pass]", "needs: [security-check]"), /cycle/],
    ["needs cycle", WF.replace("needs: first-pass", "needs: security-check").replace("needs: [first-pass]", "needs: [summary]"), /cycle/],
    ["empty steps", "version: 1\nagents:\n  r:\n    from: ./x\nworkflows:\n  empty-flow:\n    steps:\n", /no steps/],
    ["bad approve value", WF.replace("approve: true", "approve: yes"), /approve/],
    ["duplicate workflow", WF + "  review-flow:\n    steps:\n      - id: s\n        agent: reviewer\n", /duplicate workflow/],
    ["bad workflow name", WF.replace("review-flow:", "Review_Flow:"), /invalid workflow name/],
    ["template references a step not in needs", WF.replace('input: "{{steps.first-pass.output}}"', 'input: "{{steps.summary.output}}"'), /does not depend on/],
    ["template references an unknown step", WF.replace('input: "{{steps.first-pass.output}}"', 'input: "{{steps.ghost.output}}"'), /unknown step/],
  ];
  for (const [label, text, re] of bad) {
    test(label, () => {
      expect(() => parseProjectManifest(text, "/proj")).toThrow(re);
      expect(() => parseProjectManifest(text, "/proj")).toThrow(/aicon\.yml:\d+/);
    });
  }
});
