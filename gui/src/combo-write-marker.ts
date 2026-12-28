/**
 * Remembers combo writes whose outcome is not known, per proxy address.
 *
 * A marker goes to localStorage before a write is sent. A store that refuses the marker therefore stops
 * the write, and a store that fails later cannot lose its outcome. The marker starts with "2:" while the
 * write is open and with "1:" once its outcome is unknown. Another tab, or this one after a reload, reads
 * both as unresolved. A write with a known outcome takes its marker away again. The state of this window
 * is kept in memory, so it outlives the page component and any failing store.
 *
 * Another tab may see a marker late. Where the browser has Web Locks, a window therefore also holds one while it
 * writes, and a tab that cannot get it does not write. Without them, as on a page served over plain HTTP from another
 * machine, the marker alone keeps the tabs apart.
 */
import { createBoundedFetch } from "./bounded-fetch";

type WriteState = {
  unresolved: boolean;
  /** Unresolved only because of another tab's write. It ends when that tab takes its marker away. */
  waiting: boolean;
  /** Writes of this window that have not settled. */
  open: number;
  /** The last marker this window stored. */
  marker: string | null;
  /** The lock that the writes of this window share, and how many of them use it. Null inside: another tab has it. */
  lock: Promise<(() => void) | null> | null;
  users: number;
  /** Settles once the browser has taken back the last lock of this window. A new request before that would fail. */
  freed: Promise<unknown>;
  /** Told when another tab gave the lock back. */
  retries: Set<() => void>;
};
/** Runs one write and returns its value, or null when the write was not sent. The request takes the signal. */
export type ComboWriteGuard = <T>(send: (signal: AbortSignal) => Promise<T>) => Promise<{ value: T } | null>;
/** Sends a combo write with the fence of the page, and tells the page that its older rows are out of date. */
export type ComboWriteSender = (path: string, init: RequestInit) => Promise<Response>;
type StoreName = "localStorage" | "sessionStorage";

/**
 * A closed or reloaded page never takes its marker away, so a verified reload may clear one that is older than
 * this. A younger one stays even for the page that wrote it, because its outcome may still become known.
 * A page gives its request up earlier than that. The proxy refuses one that arrives after the verified reload.
 */
const OPEN_WRITE_MS = 60_000;
const WRITE_DEADLINE_MS = 45_000;
const CHANNEL = "ocx.combos.unknown.v1";
const states = new WeakMap<Window, Map<string, WriteState>>();

function stateFor(key: string): WriteState {
  const byKey = states.get(window) ?? new Map<string, WriteState>();
  states.set(window, byKey);
  const state = byKey.get(key) ?? { unresolved: false, waiting: false, open: 0, marker: null, lock: null, users: 0, freed: Promise.resolve(), retries: new Set() };
  byKey.set(key, state);
  return state;
}

function read(store: StoreName, key: string): string | null {
  try { return window[store].getItem(key); } catch { return null; }
}

function write(store: StoreName, key: string, value: string): boolean {
  try {
    window[store].setItem(key, value);
    return window[store].getItem(key) === value;
  } catch {
    return false;
  }
}

function remove(store: StoreName, key: string): void {
  try { window[store].removeItem(key); } catch { /* a marker that stays is read as unresolved */ }
}

function mark(state: WriteState, key: string, kind: "1" | "2"): boolean {
  const marker = `${kind}:${Date.now()}:${Math.random()}`;
  if (!write("localStorage", key, marker)) return false;
  state.marker = marker;
  return true;
}

/** The marker of the newest write any tab left open, or null. */
export function comboWriteMarker(key: string): string | null {
  return read("localStorage", key);
}

export function comboWritesRecordable(key: string): boolean {
  const probe = `${key}:probe`;
  const writable = write("localStorage", probe, "1");
  remove("localStorage", probe);
  return writable;
}

function block(state: WriteState): void {
  state.unresolved = true;
  state.waiting = false;
}

function endWait(state: WriteState, key: string): boolean {
  if (!state.waiting || comboWriteMarker(key) !== null) return false;
  state.waiting = false;
  // The other tab's marker had replaced the one of this window. Stay blocked if it cannot be stored again.
  if (state.open > 0 && !mark(state, key, "2")) return false;
  state.unresolved = false;
  return true;
}

function waitForOther(state: WriteState): void {
  if (!state.unresolved) state.waiting = true;
  state.unresolved = true;
}

function foundUnresolved(state: WriteState, key: string): boolean {
  endWait(state, key);
  const marker = comboWriteMarker(key);
  if (read("sessionStorage", key) !== null) block(state);
  else if (marker !== null && marker !== state.marker) waitForOther(state);
  return state.unresolved;
}

export function comboWritesUnresolved(key: string): boolean {
  return foundUnresolved(stateFor(key), key) || !comboWritesRecordable(key);
}

/** Whether this window is blocked. Unlike "comboWritesUnresolved" this does not take over the marker of another tab. */
export function comboWritesBlocked(key: string): boolean {
  return stateFor(key).unresolved;
}

const webLocks = () => window.navigator.locks as LockManager | undefined;
const lockName = (key: string) => key + ":write";

