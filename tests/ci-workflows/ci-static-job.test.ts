import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { planStaticChecks } from "../../scripts/ci/run-static-checks";
import { computeCiSliceHashes } from "../../scripts/ci/slice-reuse.mjs";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";

/**
 * `static` holds the checks that need seconds, so that they fail before any test job has finished its
 * setup. These cases evaluate the checked-in conditions for each kind of change and execute the one step
 * that has shell of its own.
 */
type Step = { id?: string; name?: string; if?: string; uses?: string; run?: string; shell?: string; env?: Record<string, string>; with?: Record<string, unknown>; "timeout-minutes"?: number };
type Job = { name?: string; if?: string; needs?: string | string[]; "runs-on"?: string; steps: Step[] };
const load = (file: string) => Bun.YAML.parse(readFileSync(repoPath(".github", "workflows", file), "utf8")) as { jobs: Record<string, Job> };
const { jobs } = load("ci.yml");

type Change = { event?: string; ci?: string; gui?: string; install?: string; build?: string; runStatic?: string };
function runs(step: Step, { event = "pull_request", ci = "true", gui = "false", install = "success", build = "success", runStatic = "true" }: Change = {}): boolean {
  if (step.if === undefined) return true;
  return Boolean(new Function("github", "needs", "steps", "cancelled", `return (${step.if.replace(/^\$\{\{|\}\}$/g, "")});`)(
    { event_name: event }, { changes: { outputs: { ci, gui, run_static: runStatic } } }, { install: { outcome: install }, gui_build: { outcome: build } }, () => false));
}
const commands = (change?: Change) => {
  const { event = "pull_request", ci = "true", gui = "false" } = change ?? {};
  return planStaticChecks({ eventName: event, ciScope: ci === "true", guiChanged: gui === "true" })
    .map(spec => spec.cmd.slice(0, 3).join(" "));
};

const ANTI_BLOAT = [
  "bun run check:lint", "bun run check:function-budgets", "bun run check:ratchets", "bun run check:source-oracles",
  "bun run check:test-quality", "bun run check:vague-modules", "bun run check:unused-exports",
];
const ALWAYS = ["bun run privacy:scan", "bun run structure:check", "bun scripts/file-size-ratchet.ts", ...ANTI_BLOAT];
const PR_ALWAYS = [
  "bun run privacy:scan", "bun run structure:check", "bun scripts/file-size-ratchet.ts",
  "bun run check:baseline-tamper", "bun run check:comments", ...ANTI_BLOAT,
];
const SCOPED = [
  "bun x tsc", "bun x tsc", "bun run typecheck", "bun x tsc",
  "bun run check:i18n", "bun run check:test-roster", "bun run check:arch", "bun run check:state-registry", "bun run skill:surface:check",
];

