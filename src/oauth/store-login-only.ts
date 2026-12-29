/** Login-only admission and removal share one auth writer with the credential protocol. */
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { getConfigDir } from "../config";
import { isLoginOnlyProviderId } from "../providers/login-only";
import { isOlderOwnerGone } from "./credential-protocol/older-owner";
import { createOAuthFileLock, OAuthFileLockError, type OAuthFileLockGuard } from "./refresh-intent";
import type { ProviderAccountSet } from "./types";

export class AccountSwitchRefusedError extends Error {}

export class LoginChangedDuringRemovalError extends Error {
  cleanup?: { stopped: number; unconfirmed: number; ledgerComplete: boolean };

  noteCleanup(stopped: number, unconfirmed: number, ledgerComplete: boolean): void {
    this.cleanup = { stopped, unconfirmed, ledgerComplete };
    this.message += ` Confirmed stopped: ${stopped}. Unconfirmed: ${unconfirmed}.`;
    if (!ledgerComplete) this.message += " The runtime ledger could not be verified.";
    this.message += " Check Manage sessions in Colab before retrying. Signing back in cannot restore stopped work.";
  }

  constructor() {
    super("The sign-in changed during cleanup. The new sign-in was kept. Check the account before removing it.");
    this.name = "LoginChangedDuringRemovalError";
  }
}

const removalReservationPath = (provider: string, preventSwitch = true) =>
  join(getConfigDir(), `auth.${provider}.${preventSwitch ? "removal" : "logout"}.lock`);

interface ReservationStore {
  lockWriter(): Promise<OAuthFileLockGuard>;
  getAccountSet(provider: string): ProviderAccountSet | null;
  busy(): Error;
}

// Neither a slow cleanup nor a suspended runtime registration is an abandoned
// reservation. A different request can be running in this very process.
export function reservationOwnerGone(bytes: string): boolean {
  let record: { pid?: unknown };
  try { record = JSON.parse(bytes) ?? {}; } catch { return true; }
  return record.pid !== process.pid && isOlderOwnerGone(record);
}

export function loginOnlyReservations(store: ReservationStore) {
  async function claim(path: string) {
    try {
      return await createOAuthFileLock({ path, waitTimeoutMs: 0, mayRemove: async bytes => reservationOwnerGone(bytes) }).acquire();
    } catch (error) {
      if (!(error instanceof OAuthFileLockError)) throw error;
      throw store.busy();
    }
  }

  // Call under the auth writer. Waiting for a cleanup here can deadlock its token renewal.
  async function checkRemoval(provider: string, guarded = true): Promise<void> {
    const path = removalReservationPath(provider, guarded);
    if (lstatSync(path, { throwIfNoEntry: false })) (await claim(path)).release();
  }

  async function underWriter<T>(provider: string, run: (writer: OAuthFileLockGuard) => Promise<T>): Promise<T> {
    if (!isLoginOnlyProviderId(provider)) throw new AccountSwitchRefusedError();
    const writer = await store.lockWriter();
    try {
      if (!writer.isMine()) throw store.busy();
      return await run(writer);
    } finally { writer.release(); }
  }

  /** Only local registration under the nested config lock belongs here. Never call the provider. */
  function withLoginOnlyAdmission(provider: string, register: () => Promise<void>): Promise<void> {
    return underWriter(provider, async writer => {
      await checkRemoval(provider);
      await checkRemoval(provider, false);
      if (!writer.isMine()) throw store.busy();
      await register();
    });
  }

  /** Both kinds exclude one another. Only guarded removal also blocks switching. */
  function reserveLoginOnlyRemoval(provider: string, accountId: string, preventSwitch = true) {
    return underWriter(provider, async writer => {
      const set = store.getAccountSet(provider);
      const account = set?.accounts.find(row => row.id === accountId);
      if (!set || !account) return null;
      if (preventSwitch && set.accounts.length > 1 && set.activeAccountId === accountId) throw new AccountSwitchRefusedError();
      await checkRemoval(provider, !preventSwitch);
      const target = { loginId: account.loginId, loginOnlyRegistrationId: account.loginOnlyRegistrationId };
      const held = await claim(removalReservationPath(provider, preventSwitch));
      if (!writer.isMine() || !held.isMine()) { held.release(); throw store.busy(); }
      return { target, release: () => held.release() };
    });
  }

  return { checkRemoval, withLoginOnlyAdmission, reserveLoginOnlyRemoval };
}
