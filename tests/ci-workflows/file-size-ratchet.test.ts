import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkBaselines } from "../../scripts/check-baseline-tamper";
import {
  CSS_LINE_CAP,
  DATA_SNAPSHOT_PATHS,
  EXEMPT_PATHS,
  GENERATED_PATHS,
  PROD_SLOC_CAP,
  RUST_THRESHOLD,
  SCRIPTS_SLOC_CAP,
  SURFACE_CAPS,
  TESTS_LINE_CAP,
  THRESHOLD,
  countLines,
  countSloc,
  evaluate,
  isOffender,
  isOverCap,
  isScannedPath,
  loadBaseline,
  measureFile,
  scanRepo,
  surfaceFor,
  updateBaseline,
  type Baseline,
  type FileSize,
  type Surface,
} from "../../scripts/file-size-ratchet";
import { initFixtureRepo } from "../helpers/git-fixture";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath, repoRoot } from "../helpers/repo-root";

const emptyBaseline = (): Baseline => ({ exempt: [], files: {} });

const linesOf = (count: number): string => {
  const rows = Array.from({ length: count }, (_, i) => `line ${i}`);
  return `${rows.join("\n")}\n`;
};

describe("file-size ratchet: countLines", () => {
  test("NEW_OVERSIZED: baseline에 없고 2000줄 이상이면 실패", () => {
    expect(countLines(linesOf(THRESHOLD))).toBe(THRESHOLD);
    expect(countLines(linesOf(THRESHOLD - 1))).toBe(THRESHOLD - 1);
    expect(countLines("")).toBe(1);
    expect(countLines("a\nb")).toBe(2);
    expect(countLines("a\nb\n")).toBe(2);

    const oversized: FileSize[] = [{ path: "docs-site/large.md", lines: THRESHOLD }];
    const under: FileSize[] = [{ path: "docs-site/small.md", lines: THRESHOLD - 1 }];
    const baseline = emptyBaseline();

    expect(evaluate(oversized, baseline)).toEqual([
      { path: "docs-site/large.md", lines: THRESHOLD, verdict: "NEW_OVERSIZED" },
    ]);
    expect(evaluate(under, baseline)).toEqual([
      { path: "docs-site/small.md", lines: THRESHOLD - 1, verdict: "NEW_OK" },
    ]);
    expect(evaluate(oversized, baseline).filter(isOffender)).toHaveLength(1);
    expect(evaluate(under, baseline).filter(isOffender)).toEqual([]);
  });
});

describe("file-size ratchet: Rust", () => {
  test("Rust rejects 1000 lines including tests, without changing the TS limit", () => {
    const path = "native/ocx-protocol/tests/stream.rs";
    expect(isScannedPath(path)).toBe(true);
    const rows: FileSize[] = [
      { path, lines: RUST_THRESHOLD - 1 },
      { path, lines: RUST_THRESHOLD },
      { path: "src/a.ts", lines: PROD_SLOC_CAP },
    ];
    expect(evaluate(rows, emptyBaseline()).map((row) => row.verdict)).toEqual([
      "NEW_OK", "NEW_OVERSIZED", "NEW_OK",
    ]);
    expect(updateBaseline(rows.slice(1), emptyBaseline(), false).files).toEqual({});
    expect(updateBaseline(rows.slice(1), emptyBaseline(), true).files).toEqual({ [path]: RUST_THRESHOLD });
  });

  test("a legacy Rust cap freezes growth and tightens on update", () => {
    const path = "desktop/src-tauri/src/legacy.rs";
    const baseline: Baseline = { exempt: [], files: { [path]: 1200 } };
    const current = (lines: number): FileSize[] => [{ path, lines }];
    expect(evaluate(current(1200), baseline)[0]?.verdict).toBe("UNCHANGED");
    expect(evaluate(current(1201), baseline)[0]?.verdict).toBe("GREW");
    const lower = updateBaseline(current(1050), baseline, false);
    expect(lower.files[path]).toBe(1050);
    expect(evaluate(current(1051), lower)[0]?.verdict).toBe("GREW");
    // Falling under the 1000-line Rust threshold auto-prunes the entry.
    const pruned = updateBaseline(current(850), baseline, false);
    expect(pruned.files[path]).toBeUndefined();
    expect(evaluate(current(1000), pruned)[0]?.verdict).toBe("NEW_OVERSIZED");
  });
});

