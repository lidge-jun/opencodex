import { createHmac, randomBytes } from "node:crypto";
import type { TurnReasoning } from "../../adapters/openai-responses/turn-reasoning";
import { PERSISTENT_LIMITS, type PersistentLimit, type ProviderPersistentPolicy } from "../../config/provider-persistent";
import { markProxyError, rememberProxyErrorMessage } from "../../lib/client-error-body";
import { registerStateSweepAfterTick } from "../../lib/state-store-sweeper";
import { markResponseNonReplayable } from "../../lib/upstream-retry";
import type { OcxParsedRequest, OcxProviderContinuationOwner } from "../../types";
import type { ResponsesRequestContext } from "./core-options";
import type { PersistentDispatch } from "./provider-persistent-authority";
import type { PersistentChecks } from "./provider-persistent-checks";
import { forgetTools, type WindowProof } from "./provider-persistent-context";
import { expireCheckpoints, hasCheckpointReceipts, historyHash, type PersistentHistory } from "./provider-persistent-history";
import type { IndependentReview } from "./provider-persistent-review";
import type { ReviewDelivery } from "./provider-persistent-steer";
import { expireSummarySources, rememberSummarySource } from "./provider-persistent-summary";

const STEER_RACE_MS = 5000;
export const processStarted = Math.ceil(Date.now() - process.uptime() * 1000);
const salt = randomBytes(32);
export const digest = (values: unknown[]) => createHmac("sha256", salt).update(JSON.stringify(values)).digest("base64url");
export const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
export const id = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 256 && !/\s/.test(v);

export type State = "running" | "tools" | "completed" | "cancelled" | "expired" | "failed" | "exhausted" | "stalled";
/** Why a review ended the turn. The work so far is kept, and a new message can go on. */
export const REVIEW_STOPS = ["no usable completion check", "the completion check was not sure", "the completion check found a blocker or a decision for you"] as const;
type ReviewStop = typeof REVIEW_STOPS[number];
export interface Turn {
  caller: string;
  thread: string;
  selector: string;
  policy: ProviderPersistentPolicy;
  /** The limits in the text that Codex sends with every request of this turn. */
  profile: ProviderPersistentPolicy;
  started: number;
  deadline: number;
  state: State;
  // Keep only a fixed category, never provider text, credentials or tool data.
  cause?: number | "lost connection" | "model mismatch" | "invalid provider stream" | "timeout" | "incomplete response" | ReviewStop;
  /** The limit that ended the turn. */
  limit?: "calls" | "continuations" | "bytes";
  sends: number;
  inputBytes: number;
  window: WindowProof;
  continuations: number;
  route?: string;
  selection?: string;
  owner?: OcxProviderContinuationOwner;
  dispatch?: PersistentDispatch["stamp"];
  history: PersistentHistory;
  checks?: PersistentChecks;
  review?: IndependentReview;
  delivery?: ReviewDelivery;
  toolIds?: Set<string>;
  pendingTools?: ReadonlyMap<string, string>;
  reasoning?: TurnReasoning;
  unanswered?: PersistentHistory;
  queuedSteer?: { until: number; owner: string; history: PersistentHistory; review?: IndependentReview; toolIds?: Set<string>; declared: boolean };
}
export const turns = new Map<string, Turn>();
// A denial-only proof for delayed children. A match never grants permission.
export const roots = new Map<string, number>();
/** A finished turn stays until its deadline, so that a late request cannot start it again with new counters. */
export const MAX_TURNS = 16_384;
export const MAX_ROOTS = MAX_TURNS;
export const ROOT_TTL = 86_400_000;
export function foreignRoot(md: Readonly<Record<string, unknown>> | undefined, own: unknown): boolean {
  return !!md && [md.parent_turn_id, md.root_turn_id, md.turn_id].some(value =>
    id(value) && value !== own && roots.has(digest([value])));
}
let stopSweeping: (() => void) | undefined;

export function expireTurns(): void {
  const now = Date.now();
  for (const [key, turn] of turns) {
    if (turn.queuedSteer && turn.queuedSteer.until <= now && turn.state !== "running") releaseSteer(turn);
    if (turn.deadline > now) continue;
    turn.review?.clear();
    releaseReasoning(turn);
    forgetTools(turn.window);
    turns.delete(key);
  }
  for (const [key, expiry] of roots) if (expiry <= now) roots.delete(key);
  expireCheckpoints(now);
  const recent = expireSummarySources(now);
  if (!turns.size && !roots.size && !hasCheckpointReceipts() && !recent) {
    stopSweeping?.();
    stopSweeping = undefined;
  }
}

