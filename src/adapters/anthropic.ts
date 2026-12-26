import {
  hasNoRetryDirective,
  replayRefusalProviderErrorVerdict,
  UPSTREAM_RESPONSE_REFUSED_CODE,
} from "../lib/upstream-retry";
import { captureAnthropicRejectionPayloads } from "./anthropic-rejection-memo";
import { createAnthropicReplayCapture } from "./anthropic-replay";
import { withAnthropicProgressUpdates } from "./anthropic-progress";
import type { AdapterRequest, IncomingMeta, ProviderAdapter } from "./base";
import { createAdapterTierMetadata, type AdapterTierMetadata } from "../providers/fastwire";
import { anthropicProviderClass } from "../protocols/opaque-state";
import { THINKING_BINDING_BETA } from "./anthropic/beta-body-pairs";
import { mergeAnthropicBetaHeader } from "../providers/anthropic-fast";
import { applyCommandCodeProviderSessionHeader } from "../providers/command-code-session";
import { debugDroppedFrame } from "../lib/debug";
import { reportResponseServedModel } from "../lib/response-served-model";
import type {
  AdapterEvent,
  OcxParsedRequest,
  OcxProviderConfig,
} from "../types";
import { isAllowedToolChoice, resolveToolChoiceWireName } from "../types";
import { resolveProviderHeaders } from "../providers/provider-header-resolve";
import { CLAUDE_CODE_SYSTEM_INSTRUCTION } from "../oauth/anthropic";
import { sameProviderContinuationOwner } from "../responses/provider-continuation";
import { enforceAnthropicImageLimits } from "./anthropic-image-guard";
import { normalizeAnthropicImages } from "./anthropic-image-normalize";
import { normalizeAnthropicOutputSchema } from "./anthropic-output-schema";
import { decodeServerSentEvents } from "../lib/sse-decoder";
import { appendedUtf8Bytes } from "../chat/outbound";
import {
  isTranslatorBudgetExceededError,
  retainTranslatedEventBatch,
  type TranslatorBudget,
} from "../lib/translator-budget";
import { isNewReasoningLevel, modelRecordValue } from "../reasoning-effort";
import { resolveThinkingEnabled } from "../clients/reasoning-controls";
import { resolveReasoningCapabilities } from "../providers/reasoning-capabilities";
import {
  declaresThinkingToggleWire,
  reasoningControlsAreUnsupported,
} from "./reasoning-controls";
import {
  applyAgentRouterLanguageFraming,
  isAgentRouterEndpoint,
} from "./agentrouter";
import {
  advisorServerExchange,
  advisorServerToolDestination,
  hostedAdvisorCredentials,
  planAnthropicServerTools,
} from "./anthropic/advisor-tool";
import { applyAnthropicPerMessageEffort } from "./anthropic/per-message-effort";
import {
  claudeFamilyVersion,
  defaultsToProgressUpdates,
  mapsReasoningNoneToLowEffort,
  rejectsCombinedSampling,
  rejectsForcedToolChoice,
  rejectsSamplingParameters,
  supportsExplicitThinkingDisable,
  supportsPreservedThinking,
  usesAdaptiveThinking,
  usesBetweenToolsFloor,
} from "./anthropic-model-contract";

