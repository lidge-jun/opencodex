/*
 * Derived from rsvedant/opencode-windsurf-auth (src/cloud-direct/), MIT licensed,
 * Copyright (c) 2026 Vedant. The full notice is in ./index.ts.
 */
/** Cloud-direct streaming chat. */

import * as crypto from 'crypto';
import * as zlib from 'zlib';
import {
  frameConnectStream,
  iterFields,
  parseConnectFrames,
} from './wire.js';
import { getCachedUserJwt } from './auth.js';
import { getCachedCatalog, ModelNotAvailableError, type CacheEntry } from './catalog.js';
import { anySignal, cancelBodyOnAbort } from '../../../lib/abort.js';
import { parseRetryAfterFromMessage } from '../../../lib/retry-delay.js';
import { resolveDevinApiBaseUrl } from '../../../oauth/devin/api-base.js';
import { buildGetChatMessageRequest } from './chat-request.js';
import type { BuildArgs, ChatHistoryItem, ToolDef } from './chat-request.js';
export type { ChatHistoryItem, ContentPart, ToolDef } from './chat-request.js';
export {
  buildGetChatMessageRequestForTests,
  prepareToolDescriptionForCognition,
  sanitizeTextForCognitionForTests,
  sanitizeToolDescriptionForCognitionForTests,
} from './chat-request.js';

/** Connect-RPC streaming inactivity timeout. */
const CLOUD_STREAM_IDLE_MS = 120_000;
// Budget for the response HEADERS, which is not the same thing as a connect timeout. This timer is the
// only bound on that case once `timeout: 0` is set on the fetch, so it must not be removed.
const CLOUD_STREAM_HEADERS_DEFAULT_MS = 300_000;
/** Upper bound for the override, so a stray value cannot wedge a turn forever. */
const CLOUD_STREAM_HEADERS_MAX_MS = 1_800_000;
function cloudStreamHeadersMs(): number {
  const raw = process.env.OPENCODEX_DEVIN_TTFB_MS?.trim();
  if (!raw) return CLOUD_STREAM_HEADERS_DEFAULT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return CLOUD_STREAM_HEADERS_DEFAULT_MS;
  return Math.min(parsed, CLOUD_STREAM_HEADERS_MAX_MS);
}
/** Test seam for the headers budget; the resolver itself stays private. */
export const cloudStreamHeadersMsForTests = cloudStreamHeadersMs;
/** Maximum acceptable Connect-RPC frame length (16 MB). */
const MAX_FRAME_LEN = 16 * 1024 * 1024;
/** Bound the wire field before allocating its decoded UTF-8 string. */
const MAX_SIGNATURE_TYPE_BYTES = 4 * 1024;

/** Per-identity session/cascade ID cache. */
interface SessionIds {
  sessionId: string;
  cascadeId: string;
}

/** Hashed cache key for one Devin credential on one host, keeping raw tokens out of Map keys / heap dumps. */
export function devinCacheIdentity(apiKey: string, host: string): string {
  return crypto.createHash('sha256').update(`${host}\x1f${apiKey}`).digest('hex').slice(0, 16);
}
// Bounded the same way the adapter bounds its cascade-id map: a long-running proxy sees one entry per
// (host, api_key) pair, and nothing ever evicted them.
const SESSION_CACHE_MAX = 256;
const sessionCache = new Map<string, SessionIds>();
function getOrAllocateSessionIds(apiKey: string, host: string, cascadeIdOverride?: string): SessionIds {
  const key = devinCacheIdentity(apiKey, host);
  let ids = sessionCache.get(key);
  if (!ids) {
    ids = {
      sessionId: crypto.randomUUID(),
      cascadeId: cascadeIdOverride ?? allocateCascadeId(),
    };
    if (sessionCache.size >= SESSION_CACHE_MAX) {
      const oldest = sessionCache.keys().next().value;
      if (oldest !== undefined) sessionCache.delete(oldest);
    }
    sessionCache.set(key, ids);
  } else if (cascadeIdOverride && ids.cascadeId !== cascadeIdOverride) {
    // Caller explicitly requested a different cascadeId — honor it.
    ids = { sessionId: ids.sessionId, cascadeId: cascadeIdOverride };
    sessionCache.set(key, ids);
  }
  return ids;
}

/** Drop the cached session for ONE identity, after that account signs out or is switched away from. */
export function invalidateSessionIdentity(identity: string): void {
  sessionCache.delete(identity);
}

