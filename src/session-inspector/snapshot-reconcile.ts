import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { InvalidSnapshotDirectory, regularSnapshot, snapshotDirectory } from "./snapshot-removal";
import type { CapturedTurn } from "./types";

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;
export function safeSessionStem(id: string): string {
  return SAFE_ID_RE.test(id) ? id : createHash("sha256").update(id).digest("hex").slice(0, 32);
}

export function snapshotBytes(path: string): number | undefined {
  try {
    return regularSnapshot(path)?.size;
  } catch {
    return undefined;
  }
}

export function snapshotStorage(root: string, limit: number) {
  let storageBytes = 0;
  const slots = new Set<string>();
  let incomplete = false;
  try {
    const dir = snapshotDirectory(root)?.dir;
    if (dir) for (const file of readdirSync(dir)) {
      const stem = snapshotStem(file);
      if (!stem) continue;
      try {
        const metadata = regularSnapshot(join(dir, file));
        if (!metadata) continue;
        slots.add(stem);
        storageBytes += metadata.size;
      } catch { incomplete = true; }
    }
  } catch (error) {
    // Redirected directories are excluded by policy. A failed enumeration is unknown.
    if (error instanceof InvalidSnapshotDirectory) return { storageBytes: 0, hasStoredSnapshots: false };
    incomplete = true;
  }
  if (incomplete) return { storageBytes, storageMeasurementIncomplete: true, ...(slots.size ? { hasStoredSnapshots: true } : {}) };
  return { storageBytes, hasStoredSnapshots: slots.size > 0, savedSessionCount: slots.size,
    savedSessionLimitExceeded: slots.size > limit };
}

/** Loading, disk budgets and Clear must agree on which filenames the store owns. */
export function snapshotStem(file: string, suffix = file.endsWith(".json.gz") ? ".json.gz" : ".json"): string | undefined {
  if (!file.endsWith(suffix)) return undefined;
  const stem = file.slice(0, -suffix.length);
  return SAFE_ID_RE.test(stem) ? stem : undefined;
}

/** The newest session files with this suffix, at most `limit`, skipping ones over `maxBytes`. */
export function newestSessionFiles(dir: string, entries: readonly string[], suffix: string, limit: number, maxBytes: number): string[] {
  const files: { file: string; mtimeMs: number }[] = [];
  for (const file of entries) {
    if (!snapshotStem(file, suffix)) continue;
    try {
      const metadata = regularSnapshot(join(dir, file));
      if (metadata && metadata.size <= maxBytes) files.push({ file, mtimeMs: metadata.mtimeMs });
    } catch { /* ignore vanished file */ }
  }
  return files.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, Math.max(0, limit)).map(entry => entry.file);
}

type Origin = Pick<CapturedTurn, "id" | "timestamp" | "payloadSource">;

// A receipt alone is insufficient. Only matching loaded copies can establish
// a pending cleanup, which must recheck the source before writing.
export const MAX_SNAPSHOT_SOURCES = 8;
type RelocatedTurn = CapturedTurn & { priorCaptures?: string[] };

// Object spreads carry cleanup claims. Serialization keeps only the prior capture tags.
// A saved destination can hand off verified claims when a turn leaves memory.
export const movedFrom = Symbol("movedFrom");
export type Move = Origin & {
  source: string; token?: symbol; tag: string; exact?: boolean; saved: boolean;
};
export type MovingTurn = CapturedTurn & { [movedFrom]?: Move[] };

export type MoveProtection = { token: symbol; count: number; abandoned?: Set<string> };

/** A discarded destination no longer owns a live move. Retain only an identity,
 * bounded by the per-session limit, so a full window can rotate it if necessary. */
export function abandonMoves(
  turn: MovingTurn, guards: ReadonlyMap<string, MoveProtection | null>, limit: number,
): void {
  for (const move of turn[movedFrom] ?? []) abandonMove(move, guards, limit);
}

export function abandonMove(move: Move, guards: ReadonlyMap<string, MoveProtection | null>, limit: number): void {
  const guard = guards.get(move.source);
  if (!guard || guard.token !== move.token) return;
  guard.count--;
  const abandoned = guard.abandoned ??= new Set();
  if (abandoned.size < limit) abandoned.add(move.tag);
}

