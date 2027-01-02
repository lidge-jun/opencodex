import { captureAnthropicRejectionPayloads } from "./anthropic-rejection-memo";
import { createAnthropicReplayCapture } from "./anthropic-replay";
import { withAnthropicProgressUpdates } from "./anthropic-progress";
import { persistentProtocolError } from "./anthropic-persistent";
import { mergePersistentAnthropicUsage, PersistentAnthropicStream } from "./anthropic-persistent-stream";
import { anthropicErrorEvent, anthropicFailedStop, anthropicStreamOverflow } from "./anthropic-terminal-events";
import { applyThinkingBudget } from "./anthropic-thinking-budget";
import { StreamedToolInput } from "./anthropic-tool-input";
import type { AdapterRequest, AdapterStreamContext, IncomingMeta, ProviderAdapter } from "./base";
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
import {
  retainTranslatedEventBatch,
  type TranslatorBudget,
} from "../lib/translator-budget";
import { modelRecordValue } from "../reasoning-effort";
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
  hostedAdvisorCredentials,
  planAnthropicServerTools,
} from "./anthropic/advisor-tool";
import { serverToolExchange, type ServerToolCall } from "./anthropic/server-tool-exchange";
import { applyAnthropicPerMessageEffort } from "./anthropic/per-message-effort";
import {
  claudeFamilyVersion,
  defaultsToProgressUpdates,
  mapsReasoningNoneToLowEffort,
  reasoningBudget,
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
  OUTPUT_HEADROOM,
  resolveCacheControl,
  prependTextToFirstUserMessage,
  applyPromptCaching,
  anthropicFastSpeed,
  observeAnthropicSpeed,
  enforceCacheControlLimit,
  normalizeTtlOrdering,
  isAnthropicRecord,
  anthropicStructuralValueType,
  invalidAnthropicShapeEvent,
  usesNativeAnthropicEndpoint,
  usableToolUseId,
  toolUseArguments,
  streamedToolArgumentsParse,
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
  formatAnthropicErrorBody,
  anthropicMessagesUrl,
  ANTHROPIC_API_VERSION,
  anthropicBaseRequestHeaders,
  anthropicApiKeyForRequest,
  applyAnthropicKeyAuth,
  applyAnthropicOAuthAuth,
  resolveAnthropicMessagesUrl,
} from "./anthropic-wire";

