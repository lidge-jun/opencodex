import { observeRecordedHolder, selfHolderIdentity } from "../lib/process-holder.mjs";
import { LoginChangedDuringRemovalError } from "../oauth/store";
import type { ColabClock } from "./clock";
import { ColabRequestError, describeColabError } from "./errors";
import {
  ColabApiError, colabRegistrations, colabRuntimeExists, currentColabAccount, deleteColabRuntime, savedColabAccounts,
} from "./google-api";
import { changeLedger, dropLedgerRow, readLedger, sameRuntime, type LedgerRow } from "./ledger";
import { ColabSettingsError, readColabState, type ColabLimits } from "./state";
import { registrationTag, startRuntime, growingPause, stoppedElsewhere } from "./runtime-creation";
import {
  MINUTE_MS, pickRuntime, runtimeView,
  type ClientUse, type HardwareWish, type OwnRuntime, type ReleaseWish, type RuntimeSeeker, type RuntimeView,
} from "./runtime-selection";

export { fits, type ColabSession, type HardwareWish, type OwnRuntime, type ReleaseWish, type RuntimeView } from "./runtime-selection";

export const DEFAULT_IDLE_MINUTES = 30;
export const MAX_IDLE_MINUTES = 720;
const LOOK_MS = 15_000;
const LONGEST_DELETION_PAUSE_MS = 30 * MINUTE_MS;
const CREATE_SETTLED_MS = 20 * MINUTE_MS;
const SIGN_OUT_LIMIT_MS = 15_000;
const RETIRE_AFTER_MS = 7 * 24 * 60 * MINUTE_MS;

function nameOf(error: unknown): string {
  return describeColabError(error)?.failure.code ?? (error instanceof Error ? error.name : typeof error);
}

export interface ColabRuntimesOptions {
  clock: ColabClock;
  owner?: LedgerRow["owner"];
  ownerGone?: (owner: LedgerRow["owner"]) => boolean;
}

export class ColabRuntimes {
  readonly #clock: ColabClock;
  readonly #owner: LedgerRow["owner"];
  readonly #ownerGone: (owner: LedgerRow["owner"]) => boolean;
  readonly #own = new Map<string, OwnRuntime>();
  readonly #stopped = new AbortController();
  readonly #agentStops = new Set<string>();
  readonly #ending: string[] = [];
  readonly #refused = new Map<string, { since: number; next: number; signIn: string | undefined }>();
  readonly #pendingDrops = new Map<string, LedgerRow>();
  readonly #unread = new Set<string>();
  #limits: ColabLimits = {};
  #uses = 0;
  #looking = false;

  constructor({ clock, owner = { pid: process.pid, ...selfHolderIdentity() }, ownerGone = holder => observeRecordedHolder(holder) === "gone" }: ColabRuntimesOptions) {
    this.#clock = clock;
    this.#owner = owner;
    this.#ownerGone = ownerGone;
  }

  #read<T>(file: string, read: () => T): T | null {
    try {
      const value = read();
      this.#unread.delete(file);
      return value;
    } catch (error) {
      if (!(error instanceof ColabSettingsError)) throw error;
      if (!this.#unread.has(file)) console.warn(`[colab] ${error.message}`);
      this.#unread.add(file);
      return null;
    }
  }

