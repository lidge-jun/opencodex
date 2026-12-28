/**
 * Disk-backed rows for API-key cooldowns (`<config dir>/api-key-cooldowns.json`).
 *
 * A confirmed quota or billing hold that lives only in memory is forgotten on restart, so a
 * restarted proxy re-offers a key the upstream said to leave alone until its reset. Each row is
 * `{provider, keyId, generation, cooldownUntil, epoch, allEpoch}` plus, for a refusal that proved
 * the key's quota or credit spent, `quotaSpentUntil` (a quota-only Combo reads it to leave a spent
 * pool), and nothing else; `generation` is a truncated fingerprint of the pool entry's key, so a key
 * replaced under the same id is never held by an old row.
 *
 * Only inline keys are persisted. A value the key resolver reads from the environment (any value
 * starting with `$`), a `keychain:` reference or a `gcp-sa:` marker names a secret that can change
 * behind an unchanged value, so its holds stay in memory, as before. An inline key is already in
 * `config.json` next to this file, so its fingerprint discloses nothing the directory lacks.
 *
 * Several proxies can share one home, so a flush re-reads the file under the config mutation lock
 * and merges instead of replacing:
 * - Rows are kept per generation. A peer still holding an old key's row cannot overwrite the
 *   current key's row; restore picks the row whose generation matches the configured key.
 * - A manual clear increments a counter (per provider, or one for every provider) stored in the
 *   file. Each row carries the counters its process knew when it recorded the hold, and only rows
 *   carrying the current counters survive a flush or a load. A peer that recorded before learning
 *   of a clear, however late it flushes, therefore cannot revive the hold; at worst a hold it
 *   recorded just after a peer's clear is not persisted and stays in that process's memory.
 *   Within one process the counter orders a clear and a later hold exactly.
 * - Among surviving rows of one provider, key id and generation the later expiry wins, and the
 *   later spent-quota evidence is kept with it.
 * - A busy lock or I/O failure keeps everything pending and retries with bounded backoff.
 * - A file in a newer data format is neither read nor replaced. Pending changes stay in memory, and
 *   the file is looked at again only when the next hold or clear is recorded, or at shutdown.
 * - Rows load once, at install, and only while unexpired and matching the current key.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFile } from "../config/atomic-write";
import { withConfigMutationLockSync } from "../config/mutation-lock";
import { getConfigDir } from "../config/paths";
import { registerOptionalShutdownHook } from "../lib/optional-shutdown-hooks";
import { recordOwnedConfigPath } from "../lib/config-ownership";
import { parseJsonStore, StateStoreForwardFormatError } from "../state/format-guard";
import type { OcxConfig } from "../types";
import { GCP_CREDENTIAL_MARKER_PREFIX, isKeychainReference } from "./api-key-resolve";
import {
  apiKeyCooldownGeneration,
  attachApiKeyCooldownPersistence,
  resetLocalApiKeyCooldowns,
  restoreApiKeyCooldowns,
} from "./api-key-cooldowns";

export interface ApiKeyCooldownHold { provider: string; keyId: string; generation: string; cooldownUntil: number; quotaSpentUntil?: number }
export interface ApiKeyCooldownRow extends ApiKeyCooldownHold { epoch: number; allEpoch: number }
export interface ApiKeyCooldownPersistence {
  /** Whether a hold for this configured key value may be written to disk. */
  persists(credential: string): boolean;
  record(hold: ApiKeyCooldownHold): void;
  clear(provider?: string): void;
}
interface StoredState { rows: ApiKeyCooldownRow[]; epochs: Record<string, number>; allEpoch: number }
/** Provider clear counters keyed by provider name; null-prototype, so a name like `valueOf` is an own key. */
const epochTable = (): Record<string, number> => Object.create(null) as Record<string, number>;

export const API_KEY_COOLDOWN_FILE = "api-key-cooldowns.json";
const FLUSH_DELAY_MS = 250;
const MAX_FLUSH_DELAY_MS = 4_000;
const SHUTDOWN_ATTEMPTS = 5;
const SHUTDOWN_RETRY_MS = 200;

