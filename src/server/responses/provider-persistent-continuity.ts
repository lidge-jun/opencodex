import { sameGrant, type ProviderPersistentPolicy } from "../../config/provider-persistent";
import { persistentProtocol } from "../../adapters/persistent-protocol";
import type { ResponsesRequestContext } from "./core-options";
import { rootChecks, rootTaskText } from "./provider-persistent-checks";
import type { ManagedRequest } from "./provider-persistent-admission";
import {
  acceptsSummary, afterCheckpoint, carriesSummarySteer, carriesUserSteer, hasDeclinedTool, isUserAppend, matchesDeliveredTools,
  rememberTools, restoreTools, restrictPersistentTools, sameWindowAuthority, steerTexts, unresolvedHistoryItem,
} from "./provider-persistent-context";
import { historyHash } from "./provider-persistent-history";
import { asksToStop, declinesDialog } from "./provider-persistent-questions";
import { IndependentReview } from "./provider-persistent-review";
import { principal } from "./provider-persistent-request";
import type { SummaryReplay } from "./provider-persistent-summary";
import { denied, digest, expireTurns, finishTurn, MAX_ROOTS, MAX_TURNS, reachedLimit, record, REVIEW_STOPS, roots, turns, type Turn } from "./provider-persistent-turns";

const STATUS_HINTS: Readonly<Record<number, string>> = {
  401: "The provider refused the sign-in or key. Check this account in OpenCodex",
  402: "The provider asks for payment. Check the plan or balance of this account",
  403: "The provider or OpenCodex refused this account. Check whether it is paused, signed in and allowed to use the model",
  404: "The provider does not know this model or address",
  429: "A rate or usage limit was reached. Wait for it to reset, or switch the account, then start a new turn",
};

export interface ClientStep extends ManagedRequest {
  md: NonNullable<ManagedRequest["md"]>;
  key: string;
  caller: string;
  policy: ProviderPersistentPolicy;
  input: unknown[];
  replay?: SummaryReplay;
  compact: boolean;
  remote: boolean;
  started: number;
  now: number;
  clock: number;
}

interface LiveMatch {
  queued?: Turn["queuedSteer"];
  replacement: boolean;
  restored: boolean;
}

export function matchLiveTurn(ctx: ResponsesRequestContext, step: ClientStep): LiveMatch | Response {
  const { active, compact, input, md, now, caller, selector, started, policy } = step;
  if (!active) return { replacement: false, restored: false };
  const replacement = !compact && !!active.delivery?.matches(input, active.window, md, now);
  const queued = active.queuedSteer && !compact && now < active.queuedSteer.until
    && (active.state === "completed" && (replacement || isUserAppend(input, active.window, true))
      || active.state === "cancelled" && replacement) ? active.queuedSteer : undefined;
  const same = active.caller === caller && active.selector === selector && active.started === started;
  if (same && !queued && active.state !== "tools" && active.state !== "running") return stoppedTurn(ctx, active);
  if (!same || !queued && active.state !== "tools" || !(active.window.preparing && !compact ? sameGrant(active.policy, policy) : JSON.stringify(active.policy) === JSON.stringify(policy))) {
    return denied(ctx, "this turn is busy, stopped or has changed ownership or policy");
  }
  const restored = !!active.window.summary && acceptsSummary(input, md, active.window);
  if (active.window.summary ? !restored : active.window.window !== md.window_number) {
    return denied(ctx, "unverified context window transition");
  }
  if (restored && active.window.preparing && !carriesSummarySteer(input, true)) {
    return denied(ctx, "a pre-turn summary requires new user input");
  }
  return { queued, replacement, restored };
}