export function rememberLoadedMove(source: string, old: CapturedTurn, destination: MovingTurn, tag: string, token?: symbol): boolean {
  // An unsaved startup split can retry on save, but cannot edit its parent on DELETE.
  if (!canRetireCopy(old, destination)) return false;
  const moves = destination[movedFrom] ??= [];
  if (moves.length >= MAX_SNAPSHOT_SOURCES) return false;
  moves.push({ source, id: old.id, timestamp: old.timestamp, payloadSource: old.payloadSource,
    tag, exact: true, saved: token === undefined, token });
  return true;
}

function history(turn: RelocatedTurn): string[] {
  const values = turn.priorCaptures;
  return Array.isArray(values) && values.length <= MAX_SNAPSHOT_SOURCES
    && values.every(v => typeof v === "string" && /^[0-9a-f]{64}$/.test(v)) ? values : [];
}

export function fingerprint(session: string, turn: RelocatedTurn): string {
  return Bun.CryptoHasher.hash("sha256", JSON.stringify([
    session, turn.id, turn.timestamp, turn.payloadSource, history(turn),
  ]), "hex");
}

export function markRelocation(next: RelocatedTurn, previous: CapturedTurn, source: string, same: boolean): void {
  const origins = history(previous);
  if (!same) next.priorCaptures = [...origins.slice(1 - MAX_SNAPSHOT_SOURCES), fingerprint(source, previous)];
  else if (origins.length) next.priorCaptures = origins;
}

/** Fit the receipt as part of the turn and remember any raw input only the source still has. */
export function splitLoadedTurns(source: string, originals: MovingTurn[], fit: (t: CapturedTurn) => boolean) {
  let adjusted = false;
  const turns = originals.map(old => {
    const next = { ...old };
    markRelocation(next, old, source, false);
    if (!fit(next) || lostRawInput(old, next)) adjusted = true;
    return next;
  });
  return { turns, adjusted };
}

function canRetireCopy(old: CapturedTurn, next: CapturedTurn): boolean {
  // An outbound capture can supersede its fallback. A split copies the
  // same payload, so it must retain the original input and completed data.
  const upgraded = old.payloadSource === "inbound-fallback" && next.payloadSource === "outbound";
  return !lostRawInput(old, next) && (upgraded ? coversResponse(old, next) : covers(old, next));
}

export function splitCovered(source: string, originals: CapturedTurn[], destination: CapturedTurn[]): boolean {
  const byId = new Map(destination.map(t => [t.id, t]));
  return originals.every(old => {
    const next = byId.get(old.id);
    return next && next.timestamp === old.timestamp && history(next).includes(fingerprint(source, old))
      && canRetireCopy(old, next);
  });
}

function deferSplit(
  source: string, originals: CapturedTurn[], destination: MovingTurn[], token: symbol,
): number {
  const previous = new Map(originals.map(old => [old.id, old]));
  let pending = 0;
  for (const turn of destination) {
    const old = previous.get(turn.id);
    if (!old || turn.timestamp !== old.timestamp) continue;
    const tag = fingerprint(source, old);
    if (history(turn).includes(tag) && rememberLoadedMove(source, old, turn, tag, token)) pending++;
  }
  return pending;
}

/** Register every source claim before the first child can be saved. */
export function prepareSplit(
  source: string, destinations: Map<string, CapturedTurn[]>, sessions: ReadonlyMap<string, MovingSession>,
): MoveProtection | null {
  const guard = { count: 0, token: Symbol() };
  let expected = 0;
  for (const [id, originals] of destinations) {
    expected += originals.length;
    const target = sessions.get(id);
    if (target) guard.count += deferSplit(source, originals, target.turns, guard.token);
  }
  return guard.count && guard.count === expected ? guard : null;
}

/** Detach each successful claim immediately, even if another one needs a retry. */
export function settleMoves(
  turns: MovingTurn[], operation: "save" | "delete",
  retire: (move: Move, destination: CapturedTurn) => boolean,
): boolean {
  for (const turn of turns) {
    const pending = turn[movedFrom];
    if (!pending) continue;
    for (let index = pending.length - 1; index >= 0; index--) {
      const move = pending[index]!;
      if (operation === "save") move.saved = true;
      else if (!move.saved) continue;
      if (retire(move, turn)) pending.splice(index, 1);
      else if (operation === "delete") return false;
    }
    if (!pending.length) delete turn[movedFrom];
  }
  return true;
}

/** Keep only previously verified move identities when memory evicts the destination.
 * A receipt read from a file on its own never grants authority to edit a different file. */