export const API_KEY_COOLDOWN_RETRY_TIMING = { maxFlushDelayMs: MAX_FLUSH_DELAY_MS, shutdownRetryMs: SHUTDOWN_RETRY_MS };
let retryTiming = API_KEY_COOLDOWN_RETRY_TIMING;

/** Shortens the waits after a blocked write only for tests; null restores them. */
export function setApiKeyCooldownRetryTimingForTests(value: typeof API_KEY_COOLDOWN_RETRY_TIMING | null): void {
  retryTiming = value ?? API_KEY_COOLDOWN_RETRY_TIMING;
}

const holdKey = (row: ApiKeyCooldownHold) => `${row.provider}\0${row.keyId}\0${row.generation}`;
const taggedKey = (row: ApiKeyCooldownRow) => `${holdKey(row)}\0${row.epoch}\0${row.allEpoch}`;
const isTime = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/**
 * Mirrors `resolveProviderApiKey`: a `keychain:` value reads the OS keychain and `resolveEnvValue`
 * reads the environment for ANY value starting with `$`, so only a value matching neither is the
 * credential itself. A `gcp-sa:` marker is excluded too.
 */
export function isInlineApiKey(credential: string): boolean {
  return credential.length > 0 && !credential.startsWith("$") && !credential.startsWith(GCP_CREDENTIAL_MARKER_PREFIX)
    && !isKeychainReference(credential);
}

function errorCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : undefined;
}

/** Valid content of the file. Missing file or unparsable JSON is empty; other read errors and a newer format throw. */
export function readApiKeyCooldownState(path: string): StoredState {
  const empty: StoredState = { rows: [], epochs: epochTable(), allEpoch: 0 };
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return empty;
    throw error;
  }
  const parsed = parseJsonStore("api-key-cooldowns", text);
  const file = parsed as { version?: unknown; rows?: unknown; epochs?: unknown; allEpoch?: unknown } | null | undefined;
  if (file?.version !== 1) return empty;
  const state: StoredState = { rows: [], epochs: epochTable(), allEpoch: isCount(file.allEpoch) ? file.allEpoch : 0 };
  if (file.epochs && typeof file.epochs === "object" && !Array.isArray(file.epochs)) {
    for (const [provider, epoch] of Object.entries(file.epochs as Record<string, unknown>)) if (isCount(epoch)) state.epochs[provider] = epoch;
  }
  for (const value of Array.isArray(file.rows) ? file.rows : []) {
    const row = value as Partial<ApiKeyCooldownRow> | null;
    if (typeof row?.provider !== "string" || typeof row.keyId !== "string" || typeof row.generation !== "string") continue;
    if (!isTime(row.cooldownUntil) || !isCount(row.epoch) || !isCount(row.allEpoch)) continue;
    state.rows.push({ provider: row.provider, keyId: row.keyId, generation: row.generation,
      cooldownUntil: row.cooldownUntil, epoch: row.epoch, allEpoch: row.allEpoch,
      ...(isTime(row.quotaSpentUntil) && row.quotaSpentUntil > 0 ? { quotaSpentUntil: Math.min(row.quotaSpentUntil, row.cooldownUntil) } : {}) });
  }
  return state;
}

/** Two holds for one key and generation: the later expiry, keeping the later spent-quota evidence. */
function mergeHold<T extends ApiKeyCooldownHold>(prior: T | undefined, row: T, now: number): T {
  const base = !prior || row.cooldownUntil > prior.cooldownUntil ? row : prior;
  const quotaSpentUntil = Math.max(prior?.quotaSpentUntil ?? 0, row.quotaSpentUntil ?? 0);
  const merged: T = { ...base };
  delete merged.quotaSpentUntil;
  if (quotaSpentUntil > now) merged.quotaSpentUntil = quotaSpentUntil;
  return merged;
}

/** Rows that postdate every recorded clear and have not expired, one per provider/key/generation. */
function liveRows(rows: Iterable<ApiKeyCooldownRow>, epochs: Record<string, number>, allEpoch: number, now: number): ApiKeyCooldownRow[] {
  const out = new Map<string, ApiKeyCooldownRow>();
  for (const row of rows) {
    if (row.cooldownUntil <= now || row.allEpoch !== allEpoch || row.epoch !== (epochs[row.provider] ?? 0)) continue;
    out.set(holdKey(row), mergeHold(out.get(holdKey(row)), row, now));
  }
  return [...out.values()];
}

