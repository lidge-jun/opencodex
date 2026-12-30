import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BASELINE, checkBudgets, measure, readBaseline, runBudgets,
} from "../../scripts/check-function-budgets";
import { initFixtureRepo } from "../helpers/git-fixture";
import { repoRoot } from "../helpers/repo-root";

const sample = (lines: number, branches: number) =>
  "function work() {\n" + "if (ok) go();\n".repeat(branches) + "go();\n".repeat(lines - branches) + "}\n";
const scan = (source: string) => measure(new Map([["src/example.ts", source]]));
const id = "src/example.ts::work";

describe("function budgets", () => {
  test("accepts both limits and rejects one extra code line or decision", () => {
    const check = (lines: number, branches: number) => checkBudgets(scan(sample(lines, branches)), {}).errors;
    expect(check(200, 40)).toEqual([]);
    expect(check(201, 40).join()).toContain("201");
    expect(check(200, 41).join()).toContain("41");
  });

  test("counts code inside braces, preserves literals and ignores only comment and blank lines", () => {
    const source = [
      "function work(", "a: string", ") { /* first", "second */", "  ", "// unreachable?",
      "const mark = '🌸 // text';", "/* header */ if (a) {", "  return /[/*]/.test(mark); // suffix",
      "}", "return false; }",
    ].join("\r\n");
    expect(scan(source).functions[id]).toEqual({ lines: 5, branches: 1 });
  });

  test("assigns decisions to their own scope and separates methods, callback arguments and arrows", () => {
    const source = [
      "class A { run() { if (x) call(() => a && b, () => c || d); } }",
      "class B { run() { return x ? 1 : 2; } }",
      "const f = (x = 0) => x?.a?.b?.() ?? 0;",
      "const o = { run() { a ||= 1; b ??= 2; c &&= 3; } };",
      "function work(){ for(;;) { if(a) break; } try { go(); } catch (error) { report(error); } switch(x){case 1: break; default: break;} }",
    ].join("\n");
    const measured = scan(source).functions;
    expect(Object.values(measured).map(m => m.branches).sort()).toEqual([1, 1, 1, 1, 3, 4, 5]);
    expect(scan("\n\n" + source).functions).toEqual(measured);
    expect(Object.keys(measured).some(key => key.includes("A") && key.includes("run"))).toBe(true);
  });

  test("never trades one frozen metric for the other and never seeds new excess", () => {
    const old = { [id]: { lines: 210, branches: 10 } };
    for (const [lines, branches] of [[211, 10], [205, 11]]) {
      const result = checkBudgets(scan(sample(lines, branches)), old);
      expect(result.errors.join()).toContain(id);
      expect(result.next[id].lines).toBeLessThanOrEqual(210);
      expect(result.next[id].branches).toBeLessThanOrEqual(10);
    }
    expect(checkBudgets(scan(sample(201, 0)), {}).next).toEqual({});
    expect(checkBudgets(scan(sample(205, 9)), old).next[id]).toEqual({ lines: 205, branches: 9 });
    expect(checkBudgets(scan(sample(200, 10)), old).next).toEqual({});
    expect(checkBudgets(scan(""), old).next).toEqual({});
    expect(() => readBaseline('{"id":{"lines":201,"branches":-1}}')).toThrow();
  });

  test("keeps callback caps attached to their bindings when another call is inserted", () => {
    const body = "const large = wrap(() => { " + "if (ready) go(); ".repeat(41) + "});";
    const first = scan(body).functions;
    const changed = scan("const other = wrap(() => 1);\n" + body);
    expect(checkBudgets(changed, first).next).toEqual(first);
    expect(checkBudgets(scan(body.replace("});", "if (x) go(); });")), first).errors).toHaveLength(1);
  });

  test("follows class expressions, aliases and re-exports across files and rejects cycles", () => {
    const sources = new Map([
      ["src/base.ts", "export class A {} export class B extends A {}"],
      ["src/public.ts", "export { B as Base } from './base.js';"],
      ["gui/src/view.tsx", "import { Base as C } from '../../src/public'; export default class D extends C {}"],
      ["scripts/task.mjs", "import D from '../gui/src/view.js'; const E = class extends D {};"],
    ]);
    expect(checkBudgets(measure(sources), {}).errors).toEqual([]);
    sources.set("scripts/task.mjs", sources.get("scripts/task.mjs") + "class F extends E {}");
    expect(checkBudgets(measure(sources), {}).errors.join()).toContain("depth 4");
    expect(checkBudgets(scan("class A extends B {} class B extends A {}"), {}).errors.join()).toContain("cycle");
  });

  test("resolves an exported class alias independently of a private class with the same name", () => {
    const sources = new Map([
      ["src/base.ts", "class A {} class B extends A {} class C extends B {} class D extends C {} export { D as A };"],
      ["src/view.ts", "import { A as Base } from './base'; class E extends Base {}"],
    ]);
    const expected = ["src/view.ts::E inheritance depth 4 exceeds 3"];
    expect(measure(sources).classErrors).toEqual(expected);
    sources.set("src/public.ts", "class A {} export * from './base';");
    sources.set("src/view.ts", "import * as api from './public'; class E extends api.A {}");
    expect(measure(sources).classErrors).toEqual(expected);
    sources.set("src/public.ts", "class A {} export { A } from './base';");
    expect(measure(sources).classErrors).toEqual(expected);
    sources.set("src/base.ts", "class A {} class B extends A {} class C extends B {} class D extends C {} export { A as D };");
    sources.set("src/view.ts", "import { D } from './base'; class E extends D {}");
    expect(measure(sources).classErrors).toEqual([]);
  });

  test("counts inheritance through exported variable aliases", () => {
    const sources = new Map([
      ["src/base.ts", "class A {} class B extends A {} class C extends B {} export const Alias = C;"],
      ["src/view.ts", "import { Alias } from './base'; class D extends Alias {} class E extends D {}"],
    ]);
    expect(measure(sources).classErrors).toEqual(["src/view.ts::E inheritance depth 4 exceeds 3"]);
    sources.set("src/types.ts", "class A {} class B extends A {} export class C extends B {}");
    for (const initializer of ["ns.C", "ns['C']", "(ns.C as typeof ns.C)"]) {
      sources.set("src/base.ts", "import * as ns from './types'; export const Alias = " + initializer + ";");
      expect(measure(sources).classErrors).toEqual(["src/view.ts::E inheritance depth 4 exceeds 3"]);
    }
    sources.set("src/barrel.ts", "export * as types from './types';");
    sources.set("src/base.ts", "import { types } from './barrel'; export const { C: Alias } = types;");
    expect(measure(sources).classErrors).toEqual(["src/view.ts::E inheritance depth 4 exceeds 3"]);
  });

  test("rejects edited or committed cap increases and new entries even when source counts agree", () => {
    const root = mkdtempSync(join(tmpdir(), "ocx-caps-"));
    try {
      const git = initFixtureRepo(root);
      mkdirSync(join(root, "tests/fixtures"), { recursive: true });
      mkdirSync(join(root, "src"));
      const path = join(root, BASELINE);
      const write = (lines: number) => {
        writeFileSync(join(root, "src/example.ts"), sample(lines, 10));
        writeFileSync(path, JSON.stringify({ [id]: { lines, branches: 10 } }));
      };
      write(210);
      git("add", ".");
      git("commit", "-qm", "initial caps");
      write(211);
      expect(runBudgets(root, [])).toBe(1);
      expect(runBudgets(root, ["--update"])).toBe(1);
      git("commit", "-qam", "increased cap");
      expect(runBudgets(root, [])).toBe(1);
      git("commit", "--allow-empty", "-qm", "later");
      expect(runBudgets(root, ["--base", "HEAD~2"])).toBe(1);
      writeFileSync(path, JSON.stringify({ ...readBaseline(readFileSync(path, "utf8")),
        "src/other.ts::work": { lines: 205, branches: 0 } }));
      writeFileSync(join(root, "src/other.ts"), sample(205, 0));
      expect(runBudgets(root, [])).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("updates atomically and refuses mixed growth, new debt or invalid input", () => {
    const root = mkdtempSync(join(tmpdir(), "ocx-budget-"));
    try {
      const git = initFixtureRepo(root);
      for (const dir of ["src", "scripts", "tests/fixtures"]) mkdirSync(join(root, dir), { recursive: true });
      const path = join(root, BASELINE);
      const before = JSON.stringify({ [id]: { lines: 210, branches: 10 } });
      writeFileSync(path, before);
      git("add", ".");
      git("commit", "-qm", "initial caps");
      writeFileSync(join(root, "src/example.ts"), sample(205, 9));
      const other = join(root, "scripts/other.ts");
      writeFileSync(other, sample(201, 0));
      expect(runBudgets(root, ["--update"])).toBe(1);
      expect(readFileSync(path, "utf8")).toBe(before);
      writeFileSync(other, "function broken(");
      expect(() => runBudgets(root, ["--update"])).toThrow();
      expect(readFileSync(path, "utf8")).toBe(before);
      writeFileSync(other, "");
      expect(runBudgets(root, ["--update"])).toBe(0);
      expect(JSON.parse(readFileSync(path, "utf8"))[id]).toEqual({ lines: 205, branches: 9 });
      writeFileSync(join(root, "src/example.ts"), sample(200, 9));
      expect(runBudgets(root, ["--update"])).toBe(0);
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({});
      expect(() => runBudgets(root, ["--seed"])).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // Parsing every source file can exceed the default timeout on a busy CI runner.
  test("repository caps match all outstanding debt", () => {
    expect(runBudgets(repoRoot(), [])).toBe(0);
  }, 60_000);
});
