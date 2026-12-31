import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { repoPath } from "../helpers/repo-root";

/**
 * `privacy:scan` is the gate that makes a public `devlog/` safe rather than
 * merely visible. It once ran only inside `gates`, which the `ci` path filter
 * selects, so a pull request whose paths missed that filter ran no scan while
 * the aggregate `ci` check still concluded success (#5469).
 *
 * The scan is now a step of `static`, which has no condition and therefore runs
 * on every pull request and every manual lane. No path list decides its coverage.
 * The cases below execute the checked-in conditions and shell rather than
 * matching their text, so an edit that keeps the words and changes the
 * behaviour still fails here.
 */
type Step = {
  name?: string;
  if?: string;
  id?: string;
  run?: string;
  uses?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
};
type Job = { if?: string; needs?: string | string[]; outputs?: Record<string, string>; steps?: Step[] };

const workflow = Bun.YAML.parse(readFileSync(repoPath(".github", "workflows", "ci.yml"), "utf8")) as {
  on?: { push?: { paths?: string[] } };
  jobs: Record<string, Job>;
};
const jobs = workflow.jobs;
const filterStep = (jobs.changes?.steps ?? []).find(step => step.uses?.startsWith("dorny/paths-filter@"));
const filters = Bun.YAML.parse(String(filterStep?.with?.filters ?? "")) as Record<string, string[]>;
const aggregate = jobs.ci;
const aggregateStep = (aggregate?.steps ?? []).find(step => step.name === "Assert every job this event requested succeeded");
const aggregateNeeds = aggregate?.needs;
const producers: string[] = Array.isArray(aggregateNeeds) ? aggregateNeeds : [];

// The changes step and the aggregate run under bash on ubuntu-latest; the Windows
// runner has no /bin/bash, so executing them there would test the host.
const cannotRunShell = process.platform === "win32";
const cannotRunAggregate = cannotRunShell || !Bun.which("jq");
const AGGREGATE_CHILD_DEADLINE_MS = 5_000;

setDefaultTimeout(AGGREGATE_CHILD_DEADLINE_MS + 5_000);

import { planStaticChecks } from "../../scripts/ci/run-static-checks";

const scanners = Object.entries(jobs)
  .filter(([, job]) => (job.steps ?? []).some(step =>
    step.run?.includes("bun run privacy:scan") || step.run?.includes("scripts/ci/run-static-checks.ts"),
  ))
  .map(([name]) => name)
  .sort();

/** Evaluate a job's checked-in if: condition; these use only ==, !=, && and ||. */
function selected(job: string, event: string, ci: string): boolean {
  const step = jobs[job]!.steps!.find(candidate =>
    candidate.run?.includes("bun run privacy:scan") || candidate.run?.includes("scripts/ci/run-static-checks.ts"),
  )!;
  const stepRuns = [jobs[job]!.if, step.if].every(condition => condition === undefined || Boolean(
    new Function("github", "needs", "steps", "cancelled", `return (${condition.replace(/^\$\{\{|\}\}$/g, "")});`)(
      { event_name: event, event: { inputs: { lane: "" } } },
      { changes: { outputs: { ci, run_static: "true" } } },
      { install: { outcome: "success" } },
      () => false,
    )));
  if (!stepRuns) return false;
  if (step.run?.includes("scripts/ci/run-static-checks.ts")) {
    return planStaticChecks({ eventName: event, ciScope: ci === "true", guiChanged: false }).some(s => s.cmd.join(" ") === "bun run privacy:scan");
  }
  return true;
}

describe("the privacy scan selection", () => {
  test("the privacy scan is not triggered by a push event", () => {
    expect(workflow.on?.push).toBeUndefined();
  });

  test("no job or step still reads a privacy filter output", () => {
    // The scan needs no filter, so the old one was removed with its plumbing. A
    // job or step that still reads it would evaluate a permanently-empty output.
    expect(filters.privacy).toBeUndefined();
    const serialized = JSON.stringify(jobs);
    for (const reference of ["outputs.privacy", "PRIVACY_SCOPE", "CHANGES_PRIVACY"]) {
      expect(serialized).not.toContain(reference);
    }
  });

  test("runs exactly one scanner for every event and ci scope", () => {
    expect(scanners).toEqual(["static"]);
    for (const event of ["pull_request", "push", "workflow_dispatch"]) {
      for (const ci of ["true", "false"]) {
        const running = scanners.filter(job => selected(job, event, ci));
        expect(`${event} ci=${ci}: ${running.join(",")}`).toBe(`${event} ci=${ci}: static`);
      }
    }
    // It reads needs.changes, and a failed `changes` skips it, which the aggregate reports below.
    expect(jobs.static?.needs).toBe("changes");
  });
});

