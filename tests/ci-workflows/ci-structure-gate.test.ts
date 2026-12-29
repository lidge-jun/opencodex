import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { CI_AGGREGATE_RUN, ciAggregateScript } from "../helpers/ci-aggregate";
import { repoPath } from "../helpers/repo-root";

/**
 * `structure/` is the one directory whose entire purpose is a gate, and it was
 * the one directory the gate never saw. `structure:check` reaches CI only
 * through `tests/ci-workflows/structure-ssot.test.ts`, inside the suite the `ci`
 * path filter decides whether to run — and that filter did not list
 * `structure/**`. On #4999, a pure doc split, every expensive leg reported
 * `skipped` and the aggregate `ci` check reported success over nothing (#5001).
 *
 * It hid for so long because `structure/AGENTS.md` makes a `structure/` edit
 * almost always arrive beside a `src/` one, which the `ci` filter does match.
 * Only a pure doc change exposes it, and it took a doc reaching its size budget
 * to produce one.
 */
const source = readFileSync(repoPath(".github", "workflows", "ci.yml"), "utf8");
const workflow = Bun.YAML.parse(source) as {
  on?: { push?: { paths?: string[] } };
  jobs?: Record<string, {
    if?: string;
    needs?: string | string[];
    "timeout-minutes"?: number;
    outputs?: Record<string, string>;
    steps?: Array<{ name?: string; if?: string; run?: string; uses?: string; with?: Record<string, unknown> }>;
  }>;
};

const changes = workflow.jobs?.changes;
const filterStep = (changes?.steps ?? []).find(step => step.uses?.startsWith("dorny/paths-filter@"));
const filters = Bun.YAML.parse(String(filterStep?.with?.filters ?? "")) as Record<string, string[]>;

import { planStaticChecks } from "../../scripts/ci/run-static-checks";

test("a change under structure/ selects a job that runs the structure gate", () => {
  // The whole defect was that nothing satisfied this. `static` runs on every pull request (unless
  // certified identical by PR slice reuse over the full repo tree), and its runner always includes
  // `structure:check` regardless of `ci` scope.
  const running = Object.entries(workflow.jobs ?? {})
    .filter(([, job]) => (job.steps ?? []).some(step =>
      step.run?.includes("bun run structure:check") || step.run?.includes("scripts/ci/run-static-checks.ts"),
    ));
  expect(running.map(([name]) => name)).toEqual(["static"]);
  const [, job] = running[0]!;
  expect(job.if).toBe("github.event_name != 'pull_request' || needs.changes.outputs.run_static != 'false'");
  expect(job.needs).toBe("changes");
  const step = job.steps!.find(candidate => candidate.run?.includes("scripts/ci/run-static-checks.ts"));
  expect(step?.if).toBe("${{ !cancelled() && steps.install.outcome == 'success' }}");
  expect(planStaticChecks({ eventName: "pull_request", ciScope: false, guiChanged: false }).some(s => s.cmd.join(" ") === "bun run structure:check")).toBe(true);
});

test("a prose edit still does not start the cross-platform matrix", () => {
  // This is the tradeoff the narrow job buys, and it is worth pinning: widening
  // the `ci` filter would also close #5001, and would also start nine Windows
  // shards and two macOS shards for a check that takes seconds. A future edit
  // that takes that route fails here and gets read by a human.
  expect(filters.ci).not.toContain("structure/**");
  expect(filters.ci).not.toContain("structure/");
});

test("structure changes do not trigger a push run", () => {
  expect(workflow.on?.push).toBeUndefined();
});

test("the aggregate gate expects the job instead of ignoring it", () => {
  // ci.yml's own comment: adding a job without adding it here fails the gate by
  // name rather than passing unnoticed. That only holds if the arm exists, and a
  // job missing from `expected_for` reads as `undeclared`, not as skipped.
  const gate = workflow.jobs?.ci;
  expect(Array.isArray(gate?.needs) ? gate?.needs : []).toContain("static");
  expect(Array.isArray(gate?.needs) ? gate?.needs : []).toContain("widget");
  expect((gate?.steps ?? []).map(step => step.run)).toContain(CI_AGGREGATE_RUN);
  const script = ciAggregateScript();
  expect(script).toContain("changes|static) echo requested ;;");
  expect(script).toContain("GATED_JOBS=\"changes static ");
  // widget is gated through the native arm rather than the ci-scoped one now,
  // so match it as a pattern inside expected_for instead of pinning which arm
  // it shares or where it sits in the grouping.
  expect(script).toMatch(/case "\$1" in[\s\S]*?\bwidget\b[\s\S]*?esac/);
});

test("app changes reach the macOS widget job after merge", () => {
  expect(filters.ci).toContain("app/**");
  expect(filters.ci).toContain("desktop/**");
  // The widget runs on macOS through manual dispatch after the PR.
  expect(workflow.on?.push).toBeUndefined();
  const widget = workflow.jobs?.widget;
  expect(widget?.if).toBe("github.event_name != 'pull_request'");
  expect(Array.isArray(widget?.needs) ? widget?.needs : []).toContain("changes");
});
