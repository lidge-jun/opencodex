import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import {
  COLD_SPAWN_WARMUP_DEADLINE_MS,
  COLD_SPAWN_WARMUP_HOOK_BUDGET_MS,
  moduleGraphSpecifiers,
  resetColdSpawnWarmupForTests,
  spawnModuleGraphWarmupChild,
  warmColdSpawn,
  warmModuleGraph,
} from "../helpers/cold-spawn-warmup";
import { repoPath, repoRoot } from "../helpers/repo-root";
import { INTERNAL_DEADLINE_MS, SPAWN_BUDGET_MS } from "../helpers/test-budget";
import { spawnTestChild } from "../helpers/spawn-test-child";
import {
  analyzeWarmupRegistration,
  dispositionComplaints,
  type WarmupDisposition,
} from "../helpers/warmup-registration";

/**
 * Three things are checked here, and they answer different questions.
 *
 * The scan answers "did anyone add another one". A test that hands `INTERNAL_DEADLINE_MS` to a child
 * process timeout is measuring that child's cold module-graph load inside the assertion, which is
 * the defect in #4956's cold-start class: the first child of a graph can take an order of magnitude
 * longer than the next, so the verdict depends on what else ran in the shard. Every such file has to
 * appear below with a disposition, so the next one is classified when it lands rather than after it
 * fails on a Windows shard.
 *
 * The dispositions answer "is the file recorded as warmed still warmed". That used to be a
 * substring test for the helper's path, which #5060 showed accepts an unused import, a comment or a
 * string literal as proof — each of them survives deleting the beforeAll call that did the work, so
 * the measured child pays the cold load again with a green guard in front of it.
 * tests/helpers/warmup-registration.ts replaces the substring with a judge that recognises four
 * shapes exactly and refuses every other construct by name; its own regression set is
 * tests/ci-workflows/warmup-registration.test.ts. A refused shape is not a blocked file: a
 * disposition records the construct in `unmodeled` and the refusal itself stays under test. The
 * judge reads shape, not execution — the execution oracle is the [cold-spawn-warmup] completion
 * line the helper prints on every hosted run.
 *
 * The unit tests answer "does the warm-up still warm the right thing". A warm-up that names its
 * modules by hand decays silently, so `moduleGraphSpecifiers` derives them from the child's own
 * source instead. These cases pin the properties that makes that derivation trustworthy: it follows
 * the source, it sees require and dynamic import as well as static import, it drops erased types, and
 * it fails closed when it finds nothing.
 */

type Disposition = WarmupDisposition;

/**
 * Every test file that bounds a spawned child with `INTERNAL_DEADLINE_MS`.
 *
 * `warmed: true` means the file pays that graph's cold load in a `beforeAll` through
 * `tests/helpers/cold-spawn-warmup.ts`. `warmed: false` needs a reason that survives review.
 */
