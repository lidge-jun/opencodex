/**
 * Session provenance for hard-lock side-request reroutes.
 *
 * When the main-account hard lock blocks native traffic, Codex still sends native side
 * requests during a session the user moved to a routed model (for example the pre-turn
 * compaction on the previous model). Those requests may follow the session's routed model only
 * when the session is PROVEN to be routed for the same caller. This module records that proof.
 *
 * - Writers are only requests with affirmative user or spawned-child provenance: Codex turn
 *   metadata `request_kind: "turn"` with `thread_source: "user"`, or a `collab_spawn` /
 *   `subagent_kind: "thread_spawn"` child. `request_kind: "turn"` alone is not user provenance
 *   (#1684). Side requests, helpers, combo children and replays never write.
 * - A concrete selector whose route leaves canonical OpenAI records `routed`; a bare native
 *   selection records `native`, which blocks every reroute for that thread. Combo and policy
 *   selections record nothing: their members can still serve canonical native.
 * - Keys are scoped to the admitted principal, or to the loopback lineage scope of an
 *   unidentified local caller, plus the request's own thread. A request whose metadata names
 *   another thread than its headers is not captured.
 * - The record is process-local, bounded by entry count and retained selector bytes, and never persisted.
 */
import type { OcxConfig } from "../../types";
import { resolveComboId } from "../../combos/identifiers";
import { resolvePolicyProfileId } from "../../routing/profile";
import { isBareOpenAiFamilyModel, previewRouteModel } from "../../router";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import { retainedUtf8Bytes } from "../../lib/admission";
import { currentRequestIsLocal } from "../../lib/request-peer-scope";
import { resolveContextPrincipal } from "../auth-cors";
import { localShadowFollowScope } from "./shadow-follow-conversation";
import type { HandleResponsesOptions } from "./core-options";

export const HARD_LOCK_PROVENANCE_MAX_ENTRIES = 2048;
export const HARD_LOCK_PROVENANCE_TTL_MS = 6 * 60 * 60 * 1000;
export const HARD_LOCK_PROVENANCE_MAX_SELECTOR_BYTES = 512;
const MAX_ID_LENGTH = 256;

export type SessionSelectionKind = "routed" | "native";

interface SelectionRecordBase {
  seq: number;
  at: number;
}

type SelectionRecord = SelectionRecordBase & ({
  kind: "routed";
  selector: string;
} | {
  /** `unproven`: a newer selection (combo, policy, unresolvable) that proves no routed session. */
  kind: "native" | "unproven";
});

/** One request's captured identity: caller scope plus its own (and parent) thread. */
export interface SessionProvenance {
  ownKey: string;
  parentKey?: string;
  seq: number;
  /** Affirmative user or spawned-child provenance: this request may write its selection. */
  writer: boolean;
  /** Turn metadata, read once from the copy that describes this request. */
  metadata?: Readonly<Record<string, unknown>>;
  /** The selector as the caller sent it, before any routing step rewrote the body. */
  originalModel?: string;
}

const records = new Map<string, SelectionRecord>();
let nextSeq = 0;

function boundedId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= MAX_ID_LENGTH ? trimmed : undefined;
}

function plainObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/**
 * The turn metadata that describes THIS request. WebSocket metadata is per frame: the upgrade's
 * header copy can describe an earlier turn, so only the frame's own copy counts there.
 * Malformed or disagreeing metadata is reported as null so callers refuse rather than guess.
 */
export function requestTurnMetadata(
  body: unknown, headers: Headers, transport?: "websocket",
): Record<string, unknown> | null | undefined {
  let raw: unknown = transport === "websocket" ? undefined : headers.get("x-codex-turn-metadata") ?? undefined;
  const client = plainObject(plainObject(body)?.client_metadata);
  if (client && Object.hasOwn(client, "x-codex-turn-metadata")) {
    const frameCopy = client["x-codex-turn-metadata"];
    if (raw !== undefined && raw !== frameCopy) return null;
    raw = frameCopy;
  }
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") return null;
  try {
    return plainObject(JSON.parse(raw)) ?? null;
  } catch {
    return null;
  }
}

function isSpawnedChild(headers: Headers, metadata: Record<string, unknown> | undefined): boolean {
  return headers.get("x-openai-subagent") === "collab_spawn" || metadata?.subagent_kind === "thread_spawn";
}

function isUserTurn(metadata: Record<string, unknown> | undefined): boolean {
  return metadata?.request_kind === "turn" && metadata.thread_source === "user";
}

/**
 * A spawned child's own ordinary turn. The `collab_spawn` header is connection level and stays on
 * every request of the child, so its compactions and other side requests must not count as the
 * child's selection: only a turn with no other request kind and no compaction input writes.
 */
function isChildOrdinaryTurn(headers: Headers, metadata: Record<string, unknown> | undefined): boolean {
  if (!isSpawnedChild(headers, metadata)) return false;
  if (metadata?.request_kind !== undefined && metadata.request_kind !== "turn") return false;
  return metadata?.thread_source === undefined || metadata.thread_source === "subagent";
}

/** A compaction input is a side request whatever its metadata says, so it never writes. */
function carriesCompactionInput(body: unknown): boolean {
  const input = plainObject(body)?.input;
  return Array.isArray(input) && input.some(item => plainObject(item)?.type === "compaction_trigger");
}

