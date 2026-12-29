/**
 * Unit and repository contract tests for `scripts/check-test-quality.ts`
 * and its shared lexical scanner `scripts/lib/ts-lexer.ts`.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import {
  BASELINE_REL,
  RATCHET_RULES,
  emptyBaseline,
  evaluateFindings,
  isScannedTestPath,
  isSleepExemptPath,
  loadBaseline,
  scanRepositoryTests,
  scanTestSource,
  updateBaseline,
} from "../../scripts/check-test-quality";
import { tokenizeSource } from "../../scripts/lib/ts-lexer";
import { repoPath, repoRoot } from "../helpers/repo-root";
import { STORE_BUDGET_MS } from "../helpers/test-budget";

// Build focused/skip tokens dynamically so PR diff hygiene checks never flag fixture strings.
const ONLY_MOD = ["", "only"].join(".");
const SKIP_MOD = ["", "skip"].join(".");
const TODO_MOD = ["", "todo"].join(".");

const rulesIn = (path: string, source: string) => scanTestSource(path, source).map((f) => f.rule);

describe("ts-lexer: lexical accuracy and anti-spoofing", () => {
  test("ignores comments, strings, templates, and regexes while scanning ${} interpolations", () => {
    const source = [
      `// test${ONLY_MOD}("commented", () => {});`,
      `/* mock.module("commented", () => ({})); */`,
      `const s1 = 'test${ONLY_MOD}("quoted", () => {})';`,
      `const s2 = "test${SKIP_MOD}('double', () => {})";`,
      `const t1 = \`renderToStaticMarkup(<div />) // fake comment\`;`,
      `const r1 = /test\\${ONLY_MOD}\\(/;`,
      `const div = a / b / 2;`,
      `const nested = \`prefix \${Bun.sleep(25)} suffix\`;`,
    ].join("\n");

    const findings = scanTestSource("tests/lib/example.test.ts", source);
    expect(findings).toEqual([
      { rule: "wall-clock-sleep", path: "tests/lib/example.test.ts", line: 8, detail: "Bun.sleep(" },
    ]);
  });

  test("handles JSX closing tags, self-closing props, postfix non-null division, default regex, and CRLF continuations", () => {
    const jsxSource = [
      `const el = <div><span>Don't break</span><Foo x={1} /></div>;`,
      `const a = renderToStaticMarkup(<Foo x={1} />); const b = renderToStaticMarkup(<Bar />);`,
      `const c = <Foo x={1} />; // test${ONLY_MOD}("commented", () => {})`,
      `const d = <div>/api {renderToString(<Baz />)}</div>;`,
    ].join("\n");
    expect(rulesIn("gui/tests/sample.test.tsx", jsxSource)).toEqual([
      "static-markup-render",
      "static-markup-render",
      "static-markup-render",
    ]);

    const tsEdgeSource = [
      `const ratio = items[0]! / 2; test${ONLY_MOD}("after-nonnull", () => {}); const other = b! / 2;`,
      `const alpha = pixels[at + 3]! / 255; // test${ONLY_MOD}("commented-after-nonnull", () => {})`,
      `export default /test\\${ONLY_MOD}\\(/;`,
      `const crlf = "hello \\\r\n test${ONLY_MOD}('inside-string', () => {})";`,
    ].join("\n");
    const tsFindings = scanTestSource("tests/lib/edges.test.ts", tsEdgeSource);
    expect(tsFindings.map((f) => [f.rule, f.line])).toEqual([["focused-test", 1]]);
  });

  test("separates real lexical comment tokens from comment-like text inside literals", () => {
    const source = [
      `const fake1 = "// quarantine: #1234";`,
      `const fake2 = \`/* spawns real child process */\`;`,
      `const re = /\\/\\/ spawns real child process/;`,
      `// real rationale comment`,
    ].join("\n");
    const lex = tokenizeSource(source);
    expect(lex.comments).toHaveLength(1);
    expect(lex.comments[0]!.text.trim()).toBe("real rationale comment");
    expect(lex.comments[0]!.line).toBe(4);
  });
});

