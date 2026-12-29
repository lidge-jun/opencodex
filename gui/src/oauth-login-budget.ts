export const DEVICE_LOGIN_POLL_BUDGET_MS = 31 * 60_000;

export const BROWSER_LOGIN_POLL_ATTEMPTS = 150;

/** Poll attempts for a login, stretched to the device budget once the flow shows a device code. */
export function loginPollAttempts(isDeviceFlow: boolean, intervalMs: number, browserAttempts: number): number {
  if (!isDeviceFlow) return browserAttempts;
  return Math.max(browserAttempts, Math.ceil(DEVICE_LOGIN_POLL_BUDGET_MS / intervalMs));
}
