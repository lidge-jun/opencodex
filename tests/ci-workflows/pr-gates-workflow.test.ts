import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { repoPath } from "../helpers/repo-root";

/**
 * #7654: one "PR gates" pull_request_target/status run per event, and one runner job for the label,
 * hygiene and target gates together. The logic stays in its own files and runs as local reusable
 * workflows. These checks pin the security-relevant shape: where triggers live, which commit the
 * callees load from, the GITHUB_TOKEN ceilings, and which jobs own which concurrency group.
 */

type Job = Record<string, unknown> & {
  if?: string; uses?: string; permissions?: Record<string, string>; steps?: unknown[];
  concurrency?: { group?: string; "cancel-in-progress"?: boolean };
};
type Workflow = Record<string, unknown> & {
  on?: Record<string, unknown> & { pull_request_target?: { types?: string[] } };
  permissions?: Record<string, string>;
  concurrency?: unknown;
  jobs?: Record<string, Job>;
};

const read = (name: string) => Bun.YAML.parse(readFileSync(repoPath(`.github/workflows/${name}`), "utf8")) as Workflow;
const LEVEL: Record<string, number> = { none: 0, read: 1, write: 2 };

const GATE_TYPES = ["edited", "labeled", "opened", "ready_for_review", "reopened", "synchronize", "unlabeled"];
const CALLEES = { "ci-labels": "pr-ci-labels.yml", "stop-ci": "pr-close-cancel.yml", enforce: "enforce-pr-target.yml" } as const;
/** Evaluate a checked-in condition. The conditions here use only operators that mean the same in JavaScript. */
const holds = (expression: string, github: unknown, needs: unknown = { "resolve-pr": { outputs: { "pull-number": "" } } }, steps: unknown = {}): boolean =>
  Boolean(new Function("github", "needs", "steps", "contains", "fromJSON", "cancelled", "return (" + expression.replace(/^\$\{\{|\}\}$/g, "").replaceAll("needs.resolve-pr.outputs.pull-number", 'needs["resolve-pr"].outputs["pull-number"]') + ");")(
    github, needs, steps, (list: string[], item: string) => list.includes(item), JSON.parse, () => false));