describe("check-test-quality: hard bans (ceiling = 0)", () => {
  test("detects focused .only calls including chained modifiers and tagged-template .each", () => {
    const source = [
      `test${ONLY_MOD}("a", () => {});`,
      `it${ONLY_MOD}("b", () => {});`,
      `describe${ONLY_MOD}("c", () => {});`,
      `test.serial${ONLY_MOD}("d", () => {});`,
      `test.skipIf(false)${ONLY_MOD}("e", () => {});`,
      `test${ONLY_MOD}.each\`a\\n1\`("f", () => {});`,
    ].join("\n");
    const findings = scanTestSource("tests/lib/focus.test.ts", source);
    expect(findings.map((f) => f.rule)).toEqual([
      "focused-test",
      "focused-test",
      "focused-test",
      "focused-test",
      "focused-test",
      "focused-test",
    ]);
  });

  test("detects trivial self-assertions (including 2-arg expect messages) while allowing determinism calls and negated assertions", () => {
    const source = [
      `expect(true).toBe(true);`,
      `expect(42).toEqual(42);`,
      `expect(result).toStrictEqual(result);`,
      `expect(obj.id).toBe(obj.id);`,
      `expect({ a: 1 }).toEqual({ a: 1 });`,
      `expect(true, "custom message").toBe(true);`,
      // Allowed: invokes a function twice to prove determinism / singleton identity.
      `expect(computeHash(input)).toBe(computeHash(input));`,
      `expect(await pool.open(ref)).toBe(await pool.open(ref));`,
      // Allowed: distinct expressions or negated IEEE-754 check.
      `expect(NaN).not.toBe(NaN);`,
      `expect(actual).toBe(expected);`,
    ].join("\n");
    const findings = scanTestSource("tests/lib/self.test.ts", source);
    expect(findings.map((f) => [f.rule, f.line])).toEqual([
      ["test-self-assertion", 1],
      ["test-self-assertion", 2],
      ["test-self-assertion", 3],
      ["test-self-assertion", 4],
      ["test-self-assertion", 5],
      ["test-self-assertion", 6],
    ]);
  });
});

