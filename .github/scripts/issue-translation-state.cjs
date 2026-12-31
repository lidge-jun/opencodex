"use strict";

const CONTROL_MARKER = "<!-- opencodex-issue-inline-translator-control -->";
const CONTROL_STATE_V2_RE =
  /<!-- opencodex-issue-inline-translator-control-state-v2:([A-Za-z0-9_-]+) -->/;
const CONTROL_STATE_LEGACY_RE =
  /<!-- opencodex-issue-inline-translator-control-state:([\s\S]*?) -->/;
const BOT_LOGIN = "github-actions[bot]";
const SOURCE_HASH_RE = /^[a-f0-9]{16}$/;
const ISSUE_SOURCE_KEY = "issue";
const MAX_SOURCE_HASHES = 64;
const MAX_RECENT = 32;
/** Allow small clock skew; far-future timestamps are rejected. */
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;

function scrubDetectedLanguage(value) {
  return (
    String(value || "")
      .replace(/[^\p{L}\p{N}\s\-()]/gu, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 64) || "non-English"
  );
}

function isValidControlTimestamp(ts, now = Date.now()) {
  return typeof ts === "number"
    && Number.isFinite(ts)
    && ts <= now + MAX_CLOCK_SKEW_MS;
}

function findAllControlComments(comments) {
  return (Array.isArray(comments) ? comments : []).filter(
    (comment) => comment?.user?.login === BOT_LOGIN && comment?.body?.includes(CONTROL_MARKER),
  );
}

function encodeControlState(state) {
  return Buffer.from(JSON.stringify(state), "utf8").toString("base64url");
}

function isValidSourceKey(key) {
  return key === ISSUE_SOURCE_KEY || /^comment:[1-9][0-9]*$/.test(String(key || ""));
}

/**
 * Per-source completed hashes. Legacy flat `sourceHash` maps only to the issue key.
 */
function migrateSourceHashes(state) {
  if (!state || typeof state !== "object") return {};
  const out = {};
  if (state.sourceHashes && typeof state.sourceHashes === "object" && !Array.isArray(state.sourceHashes)) {
    for (const [key, value] of Object.entries(state.sourceHashes)) {
      if (isValidSourceKey(key) && typeof value === "string" && SOURCE_HASH_RE.test(value)) {
        out[key] = value;
      }
    }
    return out;
  }
  if (
    typeof state.sourceHash === "string"
    && SOURCE_HASH_RE.test(state.sourceHash)
    && state.sourceHash !== "0000000000000000"
  ) {
    out[ISSUE_SOURCE_KEY] = state.sourceHash;
  }
  return out;
}

function completedHashFor(state, sourceKey) {
  const key = isValidSourceKey(sourceKey) ? sourceKey : ISSUE_SOURCE_KEY;
  const hashes = migrateSourceHashes(state);
  return hashes[key] || null;
}

function withCompletedSourceHash(hashes, sourceKey, sourceHash) {
  const next = { ...hashes };
  if (isValidSourceKey(sourceKey) && typeof sourceHash === "string" && SOURCE_HASH_RE.test(sourceHash)) {
    next[sourceKey] = sourceHash;
  }
  const keys = Object.keys(next);
  if (keys.length <= MAX_SOURCE_HASHES) return next;
  // Prefer keeping the issue key; drop oldest-inserted comment keys first.
  const commentKeys = keys.filter((k) => k !== ISSUE_SOURCE_KEY);
  while (Object.keys(next).length > MAX_SOURCE_HASHES && commentKeys.length) {
    delete next[commentKeys.shift()];
  }
  return next;
}

function validateControlState(parsed, now = Date.now()) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  if (parsed.v !== 2) return null;
  if (typeof parsed.sourceHash !== "string" || !SOURCE_HASH_RE.test(parsed.sourceHash)) {
    return null;
  }
  if (!isValidControlTimestamp(parsed.attemptedAt, now)) {
    return null;
  }
  if (!Array.isArray(parsed.recent)) return null;
  const recent = parsed.recent
    .filter((ts) => isValidControlTimestamp(ts, now))
    .slice(-MAX_RECENT);
  if (typeof parsed.requiresTranslation !== "boolean") return null;

  let detectedLanguage = null;
  if (parsed.detectedLanguage != null) {
    if (typeof parsed.detectedLanguage !== "string") return null;
    detectedLanguage = scrubDetectedLanguage(parsed.detectedLanguage);
  }

  return {
    v: 2,
    sourceHash: parsed.sourceHash,
    sourceHashes: migrateSourceHashes(parsed),
    attemptedAt: parsed.attemptedAt,
    recent,
    requiresTranslation: parsed.requiresTranslation,
    detectedLanguage,
  };
}

function decodeControlState(encoded, now = Date.now()) {
  try {
    const json = Buffer.from(String(encoded || ""), "base64url").toString("utf8");
    return validateControlState(JSON.parse(json), now);
  } catch {
    return null;
  }
}