describe("the static job", () => {
  test("starts on every pull request and lane, and names the job that release evidence requires", () => {
    expect(jobs.static!.name).toBe("static");
    expect(jobs.static!.if).toBe("github.event_name != 'pull_request' || needs.changes.outputs.run_static != 'false'");
    expect(jobs.static!.needs).toBe("changes");
  });

  test("a documentation change is scanned, and a code change gets every check", () => {
    const runnerStep = jobs.static!.steps.find(step => step.run?.includes("scripts/ci/run-static-checks.ts"));
    expect(runnerStep).toBeDefined();
    expect(commands({ ci: "false" })).toEqual(PR_ALWAYS);
    expect(commands()).toEqual([...PR_ALWAYS, ...SCOPED]);
    expect(commands({ gui: "true" })).toEqual([...PR_ALWAYS, ...SCOPED, "bun run lint:gui"]);
    expect(commands({ event: "workflow_dispatch", ci: "false", gui: "true" })).toEqual([...ALWAYS, ...SCOPED, "bun run lint:gui"]);
  });

  test("one failed check does not hide the next one, and none runs without the dependencies", () => {
    const checks = jobs.static!.steps.slice(jobs.static!.steps.findIndex(step => step.id === "install") + 1);
    expect(checks.length).toBeGreaterThanOrEqual(4);
    for (const step of checks) {
      expect(step.if, step.name).toContain("!cancelled()");
      expect(runs(step, { gui: "true", install: "failure" }), step.name).toBe(false);
    }
  });

  test("no slow or already covered check stays in gates, whose GUI tests come after every short step", () => {
    const steps = jobs.gates!.steps;
    for (const step of steps) expect(step.run ?? "", step.name).not.toMatch(/privacy:scan|check:|tsc|typecheck|lint/);
    const position = (name: string) => steps.findIndex(step => step.name === name);
    for (const name of ["Report tests that leave the Windows release set", "Test release evidence, history and docs deployment",
      "Check release helper syntax", "CLI help smoke", "GUI build", "Test storage policy API", "Test api usage API"]) {
      expect(`${name}:${position(name) >= 0 && position(name) < position("GUI tests")}`).toBe(`${name}:true`);
    }
  });

  test.skipIf(process.platform === "win32")("the roster is compared with the base on a pull request only, and a refusal fails the step", () => {
    const step = jobs.static!.steps.find(candidate => candidate.run?.includes("scripts/ci/run-static-checks.ts"))!;
    expect(jobs.static!.steps[0]!.with?.["fetch-depth"]).toBe(2);
    expect(step.env?.EVENT_NAME).toBe("${{ github.event_name }}");
    expect(planStaticChecks({ eventName: "pull_request", ciScope: true, guiChanged: false }).find(s => s.id === "test-roster")!.cmd)
      .toEqual(["bun", "run", "check:test-roster", "--base", "HEAD^1"]);
    expect(planStaticChecks({ eventName: "workflow_dispatch", ciScope: true, guiChanged: false }).find(s => s.id === "test-roster")!.cmd)
      .toEqual(["bun", "run", "check:test-roster"]);
    const directory = mkdtempSync(join(tmpdir(), "ocx-static-roster-"));
    try {
      const bin = join(directory, "bin");
      const log = join(directory, "calls.log");
      mkdirSync(bin);
      writeFileSync(
        join(bin, "bun"),
        [
          "#!/bin/sh",
          'printf "%s\\n" "$*" >> "$CALLS_LOG"',
          'if [ "$1" = "run" ] && [ "$2" = "check:test-roster" ]; then',
          '  exit "${FIXTURE_ROSTER_EXIT:-0}"',
          "fi",
          "exit 0",
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
      const env = { PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`, CALLS_LOG: log };
      const passing = Bun.spawnSync([process.execPath, repoPath("scripts", "ci", "run-static-checks.ts"), "--event", "pull_request", "--ci-scope", "true", "--gui", "false"], {
        cwd: directory, env: { ...env, FIXTURE_ROSTER_EXIT: "0" },
      });
      expect(passing.exitCode).toBe(0);
      expect(readFileSync(log, "utf8")).toContain("run check:test-roster --base HEAD^1");

      writeFileSync(log, "");
      const failing = Bun.spawnSync([process.execPath, repoPath("scripts", "ci", "run-static-checks.ts"), "--event", "pull_request", "--ci-scope", "true", "--gui", "false"], {
        cwd: directory, env: { ...env, FIXTURE_ROSTER_EXIT: "1" },
      });
      expect(failing.exitCode).toBe(1);
      expect(readFileSync(log, "utf8")).toContain("run check:test-roster --base HEAD^1");
    } finally {
      removeTreeWithRetry(directory);
    }
  });

  test("wires bypass-proof anti-bloat gates, stacked base override, React Doctor gate, and base-bound slice reuse", () => {
    const stackedBase = "a".repeat(40);
    const stacked = planStaticChecks({ eventName: "pull_request", ciScope: true, guiChanged: true, baseRef: stackedBase });
    for (const id of ["test-roster", "baseline-tamper", "comments", "function-budgets"]) {
      expect(stacked.find(spec => spec.id === id)?.cmd.slice(-2), id).toEqual(["--base", stackedBase]);
    }
    const docsPr = planStaticChecks({ eventName: "pull_request", ciScope: false, guiChanged: false, baseRef: stackedBase });
    for (const id of ["file-size", "baseline-tamper", "comments", "lint-root", "function-budgets", "ratchets", "source-oracles", "test-quality", "vague-modules", "unused-exports"]) {
      expect(docsPr.map(spec => spec.id), `docs-only PR includes ${id}`).toContain(id);
    }
    const trustedTamper = jobs.static!.steps.find(step => step.name === "Guard baselines from trusted base");
    expect(trustedTamper).toBeDefined();
    expect(trustedTamper!.if).toContain("github.event_name == 'pull_request'");
    expect(trustedTamper!.run).toContain("git rev-parse --verify 'HEAD^1^{commit}'");
    expect(trustedTamper!.run).toContain('git archive "$BASE_SHA" -- scripts/check-baseline-tamper.ts scripts/lib/repo-snapshot.ts scripts/git-repository-env.ts');
    expect(trustedTamper!.run).toContain('cd "$TRUSTED_DIR" && bun -e');
    const releaseTestsStep = jobs.gates!.steps.find(step => step.name === "Test release evidence, history and docs deployment");
    expect(releaseTestsStep?.run).toBe("node --test .github/scripts/*.test.cjs .github/workflows/deploy-docs.test.cjs");
    const filterStep = jobs.changes!.steps.find(step => step.uses?.startsWith("dorny/paths-filter@"));
    const filters = Bun.YAML.parse(String(filterStep?.with?.filters ?? "")) as Record<string, string[]>;
    for (const path of [".oxlintrc.json", "bunfig.toml", "scripts/ratchets.json", "tests/fixtures/file-size-baseline.json", "custom-baseline.json", "sub/my-ratchet.json"]) {
      expect(filters.ci!.some(pattern => new Bun.Glob(pattern).match(path)), path).toBe(true);
    }
    for (const step of jobs.static!.steps) {
      expect((step as { "continue-on-error"?: unknown })["continue-on-error"], step.name).toBeUndefined();
      expect(step.run ?? "", step.name).not.toContain("|| true");
    }
    const doctorStep = jobs.gates!.steps.find(step => step.name === "React Doctor (scoped GUI gate)");
    expect(doctorStep).toBeDefined();
    expect((doctorStep as { "continue-on-error"?: unknown })["continue-on-error"]).toBeUndefined();
    expect(doctorStep!.if).toContain("github.event_name == 'pull_request'");
    expect(doctorStep!.if).toContain("needs.changes.outputs.gui == 'true'");
    expect(doctorStep!.run).toContain("react-doctor@0.9.11");
    expect(doctorStep!.run).toContain('git rev-parse \'HEAD^1^{commit}\'');
    expect(doctorStep!.run).not.toContain("|| true");
    const reactDoctorWf = load("react-doctor.yml");
    const rdCheckout = reactDoctorWf.jobs["react-doctor"]!.steps.find(step => step.uses?.startsWith("actions/checkout@"));
    expect(rdCheckout?.with?.["persist-credentials"]).toBe(false);
    for (const step of reactDoctorWf.jobs["react-doctor"]!.steps) {
      expect((step as { "continue-on-error"?: unknown })["continue-on-error"]).toBeUndefined();
    }
    const tree = [{ mode: "100644", type: "blob", sha: "1".repeat(40), path: "scripts/ratchets.json" }];
    const h1 = computeCiSliceHashes(tree, { baseParentSha: "a".repeat(40) }).static!.hash;
    const h2 = computeCiSliceHashes(tree, { baseParentSha: "b".repeat(40) }).static!.hash;
    expect(h1).not.toBe(h2);
  });
});

describe("the self-hosted Linux pool", () => {
  const POOL = `["self-hosted","linux","x64","lidge"]`;
  const runner = (job: Job, options: { on?: string; event?: string; fork?: boolean; association?: string; os?: string; actor?: string; author?: string } = {}) => {
    const { on = "on", event = "pull_request", fork = false, association = "NONE", os = "ubuntu-latest", actor = "lidge-jun", author = "lidge-jun" } = options;
    const value = new Function("vars", "github", "matrix", "contains", "fromJSON", "startsWith", `return (${job["runs-on"]!.replace(/^\$\{\{|\}\}$/g, "")});`)(
      { LIDGE_RUNNERS: on },
      { event_name: event, repository: "o/r", actor, event: { pull_request: { user: { login: author }, head: { repo: { full_name: fork ? "x/r" : "o/r" } }, author_association: association } } },
      { os }, (list: string[], item: string) => list.includes(item), JSON.parse, (s: string, p: string) => String(s).startsWith(p));
    return typeof value === "string" ? value : JSON.stringify(value);
  };
  const crates = load("rust-crates.yml").jobs;
  const pooled: Array<[string, Job]> = [...["static", "test-changed", "gates", "docs-site-build"].map((name): [string, Job] => [name, jobs[name]!]),
    ["rust crates", crates.check!], ["packaged rust sources", crates.package!]];

  for (const [name, job] of pooled) {
    test(`${name} uses it for trusted runs only and falls back to a hosted runner`, () => {
      expect(runner(job)).toBe(POOL);
      expect(runner(job, { event: "workflow_dispatch" })).toBe(POOL);
      expect(runner(job, { fork: true })).toBe("ubuntu-latest");
      expect(runner(job, { fork: true, association: "CONTRIBUTOR" })).toBe("ubuntu-latest");
      expect(runner(job, { fork: true, association: "MEMBER" })).toBe(POOL);
      expect(runner(job, { actor: "dependabot[bot]" })).toBe("ubuntu-latest");
      expect(runner(job, { author: "dependabot[bot]" })).toBe("ubuntu-latest");
      for (const on of ["", "off"]) expect(runner(job, { on })).toBe("ubuntu-latest");
    });
  }

  test("the other systems of the Rust matrix keep their hosted runners", () => {
    for (const os of ["macos-latest", "windows-latest"]) expect(runner(crates.check!, { event: "workflow_dispatch", os })).toBe(os);
  });

  test("jobs that need Docker, a credential store or a clean global prefix never use it", () => {
    for (const name of ["docker-smoke", "keyring-smoke", "npm-global-smoke", "test"]) expect(jobs[name]!["runs-on"], name).not.toContain("lidge");
  });

  test("only the pool runs four workers, with the batch size and limit that go with them", () => {
    const step = jobs.test!.steps.find(candidate => candidate.name === "Test in fresh-process batches")!;
    expect(jobs.test!["runs-on"]).toBe("ubuntu-latest");
    expect([step.env!.BUN_TEST_PARALLEL, step.env!.BUN_TEST_BATCH_SIZE, step.env!.BUN_TEST_BATCH_TIMEOUT_SECONDS]).toEqual(["2", "24", "240"]);
    const gui = jobs.gates!.steps.find(candidate => candidate.name === "GUI tests")!.env!.GUI_TEST_WORKERS!;
    const workers = (environment: string) => new Function("runner", `return (${gui.replace(/^\$\{\{|\}\}$/g, "")});`)({ environment });
    expect([workers("self-hosted"), workers("github-hosted")]).toEqual(["4", "1"]);
  });
});
