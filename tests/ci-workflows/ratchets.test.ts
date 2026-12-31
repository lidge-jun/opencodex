import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  RATCHETS_FILE,
  RATCHET_NAMES,
  accumulateFileMetrics,
  emptyCounts,
  evaluateRatchets,
  isAsciiDividerLine,
  isBareIssueRefLine,
  isSuppressionWithoutReason,
  isWaveOrPermissionSlipLine,
  loadRatchets,
  measureRepo,
  readArchExceptionsCount,
  updateRatchets,
} from "../../scripts/check-ratchets";
import { scanSource } from "../../scripts/lib/source-scan";
import { repoPath, repoRoot } from "../helpers/repo-root";

describe("repo ratchets: lexical scanner edge cases", () => {
  test("preserves URLs, regexes, TS postfix ops, CSS url(), and Rust raw strings/lifetimes", () => {
    const ts = [
      "#!/usr/bin/env bun",
      'const u = "https://example.test/path/*not-comment*/";',
      'if (u) /"/.test(u);',
      'if (u === "(") /\\/*/.test(u);',
      "export default /a\\/b/gi;",
      "const q = val! / 2; const p = idx++ / 3;",
      "/* block */",
      "",
    ].join("\n");
    const tsScan = scanSource(ts, "ts", { includeMasked: true, includeStripped: true });
    expect(tsScan.sloc).toBe(5);
    expect(tsScan.commentOnlyLines).toBe(1);
    expect(tsScan.comments.map((c) => c.kind)).toEqual(["hashbang", "block"]);
    expect(tsScan.stripped).toContain("https://example.test/path/*not-comment*/");

    const css = [
      "/* real comment */",
      ".hero { background: url(https://example.test/bg.png); content: \"/* literal */\"; }",
      "",
    ].join("\n");
    const cssScan = scanSource(css, "css", { includeStripped: true });
    expect(cssScan.sloc).toBe(1);
    expect(cssScan.commentOnlyLines).toBe(1);
    expect(cssScan.stripped).toContain("url(https://example.test/bg.png)");

    const rust = [
      "fn keep<'static>(s: &'static str) -> &'static str {",
      '    let raw = r#"{"url":"https://example.test/a"}"#;',
      "    /* outer /* nested */ still comment */",
      "    let ch = '/';",
      "    s",
      "}",
      "",
    ].join("\n");
    const rustScan = scanSource(rust, "rust", { includeStripped: true });
    expect(rustScan.sloc).toBe(5);
    expect(rustScan.commentOnlyLines).toBe(1);
    expect(rustScan.stripped).toContain('r#"{"url":"https://example.test/a"}"#');
  });

  test("counts TSX JSX comment wrappers as comment-only lines, not SLOC", () => {
    const tsx = [
      "export const Box = () => (",
      "  <div>",
      "    {/*",
      "      line 1",
      "      line 2",
      "      line 3",
      "      line 4",
      "    */}",
      "    <span>ok</span>{/* inline */}<b>done</b>",
      "  </div>",
      ");",
      "",
    ].join("\n");
    const scan = scanSource(tsx, "ts", { isTsx: true });
    expect(scan.sloc).toBe(5);
    expect(scan.commentOnlyLines).toBe(6);
    expect(scan.commentBlockRuns).toEqual([6]);
  });

  test("tracks JSX child text separately from TS expressions and real JSX comments", () => {
    // Apostrophe in JSX child text must not swallow trailing TS code (`as any`).
    const countsAfterApostrophe = emptyCounts();
    accumulateFileMetrics(
      countsAfterApostrophe,
      "gui/src/Example.tsx",
      "export const X = () => <p>You're here</p>; const y = z as any;\n",
    );
    expect(countsAfterApostrophe["prod-as-any"]).toBe(1);

    // Prose `as any` inside rendered JSX child text must be masked, not counted as a TS cast.
    const countsInText = emptyCounts();
    accumulateFileMetrics(
      countsInText,
      "gui/src/Prose.tsx",
      "export const Y = () => <p>Treat this as any other input</p>;\n",
    );
    expect(countsInText["prod-as-any"]).toBe(0);

    // Generics, fragments, template attributes with braces, nested JSX props, and TS comparisons stay balanced.
    const countsComplex = emptyCounts();
    accumulateFileMetrics(
      countsComplex,
      "gui/src/Complex.tsx",
      [
        "const fn = <T,>(x: T) => <div title={`{hello`}>You're {String(x)}</div>;",
        "const fn2 = <T extends Record<string, unknown>>(x: T) => <>It's as any</>;",
        "const id = <T = unknown>(x: T) => x;",
        "const cfn = <const T extends Foo>(a: T) => a;",
        "type Fn = <p>(x: p) => p;",
        "const card = <Card header={<span>Don't click</span>}>Treat this as any other</Card>;",
        "const reInput = <Input re={/['\"{}]/}>You're ok</Input>;",
        "const sel = <Select<{ id: string; label: string }> value={v}>Treat as any</Select>;",
        "const sel2 = <Select<Foo /* a>b */> value={v}>Treat as any</Select>;",
        "const cmp = a!<b && c>d;",
        "const real = (fn as any);",
        "",
      ].join("\n"),
    );
    expect(countsComplex["prod-as-any"]).toBe(1);

    // Multiline JSX attribute whose closing quote is alone on a line counts that line as SLOC.
    const multilineAttr = '<div title="hello\n"\n>ok</div>\n';
    expect(scanSource(multilineAttr, "ts", { isTsx: true }).sloc).toBe(3);

    // Literal `/* text */` and `// text` in JSX child text are rendered SLOC, while `{/* real */}` is a comment.
    const jsxMixed = [
      "export const Z = () => (",
      "  <div>",
      "    <p>",
      "      /* literal rendered text */",
      "      // also rendered text",
      "    </p>",
      "    {/* real comment */}",
      "  </div>",
      ");",
      "",
    ].join("\n");
    const mixedScan = scanSource(jsxMixed, "ts", { isTsx: true, includeMasked: true, includeStripped: true });
    expect(mixedScan.comments).toHaveLength(1);
    expect(mixedScan.comments[0]?.text).toBe("/* real comment */");
    expect(mixedScan.commentOnlyLines).toBe(1);
    expect(mixedScan.sloc).toBe(8);
    expect(mixedScan.masked?.length).toBe(jsxMixed.length);
    expect(mixedScan.stripped?.length).toBe(jsxMixed.length);
  });
});

