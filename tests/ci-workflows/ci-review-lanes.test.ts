import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fixtureGitEnv } from "../helpers/git-fixture";
import { ciAggregateScript } from "../helpers/ci-aggregate";
import { repoPath } from "../helpers/repo-root";
import { spawnTestChild } from "../helpers/spawn-test-child";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";

// Review-lane contracts for ci.yml and enforce-pr-target.yml. They live beside
// ci-workflows.test.ts because that file sits at its file-size cap.
async function readText(path: string): Promise<string> {
  return readFileSync(repoPath(...path.split("/")), "utf8");
}

describe("CI review lanes", () => {
  test("PR checks reach every branch the target gate accepts", async () => {
    // These lists have to move together with enforce-pr-target.yml. A PR that
    // passes the gate but triggers no checks is worse than one that is blocked:
    // it looks reviewable and has nothing behind it (commit 5229717b1).
    //
    // The gate accepts more than `ALLOWED_BASES`. It also exempts a STACKED
    // child — a PR whose base is another open PR's head branch — from the
    // wrong-base failure. That exemption has no fixed branch list, so a
    // `branches:` allow-list on the check workflow can never cover it, and
    // `ci.yml` therefore carries no base filter at all. `service-lifecycle.yml`
    // keeps its list: it gates the release service path, not review.
    const gate = await readText(".github/workflows/enforce-pr-target.yml");
    const allowed = gate.match(/const ALLOWED_BASES = \[([^\]]*)\];/);
    expect(allowed).not.toBeNull();
    const bases = [...(allowed?.[1] ?? "").matchAll(/"([^"]+)"/g)].map(m => m[1]);
    expect(bases).toEqual(["dev"]);

    // The gate itself must stay unfiltered by base, or the stacked exemption it
    // implements would never be evaluated for the branches it exempts.
    expect(gate).not.toMatch(/pull_request_target:[\s\S]{0,200}?branches:/);

    for (const [path, expectedKeys] of [
      // No `branches`: the stacked-base exemption has no enumerable branch list.
      [".github/workflows/ci.yml", ["types"]],
      [".github/workflows/service-lifecycle.yml", ["branches", "paths"]],
    ] as const) {
      const workflow = Bun.YAML.parse(await readText(path)) as {
        on?: { pull_request?: Record<string, unknown> };
      };
      const trigger = workflow.on?.pull_request ?? {};
      if (expectedKeys.includes("branches")) {
        // `main` was deleted and `dev` is the only integration line. A PR base
        // filter can only name integration lines, so the list is exactly
        // `dev` — stacked child PRs are still covered because their base is a
        // parent PR head, which no allowlist could enumerate and which this
        // workflow did not cover before either.
        const branches = (trigger.branches as string[] | undefined) ?? [];
        expect([...branches].sort()).toEqual(["dev"]);
      }

      // Narrowing a default is a mutation that deletes nothing. Omitting
      // `types` means opened + synchronize + reopened; writing
      // `types: [opened]` keeps the workflow, keeps the branch list, and stops
      // running checks on every commit pushed after the PR was opened — the
      // review then reads a green tick that belongs to an older tree. An
      // absent key is only pinned by asserting the key set, so assert it.
      expect(Object.keys(trigger).sort()).toEqual([...expectedKeys].sort());
      if ("types" in trigger) {
        // If a future change genuinely needs `types`, it must still cover the
        // three events the default covers. Label changes go through pr-ci-labels.yml.
        expect([...(trigger.types as string[])].sort()).toEqual(["opened", "reopened", "synchronize"]);
      }
    }

    // Cross-platform evidence is requested manually on dev, never by push.
    const ci = Bun.YAML.parse(await readText(".github/workflows/ci.yml")) as {
      on?: {
        push?: { branches?: string[]; paths?: string[] };
        pull_request?: { branches?: string[]; paths?: string[] };
      };
      jobs?: Record<string, Record<string, unknown> | undefined>;
    };
    expect(ci.on?.push).toBeUndefined();

    // Workflows that used to run on the deleted `main`/`preview` branches shed
    // those pushes instead of retargeting them. A `dev` push trigger is
    // explicitly forbidden by the CI policy and would also turn a per-merge
    // event into the expensive path this repository deliberately keeps manual.
    for (const relPath of [
      ".github/workflows/codex-queue-helpers.yml",
      ".github/workflows/issue-quality-tests.yml",
      ".github/workflows/cleanup-orphaned-workflows.yml",
      ".github/workflows/react-doctor.yml",
    ]) {
      const workflow = Bun.YAML.parse(await readText(relPath)) as {
        on?: Record<string, unknown> & {
          push?: { branches?: string[]; paths?: string[] };
        };
      };
      expect(workflow.on?.push, `${relPath} must not push on a deleted branch`).toBeUndefined();
      // The remaining useful coverage must survive the removal.
      const triggerNames = Object.keys(workflow.on ?? {});
      expect(triggerNames.length, `${relPath} must keep a trigger`).toBeGreaterThan(0);
      expect(triggerNames.includes("pull_request") || triggerNames.includes("schedule"),
        `${relPath} must keep PR or scheduled coverage`).toBe(true);
    }

    // The PR trigger must carry NO base-branch filter, and the two triggers
    // differ on purpose. GitHub matches `branches:` against the BASE ref, so
    // `[main, dev]` silently excluded stacked child PRs — whose base is another
    // open PR's head branch. The #951-#955 stack merged with `enforce-target`,
    // `label`, and `react-doctor` as its only check-runs and no test job at
    // all, for 24 changed files under `src/`; the type annotation above did not
    // even model `branches` on this trigger, so no assertion could have caught
    // it.
    //
    // Re-adding an allowlist is the regression this pins, and it cannot be
    // written correctly: stacked bases carry contributor prefixes (`fix/`,
    // `feat/`, `agent/`) as readily as `codex/`, so any list leaves some stack
    // silently unverified. Pull requests also carry no workflow-level path
    // filter: every head needs an aggregate `ci` check.
    expect(ci.on?.pull_request?.branches).toBeUndefined();
    expect(ci.on?.pull_request?.paths).toBeUndefined();

    // PRs always create the workflow and aggregate check; this list decides
    // whether the costly Ubuntu jobs run.
    const ciPaths = [
      "**/*baseline*.json",
      "**/*ratchet*.json",
      ".dockerignore",
      ".gitattributes",
      ".github/ISSUE_TEMPLATE/**",
      ".github/scripts/**",
      ".github/workflows/**",
      ".npmignore",
      ".oxlintrc.json",
      "Dockerfile",
      "LICENSE",
      "README.md",
      "app/**",
      "assets/**",
      "bin/**",
      "bun.lock",
      "bunfig.toml",
      "compose.yaml",
      "desktop/**",
      "docker/**",
      "gui/**",
      "native/ocx-e2e/vectors/**",
      "package.json",
      "readme/**",
      "scripts/**",
      "skills/**",
      "src/**",
      "tests/**",
      "tsconfig.json",
    ];
    const filterStep = (ci.jobs?.changes as {
      steps?: { with?: Record<string, string> }[];
    })?.steps?.find(step => step.with?.filters);
    const areaFilters = Bun.YAML.parse(String(filterStep?.with?.filters ?? "")) as {
      ci?: string[];
    };
    expect([...(areaFilters.ci ?? [])].sort()).toEqual(ciPaths);

    const changesJob = ci.jobs?.changes as {
      outputs?: Record<string, string>;
      steps?: Array<{
        name?: string;
        id?: string;
        shell?: string;
        env?: Record<string, string>;
        run?: string;
        with?: Record<string, string>;
      }>;
    } | undefined;
    const scopeStep = changesJob?.steps?.find(
      step => step.name === "Assert the scope output is usable",
    );
    expect(changesJob?.outputs?.ci).toBe("${{ steps.scope.outputs.ci }}");
    expect(scopeStep?.id).toBe("scope");
    expect(scopeStep?.shell).toBe("bash");
    expect(scopeStep?.env?.CI_SCOPE).toBe("${{ (github.event_name == 'schedule' || github.event_name == 'workflow_dispatch' && (github.event.inputs.lane == '' || github.event.inputs.lane == 'all')) && 'true' || (steps.labels.outputs.full == 'true' || steps.labels.outputs.train == 'true') && 'true' || steps.filter.outputs.ci }}");
    expect(scopeStep?.run).not.toContain("${{");
    expect(scopeStep?.run).toContain('case "$CI_SCOPE" in');
    expect(scopeStep?.run).toContain("true|false)");
    expect(scopeStep?.run).toContain(`printf 'ci=%s\\n' "$CI_SCOPE" >> "$GITHUB_OUTPUT"`);
    expect(scopeStep?.run).toContain("exit 1");
    const filterIndex = changesJob?.steps?.findIndex(step => step.id === "filter") ?? -1;
    const scopeIndex = changesJob?.steps?.findIndex(step => step.id === "scope") ?? -1;
    expect(filterIndex).toBeGreaterThanOrEqual(0);
    expect(scopeIndex).toBeGreaterThan(filterIndex);

    const scopedCondition = "github.event_name != 'pull_request' || (needs.changes.outputs.ci == 'true' && needs.changes.outputs.run_gates != 'false')";
    // platform-macos is native-gated and pinned to the native condition above,
    // so it must not be read against this ci-only condition.
    for (const jobName of ["gates"]) {
      const job = ci.jobs?.[jobName] as { needs?: string; if?: string } | undefined;
      expect(`${jobName}:${job?.needs}`).toBe(`${jobName}:changes`);
      expect(`${jobName}:${job?.if}`).toBe(`${jobName}:${scopedCondition}`);
    }
    // The pull-request fast lane swaps the four full shards for `test changed`; every
    // other event keeps the shards, and `fast` is only ever true on a pull request.
    const shards = ci.jobs?.test as { needs?: string; if?: string } | undefined;
    expect(shards?.needs).toBe("changes");
    expect(shards?.if).toBe("github.event_name != 'pull_request' || (needs.changes.outputs.ci == 'true' && needs.changes.outputs.fast != 'true' && needs.changes.outputs.run_test != 'false')");
    const changedTests = ci.jobs?.["test-changed"] as { needs?: string; if?: string } | undefined;
    expect(changedTests?.needs).toBe("changes");
    expect(changedTests?.if).toBe("github.event_name == 'pull_request' && needs.changes.outputs.fast == 'true' && needs.changes.outputs.run_test_changed != 'false'");
    expect((ci.jobs?.changes as { outputs?: Record<string, string> } | undefined)?.outputs?.fast)
      .toBe("${{ steps.lane.outputs.fast }}");
    // The two smoke jobs keep the ci scope and, on a pull request only, also need their
    // own narrow filter. Every other event still requests them unconditionally.
    for (const [jobName, output, runOut] of [["keyring-smoke", "keyring", "run_keyring_smoke"], ["docker-smoke", "docker", "run_docker_smoke"]] as const) {
      const job = ci.jobs?.[jobName] as { needs?: string; if?: string } | undefined;
      expect(`${jobName}:${job?.needs}`).toBe(`${jobName}:changes`);
      expect(`${jobName}:${job?.if}`).toBe(
        `${jobName}:github.event_name != 'pull_request' || (needs.changes.outputs.ci == 'true' && needs.changes.outputs.${output} == 'true' && needs.changes.outputs.${runOut} != 'false')`,
      );
      expect((ci.jobs?.changes as { outputs?: Record<string, string> } | undefined)?.outputs?.[output])
        .toBe(`\${{ steps.narrow.outputs.${output} }}`);
    }
    const macosControlIf = ci.jobs?.["macos-control"] as { needs?: string; if?: string } | undefined;
    expect(macosControlIf?.needs).toBe("changes");
    expect(macosControlIf?.if).toBe("github.event_name == 'schedule' || github.event_name == 'workflow_dispatch' && github.event.inputs.lane == 'macos-control'");
  });

  test("manual release-gates keeps ordinary jobs and skips only diagnostic suites", async () => {
    const ci = Bun.YAML.parse(await readText(".github/workflows/ci.yml")) as {
      jobs: Record<string, { if?: string; needs?: string | string[] }>;
    };
    // These job conditions use boolean operators and lowercase string comparisons.
    // Evaluate the checked-in expressions, rather than a second implementation of them.
    const enabled = (job: string, event: string, lane: string, scope = "true", packaging = "true", native = "true", windows = "false", smoke = "true", labels: Record<string, string> = {}) => {
      const condition = ci.jobs[job]!.if ?? "true";
      const evaluate = new Function("github", "needs", `return (${condition});`);
      return evaluate(
        { event_name: event, event: { inputs: { lane } } },
        { changes: { outputs: { ci: scope, packaging, native, windows, docker: smoke, keyring: smoke, ...labels } } },
      );
    };
    for (const [event, lane, windows, control] of [
      ["push", "", false, false],
      ["pull_request", "", false, false],
      ["push", "release-gates", false, false],
      ["pull_request", "release-gates", false, false],
      // lane=all is the release evidence run; the unsharded control would only
      // repeat the macOS shards on one worker, so it waits for its own lane.
      ["workflow_dispatch", "", true, false],
      ["workflow_dispatch", "all", true, false],
      ["workflow_dispatch", "macos-control", false, true],
      ["workflow_dispatch", "release-gates", false, false],
      // Diagnostic-only lanes stay off ordinary release-gates; unknown lanes
      // must not opt into a diagnostic suite when more choices are introduced.
      ["workflow_dispatch", "future-lane", false, false],
    ] as const) {
      expect(enabled("changes", event, lane)).toBe(true);
      // `static` has no scope, so a documentation change is scanned like any other.
      for (const scope of ["true", "false"]) expect(enabled("static", event, lane, scope)).toBe(true);
      expect(enabled("platform-windows", event, lane)).toBe(windows);
      expect(enabled("macos-control", event, lane)).toBe(control);
      for (const job of ["test", "gates", "keyring-smoke", "docker-smoke"]) {
        expect(enabled(job, event, lane)).toBe(true);
        expect(enabled(job, event, lane, "false")).toBe(event !== "pull_request");
      }
      // A pull request whose diff misses the smoke filters skips both smoke jobs; any
      // other event still runs them, which is what keeps them on the release push run.
      for (const job of ["keyring-smoke", "docker-smoke"]) {
        expect(enabled(job, event, lane, "true", "true", "true", "false", "false")).toBe(event !== "pull_request");
      }
      for (const job of ["test", "gates"]) {
        expect(enabled(job, event, lane, "true", "true", "true", "false", "false")).toBe(true);
      }
      // Without the fast lane `test changed` never runs; the shards cover every event.
      expect(enabled("test-changed", event, lane)).toBe(false);
      // macOS jobs never run on a pull request; they run after merge, on push.
      for (const job of ["platform-macos", "widget"]) {
        for (const scope of ["true", "false"]) {
          for (const native of ["true", "false"]) {
            expect(enabled(job, event, lane, scope, "true", native)).toBe(event !== "pull_request");
          }
        }
      }
      // desktop-shell runs on ubuntu, so a native pull request still selects it.
      for (const job of ["desktop-shell"]) {
        for (const scope of ["true", "false"]) {
          for (const native of ["true", "false"]) {
            expect(enabled(job, event, lane, scope, "true", native))
              .toBe(event !== "pull_request" || (scope === "true" && native === "true"));
          }
        }
      }
      expect(enabled("npm-global-smoke", event, lane, "true", "true")).toBe(true);
      expect(enabled("npm-global-smoke", event, lane, "true", "false")).toBe(false);
    }
    for (const windows of ["true", "false", ""]) {
      // A Windows-sensitive pull request still runs only the fast Ubuntu subset by default.
      expect(enabled("platform-windows", "pull_request", "", "true", "true", "true", windows)).toBe(false);
    }
    // Each label adds its own platform shards to a pull request, whatever the paths, and nothing else.
    const labelled = (job: string, event: string, labels: Record<string, string>, scope = "true", lane = "") =>
      enabled(job, event, lane, scope, "true", "true", "false", "true", labels);
    for (const scope of ["true", "false"]) {
      expect(labelled("platform-windows", "pull_request", { want_windows: "true", want_macos: "false" }, scope)).toBe(true);
      expect(labelled("platform-macos", "pull_request", { want_windows: "true", want_macos: "false" }, scope)).toBe(false);
      expect(labelled("platform-windows", "pull_request", { want_windows: "false", want_macos: "true" }, scope)).toBe(false);
      expect(labelled("platform-macos", "pull_request", { want_windows: "false", want_macos: "true" }, scope)).toBe(true);
    }
    for (const job of ["widget", "macos-control"]) {
      expect(labelled(job, "pull_request", { want_windows: "true", want_macos: "true" })).toBe(false);
    }
    // A label value never widens a manual lane.
    expect(labelled("platform-windows", "workflow_dispatch", { want_windows: "true" }, "true", "release-gates")).toBe(false);
    expect(enabled("platform-windows", "schedule", "", "false", "false", "false")).toBe(true);
    expect(enabled("macos-control", "schedule", "", "false", "false", "false")).toBe(true);
    expect(ci.jobs["platform-windows"]!.needs).toBe("changes");
    expect(ci.jobs.ci!.if).toBe("always() && (github.event_name != 'workflow_dispatch' || github.event.inputs.lane != 'windows-native-claim')");
    expect(ci.jobs.ci!.needs).toEqual(expect.arrayContaining([
      "changes", "static",
      "test", "platform-macos", "gates",
      "keyring-smoke", "docker-smoke", "npm-global-smoke", "platform-windows", "macos-control",
    ]));
  });

  // The aggregate step runs under bash with jq, as ci-scope-reduction.test.ts guards.
  describe.skipIf(process.platform === "win32" || !Bun.which("jq"))("release-gates aggregate", () => {
    const ci = Bun.YAML.parse(readFileSync(repoPath(".github/workflows/ci.yml"), "utf8")) as {
      jobs: Record<string, {
        needs?: string[];
        steps?: { name?: string; shell?: string; env?: Record<string, string>; run?: string }[];
      }>;
    };
    const aggregate = ci.jobs.ci!;
    const step = aggregate.steps?.find(step => step.name === "Assert every job this event requested succeeded");
    test("runs the checked-in Bash gate", () => {
      expect(step?.shell).toBe("bash");
      expect(step?.env?.RESULTS).toBe("${{ toJSON(needs) }}");
      expect(step?.run).toBeDefined();
      expect(step?.run).not.toContain("${{");
    });
    const results: Record<string, { result: string }> = Object.fromEntries(
      (aggregate.needs ?? []).map(job => [job, { result: "success" }]),
    );
    results["platform-windows"] = { result: "skipped" };
    // Only a fast-lane pull request runs `test changed`; a dispatch keeps the full shards.
    results["test-changed"] = { result: "skipped" };
    results["macos-control"] = { result: "skipped" };
    results["docs-site-build"] = { result: "skipped" };
    results["setup-action"] = { result: "skipped" };
    results["remote-helper"] = { result: "skipped" };
    const run = async (value: typeof results, packaging = "true") => {
      const result = await spawnTestChild(["bash", "-c", step!.run!], {
        cwd: repoPath(),
        env: {
          ...process.env, RESULTS: JSON.stringify(value),
          EVENT_NAME: "workflow_dispatch", LANE: "release-gates",
          CHANGES_CI: "true", CHANGES_NATIVE: "true", CHANGES_PACKAGING: packaging,
          CHANGES_DOCS: "false",
          CHANGES_SETUP_ACTION: "false", CHANGES_REMOTE_HELPER: "false",
          CHANGES_DOCKER: "true", CHANGES_KEYRING: "true",
        },
        deadlineMs: 5_000,
      });
      expect(result.timedOut).toBe(false);
      expect(result.reaped).toBe(true);
      expect(result.pipesClosed).toBe(true);
      expect(result.signal).toBeNull();
      return result;
    };
    // Each shell invocation owns its deadline instead of sharing one matrix-wide budget.
    test.each(["success", "skipped"])("accepts packaging %s with diagnostic skips", async packaging => {
      const result = await run({ ...results, "npm-global-smoke": { result: packaging } }, packaging === "success" ? "true" : "false");
      expect(result.exitCode).toBe(0);
    }, SPAWN_BUDGET_MS);
    // Execute the checked-in Bash/jq gate, not a duplicate JS allowlist. The
    // selector must remain visible even though its Windows consumer is skipped.
    const failures = Object.keys(results).flatMap(producer =>
      ["failure", "cancelled"].map(status => [producer, status] as const));
    test.each(failures)("rejects %s result %s", async (producer, status) => {
      const result = await run({ ...results, [producer]: { result: status } });
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain(producer);
      expect(result.stdout).toContain(status);
    }, SPAWN_BUDGET_MS);
    // A requested producer cannot disappear behind the intentional diagnostic skips.
    test.each(Object.keys(results).filter(job => results[job]!.result === "success"))("rejects skipped requested producer %s", async producer => {
      const result = await run({ ...results, [producer]: { result: "skipped" } });
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain(producer);
    }, SPAWN_BUDGET_MS);
    test.each(["timed_out", "unexpected-status"])("rejects selector result %s", async status => {
      // The `changes` job selects the runner. The verdict line is asserted, because RESULTS is printed too.
      const result = await run({ ...results, changes: { result: status } });
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toContain("::error::changes was requested by workflow_dispatch but reported '" + status + "'");
    }, SPAWN_BUDGET_MS);
  });
});