describe("file-size ratchet: native/goat2", () => {
  test("unchanged upstream crates have no limit and the ocx crates keep theirs", () => {
    expect(isScannedPath("native/goat2/crates/goat2-engine-codex/src/engine.rs")).toBe(false);
    for (const path of ["native/ocx-acp/src/lib.rs", "native/ocx-child/src/cli.rs", "native/goat2-other/src/lib.rs"]) {
      expect(isScannedPath(path), path).toBe(true);
      expect(evaluate([{ path, lines: RUST_THRESHOLD }], emptyBaseline()).filter(isOffender)).toHaveLength(1);
    }
  });
});

describe("file-size ratchet: caps", () => {
  test("GREW: baseline 캡보다 길어지면 실패", () => {
    const baseline: Baseline = { exempt: [], files: { "src/config.ts": 707 } };
    const grew = evaluate([{ path: "src/config.ts", lines: 708 }], baseline);
    const same = evaluate([{ path: "src/config.ts", lines: 707 }], baseline);

    expect(grew).toEqual([{ path: "src/config.ts", lines: 708, verdict: "GREW", cap: 707 }]);
    expect(same).toEqual([{ path: "src/config.ts", lines: 707, verdict: "UNCHANGED", cap: 707 }]);
    expect(grew.filter(isOffender)).toHaveLength(1);
    expect(same.filter(isOffender)).toEqual([]);
  });

  test("SHRANK: 줄면 통과하고 --update는 캡을 내리기만 한다", () => {
    const baseline: Baseline = {
      exempt: [],
      files: { "src/keep.ts": 700, "src/gone.ts": 900, "src/now-under.ts": 600 },
    };
    const current: FileSize[] = [
      { path: "src/keep.ts", lines: 650 },
      { path: "src/now-under.ts", lines: 450 },
      { path: "src/new-ok.ts", lines: 400 },
    ];

    expect(evaluate(current, baseline)).toEqual([
      { path: "src/keep.ts", lines: 650, verdict: "SHRANK", cap: 700 },
      { path: "src/now-under.ts", lines: 450, verdict: "SHRANK", cap: 600 },
      { path: "src/new-ok.ts", lines: 400, verdict: "NEW_OK" },
    ]);
    expect(evaluate(current, baseline).filter(isOffender)).toEqual([]);

    // seed=false lowers keep, drops gone, auto-prunes now-under (<= 500), and does not add new-ok.
    const lowered = updateBaseline(current, baseline, false);
    expect(lowered.files).toEqual({ "src/keep.ts": 650 });
    expect(lowered.files["src/gone.ts"]).toBeUndefined();
    expect(lowered.files["src/now-under.ts"]).toBeUndefined();
    expect(lowered.files["src/new-ok.ts"]).toBeUndefined();

    // Never raises on --update.
    const notRaised = updateBaseline(
      [{ path: "src/keep.ts", lines: 900 }],
      { exempt: [], files: { "src/keep.ts": 650 } },
      false,
    );
    expect(notRaised.files["src/keep.ts"]).toBe(650);

    // seed=true records only non-exempt files over their surface cap.
    const seeded = updateBaseline(
      [
        { path: "src/old.ts", lines: 620 },
        { path: "src/fresh.ts", lines: 500 },
        { path: "src/adapters/cursor/gen/agent_pb.ts", lines: 9000 },
      ],
      { exempt: ["src/adapters/cursor/gen/agent_pb.ts"], files: {} },
      true,
    );
    expect(seeded.files).toEqual({ "src/old.ts": 620 });
  });

  test("EXEMPT: baseline.exempt 경로는 커져도 통과", () => {
    const path = "src/adapters/cursor/gen/agent_pb.ts";
    const baseline: Baseline = {
      exempt: [path],
      files: { [path]: 100 },
    };
    const rows = evaluate([{ path, lines: 99_999 }], baseline);
    expect(rows).toEqual([{ path, lines: 99_999, verdict: "EXEMPT" }]);
    expect(rows.filter(isOffender)).toEqual([]);

    const sibling = evaluate(
      [{ path: "src/adapters/cursor/gen/hand-written.ts", lines: PROD_SLOC_CAP + 1 }],
      { exempt: [path], files: {} },
    );
    expect(sibling[0]?.verdict).toBe("NEW_OVERSIZED");
  });
});