  #ledger(): LedgerRow[] | null {
    return this.#read("ledger", readLedger);
  }

  #currentLimits(): ColabLimits {
    this.#limits = this.#read("settings", readColabState)?.limits ?? this.#limits;
    return this.#limits;
  }

  #ownRow(runtime: OwnRuntime): LedgerRow {
    const { id, account, hardware, idleMinutes, createdAt, confirmed, registrationId } = runtime;
    return { id, account, owner: this.#owner, hardware, idleMinutes, createdAt, confirmed, registrationTag: registrationTag(registrationId),
      ...(runtime.state === "stopping" ? { stopWanted: true } : {}) };
  }

  #ownRows(): LedgerRow[] {
    return [...this.#own.values()].map(runtime => this.#ownRow(runtime));
  }

  async #restoreRow(runtime: OwnRuntime): Promise<void> {
    await changeLedger(rows => {
      if (this.#own.get(runtime.id) !== runtime || colabRegistrations().saved.get(runtime.account) !== runtime.registrationId) return null;
      if (rows.some(row => row.id === runtime.id)) return null;
      return [...rows, this.#ownRow(runtime)];
    });
  }

  #rows(): LedgerRow[] {
    return this.#ledger() ?? this.#ownRows();
  }

  #alreadyStopped(row: LedgerRow): boolean {
    const pending = this.#pendingDrops.get(row.id);
    return pending !== undefined && sameRuntime(pending, row);
  }

  async #dropRow(row: LedgerRow, onLedgerFailure?: () => void): Promise<void> {
    try {
      await dropLedgerRow(row);
      if (this.#alreadyStopped(row)) this.#pendingDrops.delete(row.id);
    } catch (error) {
      if (!(error instanceof ColabSettingsError)) throw error;
      this.#pendingDrops.set(row.id, row);
      onLedgerFailure?.();
      this.look();
    }
  }

  statusSnapshot() {
    const { account: selected, saved } = colabRegistrations();
    const ledger = this.#ledger();
    const rows = ledger ?? this.#ownRows();
    const views = (account: string | null = selected): RuntimeView[] =>
      rows.filter(row => !row.retired && !this.#alreadyStopped(row) && (account === null || row.account === account)).map(row => {
        const own = this.#own.get(row.id);
        if (!own || !sameRuntime(row, this.#ownRow(own))) return runtimeView(row);
        if (saved.get(own.account) === own.registrationId) return runtimeView(row, own);
        return { ...runtimeView(row), state: own.state === "stopping" ? "stopping" : "unknown" };
      });
    const pending = rows.some(row => this.#alreadyStopped(row));
    const uncertain = ledger === null || rows.some(row => {
      if (this.#alreadyStopped(row)) return false;
      const current = saved.get(row.account);
      return (!this.#own.has(row.id) && this.#leftBehind(row, this.#clock.now()))
        || row.stopWanted === true || this.#refused.has(row.id) || !current
        || row.registrationTag !== registrationTag(current);
    });
    const retired = (account: string) => rows.filter(row => row.retired && row.account === account && !this.#alreadyStopped(row))
      .map(row => runtimeView(row));
    return { views, retired, cleanupIncomplete: pending || uncertain, localCleanupOnly: pending && !uncertain };
  }

  views(account?: string | null): RuntimeView[] {
    return this.statusSnapshot().views(account);
  }

  view(runtime: OwnRuntime): RuntimeView | null {
    return this.#own.get(runtime.id) === runtime ? runtimeView(runtime, runtime) : null;
  }

  find(id: string, begun = false): OwnRuntime {
    const own = this.#own.get(id);
    const { account, saved } = colabRegistrations();
    if (own && !this.#agentStops.has(id) && own.state !== "stopping" && saved.get(own.account) === own.registrationId
        && (begun || own.account === account)) return own;
    if (!own && readLedger().some(row => row.id === id && !row.retired && !this.#alreadyStopped(row) && (account === null || row.account === account))) {
      throw new ColabRequestError("runtime_busy", "Another OpenCodex process looks after this runtime. Start one of your own.");
    }
    throw new ColabRequestError("runtime_not_found");
  }

  noteUse(runtime: OwnRuntime, client: string | null, how: keyof ClientUse | "read"): void {
    const use = runtime.clients.get(client) ?? { prepared: 0, ran: 0 };
    if (how !== "read") use[how] = this.#uses += 1;
    runtime.clients.set(client, use);
  }

  usedOnlyBy(runtime: OwnRuntime, client: string | null): boolean {
    return [...runtime.clients.keys()].every(user => user === client);
  }

  pick(wish: HardwareWish, seeker: RuntimeSeeker): OwnRuntime | undefined {
    return pickRuntime(this.#own, this.#agentStops, wish, seeker, (runtime, client) => this.usedOnlyBy(runtime, client));
  }

  start(wish: HardwareWish, idleMinutes: number, client: string | null = null): Promise<OwnRuntime> {
    return startRuntime({
      clock: this.#clock,
      owner: this.#owner,
      signal: this.#stopped.signal,
      ending: this.#ending,
      setLimits: limits => { this.#limits = limits; },
      ownRows: () => this.#ownRows(),
      alreadyStopped: row => this.#alreadyStopped(row),
      register: runtime => {
        this.noteUse(runtime, client, "prepared");
        this.#own.set(runtime.id, runtime);
      },
      look: () => this.look(),
      leave: (target, reason) => this.#leave(target, reason),
      release: (target, reason) => this.#release(target, reason),
      dropReservation: target => this.#dropRow(this.#ownRow(target)),
    }, wish, idleMinutes);
  }

  async jobEnded(runtime: OwnRuntime, jobId: string, wish?: ReleaseWish): Promise<boolean> {
    runtime.jobs.delete(jobId);
    const wanted = runtime.state === "starting" && runtime.jobs.size === 0 ? "always" : wish;
    if (runtime.releaseWish !== "always") runtime.releaseWish = wanted ?? runtime.releaseWish;
    return this.#used(runtime);
  }

  assertRegistered(runtime: Pick<OwnRuntime, "account" | "registrationId">): void {
    if (colabRegistrations().saved.get(runtime.account) !== runtime.registrationId) throw new ColabRequestError("runtime_not_found");
  }

  async transfer<T>(id: string, { client, kind, previous }: { client: string | null; kind: "upload" | "download"; previous?: OwnRuntime }, work: (runtime: OwnRuntime) => Promise<T>): Promise<T> {
    const runtime = this.find(id, previous !== undefined);
    if (previous && previous !== runtime) throw new ColabRequestError("runtime_not_found");
    if (runtime.state !== "ready") throw new ColabRequestError("runtime_busy", "The runtime is still starting. Try again when colab_status shows it as ready.");
    this.noteUse(runtime, client, kind === "upload" ? "prepared" : "read");
    runtime.transfers += 1;
    try {
      const result = await work(runtime);
      this.assertRegistered(runtime);
      return result;
    } finally {
      runtime.transfers -= 1;
      void this.#used(runtime);
    }
  }

  async #used(runtime: OwnRuntime): Promise<boolean> {
    runtime.lastUsedAt = this.#clock.now();
    const { releaseWish: wish } = runtime;
    if (wish !== undefined && wish !== "always" && !runtime.gone.signal.aborted && !this.usedOnlyBy(runtime, wish.whileOnlyUsedBy)) runtime.releaseWish = undefined;
    return runtime.releaseWish && runtime.jobs.size === 0 && runtime.transfers === 0
      ? this.#release(runtime, new ColabRequestError("runtime_not_found"))
      : false;
  }

  async confirmGone(runtime: OwnRuntime): Promise<boolean> {
    if (await colabRuntimeExists(runtime.id, runtime.account)) return false;
    this.#leave(runtime, new ColabRequestError("runtime_not_found", "The Colab runtime has stopped, and its files and variables are gone. Google ends runtimes at the limits of the plan, and the user can stop them in Colab."));
    await this.#dropRow(this.#ownRow(runtime));
    return true;
  }

  async compareWith(account: string, ids: ReadonlySet<string | null>, askedAt: number): Promise<void> {
    const missing = [...this.#own.values()].filter(runtime => runtime.account === account && runtime.state === "ready" && runtime.jobs.size === 0
      && runtime.transfers === 0 && runtime.lastUsedAt < askedAt && !ids.has(runtime.id));
    await Promise.allSettled(missing.map(runtime => this.confirmGone(runtime)));
  }

  #end(runtime: OwnRuntime, reason: unknown): void {
    runtime.state = "stopping";
    runtime.gone.abort(reason);
  }

  #leave(runtime: OwnRuntime, reason: unknown): void {
    this.#end(runtime, reason);
    if (this.#own.get(runtime.id) === runtime) this.#own.delete(runtime.id);
  }

  async #delete(id: string, signal?: AbortSignal, options: { activeAccount?: string; onLedgerFailure?: () => void } = {}): Promise<boolean> {
    const { activeAccount, onLedgerFailure } = options;
    const own = this.#own.get(id);
    const row = this.#rows().find(candidate => candidate.id === id) ?? (own && this.#ownRow(own));
    if (row) {
      const check = () => {
        if (activeAccount !== undefined && (row.retired || row.account !== activeAccount || currentColabAccount() !== activeAccount)) {
          throw new ColabRequestError("runtime_not_found");
        }
        const current = this.#rows().find(candidate => candidate.id === id);
        if (activeAccount !== undefined && current?.retired) throw stoppedElsewhere();
        if (current ? !sameRuntime(current, row) || (own && !sameRuntime(current, this.#ownRow(own)))
          : !own || this.#own.get(id) !== own || colabRegistrations().saved.get(row.account) !== own.registrationId) {
          throw stoppedElsewhere();
        }
      };
      check();
      if (this.#alreadyStopped(row)) {
        await this.#dropRow(row, onLedgerFailure);
        return true;
      }
      const outcome = await deleteColabRuntime(id, row.account, signal, check);
      const settled = row.confirmed || this.#clock.now() - row.createdAt >= CREATE_SETTLED_MS;
      if (outcome === "absent" && !settled) {
        check();
        if (own) {
          this.#end(own, stoppedElsewhere());
          await this.#restoreRow(own);
        }
        return false;
      }
      if (activeAccount !== undefined && own) this.#end(own, new ColabRequestError("runtime_not_found", "The Colab runtime was stopped."));
      await this.#dropRow(row, onLedgerFailure);
    }
    if (this.#own.get(id) === own) this.#own.delete(id);
    this.#refused.delete(id);
    return true;
  }

  async #tryDelete(id: string, signal?: AbortSignal): Promise<boolean> {
    try {
      return await this.#delete(id, signal);
    } catch (error) {
      this.#report(id, nameOf(error));
      return false;
    }
  }

  #report(id: string, code: string): void {
    const now = this.#clock.now();
    const before = this.#refused.get(id);
    if (!before) console.warn(`[colab] Google did not confirm that runtime ${id} stopped (${code}).`);
    const signIn = this.#signInOf(id);
    const since = before && before.signIn === signIn ? before.since : now;
    this.#refused.set(id, { since, next: now + growingPause(now - since, LOOK_MS, LONGEST_DELETION_PAUSE_MS), signIn });
  }

  #signInOf(id: string): string | undefined {
    const row = [...this.#rows(), ...this.#ownRows()].find(candidate => candidate.id === id);
    return row && savedColabAccounts().get(row.account);
  }

  #pausing(id: string, signIn: string | undefined, now: number): boolean {
    const refused = this.#refused.get(id);
    return refused !== undefined && now < refused.next && refused.signIn === signIn;
  }

  #release(runtime: OwnRuntime, reason: unknown, signal?: AbortSignal): Promise<boolean> {
    if (this.#own.get(runtime.id) !== runtime) return Promise.resolve(false);
    this.#end(runtime, reason);
    runtime.releasing ??= this.#tryDelete(runtime.id, signal).finally(() => { runtime.releasing = undefined; });
    return runtime.releasing;
  }

  async stop(id: string, scope: "active" | "saved" = "saved"): Promise<{ cleanupIncomplete?: true }> {
    const row = this.#rows().find(candidate => candidate.id === id) ?? readLedger().find(candidate => candidate.id === id);
    if (!row || (scope === "active" && (row.retired || row.account !== currentColabAccount())) || !savedColabAccounts().has(row.account)) {
      throw new ColabRequestError("runtime_not_found");
    }
    if (this.#agentStops.has(id)) throw new ColabRequestError("runtime_busy", "A stop request is already in progress.");
    const activeOnly = scope === "active";
    const own = this.#own.get(id);
    if (activeOnly) this.#agentStops.add(id);
    else {
      this.#refused.delete(id);
      if (own) this.#end(own, new ColabRequestError("runtime_not_found", "The Colab runtime was stopped."));
    }
    try {
      const stopped = own?.releasing && await own.releasing;
      if (stopped || await this.#delete(id, undefined, activeOnly ? { activeAccount: row.account } : undefined)) {
        return this.#alreadyStopped(row) ? { cleanupIncomplete: true } : {};
      }
      if (!own) await changeLedger(rows => {
        if (activeOnly && currentColabAccount() !== row.account) throw new ColabRequestError("runtime_not_found");
        return rows.map(other => sameRuntime(other, row) ? { ...other, stopWanted: true } : other);
      });
      this.look();
      throw new ColabRequestError("runtime_busy", "Google is still creating this runtime. OpenCodex stops it as soon as that is over.");
    } finally {
      if (activeOnly) this.#agentStops.delete(id);
    }
  }

  async endAccount<T>(account: string, commit: () => Promise<T>): Promise<{ value: T; left: string[]; complete: boolean }> {
    this.#ending.push(account);
    try {
      const reason = new ColabApiError("not_signed_in", { message: "The Google Colab sign-in ended while this was running, so its runtime was stopped." });
      for (const runtime of this.#own.values()) if (runtime.account === account) this.#end(runtime, reason);
      const limit = this.#clock.now() + SIGN_OUT_LIMIT_MS;
      const signal = AbortSignal.timeout(SIGN_OUT_LIMIT_MS);
      const gone = new Map<string, boolean>();
      let complete = true;
      try {
        await changeLedger(rows => {
          const needsStop = (row: LedgerRow) => row.account === account && !row.stopWanted;
          return rows.some(needsStop) ? rows.map(row => needsStop(row) ? { ...row, stopWanted: true } : row) : null;
        });
      } catch (error) {
        if (!(error instanceof ColabSettingsError)) throw error;
        complete = false;
      }
      const unasked = (): string[] => {
        const ledger = this.#ledger();
        if (ledger === null) complete = false;
        return [...new Set([...ledger ?? [], ...this.#ownRows()].filter(row => row.account === account && !gone.has(row.id)).map(row => row.id))];
      };
      const incomplete = () => { complete = false; };
      for (let ids = unasked(); ids.length > 0 && this.#clock.now() < limit; ids = unasked()) {
        await Promise.all(ids.map(async id => { gone.set(id, await this.#deleteUntil(id, limit, signal, incomplete)); }));
      }
      const pending = () => [...[...gone].flatMap(([id, confirmed]) => confirmed ? [] : id), ...unasked()];
      try {
        const value = await commit();
        return { value, left: pending(), complete };
      } catch (error) {
        if (error instanceof LoginChangedDuringRemovalError) {
          const unconfirmed = pending().length;
          error.noteCleanup([...gone.values()].filter(Boolean).length, unconfirmed, complete);
        }
        throw error;
      }
    } finally {
      this.#ending.splice(this.#ending.indexOf(account), 1);
    }
  }

  async #deleteUntil(id: string, limit: number, signal: AbortSignal, onLedgerFailure?: () => void): Promise<boolean> {
    for (let code = "still_starting"; ;) {
      let again = true;
      try {
        if (await this.#delete(id, signal, { onLedgerFailure })) return true;
      } catch (error) {
        code = nameOf(error);
        again = code === "unavailable" || code === "unreachable" || code === "quota";
      }
      if (!again || this.#clock.now() + 1_000 >= limit || signal.aborted) {
        this.#report(id, code);
        return false;
      }
      await this.#clock.sleep(1_000, signal);
    }
  }

  async shutdown(deadlineMs: number): Promise<void> {
    this.#stopped.abort();
    const reason = new ColabRequestError("shutting_down");
    const left = Math.max(0, deadlineMs - Date.now() - 150);
    const limit = this.#clock.now() + left;
    const signal = AbortSignal.timeout(left);
    await Promise.all([...this.#own.values()].map(runtime => {
      this.#end(runtime, reason);
      return this.#deleteUntil(runtime.id, limit, signal);
    }));
  }

  async lookAfterSignInOrStartup(): Promise<void> {
    if (!this.#stopped.signal.aborted && await this.#lookSafely()) this.look();
  }

  look(): void {
    if (this.#looking || this.#stopped.signal.aborted) return;
    this.#looking = true;
    void (async () => {
      try {
        let more = true;
        while (more) {
          await this.#clock.sleep(LOOK_MS, this.#stopped.signal, true);
          more = !this.#stopped.signal.aborted && (await this.#lookSafely() || this.#hasRuntimes());
        }
      } finally {
        this.#looking = false;
      }
    })();
  }

  lookIfAny(): void {
    const saved = savedColabAccounts();
    if (this.#rows().some(row => saved.has(row.account))) this.look();
  }

  async #lookSafely(): Promise<boolean> {
    try {
      return await this.lookOnce();
    } catch (error) {
      console.warn(`[colab] Looking after the runtimes failed (${nameOf(error)}).`);
      return true;
    }
  }

  #hasRuntimes(): boolean {
    const saved = savedColabAccounts();
    return this.#pendingDrops.size > 0 || [...this.#own.values()].some(runtime => saved.has(runtime.account));
  }

  async lookOnce(): Promise<boolean> {
    const limits = this.#currentLimits();
    for (const row of [...this.#pendingDrops.values()]) await this.#dropRow(row);
    const ledger = this.#ledger();
    const saved = savedColabAccounts();
    const now = this.#clock.now();
    const known: LedgerRow[] = [];
    for (const row of ledger ?? this.#ownRows()) {
      if (row.retired || this.#alreadyStopped(row)) continue;
      if (now - row.createdAt > RETIRE_AFTER_MS && (!saved.has(row.account) || this.#refused.has(row.id))) {
        await this.#retire(row);
      } else known.push(row);
    }
    const work: Promise<boolean>[] = [];
    for (const runtime of this.#own.values()) {
      const row = known.find(candidate => candidate.id === runtime.id);
      if (row && !sameRuntime(row, this.#ownRow(runtime))) {
        this.#leave(runtime, stoppedElsewhere());
        continue;
      }
      if (this.#pausing(runtime.id, saved.get(runtime.account), now)) continue;
      if (!row) work.push(this.#withoutRow(runtime, saved.has(runtime.account)));
      else if (saved.has(runtime.account)) work.push(row.stopWanted ? this.#release(runtime, stoppedElsewhere()) : this.#lookAt(runtime, limits, now));
    }
    const left = known.filter(row => !this.#own.has(row.id) && saved.has(row.account) && this.#leftBehind(row, now));
    work.push(...left.map(async row => !this.#pausing(row.id, saved.get(row.account), now) && await this.#tryDelete(row.id)));
    return (await Promise.all(work)).includes(false) || ledger === null || this.#hasRuntimes();
  }

  async #retire(row: LedgerRow): Promise<void> {
    await changeLedger(rows => {
      if (!rows.some(other => sameRuntime(other, row))) return null;
      return rows.map(other => sameRuntime(other, row) ? { ...other, stopWanted: true, retired: true } : other);
    });
    const own = this.#own.get(row.id);
    if (own && sameRuntime(this.#ownRow(own), row)) this.#leave(own, new ColabRequestError("runtime_not_found"));
    this.#refused.delete(row.id);
  }

  async #withoutRow(runtime: OwnRuntime, saved: boolean): Promise<boolean> {
    try {
      if (!saved || colabRegistrations().saved.get(runtime.account) !== runtime.registrationId) {
        this.#leave(runtime, stoppedElsewhere());
        return true;
      }
      if (!runtime.confirmed || runtime.state === "stopping") return this.#release(runtime, stoppedElsewhere());
      if (await colabRuntimeExists(runtime.id, runtime.account)) {
        await this.#restoreRow(runtime);
        return true;
      }
    } catch (error) {
      this.#report(runtime.id, nameOf(error));
      return false;
    }
    this.#leave(runtime, stoppedElsewhere());
    return true;
  }

  #leftBehind(row: LedgerRow, now: number): boolean {
    const own = row.owner.pid === this.#owner.pid && row.owner.startTime === this.#owner.startTime;
    return own ? now - row.createdAt > MINUTE_MS : this.#ownerGone(row.owner);
  }

  async #lookAt(runtime: OwnRuntime, { maxRuntimeMinutes }: ColabLimits, now: number): Promise<boolean> {
    if (runtime.state === "stopping") return this.#release(runtime, runtime.gone.signal.reason);
    if (maxRuntimeMinutes !== undefined && now - runtime.createdAt >= maxRuntimeMinutes * MINUTE_MS) {
      return this.#release(runtime, new ColabRequestError("limit_reached", `The runtime reached the user's limit of ${maxRuntimeMinutes} minutes and was stopped.`));
    }
    const unused = runtime.state === "ready" && runtime.jobs.size === 0 && runtime.transfers === 0;
    if (unused && now - runtime.lastUsedAt >= runtime.idleMinutes * MINUTE_MS) {
      return this.#release(runtime, new ColabRequestError("runtime_not_found", "The Colab runtime was idle for the chosen time and was stopped."));
    }
    return true;
  }
}
