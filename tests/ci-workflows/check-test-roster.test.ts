/** The test case roster (scripts/check-test-roster.ts) and the scanner behind it (scripts/lib/test-cases.ts). */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  compareRoster, lostLines, parseRoster, REMOVALS_DIR, renderRoster, ROSTER_FILE, runTestRoster, updatedRoster, type Removal,
} from "../../scripts/check-test-roster";
import { casesOf, collectCases, type Cases } from "../../scripts/lib/test-cases";
import { initFixtureRepo } from "../helpers/git-fixture";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const roster = (entries: Record<string, number>): Cases => new Map(Object.entries(entries));
const failures = (before: Cases, live: Cases, removals: Removal[] = []): string[] => compareRoster(before, live, removals).failures;
const HEADER = 'import { describe, expect, it, test } from "bun:test";\n';
/** Keeps the sample sources below from reading as skipped tests to the pull request hygiene check. */
const OFF = "skip";
const cases = (source: string): Record<string, number> => Object.fromEntries(casesOf(HEADER + source));

describe("roster comparison", () => {
  test("a case that went away without a reason fails", () => {
    expect(failures(roster({ kept: 1, gone: 1 }), roster({ kept: 1 }))).toEqual(['missing case "gone": the roster has 1, tests/ has 0']);
  });

  test("a recorded removal passes, and covers only the count it states", () => {
    expect(failures(roster({ gone: 1 }), roster({}), [{ name: "gone", reason: "feature deleted" }])).toEqual([]);
    expect(failures(roster({ gone: 3 }), roster({ gone: 1 }), [{ name: "gone", reason: "duplicate" }])).toHaveLength(1);
    expect(failures(roster({ gone: 3 }), roster({ gone: 1 }), [{ name: "gone", reason: "duplicate", count: 2 }])).toEqual([]);
  });

  test("one of several cases that share a title is still missed", () => {
    expect(failures(roster({ works: 2 }), roster({ works: 1 }))).toHaveLength(1);
  });

  test("a removal needs a reason and a title the roster knows", () => {
    expect(failures(roster({ gone: 1 }), roster({}), [{ name: "gone", reason: " " }])[0]).toContain("needs a non-empty reason");
    expect(failures(roster({}), roster({}), [{ name: "typo", reason: "x" }])[0]).toContain("the roster has 0");
  });

  test("a rename names the case that replaces it", () => {
    const live = roster({ "g > new": 1 });
    expect(failures(roster({ "g > old": 1 }), live, [{ name: "g > old", reason: "renamed" }])[0]).toContain("needs replacedBy");
    for (const replacedBy of ["g > typo", "g > old"]) {
      expect(failures(roster({ "g > old": 1 }), live, [{ name: "g > old", reason: "title renamed", replacedBy }])[0]).toContain("is not another case");
    }
    expect(failures(roster({ "g > old": 1 }), live, [{ name: "g > old", reason: "renamed", replacedBy: "g > new" }])).toEqual([]);
  });

  test("the replacement of a renamed case does not stand for another case", () => {
    const before = roster({ works: 1, "g > works": 1 });
    const removals = [{ name: "g > works", reason: "group renamed", replacedBy: "h > works" }];
    expect(failures(before, roster({ "h > works": 1 }), removals)).toEqual(['missing case "works": the roster has 1, tests/ has 0']);
    expect(failures(before, roster({ works: 1, "h > works": 1 }), removals)).toEqual([]);
    // Once the replacement is recorded, another case may move into its group.
    const recorded = roster({ works: 1, "g > works": 1, "h > works": 1 });
    expect(failures(recorded, roster({ "h > works": 2 }), removals)).toEqual([]);
    expect(failures(recorded, roster({ "h > works": 1 }), removals)).toHaveLength(1);
  });

  test("a group around a moved case is allowed, and the same title in another group is not the same case", () => {
    expect(failures(roster({ "g > works": 1, plain: 1 }), roster({ "file > g > works": 1, "file > plain": 1 }))).toEqual([]);
    expect(failures(roster({ "g > works": 1 }), roster({ "h > works": 1 }))).toHaveLength(1);
    expect(failures(roster({ "g > works": 1, "h > works": 1 }), roster({ "g > works": 2 }))).toHaveLength(1);
    // One live case stands for one recorded case, whichever of them is looked up first.
    expect(failures(roster({ works: 1, "g > works": 1 }), roster({ "f > g > works": 1 }))).toEqual(['missing case "works": the roster has 1, tests/ has 0']);
    const { added, moved } = compareRoster(roster({ "g > works": 1 }), roster({ "file > g > works": 1 }), []);
    expect(added.size).toBe(0);
    expect(moved).toEqual([["g > works", "file > g > works"]]);
  });

  test("an update adds cases, never drops one, and does not reuse an old removal", () => {
    const before = roster({ gone: 1, kept: 1 });
    const removals = [{ name: "gone", reason: "x" }];
    const next = updatedRoster(before, compareRoster(before, roster({ kept: 2, added: 1, gone: 1 }), removals).added);
    expect(Object.fromEntries(next)).toEqual({ gone: 2, kept: 2, added: 1 });
    expect(failures(next, roster({ kept: 2, added: 1 }), removals)).toHaveLength(1);
  });

  test("a removal that covers more than what is gone is refused, so it cannot approve a later deletion", () => {
    const unused = (before: number, live: number, count: number): number =>
      compareRoster(roster({ a: before }), live ? roster({ a: live }) : roster({}), [{ name: "a", reason: "x", count }]).unused.length;
    expect(unused(1, 1, 1)).toBe(1);
    expect(unused(3, 2, 3)).toBe(1);
    expect(unused(3, 2, 1)).toBe(0);
    expect(unused(1, 0, 1)).toBe(0);
  });

  test("a line deleted by hand is reported against the base", () => {
    expect(lostLines(roster({ a: 2, b: 1 }), roster({ a: 1, b: 1 }))).toHaveLength(1);
    expect(lostLines(roster({ a: 1 }), roster({ a: 2, b: 1 }))).toEqual([]);
  });

  test("the file format keeps every character of a title", () => {
    const titles = { "tab\there": 2, "line\nbreak": 1, "back\\slash \\n": 1, "# hash": 1, "g > 한글 — ok": 1, "g > # x": 1, "g > h > 2\tz": 3 };
    expect(Object.fromEntries(parseRoster(renderRoster(roster(titles))))).toEqual(titles);
    const unusual = { " > t": 1, t: 2, "line\u2028separator": 1 };
    expect(Object.fromEntries(parseRoster(renderRoster(roster(unusual))))).toEqual(unusual);
    expect(() => parseRoster("no count\n")).toThrow("is not");
    expect(() => parseRoster("1\ta\n1\ta\n")).toThrow("repeats a case");
  });
});

