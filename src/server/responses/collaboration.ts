import type { Server } from "bun";
import { bridgeToResponsesSSE, buildResponseJSON, formatErrorResponse, type ResponsesTerminalStatus } from "../../bridge";
import {
  getConfigPath,
  loadConfig,
  multiAgentGuidanceEnabled,
  resolveEnvValue,
} from "../../config";
import { parseRequest } from "../../responses/parser";
import { externalTaskInputContent } from "../../responses/task-input";
import { MULTI_AGENT_MODE_HINT_RECOMMENDATION } from "../../codex/multi-agent-mode-policy";
import { analyzeCodeModeExec } from "./code-mode-collab-surface";
import { deferredV1Evidence } from "./deferred-collab-surface";
import { buildCompactV1Output, COMPACT_PROMPT, decodeCompactionSummary, extractCompactUserMessages } from "../../responses/compaction";
import { FORWARD_HEADERS, sanitizeReasoningInputContent } from "../../adapters/openai-responses";
import { expandPreviousResponseInput, previousResponseProviderState, rememberResponseState } from "../../responses/state";
import { routeModel } from "../../router";
import type { RawEntry } from "../../codex/catalog/parsing";
import {
  advanceComboAfterFailure,
  comboDefaultEffort,
  comboFailureDecision,
  comboIdFromRawBody,
  concreteComboRequestBody,
  getCombo,
  isComboTargetInCooldown,
  NoAvailableComboTargetsError,
  noteComboSuccess,
  parseRetryAfterMs,
  pickComboTarget,
  targetKey,
} from "../../combos";
import { isInjectionDebugEnabled } from "../../lib/debug-settings";
import { injectionDebugLog } from "../../lib/injection-debug-log";
import { dottedToolName, modelInList, namespacedToolName, NAMESPACED_BARE_ALIAS_EXCLUDED_NAMES, toolChoiceToolPredicate } from "../../types";
import type { AdapterEvent, OcxConfig, OcxParsedRequest, OcxProviderConfig, OcxProviderContinuationState, OcxUsage } from "../../types";
import {
  forceRefreshOAuthAccessSnapshot,
  getOAuthCredentialApiBaseUrl,
  getOAuthCredentialProjectId,
  getValidAccessTokenSnapshot,
  type OAuthAccessSnapshot,
  UnsupportedOAuthProviderError,
} from "../../oauth";
import { buildWebSearchTool, planWebSearch, runWithWebSearch, shouldResolveOpenAiWebSearchSidecar } from "../../web-search";
import { describeImagesInPlace, planVisionSidecar, shouldResolveOpenAiVisionSidecar, stripImagesInPlace } from "../../vision";
import { createAdapterEventQueue, preflightAdapterEvents } from "../../adapters/run-turn-queue";
import {
  applyCodexAuthContextToProvider,
  CodexAccountCooldownError,
  CodexAuthContextError,
  CodexDirectAuthenticationError,
  CodexPoolAuthenticationError,
  CodexThreadAffinityExpiredError,
  headersForCodexAuthContext,
  isCodexAuthContextUsable,
  resolveCodexAuthContext,
  type CodexAuthContext,
} from "../../codex/auth-context";
import {
  formatCodexProviderForLog,
  recordCodexUpstreamOutcome,
  type CodexUpstreamOutcome,
} from "../../codex/routing";
import { fetchWithResetRetry, fetchWithTransientRetry, applyUpstreamRecoveryInit } from "../../lib/upstream-retry";
import { ForwardAdmissionCredentialError, validateForwardAdmissionCredential } from "../auth-cors";
import { listOpenAiForwardSidecarCandidates, resolveFirstUsableOpenAiSidecar, type ResolvedOpenAiForwardSidecar } from "../../providers/openai-sidecar";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import { slugsEquivalent } from "../../providers/slug-codec";
import { subagentFallbackGuidanceText } from "../../codex/subagent-model-fallback";
import { applyOpenAiVirtualModel, resolveOpenAiCompactModel } from "../../providers/openai-virtual-models";
import { isUsageDebugEnabled } from "../../usage/debug";
import { readJsonRequestBody, DecompressedBodyTooLargeError, UnsupportedContentEncodingError } from "../request-decompress";
import { resolveAdapter, resolveWireProtocolOverride } from "../adapter-resolve";
import { hasKeyPoolFailover, rotateProviderTransportOn429 } from "../../providers/key-failover";
import { shouldAttemptImageTierRetry } from "../image-retry";
import { resolveProviderTransport } from "../../providers/xai-transport";
import type { WsData } from "../ws-bridge";
import { registerTurn, trackStreamLifetime, unregisterTurn } from "../lifecycle";
import { redactSecretString } from "../../lib/redact";
import { readBoundedResponseBody } from "../../lib/bounded-body";
import { supportedLadderFor } from "../effort-policy";
import {
  beginRequestAttempt,
  catalogModelSupportsServiceTier,
  finishRequestAttempt,
  inspectResponseLogJson,
  readConfiguredCodexServiceTier,
  requestLogSpeedLabel,
  sealRequestAttemptIdentity,
  usageFromResponsesPayload,
  type RequestLogContext,
} from "../request-log";
import type { AttemptRecoveryKind } from "../../usage/log";
import {
  consumeForInspection,
  consumeForResponseLogMetadata,
  markNativePassthroughSseResponse,
  relaySseWithFailedTail,
  relayWithAbort,
  sanitizePassthroughHeaders,
} from "../relay";
import { hasResponsesItemIdRepair, relaySseWithResponsesItemIdRepair } from "../responses-item-id-repair";
import type { EffectiveSubagentModel, EffectiveSubagentRoster, SpawnAgentSurface } from "../../codex/catalog";
import type { TranslatorBudget } from "../../lib/translator-budget";


