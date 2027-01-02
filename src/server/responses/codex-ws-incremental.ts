import { codexWsIncrementalUploadEnabled, onCodexWsIncrementalUploadDisabled } from "../../config/codex-ws-incremental-setting";
import { parseMediaDataUrl } from "../../lib/media-data-url";
import { audioContentFromRaw } from "../../responses/audio";
export { codexWsIncrementalUploadEnabled, setCodexWsIncrementalUpload } from "../../config/codex-ws-incremental-setting";
export const CODEX_WS_INCREMENTAL_IDLE_MS = 600_000;
export const CODEX_WS_INCREMENTAL_MAX_AGE_MS = 3_000_000;
const MAX_CONTEXT = 64 * 1024 * 1024;
const MAX_RETAINED = 128 * 1024 * 1024;
const INLINE_MEDIA_THRESHOLD = 4 * 1024;
let comparisonSecret: Uint8Array | undefined;
type Obj = Record<string, unknown>;
type State = { caller: string; envelope: string; items: string[]; outputStart: number; id: string; bytes: number };
const states = new Map<object, State>();
let retained = 0;
onCodexWsIncrementalUploadDisabled(() => { states.clear(); retained = 0; comparisonSecret = undefined; });
const counters = { fullCreates: 0, deltaCreates: 0, fullFrameBytes: 0, sentFrameBytes: 0,
  cold: 0, prefixMismatch: 0, envelopeChanged: 0, callerChanged: 0, unidentifiedCaller: 0, ineligible: 0, overMemoryLimit: 0 };
const record = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
function stable(v: unknown): string {
  if (Array.isArray(v)) return '[' + v.map(stable).join(',') + ']';
  if (record(v)) return objectKey(v);
  return JSON.stringify(v) ?? "null";
}
function objectKey(v: Obj, replacement?: { field: string; key: string }): string {
  return '{' + Object.keys(v).filter(k => v[k] !== undefined).sort()
    .map(k => JSON.stringify(k) + ':' + (k === replacement?.field ? replacement.key : stable(v[k]))).join(',') + '}';
}

type ComparisonSize = { bytes: number; pending?: { url: string; kind: string }[] };

// Only a typed media slot can substitute a key. Keep the original header, format,
// detail and every sibling field literal, including strings that look like media.
function mediaPartKey(part: unknown, size?: ComparisonSize): string {
  if (!record(part)) return stable(part);
  const kind = part.type === 'input_image' || part.type === 'computer_screenshot' ? 'image'
    : part.type === 'input_audio' ? 'audio' : part.type === 'input_video' ? 'video' : undefined;
  if (!kind) return stable(part);
  const field = kind + '_url';
  const url = part[field];
  if (typeof url !== 'string' || url.length <= INLINE_MEDIA_THRESHOLD) return stable(part);
  let payload: string;

  if (size?.pending && url.slice(0, 5).toLowerCase() === "data:" && url.includes(",")) {
    payload = url.slice(url.indexOf(",") + 1);
    size.pending.push({ url, kind });
  } else {
    const parsed = parseMediaDataUrl(url);

    if (parsed.ok && parsed.mime.startsWith(kind + '/')) payload = parsed.base64;
    else if (!parsed.ok && parsed.reason === 'not_data_url' && kind === 'audio'
      && audioContentFromRaw(url, part.format)?.data === url) payload = url;
    else return stable(part);
  }
  if (payload.length <= INLINE_MEDIA_THRESHOLD) return stable(part);

  // A literal JSON value cannot start with '#'. Bind the exact base64 spelling
  // using its ASCII byte length and an untruncated, process-local HMAC.
  comparisonSecret ??= crypto.getRandomValues(new Uint8Array(32));
  const mac = new Bun.CryptoHasher("sha256", comparisonSecret).update(payload).digest("hex");
  const tag = `#${payload.length}:${mac}:`;

  if (size) size.bytes += payload.length - tag.length;
  return objectKey(part, { field, key: tag + JSON.stringify(url.slice(0, url.length - payload.length)) });
}
function itemKey(item: unknown, size?: ComparisonSize): string {
  if (!record(item)) return stable(item);
  if (item.type === 'computer_call_output' && record(item.output) && item.output.type === 'computer_screenshot') {
    return objectKey(item, { field: 'output', key: mediaPartKey(item.output, size) });
  }
  const field = item.type === 'message' || (item.type === undefined && typeof item.role === 'string') ? 'content'
    : item.type === 'function_call_output' || item.type === 'custom_tool_call_output' ? 'output' : undefined;
  if (!field || !Array.isArray(item[field])) return stable(item);
  const parts = item[field].map(part => mediaPartKey(part, size));
  return objectKey(item, { field, key: '[' + parts.join(',') + ']' });
}