describe("PR gates caller (#7654)", () => {
  const caller = read("pr-gates.yml");

  test("owns the only pull_request_target and status triggers, as a bare types list", () => {
    expect(Object.keys(caller.on ?? {}).sort()).toEqual(["pull_request_target", "status"]);
    // A branches: or paths: filter would let a PR skip every gate (see ci-workflows.test.ts).
    expect(Object.keys(caller.on?.pull_request_target ?? {})).toEqual(["types"]);
    expect([...(caller.on?.pull_request_target?.types ?? [])].sort()).toEqual([...GATE_TYPES, "closed"].sort());
  });

  test("grants no default token and holds no workflow-level concurrency group", () => {
    expect(caller.permissions).toEqual({});
    expect(caller.concurrency).toBeUndefined();
  });

  test("calls each gate as a local reusable workflow from the caller's own commit", () => {
    expect(Object.keys(caller.jobs ?? {})).toEqual(["ci-labels", "stop-ci", "enforce", "bloat-review"]);
    for (const [job, file] of Object.entries(CALLEES)) {
      const spec = caller.jobs![job]!;
      // ./ resolves from the caller's commit, which for pull_request_target and status is the
      // default branch. An @ref or a remote path would load code from somewhere else.
      expect(spec.uses).toBe(`./.github/workflows/${file}`);
      expect(Object.keys(spec).every(key => ["if", "uses", "permissions", "name"].includes(key))).toBe(true);
      expect(spec.steps).toBeUndefined();
    }
  });

  test("every pull request event but a close runs the label, hygiene and target gates in one job", () => {
    // GitHub drops a waiting run when a newer one arrives, so the newest run has to do all of the work.
    expect(caller.jobs!.enforce!.if).toBeUndefined();
    const { "resolve-pr": resolver, "enforce-target": gate } = read(CALLEES.enforce).jobs!;
    const skipped = { "resolve-pr": { outputs: { "pull-number": "" } } };
    // An output that was never set compares as an empty string.
    expect(holds("needs.resolve-pr.outputs.pull-number != ''", {}, { "resolve-pr": { outputs: { "pull-number": "" } } })).toBe(false);
    for (const action of GATE_TYPES) {
      const github = { event_name: "pull_request_target", event: { action, label: { name: "bug" }, pull_request: { number: 42 } } };
      expect(`${action}:${holds(resolver!.if!, github)}:${holds(gate!.if!, github, skipped)}`).toBe(`${action}:false:true`);
      const steps = gate!.steps as { name?: string; if?: string }[];
      const running = steps.filter(step => step.if === undefined || holds(step.if, github, skipped, { trusted: { outcome: "success" } }));
      expect(running).toHaveLength(4);
    }
    const closed = { event_name: "pull_request_target", event: { action: "closed", pull_request: { number: 42 } } };
    expect([holds(resolver!.if!, closed), holds(gate!.if!, closed, skipped)]).toEqual([false, false]);
  });

  test("a failed gate step does not hide the next one, and nothing runs without the trusted checkout", () => {
    const steps = read(CALLEES.enforce).jobs!["enforce-target"]!.steps as { id?: string; uses?: string; if?: string }[];
    const github = { event_name: "pull_request_target", event: { action: "edited" } };
    expect(steps[0]?.id).toBe("trusted");
    for (const step of steps.slice(2)) {
      // cancelled() is a status function, so GitHub does not add success() to the condition.
      expect(step.if).toContain("!cancelled()");
      expect(holds(step.if!, github, {}, { trusted: { outcome: "success" } })).toBe(true);
      expect(holds(step.if!, github, {}, { trusted: { outcome: "failure" } })).toBe(false);
    }
  });

  test("a status event runs only the target gate, and only for the resolved CodeRabbit pull request", () => {
    const { "resolve-pr": resolver, "enforce-target": gate } = read(CALLEES.enforce).jobs!;
    const event = { context: "CodeRabbit", state: "success", sender: { login: "coderabbitai[bot]", id: 136622811 } };
    const status = (change = {}) => ({ event_name: "status", event: { ...event, ...change } });
    expect(holds(resolver!.if!, status())).toBe(true);
    for (const change of [{ context: "ci" }, { state: "failure" }, { sender: { login: "coderabbitai[bot]", id: 1 } }, { sender: { login: "x", id: 136622811 } }]) {
      expect(holds(resolver!.if!, status(change))).toBe(false);
    }
    expect(resolver!.permissions).toEqual({ contents: "read", "pull-requests": "read" });
    expect(holds(gate!.if!, status(), { "resolve-pr": { outputs: { "pull-number": "" } } })).toBe(false);
    const resolved = { "resolve-pr": { outputs: { "pull-number": "42" } } };
    expect(holds(gate!.if!, status(), resolved)).toBe(true);
    const steps = gate!.steps as { name?: string; if?: string }[];
    expect(steps.filter(step => step.if === undefined || holds(step.if, status(), resolved, { trusted: { outcome: "success" } })).map(step => step.name))
      .toEqual(["Checkout trusted PR-quality scripts", "Enforce PR target and description"]);
  });

  test("a merged or closed pull request starts only the job that stops its CI, with trusted code", () => {
    const starts = (event_name: string, action?: string) => holds(caller.jobs!["stop-ci"]!.if!, { event_name, event: { action } });
    expect([starts("pull_request_target", "closed"), starts("pull_request_target", "synchronize"), starts("status")]).toEqual([true, false, false]);
    const callee = read(CALLEES["stop-ci"]);
    expect(callee.permissions).toEqual({ contents: "read", "pull-requests": "read", actions: "write" });
    const steps = callee.jobs!["stop-ci"]!.steps as { uses?: string; run?: string; with?: Record<string, unknown> }[];
    expect(steps).toHaveLength(2);
    expect(steps[0]!.with).toEqual({ ref: "${{ github.event.repository.default_branch }}", "persist-credentials": false, "sparse-checkout": ".github/scripts" });
    for (const step of steps) {
      expect(step.run).toBeUndefined();
      expect(String(step.with?.script ?? "")).not.toContain("${{");
    }
  });

  test("only the three CI labels reach the job that may restart a run, and it runs no pull request code", () => {
    const starts = (event_name: string, action: string, label?: string): boolean => {
      const expression = caller.jobs!["ci-labels"]!.if!;
      return Boolean(new Function("github", "contains", "fromJSON", "return (" + expression + ");")(
        { event_name, event: { action, label: { name: label } } }, (list: string[], item: string) => list.includes(item), JSON.parse,
      ));
    };
    for (const action of ["labeled", "unlabeled"]) {
      for (const label of ["ci:full", "ci:train", "ci:windows", "ci:macos", "ci:no-reuse"]) expect(starts("pull_request_target", action, label)).toBe(true);
      for (const label of ["bug", "enhancement", "ci:other", undefined]) expect(starts("pull_request_target", action, label)).toBe(false);
    }
    expect(starts("pull_request_target", "edited", "ci:full")).toBe(false);
    expect(starts("status", "labeled", "ci:full")).toBe(false);

    const callee = read(CALLEES["ci-labels"]);
    expect(callee.permissions).toEqual({ contents: "read", "pull-requests": "read", actions: "write" });
    const steps = callee.jobs!["apply-ci-labels"]!.steps as { uses?: string; run?: string; with?: Record<string, unknown> }[];
    const checkouts = steps.filter(step => step.uses?.startsWith("actions/checkout@"));
    expect(checkouts.map(step => step.with)).toEqual([{ ref: "${{ github.event.repository.default_branch }}", "persist-credentials": false }]);
    for (const step of steps) {
      expect(step.run).toBeUndefined();
      expect(String(step.with?.script ?? "")).not.toContain("${{");
    }
  });

  test("caps each callee token at exactly what its jobs request", () => {
    for (const [job, file] of Object.entries(CALLEES)) {
      const cap = caller.jobs![job]!.permissions ?? {};
      const callee = read(file);
      const requested = [callee.permissions ?? {}, ...Object.values(callee.jobs ?? {}).map(spec => spec.permissions ?? {})];
      const needed: Record<string, string> = {};
      for (const scopes of requested) {
        for (const [scope, level] of Object.entries(scopes)) {
          if ((LEVEL[level] ?? 0) > (LEVEL[needed[scope] ?? "none"] ?? 0)) needed[scope] = level;
        }
      }
      expect(cap).toEqual(needed);
    }
  });
});

