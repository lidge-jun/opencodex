import { COPILOT_AUTO_REFUSAL, isCopilotAuto, lowerLimits, persistentWire, resolveProviderPersistent, sameGrant, type ProviderPersistentPolicy } from "../../config/provider-persistent";
import { hasProxyMode } from "../../config/provider-persistent-prompt";
import { isPersistentReasoningEffort } from "../../reasoning-effort";
import type { RouteResult } from "../../router";
import { effortCapAllows } from "../effort-policy";
import { linkTurnBindingCheck } from "../link-turn";
import type { HandleResponsesOptions, ResponsesRequestContext } from "./core-options";
import { requestTurnMetadata, type SessionProvenance } from "./hard-lock-session-provenance";
import { budgetIndex, shownPolicy } from "./provider-persistent-clock";
import { executionScope, isUserTrigger } from "./provider-persistent-context";
import { hasAssistantOrder, hasCheckpointReceipts, receiptHash, resumedPrivately } from "./provider-persistent-history";
import { dropProxyMode, fromSubagent, hasGrantEntry, hasNativePersistent, principal, samplingProvenance, selectedRow, selectsNativePersistent } from "./provider-persistent-request";
import { hasSummarySource, matchSummary, summarySource, type SummaryReplay } from "./provider-persistent-summary";
import { denied, digest, finishTurn, foreignRoot, id, overdue, record, roots, turns, type Turn } from "./provider-persistent-turns";

type Metadata = Readonly<Record<string, unknown>>;

interface Selection {
  body: Record<string, unknown>;
  selector: unknown;
  effort: unknown;
  isPersistent: boolean;
  selected: boolean;
  name: string;
  provider?: RouteResult["provider"];
  model: string;
  source?: SessionProvenance;
  md?: Metadata;
  frame?: Metadata;
  header?: Metadata;
}

export interface ManagedRequest extends Selection {
  binding: ReturnType<typeof linkTurnBindingCheck>;
  policy?: ProviderPersistentPolicy;
  /** The limits Codex shows for this turn, which its messages must match. */
  profile?: ProviderPersistentPolicy;
  wire?: string;
  client?: Record<string, unknown>;
  key?: string;
  active?: Turn;
}

function readSelection(ctx: ResponsesRequestContext, body: Record<string, unknown>, source?: SessionProvenance): Selection | undefined {
  const { req, config, options } = ctx;
  const selector = body.model;
  const effort = record(body.reasoning) ? body.reasoning.effort : undefined;
  const isPersistent = isPersistentReasoningEffort(effort);
  const { name, provider, model } = selectedRow(config, selector);
  if (provider?.adapter === "anthropic" && hasProxyMode(body.input, true)) options.preserveAssistantOrder = true;
  if (!source && provider?.modelPersistent && !options.comboAttempt && options.policyFallbackCandidate === undefined && !options.internalDecisionCall) {
    source = samplingProvenance(ctx, body);
  }
  const md = source?.metadata;
  // A WebSocket upgrade header never describes later frames.
  const frame = !md ? requestTurnMetadata(body, req.headers, "websocket") ?? undefined : undefined;
  const header = !md && options.inboundTransport !== "websocket" ? requestTurnMetadata({}, req.headers) ?? undefined : undefined;
  const selected = [md, frame, header].some(data => data?.reasoning_effort === "persistent");
  if (!options.preserveAssistantOrder && !provider?.modelPersistent && !roots.size && !hasCheckpointReceipts()
    && !isPersistent && !selected) return;
  return { body, selector, effort, isPersistent, selected, name, provider, model, source, md, frame, header };
}

/** A running turn keeps the limits it began with. A new one gets the lower of what Codex shows and what is set now.
 * After a summary that came first, the turn begins with its first real request, which can show newer limits. */
function turnLimits(input: unknown, granted: ProviderPersistentPolicy | undefined, active: Turn | undefined, md: Metadata | undefined) {
  const begun = active?.window.preparing && md?.request_kind === "turn" ? undefined : active;
  if (begun && sameGrant(begun.policy, granted)) return { profile: begun.profile, policy: begun.policy };
  const profile = granted && shownPolicy(input, granted);
  return { profile, policy: granted && profile && lowerLimits(profile, granted) };
}

