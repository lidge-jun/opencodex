/**
 * The Antigravity ACP quota an ocx-child tells its Home about, and what the Home remembers of it (P16-01).
 *
 * native/ocx-child (`link_ws_advert.rs`, `acp_quota.rs`) adds two headers to the relay-auth challenge it already
 * sends: the quota as unpadded base64url compact JSON, and an HMAC that binds it to the challenge's nonce and both link
 * identities. The Home reads them only after the caller proof verified. Anything it cannot verify or parse drops the
 * advert alone; the challenge is answered as if no quota had been sent.
 *
 * Display only. The quota describes the Child's own account and is the Child's own claim: account selection, routing and
 * admission never read it (`tests/clients/link-child-quota-advert.test.ts` pins the modules that may import this file).
 */
import { createHmac } from "node:crypto";
import { linkRelayProof, linkRelayProofMatches } from "./relay-auth";

export const LINK_RELAY_ACP_QUOTA_HEADER = "x-opencodex-link-acp-quota";
export const LINK_RELAY_ACP_QUOTA_PROOF_HEADER = "x-opencodex-link-acp-quota-proof";
export const CHILD_ACP_QUOTA_SCHEMA = "ocx.child.acp_quota/1";
export const MAX_CHILD_ACP_QUOTA_BYTES = 4_096;
/** Links kept in memory; the least recently reported one is dropped first. */
export const MAX_CHILD_ACP_QUOTA_LINKS = 256;
/**
 * How long after the Home received it a report counts as current. An older one means the Child has been quiet or stopped
 * reporting. It says nothing about when the Child measured: a Child may resend a reading for up to twice its own cache
 * time (2 minutes by default), and its clock is not trusted to tell.
 */
export const CHILD_ACP_QUOTA_FRESH_MS = 5 * 60_000;

/** The closed words of native/ocx-acp/src/usage_types.rs. */
export const CHILD_ACP_QUOTA_STATUSES = ["ok", "needs_login", "not_eligible", "unavailable", "error"] as const;
export const CHILD_ACP_QUOTA_SOURCES = ["agy_usage_json", "agy_print_usage", "claude_get_usage", "codex_rate_limits", "grok_billing_credits", "muse_usage_read"] as const;
export const CHILD_ACP_QUOTA_FAMILIES = ["gemini", "claude_gpt", "grok", "muse", "other"] as const;
export const CHILD_ACP_QUOTA_WINDOWS = ["five_hour", "weekly", "other"] as const;

export interface ChildAcpQuotaBucket {
  id: string;
  window: typeof CHILD_ACP_QUOTA_WINDOWS[number];
  /** 0 (exhausted) to 1 (untouched). */
  remainingFraction: number;
  /** Absent for an untouched window, which has no reset yet. */
  resetAtMs?: number;
}
export interface ChildAcpQuotaGroup {
  family: typeof CHILD_ACP_QUOTA_FAMILIES[number];
  name: string;
  /** Shown to people; never decides whether the account can be used. */
  informational?: true;
  buckets: ChildAcpQuotaBucket[];
}
export interface ChildAcpQuotaAdvert {
  schema: typeof CHILD_ACP_QUOTA_SCHEMA;
  provider: string;
  status: typeof CHILD_ACP_QUOTA_STATUSES[number];
  source?: typeof CHILD_ACP_QUOTA_SOURCES[number];
  /** The Child's clock. Never used for freshness and never projected. */
  checkedAtMs: number;
  groups: ChildAcpQuotaGroup[];
  detail?: string;
}

/** The `child.acpQuota` block of `GET /api/link/status?children=1`. Times are this Home's own. */
export interface ChildAcpQuotaStatus extends Pick<ChildAcpQuotaAdvert, "provider" | "status" | "groups"> {
  source: ChildAcpQuotaAdvert["source"] | null;
  detail: string | null;
  receivedAt: number;
  ageMs: number;
  fresh: boolean;
}

const MAX_GROUPS = 8;
const MAX_BUCKETS = 8;
const MAX_PROVIDER_CHARS = 64;
const MAX_NAME_CHARS = 80;
const MAX_DETAIL_CHARS = 160;
/** The last instant a JavaScript Date can name; a later one would throw wherever it is formatted. */
const MAX_EPOCH_MS = 8_640_000_000_000_000;
const ENCODED = new RegExp(`^[A-Za-z0-9_-]{1,${MAX_CHILD_ACP_QUOTA_BYTES}}$`);
const PAYLOAD_KEYS: ReadonlySet<string> = new Set(["schema", "provider", "status", "source", "checkedAtMs", "groups", "detail"]);

/** HMAC-SHA256 under the fingerprint's 32 bytes, as `acp_quota_proof` in native/ocx-child/src/link_ws_advert.rs. */
export function childAcpQuotaProof(fingerprint: string, keyId: string, linkId: string, nonce: string, encoded: string): string | null {
  if (!ENCODED.test(encoded) || !linkRelayProof(fingerprint, "caller", keyId, linkId, nonce)) return null;
  return createHmac("sha256", Buffer.from(fingerprint, "hex"))
    .update(`opencodex-link-acp-quota-v1\0${keyId}\0${linkId}\0${nonce}\0${encoded}`).digest("hex");
}

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const member = <T extends string>(words: readonly T[], value: unknown): value is T => (words as readonly unknown[]).includes(value);
const isEpochMs = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= MAX_EPOCH_MS;
/** Rust counts characters (code points), refuses control characters and cannot hold a lone surrogate. */
const isText = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.isWellFormed() && !/\p{Cc}/u.test(value) && [...value].length <= max;