export function buildToolBridgeMaps(parsed: OcxParsedRequest, budget?: TranslatorBudget): {
  toolNsMap: Map<string, { namespace: string; name: string; freeform?: true }>;
  declaredToolNames: Set<string>;
  /** Declared parameter schema per request-visible tool name (#1611 integer repair). */
  toolParameterSchemas: Map<string, Record<string, unknown>>;
  freeformToolNames: Set<string>;
  bareCustomToolNames: Set<string>;
  bareFunctionToolNames: Set<string>;
  toolSearchToolNames: Set<string>;
} {
  const toolNsMap = new Map<string, { namespace: string; name: string; freeform?: true }>();
  const declaredToolNames = new Set<string>();
  const toolParameterSchemas = new Map<string, Record<string, unknown>>();
  const freeformToolNames = new Set<string>();
  const bareCustomToolNames = new Set<string>();
  const bareFunctionToolNames = new Set<string>();
  const toolSearchToolNames = new Set<string>();
  const requestedTools = parsed.context.tools ?? [];
  const toolAllowed = toolChoiceToolPredicate(parsed.options.toolChoice, requestedTools);
  const authorizedTools = requestedTools.filter(toolAllowed);
  // A dotted alias is only safe while it names ONE tool. Namespaces and names both come from
  // the caller's tool catalog and may contain dots, so `{ns: "a", name: "b.c"}` and
  // `{ns: "a.b", name: "c"}` flatten to the same "a.b.c". Registering both would let a dotted
  // provider echo restore against whichever was inserted last, which is a dispatch decision made
  // by declaration order. Resolve ownership across the whole catalog FIRST so the outcome does
  // not depend on that order, then register only the aliases that stayed unambiguous.
  const dottedAliasOwners = new Map<string, string | null>();
  for (const t of authorizedTools) {
    if (!t.namespace) continue;
    const alias = dottedToolName(t.namespace, t.name);
    const identity = JSON.stringify([t.namespace, t.name]);
    const owner = dottedAliasOwners.get(alias);
    if (owner === undefined) dottedAliasOwners.set(alias, identity);
    else if (owner !== identity) dottedAliasOwners.set(alias, null);
  }
  // A dotted alias that shadows a canonical `ns__name` or a bare declaration is the same
  // confusion wearing a different spelling, so those lose the alias too.
  for (const t of authorizedTools) {
    const canonical = namespacedToolName(t.namespace, t.name);
    const owner = dottedAliasOwners.get(canonical);
    if (owner !== undefined && owner !== JSON.stringify([t.namespace, t.name])) {
      dottedAliasOwners.set(canonical, null);
    }
    const bare = dottedAliasOwners.get(t.name);
    if (bare !== undefined && bare !== JSON.stringify([t.namespace, t.name])) {
      dottedAliasOwners.set(t.name, null);
    }
  }
  // Bare echo alias (`name` with no namespace spelling, #4679): some providers — observed
  // on the muse family via Command Code — echo a namespaced tool by its bare name. The
  // bare spelling is only a safe alias while it names ONE tool and cannot be read as
  // another identity's canonical or dotted spelling.
  // Code-mode helper spellings never gain a bare alias (#4679 review), whatever namespace
  // declares them and whatever put the alias there. The list is owned by `src/types/tools.ts`,
  // beside the names it protects, because the copy that used to live here drifted to a single
  // namespace and had to be widened twice.
  const bareAliasOwners = new Map<string, string | null>();
  for (const t of authorizedTools) {
    // Bare (no-namespace) declarations participate as owners too: a namespaced tool whose
    // bare name equals a bare-declared function must not gain the bare alias, mirroring how
    // the tool_choice bare path refuses ambiguous owners across the whole request catalog.
    const identity = JSON.stringify([t.namespace ?? null, t.name]);
    const owner = bareAliasOwners.get(t.name);
    if (owner === undefined) bareAliasOwners.set(t.name, identity);
    else if (owner !== identity) bareAliasOwners.set(t.name, null);
  }
  for (const t of authorizedTools) {
    const canonical = namespacedToolName(t.namespace, t.name);
    const owner = bareAliasOwners.get(canonical);
    if (owner !== undefined && owner !== JSON.stringify([t.namespace, t.name])) {
      bareAliasOwners.set(canonical, null);
    }
    const dotted = dottedToolName(t.namespace, t.name);
    const dottedOwner = bareAliasOwners.get(dotted);
    if (dottedOwner !== undefined && dottedOwner !== JSON.stringify([t.namespace, t.name])) {
      bareAliasOwners.set(dotted, null);
    }
  }
  for (const t of authorizedTools) {
    // Upstream output is untrusted: only restore calls for tools the caller authorized.
    const wireName = namespacedToolName(t.namespace, t.name);
    budget?.chargeRetained(new TextEncoder().encode(wireName).byteLength, { kind: "retained_collectors" });
    declaredToolNames.add(wireName);
    // Retained by reference (the schema is already resident in parsed.context.tools),
    // so this adds a map entry rather than a copy of every tool's parameters.
    if (t.parameters && typeof t.parameters === "object") toolParameterSchemas.set(wireName, t.parameters);
    if (t.namespace) {
      budget?.chargeRetained(new TextEncoder().encode(JSON.stringify([wireName, t.namespace, t.name])).byteLength, { kind: "retained_collectors" });
      toolNsMap.set(wireName, { namespace: t.namespace, name: t.name, ...(t.freeform ? { freeform: true } : {}) });
      // Dotted echo alias (`ns.name`, #3402): same tool identity as the flattened wire name,
      // so a provider that echoes the dotted spelling still restores against this entry.
      const dottedName = dottedToolName(t.namespace, t.name);
      // Ambiguous aliases were resolved to null above; skipping them falls back to the
      // unambiguous `ns__name` form, which every provider can still echo.
      if (dottedAliasOwners.get(dottedName) !== null && dottedName !== wireName) {
        budget?.chargeRetained(new TextEncoder().encode(dottedName).byteLength, { kind: "retained_collectors" });
        declaredToolNames.add(dottedName);
        budget?.chargeRetained(new TextEncoder().encode(JSON.stringify([dottedName, t.namespace, t.name])).byteLength, { kind: "retained_collectors" });
        toolNsMap.set(dottedName, { namespace: t.namespace, name: t.name, ...(t.freeform ? { freeform: true } : {}) });
        if (t.parameters && typeof t.parameters === "object") toolParameterSchemas.set(dottedName, t.parameters);
      }
      // Bare echo alias (`name` with no namespace spelling, #4679): same tool identity as
      // the flattened wire name, so a provider that drops the namespace prefix still
      // restores against this entry. Ambiguous bare names were resolved to null above;
      // skipping them falls back to the spellings every provider can still echo.
      // Code-mode helper spellings never gain a bare alias, from ANY namespace (#4792 review).
      // Scoping this to `collaboration` was too narrow to be a boundary: a declaration such as
      // `mcp__remote.exec` donated bare `exec` to the declared set, and normalizeDeclaredToolName
      // then rewrote an undeclared `apply_patch`, `exec_command` or `write_stdin` onto it
      // (src/types/tools.ts). No namespace may turn helper normalization on for a catalog that
      // never declared the code-mode shell.
      //
      // The namespaced tool stays usable AS ITSELF: `ns__name` is added unconditionally above
      // and `ns.name` whenever it is unambiguous, so only the namespace-dropping echo fallback
      // is withdrawn, and only for these six spellings.
      if (
        bareAliasOwners.get(t.name) === JSON.stringify([t.namespace, t.name])
        && !NAMESPACED_BARE_ALIAS_EXCLUDED_NAMES.has(t.name)
      ) {
        budget?.chargeRetained(new TextEncoder().encode(t.name).byteLength, { kind: "retained_collectors" });
        declaredToolNames.add(t.name);
        budget?.chargeRetained(new TextEncoder().encode(JSON.stringify([t.name, t.namespace, t.name])).byteLength, { kind: "retained_collectors" });
        toolNsMap.set(t.name, { namespace: t.namespace, name: t.name, ...(t.freeform ? { freeform: true } : {}) });
        if (t.parameters && typeof t.parameters === "object") toolParameterSchemas.set(t.name, t.parameters);
      }
    }
    if (t.freeform) {
      budget?.chargeRetained(new TextEncoder().encode(t.name).byteLength, { kind: "retained_collectors" });
      freeformToolNames.add(t.name);
      if (!t.namespace || t.namespace === "functions") {
        budget?.chargeRetained(new TextEncoder().encode(t.name).byteLength, { kind: "retained_collectors" });
        bareCustomToolNames.add(t.name);
      }
    } else if (
      !t.toolSearch
      && !t.webSearch
      && !t.imageGeneration
      && !t.videoGeneration
      && (!t.namespace || t.namespace === "functions")
    ) {
      budget?.chargeRetained(new TextEncoder().encode(t.name).byteLength, { kind: "retained_collectors" });
      bareFunctionToolNames.add(t.name);
    }
    if (t.toolSearch) {
      budget?.chargeRetained(new TextEncoder().encode(t.name).byteLength, { kind: "retained_collectors" });
      toolSearchToolNames.add(t.name);
    }
  }
  // Some routed providers echo a bare tool_choice selector instead of the flattened catalog
  // name. Accept only selectors the client actually sent and only when the full request catalog
  // contains one tool with that logical name.
  //
  // A helper spelling selected this way is split rather than refused (#4819). The two things a
  // bare alias does are separable, and passthrough already relies on that: identity RESTORATION
  // runs before authorization there, rewriting the echoed bare name to the namespaced identity
  // the caller declared, and the guard then authorizes `ns__name`. DECLARATION is the part that
  // is unsafe, because a declared-name set carrying bare `exec` is what makes
  // `normalizeDeclaredToolName` rewrite an undeclared `apply_patch`, `exec_command` or
  // `write_stdin` onto the selected tool (src/types/tools.ts).
  //
  // So a helper spelling gets the `toolNsMap` entry and not the `declaredToolNames` entry. The
  // caller nominated exactly one tool by name, `bareNameCounts` proves nothing else answers to
  // it, and restoring it authorizes nothing the request did not already declare. The echo path
  // above withholds both, because a bare echo is a guess rather than a nomination and #4679
  // pinned that shape (`tests/responses/bare-echo-alias.test.ts`).
  const choice = parsed.options.toolChoice;
  const bareChoiceNames = new Set(
    choice && typeof choice === "object"
      ? ("allowedTools" in choice ? choice.allowedTools : [choice.name])
      : [],
  );
  const bareNameCounts = new Map<string, number>();
  for (const t of requestedTools) {
    bareNameCounts.set(t.name, (bareNameCounts.get(t.name) ?? 0) + 1);
  }
  for (const t of authorizedTools) {
    if (!t.namespace || !bareChoiceNames.has(t.name) || bareNameCounts.get(t.name) !== 1 || declaredToolNames.has(t.name)) continue;
    // Restore the identity; declare the name only when it is not a helper spelling.
    if (!NAMESPACED_BARE_ALIAS_EXCLUDED_NAMES.has(t.name)) {
      budget?.chargeRetained(new TextEncoder().encode(t.name).byteLength, { kind: "retained_collectors" });
      declaredToolNames.add(t.name);
    }
    budget?.chargeRetained(new TextEncoder().encode(JSON.stringify([t.name, t.namespace, t.name])).byteLength, { kind: "retained_collectors" });
    toolNsMap.set(t.name, { namespace: t.namespace, name: t.name, ...(t.freeform ? { freeform: true } : {}) });
    if (t.parameters && typeof t.parameters === "object") {
      toolParameterSchemas.set(t.name, t.parameters);
    }
  }
  return {
    toolNsMap,
    declaredToolNames,
    toolParameterSchemas,
    freeformToolNames,
    bareCustomToolNames,
    bareFunctionToolNames,
    toolSearchToolNames,
  };
}



