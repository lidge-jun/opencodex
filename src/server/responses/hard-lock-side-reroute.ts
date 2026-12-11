/**
 * Hard-lock side-request reroute.
 *
 * While the main-account hard lock blocks native traffic, a native side request that Codex sends
 * during a session PROVEN to be routed for the same caller (see hard-lock-session-provenance.ts)
 * is moved to that session's routed model instead of receiving the lock's refusal. Only
 * affirmative side markers qualify; a request without one, a session without a routed record, or
 * a thread whose user chose a native model keeps today's behavior.
 *
 * Every guard of the existing fallback rewrite still applies, because the decision goes through
 * applyMainHardLockFallbackOverride with the proven selector as its target: the lock must read
 * blocked, the pool must have no eligible account (or the Direct caller must own the locked
 * main), Reserve, provider-qualified, combo and policy selectors are never rewritten, and the
 * fallback policy admits the hop. The configured lock fallback is used only when the proven
 * target cannot be resolved at all; a policy refusal of the proven target is returned as is.
 */
import type { OcxConfig } from "../../types";
import { previewRouteModel } from "../../router";
import { ModelDeniedError } from "../../lib/denied-models";
import { AdmissionModelDeniedError } from "../admission-model-scope";
import { formatErrorResponse } from "../../bridge";
import { resolveMainAccountHardLockFallback } from "../../codex/main-account-hard-lock";
import { FallbackRefusedError, type FallbackAdmission } from "../../routing/fallback-policy";
import { isShadowSourceModel } from "../../lib/shadow-call";
import { clientCancelledResponse } from "./core-errors";
import { mapCodexAuthContextErrorToResponse } from "./codex-auth-error";
import { mainHardLockFallbackCallerCheck } from "./core-auth";
import { compactionRerouteOverride, type CompactionRoutingOverride } from "./compaction-routing";
import type { HandleResponsesOptions } from "./core-options";
import { resolveChosenTarget } from "./shadow-target-availability";
import {
  applyMainHardLockFallbackOverride,
  type MainHardLockCallerCheck,
  type MainHardLockFallbackOverride,
} from "./main-hard-lock-routing";
import { captureSessionProvenance, classifySelection, sessionSelectionFor, type SessionProvenance } from "./hard-lock-session-provenance";

export type HardLockSideKind = "compaction" | "guardian" | "maintenance" | "helper";

export interface HardLockSide {
  kind: HardLockSideKind;
  /** Whose record proves the session: this request's own thread, or the thread that spawned it. */
  lookup: "own" | "parent";
}

function plainObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Codex background helper features (`thread_source` values) that act for the thread that started them. */
const HELPER_FEATURE_THREAD_SOURCES = new Set(["thread_title", "ambient_suggestions", "composer_predictions"]);
/** Per-request sources that name an ordinary turn: they outrank a connection-level side header. */
const ORDINARY_THREAD_SOURCES = new Set(["user", "subagent", "memory_consolidation", "tui_side_chat"]);

/**
 * Affirmative side markers only; anything else, including missing or unknown metadata, is not a
 * side request. A compaction is a remote `compaction_trigger` input, turn metadata
 * `request_kind: "compaction"`, or `/responses/compact`, and follows its own thread. An auto-review
 * (`x-openai-subagent: guardian` or `thread_source: "guardian_review"`), a review or compact
 * maintenance agent (`x-openai-subagent: review | compact`) and a helper feature thread (an allowlisted
 * helper `thread_source`: `thread_title`, `ambient_suggestions`, `composer_predictions`) follow the
 * thread that started them when they name one, else their own thread. Memory requests carry no
 * thread identity and spawned children are never classified.
 */
export function hardLockSideKind(
  body: unknown, headers: Headers, provenance: SessionProvenance | undefined, endpoint: "responses" | "compact",
): HardLockSide | undefined {
  if (endpoint === "compact") return { kind: "compaction", lookup: "own" };
  const input = plainObject(body)?.input;
  const metadata = provenance?.metadata;
  if ((Array.isArray(input) && input.some(item => plainObject(item)?.type === "compaction_trigger"))
    || metadata?.request_kind === "compaction") return { kind: "compaction", lookup: "own" };
  const lookup = provenance?.parentKey ? "parent" as const : "own" as const;
  const subagent = headers.get("x-openai-subagent");
  const source = metadata?.thread_source;
  if (subagent === "collab_spawn" || metadata?.subagent_kind === "thread_spawn" || metadata?.request_kind === "memory") return undefined;
  // `x-openai-subagent` is connection level; metadata describes THIS request (per frame on
  // WebSocket). A request whose own metadata names an ordinary turn is not a side request.
  if (typeof source === "string" && ORDINARY_THREAD_SOURCES.has(source)) return undefined;
  if (source === "guardian_review" || (source === undefined && subagent === "guardian")) return { kind: "guardian", lookup };
  if (source === undefined && (subagent === "review" || subagent === "compact")) return { kind: "maintenance", lookup };
  if (typeof source === "string" && HELPER_FEATURE_THREAD_SOURCES.has(source)) return { kind: "helper", lookup };
  return undefined;
}

/**
 * An operator denylist or admission scope refuses the proven destination. A denied model fails
 * closed: the request keeps the lock's refusal and is never handed to an unchosen fallback.
 */
function targetDenied(config: OcxConfig, model: string): boolean {
  try {
    previewRouteModel(config, model);
    return false;
  } catch (error) {
    return error instanceof ModelDeniedError || error instanceof AdmissionModelDeniedError;
  }
}