describe("case scanner", () => {
  test("plain, nested and conditional declarations count, and text does not", () => {
    expect(cases(`
      test("a", () => {}); it('it\\'s b', () => {});
      describe("group", () => { test(\`c\`, () => {}); test.skipIf(process.platform === "win32")("d", () => {}); });
      // test("comment", () => {});
      const text = 'test("string", () => {})'; /x/.test("regex");
      const source = \`test("template", () => {})\`;
      test("long " +
        "title", () => {});
    `)).toEqual({ a: 1, "it's b": 1, "group > c": 1, "group > d": 1, "long title": 1 });
  });

  test("a case that never runs does not count, so turning one off is a removal", () => {
    expect(cases(`test.${OFF}("a", () => {}); test.todo("b"); describe.${OFF}("g", () => { test("c", () => {}); }); test("d", () => {});`))
      .toEqual({ d: 1 });
  });

  test("an alias or a condition that turns every case off does not count", () => {
    expect(cases(`
      const off = test.skip; const alsoOff = isWindows ? test.skip : test.todo; const group = describe.skip; const never = test.skipIf(true);
      off("a", () => {}); alsoOff("b", () => {}); group("g", () => { test("c", () => {}); }); never("d", () => {});
      test.skipIf(true)("e", () => {}); test.if(false)("f", () => {}); test.skipIf(false)("kept", () => {});
    `)).toEqual({ kept: 1 });
  });

  test("an empty table has no cases, unless the file fills it later", () => {
    expect(cases(`
      const none = []; const later = []; const empty = {}; const keyed = {};
      later.push(1); keyed["a"] = 1;
      test.each([])("in place", () => {}); test.each(none)("named", () => {}); test.each([...none])("spread", () => {});
      for (const row of []) test("loop", () => {});
      for (const key of Object.keys(empty)) test("object", () => {});
      test.each(later)("filled later", () => {});
      for (const key of Object.keys(keyed)) test("keyed later", () => {});
    `)).toEqual({ "filled later": 1, "keyed later": 1 });
  });

  test("a table is read from the declaration in scope", () => {
    expect(cases(`
      describe("one", () => { const rows = [1, 2, 3, 4]; test.each(rows)("first %d", () => {}); });
      describe("two", () => { const rows = [1, 2]; test.each(rows)("second %d", () => {}); });
      describe("three", () => { const rows = load(); test.each(rows)("third %d", () => {}); });
    `)).toEqual({ "one > first %d": 4, "two > second %d": 2, "three > third %d": 1 });
  });

  test("cases in a named function count once per call, and not at all without one", () => {
    expect(cases(`
      function suite(kind: string) { test("shared", () => {}); test.each([1, 2])("row %d", () => {}); }
      const outer = () => { suite("nested"); };
      function typed(): { a: number } { test("typed", () => {}); return { a: 1 }; }
      typed(); typed();
      function makes(): () => void { test("makes", () => {}); return () => {}; }
      makes(); makes();
      function unused() { test("dead", () => {}); }
      suite("a"); describe("b", () => suite("b")); outer();
    `)).toEqual({ typed: 2, makes: 2, shared: 2, "row %d": 4, "b > shared": 1, "b > row %d": 2 });
  });

  test("rows of a table and of a loop count", () => {
    expect(cases(`
      const ROWS = [["x", 1], ["y", 2]] as const;
      test.each(ROWS)("table %s", () => {});
      test.each<[string, number]>([["x", 1], ["y", 2], ["z", 3]])("typed %s", () => {});
      for (const name of ["p", "q"]) test(\`loop \${name}\`, () => {});
      ["p", "q", "r"].forEach(name => { test(name, () => {}); });
      describe.each([1, 2])("group %d", () => { test("inner", () => {}); });
    `)).toEqual({ "table %s": 2, "typed %s": 3, "`loop ${name}`": 2, name: 3, "group %d > inner": 2 });
  });

  test("tables with a written type, and loops without braces, keep all their rows", () => {
    expect(cases(`
      const typed: Array<{ name: string; run: () => void }> = [{ name: "x", run }, { name: "y", run }];
      const tuples: [string, () => void][] = [["x", run], ["y", run], ["z", run]];
      const TABLE: Record<string, { a: number; b: number }> = { one: { a: 1, b: 2 }, two: { a: 3, b: 4 } };
      test.each(typed)("typed", () => {});
      for (const [name, run] of tuples) test("tuple", run);
      for (const [name] of Object.entries(TABLE)) test("entry", () => {});
      for (const [index, row] of typed.entries()) test("indexed", () => {});
      for (const [name] of Object.entries({ a: 1, b: { c: 2 }, d: 3 })) test("in place", () => {});
      for (const name of Object.keys(TABLE) as Array<keyof typeof TABLE>) test("cast", () => {});
      const frozen: readonly { a: number }[] = [{ a: 1 }, { a: 2 }];
      for (const row of (frozen as Row[])) test("frozen", () => {});
      for (const a of [1, 2])
        for (const b of [1, 2, 3])
          test("nested", () => {});
    `)).toEqual({ typed: 2, tuple: 3, entry: 2, indexed: 2, "in place": 3, cast: 2, frozen: 2, nested: 6 });
  });

  test("aliases and wrappers count where they are used", () => {
    expect(cases(`
      const posixTest = process.platform === "win32" ? test.skip : test;
      const linux = test.skipIf(process.platform !== "linux");
      const wrapped = (title: string, run: () => void) => test.skipIf(!ready)(title, run);
      function bodyCase(size: number, name: string) { test(\`body \${name}\`, () => {}); }
      posixTest("a", () => {}); linux("b", () => {}); wrapped("c", () => {}); bodyCase(1, "d"); bodyCase(2, "e");
    `)).toEqual({ a: 1, b: 1, c: 1, d: 1, e: 1 });
  });

  test("a wrapper exported by a helper counts in the files that import it", () => {
    const found = collectCases([
      { path: "tests/helpers/gate.ts", source: 'import { test } from "bun:test";\nexport const gate = (title: string, body: () => void) => test.skipIf(!ok)(title + " [gate]", body);' },
      { path: "tests/a/one.test.ts", source: 'import { gate as gated } from "../helpers/gate";\ngated("one", () => {});' },
    ]);
    expect(Object.fromEntries(found)).toEqual({ one: 1 });
  });
});

