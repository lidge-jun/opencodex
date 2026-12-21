/**
 * Web-search and vision sidecar settings routes.
 *
 * The rest of the settings surface stays in config-routes.ts, which calls this
 * before shadow-call settings.
 */
import { catalogRefreshIsPending } from "../../codex/catalog-refresh-status";
import {
  applyCodexConfigInjection,
  type CodexDesktopSwitchApply,
} from "../../codex/desktop-switches";
import { saveConfigPreservingClaudeCode } from "../../config";
import { anthropicSidecarPatchError } from "../../config/schema/anthropic-account-pool";
import { getConfigDir as configRoot, withConfigDirHardeningSettled as settleConfigRoot } from "../../config/paths";
import { isAnthropicInstanceId } from "../../providers/anthropic-instance-id";
import type { OcxConfig } from "../../types";
import {
  isValidVisionTimeoutMs,
  MAX_VISION_TIMEOUT_MS,
  MIN_VISION_TIMEOUT_MS,
  resolveEffectiveVisionModel,
  resolveMaxDescriptionsPerTurn,
  resolveVisionBackend,
  resolveVisionTimeoutMs,
} from "../../vision";
import { normalizeVisionReasoningForModel } from "../../vision/reasoning";
import { VISION_REASONING_EFFORTS, isVisionReasoningEffort } from "../../reasoning-effort";
import {
  visionCandidateRows,
  visionDescriberIsProvablyBlind,
  visionDescriberRejection,
  visionModelOptionsFor,
} from "./vision-sidecar-options";
import {
  webSearchCandidateRows,
  webSearchModelIsRejected,
  webSearchModelOptionsFrom,
  webSearchModelRejection,
  sidecarAnthropicPoolOptions,
  sidecarOptionsAuth,
  sidecarSettingsAfterPatch,
} from "./web-search-sidecar-options";
import { validateXaiSearchOptions } from "../../web-search/xai-executor";
import { jsonResponse } from "../auth-cors";
import { isPlainRecord } from "./shared";
import type { ManagementContext } from "./context";
import { readManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";

async function sidecarVisionResponseSettings(config: OcxConfig): Promise<{
  model: string;
  reasoning: string;
  models: Awaited<ReturnType<typeof visionModelOptionsFor>>;
}> {
  const vs = config.visionSidecar ?? {};
  // Match the runtime's one selected Anthropic executor for both backend fallback
  // and catalog reachability; resolving it once prevents the two projections drifting.
  const auth = sidecarOptionsAuth(config, vs.anthropicInstance);
  const anthropicSidecar = auth.isAnthropicAuth && auth.anthropicProviderName && auth.anthropicProvider
    ? { providerName: auth.anthropicProviderName, provider: auth.anthropicProvider, config } : undefined;
  // The routed backend reports its own namespaced model verbatim: it is the
  // dispatched value, and collapsing it through the legacy resolver would
  // display a describer the runtime is not using (roadmap 190).
  const routedActive = vs.backend === "routed" && !!vs.model && vs.model.includes("/");
  const backend = routedActive ? "routed" as const : resolveVisionBackend(vs.backend, anthropicSidecar);
  const model = routedActive && vs.model
    ? vs.model
    : resolveEffectiveVisionModel(config, backend === "routed" ? resolveVisionBackend(undefined, anthropicSidecar) : backend);
  const reasoning = normalizeVisionReasoningForModel(model, vs.reasoning) ?? "low";
  const models = await visionModelOptionsFor(config, anthropicSidecar);
  // Display-only grandfather: a persisted id stays selectable, but the write gate
  // remains stricter and rejects a model that is positively proven blind.
  if (!models.some(option => option.value === model)) {
    models.unshift({ value: model, label: model, backend });
  }
  return { model, reasoning, models };
}


function publicVisionSidecarSettings(
  config: OcxConfig,
  vision: Awaited<ReturnType<typeof sidecarVisionResponseSettings>>,
) {
  const vs = config.visionSidecar ?? {};
  return {
    enabled: vs.enabled !== false,
    model: vision.model,
    backend: vs.backend,
    ...(vs.anthropicInstance ? { anthropicInstance: vs.anthropicInstance } : {}),
    anthropicPool: sidecarAnthropicPoolOptions(config, { ...vs, backend: vs.backend ?? (vision.models.find(row => row.value === vision.model)?.backend) }),
    reasoning: vision.reasoning,
    maxDescriptionsPerTurn: resolveMaxDescriptionsPerTurn(vs.maxDescriptionsPerTurn),
    timeoutMs: resolveVisionTimeoutMs(vs.timeoutMs),
  };
}

export async function handleSidecarSettingsRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, convergeCodexCatalog } = ctx;
  if (url.pathname === "/api/sidecar-settings" && req.method === "GET") {
    const ws = config.webSearchSidecar ?? {};
    const vision = await sidecarVisionResponseSettings(config);
    const webSearchCandidates = await webSearchCandidateRows(config);
    return jsonResponse({
      webSearch: {
        enabled: ws.enabled !== false,
        model: ws.model ?? "gpt-5.6-luna",
        backend: ws.backend,
        ...(ws.anthropicInstance ? { anthropicInstance: ws.anthropicInstance } : {}),
        anthropicPool: sidecarAnthropicPoolOptions(config, ws),
        streamRoutedModelOutput: ws.streamRoutedModelOutput === true,
        ...(ws.xSearch ? { xSearch: ws.xSearch } : {}),
      },
      vision: publicVisionSidecarSettings(config, vision),
      visionModels: vision.models,
      // ALWAYS present: the dashboard treats an omitted list as "no filter" and
      // falls back to the full model union, so empty must be [] (review B3).
      webSearchModels: webSearchModelOptionsFrom(config, webSearchCandidates),
    });
  }

  if (url.pathname === "/api/sidecar-settings" && req.method === "PUT") {
    let raw: unknown;
    try { raw = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    // Strict shape (review F2): reject non-object bodies and non-object sections instead of throwing
    // on `null` or silently accepting arrays/strings as no-op updates.
    if (!isPlainRecord(raw)) return jsonResponse({ error: "body must be a JSON object" }, 400);
    if (raw.webSearch !== undefined && !isPlainRecord(raw.webSearch)) return jsonResponse({ error: "webSearch must be an object" }, 400);
    if (raw.vision !== undefined && !isPlainRecord(raw.vision)) return jsonResponse({ error: "vision must be an object" }, 400);
    const body = raw as {
      webSearch?: { enabled?: unknown; model?: unknown; backend?: unknown; anthropicInstance?: unknown; reasoning?: unknown; streamRoutedModelOutput?: unknown; exaApiKey?: unknown; xSearch?: unknown };
      vision?: {
        model?: unknown;
        backend?: unknown;
        anthropicInstance?: unknown;
        reasoning?: unknown;
        maxDescriptionsPerTurn?: unknown;
        enabled?: unknown;
        timeoutMs?: unknown;
      };
    };
    const WEB_SEARCH_BACKENDS_UNION = ["openai", "anthropic", "xai", "gemini", "exa"] as const;
    if (body.webSearch && body.webSearch.backend !== undefined && body.webSearch.backend !== null
      && !WEB_SEARCH_BACKENDS_UNION.includes(body.webSearch.backend as never)) {
      return jsonResponse({ error: "webSearch.backend must be openai, anthropic, xai, gemini, exa, or null" }, 400);
    }
    if (body.webSearch?.model !== undefined && typeof body.webSearch.model !== "string") {
      return jsonResponse({ error: "webSearch.model must be a string" }, 400);
    }
    if (body.webSearch && body.webSearch.streamRoutedModelOutput !== undefined
      && typeof body.webSearch.streamRoutedModelOutput !== "boolean") {
      return jsonResponse({ error: "webSearch.streamRoutedModelOutput must be a boolean" }, 400);
    }
    if (body.webSearch && body.webSearch.enabled !== undefined && typeof body.webSearch.enabled !== "boolean") {
      return jsonResponse({ error: "webSearch.enabled must be a boolean" }, 400);
    }
    if (body.vision && body.vision.backend !== undefined
      && body.vision.backend !== null && body.vision.backend !== "openai" && body.vision.backend !== "anthropic"
      && body.vision.backend !== "routed") {
      return jsonResponse({ error: "vision.backend must be openai, anthropic, routed, or null" }, 400);
    }
    if (body.vision && body.vision.maxDescriptionsPerTurn !== undefined
      && (typeof body.vision.maxDescriptionsPerTurn !== "number"
        || !Number.isInteger(body.vision.maxDescriptionsPerTurn)
        || body.vision.maxDescriptionsPerTurn <= 0)) {
      return jsonResponse({ error: "vision.maxDescriptionsPerTurn must be a positive integer" }, 400);
    }
    if (body.vision && body.vision.enabled !== undefined && typeof body.vision.enabled !== "boolean") {
      return jsonResponse({ error: "vision.enabled must be a boolean" }, 400);
    }
    if (body.vision && body.vision.timeoutMs !== undefined && !isValidVisionTimeoutMs(body.vision.timeoutMs)) {
      return jsonResponse({
        error: `vision.timeoutMs must be an integer from ${MIN_VISION_TIMEOUT_MS} to ${MAX_VISION_TIMEOUT_MS}`,
      }, 400);
    }
    if (body.vision?.reasoning !== undefined && !isVisionReasoningEffort(body.vision.reasoning)) {
      return jsonResponse({ error: `vision.reasoning must be ${VISION_REASONING_EFFORTS.join(", ")}` }, 400);
    }
    const evidenceState = JSON.stringify(config);
    const visionEvidence = typeof body.vision?.model === "string" && body.vision.model !== ""
      ? await visionCandidateRows({ ...config, visionSidecar: sidecarSettingsAfterPatch(config.visionSidecar, body.vision) }) : undefined;
    const webEvidence = body.webSearch && (body.webSearch.model !== undefined || body.webSearch.backend !== undefined || body.webSearch.anthropicInstance !== undefined)
      ? await webSearchCandidateRows({ ...config, webSearchSidecar: sidecarSettingsAfterPatch(config.webSearchSidecar, body.webSearch) }) : undefined;
    const committed = await settleConfigRoot(configRoot(), () => {
      if ((visionEvidence || webEvidence) && JSON.stringify(config) !== evidenceState) return jsonResponse({ error: "Sidecar validation state changed during discovery", code: "config_changed" }, 409);
      const instanceError = anthropicSidecarPatchError(config, {
        ...(body.webSearch ? { webSearchSidecar: body.webSearch } : {}),
        ...(body.vision ? { visionSidecar: body.vision } : {}),
      });
      if (instanceError) return jsonResponse({ error: instanceError }, 400);
      // Reject ONLY a model we can prove is blind. An id nothing knows about stays
      // allowed: the operator may be ahead of our catalog, and the runtime never
      // required catalog membership (`tests/vision/vision-reasoning-contract.test.ts`
      // pins `custom-vision` → 200). The catalog is read ONCE and reused for the
      // rejection body, so a 400 cannot cost two provider fetches.
      if (body.vision && typeof body.vision.model === "string" && body.vision.model !== "") {
        const requested = body.vision.model;
        const candidates = visionEvidence!;
        const hint = body.vision.backend === "anthropic" || body.vision.backend === "openai"
          || body.vision.backend === "routed"
          ? body.vision.backend
          : config.visionSidecar?.backend;
        // Coherence (roadmap 170 r2): the forward/OAuth executors POST the model
        // string VERBATIM, so a namespaced id on those backends persists a wire
        // id they cannot run; and "routed" without a namespace cannot route.
        const effectiveBackend = hint ?? "openai";
        const namespaced = requested.includes("/");
        if (namespaced && effectiveBackend !== "routed") {
          return jsonResponse({ error: `vision.model "${requested}" is provider-namespaced; it requires vision.backend "routed"` }, 400);
        }
        if (!namespaced && effectiveBackend === "routed") {
          return jsonResponse({ error: `vision.backend "routed" requires a provider-namespaced vision.model ("provider/model"); got "${requested}"` }, 400);
        }
        if (visionDescriberIsProvablyBlind(config, requested, candidates, hint)) {
          return jsonResponse(visionDescriberRejection("vision.model", requested, config, candidates), 400);
        }
      }

      let normalizedVisionReasoning: ReturnType<typeof normalizeVisionReasoningForModel>;
      let visionReasoningTouched = false;
      if (body.vision && (body.vision.model !== undefined || body.vision.reasoning !== undefined)) {
        visionReasoningTouched = true;
        const model = typeof body.vision.model === "string"
          ? (body.vision.model === "" ? "gpt-5.6-luna" : body.vision.model)
          : (config.visionSidecar?.model || "gpt-5.6-luna");
        const sourceReasoning = body.vision.reasoning ?? config.visionSidecar?.reasoning;
        normalizedVisionReasoning = sourceReasoning === undefined
          ? undefined
          : normalizeVisionReasoningForModel(model, sourceReasoning);
      }

      // Read BEFORE the mutation below: the Codex-side key follows the switch, and a flip is the
      // only case that owes a config.toml rewrite.
      const webSearchEnabledBefore = config.webSearchSidecar?.enabled !== false;
      const visionEnabledBefore = config.visionSidecar?.enabled !== false;
      let webSearchCandidate: OcxConfig["webSearchSidecar"];
      if (body.webSearch) {
        const pairTouched = body.webSearch.model !== undefined || body.webSearch.backend !== undefined || body.webSearch.anthropicInstance !== undefined;
        // Validate against the backend the caller SUBMITTED, across the whole
        // union — not just openai/anthropic (#2457). The union check above has
        // already refused unknown literals, so a surviving string is a member;
        // Array.includes does not narrow, hence the cast. Falling back to the
        // stored backend for xai/gemini/exa both rejected legal pairs and
        // accepted illegal ones: a submitted gemini was checked against a stored
        // openai. null means "unset the backend", and unset resolves to openai.
        const submittedBackend = body.webSearch.backend;
        const effectiveBackend = typeof submittedBackend === "string"
          && WEB_SEARCH_BACKENDS_UNION.includes(submittedBackend as never)
          ? submittedBackend as typeof WEB_SEARCH_BACKENDS_UNION[number]
          : submittedBackend === null
            ? "openai"
            : config.webSearchSidecar?.backend ?? "openai";
        const effectiveModel = typeof body.webSearch.model === "string"
          ? body.webSearch.model || undefined
          : config.webSearchSidecar?.model;
        if (pairTouched && effectiveModel) {
          const candidates = webEvidence!;
          if (webSearchModelIsRejected(effectiveBackend, effectiveModel, candidates)) {
            return jsonResponse(webSearchModelRejection("webSearch.model", effectiveBackend, effectiveModel, candidates), 400);
          }
        }
        webSearchCandidate = { ...config.webSearchSidecar };
        if (body.webSearch.anthropicInstance === null) delete webSearchCandidate.anthropicInstance;
        else if (isAnthropicInstanceId(body.webSearch.anthropicInstance)) webSearchCandidate.anthropicInstance = body.webSearch.anthropicInstance;
        if (typeof body.webSearch.model === "string") {
          if (body.webSearch.model === "") delete webSearchCandidate.model;
          else webSearchCandidate.model = body.webSearch.model;
        }
        if (body.webSearch.backend === null) delete webSearchCandidate.backend;
        else if (WEB_SEARCH_BACKENDS_UNION.includes(body.webSearch.backend as never)) {
          webSearchCandidate.backend = body.webSearch.backend as typeof WEB_SEARCH_BACKENDS_UNION[number];
        }
        if (typeof body.webSearch.reasoning === "string") webSearchCandidate.reasoning = body.webSearch.reasoning;
        // Operator secret for the exa backend: string sets, empty string clears. The GET
        // payload deliberately never carries it and redact.ts strips the key from logs.
        if (typeof body.webSearch.exaApiKey === "string") {
          if (body.webSearch.exaApiKey === "") delete webSearchCandidate.exaApiKey;
          else webSearchCandidate.exaApiKey = body.webSearch.exaApiKey;
        }
        // Opt-in x_search block (L7): null clears; an object is doc-validated before persisting.
        if (body.webSearch.xSearch === null) delete webSearchCandidate.xSearch;
        else if (body.webSearch.xSearch !== undefined) {
          if (!isPlainRecord(body.webSearch.xSearch)) {
            return jsonResponse({ error: "webSearch.xSearch must be an object or null" }, 400);
          }
          const x = body.webSearch.xSearch as Record<string, unknown>;
          const allowedXSearchKeys = new Set([
            "enabled",
            "allowedXHandles",
            "excludedXHandles",
            "fromDate",
            "toDate",
          ]);
          const unknownKey = Object.keys(x).find(key => !allowedXSearchKeys.has(key));
          if (unknownKey !== undefined) {
            return jsonResponse({ error: `webSearch.xSearch.${unknownKey} is not a supported field` }, 400);
          }
          if (x.enabled !== undefined && typeof x.enabled !== "boolean") {
            return jsonResponse({ error: "webSearch.xSearch.enabled must be a boolean" }, 400);
          }
          for (const field of ["allowedXHandles", "excludedXHandles"] as const) {
            const value = x[field];
            if (value !== undefined && (!Array.isArray(value) || !value.every(handle => typeof handle === "string"))) {
              return jsonResponse({ error: `webSearch.xSearch.${field} must be an array of strings` }, 400);
            }
          }
          for (const field of ["fromDate", "toDate"] as const) {
            if (x[field] !== undefined && typeof x[field] !== "string") {
              return jsonResponse({ error: `webSearch.xSearch.${field} must be an ISO-8601 date (YYYY-MM-DD)` }, 400);
            }
          }
          const candidate = {
            ...(x.enabled === true ? { enabled: true } : {}),
            ...(x.allowedXHandles !== undefined ? { allowedXHandles: x.allowedXHandles as string[] } : {}),
            ...(x.excludedXHandles !== undefined ? { excludedXHandles: x.excludedXHandles as string[] } : {}),
            ...(x.fromDate !== undefined ? { fromDate: x.fromDate as string } : {}),
            ...(x.toDate !== undefined ? { toDate: x.toDate as string } : {}),
          };
          const invalid = validateXaiSearchOptions({
            xSearch: candidate.enabled,
            allowedXHandles: candidate.allowedXHandles,
            excludedXHandles: candidate.excludedXHandles,
            fromDate: candidate.fromDate,
            toDate: candidate.toDate,
          });
          if (invalid) return jsonResponse({ error: `webSearch.xSearch invalid: ${invalid}` }, 400);
          webSearchCandidate.xSearch = candidate;
        }
        if (typeof body.webSearch.streamRoutedModelOutput === "boolean") {
          // `false` is the default — drop the key so config files stay minimal.
          if (body.webSearch.streamRoutedModelOutput) webSearchCandidate.streamRoutedModelOutput = true;
          else delete webSearchCandidate.streamRoutedModelOutput;
        }
        if (typeof body.webSearch.enabled === "boolean") {
          // `true` is the default — drop the key so a disable/re-enable cycle does not rewrite the
          // file, exactly like the Vision master switch.
          if (body.webSearch.enabled) delete webSearchCandidate.enabled;
          else webSearchCandidate.enabled = false;
        }
      }
      const visionCandidate = { ...config.visionSidecar };
      if (body.vision) {
        if (body.vision.anthropicInstance === null) delete visionCandidate.anthropicInstance;
        else if (isAnthropicInstanceId(body.vision.anthropicInstance)) visionCandidate.anthropicInstance = body.vision.anthropicInstance;
        if (typeof body.vision.model === "string") {
          if (body.vision.model === "") delete visionCandidate.model;
          else visionCandidate.model = body.vision.model;
        }
        if (body.vision.backend === null) delete visionCandidate.backend;
        else if (body.vision.backend === "openai" || body.vision.backend === "anthropic"
          || body.vision.backend === "routed") {
          visionCandidate.backend = body.vision.backend;
        }
        if (typeof body.vision.maxDescriptionsPerTurn === "number") {
          visionCandidate.maxDescriptionsPerTurn = body.vision.maxDescriptionsPerTurn;
        }
        if (typeof body.vision.enabled === "boolean") {
          // `true` is the default — drop the key so disable/re-enable does not rewrite the file.
          if (body.vision.enabled) delete visionCandidate.enabled;
          else visionCandidate.enabled = false;
        }
        if (typeof body.vision.timeoutMs === "number") {
          visionCandidate.timeoutMs = body.vision.timeoutMs;
        }
        if (visionReasoningTouched) {
          if (normalizedVisionReasoning === undefined) delete visionCandidate.reasoning;
          else visionCandidate.reasoning = normalizedVisionReasoning;
        }
      }

      if (webSearchCandidate) config.webSearchSidecar = webSearchCandidate;
      if (body.vision) config.visionSidecar = visionCandidate;
      saveConfigPreservingClaudeCode(config);
      return { visionEnabledChanged: visionEnabledBefore !== (config.visionSidecar?.enabled !== false),
        webSearchEnabledChanged: typeof body.webSearch?.enabled === "boolean" && webSearchEnabledBefore !== (config.webSearchSidecar?.enabled !== false) };
    });
    if (committed instanceof Response) return committed;
    // Publish the changed attachment affordance to both the managed catalog and Codex cache.
    // Use the existing bounded catalog-only path after persistence, outside the config lock.
    const catalogRefresh = committed.visionEnabledChanged
      ? await convergeCodexCatalog()
      : undefined;
    // The sidecar's own switch is only half of what "off" means: Codex keeps declaring its native
    // hosted `web_search` tool until its own mode says otherwise, and the tool a client advertises
    // is the one the model reaches for — which is why an MCP search server needs the client-side
    // key off too. The injection owns that root key, and a write that cannot happen is reported
    // (the Desktop switches' contract) instead of being stored as if it had.
    const webSearchEnabledChanged = committed.webSearchEnabledChanged;
    const codexWebSearch: CodexDesktopSwitchApply = webSearchEnabledChanged
      ? await applyCodexConfigInjection(config)
      : { applied: false, reason: "not_requested", retryable: false };
    const ws = config.webSearchSidecar ?? {};
    const vision = await sidecarVisionResponseSettings(config);
    const savedWebSearchCandidates = await webSearchCandidateRows(config);
    return jsonResponse({
      ok: true,
      webSearch: {
        enabled: ws.enabled !== false,
        model: ws.model ?? "gpt-5.6-luna",
        backend: ws.backend,
        ...(ws.anthropicInstance ? { anthropicInstance: ws.anthropicInstance } : {}),
        anthropicPool: sidecarAnthropicPoolOptions(config, ws),
        streamRoutedModelOutput: ws.streamRoutedModelOutput === true,
        ...(ws.xSearch ? { xSearch: ws.xSearch } : {}),
      },
      codexWebSearch,
      catalogRefreshPending: catalogRefresh ? catalogRefreshIsPending(catalogRefresh) : false,
      vision: publicVisionSidecarSettings(config, vision),
      visionModels: vision.models,
      // Echoed for the same reason GET always carries it: the dashboard rebuilds
      // its sidecar state from this body, and an omitted key reads as "old
      // server" and falls back to the full union (review F1).
      webSearchModels: webSearchModelOptionsFrom(config, savedWebSearchCandidates),
    });
  }

  return null;
}