describe("file-size ratchet: v2 surfaces and SLOC", () => {
  test("enforces per-surface thresholds cleanly at exact boundaries", () => {
    const cases: Array<[string, ReturnType<typeof surfaceFor>, number, number]> = [
      ["src/mod.ts", "prod", PROD_SLOC_CAP, PROD_SLOC_CAP + 1],
      ["gui/src/Page.tsx", "prod", PROD_SLOC_CAP, PROD_SLOC_CAP + 1],
      ["scripts/tool.ts", "scripts", SCRIPTS_SLOC_CAP, SCRIPTS_SLOC_CAP + 1],
      [".github/scripts/gate.cjs", "scripts", SCRIPTS_SLOC_CAP, SCRIPTS_SLOC_CAP + 1],
      ["tests/server/foo.test.ts", "tests", TESTS_LINE_CAP, TESTS_LINE_CAP + 1],
      ["gui/tests/bar.test.tsx", "tests", TESTS_LINE_CAP, TESTS_LINE_CAP + 1],
      ["gui/src/styles/panel.css", "css", CSS_LINE_CAP, CSS_LINE_CAP + 1],
      ["native/ocx-child/src/new.rs", "rust", RUST_THRESHOLD - 1, RUST_THRESHOLD],
      ["docs-site/guide.md", "other", THRESHOLD - 1, THRESHOLD],
    ];
    for (const [path, expectedSurface, okValue, failValue] of cases) {
      expect(surfaceFor(path), path).toBe(expectedSurface);
      expect(isOverCap(path, okValue), `${path} ok=${okValue}`).toBe(false);
      expect(isOverCap(path, failValue), `${path} fail=${failValue}`).toBe(true);
    }
  });

  test("SLOC strips comments, hashbangs, and JSX comment wrappers while preserving URLs and regexes", () => {
    const tsCode = [
      "#!/usr/bin/env bun",
      "// full-line comment",
      "/* block",
      "   comment */",
      "",
      'const url = "https://example.test/a/*not-comment*/";',
      'if (url) /"/.test(url);',
      "export default /foo\\/bar/g;",
      "const ratio = count! / 2; // inline comment still leaves code on this line",
      "",
    ].join("\n");
    expect(countSloc(tsCode, "src/example.ts")).toBe(4);
    expect(measureFile("src/example.ts", tsCode)).toEqual({
      path: "src/example.ts",
      lines: 4,
      surface: "prod",
      unit: "sloc",
    });
    expect(measureFile("tests/example.test.ts", tsCode)).toEqual({
      path: "tests/example.test.ts",
      lines: 9,
      surface: "tests",
      unit: "lines",
    });

    const tsxCode = [
      "export function Card() {",
      "  return (",
      "    <div>",
      "      {/*",
      "        multi-line JSX comment",
      "      */}",
      "      <span>ok</span>{/* inline */}<b>hi</b>",
      "    </div>",
      "  );",
      "}",
      "",
    ].join("\n");
    expect(countSloc(tsxCode, "gui/src/Card.tsx")).toBe(7);
  });

  test("checkBaselines v2 retirement matches SURFACE_CAPS and surfaceFor across all six surfaces", () => {
    const baselineRel = "tests/fixtures/file-size-baseline.json";
    const distinctCaps: Record<Surface, number> = {
      prod: 500,
      scripts: 600,
      tests: 800,
      rust: 1000,
      css: 900,
      other: 2000,
    };
    const loweredCaps: Record<Surface, number> = {
      prod: 100,
      scripts: 100,
      tests: 100,
      rust: 100,
      css: 100,
      other: 100,
    };
    const samples: ReadonlyArray<readonly [string, Surface]> = [
      ["src/example.ts", "prod"],
      ["gui/src/App.tsx", "prod"],
      ["scripts/tool.ts", "scripts"],
      [".github/scripts/gate.cjs", "scripts"],
      ["tests/a/foo.test.ts", "tests"],
      ["gui/tests/bar.test.tsx", "tests"],
      ["native/ocx-child/src/lib.rs", "rust"],
      ["src/nested/mod.rs", "rust"],
      ["gui/src/styles.css", "css"],
      ["docs-site/guide.md", "other"],
      ["src/styles.css", "other"],
      ["scripts/run.sh", "other"],
    ];

    for (const caps of [{ ...SURFACE_CAPS }, distinctCaps, loweredCaps]) {
      const root = mkdtempSync(join(tmpdir(), "ocx-ratchet-tamper-"));
      try {
        const git = initFixtureRepo(root);
        const write = (rel: string, data: string) => {
          mkdirSync(dirname(join(root, rel)), { recursive: true });
          writeFileSync(join(root, rel), data);
        };
        const aboveFiles: Record<string, number> = {};
        const atFiles: Record<string, number> = {};
        for (const [path, expectedSurface] of samples) {
          expect(surfaceFor(path), path).toBe(expectedSurface);
          write(path, "one\n");
          const effectiveCap = Math.max(SURFACE_CAPS[expectedSurface], caps[expectedSurface]);
          aboveFiles[path] = effectiveCap + 1;
          atFiles[path] = effectiveCap;
        }
        write(baselineRel, JSON.stringify({ version: 2, caps, exempt: [], files: aboveFiles }));
        git("add", ".");
        git("commit", "-qm", "above");
        write(baselineRel, JSON.stringify({ version: 2, caps, exempt: [], files: {} }));
        checkBaselines(root, ["--base", "HEAD"]);

        write(baselineRel, JSON.stringify({ version: 2, caps, exempt: [], files: atFiles }));
        git("add", ".");
        git("commit", "-qm", "at");
        for (const [path] of samples) {
          const nextFiles = { ...atFiles };
          delete nextFiles[path];
          write(baselineRel, JSON.stringify({ version: 2, caps, exempt: [], files: nextFiles }));
          expect(() => checkBaselines(root, ["--base", "HEAD"])).toThrow("Removed live file-size cap: " + path);
        }
      } finally {
        removeTreeWithRetry(root);
      }
    }
  });
});

