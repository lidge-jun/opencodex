import type { AtomicWriteHooks } from "../config/atomic-write";
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { assertCodexHomeOwner, CODEX_HOME_JOURNAL_FILE } from "./codex-home-owner";
import { CODEX_HOME } from "./paths";

/**
 * Exported so that anything reasoning ABOUT the journal points at one path.
 *
 * The Codex admission snapshot re-derived this path by hand and got it wrong in
 * both halves — wrong directory and wrong filename — so its "journal identity"
 * watched a file nothing writes. The fixture re-derived it the same wrong way,
 * agreed with the producer, and the pair stayed green. One exported constant
 * removes the opportunity. `journal.ts` re-exports it. The config write section
 * imports this file instead, because the journal writer imports that section.
 */
export const JOURNAL_PATH = join(CODEX_HOME, CODEX_HOME_JOURNAL_FILE);

export function removeJournal(hooks: AtomicWriteHooks = {}): void {
  assertCodexHomeOwner(CODEX_HOME);
  hooks.validateBeforeRename?.(JOURNAL_PATH);
  try { unlinkSync(JOURNAL_PATH); } catch { return; }
  hooks.afterRename?.(JOURNAL_PATH);
}
