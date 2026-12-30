import { createHash, randomUUID } from "node:crypto";
import { OAuthFileLockError, OAuthMutationBusyError, withLoginOnlyAdmission } from "../oauth/store";
import { GOOGLE_COLAB_PROVIDER_ID } from "../providers/login-only";
import type { ColabClock } from "./clock";
import { assertAgentAccess, ColabRequestError } from "./errors";
import {
  ColabApiError, colabRegistrations, listColabRuntimeSpecs, pollColabOperation, requestColabRuntime, savedColabAccounts, type ColabApiErrorCode,
} from "./google-api";
import { changeLedger, readLedger, sameRuntime, type LedgerRow } from "./ledger";
import { MINUTE_MS, chooseHardware, type HardwareWish, type OwnRuntime } from "./runtime-selection";
import { ColabSettingsError, type ColabLimits } from "./state";

const POLL_MS = 3_000;
const LONGEST_PAUSE_MS = 30_000;
const CREATE_GIVE_UP_MS = 15 * MINUTE_MS;
const CREATE_REFUSED_GIVE_UP_MS = 2 * MINUTE_MS;
const SIGN_IN_ERRORS: ReadonlySet<ColabApiErrorCode> = new Set(["not_signed_in", "sign_in_again", "sign_in_failed", "account_changed"]);

export const growingPause = (waited: number, shortest: number, longest: number): number => Math.min(Math.max(waited / 10, shortest), longest);
export const stoppedElsewhere = (): ColabRequestError => new ColabRequestError("runtime_not_found", "The Colab runtime was stopped.");

function createVerdict(error: unknown, polling: boolean): "none" | "later" | "unsure" | "maybe" {
  if (!polling && (error instanceof ColabSettingsError || error instanceof ColabRequestError
    && (error.code === "runtime_not_found" || error.code === "agent_access_off"))) return "none";
  if (!(error instanceof ColabApiError)) return "maybe";
  const ended = polling && error.status !== undefined && error.httpStatus === undefined;
  if (error.code === "unreachable" || (error.code === "unavailable" && !(ended && error.status === "INTERNAL"))) return "unsure";
  if (error.code === "quota") return polling && !ended ? "unsure" : "later";
  if (polling && !ended) return error.status === "NOT_FOUND" ? "unsure" : "maybe";
  return error.status !== undefined && error.status !== "INTERNAL" || SIGN_IN_ERRORS.has(error.code) ? "none" : "maybe";
}

interface CreationContext {
  clock: ColabClock;
  owner: LedgerRow["owner"];
  signal: AbortSignal;
  ending: readonly string[];
  setLimits: (limits: ColabLimits) => void;
  ownRows: () => LedgerRow[];
  alreadyStopped: (row: LedgerRow) => boolean;
  register: (runtime: OwnRuntime) => void;
  look: () => void;
  leave: (runtime: OwnRuntime, reason: unknown) => void;
  release: (runtime: OwnRuntime, reason: unknown) => Promise<boolean>;
  dropReservation: (runtime: OwnRuntime) => Promise<void>;
}