export class ApiKeyCooldownStore implements ApiKeyCooldownPersistence {
  /**
   * Pending holds, each tagged with the counters this process knew when it recorded them. One
   * entry per provider, key, generation and counters (the longest expiry), so a write that keeps
   * failing holds at most one entry per configured key.
   */
  private readonly dirty = new Map<string, ApiKeyCooldownRow>();
  /** Whether counters were ever read from disk; a later increase is a peer's clear. */
  private adopted = false;
  /** Counters as last read from disk, plus this process's own unwritten clears. */
  private readonly epochs = new Map<string, number>();
  private allEpoch = 0;
  private readonly bumped = new Set<string>();
  private bumpedAll = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private delayMs = FLUSH_DELAY_MS;
  /**
   * False once detached while writes were still pending: the store keeps retrying them for its
   * home, but the process-wide hold map then belongs to another home and must not be touched.
   */
  private active = true;
  /** Called once a detached store has written everything. */
  private onDrained: (() => void) | undefined;
  /** Set while the file on disk has a newer format than this build supports. */
  private refusal: StateStoreForwardFormatError | undefined;
  /** Whether the last flush met that file, as opposed to a busy lock that is worth another attempt. */
  private flushRefused = false;

  constructor(readonly dir: string) {}

  get path(): string { return join(this.dir, API_KEY_COOLDOWN_FILE); }

  /** Pending holds not yet written (diagnostics and tests). */
  get pendingHolds(): number { return this.dirty.size; }

  /** Why the file is neither read nor written, if it has a newer format. */
  get formatRefusal(): StateStoreForwardFormatError | undefined { return this.refusal; }

  private readDisk(): StoredState {
    try {
      const state = readApiKeyCooldownState(this.path);
      this.refusal = undefined;
      return state;
    } catch (error) {
      if (error instanceof StateStoreForwardFormatError) {
        if (!this.refusal) console.warn(`[api-key-cooldowns] ${error.message} Cooldowns stay in memory.`);
        this.refusal = error;
      }
      throw error;
    }
  }

  /** Pending holds that still carry the current clear counters, for restoring when the store is reattached. */
  pendingRows(now = Date.now()): ApiKeyCooldownRow[] {
    return liveRows(this.dirty.values(), Object.assign(epochTable(), Object.fromEntries(this.epochs)), this.allEpoch, now);
  }

  /** Stop touching the process-wide holds and keep retrying pending writes; `drained` runs once they land. */
  detachRetrying(drained: () => void): void {
    this.active = false;
    this.onDrained = drained;
    if (this.pending()) this.schedule();
    else drained();
  }

  /** Own the process-wide holds again (the store's home is current once more). */
  reactivate(): void {
    this.active = true;
    this.onDrained = undefined;
  }

  /**
   * Live rows on disk now, adopting the file's clear counters. While a clear of this store's is not
   * written yet, every disk row it covers is left out (a peer may have reached the same counter
   * independently, so the counter alone cannot tell a row recorded after it); only this store's
   * own pending holds recorded after the clear survive it. Throws on a read error other than a
   * missing file, and when the file has a newer format.
   */
  load(now = Date.now()): ApiKeyCooldownRow[] {
    const state = this.readDisk();
    this.adopt(state);
    if (this.bumpedAll) return [];
    return liveRows(state.rows, state.epochs, state.allEpoch, now).filter(row => !this.bumped.has(row.provider));
  }

  /**
   * Take the file's counters. A counter that moved past what this process knew is another
   * process's clear: this process's own in-memory holds for it are dropped too, so a later refusal
   * starts a fresh hold instead of extending the cleared one.
   */
  private adopt(state: StoredState, written?: { providers: ReadonlySet<string>; all: boolean }): void {
    // A counter this flush itself wrote is our own clear, possibly rebased above a peer's: the holds
    // tagged with it were recorded after that clear and must stay.
    if (written?.all) this.allEpoch = state.allEpoch;
    else if (!this.bumpedAll) {
      if (this.active && this.adopted && state.allEpoch > this.allEpoch) resetLocalApiKeyCooldowns();
      this.allEpoch = state.allEpoch;
    }
    for (const [provider, epoch] of Object.entries(state.epochs)) {
      if (written?.providers.has(provider)) { this.epochs.set(provider, epoch); continue; }
      if (this.bumped.has(provider)) continue;
      if (this.active && this.adopted && epoch > (this.epochs.get(provider) ?? 0)) resetLocalApiKeyCooldowns(provider);
      this.epochs.set(provider, epoch);
    }
    this.adopted = true;
  }

