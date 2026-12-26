import { applyChatDestinationPolicy } from "./openai-chat/destination-policy";
import { stripOpenAIReasoningSampling } from "./openai-chat/reasoning-sampling";
import { chatToolCallGoogleMetadata } from "./openai-chat/google-thought-signature";
import { withRequiredChatToolResult } from "./openai-chat/required-tool-result";
import { prepareOpenAIChatImages } from "./openai-chat-images";
import { registryEntryForProviderDestination } from "../providers/registry";
import { protectGlmSummaryBudget, resolveMaxTokens } from "./openai-chat/summary-budget";
import { chatParallelToolCallsWireValue } from "./openai-chat/parallel-tool-calls";
import { applyExplicitChatReasoningWirePolicy, declaresIndependentChatReasoningEffort } from "./openai-chat/reasoning-wire";
import type { AdapterRequest, IncomingMeta, ProviderAdapter } from "./base";
import { modelInList, type AdapterEvent, type OcxParsedRequest, type OcxProviderConfig } from "../types";
import { mapReasoningEffort } from "../reasoning-effort";
import { debugProviderDiagnostic } from "../lib/debug";
import { isDebugEnabled } from "../lib/debug-settings";
import { openRouterProviderPayload, resolveOpenRouterRouting } from "../providers/openrouter-routing";
import { resolveVercelGatewayRouting, vercelGatewayProviderPayload } from "../providers/vercel-gateway-routing";
import { fastPolicyForModel } from "../providers/service-tier";
import { applyGithubCopilotContextTier } from "../providers/github-copilot-context";
import { captureServiceTier, createAdapterTierMetadata, decideTier, emittedFastWire, type AdapterTierMetadata } from "../providers/fastwire";
import {
  retainTranslatedEventBatch,
  type TranslatorBudget,
} from "../lib/translator-budget";
import {
  isRecord,
  logInvalidToolCalls,
} from "./openai-chat/tool-call-validation";
import {
  splitChatContentEvents,
  invalidChoicesEvent,
  invalidToolCallsEvent,
  reasoningDetailSegmentsFrom,
  reasoningTextFrom,
  stopReasonFor,
  usageFromOpenAIChat,
} from "./openai-chat/response-events";
import {
  formatOpenAIChatErrorBody,
  OpenAIChatError,
  unwrapChatCompletionPayload,
  upstreamErrorEvent,
} from "./openai-chat/errors";
import { messagesToChatFormat } from "./openai-chat/messages";
import { withOpenAIChatToolNames } from "./openai-chat/tool-name-registry";
import { openAIChatTransport, stripBracketedModelSuffix } from "./openai-chat/wire";
import { toolChoiceToChatFormat, toolsToChatFormatForProvider } from "./openai-chat/tool-schema";
import { freeformToolsByWireName, type FreeformToolIdentity, reconcileStructuredToolCall, reconcileStructuredToolCalls } from "./openai-chat/serialized-tool-call-content";
import { parseOpenAIChatStream } from "./openai-chat/parse-stream";
import { reconcileStandaloneBareToolCallEvents } from "./openai-chat/standalone-bare-tool-calls";
import { observeChatResponseFacts, observeChatResponseProvider } from "./openai-chat/response-facts";

export { stripBracketedModelSuffix } from "./openai-chat/wire";
export { buildOpenAIChatPassthroughRequest } from "./openai-chat/passthrough";
export { formatOpenAIChatErrorBody } from "./openai-chat/errors";

function thinkingBudgetForEffort(parsed: OcxParsedRequest, reasoningEffort: string, maxOutputTokens?: number): number | undefined {
  if (parsed.options.reasoning === "minimal") return 0;
  const maxBudget = maxOutputTokens ?? 32768;
  const fractions: Record<string, number> = {
    low: 0.20,
    medium: 0.50,
    high: 0.75,
    xhigh: 0.90,
    max: 1.0,
  };
  const fraction = fractions[reasoningEffort];
  return fraction === undefined ? undefined : Math.max(1, Math.floor(maxBudget * fraction));
}

