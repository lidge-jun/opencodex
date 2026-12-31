import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkStateRegistry } from "../../scripts/check-state-registry";
import { GUI_DIRECTORY_SCANNER_RULES, planAffectedGuiTests } from "../../scripts/ci/affected-gui-tests";
import { repositorySources } from "../../scripts/ci/affected-tests";
import { planStaticChecks, runStaticChecks, type StaticCheckSpec } from "../../scripts/ci/run-static-checks";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";

describe("run-static-checks planner and concurrent runner", () => {
  test("docs-only pull request runs privacy and structure checks; ci-scoped PR runs all 11 checks with base roster comparison", () => {
    const docsOnly = planStaticChecks({ eventName: "pull_request", ciScope: false, guiChanged: false });
    expect(docsOnly.map(s => s.id)).toEqual([
      "privacy", "structure", "file-size", "baseline-tamper", "comments",
      "lint-root", "function-budgets", "ratchets", "source-oracles",
      "test-quality", "vague-modules", "unused-exports",
    ]);

    const scopedPr = planStaticChecks({ eventName: "pull_request", ciScope: true, guiChanged: false });
    expect(scopedPr.map(s => s.id)).toEqual([
      "privacy", "structure", "file-size", "baseline-tamper", "comments",
      "lint-root", "function-budgets", "ratchets", "source-oracles",
      "test-quality", "vague-modules", "unused-exports",
      "tsc-root", "tsc-doctor", "typecheck-bun", "tsc-docker",
      "i18n", "test-roster", "arch", "state-registry", "skill-surface",
    ]);
    expect(scopedPr.find(s => s.id === "test-roster")!.cmd).toEqual(["bun", "run", "check:test-roster", "--base", "HEAD^1"]);
    expect(scopedPr.find(s => s.id === "baseline-tamper")!.cmd).toEqual(["bun", "run", "check:baseline-tamper", "--base", "HEAD^1"]);
    expect(scopedPr.find(s => s.id === "comments")!.cmd).toEqual(["bun", "run", "check:comments", "--base", "HEAD^1"]);
    expect(scopedPr.find(s => s.id === "function-budgets")!.cmd).toEqual(["bun", "run", "check:function-budgets", "--base", "HEAD^1"]);

    const withGui = planStaticChecks({ eventName: "pull_request", ciScope: true, guiChanged: true });
    expect(withGui.at(-1)!.id).toBe("lint-gui");

    const dispatch = planStaticChecks({ eventName: "workflow_dispatch", ciScope: false, guiChanged: true });
    expect(dispatch.find(s => s.id === "test-roster")!.cmd).toEqual(["bun", "run", "check:test-roster"]);
    expect(dispatch.find(s => s.id === "function-budgets")!.cmd).toEqual(["bun", "run", "check:function-budgets"]);
    expect(dispatch.map(s => s.id)).not.toContain("baseline-tamper");
    expect(dispatch.map(s => s.id)).not.toContain("comments");
    expect(dispatch.map(s => s.id)).toContain("lint-gui");
  });

  test("runs Track A and Track B concurrently without short-circuiting on failure and preserves deterministic order", async () => {
    const specs: StaticCheckSpec[] = [
      { id: "scan-1", label: "Scan 1", track: "scan", cmd: ["echo"] },
      { id: "tc-1", label: "TC 1", track: "typecheck", cmd: ["echo"] },
      { id: "scan-2", label: "Scan 2", track: "scan", cmd: ["echo"] },
      { id: "tc-2", label: "TC 2", track: "typecheck", cmd: ["echo"] },
    ];
    let active = 0;
    let peakActive = 0;
    const ran: string[] = [];

    const results = await runStaticChecks(specs, {
      concurrency: 2,
      runner: async spec => {
        active += 1;
        peakActive = Math.max(peakActive, active);
        await Bun.sleep(15);
        ran.push(spec.id);
        active -= 1;
        if (spec.id === "tc-1") {
          return { spec, exitCode: 2, durationMs: 15, stdout: "", stderr: "type error" };
        }
        if (spec.id === "scan-1") {
          throw new Error("spawn failure");
        }
        return { spec, exitCode: 0, durationMs: 15, stdout: "ok", stderr: "" };
      },
    });

    expect(peakActive).toBe(2);
    expect(ran.sort()).toEqual(["scan-1", "scan-2", "tc-1", "tc-2"]);
    expect(results.map(r => [r.spec.id, r.exitCode])).toEqual([
      ["scan-1", 1],
      ["tc-1", 2],
      ["scan-2", 0],
      ["tc-2", 0],
    ]);
    expect(results[0]!.stderr).toContain("spawn failure");
  });
});