// An identical item already passed validation. On edits validate the new URLs
// before accepting their byte discount, without hashing the payloads a second time.
function inputKey(item: Obj, size: ComparisonSize, previous: string): string {
  const pending: { url: string; kind: string }[] = [];
  const trial = { bytes: 0, pending };
  const key = itemKey(item, trial);

  if (key !== previous) {
    for (const { url, kind } of pending) {
      const parsed = parseMediaDataUrl(url);

      if (!parsed.ok || !parsed.mime.startsWith(kind + '/')) return itemKey(item, size);
    }
  }

  size.bytes += trial.bytes;

  return key;
}

function outputItemKey(v: unknown): string {
  if (!record(v)) return stable(v);
  const item = { ...v };
  // Compare acknowledged output with its prepared replay form, which may omit server fields.
  // call_id, ciphertext, roles, content, tool arguments and every other field remain exact.
  if (['message', 'reasoning', 'function_call', 'custom_tool_call'].includes(String(item.type)) || typeof item.role === 'string') {
    delete item.id; delete item.status;
    if (record(item.metadata)) {
      const metadata = { ...item.metadata }; delete metadata.turn_id;
      if (Object.keys(metadata).length) item.metadata = metadata; else delete item.metadata;
    }
    if (record(item.internal_chat_message_metadata_passthrough)) {
      const metadata = { ...item.internal_chat_message_metadata_passthrough };
      delete metadata.turn_id; delete metadata.create_time;
      if (Object.keys(metadata).length) item.internal_chat_message_metadata_passthrough = metadata;
      else delete item.internal_chat_message_metadata_passthrough;
    }
  }
  if (item.type === 'reasoning' && Array.isArray(item.content) && item.content.length === 0) delete item.content;
  if (Array.isArray(item.content)) item.content = item.content.map(part => {
    if (!record(part)) return part;
    const p = { ...part };
    if (Array.isArray(p.annotations) && p.annotations.length === 0) delete p.annotations;
    if (Array.isArray(p.logprobs) && p.logprobs.length === 0) delete p.logprobs;
    return p;
  });
  return itemKey(item);
}
function envelopeKey(body: Obj): string {
  const value = { ...body };
  delete value.input; delete value.type;
  if (record(value.client_metadata)) {
    const metadata = { ...value.client_metadata };
    for (const key of ['turn_id', 'x-codex-turn-state', 'x-codex-turn-metadata', 'x-client-request-id']) delete metadata[key];
    value.client_metadata = metadata;
  }
  return stable(value);
}
/**
 * Namespace of the resolved data-plane principal. Unidentified requests send and seed no delta.
 */
export function codexWsCallerKey(principal: string | undefined): string | undefined {
  return principal ? `principal:${principal}` : undefined;
}

export type IncrementalPlan = { session: object; caller: string; frameText: string; fullFrameText: string; deferredCreate?: () => string; fullBytes: number; sentBytes: number;
  delta: boolean; envelope: string; items: string[]; retainable: boolean };

// The planner is an optimization only: a failure (for example a RangeError from deeply nested
// items) must forget that socket's prefix and fall back to a full frame, never escape into the
// caller after the session was reserved, where it would leave the pooled socket busy.
// A retained prefix belongs to the caller that created it: only the same admitted caller may
// continue it, and a request with no admitted caller neither continues nor seeds one.
export function prepareIncrementalFrame(session: object, fullFrame: string, caller: string | undefined, parsedFrame?: unknown,
  deferredCreate?: () => string): IncrementalPlan | undefined {
  try {
    return planIncrementalFrame(session, fullFrame, caller, parsedFrame, deferredCreate);
  } catch {
    forgetIncrementalSession(session);

    return undefined;
  }
}
export function clearIncrementalPlanFrames(plan: IncrementalPlan | undefined): void {
  if (!plan) return;
  plan.frameText = "";
  plan.fullFrameText = "";
  plan.deferredCreate = undefined;
}