describe("file-size ratchet: scan filter", () => {
  test("스캔제외: 화이트리스트 밖·제외 접두·bun.lock은 evaluate에 안 들어온다", () => {
    expect(isScannedPath("src/config.ts")).toBe(true);
    expect(isScannedPath("gui/src/pages/Models.tsx")).toBe(true);
    expect(isScannedPath(".github/workflows/ci.yml")).toBe(true);
    expect(isScannedPath("scripts/foo.sh")).toBe(true);
    expect(isScannedPath("package.json")).toBe(true);
    expect(isScannedPath("README.md")).toBe(true);
    expect(isScannedPath("gui/src/styles.css")).toBe(true);
    expect(isScannedPath(".github/scripts/issue-quality.test.cjs")).toBe(true);
    expect(isScannedPath("scripts/foo.mjs")).toBe(true);

    expect(isScannedPath("devlog/_fin/260914_godfile_round2/010.md")).toBe(false);
    expect(isScannedPath("assets/banner.png")).toBe(false);
    expect(isScannedPath("docs-site/public/favicon.png")).toBe(false);
    expect(isScannedPath("docs-site/src/assets/og.png")).toBe(false);
    expect(isScannedPath("gui/dist/index.js")).toBe(false);
    expect(isScannedPath("gui/dist")).toBe(false);
    expect(isScannedPath("bun.lock")).toBe(false);
    expect(isScannedPath("docs-site/src/content/docs/index.mdx")).toBe(false);
    expect(isScannedPath("src/generated/model-metadata.ts")).toBe(true);
  });
});

