/** `ocx budget` against the real route handler and ledger. */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { budgetLines, handleBudgetCommand } from "../../src/cli/budget";
import type { RuntimeApiDeps } from "../../src/cli/runtime-api";
import { admitWorkflowTurn, chargeWorkflowSends, resetWorkflowBudgetsForTest, workflowBudgetSnapshot } from "../../src/lib/workflow-budget";
import { handleManagementAPI } from "../../src/server/management-api";
import type { OcxConfig } from "../../src/types";
import { ManagementRequest } from "../helpers/management-auth";

let output: ReturnType<typeof spyOn>;
let errors: ReturnType<typeof spyOn>;
let calls: string[];
const deps: RuntimeApiDeps = {
  baseUrl: "http://127.0.0.1",
  fetchImpl: (async (input, init) => {
    const url = new URL(String(input));
    calls.push(`${init?.method ?? "GET"} ${url.pathname}${url.search}`);
    const response = await handleManagementAPI(new ManagementRequest(url, init), url, { providers: {} } as unknown as OcxConfig);
    return response ?? new Response(null, { status: 404 });
  }) as typeof fetch,
};
beforeEach(() => {
  calls = [];
  resetWorkflowBudgetsForTest();
  output = spyOn(console, "log").mockImplementation(() => {});
  errors = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => { output.mockRestore(); errors.mockRestore(); resetWorkflowBudgetsForTest(); });

const printed = (): string => output.mock.calls.flat().join("\n");
const failed = (): string => errors.mock.calls.flat().join("\n");
function seed(root: string, sends: number): void {
  expect(admitWorkflowTurn(root, "interactive")?.admitted).toBe(true);
  chargeWorkflowSends(root, sends);
}

describe("ocx budget status", () => {
  test("lists tracked workflows, and the bare command is the same", async () => {
    seed("root-a", 3);
    expect(await handleBudgetCommand(["status"], deps)).toBe(0);
    const listed = printed();
    expect(listed).toMatch(/^ROOT +RUNNING +SENDS +SUBAGENTS +WINDOW +SENDS EVER\nroot-a +1 +3 of 256 +\d+ of 64 +10m +3$/);
    output.mockClear();
    expect(await handleBudgetCommand([], deps)).toBe(0);
    expect(printed()).toBe(listed);
  });

  test("--root and --limit reach the route, and an untracked root is an empty answer", async () => {
    expect(await handleBudgetCommand(["status", "--root", "a/b c", "--limit", "5"], deps)).toBe(0);
    expect(calls).toEqual(["GET /api/workflow-budget?root=a%2Fb+c&limit=5"]);
    expect(printed()).toBe("No tracked workflow has the root a/b c.");
    output.mockClear();
    expect(await handleBudgetCommand(["--json"], deps)).toBe(0);
    expect(JSON.parse(printed())).toEqual({ roots: [], events: [] });
  });

  test("a refusal event names its ceiling", () => {
    const now = Date.now();
    expect(budgetLines({ roots: [], events: [
      { at: now - 120_000, kind: "refused", rootId: "r", reason: "workflow_sends_exhausted", sends: 256, children: 2 },
      { at: now, kind: "cleared", rootId: "r", sends: 256, children: 2 },
    ] }, now)).toEqual([
      "No workflow is tracked since this proxy started.",
      "Recent refusals and clears",
      "  2m ago  r  refused (workflow_sends_exhausted), 256 sends, 2 subagents",
      "  just now  r  cleared, 256 sends, 2 subagents",
    ]);
  });
});

describe("ocx budget clear", () => {
  test("clears one workflow and leaves the other", async () => {
    seed("root-a", 4);
    seed("root-b", 5);
    expect(await handleBudgetCommand(["clear", "--root", "root-a"], deps)).toBe(0);
    expect(printed()).toStartWith("Cleared root-a: 4 sends and");
    expect(workflowBudgetSnapshot("root-a")).toMatchObject({ sends: 0, lifetimeSends: 4, active: 1 });
    expect(workflowBudgetSnapshot("root-b")?.sends).toBe(5);
    output.mockClear();
    expect(await handleBudgetCommand(["clear", "--root", "root-b", "--json"], deps)).toBe(0);
    expect(JSON.parse(printed())).toMatchObject({ cleared: true, root: "root-b", before: { sends: 5 } });
  });

  test("server refusals keep their sentence: exit 4 for an untracked root, 1 for an invalid one", async () => {
    expect(await handleBudgetCommand(["clear", "--root", "never-seen"], deps)).toBe(4);
    expect(failed()).toContain("root is not currently tracked");
    expect(await handleBudgetCommand(["clear", "--root", "x".repeat(201)], deps)).toBe(1);
    expect(failed()).toContain("at most 200 characters");
  });
});

test("usage errors exit 2 before any request", async () => {
  for (const argv of [["bogus"], ["status", "extra"], ["status", "--limit", "0"], ["status", "--limit", "65"], ["status", "--root"],
    ["clear"], ["clear", "root-a"], ["clear", "--root", " "], ["clear", "--root", "a", "--limit", "3"]]) {
    expect(await handleBudgetCommand(argv, deps)).toBe(2);
  }
  expect(calls).toEqual([]);
});
