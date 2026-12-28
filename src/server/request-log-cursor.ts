import { createHash, randomBytes } from "node:crypto";

const MAX_CURSOR_LENGTH = 512;
const MAX_WINDOW_ROWS = 2000;
// `h` starts with this much of the newest row's digest, so a later poll can find that row again.
const NEWEST_ROW_DIGITS = 16;
// A restart must invalidate even an identical window hydrated from usage.jsonl.
const processEpoch = randomBytes(16).toString("hex");

interface SnapshotCursor {
  v: 2;
  e: string;
  n: number;
  q: string;
  h: string;
}

interface LegacyCursor {
  v: 1;
  t: number;
  id: string;
}

export type RequestLogCursor = SnapshotCursor | LegacyCursor;

/** What a poll needs beyond its own window to recognize rows that newer ones pushed out of it. */
export interface RequestLogPollContext<T> {
  /** Matching rows still in the ring just before the window, oldest first. */
  earlier?: readonly T[];
  /** Digests of the rows that left the ring before those, oldest first. */
  evicted?: readonly string[];
  /** Changes whenever an unchanged row would be displayed differently, for example after a price update. */
  displayVersion?: number;
}

/** A cursor is a bounded freshness hint, never an admission credential. */
export function decodeRequestLogCursor(raw: string): RequestLogCursor | null {
  if (!raw || raw.length > MAX_CURSOR_LENGTH || !/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  try {
    const bytes = Buffer.from(raw, "base64url");
    if (bytes.toString("base64url") !== raw) return null;
    const value: unknown = JSON.parse(bytes.toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const row = value as Record<string, unknown>;
    const keys = Object.keys(row).sort().join(",");
    if (row.v === 1 && keys === "id,t,v"
      && typeof row.t === "number" && Number.isFinite(row.t) && row.t >= 0
      && typeof row.id === "string" && row.id.length > 0 && row.id.length <= 256) {
      return { v: 1, t: row.t, id: row.id };
    }
    if (row.v !== 2 || keys !== "e,h,n,q,v"
      || typeof row.e !== "string" || !/^[a-f0-9]{32}$/.test(row.e)
      || typeof row.n !== "number" || !Number.isSafeInteger(row.n) || row.n < 0 || row.n > MAX_WINDOW_ROWS
      || typeof row.q !== "string" || !/^[a-f0-9]{64}$/.test(row.q)
      || typeof row.h !== "string" || !/^[a-f0-9]{64}$/.test(row.h)) return null;
    return { v: 2, e: row.e, n: row.n, q: row.q, h: row.h };
  } catch {
    return null;
  }
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Digest of a stored row as it is now. An edit of a retained row changes it. */
export function requestLogRowDigest(row: object): string {
  return sha256(JSON.stringify(row));
}

function windowDigest(rowDigests: readonly string[]): string {
  return (rowDigests.at(-1) ?? "").slice(0, NEWEST_ROW_DIGITS).padStart(NEWEST_ROW_DIGITS, "0")
    + sha256(rowDigests.join("")).slice(NEWEST_ROW_DIGITS);
}

/**
 * How many of the newest rows the client lacks, or null when it needs the whole window.
 *
 * The rows the client holds are rebuilt from current content and must match its cursor. A count is
 * returned only when appending that many rows, then keeping the newest `limit`, gives this window.
 */
function countNewRows(
  cursor: SnapshotCursor,
  window: readonly string[],
  limit: number,
  digestsBefore: (count: number) => string[],
): number | null {
  if (cursor.n === 0) return cursor.h === windowDigest([]) ? window.length : null;
  const newest = cursor.h.slice(0, NEWEST_ROW_DIGITS);
  for (let added = 0; added < window.length; added++) {
    const kept = window.length - added;
    const pushedOut = cursor.n - kept;
    if (pushedOut < 0 || (pushedOut > 0 && window.length !== limit) || !window[kept - 1]!.startsWith(newest)) continue;
    const before = digestsBefore(pushedOut);
    if (before.length === pushedOut && windowDigest([...before, ...window.slice(0, kept)]) === cursor.h) return added;
  }
  return null;
}

/**
 * Compare stored row content, not ring identities: live entries can change without append.
 * Every row of the window is fingerprinted on each poll, so the cost is O(window bytes), but only
 * the returned rows still need projecting. No per-client rows or history are retained. The route
 * calls this synchronously with the full filtered/paginated window.
 */
export function selectRequestLogPoll<T extends object>(
  rows: readonly T[],
  params: URLSearchParams,
  cursor: RequestLogCursor | null,
  epoch = processEpoch,
  { earlier = [], evicted = [], displayVersion = 0 }: RequestLogPollContext<T> = {},
): { logs: T[]; cursor: string; reset: boolean } {
  const query = new URLSearchParams(params);
  query.delete("cursor");
  query.sort();
  const queryDigest = sha256(`${displayVersion}\n${query}`);
  const window = rows.map(row => requestLogRowDigest(row));
  const digestsBefore = (count: number): string[] => {
    if (count === 0) return [];
    const retained = earlier.slice(-count).map(row => requestLogRowDigest(row));
    return retained.length < count ? [...evicted.slice(retained.length - count), ...retained] : retained;
  };
  const added = cursor?.v === 2 && cursor.e === epoch && cursor.q === queryDigest
    ? countNewRows(cursor, window, Number.parseInt(params.get("limit") ?? "", 10), digestsBefore) : null;
  const next: SnapshotCursor = { v: 2, e: epoch, n: rows.length, q: queryDigest, h: windowDigest(window) };
  return {
    logs: rows.slice(added === null ? 0 : rows.length - added),
    cursor: Buffer.from(JSON.stringify(next)).toString("base64url"),
    reset: cursor !== null && added === null,
  };
}
