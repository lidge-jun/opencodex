import { isValidProviderName } from "../config/provider-name";
import { oauthCredentialSiblingsOf, oauthCredentialSlot } from "../oauth/credential-siblings";
import { isLoginOnlyProviderId } from "../providers/login-only";
import { runCatalogAction } from "./catalog-command-result";
import { isAgentDriven } from "./agent-driven";
import { CliUsageError, printData, RuntimeApiError, runtimeBaseUrl, runtimeRequest, takeFlag, type RuntimeApiDeps } from "./runtime-api";

export interface LogoutCommandDeps extends RuntimeApiDeps {
  /** Whether an agent or a CI runner drives this process. Defaults to `isAgentDriven`. */
  agentDriven?: () => boolean;
  /** Atomic store disposition; test callers use a synthetic store only. */
  removeCredential?: (provider: string) => Promise<"removed" | "not-found">;
}

/**
 * A login shared by several provider rows (#8087: kimi and kimi-responses). Logging out of any of
 * them removes the active account of the one shared slot, so the result names every row it reaches.
 */
function sharedLogin(provider: string): { slot: string; rows: string[] } | null {
  const slot = oauthCredentialSlot(provider);
  const rows = [slot, ...oauthCredentialSiblingsOf(slot)];
  return rows.length > 1 ? { slot, rows } : null;
}

function sharedLoginLine(shared: { slot: string; rows: string[] }): string {
  return `This removed the active account of the shared ${shared.slot} login, so the ${shared.rows.join(" and ")} rows are both signed out of it. Another stored ${shared.slot} account, if any, is now active for both; neither row uses it while it is paused, and if it needs re-login, log in to it again.`;
}

interface LocalLogout {
  outcome: "removed" | "not-found";
  warning?: string;
  cleanupIncomplete?: true;
  accountInUse?: string;
}

type RemoveCredential = (provider: string) => Promise<LocalLogout["outcome"]>;

function logoutPath(provider: string): string {
  return `/api/oauth/logout?provider=${encodeURIComponent(provider)}`;
}

/** A login-only feature gives back what it holds in the account before the credential goes, and another saved account may take its place. */
async function signOutLoginOnlyHere(provider: string, remove: RemoveCredential): Promise<LocalLogout> {
  const { oauthAccountInUse, signOutOfOAuthAccount } = await import("../oauth");
  const { readConfigDiagnostics } = await import("../config");
  const { emailMaskingEnabled } = await import("../lib/privacy");
  const result = await signOutOfOAuthAccount(provider, remove);
  return { ...result, accountInUse: oauthAccountInUse(provider, emailMaskingEnabled(readConfigDiagnostics({ passive: true }).config)) };
}

/**
 * The running proxy looks after what a login-only feature holds in the account, so it signs out when there is
 * one. From another process it could still start something in the account that is just being left.
 */
async function signOutLoginOnly(provider: string, remove: RemoveCredential, deps: RuntimeApiDeps): Promise<LocalLogout> {
  const { getAccountSet } = await import("../oauth/store");
  // The route does not say whether there was an account.
  if (!getAccountSet(provider)) return { outcome: "not-found" };
  const { viaProxy, operatorRequest } = await import("./colab-proxy-requests");
  const path = logoutPath(provider);
  const target = await operatorRequest(deps, "POST", path);
  const { outcome, success, warning, accountInUse, cleanupIncomplete } = await viaProxy<Partial<LocalLogout> & { success?: boolean }>(
    target.deps, path, { method: "POST", headers: target.headers, redirect: "error" }, () => signOutLoginOnlyHere(provider, remove),
  );
  if (!outcome && success !== true) throw new Error("Unverified logout result");
  return { outcome: outcome ?? "removed", warning, accountInUse, cleanupIncomplete };
}

function accountInUseLine(accountInUse: string): string {
  return `Another saved account is in use now: ${accountInUse}`;
}