export class EvictedMoveReceipts {
  private readonly pending = new Map<string, Set<Move> | null>();
  private readonly rejected = new Map<string, Move>();
  private count = 0;
  private overflow = false;

  constructor(private readonly release: (move: Move) => void) {}

  reset(): void {
    this.pending.clear();
    this.rejected.clear();
    this.count = 0;
    this.overflow = false;
  }

  // A file can fit the bounded disk read but exceed the expanded memory budget.
  // Keep only source identities until both load passes have chosen the live destinations.
  noteRejected(file: string, session: MovingSession): void {
    if (snapshotStem(file) !== safeSessionStem(session.id)) return;
    for (const turn of session.turns) {
      if (this.rejected.size >= 1024 || typeof turn.id !== "string" || session.id.length + turn.id.length > 1024) {
        this.overflow = true;
        return;
      }
      const tag = fingerprint(session.id, turn);
      this.rejected.set(tag, { source: session.id, id: turn.id, timestamp: turn.timestamp,
        payloadSource: turn.payloadSource, tag, exact: true, saved: true });
    }
  }

  matchRejected(sessions: ReadonlyMap<string, MovingSession>): void {
    if (!this.rejected.size) return;
    for (const { id, turns } of sessions.values()) for (const turn of turns) {
      for (const tag of history(turn)) {
        const move = this.rejected.get(tag);
        if (!move || move.source === id || sessions.has(move.source)
          || move.id !== turn.id || move.timestamp !== turn.timestamp) continue;
        // Keep the source protected. Only a fresh read that proves coverage may retire it.
        const pending = turn[movedFrom] ??= [];
        if (pending.some(m => m.tag === tag)) continue;
        if (pending.length < MAX_SNAPSHOT_SOURCES) pending.push(move);
        else this.overflow = true;
      }
    }
    this.rejected.clear();
  }

  hold(id: string, turn: MovingTurn): void {
    if (!turn[movedFrom]) return;
    const stem = safeSessionStem(id);
    turn[movedFrom] = turn[movedFrom].filter(move => {
      if (!move.saved) return true;
      const entries = this.pending.get(stem);
      if (entries === null) return true;
      if (!entries && this.pending.size >= 1024) {
        this.overflow = true;
        return true;
      }
      if (this.count >= 1024 || move.source.length + move.id.length > 1024) {
        // Refuse a later ambiguous deletion rather than losing an obligation silently.
        this.forget(stem);
        this.pending.set(stem, null);
        return true;
      }
      const kept = entries ?? new Set<Move>();
      if (!kept.has(move)) this.count++;
      kept.add(move);
      this.pending.set(stem, kept);
      return false;
    });
  }

  // Forget a claim only after a successful explicit shrink of both encodings.
  trackTrim(id: string, expired: MovingTurn[]) {
    for (const turn of expired) this.hold(id, turn);
    const stem = safeSessionStem(id);
    const moves = this.pending.get(stem);
    if (!moves) return;
    const removed = new Set<string>();
    const retained = new Set<string>();
    return {
      observe(before: CapturedTurn[], after: CapturedTurn[]) {
        for (const turn of before) for (const tag of history(turn)) removed.add(tag);
        for (const turn of after) for (const tag of history(turn)) retained.add(tag);
      },
      commit: () => {
        for (const move of moves) {
          if (removed.has(move.tag) && !retained.has(move.tag)) {
            this.release(move);
            moves.delete(move);
            this.count--;
          }
        }
        if (!moves.size) this.pending.delete(stem);
      },
    };
  }

  settle(
    id: string, read: () => (MovingSession | null)[] | null,
    retire: (move: Move, turn: CapturedTurn) => boolean,
  ): boolean {
    const stem = safeSessionStem(id);
    const moves = this.pending.get(stem);
    if (moves === undefined && !this.overflow) return true;
    if (moves === null) return false;
    try {
      const copies = read();
      if (!copies?.length) return false;
      // A rewrite can retire the receipt in gzip while a failed unlink leaves it in legacy JSON.
      const expected = new Set(Array.from(moves ?? [], move => move.tag));
      const byTag = new Map<string, CapturedTurn>();
      for (const copy of copies) {
        if (!copy || copy.id !== id) return false;
        for (const turn of copy.turns) for (const tag of history(turn)) {
          if (!expected.has(tag)) {
            if (this.overflow) return false;
            continue;
          }
          if (!byTag.has(tag)) byTag.set(tag, turn);
        }
      }
      if (!moves) return true;
      for (const move of moves) {
        const next = byTag.get(move.tag);
        if (next) {
          if (next.id !== move.id || next.timestamp !== move.timestamp || !retire(move, next)) return false;
        } else {
          // Both encodings are verified and neither owns this move after a durable trim.
          this.release(move);
        }
        moves.delete(move);
        this.count--;
      }
      this.pending.delete(stem);
      return true;
    } catch { return false; }
  }