/** Allocate a fresh cascade UUID. */
export function allocateCascadeId(): string {
  return crypto.randomUUID();
}

/** Streaming event emitted by the cloud-direct chat loop. */
export type CloudChatEvent =
  | { kind: 'text'; text: string }
  | { kind: 'reasoning'; text: string }
  /** `delta_signature` — the opaque attestation for the reasoning this turn produced. */
  | { kind: 'reasoning_signature'; signature: string; signatureType?: string }
  | { kind: 'tool_call_start'; id: string; name: string }
  | {
      kind: 'tool_call_args';
      argsDelta: string;
      /**
       * Tool-call id this delta belongs to, when the cloud surfaced one in this frame. If Cognition
       * ever interleaves args across calls, the consumer should prefer `id` over the rolling
       * lastToolCallId.
       */
      id?: string;
    }
  // Note: there is no `tool_call_end` event. Consumers should treat each `tool_call_start` as ending the
  // previous call.
  | { kind: 'finish'; reason: 'stop' | 'tool_calls' | 'length' | 'content_filter' }
  | {
      kind: 'usage';
      promptTokens?: number;
      completionTokens?: number;
      totalTokens?: number;
      /** Tokens served from the cache. */
      cachedInputTokens?: number;
      /** Tokens written to the cache on this request (Anthropic-style). */
      cacheCreationInputTokens?: number;
      /** Reasoning tokens (gpt-5-x reasoning models, Claude thinking variants). */
      reasoningTokens?: number;
    };


/** Decode a single streaming ChatMessage proto frame into one or more CloudChatEvents. */
export function* decodeChatFrame(proto: Buffer): Generator<CloudChatEvent> {
  // Field 7 is `ModelUsageStats`, the authoritative per-turn accounting, and field 28 is
  // `response_dimension_groups` — the rows the IDE renders.
  let authoritativeUsage: CloudChatEvent | null = null;
  for (const f of iterFields(proto)) {
    if (f.num === 7 && f.wire === 2 && Buffer.isBuffer(f.value)) {
      authoritativeUsage = decodeModelUsageStats(f.value as Buffer);
      if (authoritativeUsage) break;
    }
  }
  if (authoritativeUsage) yield authoritativeUsage;
  let signatureType: string | undefined;
  for (const f of iterFields(proto)) {
    if (f.num === 21 && f.wire === 2 && Buffer.isBuffer(f.value) && f.value.length <= MAX_SIGNATURE_TYPE_BYTES) signatureType = f.value.toString('utf8') || undefined;
  }
  for (const f of iterFields(proto)) {
    if (f.num === 3 && f.wire === 2 && Buffer.isBuffer(f.value)) {
      // Visible delta_text — what the user should SEE in the chat.
      const s = (f.value as Buffer).toString('utf8');
      if (s) yield { kind: 'text', text: s };
    } else if (f.num === 9 && f.wire === 2 && Buffer.isBuffer(f.value)) {
      // Internal thinking / chain-of-thought. Surface as `reasoning` so
      // @ai-sdk consumers (opencode TUI) render it in a collapsed grey
      // block instead of inline with the answer.
      const s = (f.value as Buffer).toString('utf8');
      if (s) yield { kind: 'reasoning', text: s };
    } else if (f.num === 10 && f.wire === 2 && Buffer.isBuffer(f.value)) {
      const s = (f.value as Buffer).toString('utf8');
      // #21 delta_signature_type arrives in the same frame; the prompt replays it as #18.
      if (s) yield { kind: 'reasoning_signature', signature: s, ...(signatureType ? { signatureType } : {}) };
    } else if (f.num === 6 && f.wire === 2 && Buffer.isBuffer(f.value)) {
      let id: string | undefined;
      let name: string | undefined;
      let argsDelta: string | undefined;
      for (const sf of iterFields(f.value as Buffer)) {
        if (sf.wire === 2 && Buffer.isBuffer(sf.value)) {
          const s = (sf.value as Buffer).toString('utf8');
          if (sf.num === 1) id = s;
          else if (sf.num === 2) name = s;
          else if (sf.num === 3) argsDelta = s;
        }
      }
      if (id !== undefined && name !== undefined) {
        yield { kind: 'tool_call_start', id, name };
      }
      if (argsDelta !== undefined) {
        // Pass through `id` when this frame carries one (Cognition only sets it on the start frame today,
        // but defending against future interleaving).
        yield { kind: 'tool_call_args', argsDelta, ...(id !== undefined ? { id } : {}) };
      }
    } else if (f.num === 5 && f.wire === 0) {
      const v = Number(f.value);
      // exa.codeium_common_pb.StopReason → OpenAI finish_reason.
      let reason: 'stop' | 'tool_calls' | 'length' | 'content_filter' = 'stop';
      if (v === 10) reason = 'tool_calls';
      else if (v === 11) reason = 'content_filter';
      else if (v === 1 || v === 3) reason = 'length';
      // else stays 'stop' for 0/2/4-9/12/13
      yield { kind: 'finish', reason };
    } else if (f.num === 28 && f.wire === 2 && Buffer.isBuffer(f.value)) {
      if (authoritativeUsage) continue;
      const usage = decodeUsageBlock(f.value as Buffer);
      if (usage) yield usage;
    }
  }
}