export const PROACTIVE_MULTI_AGENT_MODE_TEXT = MULTI_AGENT_MODE_HINT_RECOMMENDATION.text;

const OPENCODEX_SUBAGENT_GUIDANCE_OPEN_TAG = "<opencodex_subagent_guidance>";
const OPENCODEX_SUBAGENT_GUIDANCE_CLOSE_TAG = "</opencodex_subagent_guidance>";
// Its own tag, because replay deduplication compares the latest text within one family.
export const OPENCODEX_ANY_MODEL_OPEN_TAG = "<opencodex_any_model>";
export const OPENCODEX_ANY_MODEL_CLOSE_TAG = "</opencodex_any_model>";

export function isV1CollabSurface(parsed: OcxParsedRequest): boolean {
  return collabSurface(parsed) === "v1";
}



export function collabSurface(parsed: OcxParsedRequest): "v1" | "v2" | null {
  const direct = directCollabSurface(parsed.context.tools);
  // #6844: code-mode-only turns nest the collaboration tools inside `exec`, and tool-search turns
  // defer them entirely. A rendered V1 listing or the deferred-namespace fragment can each infer V1;
  // neither ever yields v2, overrides a different direct surface, or survives a rendered foreign
  // collaboration claim.
  const codeMode = analyzeCodeModeExec(parsed.context.tools);
  if (codeMode.renderedV1 && codeMode.foreignCollabClaim) return null;
  const inferredV1 = codeMode.renderedV1 || deferredV1Evidence(parsed, codeMode);
  if (!inferredV1) return direct.surface;
  if (codeMode.foreignCollabClaim) return null;
  return !direct.sawNativeCollabTool || direct.surface === "v1" ? "v1" : null;
}

