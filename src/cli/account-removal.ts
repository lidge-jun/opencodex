import { isLoginOnlyProviderId } from "../providers/login-only";
import { apiJson, fetchRows, type AccountDeps, type AccountType, type ApiResult } from "./account-api";
import { reportAccountSelectorError } from "./account-usage";
import { terminalSafeText } from "./runtime-api";
import { codexCatalogRefreshPending, warnIfCodexCatalogRefreshPending } from "./account-catalog-refresh";

const AUTO_NOTE = "auto (no pin — lowest-usage account is selected per request)";

interface Removal {
  deps: AccountDeps;
  baseUrl: string;
  name: string;
  type: AccountType;
  requestedId: string;
  id: string;
  wantsJson: boolean;
  fail: (message: string, status?: number) => number;
}

function errorText(json: Record<string, unknown> | undefined, fallback: string): string {
  return typeof json?.error === "string" ? json.error : fallback;
}

function deletePath(type: AccountType, name: string, id: string): string {
  if (type === "codex") return `/api/codex-auth/accounts?id=${encodeURIComponent(id)}`;
  if (type === "oauth") return `/api/oauth/accounts?provider=${encodeURIComponent(name)}&id=${encodeURIComponent(id)}`;
  return `/api/providers/keys?name=${encodeURIComponent(name)}&id=${encodeURIComponent(id)}`;
}

export async function removeVerifiedAccount(removal: Removal): Promise<number> {
  const { deps, baseUrl, name, type, requestedId, id, wantsJson, fail } = removal;
  const loginOnly = isLoginOnlyProviderId(name);
  const before = await fetchRows(deps, baseUrl, name, type);
  if (before.networkDown) return fail("Proxy not reachable. Start it with 'ocx start' or 'ocx ensure'.");
  if (before.errorJson) return fail(errorText(before.errorJson, `failed to verify ${name} before removal`), before.status);
  if (!before.rows.some(row => row.id === id)) return reportAccountSelectorError("not_found", `account or key "${requestedId}" was not found`, wantsJson);
  const path = deletePath(type, name, id);
  const operator = loginOnly
    ? await (await import("./colab-proxy-requests")).operatorRequest(deps, "DELETE", path) : undefined;
  const colabOperator = new Headers(operator?.headers).get("x-opencodex-colab-operator") ?? undefined;
  const response = await apiJson(deps, baseUrl, "DELETE", path, undefined, operator ? { colabOperator, redirect: "error" } : {});
  if (response.status === 0) return fail("Proxy not reachable. Start it with 'ocx start' or 'ocx ensure'.");
  if (response.status !== 200) {
    const conflict = loginOnly && response.status === 409
      ? (await import("./colab-proxy-requests")).loginConflictText(response.json) : undefined;
    return fail(conflict ?? errorText(response.json, `failed to remove ${requestedId}`), response.status);
  }
  return reportRemoval(removal, before.activeId === id, response);
}

async function reportRemoval(removal: Removal, removedActive: boolean, response: ApiResult): Promise<number> {
  const { deps, baseUrl, name, type, requestedId, id, wantsJson, fail } = removal;
  const catalogRefreshPending = type === "codex"
    && codexCatalogRefreshPending(response.json);
  const partial = isLoginOnlyProviderId(name) && response.json.ok === true && response.json.cleanupIncomplete === true;
  const receipt = {
    ok: true,
    provider: name,
    id,
    removedActive,
    ...(partial ? { removed: true, cleanupIncomplete: true } : {}),
    ...(typeof response.json.warning === "string" ? { warning: response.json.warning } : {}),
  };
  const after = await fetchRows(deps, baseUrl, name, type);
  if (after.networkDown || after.errorJson) {
    // A failed read-back must not hide a committed removal or invite another DELETE.
    if (partial) {
      if (wantsJson) console.log(JSON.stringify({ ...receipt, verificationFailed: true }, null, 2));
      else {
        console.log(`${name}: account removed. Could not verify the remaining accounts.`);
        if (receipt.warning) console.log(terminalSafeText(receipt.warning));
      }
      return 6;
    }
    const detail = after.networkDown ? "proxy not reachable" : typeof after.errorJson?.error === "string" ? after.errorJson.error : "unknown error";
    return fail(`post-delete verification failed; delete may have succeeded: ${detail}`);
  }
  const result = {
    ...receipt,
    promotedActiveId: after.activeId,
    ...(type === "codex" ? { catalogRefreshPending } : {}),
  };
  if (wantsJson) console.log(JSON.stringify(result, null, 2));
  else if (type === "codex" && result.removedActive && after.activeId === null) console.log(`openai: ${AUTO_NOTE}`);
  else if (type === "oauth") {
    const active = isLoginOnlyProviderId(name) ? terminalSafeText(after.rows.find(row => row.active)?.label ?? "") : after.activeId;
    console.log(after.rows.length ? `${name}: active account is now ${active}` : `${name}: no accounts remaining`);
  }
  else if (type === "api-key") console.log(after.rows.length ? `${name}: active key is now ${after.activeId}` : `${name}: no keys remaining`);
  else console.log(`${name}: removed account ${requestedId}`);
  if (!wantsJson && result.warning) console.log(terminalSafeText(result.warning));
  if (!wantsJson && catalogRefreshPending) warnIfCodexCatalogRefreshPending(response.json);
  return partial ? 6 : 0;
}
