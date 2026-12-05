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
});
