/**
 * Opt-in labels on a pull request: ci:full, ci:windows and ci:macos.
 *
 * scripts/ci/pull-request-labels.sh reads the labels when it runs, because "Re-run all jobs" repeats
 * the original event with the labels it had then. The script runs here against a fake gh that returns
 * real JSON pages.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";

const SCRIPT = repoPath("scripts", "ci", "pull-request-labels.sh");
const cannotRun = process.platform === "win32" || !Bun.which("jq");

interface Reading { status: number | null; output: string; values: Record<string, string>; arguments: string }

function read(pages: string, options: { event?: string; number?: string; status?: number; unchanged?: string } = {}): Reading {
  const directory = mkdtempSync(join(tmpdir(), "ocx-pr-labels-"));
  try {
    writeFileSync(join(directory, "pages"), pages);
    writeFileSync(join(directory, "gh"), '#!/bin/bash\necho "$*" >> "$FIXTURE/args"\ncat "$FIXTURE/pages"\nexit "$FIXTURE_STATUS"\n', { mode: 0o755 });
    writeFileSync(join(directory, "args"), "");
    writeFileSync(join(directory, "output"), "");
    const result = Bun.spawnSync(["bash", SCRIPT, ...(options.unchanged === undefined ? [] : ["--unchanged", options.unchanged])], {
      env: {
        PATH: `${directory}${delimiter}${process.env.PATH ?? ""}`,
        FIXTURE: directory, FIXTURE_STATUS: String(options.status ?? 0),
        EVENT_NAME: options.event ?? "pull_request", PR_NUMBER: options.number ?? "12",
        GITHUB_REPOSITORY: "owner/repo", GITHUB_OUTPUT: join(directory, "output"), GH_TOKEN: "fixture",
      },
      stdout: "pipe", stderr: "pipe",
    });
    const lines = readFileSync(join(directory, "output"), "utf8").split("\n").filter(Boolean);
    return {
      status: result.exitCode, output: result.stdout.toString() + result.stderr.toString(),
      values: Object.fromEntries(lines.map(line => line.split("=") as [string, string])),
      arguments: readFileSync(join(directory, "args"), "utf8"),
    };
  } finally {
    removeTreeWithRetry(directory);
  }
}

const page = (...names: string[]): string => JSON.stringify(names.map(name => ({ name, color: "ffffff" })));

describe.skipIf(cannotRun)("reading the labels", () => {
  test("each label asks for its own lane", () => {
    expect(read(page("bug")).values).toEqual({ full: "false", train: "false", windows: "false", macos: "false", no_reuse: "false" });
    expect(read(page("ci:full")).values).toEqual({ full: "true", train: "false", windows: "false", macos: "false", no_reuse: "false" });
    expect(read(page("ci:train")).values).toEqual({ full: "false", train: "true", windows: "false", macos: "false", no_reuse: "false" });
    expect(read(page("bug", "ci:windows")).values).toEqual({ full: "false", train: "false", windows: "true", macos: "false", no_reuse: "false" });
    expect(read(page("ci:macos", "ci:full", "ci:windows", "ci:train", "ci:no-reuse")).values).toEqual({ full: "true", train: "true", windows: "true", macos: "true", no_reuse: "true" });
    expect(read("[]").values).toEqual({ full: "false", train: "false", windows: "false", macos: "false", no_reuse: "false" });
  }, SPAWN_BUDGET_MS);

  test("a label on a later page counts, and a similar name does not", () => {
    const many = Array.from({ length: 100 }, (_, index) => `label-${index}`);
    const result = read(page(...many) + page("ci:windows"));
    expect(result.values.windows).toBe("true");
    expect(result.arguments).toContain("--paginate repos/owner/repo/issues/12/labels?per_page=100");
    expect(read(page("ci:windows-later", "not ci:full", "CI:MACOS", "ci:train-x", "ci:no-reuse-x")).values).toEqual({ full: "false", train: "false", windows: "false", macos: "false", no_reuse: "false" });
  }, SPAWN_BUDGET_MS);

  test.each([
    ["an API error", page("ci:full"), { status: 1 }],
    ["an error object", '{"message":"Not Found"}', {}],
    ["a label without a name", '[{"color":"fff"}]', {}],
    ["no answer", "", {}],
    ["text that is not JSON", "<html>", {}],
    ["a missing pull request number", page("ci:full"), { number: "" }],
  ] as const)("%s fails the job instead of reading as no label", (_name, pages, options) => {
    const result = read(pages, options);
    expect(result.status, result.output).not.toBe(0);
    expect(result.values).toEqual({});
  }, SPAWN_BUDGET_MS);

  test("the comparison at the end of a run fails on any difference, and on a reading that is missing", () => {
    const unchanged = "full=false train=false windows=true macos=false no_reuse=false";
    const same = read(page("bug", "ci:windows"), { unchanged });
    expect(same.status, same.output).toBe(0);
    expect(same.values).toEqual({});
    // A label added during the run, one removed, and one replaced by another.
    for (const labels of [page("ci:windows", "ci:full"), page("ci:windows", "ci:train"), page("ci:windows", "ci:no-reuse"), page("bug"), page("ci:macos")]) {
      const result = read(labels, { unchanged });
      expect(result.status).toBe(1);
      expect(result.output).toContain("The labels changed after this run had read them");
    }
    // Skipped or failed jobs leave their outputs empty.
    for (const broken of ["", "full= train= windows= macos= no_reuse=", "full=true"]) expect(read("[]", { unchanged: broken }).status).toBe(1);
    expect(read(page("ci:windows"), { unchanged, status: 1 }).status).not.toBe(0);
  }, SPAWN_BUDGET_MS);

  test("other events ask for nothing and call no API", () => {
    const result = read(page("ci:full"), { event: "workflow_dispatch", number: "" });
    expect(result.status).toBe(0);
    expect(result.values).toEqual({ full: "false", train: "false", windows: "false", macos: "false", no_reuse: "false" });
    expect(result.arguments).toBe("");
  }, SPAWN_BUDGET_MS);
});

type Step = { id?: string; if?: string; run?: string; env?: Record<string, string> };
const ci = Bun.YAML.parse(readFileSync(repoPath(".github", "workflows", "ci.yml"), "utf8")) as {
  on: { pull_request: { types?: string[] } };
  permissions: Record<string, string>;
  jobs: Record<string, { if?: string; permissions?: Record<string, string>; outputs?: Record<string, string>; steps?: Step[] }>;
};

describe("ci.yml", () => {
  test("a label change starts no run of its own, and no job looks at the draft state", () => {
    // pr-ci-labels.yml restarts the run for the three CI labels. Any other label would only cancel it.
    expect([...(ci.on.pull_request.types ?? [])].sort()).toEqual(["opened", "reopened", "synchronize"]);
    // The readiness gate marks a pull request ready with GITHUB_TOKEN, which starts no workflow, so a
    // job skipped on a draft would never run.
    for (const [name, job] of Object.entries(ci.jobs)) expect(`${name}:${/draft/.test(job.if ?? "")}`).toBe(`${name}:false`);
  });

  test("the labels come from the API and not from the event", () => {
    const text = readFileSync(repoPath(".github", "workflows", "ci.yml"), "utf8");
    expect(text).not.toContain("pull_request.labels");
    const step = ci.jobs.changes?.steps?.find(candidate => candidate.id === "labels");
    expect(step?.run).toBe("bash scripts/ci/pull-request-labels.sh");
    expect(step?.env).toEqual({
      EVENT_NAME: "${{ github.event_name }}", PR_NUMBER: "${{ github.event.pull_request.number }}", GH_TOKEN: "${{ github.token }}",
    });
    expect(ci.jobs.changes?.outputs?.want_windows).toBe("${{ steps.labels.outputs.windows }}");
    expect(ci.jobs.changes?.outputs?.want_macos).toBe("${{ steps.labels.outputs.macos }}");
  });

  test("the aggregate reads the labels again after its other checks", () => {
    const job = ci.jobs.ci!;
    const steps = job.steps ?? [];
    const last = steps.at(-1)!;
    expect(last.run).toBe('bash scripts/ci/pull-request-labels.sh --unchanged "$USED"');
    expect(last.if).toBe("github.event_name == 'pull_request'");
    expect(last.env?.USED).toBe(["full", "train", "windows", "macos", "no_reuse"].map(lane => `${lane}=\${{ needs.changes.outputs.want_${lane} }}`).join(" "));
    expect(ci.jobs.changes?.outputs?.want_full).toBe("${{ steps.labels.outputs.full }}");
    expect(ci.jobs.changes?.outputs?.want_train).toBe("${{ steps.labels.outputs.train }}");
    expect(ci.jobs.changes?.outputs?.want_no_reuse).toBe("${{ steps.labels.outputs.no_reuse }}");
    expect(job.permissions).toEqual({ contents: "read", actions: "read", "pull-requests": "read" });
  });

  test("ci:full brings an out-of-scope pull request into scope, for every job and the aggregate", () => {
    const steps = ci.jobs.changes?.steps ?? [];
    const scope = steps.findIndex(step => step.id === "scope");
    expect(steps.findIndex(step => step.id === "labels")).toBeLessThan(scope);
    // Actions evaluates && and || on strings the way JavaScript does.
    const scopeOf = (event_name: string, label: string, paths: string, train = "false"): string => {
      const expression = steps[scope]!.env!.CI_SCOPE!.replace(/^\$\{\{|\}\}$/g, "");
      return new Function("github", "steps", "return (" + expression + ");")(
        { event_name, event: { inputs: { lane: "all" } } },
        { labels: { outputs: { full: label, train } }, filter: { outputs: { ci: paths } } },
      ) as string;
    };
    expect(scopeOf("pull_request", "true", "false")).toBe("true");
    expect(scopeOf("pull_request", "false", "false", "true")).toBe("true");
    expect(scopeOf("pull_request", "false", "false")).toBe("false");
    expect(scopeOf("pull_request", "false", "true")).toBe("true");
    expect(scopeOf("workflow_dispatch", "false", "false")).toBe("true");
    // A broken filter output still reaches the validation instead of reading as false.
    expect(scopeOf("pull_request", "false", "")).toBe("");
    expect(ci.jobs.test?.if).toBe("github.event_name != 'pull_request' || (needs.changes.outputs.ci == 'true' && needs.changes.outputs.fast != 'true' && needs.changes.outputs.run_test != 'false')");
  });

  test("the requested platform jobs gain no permission", () => {
    expect(ci.permissions).toEqual({ contents: "read" });
    expect(ci.jobs.changes?.permissions).toEqual({ contents: "read", actions: "read", "pull-requests": "read" });
    for (const name of ["platform-windows", "platform-macos"]) expect(ci.jobs[name]?.permissions).toBeUndefined();
  });
});