/** Codex sends a stopped step once more and shows this answer to the user. */
function stoppedTurn(ctx: ResponsesRequestContext, turn: Turn): Response {
  const { cause, state } = turn;
  const limit = cause === undefined && reachedLimit(turn);
  if (limit) return denied(ctx, "this turn already stopped at its " + limit + ". No request was replayed");
  const hint = typeof cause === "number" ? STATUS_HINTS[cause]
    : REVIEW_STOPS.some(stop => stop === cause) ? "The work so far is kept. Send a new message to go on" : undefined;
  const reason = typeof cause === "number" ? "HTTP " + cause : cause ?? state;
  return denied(ctx, "this turn already stopped (" + reason + "). No request was replayed" + (hint ? ". " + hint : ""));
}

export function refuseHistory(ctx: ResponsesRequestContext, step: ClientStep, restored: boolean): Response | undefined {
  const { active, body, input, compact, replay, wire } = step;
  if (replay && hasDeclinedTool(input, replay.proof.count!)) return denied(ctx, "tool execution was declined");
  const live = active && !restored ? active : undefined;
  const count = live?.window.count ?? 0;
  if (live && hasDeclinedTool(input, count)) {
    finishTurn(live, "cancelled");
    return denied(ctx, "tool execution was declined");
  }
  const signed = !wire || !!persistentProtocol(wire)?.signed;
  const appended = (index: number) => live?.window.count !== undefined && index >= count;
  if (body.conversation != null || Object.hasOwn(body, "stream_id")
    || input.some((item, i) => unresolvedHistoryItem(item, appended(i), signed))) {
    if (live && !compact) finishTurn(live, "failed");
    return denied(ctx, "history depends on unavailable state. Start a new thread with a readable summary");
  }
  if (live && !matchesDeliveredTools(input, count, live.pendingTools)) {
    finishTurn(live, "failed");
    return denied(ctx, "tool type or result does not match the delivered call");
  }
  // A delayed replay cannot claim the pending tool step or erase its cancellation handle.
  if (live && !compact && input.length <= count) {
    return denied(ctx, "duplicate or stale client step. Awaiting the current tool result");
  }
}

export function openTurn(ctx: ResponsesRequestContext, step: ClientStep): Turn | Response {
  const { active, body, input, caller, selector, started, policy, replay, compact, remote, md } = step;
  if (!active && (turns.size >= MAX_TURNS || roots.size >= MAX_ROOTS)) {
    expireTurns();
    if (turns.size >= MAX_TURNS || roots.size >= MAX_ROOTS) return denied(ctx, "turn capacity reached");
  }
  const turn: Turn = active ?? { caller, thread: digest([principal(step.source, ctx.req.headers, md.thread_id), md.thread_id, step.binding?.linkId]), selector: selector as string, started, deadline: started + policy.budgetSeconds * 1000,
    policy, profile: step.profile ?? policy, state: "running", sends: 0, inputBytes: 0, continuations: 0, history: { checkpoints: [] }, window: replay?.proof ?? {} };
  if (active?.window.preparing && !compact) {
    Object.assign(turn, { policy, profile: step.profile ?? policy, deadline: started + policy.budgetSeconds * 1000 });
  }
  if (replay?.phase === "pre_turn" && !replay.fixed) {
    if (policy.maxRequests < (policy.completionReview ? 3 : 2)) return denied(ctx, "call budget cannot cover a summary and a reply");
    turn.window.preparing = true;
  }
  if (turn.sends >= policy.maxRequests) return denied(ctx, "call budget reached");
  // Validate on a copy. A rejected summary must leave the live tool step intact.
  const nextWindow = { ...turn.window };
  if (!sameWindowAuthority(body, compact, nextWindow, md)) return denied(ctx, "instructions, tools or execution permissions changed");
  if (!restrictPersistentTools(body, input)) return denied(ctx, "expected optional client-executed tools");
  if (compact) {
    const tools = remote ? body.tools : replay?.tools ?? restoreTools(turn.window);
    if (!Array.isArray(tools) || !tools.length) return denied(ctx, "cannot verify the tool catalog for compaction");
    body.tools = tools;
    body.tool_choice = "none";
  }
  const issue = !compact && (!active || turn.window.preparing) ? fixTask(turn, step) : undefined;
  if (issue) return denied(ctx, issue);
  Object.assign(turn.window, nextWindow);
  return turn;
}