describe("check-test-quality: ratcheted rules and anti-spoofing", () => {
  test("detects mock.module calls without matching property-scoped mocks", () => {
    const source = [
      `mock.module("../../src/a", () => ({}));`,
      `helper.mock.module("../../src/b", () => ({}));`,
    ].join("\n");
    expect(rulesIn("tests/lib/mock.test.ts", source)).toEqual(["mock-module"]);
  });

  test("flags unquarantined skip/todo/xtest while allowing skipIf, ternary platform guards, and header quarantine comments", () => {
    const source = [
      `const posixTest = process.platform === "win32" ? test${SKIP_MOD} : test;`,
      `test.skipIf(process.platform === "win32")("guarded", () => {});`,
      `test.todoIf(false)("guarded todo", () => {});`,
      `test${SKIP_MOD}("unquarantined skip", () => {});`,
      `it${TODO_MOD}("unquarantined todo", () => {});`,
      // String literal cannot spoof a quarantine comment:
      `const fake = "// quarantine: #9999";`,
      `test${SKIP_MOD}("spoofed // quarantine: #9999", () => {});`,
      // Real lexical quarantine comment with issue ticket IS accepted:
      `// quarantine: tracked in #4321 while Windows pipe race is fixed`,
      `test${SKIP_MOD}("properly quarantined", () => {});`,
      // xtest / xit / xdescribe aliases without quarantine are caught:
      `xtest("alias skip", () => {});`,
      // Inner quarantine comment inside a describe body must NOT exempt an unquarantined outer group skip:
      `describe${SKIP_MOD}("outer group", () => {`,
      `  // quarantine: #7777 inner only`,
      `  test("inner", () => {});`,
      `});`,
    ].join("\n");
    const findings = scanTestSource("tests/lib/skips.test.ts", source);
    expect(findings.map((f) => [f.rule, f.line])).toEqual([
      ["unquarantined-skip", 4],
      ["unquarantined-skip", 5],
      ["unquarantined-skip", 7],
      ["unquarantined-skip", 10],
      ["unquarantined-skip", 11],
    ]);
  });

  test("flags unreasoned numeric timeouts > 15000 (2nd or 3rd arg) and blocks string-literal comment spoofing", () => {
    const source = [
      `test("ok default", () => {}, 15_000);`,
      `test("named budget", () => {}, SPAWN_BUDGET_MS);`,
      `test("unreasoned number", () => {}, 25_000);`,
      `test("unreasoned product", () => {}, 30 * 1000);`,
      `test("unreasoned object", () => {}, { timeout: 20_000 });`,
      // Bun 2nd-arg timeout overload:
      `test("unreasoned 2nd arg", { timeout: 30_000 }, () => {});`,
      // Placeholder-only comments are not rationales:
      `// TODO`,
      `test("placeholder comment", () => {}, 30_000);`,
      // String / template literals CANNOT spoof a rationale comment:
      `const decoy = "// spawns real child subprocess";`,
      `test("title // spawns real child subprocess", () => { const x = \`/* slow */\`; }, 30_000);`,
      // Real lexical comments ARE accepted:
      `// Spawns real proxy child process and waits for loopback binding`,
      `test("documented above", () => {}, 30_000);`,
      `test("documented inline", () => {}, /* waits for real SQLite checkpoint */ 25_000);`,
      `test("documented trailing", () => {}, 20_000); // spawns isolated bun process`,
      `// Spawns real proxy for 2nd-arg overload`,
      `test("documented 2nd arg", { timeout: 30_000 }, () => {});`,
    ].join("\n");
    const findings = scanTestSource("tests/lib/timeouts.test.ts", source);
    expect(findings.map((f) => [f.rule, f.line])).toEqual([
      ["unreasoned-timeout", 3],
      ["unreasoned-timeout", 4],
      ["unreasoned-timeout", 5],
      ["unreasoned-timeout", 6],
      ["unreasoned-timeout", 8],
      ["unreasoned-timeout", 10],
    ]);
  });

  test("flags wall-clock sleeps (incl. Bun.sleepSync and globalThis.Bun.sleep) in unit tests while allowing zero-delay ticks and e2e/lifecycle tests", () => {
    const source = [
      `await Bun.sleep(0);`,
      `await new Promise((r) => setTimeout(r, 0));`,
      `await Bun.sleep(50);`,
      `Bun.sleepSync(25);`,
      `await globalThis.Bun.sleep(10);`,
      `setTimeout(() => done(), 100);`,
      `globalThis.setTimeout(() => done(), delayMs);`,
    ].join("\n");

    expect(scanTestSource("tests/lib/unit.test.ts", source).map((f) => [f.rule, f.line])).toEqual([
      ["wall-clock-sleep", 3],
      ["wall-clock-sleep", 4],
      ["wall-clock-sleep", 5],
      ["wall-clock-sleep", 6],
      ["wall-clock-sleep", 7],
    ]);
    expect(isSleepExemptPath("tests/e2e-style/flow.test.ts")).toBe(true);
    expect(isSleepExemptPath("tests/server/proxy-lifecycle.test.ts")).toBe(true);
    expect(isSleepExemptPath("tests/server/server-live.test.ts")).toBe(true);
    expect(scanTestSource("tests/e2e-style/flow.test.ts", source)).toEqual([]);
  });

  test("flags brittle UI and bare toHaveBeenCalled assertions while allowing .not.toHaveBeenCalled()", () => {
    const source = [
      `expect(node).toHaveClass("active");`,
      `expect(node).toHaveStyle({ color: "red" });`,
      `expect(spy).toHaveBeenCalled();`,
      `expect(spy).not.toHaveBeenCalled();`,
      `expect(spy).toHaveBeenCalledWith("ok");`,
      `expect(spy).toHaveBeenCalledTimes(1);`,
    ].join("\n");
    expect(scanTestSource("gui/tests/ui.test.tsx", source).map((f) => [f.rule, f.line])).toEqual([
      ["brittle-assertion", 1],
      ["brittle-assertion", 2],
      ["brittle-assertion", 3],
    ]);
  });

  test("flags renderToStaticMarkup and renderToString calls outside imports and declarations", () => {
    const source = [
      `import { renderToStaticMarkup, renderToString } from "react-dom/server";`,
      `function renderToString(x: string) { return x; }`,
      `const a = renderToStaticMarkup(<div />);`,
      `const b = ReactDOMServer.renderToString(<div />);`,
    ].join("\n");
    expect(scanTestSource("gui/tests/markup.test.tsx", source).map((f) => [f.rule, f.line])).toEqual([
      ["static-markup-render", 3],
      ["static-markup-render", 4],
    ]);
  });
});