describe("suites that a helper exports", () => {
  const helper = {
    path: "tests/helpers/shared.ts",
    source: 'import { test } from "bun:test";\nexport function registerShared(name: string) { test("shared case", () => {}); }',
  };
  const user = (name: string) => ({
    path: `tests/a/${name}.test.ts`, source: `import { registerShared } from "../helpers/shared";\nregisterShared("${name}");`,
  });

  test("belong to the files that call them, so deleting one caller is missed", () => {
    const before = collectCases([helper, user("one"), user("two")]);
    expect(Object.fromEntries(before)).toEqual({ "shared case": 2 });
    expect(failures(before, collectCases([helper, user("one")]))).toHaveLength(1);
    const importedOnly = { ...user("two"), source: 'import { registerShared } from "../helpers/shared";' };
    expect(failures(before, collectCases([helper, user("one"), importedOnly]))).toHaveLength(1);
  });

  test("reach a test file through another helper, a rename and a dynamic import", () => {
    const through = { path: "tests/helpers/through.ts", source: 'import { registerShared as inner } from "./shared";\nconst both = () => { inner("a"); inner("b"); };\nexport { both as registerBoth };' };
    const dynamic = { path: "tests/a/three.test.ts", source: 'const { registerBoth: both } = await import("../helpers/through");\nboth();' };
    expect(Object.fromEntries(collectCases([helper, through, dynamic]))).toEqual({ "shared case": 2 });
  });

  test("cases a helper declares at module level count for each importer", () => {
    const driver = { path: "tests/helpers/driver.ts", source: 'import { test } from "bun:test";\ntest("driven", () => {});' };
    const child = { path: "tests/a/four.test.ts", source: 'if (process.env.CHILD) await import("../helpers/driver");' };
    expect(Object.fromEntries(collectCases([driver, child]))).toEqual({ driven: 1 });
    expect(collectCases([driver]).size).toBe(0);
  });
});

