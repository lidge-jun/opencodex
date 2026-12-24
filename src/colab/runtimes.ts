/**
 * The Colab runtimes OpenCodex created: start, choice, idle release and clean-up.
 *
 * A runtime uses the user's plan as long as it exists, so each one has a row in the ledger from
 * before Google is asked for it until Google confirmed that it is gone. The process that created it
 * looks after it. When that process is gone, the next one deletes the runtime. A runtime without a
 * row belongs to the user and is never named or touched.
 *
 * Several Google accounts can be saved. New work goes to the one in use, but a runtime stays with the
 * account that started it: every request about it uses that account's token, whichever is in use.
 */
import { randomUUID } from "node:crypto";
import { observeRecordedHolder, selfHolderIdentity } from "../lib/process-holder.mjs";
import type { ColabClock } from "./clock";
import { ColabRequestError, describeColabError } from "./errors";
import {
  ColabApiError, colabRuntimeExists, currentColabAccount, deleteColabRuntime, listColabRuntimeSpecs, pollColabOperation, requestColabRuntime, savedColabAccounts,
  type ColabApiErrorCode, type ColabHardware, type ColabRuntimeSpec,
} from "./google-api";
import { changeLedger, dropLedgerRow, readLedger, type LedgerRow } from "./ledger";
import { ColabSettingsError, readColabState, type ColabLimits } from "./state";

const MINUTE_MS = 60_000;
export const DEFAULT_IDLE_MINUTES = 30;
export const MAX_IDLE_MINUTES = 720;
/** How often the runtimes are looked at. Idle release is late by at most this much. */
const LOOK_MS = 15_000;
const POLL_MS = 3_000;
const LONGEST_PAUSE_MS = 30_000;
/** Google creates a runtime within minutes. After this it counts as failed. */
const CREATE_GIVE_UP_MS = 15 * MINUTE_MS;
const CREATE_REFUSED_GIVE_UP_MS = 2 * MINUTE_MS;
/** For this long "no such runtime" can also mean that Google has not finished creating it. */
const CREATE_SETTLED_MS = 20 * MINUTE_MS;
/** How long a sign-out waits for Google to confirm that the runtimes are gone. */
const SIGN_OUT_LIMIT_MS = 15_000;
/** Errors that come from the sign-in, so no request was sent. */
const SIGN_IN_ERRORS: ReadonlySet<ColabApiErrorCode> = new Set(["not_signed_in", "sign_in_again", "sign_in_failed", "account_changed"]);
/** Colab ends every runtime within about a day, so an older row of an account that is not saved is of no use. */
const FORGET_AFTER_MS = 7 * 24 * 60 * MINUTE_MS;

export interface RuntimeView {
  id: string;
  variant: "CPU" | "GPU" | "TPU";
  accelerator: string | null;
  highMemory: boolean;
  /** "unknown": another OpenCodex process looks after it, or none does any more. */
  state: "starting" | "ready" | "stopping" | "unknown";
  createdAt: string;
  idleMinutes: number;
  /** Null while a job runs. */
  idleReleaseAt: string | null;
  runningJobs: number;
  /** Sessions OpenCodex opened. */
  sessions: string[];
}

/** A Python session. Its calls run one after the other, in the order they were asked for. */
export interface ColabSession {
  /** Settles when the last call so far is over. */
  tail: Promise<void>;
  waiting: number;
}

/** A runtime this process looks after. */
export interface OwnRuntime {
  readonly id: string;
  readonly account: string;
  readonly hardware: ColabHardware;
  readonly createdAt: number;
  idleMinutes: number;
  state: "starting" | "ready" | "stopping";
  /** Settles when Google has made the runtime. Rejects with the reason when that failed. */
  ready: Promise<void>;
  readonly sessions: Map<string, ColabSession>;
  /** Unfinished jobs by ID: "run" has code to run, "start" only waits for the runtime. */
  readonly jobs: Map<string, "run" | "start">;
  transfers: number;
  lastUsedAt: number;
  /** Give the runtime back as soon as its last job is over. */
  releaseAfterJobs: boolean;
  /** Aborts with the reason once the runtime cannot be used any more. */
  readonly gone: AbortController;
  /** The deletion under way, so that two callers share one. */
  releasing?: Promise<boolean>;
}