async function createRuntime(
  runtime: OwnRuntime, row: LedgerRow, loginId: string | undefined, context: CreationContext,
): Promise<void> {
  const { id, account, hardware, gone: { signal } } = runtime;
  const request = { id, account, hardware, requestId: randomUUID() };
  const beforeSend = (): void => {
    const saved = savedColabAccounts();
    if (!saved.has(account)) throw new ColabApiError("not_signed_in");
    if (saved.get(account) !== loginId) throw new ColabApiError("account_changed");
    const current = readLedger().find(entry => entry.id === id && entry.account === account);
    if (!current || !sameRuntime(current, row) || current.stopWanted) throw stoppedElsewhere();
    assertAgentAccess();
  };
  let operation: string | null = null;
  let retryPause = POLL_MS;
  let unsure = false;
  for (;;) {
    let pause: number;
    try {
      operation = operation === null ? await requestColabRuntime(request, signal, beforeSend) : await pollColabOperation(operation, account, signal);
      if (operation === null) break;
      const waited = context.clock.now() - runtime.createdAt;
      if (waited >= CREATE_GIVE_UP_MS) throw new ColabApiError("unavailable", { message: "Google did not finish creating the runtime within 15 minutes, so OpenCodex gave it up. Try again, or choose other hardware." });
      pause = growingPause(waited, POLL_MS, LONGEST_PAUSE_MS);
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      const waited = context.clock.now() - runtime.createdAt;
      const verdict = createVerdict(error, operation !== null);
      unsure ||= verdict === "unsure";
      const limit = verdict === "none" || verdict === "maybe" ? 0 : unsure ? CREATE_GIVE_UP_MS : CREATE_REFUSED_GIVE_UP_MS;
      if (waited >= limit) throw await createFailed(context, runtime, error, unsure || verdict === "maybe");
      operation = null;
      pause = retryPause = Math.min(retryPause * 2, LONGEST_PAUSE_MS);
    }
    await context.clock.sleep(pause, signal);
    if (signal.aborted) throw signal.reason;
  }
  runtime.confirmed = true;
  let detached = false;
  try {
    let stopWanted = false;
    await changeLedger(rows => {
      const current = rows.find(other => other.id === id);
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
    if (stopWanted) throw stoppedElsewhere();
  } catch (error) {
    if (detached) context.leave(runtime, error);
    else void context.release(runtime, error);
    throw error;
  }
  if (signal.aborted) throw signal.reason;
  runtime.state = "ready";
  runtime.lastUsedAt = context.clock.now();
}

async function createFailed(context: CreationContext, runtime: OwnRuntime, error: unknown, mayExist: boolean): Promise<unknown> {
  const reason = error instanceof ColabApiError && error.status === "FAILED_PRECONDITION"
    ? new ColabApiError("no_capacity", { status: error.status, reason: error.reason })
    : error;
  if (mayExist) await context.release(runtime, reason);
  else {
    context.leave(runtime, reason);
    await context.dropReservation(runtime);
  }
  return reason;
}

export const registrationTag = (registration: string): string => createHash("sha256").update(registration).digest("hex");

function startingAccount({ signal, ending }: CreationContext) {
  if (signal.aborted) throw new ColabRequestError("shutting_down");
  const { account, loginId, saved } = colabRegistrations();
  if (account === null || ending.includes(account) || !saved.has(account)) throw new ColabApiError("not_signed_in");
  const registrationId = saved.get(account);
  if (!registrationId) throw new ColabApiError("sign_in_again");
  return { account, loginId, registrationId };
}

export async function startRuntime(context: CreationContext, wish: HardwareWish, idleMinutes: number): Promise<OwnRuntime> {
  const { account, loginId, registrationId } = startingAccount(context);
  const hardware = chooseHardware(await listColabRuntimeSpecs(account), wish);
  const createdAt = context.clock.now();
  const row: LedgerRow = {
    id: `ocx-${randomUUID().replaceAll("-", "").slice(0, 12)}`, account, registrationTag: registrationTag(registrationId), owner: context.owner, hardware, idleMinutes, createdAt, confirmed: false,
  };
  try {
    await withLoginOnlyAdmission(GOOGLE_COLAB_PROVIDER_ID, () => changeLedger(rows => {
      const active = startingAccount(context);
      if (active.account !== account || active.loginId !== loginId || active.registrationId !== registrationId) throw new ColabApiError("account_changed");
      const limits = assertAgentAccess().limits;
      context.setLimits(limits);
      const { maxRuntimes } = limits;
      if (maxRuntimes !== undefined) {
        const ids = new Set([...rows, ...context.ownRows()]
          .filter(other => other.account === account && !context.alreadyStopped(other)).map(other => other.id));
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
  if (context.signal.aborted) {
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
  context.register(runtime);
  runtime.ready = createRuntime(runtime, row, loginId, context);
  runtime.ready.catch(() => undefined);
  context.look();
  return runtime;
}