function callerScope(req: Request, config: OcxConfig, options: HandleResponsesOptions): string | undefined {
  // Same ownership rule as conversation routing: a retained (possibly empty) WS holder wins,
  // so a revoked principal never falls through to another forwarded credential.
  const principal = options.replayPrincipal
    ? options.replayPrincipal.clientPrincipalId : resolveContextPrincipal(req, config, options.admission);
  if (principal) return JSON.stringify(["principal", principal]);
  // An empty retained holder (revoked WS principal, translated surface) proves no local owner.
  if ((options.replayPrincipal && !options.shadowFollowLocalScope) || options.admission?.kind !== "loopback") return undefined;
  const local = options.shadowFollowLocalScope
    ?? (options.inboundTransport !== "websocket" && currentRequestIsLocal() ? localShadowFollowScope(req.headers) : undefined);
  return local ? JSON.stringify(["loopback", local]) : undefined;
}

/** Capture before any routing step rewrites the body. */
export function captureSessionProvenance(
  req: Request, config: OcxConfig, options: HandleResponsesOptions, body: unknown,
): SessionProvenance | undefined {
  const metadata = requestTurnMetadata(body, req.headers, options.inboundTransport);
  if (metadata === null) return undefined;
  const scope = callerScope(req, config, options);
  if (!scope) return undefined;
  const headerThread = boundedId(req.headers.get("thread-id"));
  const metadataThread = metadata ? boundedId(metadata.thread_id) : undefined;
  if (headerThread && metadataThread && headerThread !== metadataThread) return undefined;
  const thread = metadataThread ?? headerThread;
  if (!thread) return undefined;
  const headerParent = boundedId(req.headers.get("x-codex-parent-thread-id"));
  const metadataParent = metadata ? boundedId(metadata.parent_thread_id) : undefined;
  if (headerParent && metadataParent && headerParent !== metadataParent) return undefined;
  const parent = metadataParent ?? headerParent;
  const model = plainObject(body)?.model;
  return {
    ownKey: JSON.stringify([scope, thread]),
    ...(parent ? { parentKey: JSON.stringify([scope, parent]) } : {}),
    seq: ++nextSeq,
    writer: !carriesCompactionInput(body) && (isUserTurn(metadata) || isChildOrdinaryTurn(req.headers, metadata)),
    ...(metadata ? { metadata } : {}),
    ...(typeof model === "string" ? { originalModel: model } : {}),
  };
}

/** `routed` / `native` for a selector the user or child chose; undefined when unprovable. */
export function classifySelection(config: OcxConfig, selector: string): SessionSelectionKind | undefined {
  if (resolveComboId(config, selector) || resolvePolicyProfileId(config, selector)) return undefined;
  if (isBareOpenAiFamilyModel(selector)) return "native";
  try {
    const route = previewRouteModel(config, selector);
    if (route.combo) return undefined;
    return isCanonicalOpenAiForwardProvider(route.provider) ? "native" : "routed";
  } catch {
    return undefined;
  }
}

function setBounded(key: string, record: SelectionRecord): void {
  records.delete(key);
  records.set(key, record);
  while (records.size > HARD_LOCK_PROVENANCE_MAX_ENTRIES) {
    const oldest = records.keys().next().value;
    if (oldest === undefined) break;
    records.delete(oldest);
  }
}

/** Record this request's own selection. Only writer requests write; a newer capture wins. */
export function recordSessionSelection(
  provenance: SessionProvenance | undefined, config: OcxConfig, selector: unknown, now = Date.now(),
): void {
  if (!provenance?.writer || typeof selector !== "string") return;
  const existing = records.get(provenance.ownKey);
  if (existing && existing.seq > provenance.seq) return;
  if (!/\S/.test(selector)) return;
  // A selection that proves nothing (combo, policy, unresolvable or oversized) still replaces an older proof.
  const kind = selector.length <= HARD_LOCK_PROVENANCE_MAX_SELECTOR_BYTES
    && retainedUtf8Bytes(selector) <= HARD_LOCK_PROVENANCE_MAX_SELECTOR_BYTES
    ? classifySelection(config, selector) ?? "unproven"
    : "unproven";
  setBounded(provenance.ownKey, kind === "routed"
    ? { kind, selector, seq: provenance.seq, at: now }
    : { kind, seq: provenance.seq, at: now });
}

export type SessionRoutedTarget =
  | { kind: "routed"; selector: string }
  | { kind: "native" }
  | { kind: "none" };


/** The proven selection for a thread of this caller (its own thread, or its parent thread). */
export function sessionSelectionFor(
  provenance: SessionProvenance | undefined, config: OcxConfig, lookup: "own" | "parent", now = Date.now(),
): SessionRoutedTarget {
  const key = lookup === "own" ? provenance?.ownKey : provenance?.parentKey;
  if (!key) return { kind: "none" };
  const record = records.get(key);
  if (!record) return { kind: "none" };
  if (now - record.at >= HARD_LOCK_PROVENANCE_TTL_MS) {
    records.delete(key);
    return { kind: "none" };
  }
  if (record.kind !== "routed") return { kind: record.kind === "native" ? "native" : "none" };
  // The session was proven routed when this was recorded. Whether that destination still serves
  // is the caller's decision (proven target, else the configured fallback), not a loss of proof.
  return { kind: "routed", selector: record.selector };
}

/** Test hook. */
export function resetHardLockSessionProvenanceForTests(): void {
  records.clear();
  nextSeq = 0;
}
