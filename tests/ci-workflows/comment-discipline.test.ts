import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commentIssues, inspectComments } from "../../scripts/check-comment-discipline";
import { initFixtureRepo } from "../helpers/git-fixture";

const problems = (source: string, file = "src/read.ts") => commentIssues(file, source);
const long = "// first\n// second\n// third\n// fourth\n// fifth";

describe("comment discipline", () => {
  test("rejects newly added low-value comments of every kind", () => {
    for (const text of [
      long, "/* one\ntwo\nthree\nfour\nfive */", "/* note */\n".repeat(5), "// ---", "// === Settings ===", "/* === */",
      "// Arrange", "// Act: run command", "// Assert", "// const x = read();", "// if (ok) {\n//   save();\n// }",
      "// old.run();", "// #1234", "// Wave 3", "// Phase 2: cleanup", "// WP-7", "// Audit",
      "// kept for backwards compatibility", "// This is left intact", "/** @param {string} value */",
      "/** @returns {boolean} */", "// TODO: handle it", "/* FIXME */", "// Note: TODO later",
    ]) expect(problems(text).length, text).toBeGreaterThan(0);
  });

  test("only a real comment can document an exemption", () => {
    for (const literal of ['"SAFETY: text"', "'SECURITY: note'", "\u0060INVARIANT: note\u0060", "/SAFETY: note/"]) {
      expect(problems("const value = " + literal + "; " + long).map(row => row.rule)).toContain("long-block");
    }
    expect(problems("const s = '// TODO'; const r = /\\/\\/ ===/;\nconst t = \u0060a\n// FIXME\nb\u0060;")).toEqual([]);
    expect(problems("const t = \u0060x \u0024{ /* TODO */ 1 }\u0060;")).toHaveLength(1);
    expect(problems("const el = <div>// TODO</div>;", "src/view.tsx")).toEqual([]);
  });

  test("permits documented reasoning, license headers, linked work and plain JS type documentation", () => {
    for (const marker of ["SAFETY:", "INVARIANT:", "SECURITY:", "SPDX-License-Identifier:"]) {
      expect(problems("// " + marker + " Preserve order\n" + long)).toEqual([]);
    }
    expect(problems("// SAFETY:\n" + long).length).toBeGreaterThan(0);
    expect(problems("// first\n// second\n// third\n// fourth")).toEqual([]);
    expect(problems("/**\n * One\n * Two\n * Three\n * Four\n */")).toEqual([]);
    expect(problems("// TODO(#1234): track state\n// FIXME https://example.test/issues/35")).toEqual([]);
    expect(problems("/** @param {string} id */", "src/file.js")).toEqual([]);
    expect(problems("// Parse the value before calling read().")).toEqual([]);
    expect(problems("// Use the audit log to recover interrupted writes.")).toEqual([]);
  });

  test("checks new-side coordinates across commits, renames, index and working files", () => {
    const root = mkdtempSync(join(tmpdir(), "ocx-comments-"));
    try {
      const git = initFixtureRepo(root);
      mkdirSync(join(root, "src"));
      const old = "src/a file.ts";
      const renamed = "src/경로 file.ts";
      const save = (path: string, body: string) => writeFileSync(join(root, path), body);
      const initial = "const a = 1; // TODO\n// first\n// second\n// third\n// fourth\nconst b = 2;\n";
      save(old, initial);
      git("add", ".");
      git("commit", "-qm", "base");
      renameSync(join(root, old), join(root, renamed));
      git("add", ".");
      git("commit", "-qm", "move");
      expect(inspectComments(root, []).issues).toEqual([]);
      save(renamed, initial.replace("1;", "3;").replace("const b", "// fifth\nconst b"));
      git("add", ".");
      save("src/other.ts", "// TODO\n\n// TODO\n");
      const result = inspectComments(root, ["--base", "HEAD^1"]);
      expect(result.issues.map(row => row.line).sort()).toEqual([1, 3, 6]);
      expect(result.issues.find(row => row.line === 6)?.path).toBe(renamed);
      expect(inspectComments(root, ["--report"]).issues.length).toBeGreaterThan(result.issues.length);
      save(renamed, initial.replace("const b = 2;\n", ""));
      save("src/other.ts", "");
      expect(inspectComments(root, ["--base", "HEAD"]).issues).toEqual([]);
      save(renamed, initial + "// Act\n");
      expect(inspectComments(root, ["--base", "HEAD"]).issues.map(row => row.line)).toEqual([7]);
      expect(() => inspectComments(root, ["--base", "unknown-commit"])).toThrow();
      expect(() => inspectComments(root, ["--base"])).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