export function identifyRequest(ctx: ResponsesRequestContext, body: Record<string, unknown>, source?: SessionProvenance): ManagedRequest | Response | undefined {
  const { req, options } = ctx;
  const selection = readSelection(ctx, body, source);
  if (!selection) return;
  const { name, provider, model, md, frame, header } = selection;
  const binding = linkTurnBindingCheck(options.linkTurn, req, options.admission);
  const granted = provider && resolveProviderPersistent(provider, model, name);
  const wire = provider && persistentWire(provider, model, name);
  const client = record(body.client_metadata) ? body.client_metadata : undefined;
  const key = md && id(md.turn_id) && id(md.thread_id) ? digest([md.thread_id, md.turn_id]) : undefined;
  const active = key ? turns.get(key) : undefined;
  const { profile, policy } = turnLimits(body.input, granted, active, md);
  const started = md?.turn_started_at_unix_ms;
  const child = !active && fromSubagent(req.headers, md, client, frame, header);
  if (policy && !child && (selection.isPersistent || selection.selected) && typeof started === "number" && Date.now() >= started + policy.budgetSeconds * 1000) return overdue(ctx, policy);
  if (roots.size && [md, client, frame, header].some(data => foreignRoot(data, active ? md?.turn_id : undefined))) {
    return denied(ctx, "a child or inconsistent request cannot reuse a Persistent turn");
  }
  // Codex can hand a child our instructions without a budget. Nobody selected Persistent for it.
  if (child) {
    const started = (md ?? frame ?? header)?.turn_started_at_unix_ms;
    if (!policy || !Array.isArray(body.input) || typeof started !== "number" || budgetIndex(body.input, profile!, started, true) < 0) {
      dropProxyMode(body);
      return;
    }
  }
  if (hasGrantEntry(provider, model) && hasNativePersistent(body, record(body.reasoning) ? body.reasoning : undefined)) {
    return denied(ctx, "this model does not take OpenAI's native Persistent settings. Select Persistent in Codex");
  }
  return { ...selection, binding, policy, profile, wire, client, key, active };
}

const CHILD_FIELDS = ["x-openai-subagent", "x-codex-parent-thread-id", "parent_thread_id", "parent_turn_id", "subagent_kind", "subagent_header"];
const SHARED_FIELDS = ["thread_id", "session_id", "turn_id", "root_turn_id", "forked_from_thread_id"];

function isRootTurn({ source, md, client }: ManagedRequest, headers: Headers): boolean {
  if (!source || !md || !client || !id(md.session_id) || !id(md.thread_id) || !id(md.turn_id)) return false;
  return (md.thread_source === "user" || md.thread_source === undefined)
    && !source.parentKey && !md.parent_thread_id && !md.parent_turn_id && !md.subagent_kind && !md.subagent_header
    && md.forked_from_thread_id !== md.thread_id
    && (md.turn_trigger === undefined || isUserTrigger(md.turn_trigger) || (md.turn_trigger === "exec" && md.thread_source === "user"))
    && !headers.has("x-openai-subagent") && !headers.has("x-codex-parent-thread-id")
    && !CHILD_FIELDS.some(field => client[field] !== undefined)
    && (md.root_turn_id === undefined || md.root_turn_id === md.turn_id)
    && SHARED_FIELDS.every(field => client[field] === undefined || client[field] === md[field])
    && (!headers.has("session-id") || headers.get("session-id") === md.session_id);
}

const isManualSummary = (md: Metadata) => md.turn_trigger === undefined && md.request_kind === "compaction"
  && record(md.compaction) && md.compaction.phase === "standalone_turn" && md.compaction.trigger === "manual"
  && md.compaction.reason === "user_requested";