import {
  ADAPTIVE_THINKING_CEILING,
  DEFAULT_MAX_TOKENS,
  MAX_CACHE_BREAKPOINTS,
  MIN_THINKING_BUDGET,
  OUTPUT_FLOOR,
  OUTPUT_HEADROOM,
  REASONING_MAX_TOKENS_CEILING,
  resolveCacheControl,
  prependTextToFirstUserMessage,
  applyPromptCaching,
  anthropicFastSpeed,
  observeAnthropicSpeed,
  enforceCacheControlLimit,
  normalizeTtlOrdering,
  isAnthropicContentFilterStopReason,
  anthropicContentFilterIncomplete,
  isAnthropicRecord,
  anthropicStructuralValueType,
  invalidAnthropicShapeEvent,
  usesNativeAnthropicEndpoint,
  usableToolUseId,
  toolUseArguments,
  streamedToolArgumentsParse,
  serverToolInput,
  reasoningBudget,
  adaptiveEffort,
  defaultReasoningEffort,
  usageFromAnthropic,
  mergeAnthropicUsage,
  type PendingAnthropicUsage,
  buildToolNameTransforms,
  messagesToAnthropicFormat,
  toolsToAnthropicFormat,
  withAnthropicServerTools,
  formatAnthropicErrorBody,
  anthropicBaseRequestHeaders,
  applyAnthropicKeyAuth,
  resolveTranslatedAnthropicSessionKey,
  applyAnthropicOAuthAuth,
  resolveAnthropicMessagesUrl,
} from "./anthropic-wire";
export {
  isLikelyRealAnthropicThinkingSignature,
  formatAnthropicErrorBody,
  anthropicMessagesUrl,
  ANTHROPIC_API_VERSION,
  anthropicBaseRequestHeaders,
  anthropicApiKeyForRequest,
  applyAnthropicKeyAuth,
  resolveTranslatedAnthropicSessionKey,
  applyAnthropicOAuthAuth,
  resolveAnthropicMessagesUrl,
} from "./anthropic-wire";
export function createAnthropicAdapter(provider: OcxProviderConfig, cacheRetention?: "none" | "short" | "long"): ProviderAdapter {
  const isOAuth = provider.authMode === "oauth";
  const toolNames = buildToolNameTransforms(provider);
  let progressUpdates = false;
  return withAnthropicProgressUpdates({
    name: "anthropic",

    formatErrorBody: formatAnthropicErrorBody,

    async buildRequest(parsed: OcxParsedRequest, incoming?: IncomingMeta) {
      if (parsed._anthropicImageOwner && (!parsed._providerContinuationOwner
        || !sameProviderContinuationOwner(parsed._anthropicImageOwner, parsed._providerContinuationOwner))) {
        throw new Error("Anthropic image context no longer belongs to the selected account.");
      }
      if (typeof provider.apiKey !== "string" || provider.apiKey.trim() === "") {
        if (isOAuth) {
          throw new Error("anthropic oauth token missing — run ocx login anthropic");
        }
        throw new Error("anthropic provider requires a non-empty apiKey (authMode: key)");
      }

      // Only api.anthropic.com runs Anthropic's web tools, so only it gets their history back; the
      // Advisor also reaches a gateway that opted in with forwardAdvisorTool (advisor-tool.ts).
      const serverToolPlan = planAnthropicServerTools(provider, parsed._anthropicServerTools, parsed._anthropicServerReplay,
        new Set(parsed.context.tools?.map(tool => tool.name)), usesNativeAnthropicEndpoint(provider));
      const { system, callerSystem, messages, thinkingAfterSearchReplay } = messagesToAnthropicFormat(parsed, toolNames,
        serverToolPlan.replay, isOAuth && provider.anthropicOAuthUserInstructions === true && !parsed._proxyOwnedSystemPrompt);
      // Before image normalization, so the framing block is present for every downstream pass.
      if (isAgentRouterEndpoint(provider.baseUrl)) applyAgentRouterLanguageFraming(messages);
      // Primary image layer: resize/re-encode to fit Anthropic limits without dropping
      // (anthropic-image-normalize.ts); the guard below remains the deterministic backstop.
      // imageTierBias > 0 = upstream-413 tightened retry (030): start every image one tier lower.
      await normalizeAnthropicImages(messages, {
        tierBias: incoming?.imageTierBias ?? 0,
        abortSignal: incoming?.abortSignal,
        stableHistory: provider.anthropicStableImageHistory === true,
      });
      // Anthropic rejects many-image requests (>20 images) carrying any image over
      // 2000px per side; see anthropic-image-guard.ts for the full limit policy.
      enforceAnthropicImageLimits(messages, { stableHistory: provider.anthropicStableImageHistory === true });
      const converted = toolsToAnthropicFormat(parsed, toolNames);
      // A third-party Anthropic-compatible endpoint may not implement Anthropic's server tools.
      const tools = withAnthropicServerTools(converted, parsed, serverToolPlan.declared);

      // Codex never sends `max_output_tokens`, so the omitted-limit default decides how
      // long a Claude answer may run. Honor the provider's configured output budget
      // (`modelMaxOutputTokens` / `defaultMaxOutputTokens`) before falling back to the
      // conservative 8192, which truncates long answers with stop_reason=max_tokens.
      const configuredMaxOut = modelRecordValue(provider.modelMaxOutputTokens, parsed.modelId)
        ?? provider.defaultMaxOutputTokens;
      const omittedMaxTokens = typeof configuredMaxOut === "number" && configuredMaxOut > 0
        ? configuredMaxOut
        : DEFAULT_MAX_TOKENS;
      const body: Record<string, unknown> = {
        model: parsed.modelId,
        messages,
        stream: parsed.stream,
        max_tokens: parsed.options.maxOutputTokens ?? omittedMaxTokens,
      };
      let relocatedCallerSystem = false;
      if (isOAuth) {
        // Claude OAuth (Pro/Max) requires the first system block to be the Claude Code identity.
        // A captured OpenCode request was rejected with caller instructions in top-level
        // system, but accepted with those instructions in user content. Proxy guidance keeps
        // system-role priority even when caller instructions move.
        body.system = [
          { type: "text", text: CLAUDE_CODE_SYSTEM_INSTRUCTION },
          ...system.map(text => ({ type: "text", text })),
        ];
        if (callerSystem.length > 0) {
          prependTextToFirstUserMessage(messages, callerSystem);
          relocatedCallerSystem = true;
        }
      } else if (system.length > 0) {
        body.system = system.map(text => ({ type: "text", text }));
      }
      if (tools) body.tools = tools;
      if (parsed.options.temperature !== undefined) body.temperature = parsed.options.temperature;
      if (parsed.options.topP !== undefined) body.top_p = parsed.options.topP;
      if (parsed.options.stopSequences) body.stop_sequences = parsed.options.stopSequences;

      // `reasoning` is a Codex effort string; "none" is the disable sentinel (see parser.ts
      // REASONING_EFFORTS). A bare truthy check would treat "none" as truthy and wrongly enable
      // extended thinking (and strip temperature/top_p), so gate on a real, non-disable effort.
      //
      // "none" is not the same as absent. Omitting `thinking` lets a default-on model think
      // anyway, and thinking shares the caller's `max_tokens` — which truncates a small-budget
      // request before it can emit its stop sequence (#545). Say "disabled" out loud where the
        // model both defaults to thinking and accepts being told not to.
      const family = claudeFamilyVersion(parsed.modelId);
      const nativeProgressUpdates = usesNativeAnthropicEndpoint(provider) && defaultsToProgressUpdates(parsed.modelId);
      const summary = (parsed._rawBody as { reasoning?: { summary?: unknown } } | undefined)?.reasoning?.summary;
      // Codex sends "auto" by default, so only an explicit concise/detailed request opts out of updates (#7728).
      const summaryRequested = summary === "concise" || summary === "detailed";
      // Operator policy for the adaptive `thinking.display` field (#8363). Unset and "auto" keep
      // the built-in selection. Any model entry wins over the provider-wide value, including an
      // explicit "auto" that opts one model back out. "updates" is only sendable where this
      // adapter already sent it (native Opus 5.5+), so anywhere else it is treated as auto rather
      // than inventing a display value the model never received.
      const modelThinkingDisplay = modelRecordValue(provider.modelThinkingDisplay, parsed.modelId);
      const configuredThinkingDisplay = modelThinkingDisplay !== undefined
        ? modelThinkingDisplay
        : provider.thinkingDisplay;
      const thinkingDisplayPolicy = configuredThinkingDisplay === "updates" && !nativeProgressUpdates
        ? "auto"
        : configuredThinkingDisplay ?? "auto";
      const thinkingToggleWire = declaresThinkingToggleWire(provider, parsed.modelId);
      const reasoningControlsUnsupported = reasoningControlsAreUnsupported(provider, parsed.modelId);
      const capabilities = resolveReasoningCapabilities(provider, parsed.modelId);
      const thinkingEnabled = thinkingToggleWire
        ? resolveThinkingEnabled(provider, parsed.modelId, parsed.options)
        : undefined;
      const nativeThinkingContract = usesAdaptiveThinking(parsed.modelId)
        || family?.family === "haiku" || family?.family === "sonnet" || family?.family === "opus";
      const supportsReasoningEffort = capabilities.supportsReasoningEffort === true;
      const requestedReasoning = parsed.options.reasoning ?? defaultReasoningEffort(provider, parsed.modelId);
      // Native Claude wire constraints outrank a generic toggle declaration. Decode the boolean
      // into native effort intent, then let the family contract choose budget/adaptive/off shapes.
      let reasoningLog: AdapterRequest["reasoningLog"];
      const effectiveReasoning = nativeThinkingContract && thinkingEnabled !== undefined
        ? thinkingEnabled ? (requestedReasoning && requestedReasoning !== "none" ? requestedReasoning : "high") : "none"
        : requestedReasoning;
      if (!reasoningControlsUnsupported && thinkingEnabled !== undefined && !nativeThinkingContract) {
        body.thinking = { type: thinkingEnabled ? "enabled" : "disabled" };
      }
      if (!reasoningControlsUnsupported && (thinkingEnabled === undefined || nativeThinkingContract) && effectiveReasoning === "none" && supportsExplicitThinkingDisable(parsed.modelId)) {
        body.thinking = { type: "disabled" };
      } else if (!reasoningControlsUnsupported && (thinkingEnabled === undefined || nativeThinkingContract) && effectiveReasoning === "none" && usesBetweenToolsFloor(parsed.modelId)) {
        // Sonnet 5.5 rejects `disabled`; `between_tools` is its lowest setting and turns off up-front
        // thinking. No effort is sent: the API default (high) is inside the range it accepts.
        body.thinking = { type: "between_tools" };
        delete body.temperature;
        delete body.top_p;
      } else if (!reasoningControlsUnsupported && (thinkingEnabled === undefined || nativeThinkingContract) && effectiveReasoning === "none" && mapsReasoningNoneToLowEffort(parsed.modelId)) {
        // Opus 5.6 and Sonnet 5.6 have no off switch; thinking stays adaptive at the lowest effort.
        body.output_config = { effort: "low" };
      } else if (!reasoningControlsUnsupported && thinkingEnabled !== false && (thinkingEnabled === undefined || supportsReasoningEffort || nativeThinkingContract) && typeof effectiveReasoning === "string" && effectiveReasoning !== "none") {
        if (usesAdaptiveThinking(parsed.modelId)) {
          // Adaptive-thinking models replace the token budget with an effort knob and reject
          // `thinking.type: "enabled"` outright. `max_tokens` still caps thinking plus visible
          // output, so high effort needs the same total-token headroom as budget thinking or a
          // default 8192-token request can spend everything on thought and return empty text.
          // Opus 4.7+ defaults `display` to "omitted": the stream then carries signature-only
          // thinking blocks, so a Chat client sees minutes of heartbeats and no reasoning delta
          // during a long think (#5824). Native Opus 5.5+ selects its display below;
          // other models request summarized thinking unless the caller hides it.
          // Under the default policy this stays the pre-existing selection, including its local
          // hideThinkingSummary behavior; a configured "summarized" overrides that hiding.
          // An explicit request summary forces summarized on every adaptive model (#7881), so it
          // also outranks a configured "omitted". "updates" already degraded to auto above
          // because only native Opus 5.5+ can send it.
          // Local hideThinkingSummary only speaks for the built-in policy, where it keeps its
          // pre-existing meaning; an operator choice replaces that local preference.
          const hiddenThinkingDisplay = (thinkingDisplayPolicy === "omitted" && !summaryRequested)
            || (thinkingDisplayPolicy === "auto" && parsed.options.hideThinkingSummary);
          body.thinking = hiddenThinkingDisplay
            ? { type: "adaptive" }
            : { type: "adaptive", display: "summarized" };
          const effort = adaptiveEffort(effectiveReasoning);
          body.output_config = { effort };
          const explicitMaxOut = parsed.options.maxOutputTokens;
          const wantBudget = reasoningBudget(effort);
          const floor = wantBudget + OUTPUT_HEADROOM;
          // Preserve explicit caller limits as-is; for omitted limits use the adaptive ceiling
          // so effort=max (budget=32k) still leaves OUTPUT_HEADROOM tokens for visible output.
          body.max_tokens = explicitMaxOut !== undefined
            ? explicitMaxOut
            : Math.max(omittedMaxTokens, Math.min(ADAPTIVE_THINKING_CEILING, Math.max(DEFAULT_MAX_TOKENS, floor)));
        } else {
          // Anthropic requires max_tokens > thinking.budget_tokens (max_tokens caps thinking +
          // visible output) and budget_tokens >= 1024. Codex sends the SAME value for both, which
          // 400s ("max_tokens must be greater than thinking.budget_tokens"). Size them so max_tokens
          // always exceeds the budget within a model-safe ceiling, reserving room for visible output.
          const maxOut = parsed.options.maxOutputTokens ?? omittedMaxTokens;
          const wantBudget = reasoningBudget(effectiveReasoning);
          // Clamp to what the TARGET can emit, not to a flat 32k. REASONING_MAX_TOKENS_CEILING
          // dates from Claude 4.x models that really stopped near 32k; Opus 4.6 and Sonnet 4.6
          // document 128K and Haiku 4.5 64K, so the flat ceiling cut an explicit caller
          // `max_tokens` to a quarter of what the model supports — the adaptive branch above
          // honours the caller's figure, and this one did not.
          //
          // `configuredMaxOut` only ever RAISES this ceiling. It is two different things at once:
          // a capability statement on the canonical Anthropic entries (documented Messages maxima)
          // and a plain fallback budget for omitted requests anywhere else. Letting it lower the
          // ceiling would read an operator's cheap `defaultMaxOutputTokens: 8192` as "this model
          // cannot emit more" and clamp an explicit 128000 request to 8192 — below what this path
          // sent before and with the thinking budget squeezed to 4096. Taking the larger of the two
          // keeps the historical ceiling as a floor, so a low fallback budget cannot regress a
          // caller who asked for more.
          const statedCeiling = typeof configuredMaxOut === "number" && configuredMaxOut > 0
            ? Math.max(configuredMaxOut, REASONING_MAX_TOKENS_CEILING)
            : REASONING_MAX_TOKENS_CEILING;
          const maxTokens = Math.min(statedCeiling, Math.max(maxOut, wantBudget + OUTPUT_HEADROOM));
          const budget = Math.max(MIN_THINKING_BUDGET, Math.min(wantBudget, maxTokens - OUTPUT_FLOOR));
          body.max_tokens = maxTokens;
          body.thinking = { type: "enabled", budget_tokens: budget };
          // A token budget cannot express a new level, so it gets the medium one. The log says so (#10031).
          if (isNewReasoningLevel(effectiveReasoning)) {
            reasoningLog = { effectiveEffort: "medium", wireField: "thinking_budget", wireValue: budget };
          }
        }
        // Extended thinking disallows temperature != 1 and top_p — drop both or the API 400s.
        delete body.temperature;
        delete body.top_p;
      }

      if (nativeProgressUpdates && !reasoningControlsUnsupported && thinkingEnabled !== false && !parsed._anthropicImageSummary) {
        // An explicit per-request summary (concise/detailed) still forces summarized (#7881).
        body.thinking = summaryRequested || thinkingDisplayPolicy === "summarized"
          ? { type: "adaptive", display: "summarized" }
          : thinkingDisplayPolicy === "omitted"
            ? { type: "adaptive" }
            : { type: "adaptive", display: "updates" };
      }
      // One discriminator governs the display beta and response classification, including reuse.
      progressUpdates = (body.thinking as { display?: string } | undefined)?.display === "updates";

      if (rejectsSamplingParameters(parsed.modelId)) {
        // Opus 4.7+, Sonnet 5+, Haiku 5.5+ and Fable 400 on non-default sampling, with or without
        // thinking (anthropic-model-contract.ts).
        delete body.temperature;
        delete body.top_p;
      } else if (body.temperature !== undefined && body.top_p !== undefined && rejectsCombinedSampling(parsed.modelId)) {
        // The 4.5/4.6 families take either field alone but 400 on both; temperature is the one kept.
        delete body.top_p;
      }

      const textFormat = parsed.options.textFormat;
      if (textFormat?.type === "json_schema" && textFormat.schema) {
        const outputConfig = body.output_config;
        body.output_config = {
          ...(outputConfig && typeof outputConfig === "object" && !Array.isArray(outputConfig)
            ? outputConfig
            : {}),
          format: {
            type: "json_schema",
            schema: normalizeAnthropicOutputSchema(textFormat.schema),
          },
        };
      }

      if (parsed.options.toolChoice && (tools || parsed.options.toolChoice === "none")) {
        const tc = parsed.options.toolChoice;
        if (tc === "auto") body.tool_choice = { type: "auto" };
        else if (tc === "none") body.tool_choice = { type: "none" };
        else if (tc === "required") body.tool_choice = { type: "any" };
        else if (isAllowedToolChoice(tc)) body.tool_choice = { type: tc.mode === "required" ? "any" : "auto" };
        else if (typeof tc === "object" && "name" in tc) body.tool_choice = { type: "tool", name: toolNames.toWire(resolveToolChoiceWireName(parsed.context.tools, tc.name, tc)) };
      } else if (tools && parsed.options.parallelToolCalls === false) {
        // The caller asked for one tool call at a time but sent no explicit choice.
        // Anthropic carries that intent INSIDE tool_choice, so the implicit default
        // has to be stated before the flag has somewhere to live.
        body.tool_choice = { type: "auto" };
      }
      const selectedToolChoice = body.tool_choice as { type?: string; name?: string } | undefined;
      if (rejectsForcedToolChoice(parsed.modelId) && (selectedToolChoice?.type === "any" || selectedToolChoice?.type === "tool")) {
        // Claude Opus 5.5+ and Sonnet 5.5+ reject forced tool use regardless of whether adaptive thinking is
        // explicit. Anthropic's migration guidance recommends auto plus a prompt instruction;
        // this keeps the request usable but cannot preserve the caller's forced-tool guarantee.
        if (selectedToolChoice.type === "tool" && Array.isArray(body.tools)) {
          // A named choice still narrows the candidate set even though the upstream cannot
          // enforce the forced call. Do not let the compatibility downgrade widen it to every
          // declared tool.
          body.tools = body.tools.filter(tool => tool && typeof tool === "object" && "name" in tool
            && (tool as { name?: unknown }).name === selectedToolChoice.name);
        }
        body.tool_choice = { type: "auto" };
      }
      // disable_parallel_tool_use is nested in tool_choice and caps the model at one
      // tool call for auto/any/tool. Under type "none" tool use is already off, so the
      // flag is irrelevant there, and with no tools on the wire no tool_choice exists.
      // This constrains the model's OUTPUT, not execution order: sequential tool use is
      // enforced by the caller returning each tool_result before the next request.
      const settledToolChoice = body.tool_choice as { type?: string } | undefined;
      if (parsed.options.parallelToolCalls === false
          && settledToolChoice !== undefined
          && settledToolChoice.type !== "none") {
        body.tool_choice = { ...settledToolChoice, disable_parallel_tool_use: true };
      }
      // A routed compaction summary keeps every tools/system byte derived from the caller's
      // choice above, so only the final execution choice changes.
      if (parsed._summaryProhibitsToolCalls && body.tools) body.tool_choice = { type: "none" };

      const url = resolveAnthropicMessagesUrl(provider);
      // Anthropic fast mode: `speed` is only accepted beside its beta; without it the API
      // answers 400 "speed: Extra inputs are not permitted". The beta is merged below, after
      // any header override, so a request never carries one without the other.
      const fastSpeed = anthropicFastSpeed(parsed, provider);
      if (fastSpeed) body.speed = fastSpeed.value;
      const headers = anthropicBaseRequestHeaders(parsed.stream);
      if (isOAuth) applyAnthropicOAuthAuth(headers, provider.apiKey, resolveTranslatedAnthropicSessionKey(parsed, incoming));
      else applyAnthropicKeyAuth(headers, provider);
      const advisorCredential = serverToolPlan.betas.length > 0
        ? headers.Authorization !== undefined
          ? { header: "authorization" as const, value: headers.Authorization }
          : { header: "x-api-key" as const, value: headers["x-api-key"]! }
        : undefined;
      const providerHeaders = resolveProviderHeaders(provider.headers);
      for (const name of Object.keys(providerHeaders)) {
        if (name.toLowerCase() === "anthropic-beta") continue;
        for (const existing of Object.keys(headers)) {
          if (existing.toLowerCase() === name.toLowerCase() && existing !== name) delete headers[existing];
        }
      }
      Object.assign(headers, providerHeaders);
      applyCommandCodeProviderSessionHeader(headers, url, { parsed, incomingHeaders: incoming?.headers });
      const betas = [...(fastSpeed?.betas ?? [])];
      if (progressUpdates) betas.push("thinking-display-updates-2026-08-18");
      // Let Anthropic keep every valid block even when the reconstructed search changed
      // the prefix. Do this on the original send, without retrying a rejected request.
      if (thinkingAfterSearchReplay && anthropicProviderClass(provider) === "first-party"
        && supportsPreservedThinking(parsed.modelId) && isAnthropicRecord(body.thinking) && body.thinking.type === "adaptive") {
        body.thinking.block_binding = { prefix_mismatch_behavior: "drop_block" };
        betas.push(THINKING_BINDING_BETA);
      }
      mergeAnthropicBetaHeader(headers, [...betas, ...serverToolPlan.betas]);

      // Prompt caching: native Anthropic supports top-level automatic caching, which
      // follows the moving final block across turns. Keep one breakpoint slot free for it.
      const cc = resolveCacheControl(cacheRetention, provider);
      const automaticPromptCaching = cc && usesNativeAnthropicEndpoint(provider);
      if (automaticPromptCaching) body.cache_control = cc;
      const explicitLimit = automaticPromptCaching ? MAX_CACHE_BREAKPOINTS - 1 : MAX_CACHE_BREAKPOINTS;
      applyPromptCaching(body, cc, {
        maxExplicitBreakpoints: explicitLimit,
        skipLastUser: !!automaticPromptCaching,
        relocatedSystemPrefix: relocatedCallerSystem,
        uncachedSystemTail: system.length > 1,
      });
      enforceCacheControlLimit(body, explicitLimit);
      normalizeTtlOrdering(body);
      // Experimental, default off (#6895): pin the top-level effort and carry changes as effort messages.
      applyAnthropicPerMessageEffort({ provider, parsed, incoming, body, headers, url, isOAuth, chatLineage: resolveTranslatedAnthropicSessionKey(parsed, incoming) });

      const request = {
        url,
        method: "POST",
        headers,
        body: JSON.stringify(body),
        ...(reasoningLog ? { reasoningLog } : {}),
        // Adapter-owned: the registry wrapper would otherwise report the exact absence of a
        // tier field and mislabel every fast turn as downgraded.
        tierLog: createAdapterTierMetadata(
          parsed.options.tierObservation,
          parsed.options.tierDecision,
          fastSpeed ? "anthropic-speed" : null,
          fastSpeed?.value ?? null,
        ),
      };
      if (request.tierLog && fastSpeed?.value === "fast" && new URL(url).href === "https://api.anthropic.com/v1/messages") {
        request.tierLog.outcome.firstPartyAnthropicFast = true;
      }
      captureAnthropicRejectionPayloads(request, body, incoming?.translatorBudget);
      if (advisorCredential) hostedAdvisorCredentials.set(request, advisorCredential);
      return request;
    },

    async *parseStream(
      response: Response,
      budget: TranslatorBudget,
      tierMetadata?: AdapterTierMetadata,
    ): AsyncGenerator<AdapterEvent> {
      if (!response.body) {
        yield { type: "error", message: "No response body" };
        return;
      }

      const replayCapture = createAnthropicReplayCapture(response, budget);
      let currentBlockType = "";
      let currentToolCallId = "";
      let currentToolCallName = "";
      let currentToolCallJson = "";
      let currentToolCallJsonBytes = 0;
      // Last code unit of the last non-empty fragment. Reading the end of the growing string itself would flatten it on every delta.
      let currentToolCallJsonTail = "";
      let pendingUsage: PendingAnthropicUsage;
      let pendingStopReason: string | undefined;
      let emittedDone = false;
      let sawVisibleText = false;
      /** The open server-side web_search / web_fetch / advisor call, until its result block. */
      let serverSearch: { id: string; name: string; json: string; streaming: boolean } | undefined;

      const emitDone = function* (): Generator<AdapterEvent> {
        if (emittedDone) return;
        emittedDone = true;
        // An `error` stop reason is a failed generation, not a stop. Forwarding it as `done`
        // lets the turn report success and install replacement history on a compaction turn.
        if (pendingStopReason === "error") {
          yield {
            type: "error",
            message: "upstream ended the turn with stop_reason \"error\"",
            status: 502,
            errorType: "upstream_error",
            usage: usageFromAnthropic(pendingUsage),
          };
          return;
        }
        // Refusal / content_filter must not look like a dropped stream. `done` with that
        // stopReason carries no verdict, so the bridge could not tell it from a retryable
        // incomplete and Codex would re-send the same refusal (#4312).
        if (isAnthropicContentFilterStopReason(pendingStopReason)) {
          yield anthropicContentFilterIncomplete(pendingStopReason, usageFromAnthropic(pendingUsage));
          return;
        }
        const done: AdapterEvent = {
          type: "done",
          usage: usageFromAnthropic(pendingUsage),
          ...(pendingStopReason ? { stopReason: pendingStopReason } : {}),
        };
        replayCapture?.finish(done);
        yield done;
      };

      try {
      for await (const record of decodeServerSentEvents(response.body, { includeComments: true, translatorBudget: budget })) {
        // Anthropic's streaming API sends `event: ping` / `{"type":"ping"}` records alongside
        // SSE comments ("Event streams may also include any number of ping events"). Both mean the
        // upstream is still alive, so a long silent thinking block must not look like a dead
        // upstream to the bridge stall watchdog (#5707).
        if (record.kind === "comment" || record.event === "ping") {
          yield { type: "heartbeat" };
          continue;
        }
        const payload = record.data.trim();
        if (!payload) continue;

        let parsed: unknown;
        try {
          parsed = JSON.parse(payload);
        } catch {
          replayCapture?.invalidate();
          debugDroppedFrame("anthropic", payload);
          continue;
        }
        // `JSON.parse("null")` returns null instead of throwing, so the catch above cannot cover
        // it and the `data.type` read below crashed the stream. Drop a non-record frame the same
        // way an unparseable one is dropped, so the message_stop check still governs the outcome.
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          replayCapture?.invalidate();
          debugDroppedFrame("anthropic", payload);
          continue;
        }
        const data = parsed as Record<string, unknown>;
        replayCapture?.accept({ ...data, type: record.event || data.type });

        switch (record.event || data.type) {
              case "message_start": {
                const message = data.message as { usage?: unknown; model?: unknown } | undefined;
                // The upstream's own model, for the request log. The log filters echoes and unknown ids.
                reportResponseServedModel(response, message?.model);
                pendingUsage = mergeAnthropicUsage(pendingUsage, message?.usage);
                // Fast mode reports the speed actually served here (`usage.speed`).
                observeAnthropicSpeed(message?.usage, tierMetadata);
                break;
              }
              case "content_block_start": {
                const block = data.content_block as { type: string; id?: string; name?: unknown; data?: string; thinking?: string; tool_use_id?: unknown; content?: unknown } | undefined;
                if (!block) break;
                // Even an unmodeled server tool or empty block is semantic progress.
                // Fence replays before a later refusal; unknown blocks must not look like pings.
                yield { type: "heartbeat", replayUnsafe: true };
                currentBlockType = block.type;
                if (block.type === "thinking") {
                  // Preserve even a display:omitted block boundary. The bridge can then
                  // distinguish consecutive empty signed blocks from signature updates.
                  yield { type: "thinking_delta", thinking: typeof block.thinking === "string" ? block.thinking : "" };
                }
                if (block.type === "tool_use") {
                  currentToolCallId = usableToolUseId(block.id);
                  currentToolCallName = toolNames.fromWire(typeof block.name === "string" ? block.name : "");
                  currentToolCallJson = "";
                  currentToolCallJsonBytes = 0;
                  currentToolCallJsonTail = "";
                  budget.openCall(currentToolCallId);
                  yield { type: "tool_call_start", id: currentToolCallId, name: currentToolCallName };
                }
                if (block.type === "server_tool_use" && (block.name === "web_search" || block.name === "web_fetch" || block.name === "advisor") && typeof block.id === "string") {
                  // Only the input (query / url) is collected here (input_json_delta below). The cell
                  // opens at its result: a call Anthropic defers beside a client tool_use has
                  // no result in this response and must not surface as a completed search.
                  serverSearch = { id: block.id, name: block.name, json: "", streaming: true };
                }
                if (block.type === "advisor_tool_result") {
                  // The Advisor rides the same lane: both blocks verbatim, keyed by the upstream srvtoolu_ id.
                  // Only a destination that receives the Advisor may surface one, so a gateway never sent
                  // it cannot plant an exchange that a later first-party turn would replay.
                  const exchange = advisorServerToolDestination(provider)
                    ? advisorServerExchange(serverSearch, block as Record<string, unknown>) : undefined;
                  if (!exchange) break;
                  yield { type: "web_search_call_begin", id: exchange.blocks.use.id as string };
                  yield { type: "web_search_call_end", id: exchange.blocks.use.id as string, queries: [],
                    status: exchange.completed ? "completed" : "failed", anthropic: exchange.blocks };
                  serverSearch = undefined;
                }
                if ((block.type === "web_search_tool_result" || block.type === "web_fetch_tool_result") && typeof block.tool_use_id === "string") {
                  // The begin/end pair the sidecar emits, plus both blocks verbatim so the Claude client holds a
                  // replayable copy. Without this response's matching call and complete input, drop the
                  // exchange instead of inventing a call that could poison the client's next request.
                  const fetch = block.type === "web_fetch_tool_result";
                  const input = serverSearch?.id === block.tool_use_id ? serverToolInput(serverSearch.json) : undefined;
                  if (!input) break;
                  const hits = Array.isArray(block.content) ? block.content as Array<{ url?: unknown; title?: unknown }> : undefined;
                  yield { type: "web_search_call_begin", id: block.tool_use_id };
                  yield {
                    type: "web_search_call_end",
                    id: block.tool_use_id,
                    queries: typeof input.query === "string" && input.query.length > 0 ? [input.query] : [],
                    // A failed call carries one error object instead of the hit list / fetched page.
                    status: (fetch ? (block.content as { type?: unknown } | undefined)?.type === "web_fetch_result" : hits) ? "completed" : "failed",
                    sources: (hits ?? []).flatMap(h => typeof h.url === "string"
                      ? [{ url: h.url, ...(typeof h.title === "string" ? { title: h.title } : {}) }] : []),
                    anthropic: {
                      use: { type: "server_tool_use", id: block.tool_use_id, name: fetch ? "web_fetch" : "web_search", input },
                      result: block as Record<string, unknown>,
                    },
                  };
                  serverSearch = undefined;
                }
                if (block.type === "redacted_thinking" && typeof block.data === "string") {
                  // Opaque redacted block: replay verbatim later or tool-use turns 400.
                  yield { type: "redacted_thinking", data: block.data };
                }
                break;
              }
              case "content_block_delta": {
                const delta = data.delta as Record<string, unknown> | undefined;
                if (!delta) break;
                if (delta.type === "text_delta" && typeof delta.text === "string") {
                  // Only non-empty text proves the upstream produced usable output; an empty
                  // delta followed by EOF must stay a truncation error even on the tolerant
                  // profile, or a cut-off turn would surface as a successful empty answer.
                  if (delta.text.length > 0) sawVisibleText = true;
                  yield { type: "text_delta", text: delta.text };
                } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
                  yield { type: "thinking_delta", thinking: delta.thinking };
                } else if (delta.type === "reasoning_delta" && typeof delta.reasoning === "string") {
                  // Some Anthropic-compatible reasoning models use `reasoning` names for the
                  // otherwise equivalent thinking block. Preserve it as raw reasoning and keep
                  // later text blocks independent.
                  yield { type: "thinking_delta", thinking: delta.reasoning };
                } else if (delta.type === "signature_delta" && typeof delta.signature === "string" && (currentBlockType === "thinking" || currentBlockType === "reasoning")) {
                  // Anthropic SDKs replace the signature with this value. Forward updates
                  // within the block; the bridge closes on the next semantic boundary.
                  yield { type: "thinking_signature", signature: delta.signature };
                } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string" && currentBlockType === "tool_use") {
                  // Forwarded immediately: the bridge maps each delta to a client-visible
                  // response.function_call_arguments.delta frame, so withholding fragments until
                  // block close would leave a started call showing empty arguments. A copy is kept
                  // to validate the assembled payload at content_block_stop.
                  const previousBytes = currentToolCallJsonBytes;
                  const nextBytes = appendedUtf8Bytes(currentToolCallJsonTail, previousBytes, delta.partial_json);
                  const reservation = budget.reserveTransient(nextBytes, { kind: "tool_args", callId: currentToolCallId });
                  try {
                    currentToolCallJson += delta.partial_json;
                    reservation.commitRetained();
                    budget.releaseRetained(previousBytes, { kind: "tool_args", callId: currentToolCallId });
                    currentToolCallJsonBytes = nextBytes;
                    if (delta.partial_json) currentToolCallJsonTail = delta.partial_json.charAt(delta.partial_json.length - 1);
                  } catch (error) {
                    reservation.release();
                    throw error;
                  }
                  yield { type: "tool_call_delta", arguments: delta.partial_json };
                } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string" && serverSearch?.streaming
                    && serverSearch.json.length < 4096) {
                  // Capped: input that cannot be recovered drops its exchange instead of inventing a call.
                  serverSearch.json += delta.partial_json.slice(0, 4096 - serverSearch.json.length);
                }
                break;
              }
              case "content_block_stop": {
                if (serverSearch) serverSearch.streaming = false;
                if (currentBlockType === "tool_use") {
                  // The non-stream path repairs an unparseable payload in toolUseArguments(); the
                  // stream cannot, because the fragments are already downstream. Fail the turn
                  // instead of ending a tool call whose arguments will not parse — the bridge's
                  // terminal-error path cancels the open call (status incomplete) rather than
                  // completing it before response.failed (#765).
                  if (!streamedToolArgumentsParse(currentToolCallJson)) {
                    yield {
                      type: "error",
                      message: "Anthropic stream sent malformed tool_use arguments (invalid JSON)",
                    };
                    return;
                  }
                  yield { type: "tool_call_end" };
                  budget.closeCall(currentToolCallId);
                  currentToolCallId = "";
                  currentToolCallJson = "";
                  currentToolCallJsonTail = "";
                  currentToolCallJsonBytes = 0;
                }
                currentBlockType = "";
                break;
              }
              case "message_delta": {
                const usage = data.usage;
                pendingUsage = mergeAnthropicUsage(pendingUsage, usage);
                // Later frames win: a speed here (not seen live, but usage is cumulative) supersedes message_start.
                observeAnthropicSpeed(usage, tierMetadata);
                const delta = data.delta as { stop_reason?: unknown } | undefined;
                if (typeof delta?.stop_reason === "string") pendingStopReason = delta.stop_reason;
                break;
              }
              case "message_stop": {
                yield* emitDone();
                return;
              }
              case "ping": {
                // A data-only `{"type":"ping"}` record carries no SSE `event:` line, so the
                // liveness check above cannot see it (#5707).
                yield { type: "heartbeat" };
                break;
              }
              case "error": {
                const err = (data.error ?? data.last_error) as { message?: unknown; type?: unknown; code?: unknown; status?: unknown } | undefined;
                const { refusalCode, explicitVeto } = replayRefusalProviderErrorVerdict(data);
                const veto = explicitVeto || hasNoRetryDirective(response) || refusalCode === UPSTREAM_RESPONSE_REFUSED_CODE;
                yield { type: "error", message: typeof err?.message === "string" ? err.message : "Anthropic error",
                  ...(typeof err?.type === "string" ? { errorType: err.type } : {}),
                  ...(typeof err?.code === "string" ? { code: err.code } : {}),
                  ...(typeof err?.status === "number" && Number.isInteger(err.status) && err.status >= 400 && err.status <= 599
                    ? { status: err.status } : {}),
                  ...(refusalCode === undefined ? {} : { code: refusalCode }),
                  ...(veto ? { retryable: false } : {}),
                  ...(veto || refusalCode !== undefined
                    ? { usage: usageFromAnthropic(mergeAnthropicUsage(pendingUsage, data.usage)) } : {}),
                };
                return;
              }
        }
      }
      } catch (error) {
        if (!isTranslatorBudgetExceededError(error)) throw error;
        yield {
          type: "error",
          status: 502,
          errorType: "upstream_error",
          code: "translation_buffer_limit",
          message: "upstream translation buffer exceeded the safe limit",
        };
        // The budget error IS the terminal event for this stream. Falling through to the
        // EOF handling below could append tool_call_end/done after it, violating the
        // one-terminal-event contract for consumers that keep draining the generator.
        return;
      } finally {
        replayCapture?.discard();
        if (currentToolCallId) budget.closeCall(currentToolCallId);
      }
      if (!emittedDone) {
        // Fail closed on transport EOF. Compatible providers may omit message_stop after message_delta.stop_reason.
        if (pendingStopReason !== undefined) {
          // Same rule as emitDone: an `error` stop reason is a failed generation, not a stop.
          // This branch bypasses emitDone entirely (it exists for providers that close after
          // message_delta without message_stop), so the check has to be repeated here or the
          // EOF route silently reports success.
          if (pendingStopReason === "error") {
            emittedDone = true;
            yield {
              type: "error",
              message: "upstream ended the turn with stop_reason \"error\"",
              status: 502,
              errorType: "upstream_error",
              usage: usageFromAnthropic(pendingUsage),
            };
            return;
          }
          // Same rule as emitDone: refusal / content_filter is a permanent decision, not a
          // disconnect. This branch bypasses emitDone, so the check has to be repeated here
          // or the EOF route emits a verdict-less `done` the bridge cannot make terminal (#4312).
          if (isAnthropicContentFilterStopReason(pendingStopReason)) {
            emittedDone = true;
            yield anthropicContentFilterIncomplete(pendingStopReason, usageFromAnthropic(pendingUsage));
            return;
          }
          emittedDone = true;
          yield {
            type: "done",
            usage: usageFromAnthropic(pendingUsage),
            ...(pendingStopReason ? { stopReason: pendingStopReason } : {}),
          };
        } else if (provider.anthropicEofTolerance === true) {
          // AgentRouter-style compatibility profile (#658): the upstream can close the stream
          // after valid content without terminal frames. Complete only when visible text was
          // received or an open tool call has complete JSON-object arguments; everything else
          // (incomplete tool JSON, no usable content, transport failure) stays a truncation
          // error, matching the strict default.
          if (currentToolCallId) {
            if (streamedToolArgumentsParse(currentToolCallJson)) {
              budget.closeCall(currentToolCallId);
              currentToolCallId = "";
              yield { type: "tool_call_end" };
              yield* emitDone();
            } else {
              yield { type: "error", message: "upstream stream ended before message_stop — possible truncation" };
            }
          } else if (sawVisibleText) {
            yield* emitDone();
          } else {
            yield { type: "error", message: "upstream stream ended before message_stop — possible truncation" };
          }
        } else {
          yield { type: "error", message: "upstream stream ended before message_stop — possible truncation" };
        }
      }
    },

    async parseResponse(
      response: Response,
      budget: TranslatorBudget,
      tierMetadata?: AdapterTierMetadata,
    ): Promise<AdapterEvent[]> {
      const parsed: unknown = await response.json();
      // `response.json()` resolves a body of `null` to `null` without throwing, so the cast below
      // used to reach `json.content` on it — the #1219 defect at the buffered body root. The
      // streaming parser has skipped a non-record frame since #1240, but a buffered body has no
      // next frame to recover into, so this fails closed instead.
      if (!isAnthropicRecord(parsed)) {
        return [{
          type: "error",
          message: `anthropic response was not a JSON object (${anthropicStructuralValueType(parsed)})`,
          status: 502,
          errorType: "upstream_error",
        }];
      }
      const json = parsed;
      reportResponseServedModel(response, json.model);
      const responseBytes = Buffer.byteLength(JSON.stringify(json), "utf8");
      budget.chargeRetained(responseBytes, { kind: "retained_collectors" });
      try {
      const events: AdapterEvent[] = [];
      // Same retain-then-return tail every other terminal branch in this function uses; naming it
      // keeps the two shape guards below from drifting out of step with the accounting.
      const finishWithEvents = (batch: AdapterEvent[]): AdapterEvent[] => {
        retainTranslatedEventBatch(batch, budget);
        return batch;
      };
      if (json.type === "error" || json.error != null || json.last_error != null) {
        const { refusalCode, explicitVeto } = replayRefusalProviderErrorVerdict(json);
        const veto = explicitVeto || hasNoRetryDirective(response) || refusalCode === UPSTREAM_RESPONSE_REFUSED_CODE;
        // Any 2xx error envelope is still an error: falling through would find no `content` and
        // report an empty success. Mirror the streaming `error` frame for both ordinary and
        // veto/refusal envelopes.
        const err = json.error ?? json.last_error;
        const errRecord = isAnthropicRecord(err) ? err : undefined;
        return finishWithEvents([{
          type: "error",
          message: typeof errRecord?.message === "string" ? errRecord.message : "Anthropic error",
          ...(typeof errRecord?.type === "string" ? { errorType: errRecord.type } : {}),
          ...(typeof errRecord?.code === "string" ? { code: errRecord.code } : {}),
          ...(typeof errRecord?.status === "number" && Number.isInteger(errRecord.status)
            && errRecord.status >= 400 && errRecord.status <= 599 ? { status: errRecord.status } : {}),
          ...(refusalCode === undefined ? {} : { code: refusalCode }),
          ...(veto ? { retryable: false } : {}),
          ...(veto || refusalCode !== undefined ? { usage: usageFromAnthropic(json.usage) } : {}),
        }]);
      }
      const rawContent: unknown = json.content;
      // `content` is claimed model output inside a well-formed response, so it is governed by the
      // #1332 nested-shape rule (fail closed) rather than #1240's root-frame padding rule (skip).
      // Absence stays legal in both encodings. A present non-array was silently accepted and is
      // the dangerous case: a string is iterable, so `for (const block of "text")` walked it one
      // CHARACTER at a time, read `undefined` from every `block.type`, and completed the turn as a
      // successful empty response — the #2231 failure mode on a different adapter.
      if (rawContent !== undefined && rawContent !== null && !Array.isArray(rawContent)) {
        return finishWithEvents([invalidAnthropicShapeEvent({
          reason: "content_not_array",
          valueType: anthropicStructuralValueType(rawContent),
        })]);
      }
      if (Array.isArray(rawContent)) {
        for (let blockIndex = 0; blockIndex < rawContent.length; blockIndex++) {
          if (!isAnthropicRecord(rawContent[blockIndex])) {
            return finishWithEvents([invalidAnthropicShapeEvent({
              reason: "content_block_not_object",
              blockIndex,
              valueType: anthropicStructuralValueType(rawContent[blockIndex]),
            })]);
          }
        }
      }
      const content = rawContent as { type: string; text?: string; id?: string; name?: unknown; input?: unknown; thinking?: string; reasoning?: string; signature?: string; data?: string }[] | undefined;
      if (content) {
        for (const block of content) {
          if (block.type === "text" && block.text) {
            events.push({ type: "text_delta", text: block.text });
          } else if (block.type === "thinking" && typeof block.thinking === "string") {
            events.push({ type: "thinking_delta", thinking: block.thinking });
            if (typeof block.signature === "string" && block.signature) {
              events.push({ type: "thinking_signature", signature: block.signature });
            }
          } else if (block.type === "reasoning" && typeof block.reasoning === "string") {
            events.push({ type: "thinking_delta", thinking: block.reasoning });
          } else if (block.type === "redacted_thinking" && typeof block.data === "string") {
            events.push({ type: "redacted_thinking", data: block.data });
          } else if (block.type === "tool_use") {
            const id = usableToolUseId(block.id);
            events.push({ type: "tool_call_start", id, name: toolNames.fromWire(typeof block.name === "string" ? block.name : "") });
            events.push({ type: "tool_call_delta", arguments: toolUseArguments(block.input, provider.anthropicEofTolerance === true) });
            events.push({ type: "tool_call_end" });
          }
        }
      }
      const usage = json.usage as Record<string, number> | undefined;
      observeAnthropicSpeed(json.usage, tierMetadata);
      const stopReason = typeof json.stop_reason === "string" ? json.stop_reason : undefined;
      // An Anthropic-compatible upstream can forward an `error` stop reason verbatim. As a
      // `done` it reads as a clean completion, so the turn reports success and — on a compaction
      // turn — installs its partial summary as replacement history (#422). Usage is preserved:
      // a failed turn still consumed tokens.
      if (stopReason === "error") {
        events.push({
          type: "error",
          message: "upstream ended the turn with stop_reason \"error\"",
          status: 502,
          errorType: "upstream_error",
          usage: usageFromAnthropic(usage),
        });
        retainTranslatedEventBatch(events, budget);
        return events;
      }
      // Same rule as the streaming terminals: a refusal is explicit and non-retryable.
      // Leaving it as `done` hides `retryable: false` and Codex retries the filtered
      // turn as if the stream dropped (#4312). Partial content above is already in
      // `events`; the incomplete event carries usage the same way `done` did.
      if (isAnthropicContentFilterStopReason(stopReason)) {
        events.push(anthropicContentFilterIncomplete(stopReason, usageFromAnthropic(usage)));
        retainTranslatedEventBatch(events, budget);
        return events;
      }
      events.push({
        type: "done",
        usage: usageFromAnthropic(usage),
        ...(stopReason ? { stopReason } : {}),
      });
      retainTranslatedEventBatch(events, budget);
      return events;
      } finally {
        budget.releaseRetained(responseBytes, { kind: "retained_collectors" });
      }
    },

  }, () => progressUpdates);
}