describe("Windows and nightly CI contracts", () => {
  test("publishes validated Windows selection and one nightly checkout ref", async () => {
    const ci = Bun.YAML.parse(await readText(".github/workflows/ci.yml")) as {
      on: { schedule: { cron: string }[] };
      jobs: Record<string, { outputs?: Record<string, string>; steps?: Array<{
        id?: string; uses?: string; shell?: string; run?: string;
        env?: Record<string, string>; with?: Record<string, unknown>;
      }> }>;
    };
    expect(ci.on.schedule).toBeUndefined();
    const changes = ci.jobs.changes!;
    expect(changes.outputs?.windows).toBe("${{ steps.windows.outputs.windows }}");
    expect(changes.outputs?.checkout_ref).toBe("${{ steps.nightly.outputs.checkout_ref }}");
    const checkout = changes.steps?.find(step => step.uses?.startsWith("actions/checkout@"));
    expect(checkout?.with?.["fetch-depth"]).toBe(2);
    const filter = changes.steps?.find(step => step.id === "filter");
    const filters = Bun.YAML.parse(String(filter?.with?.filters ?? "")) as Record<string, string[]>;
    expect(filters.windows).toEqual([
      "src/lib/windows-*", "src/lib/*acl*", "src/service/**", "src/update/**",
      "src/claude/intercept/**", "src/codex/shim*", "src/codex/app-server-processes.ts",
      "src/codex/desktop-app/**", "src/config/process-state.ts", "src/cli/update-restart*",
      "src/server/local-management-read-client.ts", "src/server/startup-health-cache.ts",
      "src/tray/**", "scripts/test.ts", "scripts/test-*.ts", "scripts/ci/**",
      "tests/preload.ts", "tests/helpers/**", ".github/workflows/ci.yml", "package.json", "bun.lock",
    ]);
    const windows = changes.steps?.find(step => step.id === "windows");
    expect(windows?.shell).toBe("bash");
    expect(windows?.env).toEqual({ EVENT_NAME: "${{ github.event_name }}", PATH_SELECTED: "${{ steps.filter.outputs.windows }}" });
    expect(windows?.run).toBe("bash scripts/ci/windows-sensitive-diff.sh");
    expect(windows?.run).not.toContain("${{");
    let checkouts = 0;
    let diagnosticCheckouts = 0;
    for (const [name, job] of Object.entries(ci.jobs)) {
      if (name === "changes") continue;
      for (const step of job.steps ?? []) {
        if (!step.uses?.startsWith("actions/checkout@")) continue;
        if (name === "windows-native-claim") {
          expect(step.with?.ref, `${name} checkout`).toBe("${{ github.sha }}");
          diagnosticCheckouts += 1;
          continue;
        }
        expect(step.with?.ref, `${name} checkout`).toBe("${{ needs.changes.outputs.checkout_ref }}");
        checkouts += 1;
      }
    }
    expect(checkouts).toBe(17);
    expect(diagnosticCheckouts).toBe(1);
  });

  test.skipIf(process.platform === "win32" || !Bun.which("jq"))("aggregate requests Windows on a pull request only with its label and requests both diagnostic jobs nightly", async () => {
    const ci = Bun.YAML.parse(await readText(".github/workflows/ci.yml")) as {
      jobs: Record<string, { needs?: string[]; steps?: Array<{ name?: string; shell?: string; env?: Record<string, string>; run?: string }> }>;
    };
    const aggregate = ci.jobs.ci!;
    const step = aggregate.steps?.find(candidate => candidate.name === "Assert every job this event requested succeeded");
    expect(step?.shell).toBe("bash");
    // Stage 1 PRs still skip Windows even when CHANGES_WINDOWS=true; Stage 2 `ci:train` adds Windows when sensitive.
    expect(step?.env?.CHANGES_WINDOWS).toBe("${{ needs.changes.outputs.windows }}");
    expect(step?.env?.WANT_TRAIN).toBe("${{ needs.changes.outputs.want_train }}");
    expect(step?.env?.WANT_MACOS).toBe("${{ needs.changes.outputs.want_macos }}");
    expect(step?.env?.WANT_WINDOWS).toBe("${{ needs.changes.outputs.want_windows }}");
    // Execute only the expectation block (as ci-scope-reduction.test.ts does): the
    // leg count after it calls the Actions API, which a test must not reach.
    const script = ciAggregateScript();
    const start = script.indexOf("scoped=requested");
    const first = script.indexOf("RESULTS_EOF");
    const last = script.indexOf("RESULTS_EOF", first + "RESULTS_EOF".length);
    expect(start).toBeGreaterThan(-1);
    expect(last).toBeGreaterThan(first);
    const slice = script.slice(start, last + "RESULTS_EOF".length);
    for (const [event, lane, windows, expectWindows, expectControl] of [
      ["schedule", "", undefined, "requested", "requested"],
      ["pull_request", "", "true", "requested", "not-requested"],
      ["pull_request", "", "false", "not-requested", "not-requested"],
      ["pull_request", "", undefined, "not-requested", "not-requested"],
      ["push", "", "true", "not-requested", "not-requested"],
      ["workflow_dispatch", "all", "false", "requested", "not-requested"],
      ["workflow_dispatch", "", "false", "requested", "not-requested"],
      ["workflow_dispatch", "macos-control", "false", "not-requested", "requested"],
      ["workflow_dispatch", "release-gates", "true", "not-requested", "not-requested"],
    ] as const) {
      const env: Record<string, string> = {
        PATH: process.env.PATH ?? "/usr/bin:/bin", EVENT_NAME: event, LANE: lane, RESULTS: "{}",
        CHANGES_CI: "true", CHANGES_NATIVE: "true", CHANGES_PACKAGING: "true",
        CHANGES_DESKTOP: "false", CHANGES_DOCS: "false",
        CHANGES_SETUP_ACTION: "false", CHANGES_REMOTE_HELPER: "false",
        CHANGES_DOCKER: "false", CHANGES_KEYRING: "false",
        ...(windows === undefined ? {} : { WANT_WINDOWS: windows }),
      };
      const result = spawnSync("bash", ["-c", `set -u\n${slice}\necho "WIN=$(expected_for platform-windows)"\necho "CTL=$(expected_for macos-control)"`], {
        encoding: "utf8", timeout: 5_000, env,
      });
      expect(result.error).toBeUndefined();
      expect(`${event}/${lane}/${windows}:${result.stdout.match(/^WIN=(.*)$/m)?.[1]}`).toBe(`${event}/${lane}/${windows}:${expectWindows}`);
      expect(`${event}/${lane}/${windows}:${result.stdout.match(/^CTL=(.*)$/m)?.[1]}`).toBe(`${event}/${lane}/${windows}:${expectControl}`);
    }
  });

  test.skipIf(process.platform === "win32" || !Bun.which("git"))("Windows diff scan considers only added src/tests markers and fails closed without a parent", () => {
    const scenarios = [
      { path: "src/example.ts", before: "plain\n", after: "WIN32\n", expected: "true" },
      // An added spawnSync line is Windows-sensitive by content, outside the path filter too (#7468).
      { path: "tests/update/example-host-guard.test.ts", before: "plain\n", after: "const original = Bun.spawnSync;\n", expected: "true" },
      // Process-signal code behaves differently on Windows (kill("SIGTERM") is TerminateProcess), #7484/#7502.
      { path: "src/server/example-restart.ts", before: "plain\n", after: 'child.kill("SIGTERM");\n', expected: "true" },
      { path: "tests/server/example-restart.test.ts", before: "plain\n", after: "expect(child.signalCode).toBe(\"SIGKILL\");\n", expected: "true" },
      { path: "src/lib/example-stop.ts", before: "plain\n", after: "process.kill(pid, 0);\n", expected: "true" },
      { path: "tests/example.ts", before: "plain\n", after: "ordinary\n", expected: "false" },
      { path: "src/example.ts", before: "powershell\nplain\n", after: "plain\n", expected: "false" },
      { path: "docs/example.md", before: "plain\n", after: "pwsh\n", expected: "false" },
      { path: "src/example.ts", before: "plain\n", after: "plain\n", selected: "true", expected: "true" },
      { path: "src/example.ts", before: "plain\n", after: "plain\n", selected: "invalid", status: 1 },
      { path: "src/example.ts", before: "plain\n", after: "win32\n", event: "push", expected: "false" },
      { path: "src/example.ts", before: "plain\n", after: "plain\n", event: "schedule", selected: "true", expected: "true" },
      { path: "src/example.ts", before: "plain\n", orphan: true, expected: "true" },
    ];
    for (const scenario of scenarios) {
      const directory = mkdtempSync(join(tmpdir(), "ocx-windows-diff-"));
      try {
        const git = (...args: string[]) => {
          const result = spawnSync("git", args, { cwd: directory, encoding: "utf8", timeout: 5_000,
            env: fixtureGitEnv() });
          expect(result.error).toBeUndefined();
          expect(result.status, result.stderr).toBe(0);
        };
        git("init", "--quiet");
        const path = join(directory, scenario.path);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, scenario.before);
        const commit = () => {
          git("add", ".");
          git("-c", "user.name=CI Fixture", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "--quiet", "--allow-empty", "-m", "fixture");
        };
        commit();
        if (!scenario.orphan) { writeFileSync(path, scenario.after ?? scenario.before); commit(); }
        const output = join(directory, "output");
        const summary = join(directory, "summary");
        const result = spawnSync("bash", [repoPath("scripts", "ci", "windows-sensitive-diff.sh")], {
          cwd: directory, encoding: "utf8", timeout: 5_000,
          env: { ...process.env, EVENT_NAME: scenario.event ?? "pull_request", PATH_SELECTED: scenario.selected ?? "false", GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary },
        });
        expect(result.error).toBeUndefined();
        expect(result.status, result.stderr).toBe(scenario.status ?? 0);
        if (scenario.expected) expect(readFileSync(output, "utf8")).toBe(`windows=${scenario.expected}\n`);
        // A Windows-sensitive pull request gets a non-blocking notice and summary line, and nothing
        // else does; the PR still never runs the Windows shards (AGENTS.md CI policy).
        const notice = (scenario.event ?? "pull_request") === "pull_request" && scenario.expected === "true";
        expect(result.stdout.includes("::notice title=Windows-sensitive::")).toBe(notice);
        expect(existsSync(summary)).toBe(notice);
        if (notice) {
          for (const text of [result.stdout, readFileSync(summary, "utf8")]) {
            expect(text).toMatch(/after a batch of merges.*lane=all.*on dev\b/i);
            expect(text).not.toMatch(/on this branch|before merg/i);
          }
        }
      } finally { rmSync(directory, { recursive: true, force: true }); }
    }
  }, 30_000);

  test("startup ACL reads avoid module-autoloaded Get-Acl and Set-Acl across src", () => {
    const violations: string[] = [];
    const walk = (directory: string) => {
      for (const entry of readdirSync(repoPath(...directory.split("/")), { withFileTypes: true })) {
        const path = `${directory}/${entry.name}`;
        if (entry.isDirectory()) { walk(path); continue; }
        if (!entry.isFile() || !/\.(ts|tsx|mjs|cjs|js)$/.test(entry.name)) continue;
        readFileSync(repoPath(...path.split("/")), "utf8").split("\n").forEach((line, index) => {
          if (/^(\/\/|\*|\/\*)/.test(line.trimStart())) return;
          if (/\b(Get|Set)-Acl\b/i.test(line)) violations.push(`${path}:${index + 1}`);
        });
      }
    };
    walk("src");
    expect(violations, `${violations.join("\n")}\nRead ACLs through .NET as in src/lib/windows-owner-acl.ts; module autoload rebuilds the analysis cache for 20-27 s on a fresh profile.`).toEqual([]);
  });
});
