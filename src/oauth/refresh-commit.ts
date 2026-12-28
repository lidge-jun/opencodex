/** Keep a rotated grant and its account lock while only the fenced store mutation is retried. */
import { getConfigDir } from "../config/config-dir";
import { assertRefreshAdmission, homeLeaseSnapshot, WriterFenceBusyError, WriterFenceUnavailableError } from "../runtime/home-lease";
import { OAuthTokenRefreshStaleError } from "./refresh-flight-errors";
import type { OAuthRefreshFlightEvidence } from "./refresh-flight-retirement";
import {
  createOAuthRefreshIntentLock, OAuthFileLockError, readOAuthRefreshIntent, sameOAuthRefreshIntentAttempt,
  type OAuthFileLockGuard, type OAuthRefreshIntent,
} from "./refresh-intent";
import { oauthLoginIncarnation } from "./refresh-outcomes";
import { mergeAccountCredential, OAuthMutationBusyError } from "./store";
import type { OAuthCredentials } from "./types";

type SaveOptions = NonNullable<Parameters<typeof mergeAccountCredential>[3]>;
export type SaveRefresh = (
  credential: OAuthCredentials,
  options: SaveOptions,
  login: { loginId?: string; addedAt?: number },
  intent?: OAuthRefreshIntent,
) => ReturnType<typeof mergeAccountCredential>;

export async function withRefreshCommit(
  provider: string,
  accountId: string,
  deps: { intentLock?: ReturnType<typeof createOAuthRefreshIntentLock>; flight?: OAuthRefreshFlightEvidence },
  run: (save: SaveRefresh, guard: OAuthFileLockGuard, admit: () => void) => Promise<string>,
): Promise<string> {
  const home = getConfigDir();
  const epoch = homeLeaseSnapshot(home).writerEpoch;
  const guard = await (deps.intentLock ?? createOAuthRefreshIntentLock(provider, accountId)).acquire();
  const refused = Promise.withResolvers<never>();
  const notify = deps.flight?.refuseWait ?? refused.reject;
  let retained = false;
  const save: SaveRefresh = async (credential, options, login, intent) => {
    const incarnation = oauthLoginIncarnation(login);
    let retry = false;
    let delay = 25;
    const check = () => {
      if (getConfigDir() !== home || homeLeaseSnapshot(home).writerEpoch !== epoch) throw new OAuthTokenRefreshStaleError();
      if (!retained) return;
      if (!guard.isCurrent?.()) throw new OAuthTokenRefreshStaleError();
      if (intent) {
        const current = readOAuthRefreshIntent(provider, accountId);
        if (!current || current.uncertain || current.staleOwner || current.cleanupPending
          || !sameOAuthRefreshIntentAttempt(current, intent)) throw new OAuthTokenRefreshStaleError();
      }
    };
    for (;;) {
      check();
      try {
        return await mergeAccountCredential(provider, accountId, credential, {
          ...options,
          afterPrePersistRead: retry ? undefined : options.afterPrePersistRead,
          assertOwnership(store) {
            if (retained && oauthLoginIncarnation(store[provider]?.accounts.find(row => row.id === accountId)) !== incarnation) {
              throw new OAuthTokenRefreshStaleError();
            }
            options.assertOwnership?.(store);
          },
          assertBeforePersist: check,
        });
      } catch (error) {
        const fence = error instanceof WriterFenceUnavailableError || error instanceof WriterFenceBusyError;
        const storeBusy = error instanceof OAuthMutationBusyError || error instanceof OAuthFileLockError;
        if (!fence && !(retry && storeBusy)) throw error;
        if (!retry) {
          retry = true;
          if (!retained) {
            retained = true;
            guard.keepAlive();
            notify(error);
          }
        }
        // Wait outside the auth-store queue. Neither a caller timeout nor an expired
        // access token authorizes a second exchange of the consumed grant.
        await new Promise<void>(resolve => { setTimeout(resolve, delay).unref(); });
        delay = Math.min(2_000, delay * 2);
      }
    }
  };
  const work = run(save, guard, () => assertRefreshAdmission(home, epoch)).finally(() => guard.release());
  // The flight map keeps its bounded slot until work settles. Direct callers have no map.
  return deps.flight?.refuseWait ? work : Promise.race([work, refused.promise]);
}
