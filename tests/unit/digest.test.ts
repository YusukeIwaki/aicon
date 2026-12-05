import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeDigest } from "../../src/package/digest.ts";

function fixtureDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aicon-digest-"));
  writeFileSync(join(dir, "Agentfile"), "VERSION 1\n");
  writeFileSync(join(dir, "run.sh"), "#!/bin/sh\n");
  return dir;
}

describe("computeDigest (ADR-0002 canonical tree hash)", () => {
  test("is deterministic and sha256-shaped", () => {
    const dir = fixtureDir();
    try {
      const a = computeDigest(dir);
      expect(a).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(computeDigest(dir)).toBe(a);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("content and execute-bit changes alter the digest", () => {
    const dir = fixtureDir();
    try {
      const before = computeDigest(dir);
      writeFileSync(join(dir, "Agentfile"), "VERSION 1\n# changed\n");
      expect(computeDigest(dir)).not.toBe(before);
      const afterContent = computeDigest(dir);
      chmodSync(join(dir, "run.sh"), 0o755);
      expect(computeDigest(dir)).not.toBe(afterContent);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("A03 symlinks are rejected", () => {
    const dir = fixtureDir();
    try {
      symlinkSync(join(dir, "Agentfile"), join(dir, "link"));
      expect(() => computeDigest(dir)).toThrow(/symlink/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
