/** Cross-integration between U-09a (prepare/activate npm updates) and U-07b (startup selector). */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { inspectActivationLock, readActivationJournal } from "../../src/update/activation-journal.mjs";
import { confirmServingActivation, openLauncherActivation, runLauncherUpdateStartup } from "../../src/update/launcher-update-flow.mjs";
import { activatePreparedNpmUpdate, transactionAdapter } from "../../src/update/npm-activate.mjs";
import { prepareNpmUpdate } from "../../src/update/npm-prepare.mjs";
import { installSelector, selectorRepairHint } from "../../src/update/selector-install.mjs";
import { runSelector, selectorRuntimeCandidates, type SelectorOptions } from "../../src/update/selector.mjs";
import { installedPackageVersion, transactionalNpmUpdateAsync } from "../../src/update/transactional-install.mjs";
import { journaledNpmUpdateAsync } from "../helpers/journaled-npm-update";
import { PKG, replaceLivePackage, stagedPackageIn, updateFixture, versionOf, type UpdateFixture } from "../helpers/npm-prepare-fixture";
import { repoPath } from "../helpers/repo-root";

setDefaultTimeout(60_000);

const START_ID = "a".repeat(32);
let fixture: UpdateFixture;
let home: string;
let scope: string;
let liveRoot: string;

/** Add the CLI entry that selector.mjs checks alongside verifyInstallTree. */
function writeCliEntry(packageDir: string): void {
  mkdirSync(join(packageDir, "src", "cli"), { recursive: true });
  writeFileSync(join(packageDir, "src", "cli", "index.ts"), "export {};\n");
}

function runHomeSelector(options: Partial<SelectorOptions> = {}) {
  return runSelector({
    home,
    root: liveRoot,
    startId: START_ID,
    budgetMs: process.platform === "win32" ? 17_000 : 5_000,
    ...options,
  });
}

function knownJournal(): Record<string, any> {
  const read = readActivationJournal({ home, scopeRoot: scope });
  if (read.status !== "known") throw new Error("expected known activation journal, got " + read.status);
  return read.value as unknown as Record<string, any>;
}

const moduleUrl = (rel: string) => JSON.stringify(pathToFileURL(repoPath(rel)).href);

beforeEach(() => {
  fixture = updateFixture("1.0.0");
  home = fixture.stateHome;
  scope = fixture.scopeDir;
  liveRoot = fixture.packageDir;
  // Pin a non-live port so selector port probes never touch a developer proxy on 10100.
  writeFileSync(join(home, "config.json"), JSON.stringify({ port: 1 }));
  // Mirrors a service install, which keeps selector.mjs in <home>/update/ before any update runs.
  installSelector({ home });
  writeCliEntry(liveRoot);
  fixture.npm.after = (args, step) => {
    if (step.name !== "install") return;
    writeCliEntry(stagedPackageIn(step.cwd ?? args[args.indexOf("--prefix") + 1]!));
  };
});

afterEach(() => {
  fixture.cleanup();
});