function canSerializeOpenAIChatServiceTier(
  provider: OcxProviderConfig,
  modelId: string,
  serviceTier: unknown,
  tierDecision?: OcxParsedRequest["options"]["tierDecision"],
): boolean {
  if (serviceTier === undefined) return false;
  if (tierDecision !== undefined) {
    return tierDecision.kind === "set" || tierDecision.kind === "forward-caller";
  }
  // No decision from the router means this call did not go through the tier state machine, so
  // ask that machine rather than re-deriving a looser answer beside it. The previous fallback
  // returned true whenever foreign forwarding was allowed at all, which let a caller tier
  // reach the wire in cases `decideTier` would have dropped — the two paths disagreeing is
  // precisely the bug, so there is now only one authority.
  const callerTier = typeof serviceTier === "string" ? serviceTier : undefined;
  const decision = decideTier(fastPolicyForModel(provider, modelId, undefined, "chat"), undefined, callerTier);
  return decision.kind === "set" || decision.kind === "forward-caller";
}

export function createOpenAIChatAdapter(provider: OcxProviderConfig): ProviderAdapter {
  let lastRequestedModelId: string | undefined;
  let freeformTools = new Map<string, FreeformToolIdentity>();
  const minImageEdge = registryEntryForProviderDestination(provider)?.minImageEdge;
  return withRequiredChatToolResult(withOpenAIChatToolNames(toolNames => ({
    name: "openai-chat",

    formatErrorBody: formatOpenAIChatErrorBody,
    buildRequest(parsed: OcxParsedRequest, incoming?: IncomingMeta) {
      lastRequestedModelId = parsed.modelId;
      const completedToolBlocks = incoming?.completedToolBlocks === true;
      const { url, headers, hasCredential } = openAIChatTransport(provider, { parsed, incomingHeaders: incoming?.headers });
      if (!completedToolBlocks) {
        for (const key of Object.keys(headers)) if (key.toLowerCase() === "x-opencodex-tool-completion") delete headers[key];
      }

      const messages = toolNames.messages(parsed, provider.baseUrl, messagesToChatFormat(parsed, provider));
      freeformTools = freeformToolsByWireName(parsed.context.tools, tool => toolNames.registry().alias(tool));
      const finish = (): AdapterRequest => {
        const tools = toolsToChatFormatForProvider(parsed, provider, toolNames.registry());
        const toolChoice = toolChoiceToChatFormat(parsed.options.toolChoice, parsed.context.tools, provider, toolNames.registry());

        const body: Record<string, unknown> = {
          model: parsed._wireModelOverride ?? (provider.modelSuffixBracketStrip ? stripBracketedModelSuffix(parsed.modelId) : parsed.modelId),
          messages,
          stream: parsed.stream,
        };
        // A policy-produced canonical decision has already passed capability validation. Without
        // that decision, a canonical caller value still requires an explicit true capability;
        // unclassified Chat routes remain behind the caller-forwarding opt-in.
        const serviceTier = parsed.options.serviceTier;
        const tierDecision = parsed.options.tierDecision;
        const canSerializeServiceTier = canSerializeOpenAIChatServiceTier(
          provider,
          parsed.modelId,
          serviceTier,
          tierDecision,
        );
        if (canSerializeServiceTier && serviceTier !== undefined) {
          body.service_tier = serviceTier;
        }
        if (modelInList(provider.reasoningSplitModels, parsed.modelId)) body.reasoning_split = true;
        const maxTokens = resolveMaxTokens(provider, parsed);
        const openRouterRouting = resolveOpenRouterRouting(provider, parsed.modelId);
        if (openRouterRouting) body.provider = openRouterProviderPayload(openRouterRouting);
        const vercelRouting = resolveVercelGatewayRouting(provider, parsed.modelId);
        if (vercelRouting) body.provider = vercelGatewayProviderPayload(vercelRouting);
        if (tools) body.tools = tools;
        if (tools && toolChoice !== undefined) {
          body.tool_choice = modelInList(provider.autoToolChoiceOnlyModels, parsed.modelId)
            ? (toolChoice === "none" ? "none" : "auto")
            : toolChoice;
        }
        if (maxTokens !== undefined) body.max_tokens = maxTokens;
        if (parsed.options.temperature !== undefined && !modelInList(provider.noTemperatureModels, parsed.modelId)) body.temperature = parsed.options.temperature;
        if (parsed.options.topP !== undefined && !modelInList(provider.noTopPModels, parsed.modelId)) body.top_p = parsed.options.topP;
        if (parsed.options.stopSequences !== undefined && !modelInList(provider.noStopModels, parsed.modelId)) body.stop = parsed.options.stopSequences;
        const reasoningDisabled = modelInList(provider.noReasoningModels, parsed.modelId);
        const requestedEffort = protectGlmSummaryBudget(body, provider.baseUrl, parsed.options.reasoning)
          ? "low" : parsed.options.reasoning;
        const reasoningEffort = mapReasoningEffort(provider, parsed.modelId, requestedEffort);
        const explicitReasoning = applyExplicitChatReasoningWirePolicy({
          provider,
          modelId: parsed.modelId,
          hasTools: !!tools, thinkingEnabled: parsed.options.thinkingEnabled,
          requestedEffort,
          wireEffort: reasoningEffort,
          reasoningDisabled,
          body,
        });
        let reasoningLog: AdapterRequest["reasoningLog"];
        if (explicitReasoning.handled) {
          reasoningLog = explicitReasoning.reasoningLog;
        } else if (reasoningEffort !== undefined) {
          if (modelInList(provider.thinkingBudgetModels, parsed.modelId)) {
            const budget = thinkingBudgetForEffort(parsed, reasoningEffort, maxTokens);
            if (budget !== undefined) {
              body.thinking_budget = budget;
              reasoningLog = {
                effectiveEffort: parsed.options.reasoning === "minimal" ? "minimal" : reasoningEffort,
                wireField: "thinking_budget",
                wireValue: budget,
              };
            }
          } else if (modelInList(provider.thinkingToggleModels, parsed.modelId) && !declaresIndependentChatReasoningEffort(provider, parsed.modelId)) {
            if (reasoningEffort === "enabled" || reasoningEffort === "disabled" || reasoningEffort === "adaptive") {
              body.thinking = { type: reasoningEffort };
              reasoningLog = {
                effectiveEffort: reasoningEffort,
                wireField: "thinking.type",
                wireValue: reasoningEffort,
              };
            }
          } else {
            body.reasoning_effort = reasoningEffort;
            reasoningLog = {
              effectiveEffort: reasoningEffort,
              wireField: "reasoning_effort",
              wireValue: reasoningEffort,
            };
          }
        }
        stripOpenAIReasoningSampling(body, provider, parsed.modelId, body.reasoning_effort);
        if (parsed.options.presencePenalty !== undefined && !modelInList(provider.noPenaltyModels, parsed.modelId)) {
          body.presence_penalty = parsed.options.presencePenalty;
        }
        if (parsed.options.frequencyPenalty !== undefined && !modelInList(provider.noPenaltyModels, parsed.modelId)) {
          body.frequency_penalty = parsed.options.frequencyPenalty;
        }
        if (provider.promptCacheKey && parsed.options.promptCacheKey !== undefined) {
          body.prompt_cache_key = parsed.options.promptCacheKey;
        }
        // Structured-output support varies by the physical upstream model even when one
        // gateway exposes a uniform OpenAI-compatible endpoint. Keep the #1137 translation
        // as the default, but let an exact model opt out instead of forcing a provider-wide
        // rollback that would silently return prose for siblings that support JSON Schema.
        if (!provider.noStructuredOutputModels?.includes(parsed.modelId)) {
          const textFormat = parsed.options.textFormat;
          if (textFormat?.type === "json_object") {
            body.response_format = { type: "json_object" };
          } else if (textFormat?.type === "json_schema") {
            // Same downgrade as the passthrough path: the schema is dropped because the
            // upstream rejects it, but the JSON-mode request itself survives.
            body.response_format = provider.noJsonSchemaModels?.includes(parsed.modelId)
              ? { type: "json_object" }
              : {
                type: "json_schema",
                json_schema: {
                  name: textFormat.name ?? "response",
                  ...(textFormat.description !== undefined ? { description: textFormat.description } : {}),
                  ...(textFormat.schema !== undefined ? { schema: textFormat.schema } : {}),
                  ...(textFormat.strict !== undefined ? { strict: textFormat.strict } : {}),
                },
              };
          }
        }

        if (tools) {
          const parallelToolCalls = chatParallelToolCallsWireValue(provider, parsed.options.parallelToolCalls);
          if (parallelToolCalls !== undefined) body.parallel_tool_calls = parallelToolCalls;
        }
        if (parsed.stream) body.stream_options = { include_usage: true };
        applyChatDestinationPolicy(body, provider);
        const wireBody = applyGithubCopilotContextTier(body, provider, parsed.modelId, incoming?.providerName);
        const bodyJson = JSON.stringify(wireBody);
        const tierLog = createAdapterTierMetadata(
          parsed.options.tierObservation,
          parsed.options.tierDecision,
          ...emittedFastWire(parsed, wireBody),
        );
        if (isDebugEnabled()) {
          let host = "upstream";
          try { host = new URL(url).host; } catch { /* keep fallback */ }
          debugProviderDiagnostic("openai-chat", "request", {
            host,
            model: body.model,
            stream: parsed.stream,
            messageCount: Array.isArray(messages) ? messages.length : 0,
            toolCount: Array.isArray(tools) ? tools.length : 0,
            hasCredential,
            bodyBytes: Buffer.byteLength(bodyJson, "utf8"),
          });
        }

        return {
          url,
          method: "POST",
          headers,
          body: bodyJson,
          outboundServiceTier: captureServiceTier(bodyJson, wireBody),
          ...(reasoningLog ? { reasoningLog } : {}),
          ...(tierLog ? { tierLog } : {}),
        };
      };
      const imageOptions = { tierBias: incoming?.imageTierBias, abortSignal: incoming?.abortSignal };
      const prepared = prepareOpenAIChatImages(messages, minImageEdge, imageOptions);
      return prepared ? prepared.then(finish) : finish();
    },

    async *parseStream(
      response: Response,
      budget: TranslatorBudget,
      tierMetadata?: AdapterTierMetadata,
      streamContext?: { completedToolBlocks?: boolean },
    ): AsyncGenerator<AdapterEvent> {
      yield* parseOpenAIChatStream(
        response,
        budget,
        provider,
        toolNames,
        {
          get modelId() { return lastRequestedModelId; },
          get freeformTools() { return freeformTools; },
        },
        tierMetadata,
        streamContext,
      );
    },

    async parseResponse(
      response: Response,
      budget: TranslatorBudget,
      tierMetadata?: AdapterTierMetadata,
    ): Promise<AdapterEvent[]> {
      let parsed: unknown;
      try {
        parsed = await response.json();
      } catch (error) {
        tierMetadata?.markResponseUnparseable();
        throw error;
      }
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        tierMetadata?.markResponseUnparseable();
        throw new Error("upstream response was not a JSON object");
      }
      const json = parsed as Record<string, unknown>;
      observeChatResponseFacts(tierMetadata, json);
      const responseBytes = Buffer.byteLength(JSON.stringify(json), "utf8");
      budget.chargeRetained(responseBytes, { kind: "retained_collectors" });
      try {
        const payload = unwrapChatCompletionPayload(json);
        if (payload !== json) observeChatResponseProvider(tierMetadata, payload);
        const usage = usageFromOpenAIChat(payload.usage as Record<string, unknown> | undefined);
        const error = payload.error ?? payload.last_error;
        if (json.success === false && error === undefined) {
          return [{
            type: "error",
            message: "upstream reported failure without an error payload",
            ...(usage ? { usage } : {}),
          }];
        }
        if (error !== undefined && error !== null) return [upstreamErrorEvent(error, usage, payload)];

        const events: AdapterEvent[] = [];
        const choices = payload.choices as {
          message?: Record<string, unknown>;
          finish_reason?: unknown;
          error?: OpenAIChatError;
        }[] | undefined;
        if (!Array.isArray(choices) || choices.length === 0) {
          return [{ type: "error", message: "upstream response contained no choices", ...(usage ? { usage } : {}) }];
        }
        const rawChoice = choices[0];
        if (rawChoice === null || typeof rawChoice !== "object" || Array.isArray(rawChoice)) {
          return [invalidChoicesEvent(usage)];
        }
        const choice = rawChoice;
        if (choice.finish_reason === "error") return [upstreamErrorEvent(choice.error, usage, { ...payload, error: choice.error })];
        if (!choice.message) return [{ type: "error", message: "upstream response contained no choices", ...(usage ? { usage } : {}) }];
        // `!choice.message` splits this input class on TRUTHINESS, not on shape: `null` and `0` fail
        // closed here, while `"text"`, `true` and `[{...}]` pass and every property read below yields
        // `undefined` — so a choice claiming an assistant message completed as a SUCCESSFUL EMPTY
        // turn, stranding any tool call it claimed. The one line above already validates the choice
        // container this way; its message was left on a truthiness test.
        //
        // Every non-record is rejected, arrays included. The google adapter does carve out `[]` for
        // `content`, but that carve-out is specific to a protobuf-derived wire where a repeated
        // field can spell an empty message — and `content` is genuinely an ARRAY of blocks there.
        // `message` is a record on a plain-JSON wire that already has `{}`, so importing the
        // exception would be an analogy rather than evidence. `[{"content":"…"}]` is the case that
        // matters: it discards a complete answer, #2232's `content: [{ parts: [...] }]` one adapter over.
        //
        // Read through `unknown` rather than the declared type: `choices` is a cast over wire data,
        // so its `message?: Record<string, unknown>` is an assertion the upstream never made, and
        // narrowing against it is what let the missing check look type-safe.
        const rawMessage: unknown = choice.message;
        if (!isRecord(rawMessage)) {
          return [invalidChoicesEvent(usage)];
        }

        const msg = rawMessage as Record<string, unknown>;
        let reasoningText = reasoningTextFrom(msg);
        if (reasoningText === undefined && modelInList(provider.reasoningDetailsModels, lastRequestedModelId ?? "")) {
          // MiniMax split-reasoning responses carry the same thinking in both
          // reasoning_content and reasoning_details; the array is the fallback
          // when only the structured form arrives.
          const segments = reasoningDetailSegmentsFrom(msg);
          if (segments.length > 0) reasoningText = segments.map(s => s.text).join("");
        }
        if (reasoningText !== undefined) events.push({ type: "reasoning_raw_delta", text: reasoningText });
        const contentStart = events.length;
        const contentEvents = splitChatContentEvents(msg.content, provider, lastRequestedModelId, budget, usage);
        if (contentEvents.some(event => event.type === "error")) return contentEvents;
        events.push(...contentEvents);
        const contentEnd = events.length;
        const answerText = events.slice(contentStart).map(event => (event.type === "text_delta" ? event.text : "")).join("");
        // Each call holds the delta event it emitted, so the batch repair sets its arguments later.
        const structuredCalls: { wireName: string; restoredName: string; argumentsText: string; freeformTool?: FreeformToolIdentity; delta: Extract<AdapterEvent, { type: "tool_call_delta" }> }[] = [];
        const rawToolCalls = msg.tool_calls;
        if (rawToolCalls !== undefined && rawToolCalls !== null) {
          if (!Array.isArray(rawToolCalls)) {
            logInvalidToolCalls("response", rawToolCalls);
            return [invalidToolCallsEvent(rawToolCalls, "response", usage)];
          }
          for (const rawToolCall of rawToolCalls) {
            if (!isRecord(rawToolCall) || !isRecord(rawToolCall.function)) {
              logInvalidToolCalls("response", rawToolCalls);
              return [invalidToolCallsEvent(rawToolCalls, "response", usage)];
            }
            const id = rawToolCall.id;
            const name = rawToolCall.function.name;
            const args = rawToolCall.function.arguments;
            // A blank name is as undispatchable as a missing one, so it fails closed here
            // for the same reason the streamed path refuses it. Trimmed length, not `!name`:
            // a whitespace-only function name is not a legitimate tool-call shape either.
            if (typeof id !== "string" || typeof name !== "string" || typeof args !== "string"
              || name.trim().length === 0) {
              logInvalidToolCalls("response", rawToolCalls);
              return [invalidToolCallsEvent(rawToolCalls, "response", usage)];
            }
            const delta: Extract<AdapterEvent, { type: "tool_call_delta" }> = { type: "tool_call_delta", arguments: args };
            structuredCalls.push({ wireName: name, restoredName: toolNames.restore(name), argumentsText: args, freeformTool: freeformTools.get(name), delta });
            const meta = chatToolCallGoogleMetadata(rawToolCall, provider.baseUrl);
            events.push({ type: "tool_call_start", id, name: toolNames.restore(name), ...(meta ? { providerMetadata: meta } : {}) }, delta, { type: "tool_call_end" });
          }
        }
        const references = reconcileStructuredToolCalls(structuredCalls, answerText, /(?:^|[/-])mimo-v2(?:\.|$)/i.test(lastRequestedModelId ?? ""));
        structuredCalls.forEach((call, index) => { call.delta.arguments = references[index]!.argumentsText; });
        reconcileStandaloneBareToolCallEvents(events, contentStart, contentEnd, references, budget, lastRequestedModelId, freeformTools, name => toolNames.restore(name));
        const stopReason = stopReasonFor(choice.finish_reason);
        events.push({
          type: "done",
          usage,
          ...(stopReason ? { stopReason } : {}),
        });
        retainTranslatedEventBatch(events, budget);
        return events;
      } finally {
        budget.releaseRetained(responseBytes, { kind: "retained_collectors" });
      }
    },
  })));
}
