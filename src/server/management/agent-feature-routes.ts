import { assertPersistedConfigNotNewer } from "../../config/persisted-mutation";
import { assertClientWritesAllowed, ClientWritersDisabledError, clientWriteRefusal } from "../../features/kill-switches";
import { dirname } from "node:path";
import { beginCodexCliSelectionParentWriteAsync, withCodexCliSelectionParentWriteAsync,
  CodexCliSelectionMutationBusyError, type CodexCliSelectionAsyncParentWrite } from "../../codex/cli-update-selection-gate";
import { codexHomeIsAbsent } from "../../codex/codex-home-owner";
import type { LockHandle } from "../../codex/config-write-lock";
import { MULTI_AGENT_MODE_HINT_RECOMMENDATION } from "../../codex/multi-agent-mode-policy";
import { prepareCodexHome } from "../../codex/prepared-home";
import {
  deleteConfigTopLevelKey,
  saveConfigPreservingClaudeCode,
} from "../../config";
import { getConfigDir as configRoot, withConfigDirHardeningSettled as settleConfigRoot } from "../../config/paths";
import {
  MULTI_AGENT_MODE_BY_MODEL_LIMIT,
  MULTI_AGENT_SURFACE_ADVISORY_VERSION,
  isPlaintextV2AgentMessagesEnabled,
  mergeMultiAgentModeByModel,
  multiAgentModeByModelPatchProblem,
  multiAgentPinsAllV2,
  multiAgentPinsSelectV2,
  multiAgentSurfaceAdvisory,
  resolveMultiAgentMode,
  resolveMultiAgentModeByModel,
  unmatchedMultiAgentModelModes,
} from "../../config/multi-agent-surface";
import type { MultiAgentModelMode } from "../../types/multi-agent";
import { jsonResponse } from "../auth-cors";
import { readManagementJsonBody, rethrowManagementBodyTooLarge, readManagementJsonObject } from "./body";
import type { ManagementContext } from "./context";

const CODEX_FEATURE_ROUTE_PATHS = new Set(["/api/v2", "/api/codex-auth/features/default-mode-request-user-input"]);

type ThreadLimitMirrorPlan = {
  selectsV2: boolean;
  needsMirrorSync: boolean;
};

function planThreadLimitMirror(
  config: ManagementContext["config"],
  effectiveMode: "v1" | "default" | "v2" | "v2-plaintext",
  modelModes: ReadonlyMap<string, MultiAgentModelMode>,
  globalV2Enabled: boolean,
  hasStoredLimit: boolean,
): ThreadLimitMirrorPlan {
  const nextConfig = {
    multiAgentMode: effectiveMode,
    multiAgentModeByModel: modelModes.size > 0 ? Object.fromEntries(modelModes) : undefined,
  };
  const selectsV2 = multiAgentPinsSelectV2(nextConfig);
  const needsMirrorSync = !globalV2Enabled && hasStoredLimit && multiAgentPinsSelectV2(config) !== selectsV2;
  return { selectsV2, needsMirrorSync };
}

function runRouteV2Transition(input: {
  requestedFlag: boolean | undefined;
  wantsThreads: boolean;
  threadLimit: number | undefined;
  selectsV2: boolean;
  needsMirrorSync: boolean;
  preferV2Discovery: boolean;
  heldWriteLock: LockHandle | undefined;
  isMultiAgentV2Enabled: () => boolean;
  transitionMultiAgentV2: typeof import("../../codex/features").transitionMultiAgentV2;
  toggle: (enabled: boolean, env: NodeJS.ProcessEnv, validate: () => void) => void;
  warnings: string[];
}): Response | null {
  if (input.requestedFlag === undefined && !input.wantsThreads && !input.needsMirrorSync) return null;
  if (!input.heldWriteLock) {
    return jsonResponse({ error: "Multi-agent configuration changed during admission", code: "config_changed" }, 409);
  }
  const targetFlag = input.requestedFlag ?? input.isMultiAgentV2Enabled();
  const mirrorV2Limit = !targetFlag && input.selectsV2;
  const result = input.transitionMultiAgentV2(targetFlag, input.toggle, {
    ...(input.wantsThreads ? { threadLimit: input.threadLimit } : {}),
    mirrorV2Limit,
    preferV2Discovery: input.preferV2Discovery,
    heldConfigWriteLock: input.heldWriteLock,
  });
  if (!result.ok) {
    return jsonResponse(
      { error: `multi_agent_v2 transition failed: ${result.error}`, ...(result.retryable === false ? { retryable: false } : {}) },
      502,
    );
  }
  if (result.changed && result.threadLimit !== null) {
    const targetLabel = targetFlag ? "v2" : mirrorV2Limit ? "v1/v2" : "v1";
    input.warnings.push(`Thread limit ${result.threadLimit} preserved for ${targetLabel}.`);
  }
  return null;
}

