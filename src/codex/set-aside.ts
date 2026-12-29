/**
 * `ocx restore --set-aside-interrupted`: the way out when interrupted evidence cannot say what is ours.
 *
 * It keeps config.toml and the profile exactly as they are, backs the evidence up privately and takes it out of use. A
 * person types it. Nothing calls it on its own.
 */
import { existsSync, readFileSync } from "node:fs";
import { setCodexEvidenceAside } from "./change-record";
import { assertCodexHomeOwner, codexHomeIsAbsent } from "./codex-home-owner";
import { configWriteLockFailureMessage, watchConfigWriteTargets, withConfigWriteLock } from "./config-write-lock";
import { hasUnverifiedJournalBaseline } from "./journal";
import { snapshotDisconnectRecovery } from "./journal-config-restore";
import { JOURNAL_PATH } from "./journal-file";
import { CODEX_CONFIG_PATH, CODEX_HOME, CODEX_PROFILE_PATH } from "./paths";

const textOf = (path: string): string | null => existsSync(path) ? readFileSync(path, "utf8") : null;

export function setAsideInterruptedCodex(): { ok: boolean; message: string; backup?: string } {
  if (codexHomeIsAbsent(CODEX_HOME)) return { ok: true, message: "There is no Codex home, so nothing is interrupted." };
  try {
    assertCodexHomeOwner(CODEX_HOME);
    const locked = withConfigWriteLock(CODEX_CONFIG_PATH, held => {
      watchConfigWriteTargets(held, [CODEX_CONFIG_PATH, CODEX_PROFILE_PATH, JOURNAL_PATH]);
      const config = textOf(CODEX_CONFIG_PATH), profile = textOf(CODEX_PROFILE_PATH);
      return setCodexEvidenceAside(held, hasUnverifiedJournalBaseline(config, profile), evidence =>
        snapshotDisconnectRecovery(CODEX_HOME, config, profile, evidence));
    });
    if (!locked.ok) return { ok: false, message: configWriteLockFailureMessage(locked) };
    if (!locked.value) return { ok: true, message: "No interrupted Codex change was found. Nothing was changed." };
    const { backup } = locked.value;
    return {
      ok: true, backup,
      message: `The interrupted Codex evidence was set aside. Backup: ${backup}\n`
        + "config.toml and the opencodex profile were left exactly as they are. OpenCodex no longer knows which of their values it wrote, "
        + "so check openai_base_url, experimental_realtime_ws_base_url and web_search yourself. The backup holds the earlier values.\n"
        + "Then run ocx restore, which removes the routing that still carries the OpenCodex marker. That also switches Codex off. ocx restore back switches it on and connects it again.",
    };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}