describe("Stage 1 affected GUI test selector", () => {
  const fixtureSources = (files: Record<string, string>) => ({
    paths: new Set(Object.keys(files)),
    read: (p: string) => files[p] ?? "",
  });

  const baseFiles: Record<string, string> = {
    "src/shared/provider-types.ts": "export type ProviderId = string;\n",
    "src/unrelated/cli-only.ts": "export const cliOnly = true;\n",
    "tests/helpers/catalog-provider-fetch.ts": "export const stubFetch = () => {};\n",
    "gui/src/lib/providers.ts": 'import type { ProviderId } from "../../../src/shared/provider-types";\nexport const p: ProviderId = "a";\n',
    "gui/src/components/Panel.tsx": 'import { p } from "@/lib/providers";\nexport const Panel = () => p;\n',
    "gui/tests/panel.test.tsx": 'import { Panel } from "@/components/Panel";\nconsole.log(Panel);\n',
    "gui/tests/models-empty-provider.test.tsx": 'import { stubFetch } from "../../tests/helpers/catalog-provider-fetch";\nconsole.log(stubFetch);\n',
    "gui/tests/form-controls-rule.test.ts": "export const rule = true;\n",
    "gui/tests/standalone.test.ts": "export const ok = 1;\n",
    "gui/tests/other-1.test.ts": "export const ok = 1;\n",
    "gui/tests/other-2.test.ts": "export const ok = 1;\n",
    "gui/tests/other-3.test.ts": "export const ok = 1;\n",
  };

  test("returns none when only unrelated non-GUI modules changed", () => {
    const plan = planAffectedGuiTests(fixtureSources(baseFiles), ["src/unrelated/cli-only.ts"]);
    expect(plan.mode).toBe("none");
    expect(plan.selected).toEqual([]);
  });

  test("traces reverse imports across src/ -> gui/src/ -> gui/tests/ including @/ aliases", () => {
    const fromSrc = planAffectedGuiTests(fixtureSources(baseFiles), ["src/shared/provider-types.ts"]);
    expect(fromSrc.mode).toBe("selected");
    expect(fromSrc.selected).toEqual(["gui/tests/panel.test.tsx"]);

    const fromHelper = planAffectedGuiTests(fixtureSources(baseFiles), ["tests/helpers/catalog-provider-fetch.ts"]);
    expect(fromHelper.mode).toBe("selected");
    expect(fromHelper.selected).toEqual(["gui/tests/models-empty-provider.test.tsx"]);

    const fromGui = planAffectedGuiTests(fixtureSources(baseFiles), ["gui/src/components/Panel.tsx"]);
    expect(fromGui.mode).toBe("selected");
    expect(fromGui.selected).toEqual(["gui/tests/form-controls-rule.test.ts", "gui/tests/panel.test.tsx"]);

    const directTest = planAffectedGuiTests(fixtureSources(baseFiles), ["gui/tests/standalone.test.ts"]);
    expect(directTest.mode).toBe("selected");
    expect(directTest.selected).toEqual(["gui/tests/standalone.test.ts"]);

    // Deleted or renamed modules absent from HEAD's `git ls-files` (sources.paths) still select
    // gui/tests/ that hold dangling extensionless imports against the removed path.
    const withoutSrcModule = { ...baseFiles };
    delete withoutSrcModule["src/shared/provider-types.ts"];
    const deletedSrc = planAffectedGuiTests(fixtureSources(withoutSrcModule), ["src/shared/provider-types.ts"]);
    expect(deletedSrc.mode).toBe("selected");
    expect(deletedSrc.selected).toEqual(["gui/tests/panel.test.tsx"]);

    const withoutGuiModule = { ...baseFiles };
    delete withoutGuiModule["gui/src/components/Panel.tsx"];
    const deletedGui = planAffectedGuiTests(fixtureSources(withoutGuiModule), ["gui/src/components/Panel.tsx"]);
    expect(deletedGui.mode).toBe("selected");
    expect(deletedGui.selected).toContain("gui/tests/panel.test.tsx");

    // Ordinary and escape-bearing filenames (unicode, identity escape, line continuation) all match.
    const escapedFiles: Record<string, string> = {
      ...baseFiles,
      "gui/tests/ordinary-read.test.ts": 'read("../../app/Sources/NativeTray/AccountSwitch.swift");\n',
      "gui/tests/unicode-read.test.ts": 'read("../../app/Sources/NativeTray/AccountSwitch.\\u0073wift");\n',
      "gui/tests/identity-read.test.ts": 'read("../../app/Sources/NativeTray/AccountSwitc\\h.swift");\n',
      "gui/tests/linecont-read.test.ts": 'read("../../app/Sources/NativeTray/Account\\\nSwitch.swift");\n',
    };
    const escapedPlan = planAffectedGuiTests(fixtureSources(escapedFiles), ["app/Sources/NativeTray/AccountSwitch.swift"]);
    expect(escapedPlan.mode).toBe("selected");
    expect(escapedPlan.selected).toEqual([
      "gui/tests/identity-read.test.ts",
      "gui/tests/linecont-read.test.ts",
      "gui/tests/ordinary-read.test.ts",
      "gui/tests/unicode-read.test.ts",
    ]);
  });

  test("falls back to full gui/tests on GUI config, CSS, helper, fixture, lockfile, or CI harness changes", () => {
    for (const path of [
      "gui/package.json",
      "gui/bun.lock",
      "gui/vite.config.ts",
      "gui/tsconfig.app.json",
      "gui/src/index.css",
      "gui/tests/helpers/action-dialog.ts",
      "gui/tests/fixtures/management-writes-v2.100.38.json",
      "package.json",
      ".github/workflows/ci.yml",
    ]) {
      const plan = planAffectedGuiTests(fixtureSources(baseFiles), [path]);
      expect(plan.mode, path).toBe("all");
    }
  });

  test("gui/package.json defines build:bundle and ci.yml keeps full tsc -b build in gates while shards use build:bundle", () => {
    const guiPkg = JSON.parse(readFileSync(repoPath("gui", "package.json"), "utf8")) as { scripts: Record<string, string> };
    expect(guiPkg.scripts.build).toBe("tsc -b && vite build");
    expect(guiPkg.scripts["build:bundle"]).toBe("vite build");

    const ci = Bun.YAML.parse(readFileSync(repoPath(".github", "workflows", "ci.yml"), "utf8")) as {
      jobs: Record<string, { steps?: Array<{ name?: string; run?: string }> }>;
    };
    expect(ci.jobs.gates!.steps!.find(s => s.name === "GUI build")?.run).toContain("bun run build");
    for (const jobId of ["test", "test-changed", "platform-macos", "macos-control", "platform-windows"]) {
      const runs = (ci.jobs[jobId]?.steps ?? []).map(s => s.run ?? "").join("\n");
      expect(runs, jobId).toContain("bun run build:bundle");
    }
  });

  test("checkStateRegistry pre-filter still catches escaped data extensions (\\j, \\., line continuations)", () => {
    const dir = mkdtempSync(join(tmpdir(), "ocx-state-reg-escape-"));
    try {
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, "src", "escaped.ts"), [
        'export const a = "a.\\json";',
        'export const b = "b.j\\son";',
        'export const c = "c.j\\\nson";',
        'export const d = "d\\.db";',
        'export const e = "e.s\\qlite";',
      ].join("\n"));
      const report = checkStateRegistry(dir, [], new Set());
      expect(report.unregistered.map(u => u.name).sort()).toEqual(["a.json", "b.json", "c.json", "d.db", "e.sqlite"]);
    } finally {
      removeTreeWithRetry(dir);
    }
  });

  test("covers every directory- and glob-scanning GUI test including v2 components, pages, and unimported i18n modules", () => {
    const sources = repositorySources();
    const mapped = new Set(GUI_DIRECTORY_SCANNER_RULES.map(r => r.testFile));
    // Public-asset directory scanners are covered by FULL_GUI_FALLBACK_PATTERNS (/^gui\/public\//).
    const publicAssetScanners = new Set([
      "gui/tests/provider-marks-assets.test.ts",
      "gui/tests/provider-icons.test.ts",
    ]);

    // Static guard: every gui/tests/*.test.{ts,tsx} using readdir/Glob/locale-modules must be mapped.
    const unmapped: string[] = [];
    for (const path of sources.paths) {
      if (!/^gui\/tests\/.+\.test\.tsx?$/.test(path)) continue;
      const content = sources.read(path);
      if (/\b(?:readdir(?:Sync)?|Glob)\b|locale-modules/.test(content)) {
        if (!mapped.has(path) && !publicAssetScanners.has(path)) {
          unmapped.push(path);
        }
      }
    }
    expect(unmapped).toEqual([]);

    // Live selection checks against real repository sources.
    const v2Card = planAffectedGuiTests(sources, ["gui/src/components/v2-accounts/AccountCard.tsx"]);
    expect(v2Card.mode).toBe("selected");
    for (const req of [
      "gui/tests/form-controls-rule.test.ts",
      "gui/tests/switch-rule.test.ts",
      "gui/tests/professional-rules.test.ts",
      "gui/tests/control-size-rule.test.ts",
      "gui/tests/text-encoding-hygiene.test.ts",
    ]) {
      expect(v2Card.selected, `v2-accounts -> ${req}`).toContain(req);
    }

    const usagePage = planAffectedGuiTests(sources, ["gui/src/pages/Usage.tsx"]);
    expect(usagePage.mode).toBe("selected");
    for (const req of [
      "gui/tests/form-controls-rule.test.ts",
      "gui/tests/switch-rule.test.ts",
      "gui/tests/professional-rules.test.ts",
      "gui/tests/text-encoding-hygiene.test.ts",
    ]) {
      expect(usagePage.selected, `pages/Usage -> ${req}`).toContain(req);
    }

    const i18nLeak = planAffectedGuiTests(sources, ["gui/src/i18n/stateful-leak.ts"]);
    expect(i18nLeak.mode).toBe("selected");
    expect(i18nLeak.selected).toContain("gui/tests/i18n-pure-modules.test.ts");
    expect(i18nLeak.selected).toContain("gui/tests/text-encoding-hygiene.test.ts");

    const newLocaleFile = planAffectedGuiTests(sources, ["gui/src/i18n/locales/ko/new-unimported.ts"]);
    expect(newLocaleFile.mode).toBe("selected");
    expect(newLocaleFile.selected).toContain("gui/tests/i18n-pure-modules.test.ts");
    expect(newLocaleFile.selected).toContain("gui/tests/locale-parity.test.ts");
    expect(newLocaleFile.selected).toContain("gui/tests/i18n-locales.test.ts");
    expect(newLocaleFile.selected).toContain("gui/tests/text-encoding-hygiene.test.ts");

    for (const linkRoute of [
      "src/server/management/link-routes.ts",
      "src/server/management/link-enrollment.ts",
      "src/server/management/link-route-state.ts",
      "src/server/management/link-child-ops-routes.ts",
    ]) {
      const linkPlan = planAffectedGuiTests(sources, [linkRoute]);
      expect(linkPlan.mode, linkRoute).toBe("selected");
      expect(linkPlan.selected, linkRoute).toContain("gui/tests/remote-link.test.tsx");
    }
  }, 30_000);
});
