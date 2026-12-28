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
import { createHash, randomUUID } from "node:crypto";
import { observeRecordedHolder, selfHolderIdentity } from "../lib/process-holder.mjs";
import { LoginChangedDuringRemovalError, OAuthFileLockError, OAuthMutationBusyError, withLoginOnlyAdmission } from "../oauth/store";
import { GOOGLE_COLAB_PROVIDER_ID } from "../providers/login-only";
import type { ColabClock } from "./clock";
import { assertAgentAccess, ColabRequestError, describeColabError } from "./errors";
import {
  ColabApiError, colabRegistrations, colabRuntimeExists, currentColabAccount, deleteColabRuntime, listColabRuntimeSpecs, pollColabOperation, requestColabRuntime, savedColabAccounts,
  type ColabApiErrorCode, type ColabHardware, type ColabRuntimeSpec,
} from "./google-api";
import { changeLedger, dropLedgerRow, readLedger, sameRuntime, type LedgerRow } from "./ledger";
import { ColabSettingsError, readColabState, type ColabLimits } from "./state";

// Reauthentication keeps this identity. Removing and adding the same account does not.
const registrationTag = (registration: string): string => createHash("sha256").update(registration).digest("hex");

const MINUTE_MS = 60_000;
export const DEFAULT_IDLE_MINUTES = 30;
export const MAX_IDLE_MINUTES = 720;
/** How often the runtimes are looked at. Idle release is late by at most this much. */
const LOOK_MS = 15_000;
/** The longest pause before a deletion that Google refuses again and again is tried once more. */
const LONGEST_DELETION_PAUSE_MS = 30 * MINUTE_MS;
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
/** A retry cutoff is not a confirmation from Google. */
const RETIRE_AFTER_MS = 7 * 24 * 60 * MINUTE_MS;

/** A pause that grows with the time waited so far, so that waiting costs few requests and adds a tenth at most. */
const growingPause = (waited: number, shortest: number, longest: number): number => Math.min(Math.max(waited / 10, shortest), longest);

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
  /** Its code has to stop, and for long the runtime has not confirmed that it did. */
  stuck?: boolean;
}

/** A runtime this process looks after. */
export interface OwnRuntime {
  readonly id: string;
  readonly account: string;
  /** Private identity of the account row admitted under the auth writer. Never written to the ledger. */
  readonly registrationId: string;
  readonly hardware: ColabHardware;
  readonly createdAt: number;
  idleMinutes: number;
  /** Google confirmed that it exists. */
  confirmed: boolean;
  state: "starting" | "ready" | "stopping";
  /** Settles when Google has made the runtime. Rejects with the reason when that failed. */
  ready: Promise<void>;
  readonly sessions: Map<string, ColabSession>;
  /** Unfinished jobs by ID: "run" has code to run, "start" only waits for the runtime. */
  readonly jobs: Map<string, "run" | "start">;
  /** Who started it or ran code or moved files on it. Null stands for callers that did not say who they are. */
  readonly clients: Map<string | null, ClientUse>;
  transfers: number;
  lastUsedAt: number;
  /** Set when the runtime goes back as soon as its last job is over. */
  releaseWish?: ReleaseWish;
  /** Aborts with the reason once the runtime cannot be used any more. */
  readonly gone: AbortController;
  /** The deletion under way, so that two callers share one. */
  releasing?: Promise<boolean>;
}

/** What a job wants for its runtime at its end. Without a name it may have got one that others began to use since, and they keep files there. */
export type ReleaseWish = "always" | { whileOnlyUsedBy: string };

/** When a client last did something, counted over all uses of all runtimes. 0 means never. */
interface ClientUse {
  /** It started the runtime or uploaded to it, so its next code belongs here. */
  prepared: number;
  ran: number;
}