test("the command fails on an unrecorded deletion, passes on a recorded one, and sees through a move", () => {
  const root = mkdtempSync(join(tmpdir(), "ocx-test-roster-"));
  const write = (path: string, text: string): void => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const removals = (list: Removal[]): void => write(join(REMOVALS_DIR, "001.json"), JSON.stringify({ removals: list }));
  try {
    const git = initFixtureRepo(root);
    write("tests/a/one.test.ts", `${HEADER}test("first", () => {});\ntest("second", () => {});\n`);
    removals([]);
    expect(runTestRoster(root, ["--update"])).toBe(0);
    git("add", "-A");
    git("commit", "-q", "-m", "seed");

    write("tests/a/one.test.ts", HEADER);
    write("tests/b/merged.test.ts", `${HEADER}test("first", () => {});\n`);
    expect(runTestRoster(root, [])).toBe(1);
    expect(runTestRoster(root, ["--update"])).toBe(1);
    removals([{ name: "second", reason: "duplicate of first" }]);
    expect(runTestRoster(root, ["--update", "--base", "HEAD"])).toBe(0);
    expect(readFileSync(join(root, ROSTER_FILE), "utf8")).toBe("1\tfirst\n1\tsecond\n");

    removals([]);
    write(ROSTER_FILE, "1\tfirst\n");
    expect(runTestRoster(root, [])).toBe(0);
    expect(runTestRoster(root, ["--base", "HEAD"])).toBe(1);
  } finally {
    removeTreeWithRetry(root);
  }
});