/** UsageStats block at proto field #28. */
function decodeUsageBlock(buf: Buffer): CloudChatEvent | null {
  let promptTokens: number | undefined;
  let completionTokens: number | undefined;
  let cachedInputTokens: number | undefined;
  let cacheCreationInputTokens: number | undefined;
  let reasoningTokens: number | undefined;

  for (const f of iterFields(buf)) {
    // Each UsageEntry lives at field 2 (repeated). Field 1 is the block label
    // ("Token Usage"); skip.
    if (f.num !== 2 || f.wire !== 2 || !Buffer.isBuffer(f.value)) continue;

    // Observed entry shape: UsageEntry { #4 (sub-message) { #1 label = "Input tokens" / "Output tokens"
    // #2 (fixed32) value (IEEE 754 LE float — count as float) #3 unit = " token" #4 unit_plural = "
    // tokens" } #5 metric_id = "input_tokens" / "output_tokens" / "cached_input_tokens" / ... }
    let entryMetric: string | undefined;
    let entryValue: number | undefined;
    for (const sf of iterFields(f.value as Buffer)) {
      if (sf.num === 5 && sf.wire === 2 && Buffer.isBuffer(sf.value)) {
        entryMetric = (sf.value as Buffer).toString('utf8');
      } else if (sf.num === 4 && sf.wire === 2 && Buffer.isBuffer(sf.value)) {
        // Recurse into the displayed-dimension submessage to pull the fixed32
        // value at its field 2.
        for (const ssf of iterFields(sf.value as Buffer)) {
          if (ssf.num === 2 && ssf.wire === 5 && Buffer.isBuffer(ssf.value)) {
            entryValue = (ssf.value as Buffer).readFloatLE(0);
            break;
          }
        }
      }
    }
    if (entryMetric && entryValue !== undefined && Number.isFinite(entryValue)) {
      const n = Math.round(entryValue);
      if (entryMetric === 'input_tokens') promptTokens = n;
      else if (entryMetric === 'output_tokens') completionTokens = n;
      else if (entryMetric === 'cached_input_tokens' || entryMetric === 'cache_read_input_tokens') {
        cachedInputTokens = (cachedInputTokens ?? 0) + n;
      } else if (entryMetric === 'cache_creation_input_tokens') {
        cacheCreationInputTokens = (cacheCreationInputTokens ?? 0) + n;
      } else if (entryMetric === 'reasoning_tokens' || entryMetric === 'output_reasoning_tokens') {
        reasoningTokens = (reasoningTokens ?? 0) + n;
      }
    }
  }
  if (promptTokens === undefined && completionTokens === undefined) return null;
  // totalTokens reflects what OpenAI's API counts as billable: input + output.
  const total = (promptTokens ?? 0) + (completionTokens ?? 0);
  return {
    kind: 'usage',
    promptTokens,
    completionTokens,
    totalTokens: total > 0 ? total : undefined,
    cachedInputTokens,
    cacheCreationInputTokens,
    reasoningTokens,
  };
}

