/**
 * How auth.json tells releases before OCP1 (up to 2.100.38) that a refresh token must not be sent.
 *
 * Those releases read neither the records nor the list of used tokens. They never refresh a paused account,
 * and a login lifts a pause that has details. So an account with a used token is stored with such a pause.
 * Its revision names the token, which makes the pause meaningless for any other one, and no process of this
 * version is needed to remove it. The revision also says what is true about the account without the pause,
 * because it is the one field that older versions neither interpret nor drop when they rewrite the file.
 * This version reads the account as it really is. Compatibility: remove in 4.0 together with legacy-locks.ts.
 * drain.mjs writes the same fields.
 */
import { createHash } from "node:crypto";
import type { ProviderAccount } from "./types";

/** ocx-used-token:<digest>:<l if the account needs a login><p if the user paused it>:<revision without the pause> */
const REVISION = /^ocx-used-token:([0-9a-f]{64}):(l?)(p?):(.*)$/s;
const DETAILS_REASON = "account_permission_denied";
const EVIDENCE = { statusCode: 401, message: "The last renewal of this login has no known result, so its token is not used again. Sign in again." };

export function usedTokenDigest(refresh: string): string {
  return createHash("sha256").update("ocx-used-token\0" + refresh).digest("hex");
}

/** The account as this version sees it. The input is one entry of the file. */
export function withoutUsedTokenPause(entry: Partial<ProviderAccount>, refresh: string): Partial<ProviderAccount> {
  const written = typeof entry.pauseRevision === "string" ? REVISION.exec(entry.pauseRevision) : null;
  const account: Partial<ProviderAccount> = { ...entry };
  delete account.usedTokenPause;
  if (!written) return account;
  const [, token, needsLogin, byUser, revision] = written;
  delete account.pauseRevision;
  if (revision) account.pauseRevision = revision;
  const at = byUser ? undefined : account.pauseDetails?.pausedAt;
  if (!byUser) { delete account.paused; delete account.pauseDetails; delete account.pauseEvidence; }
  // Another token came without a login, so what the file says about a login is about that one.
  if (token !== usedTokenDigest(refresh)) return account;
  if (!needsLogin) delete account.needsReauth;
  account.usedTokenPause = { token: token!, at: typeof at === "number" ? at : Date.now() };
  return account;
}

/** The entry for the file. A pause for a token that the account no longer holds is left out. */
export function withUsedTokenPause(account: ProviderAccount): object {
  const { usedTokenPause: pause, ...entry } = account;
  if (!pause || pause.token !== usedTokenDigest(account.credential.refresh)) return entry;
  const pauseRevision = "ocx-used-token:" + pause.token + ":" + (entry.needsReauth ? "l" : "") + (entry.paused ? "p" : "") + ":" + (entry.pauseRevision ?? "");
  // A pause that the user set stops older versions as well, and it is the user's to lift.
  if (entry.paused) return { ...entry, needsReauth: true, pauseRevision };
  return { ...entry, needsReauth: true, paused: true, pauseDetails: { reason: DETAILS_REASON, pausedAt: pause.at }, pauseEvidence: EVIDENCE, pauseRevision };
}