  persists(credential: string): boolean {
    return isInlineApiKey(credential);
  }

  record(hold: ApiKeyCooldownHold): void {
    const row: ApiKeyCooldownRow = { ...hold, epoch: this.epochs.get(hold.provider) ?? 0, allEpoch: this.allEpoch };
    this.dirty.set(taggedKey(row), mergeHold(this.dirty.get(taggedKey(row)), row, 0));
    this.schedule();
  }

  clear(provider?: string): void {
    if (provider === undefined) {
      this.allEpoch += 1;
      this.bumpedAll = true;
      this.dirty.clear();
    } else {
      this.epochs.set(provider, (this.epochs.get(provider) ?? 0) + 1);
      this.bumped.add(provider);
      for (const [key, row] of this.dirty) if (row.provider === provider) this.dirty.delete(key);
    }
    this.schedule();
  }

  private pending(): boolean {
    return this.bumpedAll || this.bumped.size > 0 || this.dirty.size > 0;
  }

  private schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = undefined; this.flush(); }, this.delayMs);
    (this.timer as { unref?: () => void }).unref?.();
  }

  /**
   * Write pending changes now. Returns false and keeps them if the write could not run. It is then
   * retried, except for a newer format on disk, which waiting does not change.
   */
  flush(now = Date.now()): boolean {
    if (!this.pending()) return true;
    // A running server's config dir exists; a removed one (a test home) has nowhere to persist to.
    if (!existsSync(this.dir)) { this.discardPending(); return true; }
    const path = this.path;
    let written: StoredState | undefined;
    this.flushRefused = false;
    try {
      withConfigMutationLockSync(() => {
        const disk = this.readDisk();
        // A clear of ours lands strictly after every clear already on disk; holds we recorded after
        // it move to the counter actually written. Anything else keeps the counter it was recorded with.
        const allEpoch = this.bumpedAll ? Math.max(disk.allEpoch + 1, this.allEpoch) : disk.allEpoch;
        const epochs = Object.assign(epochTable(), disk.epochs);
        for (const provider of this.bumped) epochs[provider] = Math.max((disk.epochs[provider] ?? 0) + 1, this.epochs.get(provider) ?? 0);
        const own = [...this.dirty.values()].map(row => ({
          ...row,
          epoch: this.bumped.has(row.provider) && row.epoch === this.epochs.get(row.provider) ? epochs[row.provider]! : row.epoch,
          allEpoch: this.bumpedAll && row.allEpoch === this.allEpoch ? allEpoch : row.allEpoch,
        }));
        const rows = liveRows([...disk.rows, ...own], epochs, allEpoch, now);
        // Registered under this store's home, which can differ from the current config dir when a
        // surviving server's store is rebound while another home is current.
        recordOwnedConfigPath(this.dir, path);
        atomicWriteFile(path, JSON.stringify({ version: 1, rows, epochs, allEpoch }));
        written = { rows, epochs, allEpoch };
      }, this.dir);
    } catch (error) {
      if (error instanceof StateStoreForwardFormatError) { this.flushRefused = true; return false; }
      // Lock held by another process or an I/O error: keep everything and retry later.
      this.delayMs = Math.min(this.delayMs * 2, retryTiming.maxFlushDelayMs);
      this.schedule();
      return false;
    }
    const own = { providers: new Set(this.bumped), all: this.bumpedAll };
    this.discardPending();
    if (written) this.adopt(written, own);
    if (!this.active) { const drained = this.onDrained; this.onDrained = undefined; drained?.(); }
    return true;
  }

  private discardPending(): void {
    this.dirty.clear();
    this.bumped.clear();
    this.bumpedAll = false;
    this.delayMs = FLUSH_DELAY_MS;
  }

  /** Bounded final write for a detach; never blocks for more than about a second. True when nothing is left pending. */
  flushForShutdown(): boolean {
    let flushed = false;
    for (let attempt = 0; attempt < SHUTDOWN_ATTEMPTS; attempt += 1) {
      if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
      if (this.flush()) { flushed = true; break; }
      if (this.flushRefused) break;
      if (attempt < SHUTDOWN_ATTEMPTS - 1) Bun.sleepSync(retryTiming.shutdownRetryMs);
    }
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    return flushed;
  }

}