const DISPOSITIONS: Readonly<Record<string, Disposition>> = {
  "tests/adapters/step-cli-cleanup-ownership.test.ts": {
    warmed: true,
    why: "the isolated quarantine fixture loads the StepCode session registry and its runtime imports",
  },
  "tests/ci-workflows/ci-batch-runner-large-selection.test.ts": {
    warmed: false,
    why:
      "Its children invoke bash/Git Bash running scripts/ci/run-bun-test-batches.sh with a "
      + "shell stub for bun, so no repository TypeScript/JavaScript module graph loads in the "
      + "child and an import scan would fail closed. The INTERNAL_DEADLINE_MS spawnSync bound "
      + "exists to catch the Git Bash 5.2 64 KiB here-string pipe self-deadlock promptly.",
  },
  "tests/ci-workflows/ci-gui-typecheck-gate.test.ts": {
    warmed: false,
    why:
      "Its children run scripts/typecheck-gui-if-changed.ts, which imports only node builtins, "
      + "git itself, or type checkers on synthetic projects, so there is no repository graph to warm. "
      + "The spawnSync bounds exist because an unbounded child pinned "
      + "Linux test 1/4 batch 4 until the 120s shard deadline cut it (run 37730984813).",
  },
  "tests/ci-workflows/test-runner.test.ts": {
    warmed: true,
    why: "one throwaway lane pays Bun's test-runner bootstrap before the captured-output lane is timed",
  },
  "tests/ci-workflows/release-version-sources.test.ts": {
    warmed: false,
    why:
      "Its children run scripts/release-version-sources.ts, which imports only node builtins, "
      + "or a bash -c guard fragment, so an import scan has no repository module graph to warm "
      + "and a registered warm-up would fail closed. The spawnSync bounds exist because an "
      + "unbounded child pinned Linux test 1/4 batch 6 until the 120s shard deadline cut it "
      + "(run 37736425700).",
  },
  "tests/cli/cli-connect-readiness.test.ts": {
    warmed: true,
    why: "two graphs: the connect eval, and the observed ladder that also loads src/codex/runtime",
  },
  "tests/cli/cli-models.test.ts": {
    warmed: true,
    why: "every ocx subcommand here loads the same src/cli/index.ts static graph",
  },
  "tests/cli/cli-update-badge.test.ts": {
    warmed: true,
    why: "the badge child loads the same src/cli/index.ts static graph as the other ocx commands",
  },
  "tests/clients/client-catalog-adjustment.test.ts": {
    warmed: true,
    why: "every sync and disconnect child loads the same src/client/connect graph",
  },
  "tests/clients/client-connect.test.ts": {
    warmed: true,
    why: "three graphs: the state eval, the connect-transaction eval, and the generated lifecycle fixture",
  },
  "tests/codex-integration/main-account-hard-lock-auth.test.ts": {
    warmed: true,
    why: "two helper entries, the second reaching src/server and src/server/responses/core",
  },
  "tests/codex-integration/main-quota-provenance.test.ts": {
    warmed: true,
    why: "the first resetAt iteration loads src/codex/quota.ts and src/codex/main-account-cache.ts",
  },
  "tests/codex-integration/codex-shim-ensure-failure.test.ts": {
    warmed: false,
    why:
      "Its children are two throwaway /bin/sh scripts standing in for ensure and for the real Codex "
      + "launcher, so the cold cost is shell and process startup rather than a repository module "
      + "graph, and an import scan has nothing to warm. The generated shim never loads a repository "
      + "module in the child: the point of the file is what the shell does with an exit status.",
  },
  "tests/codex-integration/codex-shim-bypass-token.test.ts": {
    warmed: false,
    why:
      "Its children are the generated POSIX shim run by /bin/sh plus two throwaway /bin/sh scripts "
      + "standing in for Bun's ensure and for the real Codex launcher, so the cold cost is shell and "
      + "process startup rather than a repository module graph, and an import scan has nothing to "
      + "warm. No repository module loads in the child: the file asserts only which environment the "
      + "shell hands to the fake Codex under OCX_SHIM_BYPASS.",
  },
};

/**
 * A child-process timeout fed `INTERNAL_DEADLINE_MS`, however it is spelled: bare, subtracted from
 * `SPAWN_BUDGET_MS`, behind a platform ternary, or interpolated into a generated fixture. The window
 * is bounded so an unrelated later mention on the same page cannot match.
 */
const DEADLINE_AS_SPAWN_TIMEOUT = /timeout:[\s\S]{0,120}?INTERNAL_DEADLINE_MS/;

function testFiles(directory: string, found: string[] = []): string[] {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) testFiles(path, found);
    else if (entry.name.endsWith(".test.ts")) found.push(path);
  }
  return found;
}

function filesBoundingASpawnWithTheDeadline(): string[] {
  return testFiles(repoPath("tests"))
    // This file is excluded because the pattern's own source text matches it, which would make the
    // guard demand a disposition for the guard.
    .filter(path => path !== import.meta.path)
    .filter(path => DEADLINE_AS_SPAWN_TIMEOUT.test(readFileSync(path, "utf8")))
    .map(path => relative(repoRoot(), path).split("\\").join("/"))
    .sort();
}

function judgeWarmup(path: string) {
  const file = repoPath(path);
  return analyzeWarmupRegistration(file, readFileSync(file, "utf8"));
}

describe("cold-spawn warm-up coverage", () => {
  test("every file that times a spawned child against the deadline has a disposition", () => {
    expect(filesBoundingASpawnWithTheDeadline()).toEqual(Object.keys(DISPOSITIONS).sort());
  });

  test("every disposition still describes the file it is recorded against", () => {
    // Warmed means one of the four accepted shapes is here and nothing on the binding path was
    // refused; unwarmed means the file does not reach the helper at all, which is asked of the
    // whole file rather than of its bindings, because a namespace import or a barrel binds no name
    // this judge follows and would otherwise read as an absence.
    const wrong = Object.entries(DISPOSITIONS)
      .flatMap(([path, disposition]) => dispositionComplaints(path, disposition, judgeWarmup(path)));
    expect(wrong).toEqual([]);
  });

  test("anything other than a plainly warmed file says why, at length", () => {
    for (const [path, disposition] of Object.entries(DISPOSITIONS)) {
      if (disposition.warmed && disposition.unmodeled === undefined) continue;
      expect({ path, reason: disposition.why.length > 80 }).toEqual({ path, reason: true });
    }
  });
});