/** The proven selector still routes off canonical OpenAI to a destination that resolves now. */
function targetResolves(config: OcxConfig, model: string): boolean {
  if (classifySelection(config, model) !== "routed") return false;
  try {
    return !("unavailable" in resolveChosenTarget(model, selector => previewRouteModel(config, selector)));
  } catch {
    return false;
  }
}

export interface HardLockSideRerouteInput {
  body: unknown;
  config: OcxConfig;
  provenance: SessionProvenance | undefined;
  side: HardLockSide | undefined;
  /** An enabled shadow intercept matched this request: its operator destination keeps precedence. */
  shadowMatched: boolean;
  callerCheck?: MainHardLockCallerCheck;
  admission?: FallbackAdmission;
  now?: number;
}

/**
 * Rewrite a proven routed session's native side request. Returns the rewrite, or null when the
 * request keeps today's behavior. Throws FallbackRefusedError when the fallback policy refuses.
 */
export async function applyHardLockSideReroute(input: HardLockSideRerouteInput): Promise<MainHardLockFallbackOverride | null> {
  const { body, config, provenance, side, shadowMatched, callerCheck, admission, now } = input;
  if (!side || shadowMatched) return null;
  const session = sessionSelectionFor(provenance, config, side.lookup, now);
  if (session.kind !== "routed" || targetDenied(config, session.selector)) return null;
  // The proven destination keeps the request's own effort; the configured fallback carries its own.
  if (targetResolves(config, session.selector)) {
    return applyMainHardLockFallbackOverride(body, config, now, callerCheck, admission, { model: session.selector });
  }
  return resolveMainAccountHardLockFallback(config)
    ? applyMainHardLockFallbackOverride(body, config, now, callerCheck, admission)
    : null;
}

/**
 * The Responses ingress step, kept here so the hot request file only calls it. Runs before the
 * #3891 combo recall so a proven routed session decides first; a rewrite carries a compaction
 * override (identity, ciphertext and credential handling of the cross-provider path) and the
 * hard-lock override (client selector in the log, fallback-policy guards on later hops).
 * Returns a response only when the request must end here (refusal or cancellation).
 */
export async function hardLockSideRerouteForResponses(
  req: Request,
  config: OcxConfig,
  options: HandleResponsesOptions,
  body: unknown,
  provenance: SessionProvenance | undefined,
): Promise<Response | undefined> {
  // Match the shadow intercept on the selector the caller sent, before compactionRouting or any
  // other step rewrote it: the operator destination keeps precedence over the session reroute.
  const model = provenance?.originalModel ?? plainObject(body)?.model;
  const shadow = config.shadowCallIntercept;
  const side = hardLockSideKind(body, req.headers, provenance, "responses");
  try {
    const reroute = await applyHardLockSideReroute({
      body, config, provenance, side,
      shadowMatched: Boolean(shadow?.enabled && typeof model === "string" && isShadowSourceModel(model, shadow.sourceModels)),
      callerCheck: mainHardLockFallbackCallerCheck(req, config, options),
      admission: options.admission,
    });
    if (!reroute) return undefined;
    // Only a compaction takes the compaction path; other side requests are rewritten turns, which
    // the hard-lock override alone moves across the credential domain (ciphertext, selector log).
    if (side?.kind === "compaction") {
      options.compactionRoutingOverride = compactionRerouteOverride(
        config, req.headers, options.compactionRoutingOverride, reroute.sourceModel, reroute.targetModel);
    }
    options.mainHardLockFallbackOverride = reroute;
    return undefined;
  } catch (error) {
    if (options.abortSignal?.aborted || req.signal.aborted) return clientCancelledResponse();
    if (error instanceof FallbackRefusedError) return error.response;
    const mapped = mapCodexAuthContextErrorToResponse(error, { now: Date.now() });
    if (mapped) return mapped;
    throw error;
  }
}

/**
 * The /responses/compact step: same decision, same guards. The endpoint has no WebSocket form,
 * so provenance comes from its HTTP admission. Returns the override to carry, or a response when
 * the request must end here.
 */
export async function hardLockSideRerouteForCompact(
  req: Request,
  config: OcxConfig,
  admission: HandleResponsesOptions["admission"],
  body: unknown,
  prior: CompactionRoutingOverride | null | undefined,
): Promise<{ response: Response } | { override: CompactionRoutingOverride } | undefined> {
  const options = { ...(admission ? { admission } : {}) } as HandleResponsesOptions;
  const provenance = captureSessionProvenance(req, config, options, body);
  try {
    // /responses/compact has no shadow intercept, so no operator helper destination applies here.
    const reroute = await applyHardLockSideReroute({
      body, config, provenance, side: { kind: "compaction", lookup: "own" }, shadowMatched: false,
      callerCheck: mainHardLockFallbackCallerCheck(req, config, options), admission,
    });
    return reroute
      ? { override: compactionRerouteOverride(config, req.headers, prior, reroute.sourceModel, reroute.targetModel) }
      : undefined;
  } catch (error) {
    if (req.signal.aborted) return { response: formatErrorResponse(499, "client_cancelled", "Client cancelled compact request") };
    if (error instanceof FallbackRefusedError) return { response: error.response };
    const mapped = mapCodexAuthContextErrorToResponse(error, { now: Date.now() });
    if (mapped) return { response: mapped };
    throw error;
  }
}