export interface HardwareWish {
  /** "CPU" or a name Google lists, such as "T4". Letter case does not matter. */
  accelerator?: string;
  highMemory?: boolean;
}

const codeJobs = (runtime: OwnRuntime): number => [...runtime.jobs.values()].filter(kind => kind === "run").length;

const hardwareName = (hardware: ColabHardware): string => hardware.accelerator ?? hardware.variant;

/** Whether hardware is what someone asked for. Without a wish everything is. */
export function fits(hardware: ColabHardware, { accelerator, highMemory }: HardwareWish): boolean {
  return (accelerator === undefined || hardwareName(hardware).toLowerCase() === accelerator.toLowerCase())
    && (highMemory !== true || hardware.highMemory);
}

function hardwareList(specs: ColabRuntimeSpec[]): string {
  return [...new Set(specs.map(spec => `${hardwareName(spec)}${spec.highMemory ? " with high memory" : ""}`))].join(", ") || "none";
}

/** The runtime type for a wish. Without one it is the CPU, only because something has to be chosen. */
export function chooseHardware(specs: ColabRuntimeSpec[], wish: HardwareWish): ColabHardware {
  const accelerator = wish.accelerator ?? "CPU";
  const eligible = specs.filter(spec => spec.eligible);
  const named = specs.filter(spec => fits(spec, { accelerator }));
  if (named.length === 0) throw new ColabRequestError("invalid_body", `Google Colab has no such hardware. This account can use: ${hardwareList(eligible)}.`);
  // Some accelerators exist in one memory size only, and then that one is meant.
  const matching = named.filter(spec => spec.highMemory === (wish.highMemory === true));
  const chosen = matching.length > 0 ? matching : wish.highMemory === true ? [] : named;
  if (chosen.length === 0) throw new ColabRequestError("invalid_body", `This hardware has no high-memory runtime. This account can use: ${hardwareList(eligible)}.`);
  const usable = chosen.find(spec => spec.eligible);
  if (!usable) throw new ColabRequestError("not_eligible", `This account's Colab plan does not include this hardware. It can use: ${hardwareList(eligible)}.`);
  return { variant: usable.variant, accelerator: usable.accelerator, highMemory: usable.highMemory };
}

/**
 * What a failed request says about the runtime: "none" was made, "later" the same request may work,
 * "unsure" the answer is missing and the same request asks for it again, "maybe" there is one but
 * asking again does not help. `polling`: the failure is about an operation Google had accepted.
 */
function createVerdict(error: unknown, polling: boolean): "none" | "later" | "unsure" | "maybe" {
  if (!(error instanceof ColabApiError)) return "maybe";
  // Without an HTTP status the operation itself ended with this error.
  const ended = polling && error.status !== undefined && error.httpStatus === undefined;
  if (error.code === "unreachable" || (error.code === "unavailable" && !(ended && error.status === "INTERNAL"))) return "unsure";
  if (error.code === "quota") return "later";
  if (polling && !ended) return error.status === "NOT_FOUND" ? "unsure" : "maybe";
  return error.status !== undefined && error.status !== "INTERNAL" || SIGN_IN_ERRORS.has(error.code) ? "none" : "maybe";
}

/** What a log may say about an error: its code or the name of its class, never its text. */
function nameOf(error: unknown): string {
  return describeColabError(error)?.failure.code ?? (error instanceof Error ? error.name : typeof error);
}

export interface ColabRuntimesOptions {
  clock: ColabClock;
  /** How this process names itself in the ledger, and how it tells that another one is gone. */
  owner?: LedgerRow["owner"];
  ownerGone?: (owner: LedgerRow["owner"]) => boolean;
}

export class ColabRuntimes {
  readonly #clock: ColabClock;
  readonly #owner: LedgerRow["owner"];
  readonly #ownerGone: (owner: LedgerRow["owner"]) => boolean;
  readonly #own = new Map<string, OwnRuntime>();
  readonly #stopped = new AbortController();
  /** Accounts being removed. Nothing may start in one, or the runtime would outlive the sign-in. */
  readonly #ending: string[] = [];
  /** Runtimes whose failed deletion is in the log already. */
  readonly #reported = new Set<string>();
  #looking = false;