describe("the warm-up budget is derived, not chosen", () => {
  test("the hook gets the spawn budget and the child gets what teardown and reap leave", () => {
    expect(COLD_SPAWN_WARMUP_HOOK_BUDGET_MS).toBe(SPAWN_BUDGET_MS);
    expect(COLD_SPAWN_WARMUP_DEADLINE_MS).toBe(SPAWN_BUDGET_MS - 20_000);
    // #4948 derived 25s by hand for one file. It has to stay that value, or the reserve this helper
    // documents for removeTreeWithRetry and for reaping the child is no longer what it claims.
    expect(COLD_SPAWN_WARMUP_DEADLINE_MS).toBe(25_000);
  });
});

describe("the warmed graph is read from the child, not named by hand", () => {
  const resolveDir = repoRoot();

  test("it follows the source, so a moved import moves the warm-up with it", () => {
    expect(moduleGraphSpecifiers('import "./src/codex/history-lock.ts";', resolveDir))
      .toEqual([join(resolveDir, "src/codex/history-lock.ts")]);
    expect(moduleGraphSpecifiers('import "./src/codex/moved/history-lock.ts";', resolveDir))
      .toEqual([join(resolveDir, "src/codex/moved/history-lock.ts")]);
  });

  test("require and dynamic import count, because the children use both", () => {
    // cli-connect-readiness reaches src/codex/runtime through require, and the history-lock children
    // reach their module through a top-level await import. A scan that saw only import statements
    // would report success while warming nothing either of them loads.
    expect(moduleGraphSpecifiers('const x = require("./src/cli/connect");', resolveDir))
      .toEqual([join(resolveDir, "src/cli/connect")]);
    expect(moduleGraphSpecifiers('const m = await import("./src/oauth/store.ts");', resolveDir))
      .toEqual([join(resolveDir, "src/oauth/store.ts")]);
  });

  test("erased types are not modules, and builtins are not worth warming", () => {
    expect(moduleGraphSpecifiers('import type { T } from "./src/config"; export const v = 1;', resolveDir))
      .toEqual([]);
    expect(moduleGraphSpecifiers('import { readFileSync } from "node:fs"; import { test } from "bun:test";', resolveDir))
      .toEqual([]);
  });

  test("a specifier is resolved against the directory the child resolves it against", () => {
    expect(moduleGraphSpecifiers('import "../../src/codex/shim";', repoPath("tests", "helpers")))
      .toEqual([join(repoRoot(), "src/codex/shim")]);
  });

  test("the same module twice is one warm-up", () => {
    expect(moduleGraphSpecifiers('import "./src/config"; const c = require("./src/config");', resolveDir))
      .toEqual([join(resolveDir, "src/config")]);
  });

  test("a hoisted prologue is scanned even when it is only a top-level await import", () => {
    // codex-retained-root-serialization's catalog-sync prologue is exactly this one statement. A
    // fragment with no import or export of its own can be read as a script, where top-level await
    // does not parse, so the scan has to establish module context for itself.
    expect(moduleGraphSpecifiers('const { syncCatalogModels } = await import("./src/codex/catalog/retained-sync.ts");', resolveDir))
      .toEqual([join(resolveDir, "src/codex/catalog/retained-sync.ts")]);
  });

  test("a CLI entry's shebang does not stop the scan", () => {
    // src/cli/index.ts opens with one, and a shebang is valid only on the first line. Establishing
    // module context in front of it produced a syntax error and warmed nothing at all, which is the
    // failure mode this whole helper exists to make impossible.
    expect(moduleGraphSpecifiers('#!/usr/bin/env bun\nimport "./src/cli/status";', resolveDir))
      .toEqual([join(resolveDir, "src/cli/status")]);
    const entry = repoPath("src", "cli", "index.ts");
    expect(moduleGraphSpecifiers(readFileSync(entry, "utf8"), repoPath("src", "cli")).length)
      .toBeGreaterThan(20);
  });

  test("a real child entry resolves to real repository modules", () => {
    const entry = repoPath("tests", "helpers", "codex-write-lock-child.ts");
    const specifiers = moduleGraphSpecifiers(readFileSync(entry, "utf8"), repoPath("tests", "helpers"));
    expect(specifiers).toContain(join(repoRoot(), "src/codex/codex-write-lock"));
  });
});