describe("PR gate callees (#7654)", () => {
  test("run only as reusable workflows, so no second run starts per event", () => {
    for (const file of Object.values(CALLEES)) {
      const callee = read(file);
      expect(Object.keys(callee.on ?? {})).toEqual(["workflow_call"]);
      expect(callee.concurrency).toBeUndefined();
    }
  });

  test("keep their concurrency groups on their own jobs, which exist only when the caller job runs", () => {
    const ciLabels = read("pr-ci-labels.yml").jobs!["apply-ci-labels"]!;
    expect(ciLabels.concurrency).toEqual({ group: "pr-ci-labels-${{ github.event.pull_request.number }}", "cancel-in-progress": false });
    const stop = read("pr-close-cancel.yml").jobs!["stop-ci"]!;
    expect(stop.concurrency).toEqual({ group: "pr-close-cancel-${{ github.event.pull_request.number }}", "cancel-in-progress": false });
    const gate = read("enforce-pr-target.yml").jobs!["enforce-target"]!;
    expect(gate.concurrency).toEqual({ group: "pr-gate-comment-${{ github.event.pull_request.number || needs.resolve-pr.outputs.pull-number }}", "cancel-in-progress": false });
  });
});

test("the change budget advisory only reads PR data and runs pinned trusted scripts", () => {
  const job = read("pr-gates.yml").jobs!["bloat-review"]!;
  const starts = (event_name: string, action: string, changes: Record<string, unknown> = {}) =>
    holds(job.if!, { event_name, event: { action, changes } });
  expect(["opened", "synchronize", "reopened", "ready_for_review"].every(action => starts("pull_request_target", action))).toBe(true);
  expect(starts("pull_request_target", "edited", { base: { ref: { from: "dev" } } })).toBe(true);
  expect(starts("pull_request_target", "edited", { title: { from: "old" } })).toBe(false);
  expect([starts("status", "opened"), starts("pull_request_target", "closed")]).toEqual([false, false]);
  expect(job.permissions).toEqual({ contents: "read", "pull-requests": "read" });
  expect(job["timeout-minutes"]).toBe(5);
  expect(job.concurrency).toEqual({ group: "bloat-review-${{ github.event.pull_request.number }}", "cancel-in-progress": true });
  expect(read(CALLEES.enforce).jobs!["resolve-pr"]!["timeout-minutes"]).toBe(5);
  const steps = job.steps as { uses: string; with: Record<string, string | boolean>; run?: string; "continue-on-error"?: boolean }[];
  expect(steps.map(step => step.uses)).toEqual([
    "actions/checkout@9c091bb21b7c1c1d1991bb908d89e4e9dddfe3e0",
    "actions/github-script@3a2844b7e9c422d3c10d287c895573f7108da1b3",
  ]);
  expect(steps[0].with).toEqual({ ref: "${{ github.event.repository.default_branch }}", "persist-credentials": false, "sparse-checkout": ".github/scripts" });
  expect(steps.every(step => step.run === undefined && step["continue-on-error"] === undefined)).toBe(true);
  expect(steps[1].with.script).toContain("pr-bloat-triggers.cjs");
  expect(steps[1].with.script).not.toContain("${{");
});