  constructor({ clock, owner = { pid: process.pid, ...selfHolderIdentity() }, ownerGone = holder => observeRecordedHolder(holder) === "gone" }: ColabRuntimesOptions) {
    this.#clock = clock;
    this.#owner = owner;
    this.#ownerGone = ownerGone;
  }

  // --- Views and choice --------------------------------------------------------------------------

  #view(runtime: Pick<LedgerRow, "id" | "hardware" | "createdAt" | "idleMinutes">): RuntimeView {
    const { id, hardware, createdAt } = runtime;
    const own = this.#own.get(id);
    const idle = own?.state === "ready" && own.jobs.size === 0;
    return {
      id,
      variant: hardware.variant,
      accelerator: hardware.accelerator,
      highMemory: hardware.highMemory,
      state: own?.state ?? "unknown",
      createdAt: new Date(createdAt).toISOString(),
      idleMinutes: own?.idleMinutes ?? runtime.idleMinutes,
      idleReleaseAt: idle ? new Date(own.lastUsedAt + own.idleMinutes * MINUTE_MS).toISOString() : null,
      runningJobs: own ? codeJobs(own) : 0,
      sessions: own ? [...own.sessions.keys()] : [],
    };
  }

  /** The runtimes of the account in use. While signed out, every one that Google did not confirm to be gone. */
  views(account = currentColabAccount()): RuntimeView[] {
    return readLedger().filter(row => account === null || row.account === account).map(row => this.#view(row));
  }

  /** Null once the runtime is gone. */
  view(runtime: OwnRuntime): RuntimeView | null {
    return this.#own.has(runtime.id) ? this.#view(runtime) : null;
  }

  /**
   * A runtime by name. A busy one is fine: a second session runs beside the first. Only work that
   * has `begun` may go on in a runtime of an account that is not in use any more.
   */
  find(id: string, begun = false): OwnRuntime {
    const own = this.#own.get(id);
    if (own && own.state !== "stopping" && (begun || own.account === currentColabAccount())) return own;
    if (!own && this.views().some(view => view.id === id)) throw new ColabRequestError("runtime_busy", "Another OpenCodex process looks after this runtime. Start one of your own.");
    throw new ColabRequestError("runtime_not_found");
  }

  /** A runtime with this hardware and no code to run, also one that is still starting: one where the client has a session, then a ready one, then the last used. */
  pick(wish: HardwareWish, sessionId: string): OwnRuntime | undefined {
    const account = currentColabAccount();
    const rank = (runtime: OwnRuntime): number => (runtime.sessions.has(sessionId) ? 2 : 0) + (runtime.state === "ready" ? 1 : 0);
    return [...this.#own.values()]
      .filter(runtime => runtime.state !== "stopping" && runtime.account === account && codeJobs(runtime) === 0 && !runtime.releaseAfterJobs && fits(runtime.hardware, wish))
      .sort((a, b) => rank(b) - rank(a) || b.lastUsedAt - a.lastUsedAt)[0];
  }

  // --- Start -------------------------------------------------------------------------------------

  #assertStarting(account: string | null): asserts account is string {
    if (this.#stopped.signal.aborted) throw new ColabRequestError("shutting_down");
    if (account === null || this.#ending.includes(account) || !savedColabAccounts().has(account)) throw new ColabApiError("not_signed_in");
  }

  /** Record a new runtime and ask Google for it. The answer comes before the runtime is ready. */
  async start(wish: HardwareWish, idleMinutes: number): Promise<OwnRuntime> {
    const account = currentColabAccount();
    this.#assertStarting(account);
    const hardware = chooseHardware(await listColabRuntimeSpecs(account), wish);
    const { maxRuntimes } = readColabState().limits;
    const createdAt = this.#clock.now();
    const row: LedgerRow = {
      id: `ocx-${randomUUID().replaceAll("-", "").slice(0, 12)}`, account, owner: this.#owner, hardware, idleMinutes, createdAt, confirmed: false,
    };
    await changeLedger(rows => {
      this.#assertStarting(account);
      if (maxRuntimes !== undefined && rows.filter(other => other.account === account).length >= maxRuntimes) {
        throw new ColabRequestError("limit_reached", `The user allows at most ${maxRuntimes} Colab runtime${maxRuntimes === 1 ? "" : "s"} at a time. Use or stop a running one.`);
      }
      return [...rows, row];
    });
    const runtime: OwnRuntime = {
      id: row.id, account, hardware, createdAt, idleMinutes, state: "starting", ready: Promise.resolve(),
      sessions: new Map(), jobs: new Map(), transfers: 0, lastUsedAt: createdAt, releaseAfterJobs: false, gone: new AbortController(),
    };
    this.#own.set(row.id, runtime);
    runtime.ready = this.#create(runtime, row);
    // Whoever waits for it gets the reason. Nobody has to.
    runtime.ready.catch(() => undefined);
    this.look();
    return runtime;
  }

  async #create(runtime: OwnRuntime, row: LedgerRow): Promise<void> {
    const { id, account, hardware, gone: { signal } } = runtime;
    const request = { id, account, hardware, requestId: randomUUID() };
    let operation: string | null = null;
    let pause = POLL_MS;
    /** An earlier request may have reached Google, so a refusal of a later one proves nothing. */
    let unsure = false;
    for (;;) {
      try {
        operation = operation === null ? await requestColabRuntime(request, signal) : await pollColabOperation(operation, account, signal);
        if (operation === null) break;
        pause = POLL_MS;
      } catch (error) {
        if (signal.aborted) throw signal.reason;
        const waited = this.#clock.now() - runtime.createdAt;
        const verdict = createVerdict(error, operation !== null);
        unsure ||= verdict === "unsure" || (verdict === "later" && operation !== null);
        const limit = verdict === "none" || verdict === "maybe" ? 0 : unsure ? CREATE_GIVE_UP_MS : CREATE_REFUSED_GIVE_UP_MS;
        if (waited >= limit) throw await this.#createFailed(runtime, error, unsure || verdict === "maybe");
        // The identical request waits for the same runtime instead of making another one.
        operation = null;
        pause = Math.min(pause * 2, LONGEST_PAUSE_MS);
      }
      await this.#clock.sleep(pause, signal);
      if (signal.aborted) throw signal.reason;
    }
    try {
      await changeLedger(rows => [...rows.filter(other => other.id !== id), { ...row, confirmed: true }]);
    } catch (error) {
      void this.#release(runtime, error);
      throw error;
    }
    if (signal.aborted) throw signal.reason;
    runtime.state = "ready";
    runtime.lastUsedAt = this.#clock.now();
  }

  /** Say why there is no runtime. One that Google may have made after all is deleted again. */
  async #createFailed(runtime: OwnRuntime, error: unknown, mayExist: boolean): Promise<unknown> {
    const reason = error instanceof ColabApiError && error.status === "FAILED_PRECONDITION"
      ? new ColabApiError("no_capacity", { status: error.status, reason: error.reason })
      : error;
    if (mayExist) await this.#release(runtime, reason);
    else {
      this.#leave(runtime, reason);
      await dropLedgerRow(runtime.id);
    }
    return reason;
  }

  // --- Use ---------------------------------------------------------------------------------------

  /** A job is over. True when the runtime went back with it and Google confirmed that. */
  async jobEnded(runtime: OwnRuntime, jobId: string, releaseAfter: boolean): Promise<boolean> {
    runtime.jobs.delete(jobId);
    // A job that ends before its runtime started was cancelled, and nobody else waits for that runtime.
    if (releaseAfter || (runtime.state === "starting" && runtime.jobs.size === 0)) runtime.releaseAfterJobs = true;
    return this.#used(runtime);
  }

  /** Run a part of a file transfer, during which the runtime is not idle. `begun`: not the first part. */
  async transfer<T>(id: string, begun: boolean, work: (runtime: OwnRuntime) => Promise<T>): Promise<T> {
    const runtime = this.find(id, begun);
    if (runtime.state !== "ready") throw new ColabRequestError("runtime_busy", "The runtime is still starting. Try again when colab_status shows it as ready.");
    runtime.transfers += 1;
    try {
      return await work(runtime);
    } finally {
      runtime.transfers -= 1;
      void this.#used(runtime);
    }
  }

  async #used(runtime: OwnRuntime): Promise<boolean> {
    runtime.lastUsedAt = this.#clock.now();
    return runtime.releaseAfterJobs && runtime.jobs.size === 0 && runtime.transfers === 0
      ? this.#release(runtime, new ColabRequestError("runtime_not_found"))
      : false;
  }

  /** Google said that the runtime does not exist. Ask once more before forgetting it, because a forgotten one is never stopped. */
  async confirmGone(runtime: OwnRuntime): Promise<boolean> {
    if (await colabRuntimeExists(runtime.id, runtime.account)) return false;
    this.#leave(runtime, new ColabRequestError("runtime_not_found", "The Colab runtime has stopped, and its files and variables are gone. Google ends runtimes at the limits of the plan, and the user can stop them in Colab."));
    await dropLedgerRow(runtime.id);
    return true;
  }

  /** Drop runtimes of an account that ended without OpenCodex. `ids` is Google's list, asked for at `askedAt`. */
  async compareWith(account: string, ids: ReadonlySet<string | null>, askedAt: number): Promise<void> {
    const missing = [...this.#own.values()].filter(runtime => runtime.account === account && runtime.state === "ready" && runtime.jobs.size === 0
      && runtime.transfers === 0 && runtime.lastUsedAt < askedAt && !ids.has(runtime.id));
    await Promise.allSettled(missing.map(runtime => this.confirmGone(runtime)));
  }

  // --- Release -----------------------------------------------------------------------------------

  /** Nobody can use the runtime from now on. Whoever does is told the reason. */
  #end(runtime: OwnRuntime, reason: unknown): void {
    runtime.state = "stopping";
    runtime.gone.abort(reason);
  }

  /** End a runtime that Google does not have (any more). */
  #leave(runtime: OwnRuntime, reason: unknown): void {
    this.#end(runtime, reason);
    this.#own.delete(runtime.id);
  }

  /** Ask Google to delete a runtime. Throws when that failed, and answers false while Google may still be creating it. */
  async #delete(id: string, signal?: AbortSignal): Promise<boolean> {
    const row = readLedger().find(candidate => candidate.id === id);
    if (row) {
      const outcome = await deleteColabRuntime(id, row.account, signal);
      const settled = row.confirmed || this.#clock.now() - row.createdAt >= CREATE_SETTLED_MS;
      // Unless another request has just deleted it.
      if (outcome === "absent" && !settled && readLedger().some(candidate => candidate.id === id)) return false;
      await dropLedgerRow(id);
    }
    this.#own.delete(id);
    this.#reported.delete(id);
    return true;
  }

  /** The same without an error. The row stays until Google confirmed the deletion, so `look` or the next start tries again. */
  async #tryDelete(id: string, signal?: AbortSignal): Promise<boolean> {
    try {
      return await this.#delete(id, signal);
    } catch (error) {
      this.#report(id, nameOf(error));
      return false;
    }
  }

  /** Once per runtime, because the deletion is tried again and again. */
  #report(id: string, code: string): void {
    if (!this.#reported.has(id)) console.warn(`[colab] Google did not confirm that runtime ${id} stopped (${code}).`);
    this.#reported.add(id);
  }

  /** True once Google confirmed that the runtime is gone. */
  #release(runtime: OwnRuntime, reason: unknown, signal?: AbortSignal): Promise<boolean> {
    this.#end(runtime, reason);
    runtime.releasing ??= this.#tryDelete(runtime.id, signal).finally(() => { runtime.releasing = undefined; });
    return runtime.releasing;
  }

  /** Stop a runtime by name, also one that another OpenCodex process looks after or that an account not in use started. */
  async stop(id: string): Promise<void> {
    const row = readLedger().find(candidate => candidate.id === id);
    if (!row || !savedColabAccounts().has(row.account)) throw new ColabRequestError("runtime_not_found");
    const own = this.#own.get(id);
    if (own) {
      this.#end(own, new ColabRequestError("runtime_not_found", "The Colab runtime was stopped."));
      await own.releasing;
    }
    // Not through #release, because the caller has to hear why it failed.
    if (await this.#delete(id)) return;
    throw new ColabRequestError("runtime_busy", "Google is still creating this runtime. OpenCodex stops it as soon as that is over.");
  }

  /**
   * Give back every runtime of one account, then run `commit`, which removes its credential. `left`
   * names the runtimes Google did not confirm to be gone within the limit.
   */
  async endAccount<T>(account: string, commit: () => Promise<T>): Promise<{ value: T; left: string[] }> {
    this.#ending.push(account);
    try {
      const reason = new ColabApiError("not_signed_in", { message: "The Google Colab sign-in ended while this was running, so its runtime was stopped." });
      for (const runtime of this.#own.values()) if (runtime.account === account) this.#end(runtime, reason);
      const ids = this.#recorded().filter(row => row.account === account).map(row => row.id);
      const limit = this.#clock.now() + SIGN_OUT_LIMIT_MS;
      const signal = AbortSignal.timeout(SIGN_OUT_LIMIT_MS);
      const gone = await Promise.all(ids.map(id => this.#deleteUntil(id, limit, signal)));
      return { value: await commit(), left: ids.filter((_id, index) => !gone[index]) };
    } finally {
      this.#ending.splice(this.#ending.indexOf(account), 1);
    }
  }

  /** A damaged ledger must not keep the user signed in. */
  #recorded(): LedgerRow[] {
    try {
      return readLedger();
    } catch (error) {
      if (error instanceof ColabSettingsError) return [];
      throw error;
    }
  }

  async #deleteUntil(id: string, limit: number, signal: AbortSignal): Promise<boolean> {
    for (let code = "still_starting"; ;) {
      let again = true;
      try {
        if (await this.#delete(id, signal)) return true;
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

  /** The process is about to exit. What Google does not confirm in time is left to the next start. */
  async shutdown(deadlineMs: number): Promise<void> {
    this.#stopped.abort();
    const reason = new ColabRequestError("shutting_down");
    const signal = AbortSignal.timeout(Math.max(0, deadlineMs - Date.now() - 150));
    await Promise.all([...this.#own.values()].map(runtime => this.#release(runtime, reason, signal)));
  }

  // --- Looking after -----------------------------------------------------------------------------

  /** Look after the runtimes from now on, as long as there are any. */
  look(): void {
    if (this.#looking || this.#stopped.signal.aborted) return;
    this.#looking = true;
    void (async () => {
      try {
        let more = true;
        while (more) {
          await this.#clock.sleep(LOOK_MS, this.#stopped.signal, true);
          // `lookOnce` may be over just before another start calls `look`, so the runtimes count as well.
          more = !this.#stopped.signal.aborted && (await this.#lookSafely() || this.#hasRuntimes());
        }
      } finally {
        this.#looking = false;
      }
    })();
  }

  /** The same when there is a runtime of a saved account, also one that another process left and one of an account not in use. */
  lookIfAny(): void {
    const saved = savedColabAccounts();
    if (this.#recorded().some(row => saved.has(row.account))) this.look();
  }

  /** One failed look must not end the looking, or an idle runtime would stay. */
  async #lookSafely(): Promise<boolean> {
    try {
      return await this.lookOnce();
    } catch (error) {
      console.warn(`[colab] Looking after the runtimes failed (${nameOf(error)}).`);
      return true;
    }
  }

  /** Runtimes of an account that is not saved cannot be reached until it signs in again. */
  #hasRuntimes(): boolean {
    const saved = savedColabAccounts();
    return [...this.#own.values()].some(runtime => saved.has(runtime.account));
  }

  /** Release what is idle, over a limit, or left behind. True while something is left to look after. */
  async lookOnce(): Promise<boolean> {
    let rows: LedgerRow[];
    let limits: ColabLimits;
    try {
      rows = readLedger();
      limits = readColabState().limits;
    } catch (error) {
      if (!(error instanceof ColabSettingsError)) throw error;
      return this.#hasRuntimes();
    }
    const saved = savedColabAccounts();
    const now = this.#clock.now();
    const work: Promise<boolean>[] = [];
    for (const runtime of [...this.#own.values()]) {
      if (!rows.some(row => row.id === runtime.id)) this.#leave(runtime, new ColabRequestError("runtime_not_found", "The Colab runtime was stopped."));
      else if (saved.has(runtime.account)) work.push(this.#lookAt(runtime, limits, now));
    }
    const left = rows.filter(row => !this.#own.has(row.id) && saved.has(row.account) && this.#leftBehind(row, now));
    work.push(...left.map(row => this.#tryDelete(row.id)));
    const forgotten = rows.filter(row => !saved.has(row.account) && now - row.createdAt > FORGET_AFTER_MS);
    await Promise.all(forgotten.map(row => dropLedgerRow(row.id)));
    return (await Promise.all(work)).includes(false) || this.#hasRuntimes();
  }

  /** The process that started it is gone, or it was this one and it lost track of the runtime. */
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