describe("U-09a prepare/activate with U-07b startup selector", () => {
  test("during staging before swap, selector leaves the live package and prepared stage untouched", async () => {
    const prepared = await prepareNpmUpdate(fixture.options());
    if (!prepared.ok) throw new Error(prepared.error);
    expect(fixture.stages()).toHaveLength(1);

    const candidates = selectorRuntimeCandidates({
      root: liveRoot,
      previousNames: readdirSync(scope),
    });
    expect(candidates.map(candidate => candidate.kind)).toEqual(["bun"]);
    expect(candidates.some(candidate => candidate.path.includes(".ocx-staging-"))).toBe(false);

    const before = await runHomeSelector();
    expect({ code: before.code, outcome: before.outcome, error: before.error }).toEqual({
      code: 0, outcome: "no-journal", error: undefined,
    });
    expect(versionOf(liveRoot)).toBe("1.0.0");
    expect(fixture.stages()).toHaveLength(1);

    const activated = await activatePreparedNpmUpdate({
      prepared: prepared.prepared,
      stopRuntime: () => ({ ok: true, stopped: true }),
      resumeRuntime: () => ({ ok: true }),
      swap: handoff => {
        const adapter = transactionAdapter(handoff);
        return journaledNpmUpdateAsync({
          packageDir: liveRoot,
          pkgName: PKG,
          targetVersion: handoff.version,
          tag: "latest",
          stateHome: home,
          runNpm: adapter.runNpm,
          mayReplacePackage: adapter.mayReplacePackage,
          deps: { ...adapter.deps, sleep: () => {} },
        });
      },
    });
    expect(activated).toMatchObject({ ok: true, reprepared: 0, version: "2.0.0", swap: { ok: true, phase: "done" } });
    expect(versionOf(liveRoot)).toBe("2.0.0");
    expect(fixture.stages()).toEqual([]);
  });

  test("after a U-09a swap completes, selector advances swapped to probation and the serving proxy commits it", async () => {
    const prepared = await prepareNpmUpdate(fixture.options());
    if (!prepared.ok) throw new Error(prepared.error);

    const hint = selectorRepairHint({ home });
    expect(hint).toContain(" repair");
    expect(existsSync(join(home, "update", "selector.mjs"))).toBe(true);

    const activated = await activatePreparedNpmUpdate({
      prepared: prepared.prepared,
      stopRuntime: () => ({ ok: true, stopped: true }),
      resumeRuntime: () => ({ ok: true }),
      swap: handoff => {
        const adapter = transactionAdapter(handoff);
        return journaledNpmUpdateAsync({
          packageDir: liveRoot,
          pkgName: PKG,
          targetVersion: handoff.version,
          tag: "latest",
          stateHome: home,
          runNpm: adapter.runNpm,
          mayReplacePackage: adapter.mayReplacePackage,
          deps: { ...adapter.deps, sleep: () => {} },
        });
      },
    });
    expect(activated).toMatchObject({ ok: true, version: "2.0.0", swap: { ok: true, phase: "done" } });
    const swapped = knownJournal();
    expect(swapped.phase).toBe("swapped");
    expect(fixture.stages()).toEqual([]);

    const selected = await runHomeSelector();
    expect({ code: selected.code, outcome: selected.outcome, error: selected.error }).toEqual({
      code: 0, outcome: "starting-new-version", error: undefined,
    });
    expect(versionOf(liveRoot)).toBe("2.0.0");
    expect(knownJournal()).toMatchObject({
      attempt: swapped.attempt,
      phase: "probation",
      startAttempts: [{ id: START_ID, slot: "new" }],
    });

    expect(confirmServingActivation({
      home,
      packageDir: liveRoot,
      version: "2.0.0",
      attempt: swapped.attempt,
    })).toBe(true);
    expect(knownJournal().phase).toBe("committed");
    expect(await runHomeSelector()).toMatchObject({ code: 0, outcome: "nothing-to-do" });
  });

  test("after an interrupted U-09a swap with a prepared staging tree, selector restores LKG and leaves stages untouched", async () => {
    const script = [
      'import { createHash } from "node:crypto";',
      'import { copyFileSync, chmodSync, mkdirSync, truncateSync, writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      "import { openLauncherActivation } from " + moduleUrl("src/update/launcher-update-flow.mjs") + ";",
      "import { activatePreparedNpmUpdate, transactionAdapter } from " + moduleUrl("src/update/npm-activate.mjs") + ";",
      "import { prepareNpmUpdate } from " + moduleUrl("src/update/npm-prepare.mjs") + ";",
      "import { transactionalNpmUpdateAsync } from " + moduleUrl("src/update/transactional-install.mjs") + ";",
      "const [packageDir, stateHome] = process.argv.slice(-2);",
      "const PKG = " + JSON.stringify(PKG) + ";",
      'const bytes = Buffer.from("tarball of 2.0.0");',
      'const integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");',
      "const writeTree = (dir, version) => {",
      '  const bun = join(dir, "node_modules", "bun");',
      '  mkdirSync(join(dir, "bin"), { recursive: true });',
      '  mkdirSync(join(dir, "src", "cli"), { recursive: true });',
      '  mkdirSync(join(dir, "src", "update"), { recursive: true });',
      '  mkdirSync(join(bun, "bin"), { recursive: true });',
      '  mkdirSync(join(dir, "node_modules", "zod"), { recursive: true });',
      '  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: PKG, version, engines: { node: ">=18" }, dependencies: { bun: "1.5.0", zod: "1.0.0" } }));',
      '  writeFileSync(join(dir, "bin", "ocx.mjs"), "#!/usr/bin/env node\\n// " + "x".repeat(1200) + "\\n");',
      '  writeFileSync(join(dir, "src", "cli", "index.ts"), "export {};\\n");',
      '  writeFileSync(join(bun, "package.json"), JSON.stringify({ name: "bun", version: "1.5.0" }));',
      '  writeFileSync(join(bun, "bin", "bun.exe"), "#!/bin/sh\\necho 1.5.0\\nexit 0\\n");',
      '  truncateSync(join(bun, "bin", "bun.exe"), 10 * 1024 * 1024 + 4096);',
      '  chmodSync(join(bun, "bin", "bun.exe"), 0o755);',
      '  writeFileSync(join(dir, "node_modules", "zod", "package.json"), JSON.stringify({ name: "zod", version: "1.0.0" }));',
      "};",
      "const runNpm = async (args, step) => {",
      '  if (step.name === "resolve") return { status: 0, stdout: JSON.stringify({ version: "2.0.0", "dist.integrity": integrity, "dist.tarball": "http://127.0.0.1/2.0.0.tgz", dependencies: { bun: "1.5.0", zod: "1.0.0" }, engines: { node: ">=18" } }) };',
      '  const prefix = step.cwd ?? args[args.indexOf("--prefix") + 1]; writeTree(join(prefix, "node_modules", ...PKG.split("/")), "2.0.0"); copyFileSync(join(prefix, "package-lock.json"), join(prefix, "node_modules", ".package-lock.json"));',
      "  return { status: 0, processTreeExited: true };",
      "};",
      'const probe = (_file, args) => ({ status: 0, signal: null, stdout: args.some(arg => arg.endsWith("ocx.mjs")) ? "opencodex v2.0.0\\n" : "1.5.0\\n" });',
      'const prepared = await prepareNpmUpdate({ packageDir, pkgName: PKG, request: { tag: "latest" }, stateHome, runNpm, node: { path: "node", version: "22.0.0" }, deps: { probe } });',
      "if (!prepared.ok) throw new Error(prepared.error);",
      "await activatePreparedNpmUpdate({",
      "  prepared: prepared.prepared,",
      "  stopRuntime: () => ({ ok: true, stopped: true }),",
      "  resumeRuntime: () => ({ ok: true }),",
      "  swap: async handoff => {",
      "    const adapter = transactionAdapter(handoff);",
      '    const activation = openLauncherActivation({ home: stateHome, packageDir, currentVersion: "1.0.0", targetVersion: handoff.version, snapshotRequired: false });',
      "    let moves = 0;",
      "    return transactionalNpmUpdateAsync({",
      '      packageDir, pkgName: PKG, targetVersion: handoff.version, tag: "latest", stateHome, activation,',
      "      runNpm: adapter.runNpm, mayReplacePackage: adapter.mayReplacePackage,",
      "      deps: { ...adapter.deps, sleep: () => {}, rename: (from, to) => {",
      "        adapter.deps.rename(from, to);",
      '        if ((moves += 1) === 1) process.kill(process.pid, "SIGKILL");',
      "      } },",
      "    });",
      "  },",
      "});",
    ].join("\n");

    const killed = spawnSync(process.execPath, ["--input-type=module", "-e", script, liveRoot, home], {
      encoding: "utf8",
      timeout: 60_000,
    });
    expect(
      killed.signal === "SIGKILL" || (process.platform === "win32" && killed.status === 1),
      JSON.stringify({ status: killed.status, signal: killed.signal, stderr: killed.stderr }),
    ).toBe(true);

    // Between the two renames: live is vacant, LKG holds 1.0.0, .ocx-restore exists, journal is activating, and staging trees sit beside it.
    expect(existsSync(liveRoot)).toBe(false);
    expect(versionOf(join(scope, ".ocx-lkg-1.0.0"))).toBe("1.0.0");
    expect(existsSync(join(scope, ".ocx-restore"))).toBe(true);
    expect(knownJournal().phase).toBe("activating");
    const stagesBefore = fixture.stages().sort();
    expect(stagesBefore.length).toBeGreaterThanOrEqual(1);

    // Selector runtime discovery must pick .ocx-lkg-1.0.0, never a U-09a staging folder.
    const candidates = selectorRuntimeCandidates({
      root: liveRoot,
      previousNames: readdirSync(scope),
    });
    expect(candidates.some(candidate => candidate.kind === "previous-bun" && candidate.path.includes(".ocx-lkg-1.0.0"))).toBe(true);
    expect(candidates.some(candidate => candidate.path.includes(".ocx-staging-"))).toBe(false);

    const restored = await runHomeSelector();
    expect({ code: restored.code, outcome: restored.outcome, error: restored.error }).toEqual({
      code: 0, outcome: "restored", error: undefined,
    });
    expect(versionOf(liveRoot)).toBe("1.0.0");
    expect(existsSync(join(scope, ".ocx-restore"))).toBe(false);
    expect(knownJournal()).toMatchObject({ phase: "cancelled", step: "cancelled", reason: "interrupted-swap" });
    expect(inspectActivationLock({ home }).status).not.toBe("alive");
    expect(fixture.stages().sort()).toEqual(stagesBefore);

    const startup = runLauncherUpdateStartup({
      home,
      packageDir: liveRoot,
      argv: ["node", "ocx", "start"],
      updaterIsRunning: () => false,
      warn() {},
    } as never);
    expect(startup).toEqual({ action: "startup" });
    expect(versionOf(liveRoot)).toBe("1.0.0");

    // A follow-up U-09a update succeeds cleanly after selector recovery without reusing abandoned stages.
    const retry = await prepareNpmUpdate(fixture.options());
    if (!retry.ok) throw new Error(retry.error);
    expect(stagesBefore).not.toContain(retry.prepared.stageRoot.split(/[\\/]/).pop()!);
    const activated = await activatePreparedNpmUpdate({
      prepared: retry.prepared,
      stopRuntime: () => ({ ok: true, stopped: true }),
      resumeRuntime: () => ({ ok: true }),
      swap: handoff => {
        const adapter = transactionAdapter(handoff);
        return journaledNpmUpdateAsync({
          packageDir: liveRoot,
          pkgName: PKG,
          targetVersion: handoff.version,
          tag: "latest",
          stateHome: home,
          runNpm: adapter.runNpm,
          mayReplacePackage: adapter.mayReplacePackage,
          deps: { ...adapter.deps, sleep: () => {} },
        });
      },
    });
    expect(activated).toMatchObject({ ok: true, version: "2.0.0", swap: { ok: true, phase: "done" } });
    expect(versionOf(liveRoot)).toBe("2.0.0");
    expect(knownJournal().phase).toBe("swapped");
    // Abandoned stages from the killed process stay untouched; only the follow-up update's own stages were cleaned.
    expect(fixture.stages().sort()).toEqual(stagesBefore);
  });

  test("selector ignores pre_snapshot and cancelled attempts during re-prepare, and backs off while activating holds the lock", async () => {
    const prepared = await prepareNpmUpdate(fixture.options());
    if (!prepared.ok) throw new Error(prepared.error);

    const selectorOutcomes: string[] = [];
    let attemptNumber = 0;
    let openActivation: ReturnType<typeof openLauncherActivation> | undefined;
    const copiedSelectorUrl = JSON.stringify(pathToFileURL(join(home, "update", "selector.mjs")).href);

    const activated = await activatePreparedNpmUpdate({
      prepared: prepared.prepared,
      maxReprepares: 2,
      stopRuntime: async () => {
        attemptNumber += 1;
        openActivation = openLauncherActivation({
          home,
          packageDir: liveRoot,
          currentVersion: installedPackageVersion(liveRoot),
          targetVersion: "2.0.0",
          snapshotRequired: false,
        });
        if (attemptNumber === 1) {
          // pre_snapshot is an early phase: selector must leave journal and stage untouched.
          const preSwap = await runHomeSelector();
          expect({ code: preSwap.code, outcome: preSwap.outcome, error: preSwap.error }).toEqual({
            code: 0, outcome: "nothing-to-do", error: undefined,
          });
          selectorOutcomes.push(preSwap.outcome);
          // Drift happens after the stop; U-09a resumes, cancels the attempt, and prepares again.
          replaceLivePackage(liveRoot, "1.5.0");
          writeCliEntry(liveRoot);
        }
        return { ok: true, stopped: true };
      },
      resumeRuntime: async () => {
        const failed = openActivation?.abort();
        openActivation?.release();
        openActivation = undefined;
        expect(failed).toBeUndefined();
        expect(knownJournal().phase).toBe("cancelled");
        // Selector sees the cancelled journal while U-09a is about to prepare again.
        const cancelled = await runHomeSelector();
        expect({ code: cancelled.code, outcome: cancelled.outcome, error: cancelled.error }).toEqual({
          code: 0, outcome: "nothing-to-do", error: undefined,
        });
        selectorOutcomes.push(cancelled.outcome);
        return { ok: true };
      },
      swap: async handoff => {
        const adapter = transactionAdapter(handoff);
        let checkedLockDuringActivating = false;
        try {
          const tx = await transactionalNpmUpdateAsync({
            packageDir: liveRoot,
            pkgName: PKG,
            targetVersion: handoff.version,
            tag: "latest",
            stateHome: home,
            activation: openActivation!,
            runNpm: adapter.runNpm,
            mayReplacePackage: adapter.mayReplacePackage,
            deps: {
              ...adapter.deps,
              sleep: () => {},
              rename: (from, to) => {
                if (!checkedLockDuringActivating) {
                  checkedLockDuringActivating = true;
                  // Journal is now in activating and this process holds journal.lock: the installed selector copy must back off.
                  // On Windows, PowerShell start-time lookup can take several seconds before checking the lock, while LOCK_WAIT_MS still bounds the actual lock wait to 1s.
                  const lockBusyBudgetMs = process.platform === "win32" ? 17_000 : 300;
                  const journalBefore = readFileSync(join(home, "update", "journal.json"), "utf8");
                  const probe = spawnSync(process.execPath, [
                    "--input-type=module", "-e",
                    `import { runSelector } from ${copiedSelectorUrl}; const r = await runSelector({ home: process.argv[1], root: process.argv[2], startId: ${JSON.stringify(START_ID)}, budgetMs: ${lockBusyBudgetMs} }); console.log(JSON.stringify({ code: r.code, outcome: r.outcome, error: r.error?.message }));`,
                    home, liveRoot,
                  ], { encoding: "utf8", timeout: 30_000 });
                  expect(probe.status, probe.stderr).toBe(0);
                  const busy = JSON.parse(probe.stdout.trim()) as { code: number; outcome: string; error?: string };
                  expect(busy).toEqual({ code: 0, outcome: "lock-busy", error: undefined });
                  expect(readFileSync(join(home, "update", "journal.json"), "utf8")).toBe(journalBefore);
                  selectorOutcomes.push(busy.outcome);
                }
                adapter.deps.rename(from, to);
              },
            },
          });
          if (!tx.ok) openActivation!.abort();
          return tx;
        } finally {
          openActivation?.release();
          openActivation = undefined;
        }
      },
    });

    expect(selectorOutcomes).toEqual(["nothing-to-do", "nothing-to-do", "lock-busy"]);
    expect(activated).toMatchObject({ ok: true, reprepared: 1, version: "2.0.0", swap: { ok: true, phase: "done" } });
    expect(versionOf(liveRoot)).toBe("2.0.0");
    expect(knownJournal().phase).toBe("swapped");
    expect(fixture.stages()).toEqual([]);

    const after = await runHomeSelector();
    expect({ code: after.code, outcome: after.outcome, error: after.error }).toEqual({
      code: 0, outcome: "starting-new-version", error: undefined,
    });
    expect(knownJournal().phase).toBe("probation");
  });
});
