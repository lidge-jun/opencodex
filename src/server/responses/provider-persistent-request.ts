import { hasProxyMode } from "../../config/provider-persistent-prompt";
import { decodeJwtPayload } from "../../oauth/chatgpt-tokens";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import { decodeRoutedModelId } from "../../providers/slug-codec";
import { configuredPersistentReasoning } from "../../reasoning-effort";
import { isBareOpenAiFamilyModel, type RouteResult } from "../../router";
import type { ResponsesRequestContext } from "./core-options";
import { captureSessionProvenance, requestTurnMetadata, type SessionProvenance } from "./hard-lock-session-provenance";
import { id, record } from "./provider-persistent-turns";

export function selectsNativePersistent(selector: unknown, provider: RouteResult["provider"] | undefined, model: string): boolean {
  return typeof selector === "string" && (isBareOpenAiFamilyModel(selector)
    || !!provider && (isCanonicalOpenAiForwardProvider(provider) || configuredPersistentReasoning(provider, model)));
}

export const hasGrantEntry = (provider: RouteResult["provider"] | undefined, model: string) =>
  !!provider?.modelPersistent && Object.hasOwn(provider.modelPersistent, model);

export function selectedRow(config: ResponsesRequestContext["config"], selector: unknown) {
  const slash = typeof selector === "string" ? selector.indexOf("/") : -1;
  const name = typeof selector === "string" && slash > 0 ? selector.slice(0, slash) : "";
  const provider = name && Object.hasOwn(config.providers, name) ? config.providers[name] : undefined;
  const model = typeof selector === "string" ? decodeRoutedModelId(selector.slice(slash + 1), Object.keys(provider?.modelPersistent ?? {})) : "";
  return { name, provider, model };
}

/** Codex may add telemetry to the body after serializing the header. Accept only that insertion. */
export function samplingProvenance(ctx: ResponsesRequestContext, body: Record<string, unknown>): SessionProvenance | undefined {
  const { req, options } = ctx;
  const key = "x-codex-turn-metadata";
  if (options.inboundTransport === "websocket" || !record(body.client_metadata)) return;
  const header = req.headers.get(key);
  const frame = body.client_metadata[key];
  if (!header || typeof frame !== "string" || frame.length <= header.length || frame.length > 8096) return;
  const data = requestTurnMetadata(body, req.headers, "websocket");
  const sample = data?.sampling_request_id;
  const previous = data?.predecessor_response_ids;
  if (typeof sample !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(sample)
    || previous !== undefined && (!Array.isArray(previous) || !previous.every(id))) return;
  const append = JSON.stringify({ sampling_request_id: sample, predecessor_response_ids: previous }).slice(1, -1);
  if (frame.replace("," + append, "") !== header) return;
  const source = captureSessionProvenance(req, ctx.config, options, { model: body.model, input: body.input });
  if (source?.metadata && source.metadata.sampling_request_id === undefined
    && source.metadata.predecessor_response_ids === undefined) return source;
}

export function fromSubagent(headers: Headers, ...metadata: (Readonly<Record<string, unknown>> | undefined)[]): boolean {
  return headers.has("x-openai-subagent") || headers.has("x-codex-parent-thread-id") || metadata.some(md => !!md
    && (md.thread_source === "subagent" || !!md.subagent_kind || !!md.subagent_header || !!md.parent_thread_id || !!md.parent_turn_id));
}

export function dropProxyMode(body: Record<string, unknown>): void {
  if (!Array.isArray(body.input) || !hasProxyMode(body.input)) return;
  body.input = body.input.filter(item => !hasProxyMode([item]));
}

export function hasNativePersistent(body: Record<string, unknown>, reasoning?: Record<string, unknown>) {
  const experiment = reasoning?.experimental;
  return body.reasoning_effort === "persistent" || (record(experiment) && Object.hasOwn(experiment, "persistent"));
}

/** Unverified claims tell callers apart. They grant nothing. */
/** The local account or API key behind a request. Another one never shares its turns. */
export const principal = (source: SessionProvenance | undefined, headers: Headers, thread: unknown): unknown =>
  source?.local && signedInAccount(headers, thread) || source?.ownKey;

function signedInAccount(headers: Headers, thread: unknown): unknown[] | undefined {
  const token = /^Bearer\s+(\S+)$/i.exec(headers.get("authorization")?.trim() ?? "")?.[1];
  const claims = token ? decodeJwtPayload(token) : undefined;
  if (!id(claims?.sub)) return;
  const auth = claims["https://api.openai.com/auth"];
  return ["account", claims.iss ?? null, claims.sub, record(auth) ? auth.chatgpt_account_id ?? null : null, thread];
}