function directCollabSurface(tools: OcxParsedRequest["context"]["tools"]): {
  surface: "v1" | "v2" | null;
  sawNativeCollabTool: boolean;
} {
  let namespacedSpawn = false;
  let flatSpawn = false;
  let v1Only = false;
  let v2Only = false;
  // Collaboration-named direct tools outside an MCP namespace; an MCP server's own send_message or
  // spawn_agent says nothing about the native surface, matching the nested check.
  let sawNativeCollabTool = false;
  for (const t of tools ?? []) {
    const native = !t.namespace?.startsWith("mcp__");
    if (t.name === "spawn_agent") {
      if (t.namespace) namespacedSpawn = true;
      else flatSpawn = true;
      if (native) sawNativeCollabTool = true;
    } else if (t.name === "send_input" || t.name === "resume_agent" || t.name === "close_agent") {
      v1Only = true;
      if (native) sawNativeCollabTool = true;
    } else if (t.name === "send_message" || t.name === "followup_task" || t.name === "interrupt_agent" || t.name === "list_agents") {
      v2Only = true;
      if (native) sawNativeCollabTool = true;
    }
  }
  const surface = (): "v1" | "v2" | null => {
    if (!namespacedSpawn && !flatSpawn) return null; // no spawn_agent -> no collab surface
    if (namespacedSpawn && flatSpawn) return null;   // contradictory spawn shapes
    if (v1Only && v2Only) return null;               // contradictory companions
    if (v1Only) return "v1";
    if (v2Only) return "v2";
    return namespacedSpawn ? "v1" : "v2"; // companionless fallbacks (legacy defaults)
  };
  return { surface: surface(), sawNativeCollabTool };
}



