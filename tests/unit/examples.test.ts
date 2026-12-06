import { describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { validatePackage } from "../../src/manifest/validate.ts";

const EXAMPLES = resolve(import.meta.dir, "../../examples");

describe("bundled examples validate", () => {
  for (const name of ["rails-reviewer", "proposal-reviewer", "attendance-checker", "muse-reviewer", "team-reviewer"]) {
    test(name, () => {
      const { manifest } = validatePackage(join(EXAMPLES, name));
      expect(manifest.name).toBe(name);
    });
  }

  test("attendance-checker declares the internal tool with a hint comment", () => {
    const { manifest } = validatePackage(join(EXAMPLES, "attendance-checker"));
    const req = manifest.requires.find((r) => r.command === "timetrack-cli");
    expect(req?.hint).toContain("https://github.com/myorg/timetrack-cli");
  });
});
