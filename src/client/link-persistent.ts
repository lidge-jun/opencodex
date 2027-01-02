import { nativeModelSupportsPersistent } from "../codex/catalog/persistent-reasoning";
import { hasProxyMode } from "../config/provider-persistent-prompt";
import { exceedsJsonContainerLimit } from "../lib/json-container-count";
import { LINK_REQUEST_COMPRESSION_MAX_BYTES } from "../link/request-compression";
import { LINK_RELAY_PERSISTENT_HEADER, LINK_RELAY_RESPONSE_CANCEL_HEADER } from "../link/relay-auth";
import { isPersistentReasoningEffort } from "../reasoning-effort";
import { linkRequestPrepareBudget, readDeclaredBody } from "./link-request-compression";

// An earlier Home would run a cached Persistent selection as Max. The effort alone never refuses a turn, since
// Codex can carry it to a model without an opt-in. Keep in sync with native/ocx-child/src/relay/persistent.rs.
const field = "x-codex-turn-metadata";

function object(input: unknown): Record<string, unknown> | undefined {
  return typeof input === "object" && input !== null && !Array.isArray(input)
    ? input as Record<string, unknown> : undefined;
}
function parse(text: unknown) {
  if (typeof text !== "string") return;
  try { return object(JSON.parse(text)); } catch { return; }
}
function routedModel(selector: unknown): boolean {
  const slash = typeof selector === "string" ? selector.indexOf("/") : -1;
  return slash > 0 && !nativeModelSupportsPersistent((selector as string).slice(slash + 1));
}

/** JSON can spell the words with escapes. */
const mayHoldMode = (text: string) => text.includes("OpenCodex Persistent") || text.includes("\\u");

/** On a native model only the latest mode counts, because Codex replaces ours. */
function managed(body: Record<string, unknown>, header?: Record<string, unknown>): boolean {
  const reasoning = object(body.reasoning);
  const frame = parse(object(body.client_metadata)?.[field]);
  const selected = [reasoning?.effort, body.reasoning_effort, header?.reasoning_effort, frame?.reasoning_effort].some(isPersistentReasoningEffort)
    || object(reasoning?.experimental)?.persistent !== undefined;
  return selected && hasProxyMode(body.input, [body.model, header?.model, frame?.model].some(routedModel));
}

function managedBody(body: string | Uint8Array, header?: Record<string, unknown>): boolean | undefined {
  let text: string;
  try { text = typeof body === "string" ? body : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body); } catch { return; }
  if (!mayHoldMode(text)) return false;
  const parsed = exceedsJsonContainerLimit(text) ? undefined : parse(text);
  return parsed && managed(parsed, header);
}

/** The upgrade headers and earlier frames never describe the current request. */
export function needsPersistentHome(message: string): boolean {
  if (!mayHoldMode(message) || exceedsJsonContainerLimit(message)) return false;
  const body = parse(message);
  return body?.type === "response.create" && managed(body);
}

export function persistentRelayRoute(pathname: string): "catalog" | "turn" | "summary" | undefined {
  switch (pathname) {
    case "/v1/catalog": return "catalog";
    case "/v1/responses": return "turn";
    case "/v1/responses/compact": return "summary";
    default: return undefined;
  }
}

export function persistentChallengeHeaders(route: ReturnType<typeof persistentRelayRoute>, cancellable: boolean): Record<string, string> {
  return {
    ...(route === "catalog" || (route === "turn" && cancellable) ? { [LINK_RELAY_RESPONSE_CANCEL_HEADER]: "1" } : {}),
    ...(route ? { [LINK_RELAY_PERSISTENT_HEADER]: "1" } : {}),
  };
}

type Upload = { body: RequestInit["body"]; release?: () => void };

/** A compressed summary shows no selection, so it is relayed. Only raw bytes or a bounded copy are read,
 * before the first data header, and nothing is decompressed. */
export async function legacyHomeUpload(
  headers: Headers, body: RequestInit["body"], signal?: AbortSignal | null, compactV1 = false,
): Promise<Upload | null> {
  const turn = parse(headers.get(field));
  const selected = turn?.request_kind === "turn" && turn.reasoning_effort === "persistent";
  if (!selected && turn?.request_kind !== "compaction" && !compactV1) return { body };
  const refused = selected && routedModel(turn.model);
  const unread = refused ? null : { body };
  const encoding = headers.get("content-encoding")?.trim().toLowerCase();
  if (encoding && encoding !== "identity") return unread;
  if (typeof body === "string" || body instanceof Uint8Array) return managedBody(body, turn) ?? refused ? null : { body };
  const length = Number(headers.get("content-length"));
  if (!(body instanceof ReadableStream) || !signal
    || !Number.isSafeInteger(length) || length <= 0 || length > LINK_REQUEST_COMPRESSION_MAX_BYTES) return unread;
  const lease = await linkRequestPrepareBudget.acquire(2 * length, signal, 0);
  if (!lease) return unread;
  try {
    const raw = await readDeclaredBody(body, length, signal);
    if (!(managedBody(raw, turn) ?? refused)) return { body: raw, release: () => lease.release() };
  } catch (error) {
    lease.release();
    throw error;
  }
  lease.release();
  return null;
}

export function missingPersistentHome(): Response {
  return Response.json({ error: {
    type: "invalid_request_error", code: "provider_persistent_stopped",
    message: "This Home cannot confirm OpenCodex Persistent support. Update Home and sync before retrying this turn or summary.",
  } }, { status: 400, headers: { "x-should-retry": "false" } });
}