/** `exa.codeium_common_pb.ModelUsageStats` at GetChatMessageResponse field 7. */
export function decodeModelUsageStats(buf: Buffer): CloudChatEvent | null {
  let wireInput: number | undefined;
  let output: number | undefined;
  let cacheWrite: number | undefined;
  let cacheRead: number | undefined;
  for (const f of iterFields(buf)) {
    if (f.wire !== 0) continue;
    const n = Number(f.value);
    if (!Number.isFinite(n) || n < 0) continue;
    if (f.num === 2) wireInput = n;
    else if (f.num === 3) output = n;
    else if (f.num === 4) cacheWrite = n;
    else if (f.num === 5) cacheRead = n;
  }
  if (wireInput === undefined && output === undefined && cacheRead === undefined && cacheWrite === undefined) {
    return null;
  }
  const read = cacheRead ?? 0;
  const write = cacheWrite ?? 0;
  const rawInput = wireInput ?? 0;
  const promptTokens = rawInput >= read + write ? rawInput : rawInput + read + write;
  const completionTokens = output ?? 0;
  const total = promptTokens + completionTokens;
  return {
    kind: 'usage',
    promptTokens,
    completionTokens,
    totalTokens: total > 0 ? total : undefined,
    cachedInputTokens: cacheRead,
    cacheCreationInputTokens: cacheWrite,
    reasoningTokens: undefined,
  };
}

export interface CloudChatRequest {
  /** Persistent OAuth-issued api_key (`devin-session-token$<JWT>`). */
  apiKey: string;
  /** Pre-resolved API server URL from RegisterUser (falls back to default). */
  apiServerUrl?: string;
  /** Model UID — e.g. `swe-1-6`, `kimi-k2-6`, `claude-opus-4-7-medium`. */
  modelUid: string;
  /** Chat history. */
  messages: ChatHistoryItem[];
  /** Tool definitions available to the model. */
  tools?: ToolDef[];
  /** Cascade ID — reuse across turns of the same conversation. */
  cascadeId?: string;
  /** Trajectory ID — reuse across sequential turns of one conversation. */
  trajectoryId?: string;
  /** Optional sampling overrides. */
  completionOpts?: BuildArgs['completionOpts'];
  /** Override request_type (default = 5, CASCADE). */
  requestType?: number;
  /** Catalog the caller already resolved this turn. */
  catalog?: CacheEntry | null;
  /** Abort signal — closes the fetch stream. */
  signal?: AbortSignal;
  /** Executor for the inference POST only; catalog and JWT RPCs retain their own transport. */
  executor?: typeof globalThis.fetch;
}

export class CloudChatError extends Error {
  constructor(
    message: string,
    public readonly code?: string,
    public readonly traceId?: string,
    /** Upstream HTTP status, when the failure was a status line rather than a Connect trailer. */
    public readonly status?: number,
    // Provider-stated recovery delay in seconds. The trailer parser extracts it while the raw upstream
    // text is still available, because the thrown message is content-free: the stated-reset retry reads
    // this typed field instead of scraping untrusted trailer text out of error.message.
    public readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = 'CloudChatError';
  }
}

const TRACE_ID_RE = /\(trace ID: ([0-9a-f]+)\)/i;
const SAFE_CONNECT_CODES = new Set([
  'canceled', 'unknown', 'invalid_argument', 'deadline_exceeded', 'not_found', 'already_exists',
  'permission_denied', 'resource_exhausted', 'failed_precondition', 'aborted', 'out_of_range',
  'unimplemented', 'internal', 'unavailable', 'data_loss', 'unauthenticated',
]);

function safeConnectCode(value: unknown): string | undefined {
  return typeof value === 'string' && SAFE_CONNECT_CODES.has(value) ? value : undefined;
}

/** A quota refusal Cognition delivers as `permission_denied`. */
const TRAILER_QUOTA_RE = /\b(?:limit will reset|rate limit|quota exceeded|out of credits)\b/i;

// Spent-window wording. A `failed_precondition` trailer is a 429 only with this evidence, and only this
// evidence earns the synthesized "usage limit reached" label: an ordinary rate limit or a per-minute
// "quota exceeded" stays out of both.
const TRAILER_EXHAUSTED_RE = /\b(?:usage limit (?:has been )?reached|out of credits|(?:weekly|monthly|daily|usage(?:\s+window)?)\s+(?:usage\s+)?quota (?:has been|is) exhausted|usage window (?:has been|is) exhausted)\b/i;
const TRAILER_TRANSIENT_LIMIT_RE = /\b(?:per[-\s](?:minute|hour)|rate)\b/i;

function isSpentTrailerWindow(message: string): boolean {
  return TRAILER_EXHAUSTED_RE.test(message) && !TRAILER_TRANSIENT_LIMIT_RE.test(message);
}