  forget(stem: string): void {
    const moves = this.pending.get(stem);
    if (moves) for (const move of moves) this.release(move);
    this.count -= moves?.size ?? 0;
    this.pending.delete(stem);
  }
}

export function reconcileLoadedCopies<T extends { id: string; turns: CapturedTurn[] }>(
  sessions: Map<string, T>, repair: (session: T) => void,
  remember: (source: string, old: CapturedTurn, destination: CapturedTurn, tag: string) => boolean,
): void {
  const receipts = new Map<string, { id: string; turn: CapturedTurn }>();
  const moved = new Set<string>();
  for (const session of sessions.values()) {
    for (const turn of session.turns) {
      for (const tag of history(turn)) {
        receipts.set(tag, { id: session.id, turn });
        moved.add(turn.id);
      }
    }
  }
  if (!moved.size) return;
  for (const session of sessions.values()) {
    const retained = session.turns.filter(turn => {
      if (!moved.has(turn.id)) return true;
      const tag = fingerprint(session.id, turn);
      const receipt = receipts.get(tag);
      if (!receipt || receipt.id === session.id || receipt.turn.id !== turn.id
        || receipt.turn.timestamp !== turn.timestamp) return true;
      // In a chain the intermediate copy may itself be retired. Do not attach
      // the obligation to a turn which will disappear in this same pass.
      let target = receipt;
      for (let step = 0; step < MAX_SNAPSHOT_SOURCES; step++) {
        const next = receipts.get(fingerprint(target.id, target.turn));
        if (!next || next.id === target.id || next.turn.id !== turn.id || next.turn.timestamp !== turn.timestamp) {
          return target.id === session.id || !remember(session.id, turn, target.turn, tag);
        }
        target = next;
      }
      return true;
    });
    if (retained.length === session.turns.length) continue;
    if (!retained.length) sessions.delete(session.id);
    else {
      session.turns = retained;
      repair(session);
    }
  }
}

/** Inspect the recorded state before hydration clears inFlight. */
export function savedRecord(payload: unknown): { id: string; turns: CapturedTurn[] } | undefined {
  const envelope = payload as { format?: number; session?: unknown } | null;
  const record = (envelope?.format === 2 ? envelope.session : payload) as
    { id?: unknown; turns?: unknown } | null;
  if (typeof record?.id !== "string" || !Array.isArray(record.turns)) return;
  return { id: record.id, turns: record.turns };
}

/**
 * Even a loaded destination may have a predecessor outside the startup window.
 * Its tags can veto deletion but cannot authorize edits to another snapshot.
 * An internal single-file retirement already verified its destination and source.
 */
export function verifiedRemovalNames(
  names: Iterable<string>, id: string, live: ReadonlyMap<string, MovingSession>,
  read: (name: string) => unknown, onlyName?: string,
): string[] | null {
  const stem = safeSessionStem(id);
  const matches: string[] = [];
  const other: string[] = [];
  const tags = new Set<string>();
  const ids = new Set<string>();
  function collect(turns: MovingTurn[]) {
    for (const turn of turns) {
      const pending = turn[movedFrom] ?? [];
      for (const tag of [...history(turn), ...pending.map(move => move.tag)]) {
        tags.add(tag);
        ids.add(turn.id);
        if (tags.size > 1024 || ids.size > 1024) return false;
      }
    }
    return true;
  }
  // Persistence may have been disabled after the original capture. Its destination
  // can be entirely in memory or newer than a file with the same session ID.
  if (!onlyName && !collect(live.get(id)?.turns ?? [])) return null;
  for (const name of names) {
    if (onlyName && name !== onlyName) continue;
    const key = snapshotStem(name);
    if (!key) continue;
    if (key !== stem) {
      if (other.length <= 1024) other.push(name);
      continue;
    }
    const target = savedRecord(read(name));
    if (!target || target.id !== id) return null;
    matches.push(name);
    if (!onlyName && !collect(target.turns)) return null;
  }
  if (!tags.size) return matches;
  if (other.length > 1024) return null;
  const hasOrigin = (s: MovingSession) => s.turns.some(t =>
    ids.has(t.id) && tags.has(fingerprint(s.id, t)));
  for (const session of live.values()) {
    if (session.id !== id && hasOrigin(session)) return null;
  }
  for (const name of other) {
    const saved = savedRecord(read(name));
    if (!saved || safeSessionStem(saved.id) !== snapshotStem(name) || hasOrigin(saved)) return null;
  }
  return matches;
}