describe("repo ratchets: metric detectors", () => {
  test("counts prod-as-any only in masked code, never inside comments or strings", () => {
    const counts = emptyCounts();
    accumulateFileMetrics(
      counts,
      "src/sample.ts",
      [
        "// treated as any other input",
        'const text = "cast as any in a string";',
        "const real = JSON.parse(text) as any;",
        "const also = (x as unknown as any);",
        "",
      ].join("\n"),
    );
    expect(counts["prod-as-any"]).toBe(2);
  });

  test("flags suppressions without a reason and accepts reasoned directives or inert JSDoc prose", () => {
    const scan = scanSource(
      [
        "// eslint-disable-next-line react-hooks/exhaustive-deps",
        "// oxlint-disable-next-line react/only-export-components",
        "/* eslint-disable */",
        "// @ts-ignore",
        "// @ts-expect-error --",
        "// biome-ignore lint/suspicious/noExplicitAny",
        "/*\n * eslint-disable react/only-export-components\n */",
        "// eslint-disable-next-line react-hooks/exhaustive-deps -- intentional mount-only effect",
        "// biome-ignore lint/suspicious/noExplicitAny: third-party dynamic payload",
        "// @ts-expect-error Node streaming fetch requires half duplex",
        "/** Prose mentioning // @ts-nocheck inside JSDoc is not a directive. */",
        "export const x = 1;",
        "",
      ].join("\n"),
      "ts",
    );
    const flagged = scan.comments.filter(isSuppressionWithoutReason).map((c) => c.startLine);
    expect(flagged).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  test("detects bare issue refs while ignoring URLs, external repo refs, ordinals, and hex colors", () => {
    expect(isBareIssueRefLine("// fixes timeout (#5348)")).toBe(true);
    expect(isBareIssueRefLine("//#3353: preserve header")).toBe(true);
    expect(isBareIssueRefLine("// see issue #888 for retry budget")).toBe(true);

    expect(isBareIssueRefLine("// https://example.test/docs#1234")).toBe(false);
    expect(isBareIssueRefLine("// upstream Bun#32111 workaround")).toBe(false);
    expect(isBareIssueRefLine("// review blocker #2")).toBe(false);
    expect(isBareIssueRefLine("/* color: var(--fg, #888) */", true)).toBe(false);
    expect(isBareIssueRefLine("// background hex #000000 and #303030 for dark mode", false)).toBe(false);
  });

  test("detects wave archaeology and permission-slip comments without false positives on domain words", () => {
    expect(isWaveOrPermissionSlipLine("// Wave 1: hydrate providers first")).toBe(true);
    expect(isWaveOrPermissionSlipLine("/* Phase 010 overview card */")).toBe(true);
    expect(isWaveOrPermissionSlipLine("// Owned by controller (WP090)")).toBe(true);
    expect(isWaveOrPermissionSlipLine("// See devlog/_fin/260914_godfile_round2/010.md")).toBe(true);
    expect(isWaveOrPermissionSlipLine("// Split out because of the file-size ratchet cap")).toBe(true);

    expect(isWaveOrPermissionSlipLine("// body phase timeout")).toBe(false);
    expect(isWaveOrPermissionSlipLine("// break import cycle")).toBe(false);
    expect(isWaveOrPermissionSlipLine("// guard waves a non-string through")).toBe(false);
    expect(isWaveOrPermissionSlipLine("// process call batch")).toBe(false);
  });

  test("detects ASCII and box-drawing divider comments", () => {
    expect(isAsciiDividerLine("// ---------------------------------------------------------------------------")).toBe(true);
    expect(isAsciiDividerLine("/* ==================== Section ==================== */")).toBe(true);
    expect(isAsciiDividerLine("// ── Command line ──────────────────────────────────────")).toBe(true);

    expect(isAsciiDividerLine("// normal explanatory comment")).toBe(false);
    expect(isAsciiDividerLine("// foo__________bar identifier")).toBe(false);
  });

  test("accumulates test metrics and comment block runs accurately", () => {
    const counts = emptyCounts();
    const bigTest = `${Array.from({ length: 1005 }, (_, i) => `const v${i} = ${i};`).join("\n")}\n`;
    accumulateFileMetrics(counts, "tests/server/big.test.ts", bigTest);
    expect(counts["test-files-total"]).toBe(1);
    expect(counts["test-lines-total"]).toBe(1005);
    expect(counts["test-files-over-800"]).toBe(1);
    expect(counts["test-files-over-1000"]).toBe(1);

    const longCommentProd = "// line\n".repeat(5) + "export const ok = true;\n" +
      "// short\n".repeat(2) + "export const done = true;\n";
    accumulateFileMetrics(counts, "src/commented.ts", longCommentProd);
    expect(counts["prod-comment-lines-total"]).toBe(7);
    expect(counts["prod-comment-blocks-over-4-lines"]).toBe(1);
  });
});

describe("repo ratchets: enforcement and downward-only updates", () => {
  test("fails when any metric rises above ceiling and never raises on update", () => {
    const totals = ["test-files-total", "test-lines-total", "prod-comment-lines-total", "repo-comment-lines-total"];
    for (const name of RATCHET_NAMES) {
      const advisory = totals.includes(name);
      const ratchets = { ...emptyCounts(), [name]: 2 };
      for (const delta of [1, -1]) {
        const current = 2 + delta;
        const counts = { ...ratchets, [name]: current };
        const finding = [{ name, current, ceiling: 2, delta }];
        const report = evaluateRatchets(counts, ratchets);
        expect(report.failures).toEqual(!advisory && delta > 0 ? finding : []);
        expect(report.advisories).toEqual(advisory ? finding : []);
        expect(report.improvements).toEqual(!advisory && delta < 0 ? finding : []);
        const updated = updateRatchets(counts, { version: 1, ratchets }, false);
        expect(updated.ratchets[name]).toBe(advisory ? current : Math.min(2, current));
      }
    }
  });
});

describe("repo ratchets: repository", () => {
  test("live repository passes every committed ratchet ceiling", () => {
    const config = loadRatchets(readFileSync(repoPath(RATCHETS_FILE), "utf8"));
    const { counts, filesScanned } = measureRepo(repoRoot());

    expect(filesScanned).toBeGreaterThan(5000);
    expect(counts["arch-exceptions-total"]).toBe(readArchExceptionsCount(repoRoot()));
    expect(Object.keys(config.ratchets).sort()).toEqual([...RATCHET_NAMES].sort());

    const { failures } = evaluateRatchets(counts, config.ratchets);
    expect(failures).toEqual([]);
  });
});