export function bindCaller(ctx: ResponsesRequestContext, request: ManagedRequest): string | undefined {
  const { req, options } = ctx;
  const { body, md, policy, source, binding, selector, key, active, name, model, isPersistent } = request;
  if (!md || !policy || !isRootTurn(request, req.headers)) return;
  const scoped = (metadata: Metadata) => receiptHash([
    principal(source, req.headers, metadata.thread_id),
    metadata.session_id, binding?.linkId, selector, [policy.effort, policy.completionReview, policy.maxOutputTokens], executionScope(body.input, metadata),
  ]);
  let caller = scoped(md);
  if (!active && isManualSummary(md) && !hasSummarySource(caller, isPersistent)) {
    const interactive = scoped({ ...md, turn_trigger: "user" });
    if (hasSummarySource(interactive, isPersistent)) caller = interactive;
  }
  if (binding && !binding.current()) return caller;
  const ownTurn = md.request_kind === "turn" && md.model === selector;
  if (ownTurn && (options.preserveAssistantOrder || hasAssistantOrder(caller))
    || md.request_kind === "compaction" && hasSummarySource(caller, false)) {
    options.providerHistoryCaller = caller;
    options.preserveAssistantOrder = true;
  }
  if (key && ownTurn && !options.comboAttempt && !options.policyFallbackCandidate && !options.compactionRoutingOverride) {
    options.providerSummarySource = summarySource(body, md, caller, key, name, model, isPersistent || !!options.preserveAssistantOrder);
  }
  return caller;
}

/** A withdrawn grant or a stale catalog must not turn into an unbounded ordinary turn. */
function withdrawnGrant(ctx: ResponsesRequestContext, request: ManagedRequest): Response | undefined {
  const { body, selector, provider, model, isPersistent } = request;
  if (!hasGrantEntry(provider, model) && !(hasProxyMode(body.input) && (isPersistent || !selectsNativePersistent(selector, provider, model)))) return;
  return denied(ctx, provider && isCopilotAuto(provider, model) ? COPILOT_AUTO_REFUSAL : "this exact provider and model have no eligible opt-in");
}

export function admitSelection(ctx: ResponsesRequestContext, request: ManagedRequest, caller: string | undefined):
  { policy?: ProviderPersistentPolicy; replay?: SummaryReplay } | Response | undefined {
  const { config, options, req } = ctx;
  const { body, md, key, active, policy, provider, model, name, isPersistent, selected, effort } = request;
  const unserved = !!caller && !hasSummarySource(caller, false) && !hasAssistantOrder(caller);
  const preparingSummary = !active && md?.request_kind === "compaction" && !!policy
    && (isPersistent || (!!options.preserveAssistantOrder && options.compactionRecoveryKind !== "compaction-v1" && !unserved));
  if (!active && !isPersistent && !selected && !preparingSummary) return;
  if (policy && (active || isPersistent || selected) && !effortCapAllows(config, policy.effort)) {
    if (active?.state === "tools") finishTurn(active, "failed");
    return denied(ctx, "effortCap is below this model's Persistent effort. Choose a regular effort, or change the cap and sync the catalog");
  }
  if (!active && !policy) return withdrawnGrant(ctx, request);
  const replay = preparingSummary && caller && key && md ? matchSummary(body, md, caller, key, !isPersistent, req.headers) : undefined;
  if (preparingSummary && !replay) {
    if (!isPersistent && !(request.wire === "anthropic" && resumedPrivately(caller!))) return;
    return denied(ctx, "cannot verify this summary. " + (unserved ? "Choose a regular effort for this message, or start" : "Start") + " a new thread with a readable summary");
  }
  if (!replay?.fixed || !provider || !policy) return { policy, replay };
  const fixed = { ...provider.modelPersistent![model]!, effort: effort as ProviderPersistentPolicy["effort"] };
  return { replay, policy: resolveProviderPersistent({ ...provider, modelPersistent: { [model]: fixed } }, model, name) };
}

const rerouted = (options: HandleResponsesOptions) => options.comboAttempt || options.internalDecisionCall || options.policyFallbackCandidate
  || options.compactionRoutingOverride || options.mainHardLockFallbackOverride || options.memoryModelPhase || options.visionDescribeTerminal;

export function isDirectTurn(options: HandleResponsesOptions, request: ManagedRequest, fixed: boolean, compact: boolean, remote: boolean): boolean {
  const { body, md, selector, isPersistent } = request;
  if (!isPersistent && !fixed || rerouted(options)) return false;
  if (!compact && (md?.reasoning_effort !== "persistent" || md.model !== selector || md.request_kind !== "turn")) return false;
  if (body.stream !== true || body.store === true || body.previous_response_id != null || body.background
    || body.service_tier || body.reasoning_effort !== undefined || !record(body.reasoning)
    || body.reasoning.experimental !== undefined || body.reasoning.enabled !== undefined) return false;
  return remote || Array.isArray(body.input) && !body.input.some(item => record(item) && item.type === "compaction_trigger");
}