/** Only a fully covered source can lend its own disk slot to the new destination. */
export function hasSnapshotSlot(
  dir: string, names: string[], limit: number, destination: MovingSession, source: string | undefined,
  live: ReadonlyMap<string, MovingSession>, divergent: ReadonlyMap<string, unknown>, admitted: ReadonlySet<string>,
  read: (name: string) => unknown, probe: (name: string) => MovingSession | null,
): boolean {
  if (names.length < limit) return true;
  const files = groupSlots(names, snapshotStem, name => regularSnapshot(join(dir, name))?.mtimeMs);
  if (files.size < limit) return true;
  const sources = new Set(source ? [source] : []);
  for (const turn of destination.turns) {
    for (const move of turn[movedFrom] ?? []) sources.add(move.source);
  }
  const policy = automaticCountPolicy(live.values(), divergent.keys(), read);
  for (const stem of admitted) policy.protect.add(stem);
  for (const id of sources) {
    const stem = safeSessionStem(id);
    policy.protect.add(stem);
    if (live.has(id) || divergent.get(id) === null) continue;
    const group = files.get(stem);
    try {
      if (group && group.names.every(name => {
        const record = probe(name);
        return record?.id === id && record.turns.length > 0 && splitCovered(id, record.turns, destination.turns);
      })) return true;
    } catch { /* An unreadable source cannot supply a slot. Other victims may still qualify. */ }
  }
  // Match cleanup's read order, including files which exhaust the budget.
  return selectSlots(files, limit - 1, policy.protect, policy.active, policy.eligible).length === files.size - limit + 1;
}

type MovingSession = { id: string; turns: MovingTurn[] };

/** Consume the same victim during settings preflight and retention. Callers supply newest first. */
export function takeOldestSession<T extends MovingSession & { lastActivityAt: number }>(
  ordered: T[], removed?: ReadonlySet<string>, retainedTurns = Infinity,
): T {
  const idle = (s: T) => !s.turns.some((t, i) => t.inFlight && i >= s.turns.length - retainedTurns);
  const index = Math.max(0, ordered.findLastIndex(idle));
  const oldest = ordered[index]!.lastActivityAt;
  // Follow an explicit disk trim when the host clock cannot distinguish two sessions.
  const tied = removed?.size ? ordered.findLastIndex(s => s.lastActivityAt === oldest
    && idle(s) && removed.has(safeSessionStem(s.id))) : -1;
  return ordered.splice(tied >= 0 ? tied : index, 1)[0]!;
}

// Inspect persisted completion metadata even for hydrated sessions.
// Hydration clears inFlight so a loaded turn cannot vouch for the file.
export function automaticCountPolicy(
  sessions: Iterable<MovingSession>, divergent: Iterable<string>,
  read: (name: string) => unknown,
) {
  const protect = new Set(Array.from(divergent, safeSessionStem));
  const active = new Set<string>();
  const receipts = new Set<string>();
  for (const session of sessions) {
    const stem = safeSessionStem(session.id);
    for (const turn of session.turns) {
      if (turn.inFlight) active.add(stem);
      for (const move of turn[movedFrom] ?? []) protect.add(safeSessionStem(move.source));
      for (const tag of history(turn)) receipts.add(tag);
    }
  }
  const eligible = (stem: string, files: string[]): boolean => {
    try {
      return files.every(name => {
        const record = savedRecord(read(name));
        if (!record || safeSessionStem(record.id) !== stem || !record.turns.length) return false;
        return record.turns.every(t => !t.inFlight && Number.isFinite(t.completedAt)
          && (!receipts.size || !receipts.has(fingerprint(record.id, t))));
      });
    } catch { return false; }
  };
  return { protect, active, eligible };
}

