/**
 * `ocx budget`: what each workflow has used of its fan-out ceilings, and a reset for one of them.
 *
 * The ledger is memory of the running proxy, so both verbs are management requests. The ceilings
 * themselves are configuration (`ocx config get workflowBudget`).
 */
import type { WorkflowBudgetEvent, WorkflowBudgetSnapshot } from "../lib/workflow-budget";
import {
  CliUsageError, printData, rejectArgs, runCliAction, RuntimeApiError, runtimeRequest,
  takeFlag, takeIntegerOption, takeOption, type RuntimeApiDeps,
} from "./runtime-api";
import { compactAge, compactDuration, tableLines } from "./table-cells";

export const BUDGET_USAGE = `Usage:
  ocx budget status [--root <id>] [--limit <1-64>] [--json]
  ocx budget clear --root <id> [--json]`;

type RootRow = WorkflowBudgetSnapshot & { rootId: string };
interface BudgetState { roots?: RootRow[]; root?: RootRow | null; events?: WorkflowBudgetEvent[] }

/** These routes nest their error as {error:{code,message}}, which the shared client cannot name. */
async function budgetRequest<T>(path: string, init: RequestInit, deps: RuntimeApiDeps): Promise<T> {
  try {
    return await runtimeRequest<T>(path, init, deps);
  } catch (error) {
    const nested = error instanceof RuntimeApiError ? (error.body as { error?: { message?: unknown } } | null)?.error : undefined;
    if (error instanceof RuntimeApiError && typeof nested?.message === "string") {
      throw new RuntimeApiError(nested.message, error.status, error.body, error.code);
    }
    throw error;
  }
}

function takeRoot(args: string[]): string | undefined {
  const root = takeOption(args, "--root")?.trim();
  if (root === "") throw new CliUsageError("--root requires a value", BUDGET_USAGE);
  return root;
}

function eventLine(event: WorkflowBudgetEvent, now: number): string {
  const what = event.kind === "refused" ? `refused (${event.reason ?? "unknown reason"})` : "cleared";
  const spend = event.spendLimit !== undefined ? `, ${event.spendScope ?? "token"} limit ${event.spendLimit} tokens` : "";
  return `  ${compactAge(event.at, now)}  ${event.rootId}  ${what}, ${event.sends} sends, ${event.children} subagents${spend}`;
}

export function budgetLines(state: BudgetState, now: number, rootId?: string): string[] {
  const roots = rootId === undefined ? state.roots ?? [] : state.root ? [state.root] : [];
  const lines = roots.length > 0
    ? tableLines(["ROOT", "RUNNING", "SENDS", "SUBAGENTS", "WINDOW", "SENDS EVER"], roots.map(root => [
      root.rootId, String(root.active), `${root.sends} of ${root.maxPhysicalSends}`, `${root.children} of ${root.maxDistinctChildren}`,
      compactDuration(root.windowMs), String(root.lifetimeSends),
    ]))
    : [rootId === undefined ? "No workflow is tracked since this proxy started." : `No tracked workflow has the root ${rootId}.`];
  const events = state.events ?? [];
  if (events.length > 0) lines.push("Recent refusals and clears", ...events.map(event => eventLine(event, now)));
  return lines;
}

async function status(argv: string[], deps: RuntimeApiDeps): Promise<void> {
  const args = [...argv];
  const wantsJson = takeFlag(args, "--json");
  const root = takeRoot(args);
  const limit = takeIntegerOption(args, "--limit", { min: 1, max: 64 });
  rejectArgs(args, BUDGET_USAGE);
  const query = new URLSearchParams();
  if (root !== undefined) query.set("root", root);
  if (limit !== undefined) query.set("limit", String(limit));
  const state = await budgetRequest<BudgetState>(`/api/workflow-budget${query.size > 0 ? `?${query}` : ""}`, {}, deps);
  printData(state, wantsJson, wantsJson ? undefined : budgetLines(state, Date.now(), root));
}

async function clear(argv: string[], deps: RuntimeApiDeps): Promise<void> {
  const args = [...argv];
  const wantsJson = takeFlag(args, "--json");
  const root = takeRoot(args);
  rejectArgs(args, BUDGET_USAGE);
  if (root === undefined) throw new CliUsageError("budget clear needs --root <id>", BUDGET_USAGE);
  const result = await budgetRequest<{ before?: WorkflowBudgetSnapshot }>("/api/workflow-budget/clear", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ root }),
  }, deps);
  const before = result.before;
  printData(result, wantsJson, [
    `Cleared ${root}: ${before?.sends ?? 0} sends and ${before?.children ?? 0} subagents no longer count.`,
    "Running turns, token spend and the lifetime send count are unchanged.",
  ]);
}

export async function handleBudgetCommand(argv: string[], deps: RuntimeApiDeps = {}): Promise<number> {
  return runCliAction(async () => {
    const [sub, ...rest] = argv;
    if (sub === undefined || sub.startsWith("-")) await status(argv, deps);
    else if (sub === "status") await status(rest, deps);
    else if (sub === "clear") await clear(rest, deps);
    else throw new CliUsageError(`unknown budget command: ${sub}`, BUDGET_USAGE);
  });
}