describe("warm-up failure policy", () => {
  test("a scan that finds nothing to warm is a setup failure, not a silent no-op", async () => {
    resetColdSpawnWarmupForTests();
    // This is the shape a decayed warm-up takes: the call still runs, the child still exits, and
    // nothing is warmed. It has to be loud, because the flake it stops leaving behind is not.
    await expect(warmModuleGraph({
      graph: "cold-spawn-warmup-test/no-repository-modules",
      source: 'import { test } from "bun:test"; export const value = 1;',
    })).rejects.toThrow("scanned no repository module");
  });

  test("one warm-up per graph per process, and a failure is not retried", async () => {
    resetColdSpawnWarmupForTests();
    let calls = 0;
    const count = async () => {
      await warmColdSpawn("cold-spawn-warmup-test/memo", () => { calls += 1; });
    };
    await count();
    await count();
    await count();
    expect(calls).toBe(1);

    let failures = 0;
    const fail = async () => {
      await warmColdSpawn("cold-spawn-warmup-test/failure", () => {
        failures += 1;
        throw new Error("warm-up child refused");
      });
    };
    await expect(fail()).rejects.toThrow("warm-up child refused");
    await expect(fail()).rejects.toThrow("warm-up child refused");
    expect(failures).toBe(1);
  });

  test("an entry-less, source-less warm-up names the graph it could not resolve", async () => {
    resetColdSpawnWarmupForTests();
    await expect(warmModuleGraph({ graph: "cold-spawn-warmup-test/unresolvable" }))
      .rejects.toThrow("needs either an entry or a source");
  });

  test("a warm-up child that never exits is killed at the deadline, not awaited forever", async () => {
    resetColdSpawnWarmupForTests();
    // Run 35511743422's macos 2/2 leg held this shape for eighteen silent minutes: a child
    // that could not be observed to exit, waited on through a synchronous spawn whose own
    // timeout rode the dead event loop. The bound has to live on the parent's live loop —
    // SIGKILL at the deadline, then settle.
    const startedAt = performance.now();
    const result = await spawnModuleGraphWarmupChild(
      'process.stdout.write("work-complete\\n"); setInterval(() => undefined, 60_000)',
      repoRoot(),
      undefined,
      1_000,
    );
    expect(performance.now() - startedAt).toBeLessThan(INTERNAL_DEADLINE_MS);
    expect(result.timedOut).toBe(true);
    expect(result.reaped).toBe(true);
    expect(result.stdout).toContain("work-complete");
    expect(result.exitCode).not.toBe(0);
  });

  test("a child that never starts rejects instead of resolving an empty result", async () => {
    await expect(spawnTestChild([join(repoRoot(), "no-such-ocx-test-binary")], { cwd: repoRoot(), deadlineMs: 5_000 }))
      .rejects.toThrow("the child could not be spawned");
  });

  test("a descendant holding the child's pipes does not turn exit into a wait for EOF", async () => {
    resetColdSpawnWarmupForTests();
    // `close` is what a clean exit earns. A grandchild that keeps the write end open must not
    // convert it into an unbounded wait, so exit starts a reap grace instead.
    const script = [
      'const { spawn } = require("node:child_process");',
      'spawn(process.execPath, ["--eval", "setTimeout(() => process.exit(0), 8_000)"], { detached: true, stdio: "inherit" }).unref();',
      'process.stdout.write("ok\\n");',
      "process.exit(0);",
    ].join("\n");
    const startedAt = performance.now();
    // The parent exits before its short deadline; the descendant keeps the pipe open
    // past that deadline, so only reap grace should settle the completed child.
    const result = await spawnModuleGraphWarmupChild(script, repoRoot(), undefined, 1_000);
    expect(performance.now() - startedAt).toBeLessThan(INTERNAL_DEADLINE_MS);
    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(result.stdout).toContain("ok");
    expect(result.reaped).toBe(true);
    expect(result.pipesClosed).toBe(false);
  }, INTERNAL_DEADLINE_MS);

  test("a real module graph loads, and reports what it loaded", async () => {
    resetColdSpawnWarmupForTests();
    // The end-to-end path: scan a child source, spawn one Bun child, import what it named, exit.
    await warmModuleGraph({
      graph: "cold-spawn-warmup-test/real",
      entry: repoPath("tests", "helpers", "codex-write-lock-child.ts"),
    });
  }, COLD_SPAWN_WARMUP_HOOK_BUDGET_MS);
});

test("behavior-child runner preserves argv and a complete environment allowlist", async () => {
  const previous = process.env.OCX_CHILD_EXCLUDED_FIXTURE;
  process.env.OCX_CHILD_EXCLUDED_FIXTURE = "synthetic";
  try {
    const result = await spawnTestChild([process.execPath, "--eval",
      'console.log(JSON.stringify({ argument: process.argv.at(-1), excluded: !!process.env.OCX_CHILD_EXCLUDED_FIXTURE })); console.error("fixture-error"); process.exit(7);',
      "fixture-argument"], {
      cwd: repoRoot(), env: { SystemRoot: process.env.SystemRoot }, deadlineMs: INTERNAL_DEADLINE_MS,
    });
    expect(result).toMatchObject({ exitCode: 7, timedOut: false, reaped: true, pipesClosed: true });
    expect(JSON.parse(result.stdout)).toEqual({ argument: "fixture-argument", excluded: false });
    expect(result.stderr.trim()).toBe("fixture-error");
  } finally {
    if (previous === undefined) delete process.env.OCX_CHILD_EXCLUDED_FIXTURE;
    else process.env.OCX_CHILD_EXCLUDED_FIXTURE = previous;
  }
}, SPAWN_BUDGET_MS);
