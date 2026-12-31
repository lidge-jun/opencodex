import { GOOGLE_COLAB_PROVIDER_ID, isLoginOnlyProviderId } from "../providers/login-only";
import { OAUTH_PROVIDERS } from "./provider-table";
import { getAccountSet, removeAccount, removeCredential, reserveLoginOnlyRemoval } from "./store";

/**
 * Remove one stored account. A login-only feature may need the credential for cleanup.
 * A committed removal with incomplete cleanup must never be repeated against the next account.
 */
export async function removeOAuthAccount(provider: string, accountId: string, preventSwitch = false): Promise<{ removed: boolean; warning?: string; cleanupIncomplete?: true }> {
  const reservation = preventSwitch || isLoginOnlyProviderId(provider)
    ? await reserveLoginOnlyRemoval(provider, accountId, preventSwitch)
    : undefined;
  if (reservation === null) return { removed: false };
  try {
    // Only the transaction knows whether removal actually promotes a survivor.
    const beforeSwitch = provider === GOOGLE_COLAB_PROVIDER_ID && !preventSwitch
      ? (await import("../colab/state")).pauseForColabPromotion : undefined;
    const remove = () => removeAccount(provider, accountId, preventSwitch, reservation?.target, beforeSwitch);
    const { value: removed, ...cleanup } = await OAUTH_PROVIDERS[provider]?.endSignIn?.(accountId, remove) ?? { value: await remove() };
    return { removed, ...cleanup };
  } finally {
    reservation?.release();
  }
}

/** Sign out of the account in use. A login-only one is named first, because the user may switch while its feature lets go of it. */
export async function signOutOfOAuthAccount(provider: string, remove = removeCredential, preventSwitch = false): Promise<{ outcome: "removed" | "not-found"; warning?: string; cleanupIncomplete?: true }> {
  if (!isLoginOnlyProviderId(provider)) return { outcome: await remove(provider) };
  const accountId = getAccountSet(provider)?.activeAccountId;
  if (accountId === undefined) return { outcome: "not-found" };
  const { removed, ...cleanup } = await removeOAuthAccount(provider, accountId, preventSwitch);
  return { outcome: removed ? "removed" : "not-found", ...cleanup };
}
