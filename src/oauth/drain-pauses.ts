/**
 * Undo the pauses of Codex pool accounts that a downgrade added (src/oauth/credential-protocol/drain.mjs).
 *
 * A login lifts such a pause, here and in older versions, because it has the details of an automatic one. The
 * drain also lists it in credential-drain-journal.json, for an account that got another token without a login.
 * The list names the revision of each pause, because the user may have resumed the account and paused it again
 * since. auth.json needs no list: used-token-pause.ts names the token in the pause itself.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readCodexAccountFile } from "../codex/account-store";
import { isCodexAccountPaused, setCodexAccountPaused } from "../codex/account-pause";
import { atomicWriteFile, getConfigDir, mutatePersistedConfig } from "../config";
import type { OcxConfig } from "../types";
import { credentialGrant } from "./credential-protocol/grant";
import { CHATGPT_CREDENTIAL_ISSUER } from "./credential-protocol/provider-class";

export const DRAIN_JOURNAL_FILENAME = "credential-drain-journal.json";

interface DrainPause {
  account: string;
  /** Hash of the token that must not be sent. */
  grant: string;
  /** The pause itself. Any later change of the pause has another one. */
  revision: string;
}

function readPauses(): DrainPause[] {
  const path = join(getConfigDir(), DRAIN_JOURNAL_FILENAME);
  if (!existsSync(path)) return [];
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as { v?: unknown; pauses?: unknown };
    return value.v === 1 && Array.isArray(value.pauses) ? value.pauses as DrainPause[] : [];
  } catch { return []; }
}

/** The pauses whose account no longer holds the token. An account that cannot be read may still hold it. */
function answeredPauses(pauses: DrainPause[]): DrainPause[] {
  if (pauses.length === 0) return [];
  let file: ReturnType<typeof readCodexAccountFile>;
  try { file = readCodexAccountFile(); } catch { return []; }
  return pauses.filter(pause => {
    const record = file.records[pause.account];
    const refresh = file.unread.has(pause.account) ? file.unread.get(pause.account)
      : record?.deletedAt == null ? record?.credential?.refreshToken ?? "" : "";
    // Empty: the account was removed or has no token any more.
    return refresh === "" || refresh !== undefined && credentialGrant(CHATGPT_CREDENTIAL_ISSUER, refresh) !== pause.grant;
  });
}

const isPausedBy = (config: OcxConfig, pause: DrainPause): boolean =>
  isCodexAccountPaused(config, pause.account) && config.codexAccountPauseState?.[pause.account]?.revision === pause.revision;

/** `config` is the live configuration of this process, when it has one. */
export async function liftDrainPauses(config?: OcxConfig): Promise<void> {
  const answered = answeredPauses(readPauses());
  if (answered.length === 0) return;
  const resume = (target: OcxConfig): boolean => {
    const paused = answered.filter(pause => isPausedBy(target, pause));
    for (const pause of paused) setCodexAccountPaused(target, pause.account, false);
    return paused.length > 0;
  };
  if (mutatePersistedConfig(fresh => ({ changed: resume(fresh), value: undefined })).status === "unavailable") return;
  if (config) resume(config);
  const kept = readPauses().filter(pause => !answered.some(done => done.account === pause.account && done.grant === pause.grant));
  atomicWriteFile(join(getConfigDir(), DRAIN_JOURNAL_FILENAME), JSON.stringify({ v: 1, pauses: kept }, null, 2) + "\n");
}
