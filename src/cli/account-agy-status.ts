/** `ocx account agy status` and `list`: quota, strategy, accounts in use and cooldowns of the running proxy. */
import { remainingPercentFromFraction } from "../providers/quota-unified/types";
import { apiError, apiJson, LINK_HOME_BASE, proxyUnreachable, resolveBaseUrl, type AccountDeps } from "./account-api";
import { formatColumns, isoTime } from "./account-table";
import type { AccountUsageReporter } from "./account-usage";
import { terminalSafeText } from "./runtime-api";

const REFUSALS: Readonly<Record<string, string>> = {
  local_only: "Antigravity CLI accounts can only be read on the machine that runs the proxy, through its loopback address",
  posix_required: "Antigravity CLI accounts require the proxy to run on macOS or Linux",
  unknown_provider: "no Antigravity CLI provider has that name",
};
/** Readable text for each quota status and detail that carries no reading. */
const UNREAD: Readonly<Record<string, string>> = {
  needs_login: "sign-in needed", not_eligible: "account not eligible", cli_missing: "Antigravity CLI not installed",
  cli_outdated: "Antigravity CLI outdated", polling_off: "quota polling off", checking: "checking",
  probe_failed: "quota read failed", invalid_output: "quota read failed",
};

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
const rows = (value: unknown): Record<string, unknown>[] => Array.isArray(value) ? value.filter(record) : [];

function quotaText(value: unknown): string {
  if (!record(value)) return "-";
  const groups = rows(value.groups).map(group => {
    const windows = rows(group.buckets).flatMap(bucket => {
      const left = typeof bucket.remainingFraction === "number" ? remainingPercentFromFraction(bucket.remainingFraction) : null;
      if (left === null) return [];
      const reset = isoTime(bucket.resetAt);
      return [`${String(bucket.window)} ${left}% left${reset === "-" ? "" : ` (resets ${reset})`}`];
    });
    return windows.length > 0 ? `${String(group.name)}: ${windows.join(", ")}` : "";
  }).filter(Boolean);
  const problem = value.status === "ok" ? "" : UNREAD[String(value.detail)] ?? UNREAD[String(value.status)] ?? "unavailable";
  if (groups.length === 0) return problem || "-";
  const notes = [problem, value.stale === true ? "old reading" : ""].filter(Boolean).join(", ");
  return terminalSafeText(`${groups.join("; ")}${notes ? ` [${notes}]` : ""}`);
}

/** Login address, masked by the proxy under privacy.maskEmails, and the plan when the CLI reports one. */
function loginText(value: unknown): string {
  if (!record(value)) return "-";
  const plan = typeof value.planLabel === "string" ? value.planLabel : "";
  if (typeof value.accountLabel !== "string") return terminalSafeText(plan) || "-";
  return terminalSafeText(value.accountLabel + (plan ? ` (${plan})` : ""));
}

/** Labels known on this machine, for a list request that no local proxy can answer. */
export interface LocalAgyAccounts { names: string[]; selected: string; signedOut: string[] }

export async function cmdAgyStatus(
  args: string[], deps: AccountDeps, usage: AccountUsageReporter, offline?: () => LocalAgyAccounts,
): Promise<number> {
  let wantsJson = false, refresh = false;
  let provider: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--json" && !wantsJson) wantsJson = true;
    else if (arg === "--refresh" && !refresh) refresh = true;
    else if (arg === "--provider" && provider === undefined && args[index + 1] && !args[index + 1]!.startsWith("-")) provider = args[++index]!;
    else return usage();
  }
  const local = provider === undefined && !refresh ? offline : undefined;
  const printLocal = ({ names, selected, signedOut }: LocalAgyAccounts, reason: string): number => {
    if (wantsJson) console.log(JSON.stringify({ source: "local", names, selected, signedOut }, null, 2));
    else for (const name of names) console.log(name + (name === selected ? " (selected)" : "") + (signedOut.includes(name) ? " (signed out)" : ""));
    console.error(`${reason}, so quota, accounts in use and cooldowns are not shown.`);
    return 0;
  };
  const baseUrl = await resolveBaseUrl(deps);
  if (!baseUrl) return local ? printLocal(local(), "No proxy is running (start it with 'ocx start')") : proxyUnreachable();
  // This state belongs to the machine that signed in, so a Remote Link Child never asks its Home for it.
  if (baseUrl === LINK_HOME_BASE && local) return printLocal(local(), "This machine uses its Home over Remote Link");
  const query = new URLSearchParams({ ...(provider === undefined ? {} : { provider }), ...(refresh ? { refresh: "1" } : {}) });
  const result = await apiJson(deps, baseUrl, "GET", `/api/antigravity-acp/accounts${query.size ? `?${query}` : ""}`);
  if (result.status === 0) return proxyUnreachable(result.transportError);
  if (result.status === 403 && result.json.error === "local_only" && local) {
    return printLocal(local(), "The proxy reports this state only through its loopback address");
  }
  // A connected client's listener answers 404 for every management route it does not serve.
  if (result.status === 404 && result.json.error !== "unknown_provider") {
    const reason = "The OpenCodex listener on this machine does not serve Antigravity CLI accounts";
    return local ? printLocal(local(), reason) : apiError({}, reason, 503);
  }
  if (result.status !== 200) {
    const known = REFUSALS[String(result.json.error)];
    return apiError(known ? { error: known } : result.json, "failed to read Antigravity CLI accounts", result.status);
  }
  const { accounts, strategy, selected, current } = result.json;
  if (typeof strategy !== "string" || typeof selected !== "string" || !Array.isArray(accounts)
    || !accounts.every(row => record(row) && typeof row.name === "string")) {
    return apiError({}, "invalid Antigravity CLI account response", 502);
  }
  if (wantsJson) { console.log(JSON.stringify(result.json, null, 2)); return 0; }
  const inUse = Array.isArray(current) ? current.map(String) : undefined;
  console.log(terminalSafeText(`${String(result.json.provider)}: strategy ${strategy}, in use ${inUse ? inUse.join(", ") : "chosen for each turn"}`));
  console.log(formatColumns(["ACCOUNT", "LOGIN", "STATUS", "QUOTA"], rows(accounts).map(row => [
    terminalSafeText(row.name as string),
    loginText(row.quota),
    [
      row.name === selected ? "selected" : "", inUse?.includes(row.name as string) ? "in-use" : "",
      row.relogin === "running" ? "signing in" : row.relogin === "failed" ? "sign-in not finished" : "",
      row.cooldownUntil !== undefined ? `cooldown until ${isoTime(row.cooldownUntil)}` : "",
    ].filter(Boolean).join(", ") || "-",
    quotaText(row.quota),
  ])));
  return 0;
}