/** Group both formats under a single disk slot before selecting the oldest files. */
export function savedFilesPastLimit(
  names: Iterable<string>, limit: number, protect: ReadonlySet<string>,
  stemOf: (name: string) => string | undefined, modified: (name: string) => number | undefined,
  active: ReadonlySet<string> = new Set(),
  eligible?: (stem: string, files: string[]) => boolean,
): string[] {
  return selectSlots(groupSlots(names, stemOf, modified), limit, protect, active, eligible).flat();
}

function groupSlots(
  names: Iterable<string>, stemOf: (name: string) => string | undefined, modified: (name: string) => number | undefined,
) {
  const files = new Map<string, { time: number; names: string[] }>();
  for (const name of names) {
    const stem = stemOf(name);
    if (!stem) continue;
    const time = modified(name);
    if (time === undefined) continue;
    const entry = files.get(stem) ?? { time: 0, names: [] };
    entry.time = Math.max(entry.time, time);
    entry.names.push(name);
    files.set(stem, entry);
  }
  return files;
}

function selectSlots(
  files: ReturnType<typeof groupSlots>, limit: number, protect: ReadonlySet<string>, active: ReadonlySet<string>,
  eligible?: (stem: string, files: string[]) => boolean,
): string[][] {
  let excess = files.size - limit;
  const result: string[][] = [];
  if (excess <= 0) return result;
  const ordered = [...files].filter(([stem]) => !protect.has(stem)).sort(([a, x], [b, y]) =>
    Number(active.has(a)) - Number(active.has(b)) || x.time - y.time || a.localeCompare(b));
  for (const [stem, entry] of ordered) {
    if (eligible && !eligible(stem, entry.names)) continue;
    result.push(entry.names);
    if (--excess === 0) break;
  }
  return result;
}

export function lostRawInput(previous: CapturedTurn, next: CapturedTurn): boolean {
  return (previous.rawBodyJson !== undefined || previous.rawBodyTruncated !== undefined)
    && next.rawBodyJson === undefined && next.rawBodyTruncated === undefined;
}

function sameRecord(a: CapturedTurn, b: Origin): boolean {
  return a.id === b.id && a.timestamp === b.timestamp && a.payloadSource === b.payloadSource;
}

// A retry can reuse an ID. A partial retry cannot authorize replacing an
// already saved answer. Turn numbers and tree positions can change on repair.
function covers(saved: CapturedTurn, current: CapturedTurn): boolean {
  return sameRecord(saved, current) && saved.settingsFingerprint === current.settingsFingerprint
    && (saved.rawBodyJson === undefined || saved.rawBodyJson === current.rawBodyJson)
    && Bun.deepEquals(saved.blocks, current.blocks) && coversResponse(saved, current);
}

function coversResponse(saved: CapturedTurn, current: CapturedTurn): boolean {
  for (const key of ["upstreamResponseId", "completedAt", "status", "durationMs", "firstOutputMs"] as const) {
    if (saved[key] !== undefined && saved[key] !== current[key]) return false;
  }
  if (saved.responseCaptureOmitted && !current.responseCaptureOmitted && !current.responseBlocks?.length) return false;
  return (!saved.responseBlocks || Bun.deepEquals(saved.responseBlocks, current.responseBlocks))
    && (!saved.usage || Bun.deepEquals(saved.usage, current.usage));
}

function returned(saved: CapturedTurn, current: CapturedTurn, source: string): boolean {
  return current.id === saved.id && current.timestamp === saved.timestamp
    && saved.completedAt === undefined && saved.status === undefined && !saved.responseBlocks?.length
    && !saved.upstreamResponseId && !saved.usage && !lostRawInput(saved, current)
    && history(current).includes(fingerprint(source, saved));
}

export function savedTurnsCovered(saved: CapturedTurn[], live: CapturedTurn[], source: string): boolean {
  const available = new Map(live.map(t => [t.id, t]));
  return saved.every(previous => {
    const current = available.get(previous.id);
    return !!current && (covers(previous, current) || returned(previous, current, source));
  });
}

/** Rotate completed live siblings first. If old moves have lost their
 * destinations, only their exact originals can yield additional slots. */
