import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  checkStateRegistry, filenamesIn, formatStateRegistryReport, NON_STORE_FILENAMES,
} from "../../scripts/check-state-registry";
import { stringLiterals } from "../../scripts/lib/string-literals";
import { STATE_STORE_FORMATS } from "../../src/state/formats";
import { repoPath, repoRoot } from "../helpers/repo-root";

const scratch: string[] = [];
afterEach(() => { while (scratch.length) rmSync(scratch.pop()!, { recursive: true, force: true }); });

function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "ocx-state-registry-"));
  scratch.push(root);
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
  }
  return root;
}

const literals = (source: string): string[] => stringLiterals(source).map(literal => literal.text);

describe("state registry", () => {
  test("the repository has no unregistered data filename", () => {
    const report = checkStateRegistry(repoRoot());
    expect(report.unregistered).toEqual([]);
    expect(report.names.size).toBeGreaterThan(150);
  });

  test("no name is both a store and an exemption", () => {
    expect(STATE_STORE_FORMATS.map(store => basename(store.filename)).filter(name => NON_STORE_FILENAMES.has(name))).toEqual([]);
  });

  test("an unregistered name of every scanned extension fails with its place", () => {
    const root = tree({
      "src/new/store.ts": 'export const A = "brand-new.json";\nexport const B = "x/brand-new.jsonl";\nexport const C = `brand-new-${A}.sqlite`;\nexport const D = "brand-new.db";\n',
      "src/known.ts": 'export const known = ["config.json", "package.json"];\n',
    });
    const report = checkStateRegistry(root);
    expect(report.unregistered).toEqual([
      { name: "brand-new-*.sqlite", places: ["src/new/store.ts:3"] },
      { name: "brand-new.db", places: ["src/new/store.ts:4"] },
      { name: "brand-new.json", places: ["src/new/store.ts:1"] },
      { name: "brand-new.jsonl", places: ["src/new/store.ts:2"] },
    ]);
    const child = Bun.spawnSync([process.execPath, repoPath("scripts/check-state-registry.ts"), root]);
    expect(child.exitCode).toBe(1);
    expect(child.stderr.toString()).toContain("unregistered: brand-new.json (src/new/store.ts:1)");
  });

  test("the table cannot register a name by containing it", () => {
    const root = tree({ "src/state/formats.ts": 'export const rows = ["only-in-table.json"];\n' });
    expect(checkStateRegistry(root).names.size).toBe(0);
  });

  test("the output states what a static scan cannot see", () => {
    const report = checkStateRegistry(tree({ "src/a.ts": 'const id = "x"; export const f = `${id}.json`;\n' }));
    expect(report.unregistered).toEqual([]);
    expect(report.dynamic).toEqual(["src/a.ts:1"]);
    expect(formatStateRegistryReport(report)).toContain("A filename assembled at run time is not caught; 1 literals");
    expect(formatStateRegistryReport(report)).toContain("a new store that reuses a listed name is not caught either");
  });
});

describe("string literals", () => {
  test("comments and regular expressions are not literals", () => {
    expect(literals('// "a.json"\n/* "b.json" */ const x = "c.json"; const r = /["\']d.json/; const q = y / 2; "e.json"')).toEqual(["c.json", "e.json"]);
    expect(literals('return /[/"]/.test("f.json") ? a / "g.json".length / 2 : "h.json";')).toEqual(["f.json", "g.json", "h.json"]);
  });

  test("a regular expression after a condition does not hide the next literal", () => {
    expect(literals('if (x) /"/.test(y); const f = "hidden.json";')).toEqual(["hidden.json"]);
    expect(literals('while (a(b)) /"/g.exec(c); f(x) / 2; g("after.json") / 3')).toEqual(["after.json"]);
    expect(literals('for await (const x of y) /"/.test(x); "loop.json"')).toEqual(["loop.json"]);
    expect(literals('xs.with(0, 1) / "a.json".length / 2; x.in / "b.json".length / 2')).toEqual(["a.json", "b.json"]);
    expect(literals('f(...await /"/.exec(c)); f("spread.json")')).toEqual(["spread.json"]);
  });

  test("templates keep their static text and their inner literals", () => {
    expect(literals('`a-${b({ c: "in.json" })}-${`deep-${d}.db`}.json`')).toEqual(["in.json", "deep-*.db", "a-*-*.json"]);
  });

  test("escapes become separators, and String.raw keeps its backslashes", () => {
    expect(filenamesIn(literals(String.raw`"C:\\dir\\a.json\nb.json"`)[0]!)).toEqual(["a.json", "b.json"]);
    expect(filenamesIn(literals("String.raw" + "`$cd\\state.json`")[0]!)).toEqual(["state.json"]);
  });

  test("a method call on json is not a filename", () => {
    expect(filenamesIn("await response.json(); read('data.json')")).toEqual(["data.json"]);
  });
});