describe("check-test-quality: downward-only baseline ratchet", () => {
  test("never raises caps, auto-prunes at 0, and rejects regressions and hard bans", () => {
    const baseline = {
      schemaVersion: 1 as const,
      rules: {
        ...emptyBaseline().rules,
        "mock-module": { "tests/a.test.ts": 2, "tests/gone.test.ts": 1 },
        "static-markup-render": { "gui/tests/b.test.tsx": 3 },
      },
    };
    const findings = [
      { rule: "focused-test" as const, path: "tests/c.test.ts", line: 1, detail: `test${ONLY_MOD}(` },
      { rule: "mock-module" as const, path: "tests/a.test.ts", line: 5, detail: "mock.module(" },
      { rule: "static-markup-render" as const, path: "gui/tests/b.test.tsx", line: 10, detail: "renderToStaticMarkup(" },
      { rule: "static-markup-render" as const, path: "gui/tests/b.test.tsx", line: 11, detail: "renderToStaticMarkup(" },
      { rule: "static-markup-render" as const, path: "gui/tests/b.test.tsx", line: 12, detail: "renderToStaticMarkup(" },
      { rule: "static-markup-render" as const, path: "gui/tests/b.test.tsx", line: 13, detail: "renderToStaticMarkup(" },
      { rule: "mock-module" as const, path: "tests/brand-new.test.ts", line: 2, detail: "mock.module(" },
    ];

    const ev = evaluateFindings(findings, baseline);
    expect(ev.hardBans).toHaveLength(1);
    expect(ev.regressions.map((r) => [r.rule, r.path, r.current, r.baseline])).toEqual([
      ["mock-module", "tests/brand-new.test.ts", 1, 0],
      ["static-markup-render", "gui/tests/b.test.tsx", 4, 3],
    ]);
    expect(ev.shrinkable.map((s) => [s.rule, s.path, s.current, s.baseline])).toEqual([
      ["mock-module", "tests/a.test.ts", 1, 2],
      ["mock-module", "tests/gone.test.ts", 0, 1],
    ]);

    // --update (seed=false) lowers a.test.ts to 1, auto-prunes gone.test.ts (0), keeps b.test.tsx capped at 3 (never raises), never admits brand-new.test.ts.
    const next = updateBaseline(findings, baseline, false);
    expect(next.rules["mock-module"]).toEqual({ "tests/a.test.ts": 1 });
    expect(next.rules["static-markup-render"]).toEqual({ "gui/tests/b.test.tsx": 3 });
  });

  test("path filter scans tests/ and gui/tests/ while excluding tests/fixtures/", () => {
    expect(isScannedTestPath("tests/lib/foo.test.ts")).toBe(true);
    expect(isScannedTestPath("tests/helpers/foo.ts")).toBe(true);
    expect(isScannedTestPath("gui/tests/foo.test.tsx")).toBe(true);
    expect(isScannedTestPath("tests/fixtures/child.ts")).toBe(false);
    expect(isScannedTestPath("src/index.ts")).toBe(false);
  });
});

describe("check-test-quality: repository", () => {
  test("repository passes with 0 hard bans, 0 regressions, and a valid baseline", () => {
    const root = repoRoot();
    const baseline = loadBaseline(readFileSync(repoPath(BASELINE_REL), "utf8"));
    for (const rule of RATCHET_RULES) {
      const keys = Object.keys(baseline.rules[rule]);
      expect(keys).toEqual([...keys].sort());
      for (const path of keys) {
        expect(existsSync(repoPath(path)), `${rule} baseline references missing file ${path}`).toBe(true);
      }
    }

    const { files, findings } = scanRepositoryTests(root);
    expect(files).toBeGreaterThan(1_000);
    const ev = evaluateFindings(findings, baseline);
    expect(ev.hardBans).toEqual([]);
    expect(ev.regressions).toEqual([]);
  }, STORE_BUDGET_MS);
});
