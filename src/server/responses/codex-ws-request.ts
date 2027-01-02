import { codexWsIncrementalUploadEnabled } from "./codex-ws-incremental";
import {
  applyCodexRoutingHint,
  CODEX_RESPONSES_LITE_HEADER,
  CODEX_RESPONSES_LITE_METADATA_KEY,
} from "../../codex/forward-transport-headers";

/** Per-turn headers the WebSocket carries in `client_metadata` of each frame, not in the upgrade. */
export const CODEX_WS_FRAME_HEADERS = ["x-codex-turn-state", "x-codex-turn-metadata"] as const;

export const CODEX_RESPONSES_HTTP_URL = "https://chatgpt.com/backend-api/codex/responses";
export const CODEX_RESPONSES_WS_URL = "wss://chatgpt.com/backend-api/codex/responses";
export const WS_BETA = "responses_websockets=2026-02-06";
export const PRE_PARSED_CODEX_WS_BODY = Symbol("opencodex.pre-parsed-codex-ws-body");

export interface PreparedCodexWsRequest {
  /** Empty only while the incremental planner is choosing the outbound frame. */
  frameText: string;
  deferredCreate?: () => string;
  parsedFrame?: Record<string, unknown>;
  /** Captured before encoding. Incremental upload changes input and continuation state only. */
  serviceTier?: unknown;
  headers: Record<string, string>;
  /** Original HTTP body/framing/options with only the canonical routing hint re-derived. */
  httpInit: RequestInit;
  canonical: boolean;
  replayableOverHttp: boolean;
  model?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function applyLiteMetadata(body: Record<string, unknown>, headers: Headers): boolean {
  const metadata = body.client_metadata;
  // Native client metadata is a string map. Do not spread malformed input or
  // turn boolean/number values into plausible but invented protocol strings.
  if (metadata !== undefined && (!isRecord(metadata)
    || Object.values(metadata).some(value => typeof value !== "string"))) return false;
  const lite = headers.get(CODEX_RESPONSES_LITE_HEADER);
  if (lite === "true" || lite === "false") {
    body.client_metadata = { ...(metadata as Record<string, string> | undefined),
      [CODEX_RESPONSES_LITE_METADATA_KEY]: lite };
  }
  for (const name of CODEX_WS_FRAME_HEADERS) {
    const value = headers.get(name);
    const current = body.client_metadata as Record<string, string> | undefined;
    if (value !== null && !Object.hasOwn(current ?? {}, name)) {
      body.client_metadata = { ...current, [name]: value };
    }
  }
  const requestId = headers.get("x-client-request-id");
  if (codexWsIncrementalUploadEnabled() && requestId !== null) {
    body.client_metadata = { ...(body.client_metadata as Record<string, string> | undefined), "x-client-request-id": requestId };
  }
  return true;
}

/** Pure preparation; null keeps malformed requests on the existing HTTP fallback path. */
export function prepareCodexHttpInit(url: string, init: RequestInit): RequestInit {
  if (url !== CODEX_RESPONSES_HTTP_URL || typeof init.body !== "string") return init;
  const headers = new Headers(init.headers);
  let body: unknown;
  try { body = JSON.parse(init.body); } catch { /* malformed body cannot authorize a hint */ }
  applyCodexRoutingHint(headers, body);
  return { ...init, headers };
}

function createFrame(body: NonNullable<PreparedCodexWsRequest["parsedFrame"]>) {
  delete body.stream;

  return { ...body, type: "response.create" };
}

// Keep the HTTP text and the metadata fixed at admission, without retaining the parsed history.
function replayCreate(raw: string, frame: NonNullable<PreparedCodexWsRequest["parsedFrame"]>): () => string {
  const metadata = frame.client_metadata;

  return () => {
    const body: unknown = JSON.parse(raw);

    if (!isRecord(body)) throw new TypeError("Expected a Codex request object");

    if (metadata !== undefined) body.client_metadata = metadata;

    return JSON.stringify(createFrame(body));
  };
}

/** Null refuses only WS conversion; canonical HTTP normalization is independently reusable. */
export function prepareCodexWsRequest(url: string, init: RequestInit, deferCreate = false): PreparedCodexWsRequest | null {
  if (typeof init.body !== "string") return null;
  const initWithParsed = init as RequestInit & Record<symbol, unknown>;
  const preParsed = initWithParsed[PRE_PARSED_CODEX_WS_BODY];
  if (preParsed !== undefined) delete initWithParsed[PRE_PARSED_CODEX_WS_BODY];
  try {
    const parsed: unknown = isRecord(preParsed) ? preParsed : JSON.parse(init.body);
    if (!isRecord(parsed)) return null;
    const body = { ...parsed };
    const canonical = url === CODEX_RESPONSES_HTTP_URL;
    const httpHeaders = new Headers(init.headers);
    if (canonical) {
      if (!applyLiteMetadata(body, httpHeaders)) return null;
      applyCodexRoutingHint(httpHeaders, body);
    }
    const httpInit = { ...init, headers: httpHeaders };
    // WS is implicitly streaming; retain every other caller field except type.
    const parsedFrame = createFrame(body);

    const deferredCreate = deferCreate && canonical && codexWsIncrementalUploadEnabled()
      ? replayCreate(init.body, parsedFrame) : undefined;

    const frameText = deferredCreate ? "" : JSON.stringify(parsedFrame);
    const headers: Record<string, string> = {};
    httpHeaders.forEach((value, key) => {
      if (key === "content-type" || key === "content-length" || key === "accept" || key === "accept-encoding") return;
      headers[key] = value;
    });
    // Preserve the existing beta composition for both canonical and opted-in gateways.
    headers["openai-beta"] = headers["openai-beta"]
      ? headers["openai-beta"].includes("responses_websockets")
        ? headers["openai-beta"]
        : `${headers["openai-beta"]}, ${WS_BETA}`
      : WS_BETA;
    const replayableOverHttp = parsed.stream === true && parsed.background !== true
      && parsed.previous_response_id == null && parsed.conversation == null
      && !Object.hasOwn(parsed, "stream_id") && !Object.hasOwn(parsed, "generate");

    return { frameText, deferredCreate, parsedFrame, headers, httpInit, canonical, replayableOverHttp, serviceTier: body.service_tier,
      ...(typeof body.model === "string" ? { model: body.model } : {}) };
  } catch {
    return null;
  }
}
