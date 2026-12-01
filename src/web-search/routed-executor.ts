/**
 * Execute ONE web search on an operator-selected keyed provider (the "routed" backend).
 *
 * The sidecar's other executors each own one credential surface: ChatGPT forward headers,
 * stored Anthropic/xAI/Antigravity OAuth, or the operator's Exa key. This one is different —
 * the operator NAMES the target in webSearchSidecar.model as "provider/model", and the
 * provider must be an enabled keyed openai-responses row (Azure OpenAI's /openai/v1
 * endpoint is the reference target: its Responses API runs the hosted web_search tool with
 * a plain API-key bearer, for GPT-4-and-later deployments). The wire shape mirrors the
 * ChatGPT-forward executor — same instructions, hosted-tool replay, and SSE parser — with
 * the provider's own key and baseUrl. The model id is POSTed verbatim (bare; the namespace
 * was stripped at plan time), so the named deployment must accept both the model and the
 * tool. Never throws — returns {error} so the caller injects a graceful tool result.
 */
import type { OcxProviderConfig } from "../types";
import { resolveProviderApiKey } from "../providers/api-key-resolve";
import { routedProviderConfig } from "../providers/routed-config";
import { signalWithTimeout, cancelBodyOnAbort } from "../lib/abort";
import { sidecarEnter } from "../lib/sidecar-tracker";
import { applyUpstreamRecoveryInit, fetchWithResetRetry } from "../lib/upstream-retry";
import { openaiResponsesUrl } from "../adapters/openai-responses-url";
import type { AuxiliaryModelSend } from "../lib/request-execution-budget";
import { estimateTokens } from "../lib/token-estimate";
import { providerFetch } from "../server/responses/fetch-helpers";
import { parseSidecarSSE } from "./parse";
import { BASE_INSTRUCTION, IMAGE_INSTRUCTION, type SidecarOutcome, type SidecarSettings } from "./executor";

export async function runRoutedWebSearch(
  query: string,
  providerName: string,
  provider: OcxProviderConfig,
  settings: SidecarSettings,
  hostedTool: Record<string, unknown>,
  abortSignal?: AbortSignal,
  dispatchSidecarSend?: AuxiliaryModelSend,
  beforeDispatch?: () => void,
): Promise<SidecarOutcome> {
  try { provider = routedProviderConfig(providerName, provider); }
  catch { return { text: "", sources: [], error: "routed sidecar provider configuration unavailable" }; }
  // Fail closed at executor time too: the plan already required a resolvable key, but the
  // config can change between plan and dispatch.
  let apiKey: string | undefined;
  try { apiKey = resolveProviderApiKey(provider.apiKey)?.trim(); }
  catch { return { text: "", sources: [], error: "routed sidecar credential unavailable" }; }
  if (!apiKey) {
    return { text: "", sources: [], error: `routed sidecar provider "${providerName}" has no resolvable API key` };
  }
  let url: string;
  try {
    url = provider.responsesPath === undefined
      ? openaiResponsesUrl(provider.baseUrl)
      : `${provider.baseUrl.replace(/\/$/, "")}${provider.responsesPath}`;
    const target = new URL(url);
    if (!(["http:", "https:"].includes(target.protocol)) || target.username || target.password) throw new Error();
  } catch { return { text: "", sources: [], error: "invalid routed sidecar endpoint" }; }
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${apiKey}`,
  };
  if (provider.headers) Object.assign(headers, provider.headers);
  const body = {
    model: settings.model,
    instructions: settings.describeImages ? BASE_INSTRUCTION + IMAGE_INSTRUCTION : BASE_INSTRUCTION,
    input: [{ type: "message", role: "user", content: [{ type: "input_text", text: query }] }],
    tools: [hostedTool],
    tool_choice: "auto",
    include: ["web_search_call.action.sources"],
    reasoning: { effort: settings.reasoning },
    max_output_tokens: 2048,
    stream: true,
  };
  const serializedBody = JSON.stringify(body);
  const sendTarget = {
    poolId: providerName, identityId: "", targetKey: `routed-web-search:${crypto.randomUUID()}`,
    estimate: { inputTokens: Math.max(1, estimateTokens(serializedBody, settings.model)), outputCeilingTokens: 2048 },
  };
  const send = providerFetch(provider, undefined, { providerName, modelId: settings.model, httpOnly: true, beforeDispatch });
  const linkedSignal = signalWithTimeout(settings.timeoutMs, abortSignal);
  const sidecarExit = sidecarEnter("web-search");
  const t0 = Date.now();
  try {
    const res = await fetchWithResetRetry(
      recovery => {
        const run = () => send(url, applyUpstreamRecoveryInit({
        method: "POST",
        headers,
        body: serializedBody,
        signal: linkedSignal.signal,
        // Credential-bearing: do not follow a cross-origin 3xx — the key rides Authorization.
        redirect: "manual",
        }, recovery));
        return dispatchSidecarSend ? dispatchSidecarSend(sendTarget, run) : run();
      },
      { abortSignal: linkedSignal.signal, label: "web-search-sidecar" },
    );
    const detachBodyGuard = cancelBodyOnAbort(res.body, linkedSignal.signal);
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      detachBodyGuard();
      console.warn(`[web-search] routed sidecar HTTP ${res.status} (${Date.now() - t0}ms)`);
      return { text: "", sources: [], error: `routed sidecar HTTP ${res.status}` };
    }
    try {
      const parsed = await parseSidecarSSE(res, { requireWebSearch: true });
      if (linkedSignal.signal.aborted) throw linkedSignal.signal.reason;
      if (parsed.error) return { text: "", sources: [], error: parsed.error === "provider did not execute web search"
        ? parsed.error : "routed sidecar search failed" };
      return parsed;
    } finally {
      detachBodyGuard();
    }
  } catch (e) {
    const kind = e instanceof Error && e.name === "TimeoutError" ? "timeout" : "connect_error";
    console.warn(`[web-search] routed sidecar ${kind} (${Date.now() - t0}ms)`);
    return { text: "", sources: [], error: `routed sidecar ${kind}` };
  } finally {
    sidecarExit();
    linkedSignal.cleanup();
  }
}