function parseBucket(value: unknown): ChildAcpQuotaBucket | null {
  if (!isRecord(value)) return null;
  const { id, window, remainingFraction, resetAtMs = null } = value;
  if (!isText(id, MAX_NAME_CHARS) || id === "" || !member(CHILD_ACP_QUOTA_WINDOWS, window)) return null;
  if (typeof remainingFraction !== "number" || !(remainingFraction >= 0 && remainingFraction <= 1)) return null;
  if (resetAtMs !== null && !isEpochMs(resetAtMs)) return null;
  return { id, window, remainingFraction, ...(resetAtMs === null ? {} : { resetAtMs }) };
}

function parseGroup(value: unknown): ChildAcpQuotaGroup | null {
  if (!isRecord(value)) return null;
  const { family, name, informational = false } = value;
  if (!member(CHILD_ACP_QUOTA_FAMILIES, family) || !isText(name, MAX_NAME_CHARS) || typeof informational !== "boolean") return null;
  if (!Array.isArray(value.buckets) || value.buckets.length > MAX_BUCKETS) return null;
  const buckets = value.buckets.map(parseBucket);
  if (!buckets.every(bucket => bucket !== null)) return null;
  return { family, name, ...(informational ? { informational } : {}), buckets };
}

/** Null for anything the Rust encoder could not have produced: size, alphabet, JSON, schema version, shape or bounds. */
export function decodeChildAcpQuota(encoded: string): ChildAcpQuotaAdvert | null {
  if (!ENCODED.test(encoded)) return null;
  const bytes = Buffer.from(encoded, "base64url");
  // Buffer ignores a dangling character and stray trailing bits; the Rust decoder refuses both.
  if (bytes.toString("base64url") !== encoded) return null;
  let value: unknown;
  try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)); } catch { return null; }
  if (!isRecord(value) || Object.keys(value).some(key => !PAYLOAD_KEYS.has(key))) return null;
  const { schema, provider, status, checkedAtMs, source = null, detail = null } = value;
  if (schema !== CHILD_ACP_QUOTA_SCHEMA || !isText(provider, MAX_PROVIDER_CHARS) || provider === "") return null;
  if (!member(CHILD_ACP_QUOTA_STATUSES, status) || !isEpochMs(checkedAtMs)) return null;
  if (source !== null && !member(CHILD_ACP_QUOTA_SOURCES, source)) return null;
  if (detail !== null && !isText(detail, MAX_DETAIL_CHARS)) return null;
  const rawGroups = value.groups === undefined ? [] : value.groups;
  if (!Array.isArray(rawGroups) || rawGroups.length > MAX_GROUPS || (status !== "ok" && rawGroups.length > 0)) return null;
  const groups = rawGroups.map(parseGroup);
  if (!groups.every(group => group !== null)) return null;
  return { schema, provider, status, ...(source === null ? {} : { source }), checkedAtMs, groups, ...(detail === null ? {} : { detail }) };
}

/**
 * The advert of one challenge whose caller proof already verified under `fingerprint`, or null. A header sent twice
 * reaches `Headers` joined with ", ", which neither alphabet contains, so a duplicate of either one is refused.
 */
export function readChildAcpQuota(headers: Headers, fingerprint: string, keyId: string, linkId: string, nonce: string): ChildAcpQuotaAdvert | null {
  const encoded = headers.get(LINK_RELAY_ACP_QUOTA_HEADER);
  if (encoded === null) return null;
  const expected = childAcpQuotaProof(fingerprint, keyId, linkId, nonce, encoded);
  return linkRelayProofMatches(headers.get(LINK_RELAY_ACP_QUOTA_PROOF_HEADER), expected) ? decodeChildAcpQuota(encoded) : null;
}

export interface ChildAcpQuotaBook {
  record(linkId: string, advert: ChildAcpQuotaAdvert): void;
  /** What status shows for the link at `at`, or null when the link never reported. */
  status(linkId: string, at: number): ChildAcpQuotaStatus | null;
  /** The link was revoked or removed: nothing of it stays. */
  forget(linkId: string): void;
  /** Drop every link that is not in `linkIds`. */
  retain(linkIds: ReadonlySet<string>): void;
}

/** Memory only: a restarted Home knows no quota until the next challenge. */
export function createChildAcpQuotaBook(now: () => number = Date.now): ChildAcpQuotaBook {
  const entries = new Map<string, { advert: ChildAcpQuotaAdvert; receivedAt: number }>();
  return {
    record(linkId, advert) {
      entries.delete(linkId);
      entries.set(linkId, { advert, receivedAt: now() });
      if (entries.size > MAX_CHILD_ACP_QUOTA_LINKS) entries.delete(entries.keys().next().value!);
    },
    status(linkId, at) {
      const entry = entries.get(linkId);
      if (!entry) return null;
      const { provider, status, source, detail, groups } = entry.advert;
      const age = at - entry.receivedAt;
      // A Home clock set back makes the age negative; that report's age is unknown, so it is not called current.
      return { provider, status, source: source ?? null, detail: detail ?? null, groups: structuredClone(groups),
        receivedAt: entry.receivedAt, ageMs: Math.max(0, age), fresh: age >= 0 && age <= CHILD_ACP_QUOTA_FRESH_MS };
    },
    forget(linkId) { entries.delete(linkId); },
    retain(linkIds) { for (const id of entries.keys()) if (!linkIds.has(id)) entries.delete(id); },
  };
}
