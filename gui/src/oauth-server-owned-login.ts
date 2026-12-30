const SERVER_OWNED_LOGINS = new Set(["m365-copilot"]);

const SERVER_OWNED_LOGIN_BUDGET_MS = 12 * 60_000 + 30_000;

export function isServerOwnedLogin(provider: string): boolean {
  return SERVER_OWNED_LOGINS.has(provider);
}

/** Poll attempts that outlast a server-owned flow instead of cutting it short. */
export function serverOwnedLoginAttempts(intervalMs: number): number {
  return Math.ceil(SERVER_OWNED_LOGIN_BUDGET_MS / intervalMs);
}