test("checks growth from the live base even when the roster is stale, then records bulk reductions", () => {
  const root = mkdtempSync(join(tmpdir(), "ocx-roster-growth-"));
  try {
    const git = initFixtureRepo(root);
    const dir = join(root, REMOVALS_DIR);
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(root, "tests"));
    writeFileSync(join(dir, "001.json"), '{"removals":[]}');
    writeFileSync(join(root, ROSTER_FILE), "");
    const cases = (count: number) => writeFileSync(join(root, "tests/base.test.ts"), HEADER + 'test("same", run);\n'.repeat(count));
    const base = ["--base", "HEAD"];
    cases(2);
    git("add", ".");
    git("commit", "-qm", "base");
    cases(27);
    expect(runTestRoster(root, base)).toBe(0);
    cases(28);
    expect(runTestRoster(root, base)).toBe(1);
    const exempt = [...base, "--allow-test-growth", "exhaustive table"];
    expect(runTestRoster(root, exempt)).toBe(0);
    cases(2);
    for (let i = 1; i <= 4; i++) {
      writeFileSync(join(root, "tests/" + i + ".test.ts"), HEADER);
      if (i >= 3) expect(runTestRoster(root, base)).toBe(i === 3 ? 0 : 1);
    }
    writeFileSync(join(root, ROSTER_FILE), "3\tsame\n" + Array.from({ length: 100 }, (_, i) => "1\tgone" + i + "\n").join(""));
    git("add", ROSTER_FILE);
    git("commit", "-qm", "recorded cases");
    const consolidate = ["--consolidate", "duplicate-removed", "--reason", "covered by table"];
    expect(() => runTestRoster(root, ["--consolidate", "other", "--reason", "unknown"])).toThrow();
    expect(runTestRoster(root, [...base, ...consolidate])).toBe(1);
    expect(runTestRoster(root, [...exempt, ...consolidate])).toBe(0);
    const shard = (name: string) => JSON.parse(readFileSync(join(dir, name), "utf8")).removals;
    expect(shard("002.json")).toHaveLength(100);
    expect(shard("003.json")).toEqual([{ name: "same", category: "duplicate-removed", reason: "covered by table", count: 1 }]);
    expect(runTestRoster(root, [])).toBe(0);
    cases(1);
    expect(runTestRoster(root, ["--consolidate", "consolidated", "--reason", "one shared call"])).toBe(0);
    expect(shard("003.json")[0].count).toBe(2);
    expect(shard("003.json")[0].reason).toContain("covered by table");
    expect(shard("003.json")[0].reason).toContain("one shared call");
    expect(runTestRoster(root, [])).toBe(0);
    writeFileSync(join(dir, "004.json"), readFileSync(join(dir, "003.json")));
    expect(runTestRoster(root, [])).toBe(1);
  } finally { removeTreeWithRetry(root); }
});