function planIncrementalFrame(session: object, fullFrame: string, caller: string | undefined, parsedFrame?: unknown,
  deferredCreate?: () => string): IncrementalPlan | undefined {
  if (!codexWsIncrementalUploadEnabled()) return undefined;
  if (!caller) { counters.unidentifiedCaller++; forgetIncrementalSession(session); return undefined; }
  let body: unknown = parsedFrame;
  if (body === undefined) {
    try { body = JSON.parse(fullFrame); } catch { return undefined; }
  }
  if (!record(body) || body.type !== 'response.create' || !Array.isArray(body.input)
    || body.previous_response_id != null || body.background === true
    || Object.hasOwn(body, 'stream_id') || Object.hasOwn(body, 'generate')) {
    counters.ineligible++; forgetIncrementalSession(session); return undefined;
  }

  const prior = states.get(session);

  if (!prior && deferredCreate) fullFrame = JSON.stringify(body);
  const envelope = envelopeKey(body);
  const input = body.input;
  // Discount only the media bytes replaced in the comparison keys. The full
  // request and the actual send keep their original bytes for recovery and accounting.
  const size = { bytes: 0 };
  const prefix = prior?.caller === caller && prior.envelope === envelope ? prior : undefined;

  const items = input.map((item, index) => {
    const previous = prefix && index < prefix.outputStart ? prefix.items[index] : undefined;

    return previous?.includes('":#') && record(item) ? inputKey(item, size, previous) : itemKey(item, size);
  });

  // Sorting JSON keys preserves byte length. Restore the media bytes discounted above
  // and count the commas missing from the empty input array.
  const fullBytes = fullFrame ? Buffer.byteLength(fullFrame)
    : Buffer.byteLength(JSON.stringify({ ...body, input: [] })) + Math.max(0, items.length - 1)
      + items.reduce((bytes, item) => bytes + Buffer.byteLength(item), 0) + size.bytes;

  let frameText = "";
  let delta = false;
  if (!prior) counters.cold++;
  else if (prior.caller !== caller) counters.callerChanged++;
  else if (prior.envelope !== envelope) counters.envelopeChanged++;
  else if (items.length <= prior.items.length || !prior.items.every((item, i) =>
    item === (i < prior.outputStart ? items[i] : outputItemKey(input[i])))) counters.prefixMismatch++;
  else {
    const candidate = JSON.stringify({ ...body, previous_response_id: prior.id, input: body.input.slice(prior.items.length) });
    if (Buffer.byteLength(candidate) < fullBytes) { frameText = candidate; delta = true; }
  }
  // An in-flight turn invalidates the previous local prefix. Unknown completion never seeds reuse.
  forgetIncrementalSession(session);
  const retainable = fullBytes - size.bytes <= MAX_CONTEXT;

  if (!delta) frameText = fullFrame || JSON.stringify(body);

  return { session, caller, frameText, fullFrameText: delta ? fullFrame : frameText,
    deferredCreate: delta ? deferredCreate : undefined, fullBytes, sentBytes: Buffer.byteLength(frameText), delta,
    envelope, items: retainable ? items : [], retainable };
}
export function recordIncrementalDispatch(plan: IncrementalPlan): void {
  counters[plan.delta ? 'deltaCreates' : 'fullCreates']++;
  counters.fullFrameBytes += plan.fullBytes; counters.sentFrameBytes += plan.sentBytes;
}
export function completeIncrementalFrame(plan: IncrementalPlan, response: unknown): void {
  try { retainCompletedFrame(plan, response); } catch { forgetIncrementalSession(plan.session); }
}
function retainCompletedFrame(plan: IncrementalPlan, response: unknown): void {
  if (!codexWsIncrementalUploadEnabled() || !record(response) || response.status !== 'completed'
    || typeof response.id !== 'string' || !Array.isArray(response.output)) return;
  if (!plan.retainable) { counters.overMemoryLimit++; return; }
  const items = [...plan.items, ...response.output.map(outputItemKey)];
  const bytes = items.reduce((n, item) => n + Buffer.byteLength(item), Buffer.byteLength(plan.envelope));
  if (bytes > MAX_CONTEXT) { counters.overMemoryLimit++; return; }
  forgetIncrementalSession(plan.session);
  while (retained + bytes > MAX_RETAINED && states.size) forgetIncrementalSession(states.keys().next().value!);
  states.set(plan.session, { caller: plan.caller, envelope: plan.envelope, items,
    outputStart: plan.items.length, id: response.id, bytes }); retained += bytes;
}
export function forgetIncrementalSession(session: object): void {
  const state = states.get(session); if (!state) return;
  retained -= state.bytes; states.delete(session);
}
export function codexWsIncrementalStats() {
  return { enabled: codexWsIncrementalUploadEnabled(), ...counters, retainedBytes: retained, retainedSessions: states.size,
    idleRetentionMs: CODEX_WS_INCREMENTAL_IDLE_MS, maxSessionAgeMs: CODEX_WS_INCREMENTAL_MAX_AGE_MS,
    savedFrameBytes: counters.fullFrameBytes - counters.sentFrameBytes };
}
