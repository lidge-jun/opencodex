/**
 * The sign-in in progress for one account label (./relogin.ts), as a private file beside the profiles.
 *
 * It names the process that runs the sign-in. Its id also names the private directory a named account signs in to,
 * so whoever drops the ticket of a process that was killed can remove the credential it may have left there.
 */
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { observeRecordedHolder, ownerScope, samePidSpace, type RecordedHolder } from "../../lib/process-holder.mjs";

/** How long a process that cannot be inspected, for example after the host was renamed, still holds its label. */
const UNKNOWN_HOLD_MS = 60 * 60_000;

export interface ReloginTicket {
  id: string;
  /** The process that runs the sign-in. Absent while the Terminal is still opening. */
  holder?: RecordedHolder;
  startedAt?: number;
  reservedUntil?: number;
  /** A default login keeps exclusive access until its CLI finishes stopping. */
  cancelled?: true;
  /** The default CLI can run only after its PID replaces "starting". */
  writer?: "starting" | RecordedHolder;
}

const ticketFile = (name: string, root: string): string => join(root, ".relogin-" + name);
/** The private directory of one sign-in. */
export const signInDir = (id: string, root: string): string => join(root, ".login-" + id);

export function readTicket(name: string, root: string): ReloginTicket | undefined {
  try {
    const file = ticketFile(name, root);
    if (!lstatSync(file).isFile()) return undefined;
    const ticket = JSON.parse(readFileSync(file, "utf8")) as Partial<ReloginTicket> | null;
    // The id becomes part of a path that is removed.
    return typeof ticket?.id === "string" && /^[0-9a-f-]{36}$/.test(ticket.id) ? ticket as ReloginTicket : undefined;
  } catch { return undefined; }
}

export function replaceFile(file: string, id: string, content: string): void {
  const temporary = file + "." + id;
  try {
    writeFileSync(temporary, content, { mode: 0o600, flag: "wx" });
    renameSync(temporary, file);
  } finally { rmSync(temporary, { force: true }); }
}

/** Replaces whatever ticket the label had, together with what its sign-in left behind. */
export function writeTicket(name: string, root: string, ticket: ReloginTicket): void {
  if (readTicket(name, root)?.id !== ticket.id) dropTicket(name, root);
  replaceFile(ticketFile(name, root), ticket.id, JSON.stringify(ticket));
}

export function dropTicket(name: string, root: string): void {
  const ticket = readTicket(name, root);
  rmSync(ticketFile(name, root), { force: true });
  if (ticket) rmSync(signInDir(ticket.id, root), { recursive: true, force: true });
}

/** A PID in another scope cannot tell us whether the recorded process is still running. */
function holdsLabel(holder: RecordedHolder, ticket: ReloginTicket, now: number): boolean {
  const status = observeRecordedHolder(holder);
  if (status === "gone") return false;
  if (status === "alive" && samePidSpace(holder.ownerScope, ownerScope())) return true;
  return now - (ticket.startedAt ?? 0) < UNKNOWN_HOLD_MS;
}

/** Either the wrapper or a registered writer can still own the label. */
export function ticketActive(ticket: ReloginTicket, now: number): boolean {
  // Before registration the child waits on a pipe owned by the wrapper. A dead
  // wrapper closes it without granting permission, so normal holder recovery applies.
  const writer = ticket.writer;
  if (writer && writer !== "starting" && holdsLabel(writer, ticket, now)) return true;
  return ticket.holder ? holdsLabel(ticket.holder, ticket, now) : (ticket.reservedUntil ?? 0) > now;
}