function v2StatePayload(
  config: ManagementContext["config"],
  features: Pick<
    typeof import("../../codex/features"),
    | "isMultiAgentV2Enabled"
    | "hasAgentsMaxThreads"
    | "getLogicalMaxThreads"
    | "getAgentsEnabled"
    | "getAgentsMaxDepth"
    | "getSubagentDeveloperInstructions"
    | "getMultiAgentModeHintText"
  >,
) {
  const enabled = features.isMultiAgentV2Enabled();
  return {
    enabled,
    agentsMaxThreadsConflict: enabled && features.hasAgentsMaxThreads(),
    maxConcurrentThreadsPerSession: features.getLogicalMaxThreads(undefined, { preferV2Only: multiAgentPinsAllV2(config) }),
    multiAgentMode: resolveMultiAgentMode(config),
    multiAgentSurfaceAdvisory: multiAgentSurfaceAdvisory(config),
    keepNativeChatGptOnV1: config.keepNativeChatGptOnV1 === true,
    multiAgentModeByModel: Object.fromEntries(resolveMultiAgentModeByModel(config)),
    plaintextAgentMessagesEnabled: isPlaintextV2AgentMessagesEnabled(config),
    supportsPlaintextV2Mode: true,
    agentsEnabled: features.getAgentsEnabled(),
    agentsMaxDepth: features.getAgentsMaxDepth(),
    subagentDeveloperInstructions: features.getSubagentDeveloperInstructions(),
    multiAgentModeHintText: features.getMultiAgentModeHintText(),
    multiAgentModeHintRecommendation: MULTI_AGENT_MODE_HINT_RECOMMENDATION,
    agentsMaxDepthAppliesWhenV2Disabled: !enabled && resolveMultiAgentMode(config) !== "v2-plaintext",
  };
}

export function isCodexFeatureRoute(pathname: string, method: string): boolean {
  return CODEX_FEATURE_ROUTE_PATHS.has(pathname) && (method === "GET" || method === "PUT");
}

