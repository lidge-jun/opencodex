/**
 * Signing in again to an account label that already exists.
 *
 * The official CLI owns the sign-in, which runs in a Terminal (src/cli/account-agy.ts), while the dashboard
 * route starts it and reports on it. The two processes meet in one private ticket file per label: it admits
 * one sign-in at a time, including a default CLI still stopping. A named label signs in to a separate private
 * directory first, so the old credential keeps working until the new one replaces it, and the label keeps
 * its CLI data, its place in the pool and its selection. OpenCodex moves the credential file but never reads it.
 */
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ConfigMutationLockError, withConfigMutationLockSync } from "../../config/mutation-lock";
import { selfHolderIdentity, startIdentityOf } from "../../lib/process-holder.mjs";
import {
  loginMarkerFile, pendingLoginMarker, profileCredentialFile, registeredProfile, registeredProfileNames, signedInProfile, validProfileName,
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

/** A cancelled default CLI can still write live storage until it exits. Keep its ticket during shutdown. */
export function cancelRelogin(name: string, config: string, root: string, id?: string): Promise<void> {
  return patiently(() => withConfigMutationLockSync(() => {
    const ticket = readTicket(name, root);
    if (id !== undefined && ticket?.id !== id) return;
    if (name === "default" && ticket?.holder && ticketActive(ticket, Date.now())) {
      writeTicket(name, root, { ...ticket, cancelled: true });
    } else dropTicket(name, root);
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

/** A staged marker makes the prior generation unavailable until publication. */
function markerIdentity(path: string): string | undefined {
  const file = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return file?.isFile() ? [file.dev, file.ino, file.ctimeNs].join(":") : undefined;
}

function stageMarker(name: string, root: string, id: string) {
  const path = pendingLoginMarker(name, root);
  const alreadyPending = !!lstatSync(path, { throwIfNoEntry: false });
  replaceFile(path, id, "");
  const identity = markerIdentity(path);
  if (!identity) throw new Error("Could not stage the sign-in.");
  return {
    current: () => markerIdentity(path) === identity,
    undo: () => {
      if (!alreadyPending && markerIdentity(path) === identity) rmSync(path, { force: true });
    },
  };
}

function commitRelogin(
  name: string, config: string, root: string, id: string, signedIn: string | undefined,
  staged?: { current: () => boolean; succeeded: boolean },
): void {
  withConfigMutationLockSync(() => {
    const ticket = readTicket(name, root);
    if (ticket?.id !== id) throw new Error("This sign-in was cancelled or replaced.");
    if (signedIn === undefined) {
      if (!staged?.current()) throw new Error("This sign-in was replaced.");
      // A failed attempt changes the revision but must not announce a successful sign-in.
      if (!staged.succeeded || ticket.cancelled) replaceFile(pendingLoginMarker(name, root), id, "failed\n");
    } else {
      if (!registeredProfile(join(root, name))) throw new Error("Unknown Antigravity account.");
      const marker = stageMarker(name, root, id);
      try {
        renameSync(profileCredentialFile(signedIn), profileCredentialFile(join(root, name)));
      } catch (error) {
        marker.undo();
        throw error;
      }
    }
    // A failed publication leaves the fence in place. The next successful sign-in repairs it.
    renameSync(pendingLoginMarker(name, root), loginMarkerFile(name, root));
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
  name: string, login: (dir: string | undefined, signal: AbortSignal, recordWriter?: (pid: number) => Promise<void>) => Promise<void>,
  options: ReloginOptions,
): Promise<void> {
  const { config, root } = options;
  const id = await patiently(() => claimRelogin(name, config, root, options.reserved));
  const cancelled = new AbortController();
  const stopped = () => {
    const ticket = readTicket(name, root);
    return ticket?.id !== id || ticket.cancelled;
  };
  const watch = setInterval(() => { if (stopped()) cancelled.abort(); }, options.cancelPollMs ?? CANCEL_POLL_MS);
  const pending = name === "default" ? undefined : signInDir(id, root);
  try {
    if (pending) {
      mkdirSync(pending, { mode: 0o700 });
      await login(pending, cancelled.signal);
      if (!signedInProfile(pending)) throw new Error("agy did not finish signing in to this private account directory.");
      await patiently(() => commitRelogin(name, config, root, id, pending));
    } else {
      const staged = await patiently(() => withConfigMutationLockSync(() => {
        const ticket = readTicket(name, root);
        if (ticket?.id !== id || ticket.cancelled) throw new Error("This sign-in was cancelled or replaced.");
        // The child waits for registration before it can write to the default login.
        writeTicket(name, root, { ...ticket, writer: "starting" });
        return stageMarker(name, root, id);
      }, config));
      const recordWriter = (pid: number) => {
        const startTime = startIdentityOf(pid);
        return patiently(() => withConfigMutationLockSync(() => {
          const ticket = readTicket(name, root);
          if (ticket?.id !== id || !ticket.holder || ticket.cancelled || ticket.writer !== "starting") {
            throw new Error("This sign-in was cancelled or replaced.");
          }
          writeTicket(name, root, { ...ticket, writer: { pid, startTime, ownerScope: ticket.holder.ownerScope } });
        }, config));
      };
      let succeeded = false;
      try {
        await login(undefined, cancelled.signal, recordWriter);
        succeeded = true;
      } finally {
        // Even a cancelled or failed CLI may have changed the live default login.
        // Advance its revision, or leave the pending marker if publication fails.
        await patiently(() => commitRelogin(name, config, root, id, undefined, { current: staged.current, succeeded }));
      }
      if (stopped()) throw new Error("The sign-in was cancelled.");
    }
  } catch (error) {
    // A cancel also removes the private directory, which can fail the sign-in before the watch sees the missing ticket.
    throw cancelled.signal.aborted || stopped() ? new Error("The sign-in was cancelled.") : error;
  } finally {
    clearInterval(watch);
    if (pending) rmSync(pending, { recursive: true, force: true });
    await patiently(() => withConfigMutationLockSync(() => {
      if (readTicket(name, root)?.id === id) dropTicket(name, root);
    }, config)).catch(() => { /* a ticket whose process has exited no longer counts */ });
  }
}
