import { constants, closeSync, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFileNoFollow } from "../config/atomic-write";
import { ConfigMutationLockError, withConfigMutationLockSync } from "../config/mutation-lock";
import { getConfigDir } from "../config/paths";
import { initializeConfigOwnership, recordOwnedConfigPath } from "../lib/config-ownership";
import type { OcxConfig } from "../types";
import {
  MODEL_FEED_ENVELOPE_MAX_BYTES,
  MODEL_FEED_TRUSTED_KEYS,
  type ModelFeedEnvelopeError,
  type ModelFeedEnvelopeResult,
  verifyModelFeedEnvelope,
} from "./envelope";
import type { MinisignKey } from "../update/minisign.mjs";
import type { ModelFeed } from "./index";
import { MODEL_FEED_MIN_REVISION } from "./baseline";
export { MODEL_FEED_MIN_REVISION } from "./baseline";

export { MODEL_FEED_ENVELOPE_MAX_BYTES } from "./envelope";

export const MODEL_FEED_FILENAME = "model-feed.json";
export const MODEL_FEED_STALE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

export type ModelFeedConfig = Pick<NonNullable<OcxConfig["modelFeed"]>, "enabled"> | { enabled?: boolean };
export type ModelFeedStatusState = "off" | "no-key" | "none" | "current" | "stale" | "unchecked";
export type ModelFeedErrorCode =
  | ModelFeedEnvelopeError
  | "replay"
  | "same-revision-conflict"
  | "stored-copy-invalid"
  | "fetch-unavailable"
  | "http-status"
  | "redirect_refused"
  | "url_refused"
  | "redirect_loop"
  | "oversize"
  | "timeout"
  | "unexpected_not_modified"
  | "not-current"
  | "write-failed";

export interface ModelFeedStatus {
  readonly state: ModelFeedStatusState;
  readonly revision: number | null;
  readonly issuedAt: string | null;
  readonly ageMs: number | null;
  readonly lastSuccessfulCheck: string | null;
  readonly lastError: ModelFeedErrorCode | null;
  readonly ignored: Readonly<Record<string, number>>;
}

interface FeedState {
  loaded: boolean;
  envelopeBytes: Uint8Array | null;
  payloadBytes: Uint8Array | null;
  feed: ModelFeed | null;
  ignored: Readonly<Record<string, number>>;
  lastSuccessfulCheck: number | null;
  lastAttemptAt: number | null;
  consecutiveFailures: number;
  lastError: ModelFeedErrorCode | null;
  etag: string | null;
}

const states = new Map<string, FeedState>();

function emptyIgnored(): Readonly<Record<string, number>> {
  return Object.freeze(Object.create(null) as Record<string, number>);
}

export function modelFeedFilePath(configDir = getConfigDir()): string {
  return join(configDir, MODEL_FEED_FILENAME);
}

function stateFor(configDir: string): FeedState {
  let state = states.get(configDir);
  if (!state) {
    state = {
      loaded: false,
      envelopeBytes: null,
      payloadBytes: null,
      feed: null,
      ignored: emptyIgnored(),
      lastSuccessfulCheck: null,
      lastAttemptAt: null,
      consecutiveFailures: 0,
      lastError: null,
      etag: null,
    };
    states.set(configDir, state);
  }
  return state;
}