/** Explicit target selection precedes all credential access; never fall back between targets. */
export async function handleLogoutCommand(argv: string[], deps: LogoutCommandDeps = {}): Promise<number> {
  return runCatalogAction(async () => {
    const args = [...argv];
    const json = takeFlag(args, "--json");
    const live = takeFlag(args, "--live");
    const provider = args.shift()?.trim().toLowerCase();
    if (!provider || !isValidProviderName(provider) || args.length) {
      throw new CliUsageError("Expected one provider and no unknown or repeated options.", "Usage: ocx logout <provider> [--live] [--json]");
    }
    if (isLoginOnlyProviderId(provider) && (deps.agentDriven ?? isAgentDriven)()) {
      console.error(`Error: ${(await import("./colab-accounts")).agentLogoutRefusal(provider)}`);
      return 1;
    }
    try {
      return await executeLogout(provider, live, json, deps);
    } catch (error) {
      if (!isLoginOnlyProviderId(provider)) throw error;
      const { loginConflictText } = await import("./colab-proxy-requests");
      const message = error instanceof RuntimeApiError && error.status === 409
        ? loginConflictText(error.body)
        : error instanceof (await import("../oauth/store")).LoginChangedDuringRemovalError
          ? loginConflictText({ code: "login_changed", cleanup: error.cleanup }) : undefined;
      if (!message) throw error;
      console.error(`Error: ${message}`);
      return error instanceof RuntimeApiError ? 5 : 1;
    }
  });
}

async function executeLogout(provider: string, live: boolean, json: boolean, deps: LogoutCommandDeps): Promise<number> {
  const shared = sharedLogin(provider);
  const sharedFields = shared ? { credentialSlot: shared.slot, affectedRows: shared.rows } : {};
  if (live) {
    const { isPublicOAuthProvider } = await import("../oauth");
    if (!isPublicOAuthProvider(oauthCredentialSlot(provider))) throw new CliUsageError("Live logout requires a public OAuth provider; Codex and native-main logout are not supported.");
    const path = logoutPath(provider);
    const target = isLoginOnlyProviderId(provider)
      ? await (await import("./colab-proxy-requests")).operatorRequest(deps, "POST", path) : { deps, headers: undefined };
    const pinned = { ...target.deps, baseUrl: await runtimeBaseUrl(target.deps) };
    const data = await runtimeRequest<unknown>(path, {
      method: "POST", headers: target.headers, redirect: "error",
    }, pinned);
    if (!data || typeof data !== "object" || Array.isArray(data) || (data as Record<string, unknown>).success !== true) {
      throw new Error("Unverified logout result");
    }
    const { accountInUse, warning, cleanupIncomplete } = data as { accountInUse?: unknown; warning?: unknown; cleanupIncomplete?: unknown };
    const partial = isLoginOnlyProviderId(provider) && cleanupIncomplete === true;
    const inUse = typeof accountInUse === "string" ? accountInUse : undefined;
    const warnings = typeof warning === "string" ? [warning] : [];
    printData({ schemaVersion: 1, success: true, provider, live: true, ...sharedFields, ...(partial ? { removed: true, cleanupIncomplete: true } : {}), ...(inUse ? { accountInUse } : {}), ...(warnings[0] ? { warning } : {}) }, json,
      [`Logged out of ${provider} on the selected proxy.`, ...(shared ? [sharedLoginLine(shared)] : []), ...(inUse ? [accountInUseLine(inUse)] : []), ...warnings]);
    return partial ? 6 : 0;
  }
  const remove = deps.removeCredential ?? (await import("../oauth/store")).removeCredential;
  const { outcome, warning, accountInUse, cleanupIncomplete }: LocalLogout = isLoginOnlyProviderId(provider)
    ? await signOutLoginOnly(provider, remove, deps) : { outcome: await remove(oauthCredentialSlot(provider)) };
  if (outcome === "not-found") {
    if (json) printData({ schemaVersion: 1, ok: false, provider, removed: false, reason: "not_found" }, true);
    else console.error(`No stored credential for '${provider}'.`);
    return 4;
  }
  if (outcome !== "removed") throw new Error("Unverified local logout result");
  printData({ schemaVersion: 1, ok: true, provider, removed: true, ...sharedFields, ...(cleanupIncomplete === true ? { cleanupIncomplete } : {}), ...(accountInUse ? { accountInUse } : {}), ...(warning ? { warning } : {}) }, json,
    [`Logged out of ${provider}.`, ...(shared ? [sharedLoginLine(shared)] : []), ...(accountInUse ? [accountInUseLine(accountInUse)] : []), ...(warning ? [warning] : [])]);
  return cleanupIncomplete === true ? 6 : 0;
}