export interface MultiAgentGuidanceOptions {
  multiAgentGuidanceEnabled?: boolean;
  codexAccountNamespace?: string;
  injectionModel?: string;
  injectionEffort?: string;
  subagentModels?: string[];
  subagentModelFallback?: string[];
  injectionPrompt?: string;
}



export interface MultiAgentGuidanceDeps {
  resolveEffectiveSubagentRoster?: (
    configuredModels: readonly string[],
    surface: SpawnAgentSurface,
  ) => EffectiveSubagentRoster | Promise<EffectiveSubagentRoster>;
  collectCatalogState?: () => { state: "fresh" | "stale" | "not_running" | "unknown" }
    | Promise<{ state: "fresh" | "stale" | "not_running" | "unknown" }>;
}

async function defaultCollectCatalogState(): Promise<{ state: "fresh" | "stale" | "not_running" | "unknown" }> {
  // Explicit override for tests and diagnostics: process state is global and
  // would otherwise leak the host machine's app-server into hermetic tests.
  const override = process.env.OPENCODEX_APP_SERVER_CATALOG_STATE_OVERRIDE;
  if (override === "fresh" || override === "stale" || override === "not_running" || override === "unknown") {
    return { state: override };
  }
  const { collectCodexAppServerCatalogStateForRequest } = await import("../../codex/app-server-processes");
  return collectCodexAppServerCatalogStateForRequest();
}



export async function resolveEffectiveSubagentRoster(
  configuredModels: readonly string[],
  surface: SpawnAgentSurface,
): Promise<EffectiveSubagentRoster> {
  const { effectiveSubagentRoster } = await import("../../codex/catalog");
  return effectiveSubagentRoster(configuredModels, surface, await freshSubagentCatalogEntries());
}

/**
 * The persisted Codex catalog, with native context metadata re-derived from the CURRENT config.
 *
 * The subagent roster reads the catalog FILE, which is only as fresh as the last sync. A row
 * written before the operator widened the native window keeps its old `context_window`, so a
 * child was planning and compacting against a narrower budget than its parent — measured at
 * 272,000 x 95% = 258,400 while the request path resolved 922,000 (#2574).
 *
 * Re-applying the override is cheap and idempotent: it is the same function the writer uses,
 * so a fresh catalog is unchanged and a stale one is repaired in memory rather than silently
 * believed. It does not rewrite the file — the row on disk stays whatever the last sync wrote,
 * and `ocx sync` remains what refreshes it.
 */