function readBoundedRegularFile(path: string, maxBytes: number): Uint8Array | null {
  let fd: number | undefined;
  try {
    const entry = lstatSync(path);
    if (!entry.isFile() || entry.size > maxBytes) return null;
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size > maxBytes) return null;
    const bytes = new Uint8Array(opened.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const read = readSync(fd, bytes, length, bytes.length - length, null);
      if (read === 0) break;
      length += read;
    }
    return length > maxBytes ? null : bytes.slice(0, length);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function loadState(configDir: string, trustedKeys: readonly MinisignKey[], filePath = modelFeedFilePath(configDir)): FeedState {
  const state = stateFor(configDir);
  if (state.loaded) return state;
  state.loaded = true;
  if (trustedKeys.length === 0) return state;
  const bytes = readBoundedRegularFile(filePath, MODEL_FEED_ENVELOPE_MAX_BYTES);
  if (!bytes) return state;
  const result = verifyModelFeedEnvelope(bytes, trustedKeys);
  if (!result.ok || result.feed.revision < MODEL_FEED_MIN_REVISION) {
    state.lastError = "stored-copy-invalid";
    return state;
  }
  publishInMemory(state, result);
  return state;
}

function publishInMemory(state: FeedState, result: Extract<ModelFeedEnvelopeResult, { ok: true }>): void {
  state.envelopeBytes = new Uint8Array(result.envelopeBytes);
  state.payloadBytes = new Uint8Array(result.payloadBytes);
  state.feed = result.feed;
  const ignored: Record<string, number> = Object.create(null) as Record<string, number>;
  for (const [reason, count] of Object.entries(result.ignored)) if (count !== undefined) ignored[reason] = count;
  state.ignored = Object.freeze(ignored);
}

function compareBytes(a: Uint8Array | null, b: Uint8Array): boolean {
  if (!a || a.byteLength !== b.byteLength) return false;
  return a.every((value, index) => value === b[index]);
}

export type AcceptModelFeedResult =
  | { readonly ok: true; readonly changed: boolean; readonly feed: ModelFeed }
  | { readonly ok: false; readonly error: ModelFeedErrorCode };

/** Verify and atomically publish one signed envelope, retaining the last good copy on failure. */
export function acceptModelFeedEnvelope(
  bytes: Uint8Array,
  options: { readonly configDir?: string; readonly trustedKeys?: readonly MinisignKey[]; readonly now?: number; readonly filePath?: string } = {},
): AcceptModelFeedResult {
  const configDir = options.configDir ?? getConfigDir();
  const trustedKeys = options.trustedKeys ?? MODEL_FEED_TRUSTED_KEYS;
  const state = loadState(configDir, trustedKeys, options.filePath);
  const result = verifyModelFeedEnvelope(bytes, trustedKeys);
  if (!result.ok) {
    state.lastError = result.error as ModelFeedErrorCode;
    return { ok: false, error: result.error as ModelFeedErrorCode };
  }
  if (result.feed.revision < MODEL_FEED_MIN_REVISION) {
    state.lastError = "replay";
    return { ok: false, error: "replay" };
  }
  const targetPath = options.filePath ?? modelFeedFilePath(configDir);
  try {
    initializeConfigOwnership(configDir);
    recordOwnedConfigPath(configDir, targetPath);
    return withConfigMutationLockSync(() => {
      // The in-memory snapshot can be older than a copy published by another process. Read and
      // verify the file while the same transaction that will publish a replacement is held.
      const storedBytes = readBoundedRegularFile(targetPath, MODEL_FEED_ENVELOPE_MAX_BYTES);
      const stored = storedBytes ? verifyModelFeedEnvelope(storedBytes, trustedKeys) : null;
      if (stored?.ok && stored.feed.revision >= MODEL_FEED_MIN_REVISION
        && (!state.feed || stored.feed.revision > state.feed.revision)) {
        publishInMemory(state, stored);
      }
      const newestFeed = state.feed;
      if (newestFeed && result.feed.revision < newestFeed.revision) {
        state.lastError = "replay";
        return { ok: false, error: "replay" };
      }
      if (newestFeed && result.feed.revision === newestFeed.revision) {
        if (compareBytes(state.payloadBytes, result.payloadBytes)) {
          // The file can be missing, damaged or older than memory. Put the current copy back.
          if (!stored?.ok || stored.feed.revision < newestFeed.revision) {
            atomicWriteFileNoFollow(targetPath, Buffer.from(result.envelopeBytes).toString("utf8"));
          }
          state.lastError = null;
          return { ok: true, changed: false, feed: newestFeed };
        }
        state.lastError = "same-revision-conflict";
        return { ok: false, error: "same-revision-conflict" };
      }
      atomicWriteFileNoFollow(targetPath, Buffer.from(result.envelopeBytes).toString("utf8"));
      publishInMemory(state, result);
      state.lastError = null;
      return { ok: true, changed: true, feed: result.feed };
    }, configDir);
  } catch (error) {
    if (error instanceof ConfigMutationLockError) {
      state.lastError = "write-failed";
      return { ok: false, error: "write-failed" };
    }
    state.lastError = "write-failed";
    return { ok: false, error: "write-failed" };
  }
}

function enabledValue(config: ModelFeedConfig | undefined): boolean {
  return config?.enabled !== false;
}

function normalizeConfigDir(value: string | undefined): string {
  return value ?? getConfigDir();
}

export function currentModelFeed(
  configDirOrConfig: string | ModelFeedConfig = getConfigDir(),
  trustedKeys: readonly MinisignKey[] = MODEL_FEED_TRUSTED_KEYS,
  filePath?: string,
): ModelFeed | null {
  const config = typeof configDirOrConfig === "string" ? undefined : configDirOrConfig;
  if (!enabledValue(config)) return null;
  if (trustedKeys.length === 0) return null;
  const configDir = normalizeConfigDir(typeof configDirOrConfig === "string" ? configDirOrConfig : undefined);
  return loadState(configDir, trustedKeys, filePath).feed;
}

export function modelFeedStatus(
  config: ModelFeedConfig | undefined = undefined,
  configDir = getConfigDir(),
  trustedKeys: readonly MinisignKey[] = MODEL_FEED_TRUSTED_KEYS,
  now = Date.now(),
): ModelFeedStatus {
  if (!enabledValue(config)) return { state: "off", revision: null, issuedAt: null, ageMs: null, lastSuccessfulCheck: null, lastError: null, ignored: emptyIgnored() };
  if (trustedKeys.length === 0) return { state: "no-key", revision: null, issuedAt: null, ageMs: null, lastSuccessfulCheck: null, lastError: null, ignored: emptyIgnored() };
  const state = loadState(configDir, trustedKeys);
  const hasFeed = state.feed !== null;
  const stale = hasFeed && (state.lastSuccessfulCheck === null || now - state.lastSuccessfulCheck >= MODEL_FEED_STALE_AFTER_MS);
  return {
    state: hasFeed ? (state.lastSuccessfulCheck === null && state.lastAttemptAt === null && state.lastError === null ? "unchecked" : stale ? "stale" : "current") : "none",
    revision: state.feed?.revision ?? null,
    issuedAt: state.feed?.issuedAt ?? null,
    ageMs: state.feed ? Math.max(0, now - Date.parse(state.feed.issuedAt)) : null,
    lastSuccessfulCheck: state.lastSuccessfulCheck === null ? null : new Date(state.lastSuccessfulCheck).toISOString(),
    lastError: state.lastError,
    ignored: state.ignored,
  };
}

export function setModelFeedCheckState(configDir: string, value: { readonly attemptedAt?: number; readonly successfulAt?: number; readonly error?: ModelFeedErrorCode | null; readonly etag?: string | null }): void {
  const state = stateFor(configDir);
  if (value.attemptedAt !== undefined) state.lastAttemptAt = value.attemptedAt;
  if (value.successfulAt !== undefined) { state.lastSuccessfulCheck = value.successfulAt; state.consecutiveFailures = 0; }
  if (value.error) state.consecutiveFailures = Math.min(state.consecutiveFailures + 1, 7);
  if (value.error !== undefined) state.lastError = value.error;
  if (value.etag !== undefined) state.etag = value.etag;
}

export function modelFeedRefreshState(configDir: string): Readonly<{ lastSuccessfulCheck: number | null; lastAttemptAt: number | null; lastError: ModelFeedErrorCode | null; consecutiveFailures: number; etag: string | null; hasMemoryCopy: boolean }> {
  const state = stateFor(configDir);
  return { lastSuccessfulCheck: state.lastSuccessfulCheck, lastAttemptAt: state.lastAttemptAt, lastError: state.lastError, consecutiveFailures: state.consecutiveFailures, etag: state.etag, hasMemoryCopy: state.feed !== null };
}

export function saveModelFeedEnvelopeForTests(bytes: Uint8Array, configDir: string, trustedKeys: readonly MinisignKey[]): AcceptModelFeedResult {
  return acceptModelFeedEnvelope(bytes, { configDir, trustedKeys });
}

export function resetModelFeedForTests(): void {
  states.clear();
}