export function startSweeping(): void {
  stopSweeping ??= registerStateSweepAfterTick({ name: "provider-persistent", afterTick: expireTurns });
}

export function recordProviderSummarySource(ctx: Pick<ResponsesRequestContext, "options">, parsed: OcxParsedRequest, response: Record<string, unknown>) {
  const source = ctx.options.providerSummarySource;
  if (source && rememberSummarySource(source, parsed, response)) startSweeping();
}

export function denied(ctx: Pick<ResponsesRequestContext, "logCtx">, detail: string): Response {
  const message = "OpenCodex Persistent: " + detail;
  const code = "provider_persistent_stopped";
  rememberProxyErrorMessage(ctx.logCtx, message, { status: 400, type: "invalid_request_error", code });
  const response = markProxyError(Response.json({ error: { type: "invalid_request_error", code, message } },
    { status: 400, headers: { "x-should-retry": "false" } }));
  markResponseNonReplayable(response);
  return response;
}

const minutes = (seconds: number) => Math.round(seconds / 6) / 10 + (seconds === 60 ? " minute" : " minutes");
const goOn = "Send a new message to go on with fresh limits";
const allowMore = (key: PersistentLimit, policy: ProviderPersistentPolicy) => policy[key] >= PERSISTENT_LIMITS[key].max ? ""
  : ". To allow more, edit this model under Models in the OpenCodex dashboard, then reopen Codex";

export function overdue(ctx: Pick<ResponsesRequestContext, "logCtx">, policy: ProviderPersistentPolicy): Response {
  return denied(ctx, "expired turn budget. This turn had " + minutes(policy.budgetSeconds) + ". " + goOn + allowMore("budgetSeconds", policy));
}

export function reachedLimit({ limit, state, policy }: Turn): string | undefined {
  if (state === "expired") return "time limit of " + minutes(policy.budgetSeconds) + ". " + goOn + allowMore("budgetSeconds", policy);
  return limit === "calls" ? "limit of " + policy.maxRequests + " model calls. " + goOn + allowMore("maxRequests", policy)
    : limit === "continuations" ? "limit of " + policy.maxContinuations + " automatic continuation" + (policy.maxContinuations === 1 ? "" : "s") + ". " + goOn + allowMore("maxContinuations", policy)
    : limit && "limit of " + policy.maxInputBytes + " request bytes. " + goOn + ". To allow more, raise the model calls in the dashboard or maxInputBytes in config.json, then reopen Codex";
}

function releaseSteer(turn: Turn): void {
  turn.queuedSteer?.review?.clear();
  delete turn.queuedSteer;
  if (turn.state !== "tools" && turn.state !== "running") {
    delete turn.delivery;
    releaseReasoning(turn);
  }
}

/** Codex runs one turn per thread, so an older one still waiting for a tool result was stopped there. */
export function releaseAbandoned(thread: string): void {
  for (const turn of turns.values()) if (turn.thread === thread && turn.state === "tools") finishTurn(turn, "cancelled");
}

function releaseReasoning(turn: Turn): void {
  turn.reasoning?.clear();
  delete turn.reasoning;
}

export function parkSteer(turn: Turn): Turn["queuedSteer"] {
  const { owner, history, unanswered, review, toolIds } = turn;
  const { prefix, compactedResult, checkpoints } = unanswered ?? history;
  if (!owner || !prefix) return;
  return { until: Math.min(turn.deadline, Date.now() + STEER_RACE_MS), owner: historyHash(owner), review, toolIds, declared: turn.checks?.declared === true,
    history: { prefix, compactedResult, checkpoints: [...checkpoints], progress: history.progress, repeated: history.repeated } };
}

export function finishTurn(turn: Turn, state: State): void {
  turn.state = state;
  if (state !== "completed") releaseSteer(turn);
  if (state === "tools") return;
  if (!turn.queuedSteer) releaseReasoning(turn);
  delete turn.unanswered;
  forgetTools(turn.window);
  delete turn.checks;
  if (turn.review !== turn.queuedSteer?.review) turn.review?.clear();
  delete turn.review;
  delete turn.owner;
  delete turn.toolIds;
  delete turn.pendingTools;
  turn.history = { checkpoints: [] };
}
