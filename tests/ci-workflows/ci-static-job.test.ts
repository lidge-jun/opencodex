import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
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

type Change = { event?: string; ci?: string; gui?: string; install?: string; build?: string };
function runs(step: Step, { event = "pull_request", ci = "true", gui = "false", install = "success", build = "success" }: Change = {}): boolean {
  if (step.if === undefined) return true;
  return Boolean(new Function("github", "needs", "steps", "cancelled", `return (${step.if.replace(/^\$\{\{|\}\}$/g, "")});`)(
    { event_name: event }, { changes: { outputs: { ci, gui } } }, { install: { outcome: install }, gui_build: { outcome: build } }, () => false));
}
const commands = (change?: Change) => jobs.static!.steps.filter(step => runs(step, change)).flatMap(step => [...(step.run ?? "").matchAll(/bun (?:run|x) [\w:-]+/g)].map(match => match[0]));

const ALWAYS = ["bun run privacy:scan", "bun run structure:check"];
const SCOPED = ["bun run typecheck", "bun x tsc", "bun x tsc", "bun x tsc", "bun run check:arch", "bun run check:test-roster", "bun run check:test-roster", "bun run check:i18n", "bun run skill:surface:check"];

describe("the static job", () => {
  test("starts on every pull request and lane, and names the job that release evidence requires", () => {
    expect(jobs.static!.name).toBe("static");
    expect(jobs.static!.if).toBeUndefined();
    expect(jobs.static!.needs).toBe("changes");
  });

  test("a documentation change is scanned, and a code change gets every check", () => {
    expect(commands({ ci: "false" })).toEqual(ALWAYS);
    expect(commands()).toEqual([...ALWAYS, ...SCOPED]);
    expect(commands({ gui: "true" })).toEqual([...ALWAYS, ...SCOPED, "bun run lint:gui"]);
    expect(commands({ event: "workflow_dispatch", ci: "false", gui: "true" })).toEqual([...ALWAYS, ...SCOPED, "bun run lint:gui"]);
  });

  test("one failed check does not hide the next one, and none runs without the dependencies", () => {
    const checks = jobs.static!.steps.slice(jobs.static!.steps.findIndex(step => step.id === "install") + 1);
    expect(checks.length).toBeGreaterThanOrEqual(8);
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
    const step = jobs.static!.steps.find(candidate => candidate.run?.includes("check:test-roster"))!;
    expect(jobs.static!.steps[0]!.with?.["fetch-depth"]).toBe(2);
    expect(step.env).toEqual({ EVENT_NAME: "${{ github.event_name }}" });
    const directory = mkdtempSync(join(tmpdir(), "ocx-static-roster-"));
    try {
      const bin = join(directory, "bin");
      mkdirSync(bin);
      writeFileSync(join(bin, "bun"), '#!/bin/sh\necho "$@"\nexit "${FIXTURE_EXIT:-0}"\n', { mode: 0o755 });
      const run = (event: string, exit = "0") => {
        const result = Bun.spawnSync(["bash", "-e", "-o", "pipefail", "-c", step.run!], {
          cwd: directory, env: { PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`, EVENT_NAME: event, FIXTURE_EXIT: exit },
        });
        return [result.exitCode, result.stdout.toString().trim()];
      };
      expect(run("pull_request")).toEqual([0, "run check:test-roster --base HEAD^1"]);
      expect(run("workflow_dispatch")).toEqual([0, "run check:test-roster"]);
      expect(run("pull_request", "1")[0]).toBe(1);
    } finally {
      removeTreeWithRetry(directory);
    }
  });
});

describe("the self-hosted Linux pool", () => {
  const POOL = `["self-hosted","linux","x64","lidge"]`;
  const runner = (job: Job, options: { on?: string; event?: string; fork?: boolean; association?: string; os?: string } = {}) => {
    const { on = "on", event = "pull_request", fork = false, association = "NONE", os = "ubuntu-latest" } = options;
    const value = new Function("vars", "github", "matrix", "contains", "fromJSON", `return (${job["runs-on"]!.replace(/^\$\{\{|\}\}$/g, "")});`)(
      { LIDGE_RUNNERS: on },
      { event_name: event, repository: "o/r", event: { pull_request: { head: { repo: { full_name: fork ? "x/r" : "o/r" } }, author_association: association } } },
      { os }, (list: string[], item: string) => list.includes(item), JSON.parse);
    return typeof value === "string" ? value : JSON.stringify(value);
  };
  const crates = load("rust-crates.yml").jobs;
  const pooled: Array<[string, Job]> = [...["static", "test", "test-changed", "gates", "docs-site-build"].map((name): [string, Job] => [name, jobs[name]!]),
    ["rust crates", crates.check!], ["packaged rust sources", crates.package!]];

  for (const [name, job] of pooled) {
    test(`${name} uses it for trusted runs only and falls back to a hosted runner`, () => {
      expect(runner(job)).toBe(POOL);
      expect(runner(job, { event: "workflow_dispatch" })).toBe(POOL);
      expect(runner(job, { fork: true })).toBe("ubuntu-latest");
      expect(runner(job, { fork: true, association: "CONTRIBUTOR" })).toBe("ubuntu-latest");
      expect(runner(job, { fork: true, association: "MEMBER" })).toBe(POOL);
      for (const on of ["", "off"]) expect(runner(job, { on })).toBe("ubuntu-latest");
    });
  }

  test("the other systems of the Rust matrix keep their hosted runners", () => {
    for (const os of ["macos-latest", "windows-latest"]) expect(runner(crates.check!, { event: "workflow_dispatch", os })).toBe(os);
  });

  test("jobs that need Docker, a credential store or a clean global prefix never use it", () => {
    for (const name of ["docker-smoke", "keyring-smoke", "npm-global-smoke"]) expect(jobs[name]!["runs-on"], name).not.toContain("lidge");
  });

  test("only the pool runs four workers, with the batch size and limit that go with them", () => {
    const step = jobs.test!.steps.find(candidate => candidate.name === "Test in fresh-process batches")!;
    const env = (environment: string, event_name: string) => ["BUN_TEST_PARALLEL", "BUN_TEST_BATCH_SIZE", "BUN_TEST_BATCH_TIMEOUT_SECONDS"].map(name =>
      new Function("runner", "github", `return (${step.env![name]!.replace(/^\$\{\{|\}\}$/g, "")});`)({ environment }, { event_name }));
    for (const event of ["pull_request", "workflow_dispatch"]) {
      expect(env("self-hosted", event)).toEqual(["4", "48", "240"]);
    }
    expect(env("github-hosted", "pull_request")).toEqual(["2", "12", "120"]);
    expect(env("github-hosted", "workflow_dispatch")).toEqual(["", "12", "120"]);
    expect(env("unknown", "pull_request")).toEqual(["", "12", "120"]);
    const gui = jobs.gates!.steps.find(candidate => candidate.name === "GUI tests")!.env!.GUI_TEST_WORKERS!;
    const workers = (environment: string) => new Function("runner", `return (${gui.replace(/^\$\{\{|\}\}$/g, "")});`)({ environment });
    expect([workers("self-hosted"), workers("github-hosted")]).toEqual(["4", "1"]);
  });
});