function fixTask(turn: Turn, { input, clock, md, policy }: ClientStep): string | undefined {
  const checks = rootChecks(input, clock, md.turn_id);
  if (checks === "invalid") return "invalid OCX-CHECKS declaration";
  turn.checks = checks;
  if (policy.completionReview !== "independent" || checks?.declared) return;
  const task = rootTaskText(input, clock, md.turn_id);
  if (!task) return "independent review requires a separate original text task";
  if (policy.maxRequests - turn.sends < 2) return "call budget cannot cover an answer and its review";
  turn.review = new IndependentReview(task, input.length, clock);
}

interface UserInput {
  steering: boolean;
  textOnly: boolean;
  amended?: string[];
}

function dismissesDialog(turn: Turn, { active, compact, input }: ClientStep): boolean {
  if (active?.state !== "tools" || compact || !turn.review?.dialog) return false;
  turn.review.dialog = false;
  return input.slice(active.window.count ?? 0).some(item => record(item) && item.output !== undefined && declinesDialog(item.output));
}

export function readUserInput(turn: Turn, step: ClientStep, { queued, replacement, restored }: LiveMatch): UserInput {
  const { active, compact, input, md, policy, body } = step;
  if (queued) {
    turn.review = queued.review;
    turn.toolIds = queued.toolIds;
    delete queued.review;
  }
  const dismissed = dismissesDialog(turn, step);
  const { window } = turn;
  const steered = !!active && !window.preparing && (compact ? window.steeredBeforeSummary === true
    : restored && window.steeredBeforeSummary === true || carriesUserSteer(input, window, md, restored));
  const steering = steered && !compact && !restored && (replacement || isUserAppend(input, window));
  let amended: string[] | undefined;
  let extended = false;
  if (active && steered && !dismissed && !(restored && window.steeredBeforeSummary) && !turn.checks?.declared && !queued?.declared) {
    const items = compact ? input.slice(0, -1) : input;
    const updates = steerTexts(items, restored ? afterCheckpoint(input) : active.window.count, md.turn_id);
    if (updates && !updates.some(asksToStop)) {
      const task = turn.review?.root(items, md.turn_id);
      amended = task && policy.maxRequests - turn.sends >= (compact ? 3 : 2) ? turn.review!.amend(task, updates) : undefined;
      extended = !!amended || !policy.completionReview;
    }
  }
  const textOnly = dismissed || steered && !compact && !extended;
  if (extended || textOnly) delete turn.checks;
  if (extended && compact) window.steeredBeforeSummary = false;
  if (textOnly) {
    turn.review?.clear();
    delete turn.review;
    body.tool_choice = "none";
  }
  return { steering, textOnly, amended };
}

export function advanceHistory(turn: Turn, { compact, body, input, md }: ClientStep, { queued, restored }: LiveMatch, steering: boolean): void {
  if (steering && turn.unanswered) {
    const { progress, repeated } = turn.history;
    turn.history = { ...turn.unanswered, progress, repeated };
  }
  delete turn.unanswered;
  if (queued) turn.history = queued.history;
  if (compact) return;
  if (restored) {
    const { progress, repeated, lastResult, lastAttempt } = turn.history;
    turn.history = { checkpoints: [], progress, repeated,
      ...(turn.review && lastAttempt ? { lastResult, lastAttempt, compactedResult: lastAttempt } : {}) };
    delete turn.window.summary;
    delete turn.window.remote;
    delete turn.window.steeredBeforeSummary;
    delete turn.window.preparing;
  }
  rememberTools(turn.window, body.tools, turn.deadline);
  turn.window.window = typeof md.window_number === "number" ? md.window_number : undefined;
  turn.window.prefix = historyHash(input);
  turn.window.count = input.length;
}