/** A client that needs a runtime for code. */
export interface RuntimeSeeker {
  client: string;
  session: string;
  /** It is going to end the runtime, so one that somebody else uses as well must not be taken. */
  alone: boolean;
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
  // A stop observed just before submitting a create leaves only earlier, uncertain attempts to clean up.
  if (!polling && (error instanceof ColabSettingsError || error instanceof ColabRequestError
    && (error.code === "runtime_not_found" || error.code === "agent_access_off"))) return "none";
  if (!(error instanceof ColabApiError)) return "maybe";
  // Without an HTTP status the operation itself ended with this error.
  const ended = polling && error.status !== undefined && error.httpStatus === undefined;
  if (error.code === "unreachable" || (error.code === "unavailable" && !(ended && error.status === "INTERNAL"))) return "unsure";
  // An operation that ended with it made nothing. Over the limit for questions, it goes on.
  if (error.code === "quota") return polling && !ended ? "unsure" : "later";
  if (polling && !ended) return error.status === "NOT_FOUND" ? "unsure" : "maybe";
  return error.status !== undefined && error.status !== "INTERNAL" || SIGN_IN_ERRORS.has(error.code) ? "none" : "maybe";
}

/** What a log may say about an error: its code or the name of its class, never its text. */
function nameOf(error: unknown): string {
  return describeColabError(error)?.failure.code ?? (error instanceof Error ? error.name : typeof error);
}

