import { refreshStoredAccount } from "../../src/oauth/refresh-lock";

/** Refresh one stored account, wait until the result is stored, and return its access token. */
export async function refreshAccessToken(...args: Parameters<typeof refreshStoredAccount>): Promise<string> {
  const refreshed = await refreshStoredAccount(...args);
  await refreshed.durable;
  return refreshed.credential.access;
}
