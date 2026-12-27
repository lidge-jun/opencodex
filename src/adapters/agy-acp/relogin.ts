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
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ConfigMutationLockError, withConfigMutationLockSync } from "../../config/mutation-lock";
import { observeRecordedHolder, selfHolderIdentity, type RecordedHolder } from "../../lib/process-holder.mjs";
import {
  loginMarkerFile, registeredProfile, registeredProfileNames, reloginTicketFile, signedInProfile, validProfileName,
} from "./profiles";

/** Set on the Terminal the dashboard opens: the reservation its sign-in belongs to. */
export const RELOGIN_TICKET_ENV = "OPENCODEX_AGY_RELOGIN";
/** How long that Terminal has to start the sign-in. */
const RESERVATION_MS = 60_000;
const COMMIT_WAIT_MS = 5_000;
const CANCEL_POLL_MS = 500;

interface ReloginTicket {
  id: string;
  /** The process that runs the sign-in. Absent while the Terminal is still opening. */
  holder?: RecordedHolder;
  reservedUntil?: number;
}

function readTicket(name: string, root: string): ReloginTicket | undefined {
  try {
    const file = reloginTicketFile(name, root);
    if (!lstatSync(file).isFile()) return undefined;
    const ticket = JSON.parse(readFileSync(file, "utf8")) as Partial<ReloginTicket> | null;
    return typeof ticket?.id === "string" ? ticket as ReloginTicket : undefined;
  } catch { return undefined; }
}

function replaceFile(file: string, id: string, content: string): void {
  const temporary = file + "." + id;
  try {
    writeFileSync(temporary, content, { mode: 0o600, flag: "wx" });
    renameSync(temporary, file);
  } finally { rmSync(temporary, { force: true }); }
}

const writeTicket = (name: string, root: string, ticket: ReloginTicket): void =>
  replaceFile(reloginTicketFile(name, root), ticket.id, JSON.stringify(ticket));

/** The sign-in in progress for a label. One whose process is gone no longer counts. */
export function activeRelogin(name: string, root: string, now = Date.now()): string | undefined {
  const ticket = readTicket(name, root);
  if (!ticket) return undefined;
  const active = ticket.holder ? observeRecordedHolder(ticket.holder) !== "gone" : (ticket.reservedUntil ?? 0) > now;
  return active ? ticket.id : undefined;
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
export function reserveRelogin(name: string, config: string, root: string): string | undefined {
  return withConfigMutationLockSync(() => {
    prepare(name, root);
    if (activeRelogin(name, root)) return undefined;
    const id = randomUUID();
    writeTicket(name, root, { id, reservedUntil: Date.now() + RESERVATION_MS });
    return id;
  }, config);
}

function claimRelogin(name: string, config: string, root: string, reserved: string | undefined): string {
  return withConfigMutationLockSync(() => {
    prepare(name, root);
    if (reserved === undefined) {
      if (activeRelogin(name, root)) throw new Error("A sign-in for this account is already open.");
    } else {
      const ticket = readTicket(name, root);
      if (ticket?.id !== reserved || ticket.holder) throw new Error("This sign-in was cancelled or replaced.");
    }
    const id = reserved ?? randomUUID();
    writeTicket(name, root, { id, holder: { pid: process.pid, ...selfHolderIdentity() } });
    return id;
  }, config);
}

/** Drop a label's ticket, or only the one named by `id`. The process that holds it notices and stops its sign-in. */
export function cancelRelogin(name: string, config: string, root: string, id?: string): void {
  withConfigMutationLockSync(() => {
    if (id === undefined || readTicket(name, root)?.id === id) rmSync(reloginTicketFile(name, root), { force: true });
  }, config);
}

/** The config lock fails at once under contention, and a finished sign-in must not be lost to a short one. */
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
    if (signedIn !== undefined) {
      if (readTicket(name, root)?.id !== id) throw new Error("This sign-in was cancelled or replaced.");
      if (!registeredProfile(join(root, name))) throw new Error("Unknown Antigravity account.");
      const token = join("antigravity-cli", "antigravity-oauth-token");
      renameSync(join(signedIn, token), join(root, name, token));
    }
    // The default login is already in the CLI's own storage, so it is recorded even if the ticket is gone.
    replaceFile(loginMarkerFile(name, root), id, "");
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
  let pending: string | undefined;
  try {
    if (name !== "default") pending = mkdtempSync(join(root, ".login-"));
    await login(pending, cancelled.signal);
    if (pending && !signedInProfile(pending)) throw new Error("agy did not finish signing in to this private account directory.");
    await patiently(() => commitRelogin(name, config, root, id, pending));
  } catch (error) {
    throw cancelled.signal.aborted ? new Error("The sign-in was cancelled.") : error;
  } finally {
    clearInterval(watch);
    if (pending) rmSync(pending, { recursive: true, force: true });
    await patiently(() => cancelRelogin(name, config, root, id)).catch(() => { /* a ticket whose process has exited no longer counts */ });
  }
}