const stoppedElsewhere = (): ColabRequestError => new ColabRequestError("runtime_not_found", "The Colab runtime was stopped.");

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
  /** Defer local cancellation until an agent stop is accepted. Do not start new work in the meantime. */
  readonly #agentStops = new Set<string>();
  /** Accounts being removed. Nothing may start in one, or the runtime would outlive the sign-in. */
  readonly #ending: string[] = [];
  /** Runtimes Google did not delete: since when, when to try again, and the sign-in that was used. */
  readonly #refused = new Map<string, { since: number; next: number; signIn: string | undefined }>();
  /** Google already confirmed the stop. Retry only the local row removal. */
  readonly #pendingDrops = new Map<string, LedgerRow>();
  /** Files that cannot be read, each of which is in the log already. */
  readonly #unread = new Set<string>();
  /** The user's limits as they were last read. */
  #limits: ColabLimits = {};
  /** Counts the uses of runtimes. */
  #uses = 0;
  #looking = false;

  constructor({ clock, owner = { pid: process.pid, ...selfHolderIdentity() }, ownerGone = holder => observeRecordedHolder(holder) === "gone" }: ColabRuntimesOptions) {
    this.#clock = clock;
    this.#owner = owner;
    this.#ownerGone = ownerGone;
  }

  // --- Files that can be damaged -----------------------------------------------------------------

  /** Null while the file cannot be read. That is no reason to leave a runtime running, but the log says it once. */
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

  /** While `colab.json` cannot be read, the last known limits hold. */
  #currentLimits(): ColabLimits {
    this.#limits = this.#read("settings", readColabState)?.limits ?? this.#limits;
    return this.#limits;
  }

  /** What this process knows without the ledger: its own runtimes. */
  #ownRow(runtime: OwnRuntime): LedgerRow {
    const { id, account, hardware, idleMinutes, createdAt, confirmed, registrationId } = runtime;
    return { id, account, owner: this.#owner, hardware, idleMinutes, createdAt, confirmed, registrationTag: registrationTag(registrationId),
      ...(runtime.state === "stopping" ? { stopWanted: true } : {}) };
  }

  #ownRows(): LedgerRow[] {
    return [...this.#own.values()].map(runtime => this.#ownRow(runtime));
  }

  /** Restore only this process's missing row under the original registration. */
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

  /** A confirmed stop and its local bookkeeping can have different outcomes. */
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

  // --- Views and choice --------------------------------------------------------------------------

  #view(runtime: Pick<LedgerRow, "id" | "hardware" | "createdAt" | "idleMinutes">, own?: OwnRuntime): RuntimeView {
    const { id, hardware, createdAt } = runtime;
    const idle = own?.state === "ready" && own.jobs.size === 0 && own.transfers === 0;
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

  /** Read each store once for all user-facing account views. Never expose which missing account owns a row. */
  statusSnapshot() {
    const { account: selected, saved } = colabRegistrations();
    const ledger = this.#ledger();
    const rows = ledger ?? this.#ownRows();
    const views = (account: string | null = selected): RuntimeView[] =>
      rows.filter(row => !row.retired && !this.#alreadyStopped(row) && (account === null || row.account === account)).map(row => {
        const own = this.#own.get(row.id);
        if (!own || !sameRuntime(row, this.#ownRow(own))) return this.#view(row);
        if (saved.get(own.account) === own.registrationId) return this.#view(row, own);
        // Preserve cleanup status, but never show old sessions to a replacement registration.
        return { ...this.#view(row), state: own.state === "stopping" ? "stopping" : "unknown" };
      });
    const pending = rows.some(row => this.#alreadyStopped(row));
    const uncertain = ledger === null || rows.some(row => {
      if (this.#alreadyStopped(row)) return false;
      const current = saved.get(row.account);
      // A failed ledger write may leave a refused stop unmarked. A legacy
      // row without a tag cannot prove it belongs to the current registration.
      return (!this.#own.has(row.id) && this.#leftBehind(row, this.#clock.now()))
        || row.stopWanted === true || this.#refused.has(row.id) || !current
        || row.registrationTag !== registrationTag(current);
    });
    const retired = (account: string) => rows.filter(row => row.retired && row.account === account && !this.#alreadyStopped(row))
      .map(row => this.#view(row));
    return { views, retired, cleanupIncomplete: pending || uncertain, localCleanupOnly: pending && !uncertain };
  }

  /** The runtimes of the account in use. While signed out, every one that Google did not confirm to be gone. */
  views(account?: string | null): RuntimeView[] {
    return this.statusSnapshot().views(account);
  }

  /** Null once the runtime is gone. */
  view(runtime: OwnRuntime): RuntimeView | null {
    return this.#own.get(runtime.id) === runtime ? this.#view(runtime, runtime) : null;
  }

  /**
   * A runtime by name. A busy one is fine: a second session runs beside the first. Only work that
   * has `begun` may go on in a runtime of an account that is not in use any more.
   */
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

  /** Remember what a client did with a runtime. "read" says nothing about where its next code belongs. */
  noteUse(runtime: OwnRuntime, client: string | null, how: keyof ClientUse | "read"): void {
    const use = runtime.clients.get(client) ?? { prepared: 0, ran: 0 };
    if (how !== "read") use[how] = this.#uses += 1;
    runtime.clients.set(client, use);
  }

  /** Whether nobody but this client has started the runtime, run code or moved files on it. */
  usedOnlyBy(runtime: OwnRuntime, client: string | null): boolean {
    return [...runtime.clients.keys()].every(user => user === client);
  }

  /**
   * A runtime with this hardware and no code to run, also one that is still starting, but none that
   * does not answer. The first of:
   * one the client started or uploaded to after its last run, one with the session, the one of its
   * last run, a ready one, the last used.
   */
  pick(wish: HardwareWish, { client, session, alone }: RuntimeSeeker): OwnRuntime | undefined {
    const { account, saved } = colabRegistrations();
    const own = [...this.#own.values()].filter(runtime => saved.get(runtime.account) === runtime.registrationId);
    const lastRun = Math.max(0, ...own.map(runtime => runtime.clients.get(client)?.ran ?? 0));
    const rank = (runtime: OwnRuntime): number[] => {
      const { prepared = 0, ran = 0 } = runtime.clients.get(client) ?? {};
      return [prepared > lastRun ? prepared : 0, Number(runtime.sessions.has(session)), ran, Number(runtime.state === "ready"), runtime.lastUsedAt];
    };
    return own
      .filter(runtime => runtime.state !== "stopping" && !this.#agentStops.has(runtime.id) && runtime.account === account && codeJobs(runtime) === 0 && !runtime.releaseWish && fits(runtime.hardware, wish)
        && ![...runtime.sessions.values()].some(({ stuck }) => stuck)
        && (!alone || this.usedOnlyBy(runtime, client)))
      .map(runtime => ({ runtime, rank: rank(runtime) }))
      .sort((a, b) => b.rank.map((value, index) => value - a.rank[index]!).find(difference => difference !== 0) ?? 0)[0]?.runtime;
  }

  // --- Start -------------------------------------------------------------------------------------

  #startingAccount() {
    if (this.#stopped.signal.aborted) throw new ColabRequestError("shutting_down");
    const { account, loginId, saved } = colabRegistrations();
    if (account === null || this.#ending.includes(account) || !saved.has(account)) throw new ColabApiError("not_signed_in");
    const registrationId = saved.get(account);
    if (!registrationId) throw new ColabApiError("sign_in_again");
    return { account, loginId, registrationId };
  }

  /** Record a new runtime and ask Google for it. The answer comes before the runtime is ready. */
  async start(wish: HardwareWish, idleMinutes: number, client: string | null = null): Promise<OwnRuntime> {
    const { account, loginId, registrationId } = this.#startingAccount();
    const hardware = chooseHardware(await listColabRuntimeSpecs(account), wish);
    const createdAt = this.#clock.now();
    const row: LedgerRow = {
      id: `ocx-${randomUUID().replaceAll("-", "").slice(0, 12)}`, account, registrationTag: registrationTag(registrationId), owner: this.#owner, hardware, idleMinutes, createdAt, confirmed: false,
    };
    try {
      await withLoginOnlyAdmission(GOOGLE_COLAB_PROVIDER_ID, () => changeLedger(rows => {
        const active = this.#startingAccount();
        if (active.account !== account || active.loginId !== loginId || active.registrationId !== registrationId) throw new ColabApiError("account_changed");
        // A damaged settings file on the first maintenance pass must not erase an admitted duration limit.
        this.#limits = assertAgentAccess().limits;
        const { maxRuntimes } = this.#limits;
        if (maxRuntimes !== undefined) {
          // Until maintenance restores a missing row, this owner still knows about its runtime.
          // Count once per account and ID without writing over another owner's replacement.
          const ids = new Set([...rows, ...this.#ownRows()]
            .filter(other => other.account === account && !this.#alreadyStopped(other)).map(other => other.id));
          if (ids.size >= maxRuntimes) {
            throw new ColabRequestError("limit_reached", `The user allows at most ${maxRuntimes} Colab runtime${maxRuntimes === 1 ? "" : "s"} at a time for this account. Check running runtimes and unconfirmed stops in the dashboard.`);
          }
        }
        return [...rows, row];
      }));
    } catch (error) {
      if (error instanceof OAuthMutationBusyError || error instanceof OAuthFileLockError) throw new ColabSettingsError("settings_busy");
      throw error;
    }
    // Shutdown can finish while admission releases the writer. No create was submitted,
    // so withdraw only our pending row. Never send a DELETE for this reservation.
    if (this.#stopped.signal.aborted) {
      try {
        await changeLedger(rows => {
          const kept = rows.filter(other => other.confirmed || !sameRuntime(other, row));
          return kept.length === rows.length ? null : kept;
        });
      } catch {
        console.warn("[colab] Could not withdraw a pending runtime during shutdown.");
      }
      throw new ColabRequestError("shutting_down");
    }
    const runtime: OwnRuntime = {
      id: row.id, account, registrationId, hardware, createdAt, idleMinutes, confirmed: false, state: "starting", ready: Promise.resolve(),
      sessions: new Map(), jobs: new Map(), clients: new Map(), transfers: 0, lastUsedAt: createdAt, gone: new AbortController(),
    };
    this.noteUse(runtime, client, "prepared");
    this.#own.set(row.id, runtime);
    runtime.ready = this.#create(runtime, row, loginId);
    // Whoever waits for it gets the reason. Nobody has to.
    runtime.ready.catch(() => undefined);
    this.look();
    return runtime;
  }

  async #create(runtime: OwnRuntime, row: LedgerRow, loginId: string | undefined): Promise<void> {
    const { id, account, hardware, gone: { signal } } = runtime;
    const request = { id, account, hardware, requestId: randomUUID() };
    // Check every create submission, including retries and a resend after a 401. A poll
    // for an accepted operation and the DELETE used for cleanup must stay available.
    const beforeSend = (): void => {
      const saved = savedColabAccounts();
      if (!saved.has(account)) throw new ColabApiError("not_signed_in");
      if (saved.get(account) !== loginId) throw new ColabApiError("account_changed");
      const current = readLedger().find(entry => entry.id === id && entry.account === account);
      if (!current || !sameRuntime(current, row) || current.stopWanted) throw stoppedElsewhere();
      assertAgentAccess();
    };
    let operation: string | null = null;
    /** Grows with every failure, also when Google accepted a request in between. */
    let retryPause = POLL_MS;
    /** An earlier request may have reached Google, so a refusal of a later one proves nothing. */
    let unsure = false;
    for (;;) {
      let pause: number;
      try {
        operation = operation === null ? await requestColabRuntime(request, signal, beforeSend) : await pollColabOperation(operation, account, signal);
        if (operation === null) break;
        const waited = this.#clock.now() - runtime.createdAt;
        if (waited >= CREATE_GIVE_UP_MS) throw new ColabApiError("unavailable", { message: "Google did not finish creating the runtime within 15 minutes, so OpenCodex gave it up. Try again, or choose other hardware." });
        pause = growingPause(waited, POLL_MS, LONGEST_PAUSE_MS);
      } catch (error) {
        if (signal.aborted) throw signal.reason;
        const waited = this.#clock.now() - runtime.createdAt;
        const verdict = createVerdict(error, operation !== null);
        unsure ||= verdict === "unsure";
        const limit = verdict === "none" || verdict === "maybe" ? 0 : unsure ? CREATE_GIVE_UP_MS : CREATE_REFUSED_GIVE_UP_MS;
        if (waited >= limit) throw await this.#createFailed(runtime, error, unsure || verdict === "maybe");
        // The identical request waits for the same runtime instead of making another one.
        operation = null;
        pause = retryPause = Math.min(retryPause * 2, LONGEST_PAUSE_MS);
      }
      await this.#clock.sleep(pause, signal);
      if (signal.aborted) throw signal.reason;
    }
    runtime.confirmed = true;
    let detached = false;
    try {
      let stopWanted = false;
      await changeLedger(rows => {
        const current = rows.find(other => other.id === id);
        // A delayed reply can outlive another proxy's DELETE and sign-out. Never
        // recreate its row or take over a replacement with the same runtime ID.
        if (!current) {
          detached = colabRegistrations().saved.get(account) !== runtime.registrationId;
          throw stoppedElsewhere();
        }
        if (!sameRuntime(current, row)) {
          detached = true;
          throw stoppedElsewhere();
        }
        stopWanted = current.stopWanted === true;
        return rows.map(other => other === current ? { ...current, confirmed: true } : other);
      });
      // A stop from another process takes precedence over all work waiting for this runtime.
      if (stopWanted) throw stoppedElsewhere();
    } catch (error) {
      // A missing file with the same saved registration may still mean a billable
      // runtime. Keep the normal cleanup and retry path in that case.
      if (detached) this.#leave(runtime, error);
      else void this.#release(runtime, error);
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
      await this.#dropRow(this.#ownRow(runtime));
    }
    return reason;
  }

  // --- Use ---------------------------------------------------------------------------------------

  /** A job is over. True when the runtime went back with it and Google confirmed that. */
  async jobEnded(runtime: OwnRuntime, jobId: string, wish?: ReleaseWish): Promise<boolean> {
    runtime.jobs.delete(jobId);
    // A job that ends before its runtime started was cancelled, and nobody else waits for that runtime.
    const wanted = runtime.state === "starting" && runtime.jobs.size === 0 ? "always" : wish;
    if (runtime.releaseWish !== "always") runtime.releaseWish = wanted ?? runtime.releaseWish;
    return this.#used(runtime);
  }

  /** A fresh account registration never inherits access to a cached runtime token. */
  assertRegistered(runtime: Pick<OwnRuntime, "account" | "registrationId">): void {
    if (colabRegistrations().saved.get(runtime.account) !== runtime.registrationId) throw new ColabRequestError("runtime_not_found");
  }

  /** Only a receipt for this exact instance admits more work on an inactive account. */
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

  /** Google said that the runtime does not exist. Ask once more before forgetting it, because a forgotten one is never stopped. */
  async confirmGone(runtime: OwnRuntime): Promise<boolean> {
    if (await colabRuntimeExists(runtime.id, runtime.account)) return false;
    this.#leave(runtime, new ColabRequestError("runtime_not_found", "The Colab runtime has stopped, and its files and variables are gone. Google ends runtimes at the limits of the plan, and the user can stop them in Colab."));
    await this.#dropRow(this.#ownRow(runtime));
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
    if (this.#own.get(runtime.id) === runtime) this.#own.delete(runtime.id);
  }

  /** Ask Google to delete a runtime. Throws when that failed, and answers false while Google may still be creating it. */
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

  /** The same without an error. The row stays until Google confirmed the deletion, so `look` or the next start tries again. */
  async #tryDelete(id: string, signal?: AbortSignal): Promise<boolean> {
    try {
      return await this.#delete(id, signal);
    } catch (error) {
      this.#report(id, nameOf(error));
      return false;
    }
  }

  /** In the log once per runtime, because the deletion is tried again and again. The pause before that grows. */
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

  /** Whether it is too early for the next attempt. A new sign-in may change Google's answer, so it ends the pause. */
  #pausing(id: string, signIn: string | undefined, now: number): boolean {
    const refused = this.#refused.get(id);
    return refused !== undefined && now < refused.next && refused.signIn === signIn;
  }

  /** True once Google confirmed that the runtime is gone. */
  #release(runtime: OwnRuntime, reason: unknown, signal?: AbortSignal): Promise<boolean> {
    // A waiting job can finish with a release wish after we lost ownership.
    if (this.#own.get(runtime.id) !== runtime) return Promise.resolve(false);
    this.#end(runtime, reason);
    runtime.releasing ??= this.#tryDelete(runtime.id, signal).finally(() => { runtime.releasing = undefined; });
    return runtime.releasing;
  }

  /** Only the user's management command may stop a runtime of another saved account. */
  async stop(id: string, scope: "active" | "saved" = "saved"): Promise<{ cleanupIncomplete?: true }> {
    // For one that is not known here, a ledger that cannot be read is the error to report.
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
      // A denied agent stop must not arm #release. Once Google has confirmed a stop,
      // only local cleanup can remain pending, including after a concurrent release.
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

  /**
   * Give back every runtime of one account, then run `commit`, which removes its credential. `left`
   * names the runtimes Google did not confirm to be gone within the limit. A damaged ledger does not
   * keep the user signed in, but there may be runtimes nobody knows of then: `complete` is false.
   */
  async endAccount<T>(account: string, commit: () => Promise<T>): Promise<{ value: T; left: string[]; complete: boolean }> {
    this.#ending.push(account);
    try {
      const reason = new ColabApiError("not_signed_in", { message: "The Google Colab sign-in ended while this was running, so its runtime was stopped." });
      for (const runtime of this.#own.values()) if (runtime.account === account) this.#end(runtime, reason);
      const limit = this.#clock.now() + SIGN_OUT_LIMIT_MS;
      const signal = AbortSignal.timeout(SIGN_OUT_LIMIT_MS);
      const gone = new Map<string, boolean>();
      // A later readable ledger cannot prove that it still contains every row missed earlier.
      let complete = true;
      // Ask other owners to stop pending creates and retry failed cleanup when this account
      // can be reached again. Problems with the ledger must never prevent sign-out.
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
      // Also collect late rows from older processes that did not check the removal reservation.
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

  /** The process is about to exit. What Google does not confirm in time is named in the log and left to the next start. */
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

  // --- Looking after -----------------------------------------------------------------------------

  /** Use the same retry path for the first pass after startup or sign-in. */
  async lookAfterSignInOrStartup(): Promise<void> {
    if (!this.#stopped.signal.aborted && await this.#lookSafely()) this.look();
  }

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
    if (this.#rows().some(row => saved.has(row.account))) this.look();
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
    return this.#pendingDrops.size > 0 || [...this.#own.values()].some(runtime => saved.has(runtime.account));
  }

  /** Release what is idle, over a limit, or left behind. True while something is left to look after. */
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
    // Without the ledger nobody knows what is left, for example while another program holds the file.
    return (await Promise.all(work)).includes(false) || ledger === null || this.#hasRuntimes();
  }

  /** Stop automatic retries but preserve the owner's warning and explicit stop target. */
  async #retire(row: LedgerRow): Promise<void> {
    await changeLedger(rows => {
      if (!rows.some(other => sameRuntime(other, row))) return null;
      return rows.map(other => sameRuntime(other, row) ? { ...other, stopWanted: true, retired: true } : other);
    });
    const own = this.#own.get(row.id);
    if (own && sameRuntime(this.#ownRow(own), row)) this.#leave(own, new ColabRequestError("runtime_not_found"));
    this.#refused.delete(row.id);
  }

  /**
   * The row of an own runtime has gone. Either another process has stopped the runtime, or the user moved a
   * damaged file away, and then it still runs and gets its row back.
   */
  async #withoutRow(runtime: OwnRuntime, saved: boolean): Promise<boolean> {
    try {
      if (!saved || colabRegistrations().saved.get(runtime.account) !== runtime.registrationId) {
        this.#leave(runtime, stoppedElsewhere());
        return true;
      }
      // A 404 during creation is provisional. Stop admitting work and keep
      // ownership until a DELETE succeeds or the settlement window expires.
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