/**
 * Connect error code to HTTP status. Without this only the HTTP status line reached the adapter, so a
 * cap or an expired credential delivered as an EOS trailer fell through to
 * `inferHttpStatusFromAdapterMessage` and became a generic 502 — which is not retryable-with-backoff,
 * not an auth prompt, and not something core's failover acts on.
 */
export function connectTrailerHttpStatus(code: string | undefined, message: string): number | undefined {
  if (code === 'permission_denied' && (TRAILER_QUOTA_RE.test(message) || isSpentTrailerWindow(message))) return 429;
  if (code === 'failed_precondition' && isSpentTrailerWindow(message)) return 429;
  switch (code) {
    case 'unauthenticated': return 401;
    case 'permission_denied': return 403;
    case 'resource_exhausted': return 429;
    case 'not_found': return 404;
    case 'unavailable': return 503;
    case 'deadline_exceeded': return 504;
    case 'unimplemented': return 501;
    case 'invalid_argument':
    case 'failed_precondition':
    case 'out_of_range': return 400;
    case 'internal':
    case 'unknown':
    case 'data_loss': return 502;
    default: return undefined;
  }
}

/** Stream chat events from the cloud. */
export async function* streamChatEvents(req: CloudChatRequest): AsyncGenerator<CloudChatEvent> {
  // The api-server host comes from RegisterUser through the credential store.
  // Validate it here too: this request body carries the api_key, so an
  // unallowlisted host is credential exfiltration rather than a wrong endpoint.
  const host = resolveDevinApiBaseUrl(req.apiServerUrl);
  // The hosted chat path does not require the short-lived user_jwt; the working
  // reference omits it by default. Minting it is opt-in so a mint failure or a
  // JWT the chat service does not accept cannot break every turn.
  const userJwt = process.env.OPENCODEX_DEVIN_SEND_USER_JWT === "1"
    ? await getCachedUserJwt(req.apiKey, host, req.signal)
    : undefined;
  // Opt-in: extend the blocklist rewrite to data surfaces too.
  const sanitizeDataSurfaces = process.env.OPENCODEX_DEVIN_SANITIZE_DATA_SURFACES === "1";

  // Pre-flight: consult the per-account model catalog.
  const catalog = req.catalog !== undefined
    ? req.catalog
    : await getCachedCatalog(req.apiKey, host, req.signal).catch(() => null);
  if (catalog && catalog.byUid.size > 0) {
    const entry = catalog.byUid.get(req.modelUid);
    if (!entry) {
      throw new ModelNotAvailableError(req.modelUid, req.modelUid, 'not_listed');
    }
    if (entry.disabled) {
      throw new ModelNotAvailableError(req.modelUid, entry.label, 'disabled');
    }
  }

  // Reuse session + cascade ids across calls for the same (apiKey, host).
  const sessionIds = getOrAllocateSessionIds(req.apiKey, host, req.cascadeId);

  const proto = buildGetChatMessageRequest({
    apiKey: req.apiKey,
    userJwt,
    modelUid: req.modelUid,
    messages: req.messages,
    tools: req.tools,
    sanitizeDataSurfaces,
    cascadeId: sessionIds.cascadeId,
    sessionId: sessionIds.sessionId,
    trajectoryId: req.trajectoryId,
    requestId: BigInt(Date.now()),
    triggerId: crypto.randomUUID(),
    requestType: req.requestType,
    completionOpts: req.completionOpts,
  });
  // The request envelope goes up uncompressed. A gzipped GetChatMessage frame is rejected with the same
  // opaque `invalid_argument: an internal error occurred` the short fingerprint produces, and it is one
  // of three things that have to be right together — the other two are the doubled Basic credential and
  // the 732-character Metadata #31.
  const framed = frameConnectStream(proto, false);
  const body = new Blob([new Uint8Array(framed)], { type: "application/connect+proto" });

  // Compose the caller signal with a deadline on the response HEADERS.
  const ttfbController = new AbortController();
  const headersMs = cloudStreamHeadersMs();
  // Abort with no reason and remember that we are the one who fired.
  let headersDeadlineFired = false;
  const ttfbTimer = setTimeout(() => {
    headersDeadlineFired = true;
    ttfbController.abort();
  }, headersMs);
  const ttfbSignal = ttfbController.signal;
  // Compose req.signal + ttfbSignal.
  const composed = req.signal ? anySignal([req.signal, ttfbSignal]) : undefined;
  const initialSignal: AbortSignal = composed?.signal ?? ttfbSignal;

  let resp: Response;
  try {
    resp = await (req.executor ?? globalThis.fetch)(`${host}/exa.api_server_pb.ApiServerService/GetChatMessage`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/connect+proto',
        'Connect-Protocol-Version': '1',
        'Connect-Accept-Encoding': 'gzip',
        // The credential is the session token doubled and dash-joined. A single
        // copy is refused with permission_denied. The protobuf body keeps one
        // copy, in Metadata #3.
        Authorization: `Basic ${req.apiKey}-${req.apiKey}`,
        'User-Agent': 'connect-es/2.0.0',
        Accept: '*/*',
      },
      body,
      redirect: 'error',
      signal: initialSignal,
      // Bun applies its own fetch idle timeout (~5 minutes) on top of ours.
      timeout: 0,
    } as RequestInit);
  } catch (err) {
    if (headersDeadlineFired) {
      // Ours, not the upstream failing.
      throw new CloudChatError(
        `cloud-direct: no response headers within ${headersMs}ms`,
        undefined,
        undefined,
        504,
      );
    }
    throw err;
  } finally {
    clearTimeout(ttfbTimer);
    // The composed signal only guards the headers hop; the body is cancelled
    // through cancelBodyOnAbort below. Detaching here keeps a long-lived caller
    // signal from collecting one listener per turn.
    composed?.cleanup();
  }

  if (!resp.ok) {
    // The body is not echoed into the message. A cap or an expired credential delivered instead as a
    // Connect EOS trailer is mapped by connectTrailerHttpStatus at the trailer sites below.
    const error = new CloudChatError(`GetChatMessage failed (HTTP ${resp.status})`, undefined, undefined, resp.status);
    // No consumer will drain this body. Cancellation must neither replace the
    // status error nor delay it if a transport's cancel promise never settles.
    try {
      void resp.body?.cancel(error).catch(() => undefined);
    } catch { /* Non-conforming streams can throw synchronously from cancel. */ }
    throw error;
  }
  if (!resp.body) {
    throw new CloudChatError('GetChatMessage response had no body stream');
  }

  // Cancel the body when the client goes away.
  const detachBodyCancel = cancelBodyOnAbort(resp.body, req.signal);

  // Incremental parsing. We previously did `pending = Buffer.concat([pending, chunk])` per chunk — O(n²)
  // over a long stream because every chunk copies every buffered byte again.
  const chunkQueue: Buffer[] = [];
  let queuedBytes = 0;
  // Bun + Node ReadableStream readers diverge on the type-level shape
  // (Bun's includes a `readMany` method); both work the same at runtime.
  const reader = resp.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  let trailerError: { code?: string; message: string; opaqueDenial: boolean; retryAfterSeconds?: number; traceId?: string } | null = null;
  let sawEos = false;

  /** Try to read the next `n` bytes from the chunk queue WITHOUT consuming them. */
  function peek(n: number): Buffer | null {
    if (queuedBytes < n) return null;
    if (chunkQueue.length === 1 && chunkQueue[0].length >= n) {
      return chunkQueue[0].slice(0, n);
    }
    // Cross-chunk peek — concat just the prefix we need.
    const parts: Buffer[] = [];
    let remaining = n;
    for (const c of chunkQueue) {
      if (remaining <= 0) break;
      if (c.length <= remaining) {
        parts.push(c);
        remaining -= c.length;
      } else {
        parts.push(c.slice(0, remaining));
        remaining = 0;
      }
    }
    return Buffer.concat(parts, n);
  }

  /** Drop the first `n` bytes from the chunk queue. */
  function drop(n: number): void {
    queuedBytes -= n;
    if (queuedBytes === 0) {
      chunkQueue.length = 0;
      return;
    }
    let remaining = n;
    let consumed = 0;
    while (remaining > 0 && consumed < chunkQueue.length) {
      const head = chunkQueue[consumed];
      if (head.length <= remaining) {
        consumed++;
        remaining -= head.length;
      } else {
        chunkQueue[consumed] = head.slice(remaining);
        remaining = 0;
      }
    }
    if (consumed > 0) {
      chunkQueue.copyWithin(0, consumed);
      chunkQueue.length -= consumed;
    }
  }

  // Track the idle timer at outer scope so the finally block can clear it regardless of how we exit the
  // read loop (clean done, throw, etc).
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  try {
    const resetIdle = (): Promise<{ value?: Uint8Array; done: boolean }> => {
      if (idleTimer) clearTimeout(idleTimer);
      const idleController = new AbortController();
      idleTimer = setTimeout(
        () => idleController.abort(new Error(`cloud-direct: idle timeout (${CLOUD_STREAM_IDLE_MS}ms with no bytes)`)),
        CLOUD_STREAM_IDLE_MS,
      );
      // Race the reader.read() against idle abort.
      return new Promise((resolve, reject) => {
        let settled = false;
        const settle = (fn: () => void): void => {
          if (settled) return;
          settled = true;
          fn();
        };
        const readP = reader.read();
        // Defensive: swallow any post-race rejection. If the outer promise
        // already settled via the abort listener, we still need a handler
        // attached to readP or Node logs an unhandledRejection.
        readP.catch(() => { /* swallowed; outer promise already rejected */ });

        idleController.signal.addEventListener('abort', () => {
          try { void resp.body?.cancel(idleController.signal.reason ?? new Error('idle abort')); } catch { /* */ }
          settle(() => reject(idleController.signal.reason ?? new Error('idle abort')));
        }, { once: true });

        readP.then(
          (v) => settle(() => resolve(v)),
          (e) => settle(() => reject(e)),
        );
      });
    };

    while (true) {
      const { value, done } = await resetIdle();
      if (done) break;
      if (value) {
        chunkQueue.push(Buffer.from(value));
        queuedBytes += value.length;
      }

      // Drain every complete frame currently buffered.
      while (queuedBytes >= 5) {
        const header = peek(5);
        if (!header) break;
        const flags = header[0];
        const len = header.readUInt32BE(1);
        // Cap frame length to prevent memory exhaustion from a corrupt/malicious
        // length prefix. 16MB is well above any legitimate Connect-RPC frame.
        if (len > MAX_FRAME_LEN) {
          throw new CloudChatError(`Connect frame length ${len} exceeds ${MAX_FRAME_LEN} byte cap`);
        }
        if (queuedBytes < 5 + len) break; // frame still arriving
        drop(5);
        const raw = peek(len) ?? Buffer.alloc(0);
        drop(len);

        let payload = raw;
        if (flags & 0x01) {
          try {
            // MAX_FRAME_LEN caps the COMPRESSED frame, so without an output cap a 16 MiB gzip frame can
            // still inflate to gigabytes.
            payload = zlib.gunzipSync(raw, { maxOutputLength: MAX_FRAME_LEN });
          } catch (gzipErr) {
            const code = (gzipErr as NodeJS.ErrnoException).code;
            if (code === 'ERR_BUFFER_TOO_LARGE') {
              throw new CloudChatError(`Connect frame inflates past the ${MAX_FRAME_LEN} byte cap`, 'frame_too_large');
            }
            // Corrupt compressed frame — surface as a CloudChatError instead
            // of falling through and re-parsing raw gzip bytes as proto
            // (which used to misparse silently downstream).
            throw new CloudChatError(`Connect frame gunzip failed: ${(gzipErr as Error).message}`);
          }
        }
        const eos = (flags & 0x02) !== 0;

        if (eos) {
          sawEos = true;
          // Trailer: {} on success, {"error":{code,message}} on failure.
          const text = payload.toString('utf8');
          if (text && text.includes('"error"')) {
            let code: string | undefined;
            let message = '';
            try {
              const j = JSON.parse(text) as { error?: { code?: string; message?: string } };
              code = safeConnectCode(j.error?.code);
              if (typeof j.error?.message === 'string') message = j.error.message;
            } catch { /* malformed trailers still become a content-free error */ }
            const traceMatch = message.match(TRACE_ID_RE);
            trailerError = {
              code,
              message,
              opaqueDenial: /an internal error occurred/i.test(message),
              // Parsed here, where the raw text still exists: the thrown error
              // is content-free, so the stated-reset retry consumes this typed
              // field rather than the upstream sentence.
              retryAfterSeconds: parseRetryAfterFromMessage(message),
              traceId: traceMatch?.[1],
            };
          }
          continue;
        }
        yield* decodeChatFrame(payload);
      }
    }
  } finally {
    // Always clear the idle timer.
    if (idleTimer) clearTimeout(idleTimer);
    // Cancel the underlying body stream on any non-clean exit so the TCP connection is released.
    try { reader.releaseLock(); } catch { /* */ }
    try { void resp.body?.cancel(); } catch { /* */ }
  }

  if (trailerError) {
    // Cognition uses `permission_denied: "an internal error occurred (trace ID: …)"` as a catch-all for
    // "your account can't run this model" — same root cause issue #14 reported. Raw trailer messages
    // never leave this parser: they can reflect the credential carried by the request.
    const isOpaqueDenial =
      (trailerError.code === 'permission_denied' || trailerError.code === 'invalid_argument') &&
      trailerError.opaqueDenial;
    if (isOpaqueDenial) {
      const enriched =
        `Cognition denied this request for model "${req.modelUid}" with the opaque ` +
        `"an internal error occurred" message, which it uses for both a malformed ` +
        `request and a refused one. In practice this has meant the request, not ` +
        `the account: the same sentence came back for every turn until the ` +
        `CompletionConfiguration tag map was corrected, and a temperature of ` +
        `exactly 0 still produces it. Check the request before the plan — ` +
        `tests/providers/devin-hardening.test.ts pins the field layout the ` +
        `service accepts. If the request is unchanged and this is new, the ` +
        `account's model access is the next thing to check. ` +
        `(cloud trace ID: ${trailerError.traceId ?? 'n/a'})`;
      throw new CloudChatError(
        enriched,
        trailerError.code,
        trailerError.traceId,
        connectTrailerHttpStatus(trailerError.code, trailerError.message),
        trailerError.retryAfterSeconds,
      );
    }
    // Cognition also returns `permission_denied` when a tool description contains a blocklisted phrase
    // that the sanitizer above did not catch (e.g. Cognition added a new phrase). Asserting it for every
    // permission_denied sent users to inspect a tool table that had nothing to do with an ordinary ACL or
    // tier denial.
    if (trailerError.code === 'permission_denied' && (req.tools?.length ?? 0) > 0) {
      const enriched =
        `Cognition denied this request (permission_denied). If tool descriptions ` +
        `are present, a blocklisted phrase may have triggered this — see the ` +
        `COGNITION_BLOCKLIST_REWRITES table in cloud-direct/chat.ts. A phrase ` +
        `quoted inside history data (message text, thinking, tool-call args) can ` +
        `also trip it; OPENCODEX_DEVIN_SANITIZE_DATA_SURFACES=1 extends the ` +
        `rewrite to those surfaces at the cost of altering quoted content. ` +
        `(cloud trace ID: ${trailerError.traceId ?? 'n/a'})`;
      throw new CloudChatError(
        enriched,
        trailerError.code,
        trailerError.traceId,
        connectTrailerHttpStatus(trailerError.code, trailerError.message),
        trailerError.retryAfterSeconds,
      );
    }
    // Raw trailer messages never leave this parser: they can reflect the credential carried by the
    // request. The allowlisted code and the hex trace id are the only upstream-controlled fields that
    // reach the error.
    const isQuotaExhausted = connectTrailerHttpStatus(trailerError.code, trailerError.message) === 429
      && isSpentTrailerWindow(trailerError.message);
    const quotaSuffix = isQuotaExhausted ? ': usage limit reached' : '';
    throw new CloudChatError(
      `Cognition chat failed${trailerError.code ? ` (${trailerError.code}${quotaSuffix})` : ''} ` +
      `(cloud trace ID: ${trailerError.traceId ?? 'n/a'})` +
      (trailerError.retryAfterSeconds === undefined
        ? ''
        : `; retry after ~${trailerError.retryAfterSeconds}s`),
      trailerError.code,
      trailerError.traceId,
      connectTrailerHttpStatus(trailerError.code, trailerError.message),
      trailerError.retryAfterSeconds,
    );
  }
  // Truncation detection: the cloud always terminates a successful stream with an EOS trailer.
  detachBodyCancel();
  if (req.signal?.aborted) {
    // The caller cancelled. The missing EOS trailer is the expected consequence
    // of that cancellation, not evidence that the cloud dropped the response.
    return;
  }
  if (!sawEos) {
    throw new CloudChatError(
      `Cloud stream ended without EOS trailer (${queuedBytes} bytes orphaned). ` +
      `Connection likely dropped mid-response.`,
      'truncated_stream',
    );
  }
}

/** Back-compat: yield text content only (drops tool calls). */
export async function* streamChat(req: CloudChatRequest): AsyncGenerator<string> {
  for await (const ev of streamChatEvents(req)) {
    if (ev.kind === 'text') yield ev.text;
  }
}

// `parseConnectFrames` is no longer needed by streamChat itself, but exported
// from wire.ts for one-shot callers + tests.
void parseConnectFrames;