function fitGuardedTurns(
  merged: ReturnType<typeof mergeSavedTurns>, live: CapturedTurn[], limit: number,
  source: string, abandoned?: ReadonlySet<string>,
): CapturedTurn[] | null {
  const { turns, survivors } = merged;
  if (turns.length <= limit) return turns;
  const records = new Map(turns.slice(0, survivors).map(t => [t.id, t]));
  const evict = new Set<CapturedTurn>();
  for (const current of live) {
    const saved = records.get(current.id);
    if (saved && sameRecord(saved, current) && !current.inFlight && Number.isFinite(current.completedAt)
      && saved.completedAt === current.completedAt) evict.add(saved);
    if (turns.length - evict.size <= limit) break;
  }
  const kept = turns.slice(0, survivors).filter(t => !evict.has(t));
  const additions = turns.slice(survivors).filter(t => !evict.has(t));
  if (abandoned?.size && kept.length + additions.length > limit) {
    const active = new Set(live.map(t => t.id));
    for (const turn of kept) {
      if (!active.has(turn.id) && abandoned.has(fingerprint(source, turn))) evict.add(turn);
      if (turns.length - evict.size <= limit) break;
    }
  }
  const originals = kept.filter(t => !evict.has(t));
  if (originals.length > limit) return null;
  // Keep partial rotations. Only unsaved additions may wait for a later save.
  return originals.concat(additions.slice(0, limit - originals.length));
}

/** Reconcile against the actual file on every attempt, including a partial prior cleanup. */
function mergeSavedTurns(saved: CapturedTurn[], live: CapturedTurn[], source: string, move?: Move) {
  const available = new Map(live.map(turn => [turn.id, turn]));
  const turns: CapturedTurn[] = [];
  let complete = true;
  let changed = false;
  for (const previous of saved) {
    if (move && sameRecord(previous, move)) {
      if (fingerprint(source, previous) === move.tag) changed = true;
      else {
        // A different move history is a separate saved record, even with identical request fields.
        turns.push(previous);
        complete = false;
      }
      continue;
    }
    const current = available.get(previous.id);
    available.delete(previous.id);
    if (!current || (!covers(previous, current) && !returned(previous, current, source))) {
      // Another pending move, an independently evicted turn or an incomplete retry.
      turns.push(previous);
      complete = false;
    } else {
      turns.push({ ...current });
      if (!Bun.deepEquals(previous, current)) changed = true;
    }
  }
  const survivors = turns.length;
  for (const current of available.values()) {
    if (move && (current.id === move.id || current.timestamp < move.timestamp)) continue;
    turns.push({ ...current });
    changed = true;
  }
  return { turns, survivors, complete, changed };
}

export type SavedEdit = "merge" | { move: Move; destination: CapturedTurn; deleting?: boolean };

/** Only an explicit limit reduction may expire records solely by disk order. */
export function planSavedEdit(
  source: string, saved: CapturedTurn[], live: CapturedTurn[], limit: number, edit?: SavedEdit,
  abandoned?: ReadonlySet<string>,
) {
  if (!edit) {
    // Apply an explicit shrink to both windows before the live store rotates.
    // A pending original has already left that window and is not a live victim.
    const expired = new Map(live.slice(0, -limit).map(t => [t.id, t]));
    const turns = saved.filter(t => {
      const other = expired.get(t.id);
      return !other || !sameRecord(t, other);
    }).slice(-limit);
    return { turns, changed: turns.length !== saved.length, complete: true };
  }
  const move = edit === "merge" ? undefined : edit.move;
  if (edit !== "merge") {
    const matches = (t: CapturedTurn) => sameRecord(t, edit.move)
      && fingerprint(source, t) === edit.move.tag;
    // A move tag identifies the original, but does not include its answer or completion.
    // A live retry may supersede an intermediate answer. Recovered copies need full coverage.
    for (const turn of saved) {
      if (!matches(turn)) continue;
      if (edit.move.exact ? !canRetireCopy(turn, edit.destination) : lostRawInput(turn, edit.destination)) return null;
      if (edit.deleting && !coversResponse(turn, edit.destination)) return null;
    }
    if (edit.move.exact || edit.deleting) {
      const turns = saved.filter(t => !matches(t));
      return {
        turns, changed: turns.length !== saved.length,
        complete: !edit.move.token || savedTurnsCovered(turns, live, source),
      };
    }
  }
  const result = mergeSavedTurns(saved, live, source, move);
  const turns = fitGuardedTurns(result, live, limit, source, abandoned);
  if (!turns) return null;
  return {
    turns,
    changed: result.changed || turns.length !== saved.length,
    complete: result.complete || savedTurnsCovered(turns, live, source),
  };
}