describe("file-size ratchet: repository", () => {
  test("저장소 스캔: 커밋된 기준선 대비 offender가 없다", () => {
    const baseline = loadBaseline(
      readFileSync(repoPath("tests/fixtures/file-size-baseline.json"), "utf8"),
    );
    expect(baseline.exempt).toEqual([...EXEMPT_PATHS]);

    const scanned = scanRepo(repoRoot());
    expect(scanned.length).toBeGreaterThan(0);
    expect(scanned.some((file) => file.path.startsWith("devlog/"))).toBe(false);
    expect(scanned.some((file) => file.path === "bun.lock")).toBe(false);

    const rows = evaluate(scanned, baseline);
    expect(rows.filter(isOffender)).toEqual([]);
    expect(
      rows.filter((row) => row.verdict === "EXEMPT").map((row) => row.path).sort(),
    ).toEqual([...EXEMPT_PATHS].slice().sort());
  });
});

describe("file-size ratchet: exemption classification", () => {
  const GENERATOR_BANNER = /@generated|DO NOT EDIT|Do not edit/;

  const headOf = (path: string): string =>
    readFileSync(repoPath(path), "utf8").split("\n").slice(0, 12).join("\n");

  test("분류: 두 목록은 서로소이고 합집합이 면제 목록이다", () => {
    const lists = [GENERATED_PATHS, DATA_SNAPSHOT_PATHS].map((list) => [...list]);
    const all = lists.flat();

    expect(new Set(all).size).toBe(all.length);
    expect([...all].sort()).toEqual([...EXEMPT_PATHS]);
    expect(EXEMPT_PATHS.filter((path) => path.startsWith("gui/src/i18n/"))).toEqual([]);
    expect(isScannedPath("gui/src/i18n/locales/en/shell.ts")).toBe(true);

    for (const path of EXEMPT_PATHS) expect(readFileSync(repoPath(path), "utf8").length).toBeGreaterThan(0);
  });

  test("분류: generated로 분류된 파일만 생성기 배너를 가진다", () => {
    for (const path of GENERATED_PATHS) expect(GENERATOR_BANNER.test(headOf(path))).toBe(true);
    for (const path of DATA_SNAPSHOT_PATHS) {
      expect(GENERATOR_BANNER.test(headOf(path))).toBe(false);
    }

    expect(GENERATOR_BANNER.test(headOf("src/generated/model-metadata.ts"))).toBe(true);
    expect([...EXEMPT_PATHS]).not.toContain("src/generated/model-metadata.ts");
    expect(isScannedPath("src/generated/model-metadata.ts")).toBe(true);
  });

  test("면제: --update는 면제 경로에 캡을 만들지 않고 기존 캡을 올리지도 않는다", () => {
    const exemptPath = "scripts/model-metadata.source.json";
    const baseline: Baseline = { exempt: [exemptPath], files: { "src/held.ts": 700 } };
    const current: FileSize[] = [
      { path: exemptPath, lines: 9000 },
      { path: "src/held.ts", lines: 9999 },
    ];

    const seeded = updateBaseline(current, baseline, true);
    expect(seeded.files[exemptPath]).toBeUndefined();
    expect(seeded.exempt).toEqual([exemptPath]);
    expect(seeded.files["src/held.ts"]).toBe(700);

    // Shrinking below the 500 SLOC threshold prunes the entry; shrinking above 500 lowers the cap.
    const lowered = updateBaseline([{ path: "src/held.ts", lines: 550 }], baseline, false);
    expect(lowered.files["src/held.ts"]).toBe(550);
    const pruned = updateBaseline([{ path: "src/held.ts", lines: 40 }], baseline, false);
    expect(pruned.files["src/held.ts"]).toBeUndefined();
  });
});