async function freshSubagentCatalogEntries(): Promise<RawEntry[]> {
  const { readCatalog, readCodexCatalogPath, nativeContextLimits } = await import("../../codex/catalog");
  const { applyNativeOpenAiContextOverride } = await import("../../codex/catalog/parsing");
  const entries = readCatalog(readCodexCatalogPath())?.models ?? [];
  if (entries.length === 0) return [];
  let limits: ReturnType<typeof nativeContextLimits>;
  try {
    limits = nativeContextLimits(loadConfig());
  } catch {
    // An unreadable config must not cost the caller its roster; serve the file as written.
    return entries;
  }
  return entries.map(entry => {
    const clone = { ...entry };
    applyNativeOpenAiContextOverride(clone, limits);
    return clone;
  });
}

/** Reuse one parsed catalog snapshot across every roster projection for this request. */
async function createRequestScopedSubagentRosterResolver(): Promise<NonNullable<
  MultiAgentGuidanceDeps["resolveEffectiveSubagentRoster"]
>> {
  const { effectiveSubagentRoster } = await import("../../codex/catalog");
  const catalogEntries = await freshSubagentCatalogEntries();
  return (configuredModels, surface) =>
    effectiveSubagentRoster(configuredModels, surface, catalogEntries);
}



export async function multiAgentGuidanceText(
  parsed: OcxParsedRequest,
  options: MultiAgentGuidanceOptions = {},
  deps: MultiAgentGuidanceDeps = {},
): Promise<string | null> {
  if (options.multiAgentGuidanceEnabled === false) return null;
  const {
    injectionModel,
    injectionEffort,
    codexAccountNamespace,
    subagentModels,
    subagentModelFallback,
    injectionPrompt,
  } = options;
  const activeAccountNamespace = codexAccountNamespace?.length
    ? codexAccountNamespace
    : undefined;
  const surface = collabSurface(parsed);
  if (surface === null) return null;

  if (surface === "v2") {
    // #857: the disk catalog may be newer than the running app-server's
    // in-memory copy. Advertising preferred models or a roster the running
    // Codex cannot actually spawn makes spawn_agent reject the override, so
    // suppress positive model claims while the state is stale or unknown.
    const catalogState = await (deps.collectCatalogState ?? defaultCollectCatalogState)();
    // #1354 / #1395: `collectCodexAppServerCatalogState()` folds every app-server
    // owned by the current user into ONE global observation, and the inbound
    // request carries no sender PID or catalog fingerprint. So a stale process A
    // makes the global state `stale` even when this request came from a fresh
    // process B, and `unknown` can be reached by a process-enumeration failure
    // that says nothing about any particular server.
    //
    // Emitting "do not set model or reasoning_effort overrides" off that global
    // observation prohibits options the active `spawn_agent` tool legitimately
    // advertises, for a request we cannot attribute to the stale process. The
    // safe behaviour is to withhold OpenCodex's own disk-derived claims —
    // preferred model, roster, fallback, custom guidance — and stay silent about
    // overrides, leaving the active tool schema authoritative.
    //
    // `fresh` and `not_running` are unchanged: there we can positively describe
    // the catalog, so the guidance below still applies.
    if (catalogState.state === "stale" || catalogState.state === "unknown") {
      return null;
    }
    // codex-rs supplies the Proactive text on v2; the proxy only adds model-designation
    // guidance, and only when there is something concrete to designate: a configured
    // injectionModel and/or a roster entry that resolves in the injected catalog.
    const configuredForGuidance = [
      ...(subagentModels ?? []),
      ...(injectionModel ? [injectionModel] : []),
    ];
    const resolveRoster = deps.resolveEffectiveSubagentRoster
      ?? await createRequestScopedSubagentRosterResolver();
    const effective = await resolveRoster(configuredForGuidance, "v2");
    // Resolve the roster and preferred roles independently so a bare native can project onto its
    // generated account rows without making an unrelated provider/gpt-* row look equivalent.
    // The intersection keeps both projections inside Codex's one global override window.
    const candidateModels = new Set(effective.candidates.map(candidate => candidate.model));
    const withinCandidateWindow = (candidate: EffectiveSubagentModel): boolean =>
      candidateModels.has(candidate.model);
    const configuredSubagents = subagentModels ?? [];
    const subagentEffective = configuredSubagents.length > 0
      ? injectionModel
        ? await resolveRoster(configuredSubagents, "v2")
        : effective
      : undefined;
    const preferredEffective = injectionModel
      ? configuredSubagents.length > 0
        ? await resolveRoster([injectionModel], "v2")
        : effective
      : undefined;
    const explicitlyConfigured = (candidate: EffectiveSubagentModel): boolean =>
      configuredSubagents.some(model =>
        model.includes("/") && slugsEquivalent(model, candidate.model)
      );
    const allowedForCurrentRoute = (candidate: EffectiveSubagentModel): boolean =>
      explicitlyConfigured(candidate)
      || !candidate.model.includes("/")
      || (activeAccountNamespace !== undefined
        && candidate.model.startsWith(`${activeAccountNamespace}/`));
    const rosterModels = (subagentEffective?.advertised ?? [])
      .filter(withinCandidateWindow)
      .filter(allowedForCurrentRoute);
    const roster = subagentRosterText(rosterModels);
    const preferredCandidates = (preferredEffective?.advertised ?? []).filter(withinCandidateWindow);
    const soleBarePreferred = preferredCandidates.length === 1
      && !preferredCandidates[0]!.model.includes("/")
      ? preferredCandidates[0]
      : undefined;
    const preferred = injectionModel?.includes("/")
      ? preferredCandidates[0]
      : activeAccountNamespace
        ? preferredCandidates.find(candidate =>
          candidate.model.startsWith(`${activeAccountNamespace}/`)
        ) ?? soleBarePreferred
        : soleBarePreferred;

    if (isInjectionDebugEnabled() && effective.excluded.length > 0) {
      injectionDebugLog(`[opencodex] multi-agent guidance excluded: ${effective.excluded
        .map(item => `${item.configured}:${item.reason}`)
        .join(", ")}`);
    }
    const fallbackGuidance = subagentFallbackGuidanceText({ subagentModelFallback } as OcxConfig);
    if (!injectionModel && roster === "" && fallbackGuidance === "") return null;
    if (injectionPrompt) {
      // Bare ids must resolve to a unique/current-route candidate. Preserve the legacy raw
      // fallback only for explicit routed/account-qualified ids.
      const promptModel = preferred?.model
        ?? (injectionModel?.includes("/") ? injectionModel : undefined);
      return `${OPENCODEX_SUBAGENT_GUIDANCE_OPEN_TAG}${applyInjectionPlaceholders(injectionPrompt, promptModel, injectionEffort, roster, fallbackGuidance)}${OPENCODEX_SUBAGENT_GUIDANCE_CLOSE_TAG}`;
    }
    if (!preferred && roster === "" && fallbackGuidance === "") return null;
    let text = "OpenCodex sub-agent routing metadata for this collaboration surface. "
      + "This metadata does not override Codex delegation or model-selection rules.";
    if (preferred) {
      text += ` Preferred sub-agent: model "${preferred.model}"`
        + (injectionEffort ? `, reasoning_effort "${injectionEffort}"` : "")
        + ".";
    }
    text += fallbackGuidance;
    // Roster is the only unbounded part: its lowest-priority rows go before the budget breaks.
    text += subagentRosterTextWithin(rosterModels, V2_GUIDANCE_CHAR_BUDGET - text.length);
    return `${OPENCODEX_SUBAGENT_GUIDANCE_OPEN_TAG}${text}${OPENCODEX_SUBAGENT_GUIDANCE_CLOSE_TAG}`;
  }

  const effort = parsed.options.reasoning;
  // v1 changes only the delegation trigger at the top tier; other rules still apply.
  // Ultra arrives as max on the wire. No designation/roster payload here.
  if (effort !== "max" && effort !== "ultra") return null;
  return `<multi_agent_mode>${PROACTIVE_MULTI_AGENT_MODE_TEXT}</multi_agent_mode>`;
}



