/**
 * Signing in again to an account label that already exists.
 *
 * The official CLI owns the sign-in, which runs in a Terminal (src/cli/account-agy.ts), while the dashboard
 * route starts it and reports on it. The two processes meet in one private ticket file per label: it admits
 * one sign-in at a time, and deleting it cancels that sign-in. A named label signs in to a separate private
 * directory first, so the old credential keeps working until the new one replaces it, and the label keeps
 * its CLI data, its place in the pool and its selection. OpenCodex moves the credential file but never reads it.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ConfigMutationLockError, withConfigMutationLockSync } from "../../config/mutation-lock";
import { selfHolderIdentity } from "../../lib/process-holder.mjs";
import {
  loginMarkerFile, profileCredentialFile, registeredProfile, registeredProfileNames, signedInProfile, validProfileName,
} from "./profiles";
import { dropTicket, readTicket, replaceFile, signInDir, ticketActive, writeTicket } from "./relogin-ticket";

/** Set on the Terminal the dashboard opens: the reservation its sign-in belongs to. */
export const RELOGIN_TICKET_ENV = "OPENCODEX_AGY_RELOGIN";
/** How long that Terminal has to start the sign-in. */
const RESERVATION_MS = 60_000;
const COMMIT_WAIT_MS = 5_000;
const CANCEL_POLL_MS = 500;

/** Another sign-in holds the label. */
export class ReloginOpenError extends Error {
  override readonly name = "ReloginOpenError";
}

/** The sign-in in progress for a label. */
export function activeRelogin(name: string, root: string, now = Date.now()): string | undefined {
  const ticket = readTicket(name, root);
  return ticket && ticketActive(ticket, now) ? ticket.id : undefined;
}

/** Removes what a sign-in left behind when its process was killed or never started. */
export function clearDeadRelogin(name: string, config: string, root: string): void {
  if (!readTicket(name, root) || activeRelogin(name, root)) return;
  try { withConfigMutationLockSync(() => { if (!activeRelogin(name, root)) dropTicket(name, root); }, config); }
  catch (error) { if (!(error instanceof ConfigMutationLockError)) throw error; /* the next look clears it */ }
}

/** Whether a label can sign in again: the CLI's default login or a named account that exists. */
export function canRelogin(name: string, root: string): boolean {
  return name === "default" || (validProfileName(name) && registeredProfileNames(root).includes(name));
}

function prepare(name: string, root: string): void {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  registeredProfileNames(root); // Checks that the directory is private.
  if (!canRelogin(name, root)) throw new Error("Unknown Antigravity account. Add it with ocx account agy add.");
}

/** Hold a label for a Terminal that is about to open. Undefined when a sign-in is already running. */
export function reserveRelogin(name: string, config: string, root: string): Promise<string | undefined> {
  return patiently(() => withConfigMutationLockSync(() => {
    prepare(name, root);
    if (activeRelogin(name, root)) return undefined;
    const id = randomUUID();
    writeTicket(name, root, { id, reservedUntil: Date.now() + RESERVATION_MS });
    return id;
  }, config));
}

function claimRelogin(name: string, config: string, root: string, reserved: string | undefined): string {
  return withConfigMutationLockSync(() => {
    prepare(name, root);
    if (reserved === undefined) {
      if (activeRelogin(name, root)) throw new ReloginOpenError("A sign-in for this account is already open.");
    } else {
      const ticket = readTicket(name, root);
      if (ticket?.id !== reserved || ticket.holder) throw new Error("This sign-in was cancelled or replaced.");
    }
    const id = reserved ?? randomUUID();
    writeTicket(name, root, { id, startedAt: Date.now(), holder: { pid: process.pid, ...selfHolderIdentity() } });
    return id;
  }, config);
}

/** Drop a label's ticket, or only the one named by `id`. The process that holds it notices and stops its sign-in. */
export function cancelRelogin(name: string, config: string, root: string, id?: string): Promise<void> {
  return patiently(() => withConfigMutationLockSync(() => {
    if (id === undefined || readTicket(name, root)?.id === id) dropTicket(name, root);
  }, config));
}

/** The config lock fails at once under contention, and neither a finished sign-in nor a click may be lost to a short one. */
async function patiently<T>(work: () => T): Promise<T> {
  const deadline = Date.now() + COMMIT_WAIT_MS;
  for (;;) {
    try { return work(); }
    catch (error) {
      if (!(error instanceof ConfigMutationLockError) || Date.now() >= deadline) throw error;
      await Bun.sleep(50);
    }
  }
}

function commitRelogin(name: string, config: string, root: string, id: string, signedIn: string | undefined): void {
  withConfigMutationLockSync(() => {
    // The default login is already in the CLI's own storage, so it is recorded even if the ticket is gone.
    if (signedIn === undefined) return replaceFile(loginMarkerFile(name, root), id, "");
    if (readTicket(name, root)?.id !== id) throw new Error("This sign-in was cancelled or replaced.");
    if (!registeredProfile(join(root, name))) throw new Error("Unknown Antigravity account.");
    // Stage the marker first, then replace the live credential before publishing the marker.
    // Prompt identity covers the live file itself in case the last rename never happens.
    replaceFile(loginMarkerFile(name, root), id, "", () =>
      renameSync(profileCredentialFile(signedIn), profileCredentialFile(join(root, name))));
  }, config);
}

export interface ReloginOptions {
  config: string;
  root: string;
  /** The reservation of the dashboard request that opened this Terminal. */
  reserved?: string;
  cancelPollMs?: number;
}

/**
 * Run one sign-in for an existing label. `login` signs in to the given private directory, or to the CLI's own
 * storage for the default account, and rejects when the person does not finish. `signal` aborts on cancellation.
 */
export async function reloginProfile(
  name: string, login: (dir: string | undefined, signal: AbortSignal) => Promise<void>, options: ReloginOptions,
): Promise<void> {
  const { config, root } = options;
  const id = await patiently(() => claimRelogin(name, config, root, options.reserved));
  const cancelled = new AbortController();
  const watch = setInterval(() => { if (readTicket(name, root)?.id !== id) cancelled.abort(); }, options.cancelPollMs ?? CANCEL_POLL_MS);
  const pending = name === "default" ? undefined : signInDir(id, root);
  try {
    if (pending) mkdirSync(pending, { mode: 0o700 });
    await login(pending, cancelled.signal);
    if (pending && !signedInProfile(pending)) throw new Error("agy did not finish signing in to this private account directory.");
    await patiently(() => commitRelogin(name, config, root, id, pending));
  } catch (error) {
    // A cancel also removes the private directory, which can fail the sign-in before the watch sees the missing ticket.
    throw cancelled.signal.aborted || readTicket(name, root)?.id !== id ? new Error("The sign-in was cancelled.") : error;
  } finally {
    clearInterval(watch);
    if (pending) rmSync(pending, { recursive: true, force: true });
    await cancelRelogin(name, config, root, id).catch(() => { /* a ticket whose process has exited no longer counts */ });
  }
}
