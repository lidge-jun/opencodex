import type { AtomicWriteHooks } from "../config/atomic-write";
import { accessSync, constants, existsSync, renameSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { assertCodexHomeOwner, CODEX_HOME_JOURNAL_FILE, readCodexHomeJournal, readJournalText } from "./codex-home-owner";
import { CODEX_HOME } from "./paths";

/** Exported so that anything reasoning ABOUT the journal points at one path. */
export const JOURNAL_PATH = join(CODEX_HOME, CODEX_HOME_JOURNAL_FILE);

export function journalIsBlank(path = JOURNAL_PATH): boolean {
  return existsSync(path) && readCodexHomeJournal(path).kind === "missing";
}

/** The journal's text, null without one or with a blank one. What is no regular file, or cannot be read, throws. */
export function journalText(): string | null {
  // Without the lock a writer can replace the file during the look, and that reads as unknown.
  for (let attempt = 0; attempt < 3; attempt++) {
    const read = readJournalText(JOURNAL_PATH);
    if (read.kind !== "unknown") return read.kind === "text" ? read.text : null;
  }
  throw new Error(`${JOURNAL_PATH} cannot be read safely.`);
}

/** For a decision that needs no text. A journal that cannot be read is there. */
export function journalIsMissing(): boolean {
  try { return journalText() === null; } catch { return false; }
}

export function removeJournal(hooks: AtomicWriteHooks = {}): void {
  assertCodexHomeOwner(CODEX_HOME);
  hooks.validateBeforeRename?.(JOURNAL_PATH);
  try { unlinkSync(JOURNAL_PATH); } catch { return; }
  hooks.afterRename?.(JOURNAL_PATH);
}

export function journalCanBeRemoved(): boolean {
  try {
    // Windows decides by the file and who has it open. A rename onto itself changes nothing and needs the same access.
    if (process.platform === "win32") renameSync(JOURNAL_PATH, JOURNAL_PATH);
    else accessSync(dirname(JOURNAL_PATH), constants.W_OK);
    return true;
  } catch { return false; }
}