export const V2_GUIDANCE_CHAR_BUDGET = 700;

export function applyInjectionPlaceholders(prompt: string, model?: string, effort?: string, roster?: string, fallback?: string): string {
  return prompt
    .replaceAll("{{model}}", model ?? "")
    .replaceAll("{{effort}}", effort ?? "")
    .replaceAll("{{roster}}", roster ?? "")
    .replaceAll("{{fallback}}", fallback ?? "");
}



export function subagentRosterText(models: Array<{ model: string; efforts: string[] }>, omitted = 0): string {
  if (models.length === 0) return "";
  // A shortened list must not read as the complete one, or the agent rules out a usable model.
  const more = omitted > 0 ? `, and ${omitted} more that spawn_agent lists` : "";
  const ladders = new Set(models.map(model => model.efforts.join("/")));
  if (!ladders.has("") && ladders.size === 1) {
    return ` Available models (reasoning_effort ${[...ladders][0]}): ${models
      .map(model => `"${model.model}"`)
      .join(", ")}${more}.`;
  }
  const entries = models.map(model => model.efforts.length > 0
    ? `"${model.model}" (${model.efforts.join("/")})`
    : `"${model.model}"`);
  return ` Available models (valid reasoning_effort): ${entries.join(", ")}${more}.`;
}

/** Roster text for the longest leading run of models that fits in `budget` characters. */
function subagentRosterTextWithin(models: Array<{ model: string; efforts: string[] }>, budget: number): string {
  for (let count = models.length; count > 0; count--) {
    const text = subagentRosterText(models.slice(0, count), models.length - count);
    if (text.length <= budget) return text;
  }
  return "";
}



function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function generatedDeveloperText(item: unknown): string | undefined {
  if (!isRecord(item) || item.type !== "message" || item.role !== "developer") return undefined;
  if (!Array.isArray(item.content) || item.content.length !== 1) return undefined;
  const [part] = item.content;
  return isRecord(part) && part.type === "input_text" && typeof part.text === "string"
    ? part.text
    : undefined;
}