/** Keep only rows whose pool entry still exists and still carries the inline key the row was recorded for. */
export function rowsMatchingCurrentKeys<T extends ApiKeyCooldownHold>(rows: readonly T[], config: Pick<OcxConfig, "providers">): T[] {
  return rows.filter(row => {
    const entry = config.providers[row.provider]?.apiKeyPool?.find(candidate => candidate.id === row.keyId);
    return entry !== undefined && isInlineApiKey(entry.key)
      && apiKeyCooldownGeneration(row.provider, row.keyId, entry.key) === row.generation;
  });
}

let installed: { store: ApiKeyCooldownStore; detach: () => void; detachShutdown: () => void } | undefined;
/** Detached stores still retrying writes for their home, so reinstalling that home reuses their pending state. */
const retrying = new Map<string, ApiKeyCooldownStore>();

/**
 * Bind persistence to the running server's config dir and restore holds that are unexpired and
 * still belong to the configured key. The server background lifecycle calls this when a server
 * starts (and again for the surviving server when a newer one stops) and
 * `uninstallApiKeyCooldownPersistence` when the last one stops; repeat calls for the same dir are
 * no-ops. Installing for another dir first drops the in-memory holds, which belong to the previous
 * home. A failed read leaves the server running with in-memory cooldowns.
 */
export function installApiKeyCooldownPersistence(
  config: Pick<OcxConfig, "providers">, now = Date.now(), dir = getConfigDir(),
): ApiKeyCooldownStore {
  if (installed?.store.dir === dir) return installed.store;
  // Holds restored or recorded for another home are not this home's.
  if (installed) uninstallApiKeyCooldownPersistence({ dropLocalHolds: true });
  // A store still retrying this home's writes carries holds the file may not have yet.
  const resumed = retrying.get(dir);
  retrying.delete(dir);
  resumed?.reactivate();
  const store = resumed ?? new ApiKeyCooldownStore(dir);
  let diskRows: ApiKeyCooldownRow[] = [];
  try {
    diskRows = store.load(now);
  } catch {
    // An unreadable file restores nothing from disk; later writes still try to persist. One in a
    // newer format is left alone by them too.
  }
  // Pending holds of a resumed store are restored by the counters it last knew; its next flush
  // re-filters them against the file, so a peer's clear it has not seen yet still wins on disk.
  restoreApiKeyCooldowns(rowsMatchingCurrentKeys([...diskRows, ...store.pendingRows(now)], config), now);
  installed = {
    store,
    detach: attachApiKeyCooldownPersistence(store),
    detachShutdown: registerOptionalShutdownHook("api-key-cooldowns", () => uninstallApiKeyCooldownPersistence()),
  };
  return store;
}

/**
 * Flush and detach the installed store. The final server release and a home change also drop the
 * in-memory holds that home owned, so a server started later for another home inherits none;
 * holds recorded after that belong to whichever home installs next. The process-exit hook keeps
 * them, because turns still draining keep consulting them.
 */
export function uninstallApiKeyCooldownPersistence(options: { dropLocalHolds?: boolean } = {}): void {
  if (!installed) return;
  const current = installed;
  installed = undefined;
  current.detach();
  current.detachShutdown();
  // A busy lock (another process mid-write) must not lose this home's pending holds: the detached
  // store keeps retrying on its own timer without touching the holds of whichever home is next,
  // and reinstalling this home picks it up again.
  if (!current.store.flushForShutdown()) {
    const { store } = current;
    retrying.set(store.dir, store);
    store.detachRetrying(() => { if (retrying.get(store.dir) === store) retrying.delete(store.dir); });
  }
  if (options.dropLocalHolds === true) resetLocalApiKeyCooldowns();
}