/** Legacy JSON-in-HTML-comment state (read-only migration). */
function parseLegacyControlState(raw, now = Date.now()) {
  try {
    return validateControlState(JSON.parse(raw), now);
  } catch {
    return null;
  }
}

function parseControlStateFromCommentBody(body, now = Date.now()) {
  const text = String(body || "");
  const v2 = text.match(CONTROL_STATE_V2_RE);
  if (v2) return decodeControlState(v2[1], now);
  const legacy = text.match(CONTROL_STATE_LEGACY_RE);
  if (legacy) return parseLegacyControlState(legacy[1], now);
  return null;
}

/**
 * Newest github-actions control comment with a valid decoded state.
 * Author-forged comments and far-future poisoned payloads are ignored.
 * Used for *reading* authoritative rate-limit state.
 */
function findControlComment(comments, now = Date.now()) {
  let best = null;
  let bestState = null;
  for (const comment of findAllControlComments(comments)) {
    const state = parseControlStateFromCommentBody(comment.body, now);
    if (!state) continue;
    if (!bestState || state.attemptedAt >= bestState.attemptedAt) {
      best = comment;
      bestState = state;
    }
  }
  return best;
}
function extractTranslationControlState(comments, now = Date.now()) {
  const newest = findControlComment(comments, now);
  if (!newest) return null;
  return parseControlStateFromCommentBody(newest.body, now);
}

function pruneRecent(recent, now, windowMs = 3_600_000) {
  const cutoff = now - windowMs;
  const maxTs = now + MAX_CLOCK_SKEW_MS;
  return (Array.isArray(recent) ? recent : []).filter(
    (ts) => typeof ts === "number" && Number.isFinite(ts) && ts > cutoff && ts <= maxTs,
  );
}

function countRecentAttempts(recent, now, windowMs = 3_600_000) {
  return pruneRecent(recent, now, windowMs).length;
}

/**
 * Merge bounded recent-attempt histories from every valid bot control comment
 * so canonicalisation does not drop hourly-limit evidence.
 */
function collectMergedRecentFromComments(comments, priorState = null, now = Date.now()) {
  const collected = [];
  if (Array.isArray(priorState?.recent)) collected.push(...priorState.recent);
  for (const comment of findAllControlComments(comments)) {
    const state = parseControlStateFromCommentBody(comment.body, now);
    if (state?.recent) collected.push(...state.recent);
  }
  return [...new Set(pruneRecent(collected, now))].sort((a, b) => a - b).slice(-MAX_RECENT);
}

// Only completed translations or valid no-translation decisions advance a source hash.
// Failed attempts remain retryable after the shared issue cooldown.
function mergeTranslationAttemptState({ priorState = null, attempt, now = Date.now() }) {
  let prior = null;
  if (priorState && isValidControlTimestamp(priorState.attemptedAt, now)) {
    prior = {
      ...priorState,
      recent: (priorState.recent || []).filter((ts) => isValidControlTimestamp(ts, now)),
      sourceHashes: migrateSourceHashes(priorState),
    };
  }

  const priorRecent = pruneRecent(prior?.recent, now);
  const recent = pruneRecent([...priorRecent, now], now);
  const sourceComplete = attempt?.sourceComplete === true;
  const sourceKey = isValidSourceKey(attempt?.sourceKey) ? attempt.sourceKey : ISSUE_SOURCE_KEY;
  let sourceHashes = migrateSourceHashes(prior);
  let completedHash = prior?.sourceHash && SOURCE_HASH_RE.test(prior.sourceHash)
    ? prior.sourceHash
    : "0000000000000000";

  if (
    sourceComplete
    && typeof attempt.sourceHash === "string"
    && SOURCE_HASH_RE.test(attempt.sourceHash)
  ) {
    sourceHashes = withCompletedSourceHash(sourceHashes, sourceKey, attempt.sourceHash);
    completedHash = attempt.sourceHash;
  }

  return {
    v: 2,
    sourceHash: completedHash,
    sourceHashes,
    attemptedAt: now,
    recent,
    requiresTranslation: Boolean(attempt.requiresTranslation),
    detectedLanguage: attempt.detectedLanguage == null
      ? null
      : scrubDetectedLanguage(attempt.detectedLanguage),
  };
}

module.exports = {
  CONTROL_MARKER,
  BOT_LOGIN,
  ISSUE_SOURCE_KEY,
  MAX_CLOCK_SKEW_MS,
  scrubDetectedLanguage,
  isValidControlTimestamp,
  findAllControlComments,
  encodeControlState,
  isValidSourceKey,
  migrateSourceHashes,
  completedHashFor,
  validateControlState,
  decodeControlState,
  findControlComment,
  extractTranslationControlState,
  pruneRecent,
  countRecentAttempts,
  collectMergedRecentFromComments,
  mergeTranslationAttemptState,
};