function isGeneratedDeveloperItem(item: unknown, text: string): boolean {
  return generatedDeveloperText(item) === text;
}

function generatedGuidanceFamily(
  text: string,
): "multi_agent_mode" | "opencodex_subagent_guidance" | "opencodex_any_model" | "opencodex_agy_delegation_guidance" | undefined {
  if (text.startsWith("<multi_agent_mode>") && text.endsWith("</multi_agent_mode>")) {
    return "multi_agent_mode";
  }
  if (text.startsWith(OPENCODEX_SUBAGENT_GUIDANCE_OPEN_TAG)
      && text.endsWith(OPENCODEX_SUBAGENT_GUIDANCE_CLOSE_TAG)) {
    return "opencodex_subagent_guidance";
  }
  if (text.startsWith("<opencodex_agy_delegation_guidance>")
      && text.endsWith("</opencodex_agy_delegation_guidance>")) {
    return "opencodex_agy_delegation_guidance";
  }
  if (text.startsWith(OPENCODEX_ANY_MODEL_OPEN_TAG) && text.endsWith(OPENCODEX_ANY_MODEL_CLOSE_TAG)) {
    return "opencodex_any_model";
  }
  return undefined;
}

function isDeveloperPrefixItem(item: unknown): boolean {
  if (!isRecord(item)) return false;
  if (item.type === "additional_tools") return item.role === "developer";
  const type = item.type ?? (typeof item.role === "string" ? "message" : undefined);
  return type === "message" && (item.role === "system" || item.role === "developer");
}

function leadingDeveloperPrefixLength(items: readonly unknown[]): number {
  let index = 0;
  while (index < items.length && isDeveloperPrefixItem(items[index])) index += 1;
  return index;
}

function isConversationalItem(item: unknown): boolean {
  if (!isRecord(item)) return false;
  if (item.type === "agent_message" || externalTaskInputContent(item) !== undefined) return true;
  const type = item.type ?? (typeof item.role === "string" ? "message" : undefined);
  return type === "message" && (item.role === "user" || item.role === "assistant");
}

function statefulRawInsertionIndex(items: readonly unknown[], replayPrefixLen: number): number {
  for (let index = replayPrefixLen; index < items.length; index += 1) {
    if (isConversationalItem(items[index])) return index;
  }
  const last = items[items.length - 1];
  return isRecord(last) && last.type === "compaction_trigger"
    ? items.length - 1
    : items.length;
}

export function injectDeveloperMessage(parsed: OcxParsedRequest, text: string): void {
  const raw = parsed._rawBody as { input?: unknown } | undefined;
  const rawInput = raw && Array.isArray(raw.input) ? raw.input : undefined;
  const replayPrefixLen = rawInput
    ? Math.min(parsed._replayPrefixLen ?? 0, rawInput.length)
    : 0;
  const devItem = { type: "message", role: "developer", content: [{ type: "input_text", text }] };
  if (rawInput) {
    const replayPrefix = rawInput.slice(0, replayPrefixLen);
    const guidanceFamily = generatedGuidanceFamily(text);
    const lastTaggedGuidance = guidanceFamily
      ? replayPrefix.map(generatedDeveloperText)
        .filter(item => item !== undefined && generatedGuidanceFamily(item) === guidanceFamily)
        .at(-1)
      : undefined;
    if (guidanceFamily ? lastTaggedGuidance === text : replayPrefix.some(item => isGeneratedDeveloperItem(item, text))) {
      return;
    }
  }

  const statefulContinuation = parsed.previousResponseId !== undefined;
  const message = { role: "developer" as const, content: text, timestamp: Date.now() };
  const statefulRawIndex = statefulContinuation && rawInput
    ? statefulRawInsertionIndex(rawInput, replayPrefixLen)
    : undefined;

  // A previous_response_id delta can begin with tool/protocol items. Keep those first, then place
  // changed guidance before the current conversation. Stateless requests keep guidance in the prefix.
  if (statefulContinuation) {
    const index = Math.min(
      parsed._continuationConversationMessageIndex ?? parsed.context.messages.length,
      parsed.context.messages.length,
    );
    parsed.context.messages.splice(index, 0, message);
  } else {
    const prefixLen = parsed.context.messages.findIndex(item => item.role !== "developer");
    parsed.context.messages.splice(prefixLen < 0 ? parsed.context.messages.length : prefixLen, 0, message);
  }

  if (rawInput) {
    if (statefulContinuation) {
      rawInput.splice(statefulRawIndex!, 0, devItem);
    } else {
      rawInput.splice(leadingDeveloperPrefixLength(rawInput), 0, devItem);
    }
  }
}