export async function handleCodexFeatureRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, convergeCodexCatalog } = ctx;
// multi_agent_v2 surface toggle. GET reports the flag + the agents.max_threads
// boot conflict; PUT flips it via the official `codex features` CLI and RESYNCS
// the catalog so multi-agent surface metadata stays fresh. The catalog build
// itself never writes config — this endpoint is the only server-side mutation
// surface for the flag.
if (url.pathname === "/api/v2" && req.method === "GET") {
  const features = await import("../../codex/features");
  return jsonResponse(v2StatePayload(config, features));
}
if (url.pathname === "/api/v2" && req.method === "PUT") {
  let body: {
    enabled?: unknown;
    maxConcurrentThreadsPerSession?: unknown;
    multiAgentMode?: unknown;
    keepNativeChatGptOnV1?: unknown;
    multiAgentModeByModel?: unknown;
    agentsEnabled?: unknown;
    agentsMaxDepth?: unknown;
    subagentDeveloperInstructions?: unknown;
    multiAgentModeHintText?: unknown;
    multiAgentSurfaceAdvisoryAcknowledged?: unknown;
    plaintextAgentMessagesAcknowledged?: unknown;
  };
  try { body = await readManagementJsonObject(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
  const wantsFlag = body.enabled !== undefined;
  const wantsThreads = body.maxConcurrentThreadsPerSession !== undefined;
  const wantsMode = body.multiAgentMode !== undefined;
  const wantsKeepNative = body.keepNativeChatGptOnV1 !== undefined;
  const wantsModelModes = body.multiAgentModeByModel !== undefined;
  const wantsAgentsEnabled = body.agentsEnabled !== undefined;
  const wantsMaxDepth = body.agentsMaxDepth !== undefined;
  const wantsSubagentInstructions = body.subagentDeveloperInstructions !== undefined;
  const wantsModeHintText = body.multiAgentModeHintText !== undefined;
  const wantsAdvisoryAck = body.multiAgentSurfaceAdvisoryAcknowledged !== undefined;
  const wantsPlaintextAck = body.plaintextAgentMessagesAcknowledged !== undefined;
  if (!wantsFlag && !wantsThreads && !wantsMode && !wantsKeepNative && !wantsModelModes && !wantsAgentsEnabled && !wantsMaxDepth && !wantsSubagentInstructions && !wantsModeHintText && !wantsAdvisoryAck) {
    return jsonResponse({ error: "body must set enabled, multiAgentMode, keepNativeChatGptOnV1, multiAgentModeByModel, maxConcurrentThreadsPerSession, agentsEnabled, agentsMaxDepth, subagentDeveloperInstructions, multiAgentModeHintText, and/or multiAgentSurfaceAdvisoryAcknowledged" }, 400);
  }
  if (wantsFlag && typeof body.enabled !== "boolean") return jsonResponse({ error: "body.enabled must be a boolean" }, 400);
  if (wantsMode && body.multiAgentMode !== "v1" && body.multiAgentMode !== "default" && body.multiAgentMode !== "v2" && body.multiAgentMode !== "v2-plaintext") {
    return jsonResponse({ error: "body.multiAgentMode must be 'v1', 'default', 'v2', or 'v2-plaintext'" }, 400);
  }
  if (wantsKeepNative && typeof body.keepNativeChatGptOnV1 !== "boolean") {
    return jsonResponse({ error: "body.keepNativeChatGptOnV1 must be a boolean" }, 400);
  }
  if (wantsModelModes) {
    const problem = multiAgentModeByModelPatchProblem(body.multiAgentModeByModel);
    if (problem) return jsonResponse({ error: `body.multiAgentModeByModel ${problem}` }, 400);
  }
  const modelModePatch = wantsModelModes ? body.multiAgentModeByModel as Record<string, MultiAgentModelMode | null> | null : undefined;
  if (wantsThreads && (typeof body.maxConcurrentThreadsPerSession !== "number" || !Number.isSafeInteger(body.maxConcurrentThreadsPerSession) || body.maxConcurrentThreadsPerSession < 1)) {
    return jsonResponse({ error: "body.maxConcurrentThreadsPerSession must be a safe integer >= 1" }, 400);
  }
  // Validate every new field BEFORE any write, so each 400 leaves config untouched.
  // null unsets the key; "" is a meaningful value for instructions and must not be
  // collapsed by a falsy check. The i32 preflight mirrors the upstream Option<i32>
  // contract — out-of-range would otherwise surface as a mid-sequence write failure.
  if (wantsAgentsEnabled && body.agentsEnabled !== null && typeof body.agentsEnabled !== "boolean") {
    return jsonResponse({ error: "body.agentsEnabled must be a boolean or null" }, 400);
  }
  if (wantsMaxDepth && body.agentsMaxDepth !== null
      && (typeof body.agentsMaxDepth !== "number" || !Number.isInteger(body.agentsMaxDepth)
          || body.agentsMaxDepth < -2_147_483_648 || body.agentsMaxDepth > 2_147_483_647)) {
    return jsonResponse({ error: "body.agentsMaxDepth must be an integer within signed i32 range, or null" }, 400);
  }
  if (wantsSubagentInstructions && body.subagentDeveloperInstructions !== null && typeof body.subagentDeveloperInstructions !== "string") {
    return jsonResponse({ error: "body.subagentDeveloperInstructions must be a string or null" }, 400);
  }
  // null unsets the upstream key (effort-derived policy resumes); an empty/whitespace
  // string is rejected because codex-rs treats any present hint as an override that
  // suppresses even the Ultra-derived Proactive message (Option<String>, no blank
  // special-case in effective_multi_agent_mode).
  if (wantsModeHintText && body.multiAgentModeHintText !== null
      && (typeof body.multiAgentModeHintText !== "string" || body.multiAgentModeHintText.trim().length === 0)) {
    return jsonResponse({ error: "body.multiAgentModeHintText must be a non-empty string or null" }, 400);
  }
  // A boolean, and only `true` acknowledges. `false` is an explicit no-op so a client
  // that always sends the field cannot un-answer an advisory it already dismissed.
  if (wantsAdvisoryAck && typeof body.multiAgentSurfaceAdvisoryAcknowledged !== "boolean") {
    return jsonResponse({ error: "body.multiAgentSurfaceAdvisoryAcknowledged must be a boolean" }, 400);
  }
  if (wantsPlaintextAck && typeof body.plaintextAgentMessagesAcknowledged !== "boolean") {
    return jsonResponse({ error: "body.plaintextAgentMessagesAcknowledged must be a boolean" }, 400);
  }
  const mode = wantsMode ? body.multiAgentMode as "v1" | "default" | "v2" | "v2-plaintext" : undefined;
  const {
    isMultiAgentV2Enabled: globalV2Enabled,
    getAgentsMaxThreads,
    getMaxConcurrentThreads,
  } = await import("../../codex/features");
  const readModePlan = () => {
    const effectiveMode = mode ?? resolveMultiAgentMode(config);
    const effectiveKeepNative = wantsKeepNative
      ? body.keepNativeChatGptOnV1 === true
      : config.keepNativeChatGptOnV1 === true;
    const storedModelModes = resolveMultiAgentModeByModel(config);
    const modelModes = modelModePatch === undefined ? storedModelModes : mergeMultiAgentModeByModel(storedModelModes, modelModePatch);
    if (modelModes.size > MULTI_AGENT_MODE_BY_MODEL_LIMIT) {
      return jsonResponse({ error: `body.multiAgentModeByModel would exceed ${MULTI_AGENT_MODE_BY_MODEL_LIMIT} entries` }, 400);
    }
    // A v1 entry is a catalog pin like the hybrid's, and the global override outranks it the same way.
    const v1ModelPin = [...modelModes.values()].includes("v1");
    const hybridPinActive = effectiveMode === "v2" && effectiveKeepNative;
    const pinDrivenV2 = hybridPinActive || effectiveMode === "v2-plaintext";
    const pinConflict = effectiveMode === "v2-plaintext"
      ? "body.enabled=true conflicts with multiAgentMode 'v2-plaintext': Codex's global multi_agent_v2 override outranks catalog pins"
      : hybridPinActive
      ? "body.enabled=true conflicts with keepNativeChatGptOnV1: Codex's global multi_agent_v2 override outranks catalog pins"
      : "body.enabled=true conflicts with a 'v1' entry in multiAgentModeByModel: Codex's global multi_agent_v2 override outranks catalog pins";
    const modeFlag = mode === "v2" ? !hybridPinActive && !v1ModelPin : mode === "v1" || mode === "v2-plaintext" ? false : undefined;
    if (wantsFlag && modeFlag !== undefined && body.enabled !== modeFlag) {
      return jsonResponse({
        error: pinDrivenV2 || v1ModelPin
          ? pinConflict
          : `body.enabled conflicts with multiAgentMode '${mode}'`,
      }, 400);
    }
    if (wantsFlag && body.enabled === true && (pinDrivenV2 || v1ModelPin)) {
      return jsonResponse({
        error: pinConflict,
      }, 400);
    }
    const newPlaintextModel = Object.entries(modelModePatch ?? {})
      .find(([model, modelMode]) => modelMode === "v2-plaintext" && storedModelModes.get(model) !== "v2-plaintext");
    if (newPlaintextModel && body.plaintextAgentMessagesAcknowledged !== true) {
      return jsonResponse({ error: "body.multiAgentModeByModel 'v2-plaintext' requires plaintextAgentMessagesAcknowledged === true: that model's native v2 collaboration messages are delivered as plaintext on the canonical ChatGPT route" }, 400);
    }
    // Adding a v1 entry turns the override off, as the hybrid does. Base mode is the exception:
    // there the override is the operator's own setting, and turning it off would move every
    // unpinned model from v2 to v1 along with the one that was named.
    const overrideDefeatsNewPin = Object.values(modelModePatch ?? {}).includes("v1") && !wantsFlag && globalV2Enabled();
    if (overrideDefeatsNewPin && effectiveMode === "default") {
      return jsonResponse({ error: "body.multiAgentModeByModel 'v1' needs Codex's global multi_agent_v2 override off, and base mode leaves that override to you: send enabled=false with it, or select multiAgentMode 'v1', 'v2' or 'v2-plaintext' first" }, 400);
    }
    const modelPinFlag = overrideDefeatsNewPin ? false : undefined;
    // Recheck consent against the admitted state as well as the initial snapshot.
    if (mode === "v2-plaintext" && resolveMultiAgentMode(config) !== "v2-plaintext"
        && body.plaintextAgentMessagesAcknowledged !== true) {
      return jsonResponse({ error: "body.multiAgentMode 'v2-plaintext' requires plaintextAgentMessagesAcknowledged === true: native v2 collaboration messages are delivered as plaintext on the canonical ChatGPT route" }, 400);
    }
    const requestedFlag = wantsFlag
      ? body.enabled as boolean
      : modeFlag ?? (wantsKeepNative && hybridPinActive ? false : undefined) ?? modelPinFlag;
    const mirrorPlan = planThreadLimitMirror(
      config,
      effectiveMode,
      modelModes,
      globalV2Enabled(),
      getAgentsMaxThreads() !== null || getMaxConcurrentThreads() !== null,
    );
    return { effectiveMode, requestedFlag, ...mirrorPlan };
  };
  const initialPlan = readModePlan();
  if (initialPlan instanceof Response) return initialPlan;
  const features = await import("../../codex/features");
  const {
    isMultiAgentV2Enabled, transitionMultiAgentV2, getAgentsEnabled,
    probeCodexSupportsModeHint, setAgentsEnabled, setAgentsMaxDepth,
    setSubagentDeveloperInstructions, setMultiAgentModeHintText, MODE_HINT_UNSUPPORTED_ERROR,
    activeCodexConfigPath,
  } = features;
  // Probe the capability before any combined-request mutation. The scalar writer
  // repeats this check, but doing it here prevents an earlier flag/mode/agents
  // write from landing before an unsupported runtime returns 502.
  if (wantsModeHintText && body.multiAgentModeHintText !== null
      && await withCodexCliSelectionParentWriteAsync(probeCodexSupportsModeHint, { signal: req.signal }) === false) {
    return jsonResponse({ error: `writing multiAgentModeHintText failed: ${MODE_HINT_UNSUPPORTED_ERROR}` }, 502);
  }
  const warnings: string[] = [];
  let requestedFlag: boolean | undefined;
  const needsCodexConfigWrites = initialPlan.requestedFlag !== undefined || initialPlan.needsMirrorSync || wantsThreads
    || wantsAgentsEnabled || wantsMaxDepth || wantsSubagentInstructions || wantsModeHintText;
  const refuseClientWrites = (writesTransition: boolean): Response | null => {
    const off = writesTransition || wantsThreads || (wantsAgentsEnabled && body.agentsEnabled !== null)
      || (wantsMaxDepth && body.agentsMaxDepth !== null) || (wantsSubagentInstructions && body.subagentDeveloperInstructions !== null)
      || (wantsModeHintText && body.multiAgentModeHintText !== null) ? clientWriteRefusal() : null;
    return off === null ? null : jsonResponse({ error: off, code: "client_writers_disabled", retryable: false }, 409);
  };
  const refused = refuseClientWrites(initialPlan.requestedFlag !== undefined || initialPlan.needsMirrorSync);
  if (refused) return refused;
  if (needsCodexConfigWrites && codexHomeIsAbsent(dirname(activeCodexConfigPath()))) {
    return jsonResponse({ error: `config.toml not readable at ${activeCodexConfigPath()}` }, 502);
  }
  const { acquireConfigWriteLock, releaseConfigWriteLock, configWriteLockFailureMessage } = await import("../../codex/config-write-lock");
  const { runCodexFeaturesCommand } = await import("../../cli/v2");
  const configWriteLock = needsCodexConfigWrites ? await acquireConfigWriteLock(activeCodexConfigPath()) : null;
  if (configWriteLock !== null && !configWriteLock.ok) {
    return jsonResponse({ error: configWriteLockFailureMessage(configWriteLock), retryable: configWriteLock.error === "locked" }, 502);
  }
  const heldWriteLock = configWriteLock !== null && configWriteLock.ok ? configWriteLock.handle : undefined;
  let selectionWrite: CodexCliSelectionAsyncParentWrite | undefined;
  try {
    if (wantsFlag || wantsMode || wantsThreads || wantsKeepNative || wantsModelModes || (wantsModeHintText && body.multiAgentModeHintText !== null)) {
      selectionWrite = await beginCodexCliSelectionParentWriteAsync({ signal: req.signal });
      if (!selectionWrite.entered) return jsonResponse({ error: "codex_cli_selection_busy", retryable: true }, 503);
    }
    const commit = () => {
      // Before Codex's own config changes. A request for that file alone does not need ours.
      if (wantsMode || wantsKeepNative || modelModePatch !== undefined || body.multiAgentSurfaceAdvisoryAcknowledged === true) assertPersistedConfigNotNewer();
      const currentPlan = readModePlan();
      if (currentPlan instanceof Response) return currentPlan;
      const { effectiveMode } = currentPlan;
      requestedFlag = currentPlan.requestedFlag;
      const refusedLate = refuseClientWrites(requestedFlag !== undefined || currentPlan.needsMirrorSync);
      if (refusedLate) return refusedLate;
      const toggle = deps.toggleCodexMultiAgentV2
        ?? ((enabled, env, validate) => runCodexFeaturesCommand(enabled ? "enable" : "disable", "multi_agent_v2", env, validate));
      const transitionError = runRouteV2Transition({
        requestedFlag, wantsThreads, threadLimit: wantsThreads ? body.maxConcurrentThreadsPerSession as number : undefined,
        selectsV2: currentPlan.selectsV2, needsMirrorSync: currentPlan.needsMirrorSync, preferV2Discovery: multiAgentPinsAllV2(config), heldWriteLock,
        isMultiAgentV2Enabled, transitionMultiAgentV2, toggle, warnings,
      });
      if (transitionError) return transitionError;
      if (wantsMode) {
        if (mode === "default") deleteConfigTopLevelKey(config, "multiAgentMode");
        else config.multiAgentMode = mode;
        saveConfigPreservingClaudeCode(config);
        warnings.push(`Multi-agent mode set to '${mode}'. Applies to new sessions.`);
        if (mode === "v2-plaintext" && config.keepNativeChatGptOnV1 === true) {
          warnings.push("keepNativeChatGptOnV1 is stored but inactive under 'v2-plaintext': ChatGPT-native rows are pinned on v2.");
        }
      }
      if (wantsKeepNative) {
        if (body.keepNativeChatGptOnV1 === true) config.keepNativeChatGptOnV1 = true;
        else deleteConfigTopLevelKey(config, "keepNativeChatGptOnV1");
        saveConfigPreservingClaudeCode(config);
        warnings.push(body.keepNativeChatGptOnV1 === true
          ? (effectiveMode === "v2"
            ? "ChatGPT-native models stay on v1 while other models use v2. Applies to new sessions."
            : effectiveMode === "v2-plaintext"
            ? "keepNativeChatGptOnV1 is stored but inactive under 'v2-plaintext': ChatGPT-native rows are pinned on v2. Applies to new sessions."
            : "keepNativeChatGptOnV1 is stored but inactive until multi-agent mode is v2. Applies to new sessions.")
          : "ChatGPT-native models follow the selected v1/v2/base surface. Applies to new sessions.");
      }
      if (modelModePatch !== undefined) {
        const next = mergeMultiAgentModeByModel(resolveMultiAgentModeByModel(config), modelModePatch);
        if (next.size > 0) config.multiAgentModeByModel = Object.fromEntries(next);
        else deleteConfigTopLevelKey(config, "multiAgentModeByModel");
        saveConfigPreservingClaudeCode(config);
        warnings.push(next.size > 0
          ? "Per-model multi-agent modes saved. A listed model uses its own surface; every other model follows the multi-agent mode. Applies to new sessions."
          : "Per-model multi-agent modes cleared. Every model follows the multi-agent mode. Applies to new sessions.");
      }
      // Written after the mode, so a landed acknowledgement implies the mode write it was
      // sent with already landed. The converse does not hold: this writer throws rather than
      // reporting, exactly as the mode write above it does, so a failure here surfaces the
      // mode change with the advisory still raised. That is the benign direction — the
      // operator is asked again — and it is why this is not claimed as a transaction.
      if (wantsAdvisoryAck && body.multiAgentSurfaceAdvisoryAcknowledged === true) {
        config.multiAgentSurfaceAdvisoryVersion = MULTI_AGENT_SURFACE_ADVISORY_VERSION;
        saveConfigPreservingClaudeCode(config);
      }
      // New-key scalar writes: each writer is individually atomic, so apply them in
      // sequence after the transition. A failure here is a persistence failure (the
      // writers' ok:false result or a throw from the underlying atomic write helper),
      // reported as 502 naming the failed key plus the writes that already landed.
      // NOTE: do not name that helper literally here — tests/providers/xai/grok-writer-boundary.test.ts
      // asserts this route file contains no direct write primitive, and matches on the
      // symbol name even inside a comment.
      const scalarWrites: Array<{ field: string; run: () => { ok: true; changed: boolean } | { ok: false; error: string } }> = [];
      if (wantsAgentsEnabled) scalarWrites.push({ field: "agentsEnabled", run: () => setAgentsEnabled(body.agentsEnabled as boolean | null, undefined, heldWriteLock) });
      if (wantsMaxDepth) scalarWrites.push({ field: "agentsMaxDepth", run: () => setAgentsMaxDepth(body.agentsMaxDepth as number | null, undefined, heldWriteLock) });
      if (wantsSubagentInstructions) scalarWrites.push({ field: "subagentDeveloperInstructions", run: () => setSubagentDeveloperInstructions(body.subagentDeveloperInstructions as string | null, undefined, heldWriteLock) });
      if (wantsModeHintText) scalarWrites.push({ field: "multiAgentModeHintText", run: () => setMultiAgentModeHintText(body.multiAgentModeHintText as string | null, undefined, heldWriteLock) });
      const landed: string[] = [];
      for (const write of scalarWrites) {
        try {
          const result = write.run();
          if (!result.ok) {
            return jsonResponse({ error: `writing ${write.field} failed: ${result.error}${landed.length > 0 ? ` (already applied: ${landed.join(", ")})` : ""}` }, 502);
          }
          landed.push(write.field);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return jsonResponse({ error: `writing ${write.field} failed: ${message}${landed.length > 0 ? ` (already applied: ${landed.join(", ")})` : ""}` }, 502);
        }
      }
      return null;
    };
    const writeRefusal = await settleConfigRoot(configRoot(), () => selectionWrite ? selectionWrite.commit(commit) : commit());
    if (writeRefusal) return writeRefusal;
  } finally {
    selectionWrite?.exit();
    if (heldWriteLock) releaseConfigWriteLock(heldWriteLock);
  }
  // Derived from fresh post-write readers (readConfigText is uncached): upstream
  // lets an enabled multi_agent_v2 feature override [agents].enabled = false, so
  // warn rather than reject — silently accepting would imply multi-agent is off.
  if (getAgentsEnabled() === false && isMultiAgentV2Enabled()) {
    warnings.push("agents.enabled = false has no effect while features.multi_agent_v2 is enabled; upstream keeps V2 active.");
  }
  const catalogRefresh = await convergeCodexCatalog();
  if (requestedFlag !== undefined) warnings.push("Applies to new sessions; restart the Codex app or wait out its picker cache to see the ladder change.");
  if (modelModePatch) {
    const { readCatalog, readCodexCatalogPath } = await import("../../codex/catalog");
    const rows = readCatalog(readCodexCatalogPath())?.models;
    const named = Object.entries(modelModePatch).filter(([, modelMode]) => modelMode !== null).map(([model]) => model);
    if (rows) {
      for (const model of unmatchedMultiAgentModelModes(named, rows.flatMap(row => typeof row.slug === "string" ? [row.slug] : []))) {
        warnings.push(`No catalog model matches '${model}'. The entry is stored and applies if that model appears; check the id against the model list.`);
      }
    }
  }
  return jsonResponse({ ok: true, ...v2StatePayload(config, features), warnings, catalogRefresh });
}

// default_mode_request_user_input feature toggle (Codex Auth page). GET reads the
// flag from $CODEX_HOME/config.toml; PUT flips it via the official `codex features`
// CLI so the TOML edit stays upstream-owned and format-preserving.
if (url.pathname === "/api/codex-auth/features/default-mode-request-user-input" && req.method === "GET") {
  const { isDefaultModeRequestUserInputEnabled, DEFAULT_MODE_REQUEST_USER_INPUT_FEATURE_KEY } = await import("../../codex/features");
  return jsonResponse({
    enabled: isDefaultModeRequestUserInputEnabled(),
    key: DEFAULT_MODE_REQUEST_USER_INPUT_FEATURE_KEY,
  });
}
if (url.pathname === "/api/codex-auth/features/default-mode-request-user-input" && req.method === "PUT") {
  let parsedBody: unknown;
  try {
    parsedBody = await readManagementJsonBody(req);
  } catch (error) {
    rethrowManagementBodyTooLarge(error);
    return jsonResponse({ error: "invalid JSON body" }, 400);
  }
  if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
    return jsonResponse({ error: "body must be a JSON object" }, 400);
  }
  const body = parsedBody as { enabled?: unknown };
  if (typeof body.enabled !== "boolean") return jsonResponse({ error: "body.enabled must be a boolean" }, 400);
  const off = clientWriteRefusal();
  if (off) return jsonResponse({ error: off, code: "client_writers_disabled", retryable: false }, 409);
  const { isDefaultModeRequestUserInputEnabled, DEFAULT_MODE_REQUEST_USER_INPUT_FEATURE_KEY, activeCodexConfigPath } = await import("../../codex/features");
  const selectionWrite = await beginCodexCliSelectionParentWriteAsync({ signal: req.signal });
  if (!selectionWrite.entered) return jsonResponse({ error: "codex_cli_selection_busy", retryable: true }, 503);
  try {
    const before = isDefaultModeRequestUserInputEnabled();
    let toggle = deps.toggleDefaultModeRequestUserInput;
    if (!toggle) {
      try {
        const { codexFeaturesInvocation, runCodexFeaturesCommand } = await import("../../cli/v2");
        const action = body.enabled ? "enable" : "disable";
        const invocation = selectionWrite.commit(() => codexFeaturesInvocation(action, DEFAULT_MODE_REQUEST_USER_INPUT_FEATURE_KEY, process.platform, { requireAvailable: true }));
        toggle = (_enabled, env, validate) => runCodexFeaturesCommand(action, DEFAULT_MODE_REQUEST_USER_INPUT_FEATURE_KEY, env, validate, invocation);
      } catch (error) {
        if (error instanceof CodexCliSelectionMutationBusyError) throw error;
        return jsonResponse({ error: `default_mode_request_user_input toggle failed: ${error instanceof Error ? error.message : String(error)}` }, 502);
      }
    }
    // Keep selection ownership across the config-lock await and the whole
    // synchronous child execution: an updater must not replace this command.
    const { acquireConfigWriteLock, releaseConfigWriteLock, configWriteLockFailureMessage, runConfigWriteChild, ConfigWriteDestinationChanged } = await import("../../codex/config-write-lock");
    const configPath = activeCodexConfigPath();
    // Preserve native home creation only after executable resolution succeeds.
    selectionWrite.commit(() => prepareCodexHome(dirname(configPath)));
    const configLock = await acquireConfigWriteLock(configPath);
    if (!configLock.ok) {
      return jsonResponse({ error: configWriteLockFailureMessage(configLock), retryable: configLock.error === "locked" }, 502);
    }
    let toggleError: string | null = null;
    let destinationChanged = false;
    try {
      assertClientWritesAllowed();
      const unsettled = (await import("../../codex/change-record")).settleCodexChangeBeforeEdit(configLock.handle);
      if (unsettled) throw new Error(unsettled);
      selectionWrite.commit(() => runConfigWriteChild(configPath, configLock.handle, (env, validate) => toggle!(body.enabled as boolean, env, validate)));
    } catch (error) {
      if (error instanceof CodexCliSelectionMutationBusyError) throw error;
      if (error instanceof ClientWritersDisabledError) return jsonResponse({ error: error.message, code: error.code, retryable: false }, 409);
      destinationChanged = error instanceof ConfigWriteDestinationChanged;
      const err = error as { stderr?: unknown; message?: string };
      const raw = err.stderr;
      const stderrText = typeof raw === "string"
        ? raw.trim()
        : raw instanceof Uint8Array ? new TextDecoder().decode(raw).trim() : "";
      toggleError = stderrText || (err.message ?? String(error));
    } finally {
      releaseConfigWriteLock(configLock.handle);
    }
    if (destinationChanged) return jsonResponse({ error: toggleError, retryable: false }, 502);
    const enabled = isDefaultModeRequestUserInputEnabled();
    if (toggleError !== null || enabled !== body.enabled) {
      const reason = toggleError
        ?? `postcondition failed - the installed Codex build may not know the ${DEFAULT_MODE_REQUEST_USER_INPUT_FEATURE_KEY} flag yet`;
      return jsonResponse({ error: `default_mode_request_user_input toggle failed: ${reason}` }, 502);
    }
    const warnings: string[] = [];
    if (enabled !== before) {
      warnings.push("Applies to new sessions; restart the Codex app or wait out its picker cache to see the change.");
    }
    return jsonResponse({ ok: true, enabled, changed: enabled !== before, warnings });
  } finally { selectionWrite.exit(); }
}

  return null;
}