function streamFrame(payload: string): Record<string, unknown> | undefined {
  try {
    const frame: unknown = JSON.parse(payload);
    return isAnthropicRecord(frame) ? frame : undefined;
  } catch {
    return undefined;
  }
}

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

      // Codex never sends `max_output_tokens`, so the omitted-limit default decides how long a Claude
      // answer may run.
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

      // `reasoning` "none" is the disable sentinel, not absent: explicitly send "disabled" where the
      // model defaults to thinking and accepts disabling it.
      const family = claudeFamilyVersion(parsed.modelId);
      const nativeProgressUpdates = usesNativeAnthropicEndpoint(provider) && defaultsToProgressUpdates(parsed.modelId);
      const summary = (parsed._rawBody as { reasoning?: { summary?: unknown } } | undefined)?.reasoning?.summary;
      // Codex sends "auto" by default, so only an explicit concise/detailed request opts out of updates.
      const summaryRequested = summary === "concise" || summary === "detailed";
      // Operator policy for the adaptive `thinking.display` field.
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
          // `thinking.type: "enabled"` outright.
          const hiddenThinkingDisplay = (thinkingDisplayPolicy === "omitted" && !summaryRequested)
            || (thinkingDisplayPolicy === "auto" && parsed.options.hideThinkingSummary);
          body.thinking = hiddenThinkingDisplay
            ? { type: "adaptive" }
            : { type: "adaptive", display: "summarized" };
          const effort = adaptiveEffort(effectiveReasoning);
          body.output_config = { effort };
          if (parsed._providerPersistent) {
            reasoningLog = { effectiveEffort: effort, wireField: "output_config.effort", wireValue: effort };
          }
          const explicitMaxOut = parsed.options.maxOutputTokens;
          const wantBudget = reasoningBudget(effort);
          const floor = wantBudget + OUTPUT_HEADROOM;
          // Preserve explicit caller limits as-is; for omitted limits use the adaptive ceiling
          // so effort=max (budget=32k) still leaves OUTPUT_HEADROOM tokens for visible output.
          body.max_tokens = explicitMaxOut !== undefined
            ? explicitMaxOut
            : Math.max(omittedMaxTokens, Math.min(ADAPTIVE_THINKING_CEILING, Math.max(DEFAULT_MAX_TOKENS, floor)));
        } else {
          reasoningLog = applyThinkingBudget(body, parsed, effectiveReasoning,
            parsed.options.maxOutputTokens ?? omittedMaxTokens, configuredMaxOut);
        }
        // Extended thinking disallows temperature != 1 and top_p — drop both or the API 400s.
        delete body.temperature;
        delete body.top_p;
      }

      if (nativeProgressUpdates && !reasoningControlsUnsupported && thinkingEnabled !== false && !parsed._anthropicImageSummary) {
        // An explicit per-request summary (concise/detailed) still forces summarized.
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
      // disable_parallel_tool_use is nested in tool_choice and caps the model at one tool call for
      // auto/any/tool.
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
      // Experimental, default off: pin the top-level effort and carry changes as effort messages.
      if (!parsed._providerPersistent) applyAnthropicPerMessageEffort({ provider, parsed, incoming, body, headers, url, isOAuth, chatLineage: resolveTranslatedAnthropicSessionKey(parsed, incoming) });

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
      context?: AdapterStreamContext,
    ): AsyncGenerator<AdapterEvent> {
      const strict = context?.providerPersistent ? new PersistentAnthropicStream(context.providerPersistent, response, budget) : undefined;
      if (!response.body) {
        yield strict ? persistentProtocolError("No response body") : { type: "error", message: "No response body" };
        return;
      }

      const replayCapture = createAnthropicReplayCapture(response, budget);
      let currentBlockType = "";
      const toolInput = new StreamedToolInput(budget);
      const mergeUsage = strict ? mergePersistentAnthropicUsage : mergeAnthropicUsage;
      let pendingUsage: PendingAnthropicUsage;
      const terminalUsage = (reading = pendingUsage) => strict ? strict.terminalUsage(reading) : usageFromAnthropic(reading);
      let pendingStopReason: string | undefined;
      let emittedDone = false;
      let sawVisibleText = false;
      let serverSearch: ServerToolCall | undefined;

      const emitDone = function* (): Generator<AdapterEvent> {
        if (emittedDone) return;
        emittedDone = true;
        const usage = terminalUsage();
        const failed = strict ? strict.failedStop(pendingStopReason, usage) : anthropicFailedStop(pendingStopReason, usage);
        if (failed) {
          yield failed;
          return;
        }
        const done: AdapterEvent = {
          type: "done",
          usage,
          ...(pendingStopReason ? { stopReason: pendingStopReason } : {}),
        };
        replayCapture?.finish(done);
        yield done;
      };

      try {
      for await (const record of decodeServerSentEvents(response.body, { includeComments: true, strictFrames: !!strict, translatorBudget: budget })) {
        // Anthropic's streaming API sends `event: ping` / `{"type":"ping"}` records alongside SSE
        // comments ("Event streams may also include any number of ping events").
        if (record.kind === "comment" || record.event === "ping" && !strict) {
          yield { type: "heartbeat" };
          continue;
        }
        const payload = record.data.trim();
        if (!payload && (!strict || record.event === "ping")) continue;

        const data = streamFrame(payload);
        if (!data) {
          replayCapture?.invalidate();
          if (strict) { yield strict.invalid("Malformed Anthropic stream frame", pendingUsage); return; }
          debugDroppedFrame("anthropic", payload);
          continue;
        }
        const invalidFrame = strict?.invalidFrame(record.event || undefined, data, pendingUsage);
        if (invalidFrame) {
          yield invalidFrame;
          return;
        }
        replayCapture?.accept({ ...data, type: record.event || data.type });

        switch (record.event || data.type) {
              case "message_start": {
                const message = data.message as { usage?: unknown; model?: unknown } | undefined;
                // The upstream's own model, for the request log. The log filters echoes and unknown ids.
                reportResponseServedModel(response, message?.model);
                strict?.observeStart(message?.usage);
                pendingUsage = mergeUsage(pendingUsage, message?.usage);
                // Fast mode reports the speed actually served here (`usage.speed`).
                observeAnthropicSpeed(message?.usage, tierMetadata);
                break;
              }
              case "content_block_start": {
                const block = data.content_block as { type: string; id?: string; name?: unknown; data?: string; thinking?: string; signature?: string; text?: string; tool_use_id?: unknown; content?: unknown } | undefined;
                if (!block) break;
                // Even an unmodeled server tool or empty block is semantic progress.
                // Fence replays before a later refusal; unknown blocks must not look like pings.
                yield { type: "heartbeat", replayUnsafe: true };
                currentBlockType = block.type;
                if (strict) yield* strict.openBlock(block);
                if (block.type === "thinking") {
                  // Preserve even a display:omitted block boundary. The bridge can then
                  // distinguish consecutive empty signed blocks from signature updates.
                  yield { type: "thinking_delta", thinking: typeof block.thinking === "string" ? block.thinking : "" };
                  if (block.signature) strict?.replaceSignature(block.signature);
                }
                if (block.type === "tool_use") {
                  toolInput.open(usableToolUseId(block.id));
                  yield { type: "tool_call_start", id: toolInput.id, name: toolNames.fromWire(typeof block.name === "string" ? block.name : "") };
                }
                if (block.type === "server_tool_use" && (block.name === "web_search" || block.name === "web_fetch" || block.name === "advisor") && typeof block.id === "string") {
                  // Only the input (query / url) is collected here (input_json_delta below). The cell
                  // opens at its result: a call Anthropic defers beside a client tool_use has
                  // no result in this response and must not surface as a completed search.
                  serverSearch = { id: block.id, name: block.name, json: "", streaming: true };
                }
                const exchange = serverToolExchange(block, serverSearch, provider);
                if (exchange) {
                  yield* exchange;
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
                  if (strict && currentBlockType === "redacted_thinking") { yield { type: "heartbeat" }; break; }
                  yield { type: "thinking_delta", thinking: delta.thinking };
                } else if (delta.type === "reasoning_delta" && typeof delta.reasoning === "string") {
                  // Some Anthropic-compatible reasoning models use `reasoning` names for the
                  // otherwise equivalent thinking block. Preserve it as raw reasoning and keep
                  // later text blocks independent.
                  yield { type: "thinking_delta", thinking: delta.reasoning };
                } else if (delta.type === "signature_delta" && typeof delta.signature === "string" && (currentBlockType === "thinking" || currentBlockType === "reasoning")) {
                  if (strict) strict.replaceSignature(delta.signature);
                  else yield { type: "thinking_signature", signature: delta.signature };
                } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string" && currentBlockType === "tool_use") {
                  // Forwarded immediately: the bridge maps each delta to a client-visible
                  // response.function_call_arguments.delta frame, so withholding fragments until block
                  // close would leave a started call showing empty arguments.
                  toolInput.append(delta.partial_json);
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
                if (strict) yield* strict.closeBlock();
                if (currentBlockType === "tool_use") {
                  // The non-stream path repairs an unparseable payload in toolUseArguments(); the stream
                  // cannot, because the fragments are already downstream.
                  const accepted = strict ? strict.acceptsToolInput(toolInput.json) : streamedToolArgumentsParse(toolInput.json);
                  if (!accepted && !strict) {
                    yield {
                      type: "error",
                      message: "Anthropic stream sent malformed tool_use arguments (invalid JSON)",
                    };
                    return;
                  }
                  if (accepted) yield { type: "tool_call_end" };
                  toolInput.close();
                }
                currentBlockType = "";
                break;
              }
              case "message_delta": {
                const usage = data.usage;
                pendingUsage = mergeUsage(pendingUsage, usage);
                // Later frames win: a speed here (not seen live, but usage is cumulative) supersedes message_start.
                observeAnthropicSpeed(usage, tierMetadata);
                const delta = data.delta as { stop_reason?: unknown } | undefined;
                if (typeof delta?.stop_reason === "string") {
                  pendingStopReason = delta.stop_reason;
                  strict?.observeStop(usage);
                }
                break;
              }
              case "message_stop": {
                yield* emitDone();
                return;
              }
              case "ping": {
                // A data-only `{"type":"ping"}` record carries no SSE `event:` line, so the liveness
                // check above cannot see it.
                yield { type: "heartbeat" };
                break;
              }
              case "error": {
                yield anthropicErrorEvent(response, data, !!strict, () => terminalUsage(mergeUsage(pendingUsage, data.usage)));
                return;
              }
        }
      }
      } catch (error) {
        yield strict ? strict.failure(error, pendingUsage) : anthropicStreamOverflow(error);
        // The budget error IS the terminal event for this stream. Falling through to the
        // EOF handling below could append tool_call_end/done after it, violating the
        // one-terminal-event contract for consumers that keep draining the generator.
        return;
      } finally {
        replayCapture?.discard();
        strict?.release();
        toolInput.abandon();
      }
      if (!emittedDone) {
        if (strict) { yield strict.invalid("Anthropic stream ended before message_stop", pendingUsage); return; }
        // Fail closed on transport EOF. Compatible providers may omit message_stop after message_delta.stop_reason.
        if (pendingStopReason !== undefined) {
          yield* emitDone();
        } else if (provider.anthropicEofTolerance === true) {
          // AgentRouter-style compatibility profile: the upstream can close the stream after valid
          // content without terminal frames.
          if (toolInput.id) {
            if (streamedToolArgumentsParse(toolInput.json)) {
              toolInput.close();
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
      // `response.json()` resolves a body of `null` to `null` without throwing, so the cast below used to
      // reach `json.content` on it — the #1219 defect at the buffered body root.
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
        // Any 2xx error envelope is still an error: falling through would find no `content` and
        // report an empty success. Mirror the streaming `error` frame for both ordinary and
        // veto/refusal envelopes.
        return finishWithEvents([anthropicErrorEvent(response, json, false, () => usageFromAnthropic(json.usage))]);
      }
      const rawContent: unknown = json.content;
      // `content` is claimed model output inside a well-formed response, so it is governed by the #1332
      // nested-shape rule (fail closed) rather than #1240's root-frame padding rule (skip).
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
      const failed = anthropicFailedStop(stopReason, usageFromAnthropic(usage));
      if (failed) {
        events.push(failed);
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