describe.skipIf(cannotRunAggregate)("the aggregate ci gate, executed", () => {
  const runAggregate = (
    scope: Record<string, string>,
    results: Record<string, string>,
    script = aggregateStep!.run!,
    deadlineMs = AGGREGATE_CHILD_DEADLINE_MS,
  ): Promise<{ status: number | null; stdout: string; stderr: string }> => new Promise((resolve, reject) => {
    const child = spawn("bash", ["-c", script], {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        EVENT_NAME: "pull_request",
        LANE: "",
        CHANGES_CI: "false",
        CHANGES_NATIVE: "false",
        CHANGES_DESKTOP: "false",
        CHANGES_PACKAGING: "false",
        CHANGES_DOCS: "false",
        CHANGES_STRUCTURE: "false",
        CHANGES_SETUP_ACTION: "false",
        CHANGES_REMOTE_HELPER: "false",
        CHANGES_DOCKER: "false",
        CHANGES_KEYRING: "false",
        ...scope,
        // needs serializes as an object per job; the gate reads .value.result.
        RESULTS: JSON.stringify(Object.fromEntries(Object.entries(results).map(([job, result]) => [job, { result }]))),
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    const deadline = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`aggregate ci gate child exceeded ${deadlineMs}ms`));
    }, deadlineMs);
    child.once("error", error => {
      clearTimeout(deadline);
      reject(error);
    });
    child.once("close", status => {
      clearTimeout(deadline);
      resolve({ status, stdout, stderr });
    });
  });
  const resultsWith = (succeeded: string[]): Record<string, string> =>
    Object.fromEntries(producers.map(job => [job, succeeded.includes(job) ? "success" : "skipped"]));

  test("a hung aggregate child reports its own deadline", async () => {
    await expect(runAggregate({}, {}, "while :; do :; done", 100))
      .rejects.toThrow("aggregate ci gate child exceeded 100ms");
  });

  test("is green on a pull request that matches no filter only when the privacy scan ran", async () => {
    expect(producers).toContain("static");
    // The two unconditional producers, and nothing else.
    let eventLoopAdvanced = false;
    setTimeout(() => { eventLoopAdvanced = true; }, 0);
    const ran = await runAggregate({}, resultsWith(["changes", "static"]));
    expect(eventLoopAdvanced).toBe(true);
    expect(`status:${ran.status}`, ran.stdout + ran.stderr).toBe("status:0");

    for (const result of ["skipped", "failure", "cancelled"]) {
      const run = await runAggregate({}, {
        ...resultsWith(["changes"]),
        static: result,
      });
      expect(`${result} status:${run.status}`).toBe(`${result} status:1`);
      expect(run.stdout).toContain(`static was requested by pull_request but reported '${result}'`);
    }
  });

  test("requires the privacy scan alongside a narrow job on a docs-only pull request", async () => {
    // docs-site-build has its own filter. The scan is still requested, and a job
    // that did not succeed fails by name.
    const docsOnly = { CHANGES_DOCS: "true" };
    const ran = await runAggregate(docsOnly, resultsWith(["changes", "static", "docs-site-build"]));
    expect(`status:${ran.status}`, ran.stdout + ran.stderr).toBe("status:0");

    for (const result of ["skipped", "failure", "cancelled"]) {
      const run = await runAggregate(docsOnly, {
        ...resultsWith(["changes", "docs-site-build"]),
        static: result,
      });
      expect(`${result} status:${run.status}`).toBe(`${result} status:1`);
      expect(run.stdout).toContain(`static was requested by pull_request but reported '${result}'`);
    }
  });
});