/** Take part in the lock of this window. The result gives it back, or is null while another tab holds it. */
async function joinLock(locks: LockManager, state: WriteState, key: string): Promise<(() => void) | null> {
  state.lock ??= state.freed.then(() => new Promise(resolve => {
    state.freed = locks.request(lockName(key), { ifAvailable: true }, lock => {
      if (!lock) return resolve(null);
      return new Promise<void>(release => { resolve(release); });
    }).catch(() => resolve(() => {})); // Without the lock the marker still decides.
  }));
  state.users += 1;
  const release = await state.lock;
  const leave = () => {
    state.users -= 1;
    if (state.users > 0) return;
    state.lock = null;
    release?.();
  };
  if (release) return leave;
  leave();
  return null;
}

/** Its marker may have come and gone unseen here, so the end of the lock is what tells this tab to look again. */
function retryAfterOther(locks: LockManager, state: WriteState, key: string): void {
  waitForOther(state);
  locks.request(lockName(key), { mode: "shared" }, () => {})
    .then(() => { for (const retry of state.retries) retry(); })
    .catch(() => { /* the user can still verify */ });
}

/** Run one combo write. It is not sent while an earlier one is unresolved or when it cannot be recorded. */
export async function withComboWrite<T>(
  key: string, send: (signal: AbortSignal) => Promise<T>, onRefused: () => void,
): Promise<{ value: T } | null> {
  const state = stateFor(key);
  const locks = webLocks();
  const leave = locks ? await joinLock(locks, state, key) : () => {};
  if (!leave) {
    retryAfterOther(locks!, state, key);
    onRefused();
    return null;
  }
  try {
    return await sendRecorded(state, key, send, onRefused);
  } finally {
    leave();
  }
}

async function sendRecorded<T>(
  state: WriteState, key: string, send: (signal: AbortSignal) => Promise<T>, onRefused: () => void,
): Promise<{ value: T } | null> {
  const free = !foundUnresolved(state, key);
  if (free && !mark(state, key, "2")) block(state);
  if (state.unresolved) {
    onRefused();
    return null;
  }
  state.open += 1;
  const deadline = createBoundedFetch(WRITE_DEADLINE_MS);
  try {
    return { value: await send(deadline.signal) };
  } finally {
    deadline.clear();
    state.open -= 1;
    if (state.open === 0 && state.marker !== null && comboWriteMarker(key) === state.marker) {
      if (!state.unresolved) remove("localStorage", key);
      else if (!state.waiting && state.marker.startsWith("2:")) mark(state, key, "1");
    }
  }
}

export function markComboWritesUnresolved(key: string): void {
  const state = stateFor(key);
  block(state);
  // The marker stays open while another write of this window is. If this fails, the earlier marker is still there.
  mark(state, key, state.open > 1 ? "2" : "1");
  write("sessionStorage", key, "1");
  try {
    const channel = new BroadcastChannel(CHANNEL);
    channel.postMessage({ key, latched: true });
    channel.close();
  } catch { /* the storage event tells the other tabs */ }
}

function openElsewhere(state: WriteState, key: string): boolean {
  const marker = comboWriteMarker(key);
  return marker !== null && marker !== state.marker && marker.startsWith("2:")
    && Date.now() - Number(marker.split(":")[1]) < OPEN_WRITE_MS;
}

/**
 * Call after a verified reload. False means that this tab stays blocked, because the write of another page
 * may still be open, or because an open write of this one cannot be recorded. A tab without an unresolved write leaves every marker alone.
 */
export function resolveComboWrites(key: string): boolean {
  const state = stateFor(key);
  if (!state.unresolved) return true;
  if (openElsewhere(state, key)) {
    remove("sessionStorage", key);
    state.waiting = true;
    return false;
  }
  // The new marker of another open write replaces the old one in one step. If that fails, the old one stays.
  if (state.open === 0) remove("localStorage", key);
  else if (!mark(state, key, "2")) {
    block(state);
    return false;
  }
  state.unresolved = false;
  state.waiting = false;
  remove("sessionStorage", key);
  return true;
}

/**
 * Report an unknown outcome in another tab, or in an earlier page of this one. "onReleased" follows when
 * this tab only waited for another tab's write and that tab knows its outcome, at once or after a verified reload.
 */
export function watchComboWrites(key: string, onUnresolved: () => void, onReleased: () => void): () => void {
  const state = stateFor(key);
  const report = () => {
    // Without a marker nothing would tell this tab that the other one is done.
    if (comboWriteMarker(key) === null) block(state);
    else waitForOther(state);
    onUnresolved();
  };
  const release = () => { if (endWait(state, key)) onReleased(); };
  const onStorage = (event: StorageEvent) => {
    if (event.key !== key) return;
    if (event.newValue?.startsWith("1:")) report();
    else release();
  };
  const onMessage = (event: MessageEvent<{ key?: unknown; latched?: unknown }>) => {
    if (event.data?.key === key && event.data.latched === true) report();
  };
  window.addEventListener("storage", onStorage);
  state.retries.add(release);
  let channel: BroadcastChannel | undefined;
  try {
    channel = new BroadcastChannel(CHANNEL);
    channel.addEventListener("message", onMessage);
  } catch { /* storage events remain */ }
  // The other write may have ended before this subscription.
  release();
  return () => {
    state.retries.delete(release);
    window.removeEventListener("storage", onStorage);
    channel?.removeEventListener("message", onMessage);
    channel?.close();
  };
}
