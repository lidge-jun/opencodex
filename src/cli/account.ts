/** `ocx account` — list and switch provider credentials (issue #180). */
import { apiKeyQuotaText, quotaUnknownReasonText } from "./account-key-quota";
import { redactSecretArgs } from "./secret-args";
import { cellWidth, padCell } from "./table-cells";
import { emptyAccountNextAction, projectListPool, recoveryAccountLabel } from "./account-next-actions";
import { accountJsonFailure, accountUsage, reportAccountSelectorError } from "./account-usage";
import { CliUsageError } from "./runtime-api";
import { isValidProviderName } from "../config/provider-name";
import { loadConfig } from "../config";
import { codexUsageLimitResetAt } from "../codex/account-credit-use";
import { isThirtyDayOnlyCodexPlan } from "../codex/plan";
import { hasNonEmptyOverageAfterLimit, resetAtToMs, type StoredAccountQuota } from "../codex/quota-types";
import { explainCodexUseOutcome, reportCodexAccountTargetError, resolveCodexUseTarget } from "./account-target";
import { isLoginOnlyProviderId } from "../providers/login-only";
import { isAgentDriven } from "./agent-driven";
import { providerCodexAccountMode } from "../providers/registry";
import type { OcxConfig } from "../types";
import { runCliAction } from "./runtime-api";
import {
  cmdAddKey,
  cmdAlias,
  cmdAutoSwitch,
  cmdClearCooldown,
  cmdImport,
  cmdPause,
  cmdPauseExhausted,
  cmdPriority,
  cmdRefresh,
  cmdRemove,
  cmdRoutes,
} from "./account-extended";
import { accountClassificationConfig, apiError, apiJson, cachedStatusQuota, classifyAccount, fetchRows, pinAccountProxy, proxyUnreachable, resolveBaseUrl, type AccountDeps, type AccountRow, type AccountType, type ApiResult }
  from "./account-api";

export { classifyAccount } from "./account-api";
export type { AccountDeps, AccountRow, AccountType, ClassifyResult } from "./account-api";
type TargetProvenance = "live-oauth-list" | "config" | "codex";

const MAIN_ALIAS = "main";
const MAIN_CODEX_ID = "__main__";
/**
 * Replacement-style single-slot OAuth (no stable identity; not HTTP-derivable).
 *
 * Empty since `d82b3049d` gave Kiro a quota-aware account pool: multiple Kiro accounts are
 * stored under multiauth, ranked by remaining headroom in `rankAccountsByHeadroom`, and
 * rotated on 429 by the generic OAuth failover path, which does not exclude Kiro. Printing a
 * "single login slot" note alongside a list of several pooled accounts told operators the
 * opposite of what the runtime does.
 *
 * Kept as a named seam rather than deleted: the replacement-style shape is a real category,
 * and a future provider without stable per-account identity belongs here.
 */
const REPLACEMENT_STYLE_OAUTH = new Set<string>();

const ACCOUNT_USAGE = `Usage:
  ocx account agy [status|list] [--provider <id>] [--refresh] [--json] | add [name] | login <name|default> | use <name|default> | remove <name>
  ocx account codex-app-server [list] | add <name> [--label <text>] | use <name> | label <name> <text|-> | remove <name> --yes | quota [name]   (each with [--json])
  ocx account grok-acp [list] | add <name> [--label <text>] | use <name|default> | label <name|default> <text|-> | remove <name> --yes | quota [name|default]   (each with [--json])
  ocx account grok-legacy-oauth [status] [--flow <flow-id>] | login [--id <account-id>] [--add-account on|off] [--no-wait] | cancel [--flow <flow-id>] | quota [--id <account-id>] [--no-monthly-fallback]   (each with [--json])
  ocx account claude-cli [list] | add [name] [--label <text>] | use <name|default> | label <name|default> <text|-> | remove <name> --yes | refresh-quota [name|default] | settings [--strategy <name>] [--delegation-mode <mode>] [--auto-quota-probe on|off]   (each with [--json])
  ocx account vibe-acp [list] | add [--label <text>] | use <name|default> | label <name|default> <text|-> | clear-cooldown <name|default> | remove <name> --yes | settings [--strategy <name>] [--pinned-profile <name|default|->] [--restrict-to-local-interactive on|off]   (each with [--json])
  ocx account list [provider] [--json] [--all] [--quota [--refresh]]
  ocx account history openai <pool-account-id> [--limit <1-200>] [--json]
  ocx account history openai --pool-windows [--json]
  ocx account low-quota-events [--limit N] [--json]
  ocx account quota [provider] [--refresh] [--json]
  ocx account diagnostics <provider> [--json]
  ocx account failover openai [status|<0-20>] [--json]
  ocx account auto-switch <provider> <on|off|status|threshold <0-100>> [--json]
  ocx account current <provider> [--json]
  ocx account use <provider> <account-or-key-id|alias|main|auto> [--json]
  ocx account clear <provider> [--json]
  ocx account refresh <provider> [--json]
  ocx account auto-switch <openai|anthropic|anthropic2> <on|off|status|inherit|threshold <0-100>> --account <id> [--json]
  ocx account alias <provider> <account-or-key-id|alias> <display-name|-> [--json]
  ocx account preserve-signed-in openai [on|off|status] [--apply-to-bound] [--json]
  ocx account priority <provider> <account-id|alias|main> [<-100..100|first|earlier|normal|later|last|reset>] [--json]
  ocx account pause <provider> <account-id|alias|main> [--json]
  ocx account resume <provider> <account-id|alias|main> [--if-healthy] [--json]
  ocx account reset-affinity <anthropic|anthropic2> [--json]
  ocx account pause-exhausted <provider> [--json]
  ocx account routes <anthropic|anthropic2> [--file <json-file>|--clear] [--json]
  ocx account remove <provider> <account-or-key-id|alias|main> --yes [--json]
  ocx account clear-cooldown <provider> <account-id|alias|main> [--json]
  ocx account probe google-antigravity [<account-id|alias>] [--json]
  ocx account add-key <provider> [--label <label>] [--json]
  ocx account import <provider> --format <format> (--file <path>|--stdin) [--json]
  ocx account import-orca --source <orca-data-directory> --registry <orca-data.json> [--apply] [--json]
  ocx account login <provider> [--id <account-id>] [--reauth] [--open-browser on|off] [--add-account on|off] [--code -] [--no-wait] [--json]
  ocx account reauth <provider> [--id <account-id>] [--device] [--code -] [--no-wait] [--open-browser <on|off>] [--json]
  ocx account pool <provider> [--enabled on|off] [--threshold N] [--strategy NAME] [--sticky N] [--quota-window W] [--native-messages on|off] [--max-concurrent-per-account 1-100|clear] [--cache-affinity auto|session|turn|off] [--failover-threshold 0-20] [--json]
  ocx account credits openai <ID on|off|--all on|off> [--json]
  ocx account use-remaining openai <ID|main> <on|off|status> [--json]
  ocx account quota-activation openai ID --window fiveHour|weekly <on|off> [--json]
  ocx account anthropic-reset-grants [ID] [--provider anthropic|anthropic2] [--json]
  ocx account code <provider> [--flow <flow-id>] [--json]   (reads the code from stdin)
  ocx account cancel <provider> [--flow <flow-id>] [--json] (--flow required for codex)
  ocx account reset-credits <account-id|main> [--confirm-account] [--json]
  ocx account grok-reset-coupons [<account-id>] [--json]
  ocx account main <doctor|list|register|add|reauth|switch|recover> ...

Reset credits and coupons: inspect here; redeem in the OCX dashboard.

List and switch provider accounts and API-key pools (masked output only).
'main' selects the Codex App login for the openai account pool; 'auto' clears the
selection so the pool places work by its own strategy — unless an account actually
carries that id, which wins, so 'ocx account clear' is the spelling that always
clears. A Codex account can be named by the alias set with 'ocx account alias'
wherever an id is accepted.`;

function consumeFlag(args: string[], flag: string): boolean {
  const idx = args.indexOf(flag);
  if (idx === -1) return false;
  args.splice(idx, 1);
  return true;
}

/** Returns an error message for leftover args, or null when clean. */
function leftoverArgsError(args: string[]): string | null {
  if (args.length === 0) return null;
  const shown = redactSecretArgs(args);
  // Flags plus redaction markers only: a stray positional may be a credential operand.
  const unknown = shown.filter(a => a.startsWith("-") || a === "<redacted>");
  return unknown.length > 0
    ? `Unknown flag(s): ${unknown.join(", ")}`
    : `Unexpected argument(s): ${shown.join(", ")}`;
}

function candidateNames(config: OcxConfig): string {
  const names = new Set<string>(["openai"]);
  for (const n of Object.keys(config.providers ?? {})) names.add(n);
  return [...names].join(", ");
}

function displayId(id: string): string {
  return id === MAIN_CODEX_ID ? MAIN_ALIAS : id;
}

type QuotaWindowState = "none" | "window_full" | "unavailable";

function hasValidReset(resetAt: number | undefined): resetAt is number {
  return typeof resetAt === "number" && Number.isFinite(resetAt) && resetAt > 0;
}

function classifyStandardWindow(percent: number | undefined, resetAt: number | undefined, now: number): QuotaWindowState {
  if (typeof percent !== "number" || !Number.isFinite(percent) || percent < 100) return "none";
  if (hasValidReset(resetAt)) {
    return resetAtToMs(resetAt) > now ? "unavailable" : "none";
  }
  return "window_full";
}

/**
 * Display-only status for standard quota windows on CLI rows.
 * - Codex rows reuse routing's `codexUsageLimitResetAt` for current-window availability,
 *   limiting the 30-day-only (`go`/`free`) weekly exclusion strictly to Codex plans.
 * - Non-Codex OAuth rows inspect only standard windows (5-hour, weekly, monthly), ignoring
 *   vendor-specific `customWindows` so per-model or per-pool readings never mislabel the row.
 * - A 100% reading whose reset has already passed is ignored; a 100% reading without enough
 *   time evidence to prove current blocking degrades to `window_full` (`quota-window-full`).
 */
function rowQuotaWindowState(row: AccountRow, now: number): QuotaWindowState {
  const quota = row.quota ?? cachedStatusQuota(row);
  if (row.type === "api-key" || row.quotaUnavailable || !quota) return "none";
  if (hasNonEmptyOverageAfterLimit({
    creditsAfterLimit: row.creditsAfterLimit,
    credits: row.credits,
    quotaCredits: quota.credits,
    creditsUsd: quota.creditsUsd,
  })) return "none";

  const shortPercent = quota.fiveHourPercent ?? quota.shortPercent;
  const shortResetAt = quota.fiveHourResetAt ?? quota.shortResetAt;

  if (row.type === "codex") {
    const codexQuota: StoredAccountQuota = {
      ...(typeof shortPercent === "number" ? { shortPercent } : {}),
      ...(typeof shortResetAt === "number" ? { shortResetAt } : {}),
      ...(typeof quota.shortObservedAt === "number" ? { shortObservedAt: quota.shortObservedAt } : {}),
      ...(typeof quota.weeklyPercent === "number" ? { weeklyPercent: quota.weeklyPercent } : {}),
      ...(typeof quota.weeklyResetAt === "number" ? { weeklyResetAt: quota.weeklyResetAt } : {}),
      ...(typeof quota.monthlyPercent === "number" ? { monthlyPercent: quota.monthlyPercent } : {}),
      ...(typeof quota.monthlyResetAt === "number" ? { monthlyResetAt: quota.monthlyResetAt } : {}),
      updatedAt: quota.updatedAt ?? now,
    };
    if (codexUsageLimitResetAt(codexQuota, row.plan, now) !== undefined) return "unavailable";
    const governing: Array<[number | undefined, number | undefined]> = isThirtyDayOnlyCodexPlan(row.plan)
      ? [[shortPercent, shortResetAt], [quota.monthlyPercent, quota.monthlyResetAt]]
      : [[shortPercent, shortResetAt], [quota.weeklyPercent, quota.weeklyResetAt], [quota.monthlyPercent, quota.monthlyResetAt]];
    return governing.some(([percent, resetAt]) => classifyStandardWindow(percent, resetAt, now) === "window_full")
      ? "window_full"
      : "none";
  }

  // Non-Codex OAuth rows never apply Codex's go/free 30-day-only rule and never promote
  // vendor-specific `customWindows` into an account-wide unavailability claim.
  const states = [
    classifyStandardWindow(shortPercent, shortResetAt, now),
    classifyStandardWindow(quota.weeklyPercent, quota.weeklyResetAt, now),
    classifyStandardWindow(quota.monthlyPercent, quota.monthlyResetAt, now),
  ];
  if (states.includes("unavailable")) return "unavailable";
  if (states.includes("window_full")) return "window_full";
  return "none";
}

function statusText(row: AccountRow, now: number): string {
  const parts: string[] = [];
  // `paused` leads, and does NOT replace `selected`. A paused-but-selected account is the
  // state an operator most needs named -- requests route to it while the pool believes it is
  // held out -- so printing only one of the two would hide exactly the confusing case (#2703).
  if (row.paused) parts.push(row.pauseDetails ? `paused(${row.pauseDetails.reason})` : "paused");
  if (row.active) parts.push(row.type === "codex" ? "selected" : "active");
  if (row.needsReauth && !(row.provider === "kiro" && row.skipReason === "needs_reauth")) {
    parts.push(row.needsReauthCause === "tos_violation" ? "needs-reauth(tos)"
      : row.needsReauthReason === "verify_account" ? "needs-reauth(verify)" : "needs-reauth");
  }
  // A paused Kiro row already says "paused"; repeating it as a skip reason adds nothing.
  if (row.provider === "kiro" && row.autoSelectable === false && !(row.paused && row.skipReason === "paused"))
    parts.push(row.skipReason ? `not-auto-selected(${row.skipReason})` : "not-auto-selected");
  if (row.validationPending) parts.push("validation-pending");
  if (row.health && row.health !== "Healthy" && !row.needsReauth && !row.validationPending) parts.push(row.health.toLowerCase());
  const healthLower = row.health?.toLowerCase();
  if (row.skipReason !== "quota_exhausted" && !healthLower?.includes("quota")) {
    const quotaState = rowQuotaWindowState(row, now);
    if (quotaState === "unavailable") parts.push("unavailable(quota-exhausted)");
    else if (quotaState === "window_full") parts.push("quota-window-full");
  }
  if (row.creditsAfterLimit === true) parts.push("paid-credits: on");
  if (row.selectionExcludedReason === "plan_excluded") {
    parts.push(`not-auto-selected(plan=${row.selectionExcludedPlan ?? row.plan ?? "unknown"})`);
  }
  return parts.join(" ");
}

/** Signed so the sort direction reads off the column; "-" where ordering does not apply. */
function priorityText(row: AccountRow): string {
  if (row.priority === undefined) return "-";
  return row.priority > 0 ? `+${row.priority}` : String(row.priority);
}

/**
 * Compact per-account quota for the opt-in QUOTA column: the two windows an operator actually
 * decides on before a long session. The full breakdown stays in `--json`.
 */
function quotaText(row: AccountRow): string {
  if (row.type === "api-key") return apiKeyQuotaText(row);
  if (row.quotaUnavailable) return row.quotaFailure ? `unavailable (${row.quotaFailure})` : "unavailable";
  const quota = row.quota;
  if (!quota) return row.quotaUnknownReason ? `UNKNOWN (${quotaUnknownReasonText(row.quotaUnknownReason)})` : "-";
  const parts: string[] = [];
  // Two spellings reach this DTO: the per-account provider probe reports `fiveHourPercent`,
  // while the Codex pool reports the same idea as `shortPercent`.
  const short = quota.fiveHourPercent ?? quota.shortPercent;
  if (typeof short === "number") parts.push(`5h ${short}%`);
  if (typeof quota.weeklyPercent === "number") parts.push(`wk ${quota.weeklyPercent}%`);
  // Kiro bills a monthly allowance and reports no shorter window, so without this arm a
  // perfectly healthy Kiro account prints "-" and reads as broken.
  if (typeof quota.monthlyPercent === "number") parts.push(`mo ${Math.round(quota.monthlyPercent)}%`);
  // #8574: the stored weekly reading follows whichever of two live windows came last; say so.
  if (row.weeklyQuotaConflicts?.length) parts.push("(weekly windows conflict)");
  return parts.length > 0 ? parts.join(" ") : "-";
}

export function formatAccountTable(rows: AccountRow[], withQuota = false, now = Date.now()): string {
  const header = ["PROVIDER", "TYPE", "ID", "PLAN/LABEL", "PRIORITY", "STATUS"];
  const showCircuit = rows.some(row => row.circuitState !== undefined);
  if (showCircuit) header.push("CIRCUIT");
  if (withQuota) header.push("QUOTA");
  const data = rows.map(r => {
    const keyLabel = r.masked && r.label !== r.masked ? `${r.masked} (${r.label})` : r.masked;
    const cols = [
      r.provider,
      r.type,
      displayId(r.id),
      r.type === "api-key" ? keyLabel ?? "-" : r.label ?? "-",
      priorityText(r),
      statusText(r, now),
    ];
    if (showCircuit) cols.push(r.circuitState ?? "-");
    if (withQuota) cols.push(quotaText(r));
    return cols;
  });
  const widths = header.map((h, i) => Math.max(h.length, ...data.map(d => cellWidth(d[i]!))));
  const line = (cols: string[]) => cols.map((c, i) => padCell(c, widths[i]!)).join("  ").trimEnd();
  const actions = rows.flatMap(row => row.healthAction ? [`${row.provider} ${recoveryAccountLabel(row.id, displayId(row.id))}: ${row.health?.toLowerCase() ?? "needs attention"}. Next: ${row.healthAction}`] : []);
  return [line(header), ...data.map(line), ...actions].join("\n");
}

async function cmdList(rest: string[], deps: AccountDeps): Promise<number> {
  const usage = accountUsage("list", rest, ACCOUNT_USAGE);
  const wantsJson = consumeFlag(rest, "--json");
  const showAll = consumeFlag(rest, "--all");
  // Opt-in: the server probes the upstream once per stored credential, so the default listing
  // stays a cheap local read (#2566). --refresh bypasses the server-side TTL.
  const wantsQuota = consumeFlag(rest, "--quota");
  const refreshQuota = consumeFlag(rest, "--refresh");
  // An option-shaped token is never the provider: leave it for the leftover check so a
  // credential option keeps its operand redacted.
  const name = rest[0]?.startsWith("-") ? undefined : rest.shift();
  const leftover = leftoverArgsError(rest);
  if (leftover) return usage(leftover);
  const agent = (deps.agentDriven ?? isAgentDriven)();
  if (agent && name && isLoginOnlyProviderId(name.trim().toLowerCase())) {
    console.error("Error: Only the user can list saved Google Colab accounts (agent_consent_required). Check availability with: ocx colab status");
    return 1;
  }
  const classification = await accountClassificationConfig(deps, deps.loadConfigImpl?.() ?? loadConfig());
  if ("error" in classification) {
    if (wantsJson) return accountJsonFailure(null);
    console.error(`Error: ${classification.error}`);
    return 1;
  }
  const config = classification.config;
  if (!name || isLoginOnlyProviderId(name)) deps = await pinAccountProxy(deps);
  const baseUrl = await resolveBaseUrl(deps);
  if (!baseUrl) return wantsJson ? accountJsonFailure(null) : proxyUnreachable();

  const targets: { name: string; type: AccountType; provenance: TargetProvenance }[] = [];
  if (name) {
    const c = classifyAccount(config, name);
    if ("error" in c) return reportAccountSelectorError("invalid", `${c.error}. Known candidates: ${candidateNames(config)}`, wantsJson);
    targets.push({ name, type: c.type, provenance: "config" });
  } else {
    const seen = new Set<string>();
    const push = (n: string, provenance: TargetProvenance) => {
      if (seen.has(n) || (agent && isLoginOnlyProviderId(n.trim().toLowerCase()))) return;
      seen.add(n);
      const c = classifyAccount(config, n);
      if ("error" in c) return; // fan-out silently skips no-credential providers
      targets.push({ name: n, type: c.type, provenance });
    };
    push("openai", "codex");
    const providersRes = await apiJson(deps, baseUrl, "GET", "/api/oauth/providers");
    if (providersRes.status === 0) return wantsJson ? accountJsonFailure(null) : proxyUnreachable(providersRes.transportError);
    if (providersRes.status !== 200) return wantsJson ? accountJsonFailure(providersRes.status) : apiError(providersRes.json, "failed to list OAuth providers", providersRes.status);
    const providers = providersRes.json?.providers;
    if (!Array.isArray(providers) || providers.some(p => typeof p !== "string" || !isValidProviderName(p))) {
      return wantsJson ? accountJsonFailure(null) : apiError({}, "Malformed OAuth provider list.", providersRes.status);
    }
    for (const p of providers) push(p, "live-oauth-list");
    for (const n of Object.keys(config.providers ?? {})) push(n, "config");
  }

  const rows: AccountRow[] = [];
  const pools = [];
  const listDeps = { ...deps, includePoolCircuits: true };
  const notes: string[] = [];
  for (const t of targets) {
    const r = await fetchRows(listDeps, baseUrl, t.name, t.type, wantsQuota ? { refresh: refreshQuota } : undefined);
    if (r.networkDown) return wantsJson ? accountJsonFailure(null) : proxyUnreachable(r.transportError);
    if (r.errorJson) {
      const failure = () => wantsJson
        ? accountJsonFailure(r.status === 200 ? null : r.status, r.status === 200 && t.type === "api-key"
          ? "Malformed or unverified API-key quota response." : undefined)
        : apiError(r.errorJson!, `failed to list ${t.name}`, r.status);
      if (name) return failure();

      const errorText = typeof r.errorJson.error === "string" ? r.errorJson.error : "";
      const skipUnknownKey = t.type === "api-key"
        && r.status === 404
        && errorText.includes("unknown provider");
      const skipConfigOAuth = t.type === "oauth"
        && t.provenance === "config"
        && r.status === 400
        && errorText.includes("unknown oauth provider");
      if (skipUnknownKey || skipConfigOAuth) continue;
      return failure();
    }
    if (r.rows.length === 0) {
      if (showAll || name) notes.push(`${t.name}: no stored accounts or keys`, emptyAccountNextAction(t.name, t.type));
      continue;
    }
    const pool = projectListPool(t.name, t.type, r.rows, r.pool);
    if (pool) pools.push(pool);
    rows.push(...r.rows);
    if (t.type === "codex") {
      if (r.activeId === null) notes.push("openai: auto (no pin — lowest-usage account is selected per request)");
      if (providerCodexAccountMode("openai", config.providers?.openai) === "direct") {
        notes.push("openai is in direct mode — the selection takes effect when pool mode is enabled");
      }
    }
    if (t.type === "oauth" && REPLACEMENT_STYLE_OAUTH.has(t.name)) {
      notes.push(`${t.name}: single login slot — re-login replaces the current account`);
    }
  }

  if (rows.length === 0 && !name) notes.push("No stored accounts or keys.", emptyAccountNextAction());
  if (wantsJson) {
    console.log(JSON.stringify({ accounts: rows, notes, ...(pools.length ? { pools } : {}) }, null, 2));
    return 0;
  }
  if (rows.length > 0) console.log(formatAccountTable(rows, wantsQuota));
  for (const pool of pools) console.log(`${pool.provider}: pool circuit ${pool.circuitState}`);
  for (const n of notes) console.log(n);
  if (rows.length === 0 && notes.length === 0) console.log("No stored accounts or keys.");
  return 0;
}

async function cmdCurrent(rest: string[], deps: AccountDeps): Promise<number> {
  const usage = accountUsage("current", rest, ACCOUNT_USAGE);
  const wantsJson = consumeFlag(rest, "--json");
  // An option-shaped token is never the provider: leave it for the leftover check so a
  // credential option keeps its operand redacted.
  const name = rest[0]?.startsWith("-") ? undefined : rest.shift();
  const leftover = leftoverArgsError(rest);
  if (!name || leftover) return usage(leftover ?? undefined);
  const classification = await accountClassificationConfig(deps, deps.loadConfigImpl?.() ?? loadConfig());
  if ("error" in classification) {
    console.error(`Error: ${classification.error}`);
    return 1;
  }
  const config = classification.config;
  const c = classifyAccount(config, name);
  if ("error" in c) return reportAccountSelectorError("invalid", `${c.error}. Known candidates: ${candidateNames(config)}`, wantsJson);
  if (isLoginOnlyProviderId(name)) deps = await pinAccountProxy(deps);
  const baseUrl = await resolveBaseUrl(deps);
  if (!baseUrl) return proxyUnreachable();
  const r = await fetchRows(deps, baseUrl, name, c.type);
  if (r.networkDown) return proxyUnreachable(r.transportError);
  if (r.errorJson) return apiError(r.errorJson, `failed to read ${name}`, r.status);

  const activeRow = r.rows.find(row => row.active) ?? null;
  if (wantsJson) {
    console.log(JSON.stringify({
      provider: name,
      type: c.type,
      activeId: r.activeId,
      autoSwitchThreshold: r.autoSwitchThreshold,
      account: activeRow,
    }, null, 2));
    return 0;
  }
  if (activeRow) {
    console.log(formatAccountTable([activeRow]));
  } else if (c.type === "codex" && r.activeId === null) {
    console.log("openai: auto (no pin — lowest-usage account is selected per request)");
  } else {
    console.log(`${name}: no active account or key`);
  }
  return 0;
}

async function cmdUse(rest: string[], deps: AccountDeps): Promise<number> {
  const usage = accountUsage("use", rest, ACCOUNT_USAGE);
  const wantsJson = consumeFlag(rest, "--json");
  const name = rest.shift();
  const id = rest.shift();
  const leftover = leftoverArgsError(rest);
  if (!name || !id || leftover) return usage(leftover ?? undefined);
  // The accounts of a login-only sign-in belong to this machine, and only its user switches them.
  if (isLoginOnlyProviderId(name)) {
    const { useAccount } = await import("./colab-accounts");
    return runCliAction(() => useAccount(id, wantsJson, deps));
  }
  // #6957: an account change on a link Child is refused before any Home read.
  if (!deps.baseUrl) {
    const refusal = (await import("./link-child")).linkChildProviderChangeRefusal("ocx account use");
    if (refusal) {
      console.error(`Error: ${refusal}`);
      return 1;
    }
  }
  const classification = await accountClassificationConfig(deps, deps.loadConfigImpl?.() ?? loadConfig());
  if ("error" in classification) {
    console.error(`Error: ${classification.error}`);
    return 1;
  }
  const config = classification.config;
  const c = classifyAccount(config, name);
  if ("error" in c) return reportAccountSelectorError("invalid", `${c.error}. Known candidates: ${candidateNames(config)}`, wantsJson);
  const baseUrl = await resolveBaseUrl(deps);
  if (!baseUrl) return proxyUnreachable();

  let res: ApiResult;
  let activeId: string | null;
  if (c.type === "codex") {
    const target = await resolveCodexUseTarget(deps, baseUrl, id);
    if ("networkDown" in target) return proxyUnreachable(target.transportError);
    if ("error" in target) return reportCodexAccountTargetError(target, wantsJson);
    activeId = target.accountId;
    res = await apiJson(deps, baseUrl, "PUT", "/api/codex-auth/active", { accountId: activeId });
  } else if (c.type === "oauth") {
    activeId = id;
    res = await apiJson(deps, baseUrl, "PUT", "/api/oauth/accounts/active", { provider: name, accountId: id });
  } else {
    activeId = id;
    res = await apiJson(deps, baseUrl, "PUT", "/api/providers/keys/active", { name, id });
  }
  if (res.status === 0) return proxyUnreachable(res.transportError);
  if (res.status !== 200) return apiError(res.json, `failed to switch ${name}`, res.status);

  // The route reports this only when routing would drop the pin it just recorded, so an
  // absent field means the pin survives (#4521).
  const pinDrainReason = typeof res.json.pinDrainReason === "string" ? res.json.pinDrainReason : undefined;
  if (wantsJson) {
    console.log(JSON.stringify({
      ok: true,
      provider: name,
      type: c.type,
      activeId,
      ...(pinDrainReason !== undefined ? { pinDrained: true, pinDrainReason } : {}),
    }, null, 2));
  } else {
    console.log(activeId === null
      ? `${name}: automatic account selection (pin cleared)`
      : `${name}: active ${c.type === "api-key" ? "key" : "account"} is now ${displayId(activeId)}`);
  }
  if (c.type === "codex") await explainCodexUseOutcome(deps, baseUrl, name, activeId, pinDrainReason);
  return 0;
}

/** `ocx account clear` never resolves its argument as an account id, so an account literally
 * named `auto` cannot shadow the verb that returns the pool to automatic selection. */
async function cmdClear(rest: string[], deps: AccountDeps): Promise<number> {
  const usage = accountUsage("clear", rest, ACCOUNT_USAGE);
  const wantsJson = consumeFlag(rest, "--json");
  // An option-shaped token is never the provider: leave it for the leftover check so a
  // credential option keeps its operand redacted.
  const name = rest[0]?.startsWith("-") ? undefined : rest.shift();
  const leftover = leftoverArgsError(rest);
  if (!name || leftover) return usage(leftover ?? undefined);
  // #6957: an account change on a link Child is refused before any Home read.
  if (!deps.baseUrl) {
    const refusal = (await import("./link-child")).linkChildProviderChangeRefusal("ocx account clear");
    if (refusal) {
      console.error(`Error: ${refusal}`);
      return 1;
    }
  }
  const classification = await accountClassificationConfig(deps, deps.loadConfigImpl?.() ?? loadConfig());
  if ("error" in classification) {
    console.error(`Error: ${classification.error}`);
    return 1;
  }
  const config = classification.config;
  const c = classifyAccount(config, name);
  if ("error" in c) return reportAccountSelectorError("invalid", `${c.error}. Known candidates: ${candidateNames(config)}`, wantsJson);
  if (c.type !== "codex") {
    return reportAccountSelectorError("invalid", `${name} has no automatic-selection pin to clear; clear applies to Codex account pools`, wantsJson);
  }
  const baseUrl = await resolveBaseUrl(deps);
  if (!baseUrl) return proxyUnreachable();
  const res = await apiJson(deps, baseUrl, "PUT", "/api/codex-auth/active", { accountId: null });
  if (res.status === 0) return proxyUnreachable(res.transportError);
  if (res.status !== 200) return apiError(res.json, `failed to clear ${name}`, res.status);
  const pinDrainReason = typeof res.json.pinDrainReason === "string" ? res.json.pinDrainReason : undefined;
  if (wantsJson) {
    console.log(JSON.stringify({
      ok: true, provider: name, type: c.type, activeId: null,
      ...(pinDrainReason !== undefined ? { pinDrained: true, pinDrainReason } : {}),
    }, null, 2));
  } else {
    console.log(`${name}: automatic account selection (pin cleared)`);
  }
  await explainCodexUseOutcome(deps, baseUrl, name, null, pinDrainReason);
  return 0;
}

export async function cmdAccount(args: string[], deps: AccountDeps = {}): Promise<number> {
  const [sub, ...rest] = args;
  try {
    if (["pool", "credits", "quota-activation", "anthropic-reset-grants", "use-remaining"].includes(sub ?? "")
      || (sub === "auto-switch" && rest.find(arg => arg !== "--json")?.trim().toLowerCase() === "openai"
        && rest.some(arg => arg === "--account" || arg.startsWith("--account=")))) {
      const { handleAccountPolicyCommand } = await import("./account-policy");
      return handleAccountPolicyCommand(sub as "pool" | "auto-switch" | "credits" | "quota-activation" | "anthropic-reset-grants" | "use-remaining", rest, deps);
    }
    if (sub === "list") return await cmdList(rest, deps);
    if (sub === "low-quota-events" || sub === "quota" || sub === "diagnostics") {
      return (await import("./account-observations")).cmdAccountObservation(sub, rest, deps);
    }
    if (sub === "failover") return (await import("./account-policy")).cmdPoolThreshold(sub, rest, deps);
    if (sub === "history") {
      const { cmdAccountHistory } = await import("./account-history");
      return await cmdAccountHistory(rest, deps);
    }
    if (sub === "current") return await cmdCurrent(rest, deps);
    if (sub === "use") return await cmdUse(rest, deps);
    if (sub === "clear") return await cmdClear(rest, deps);
    if (sub === "refresh") return await cmdRefresh(rest, deps);
    if (sub === "auto-switch") return await cmdAutoSwitch(rest, deps);
    if (sub === "alias" || sub === "rename") return await cmdAlias(rest, deps);
    if (sub === "preserve-signed-in") {
      const { cmdPreserveSignedIn } = await import("./account-preservation");
      return cmdPreserveSignedIn(rest, deps);
    }
    if (sub === "priority") return await cmdPriority(rest, deps);
    // #2702: the server routes existed and only the CLI caller was missing, so these were
    // dashboard-only capabilities.
    if (sub === "pause") return await cmdPause(rest, deps, true);
    if (sub === "resume") return await cmdPause(rest, deps, false);
    if (sub === "reset-affinity") {
      const { cmdResetAffinity } = await import("./account-affinity-reset");
      return await cmdResetAffinity(rest, deps);
    }
    if (sub === "pause-exhausted") return await cmdPauseExhausted(rest, deps);
    if (sub === "routes") return await cmdRoutes(rest, deps);
    if (sub === "remove") return await cmdRemove(rest, deps);
    if (sub === "clear-cooldown") return await cmdClearCooldown(rest, deps);
    if (sub === "probe") {
      const { cmdAccountProbe } = await import("./account-probe");
      return await cmdAccountProbe(rest, deps);
    }
    if (sub === "add-key") return await cmdAddKey(rest, deps);
    if (sub === "import") return await cmdImport(rest, deps);
    if (sub === "agy") return await (await import("./account-agy")).cmdAgyAccount(rest, deps);
    if (sub === "codex-app-server") return await (await import("./account-acp-profiles")).cmdCodexAppServerAccounts(rest, deps);
    if (sub === "grok-acp") return await (await import("./account-acp-profiles")).cmdGrokAcpAccounts(rest, deps);
    if (sub === "grok-legacy-oauth") return await (await import("./account-grok-legacy")).cmdGrokLegacyAccounts(rest, deps);
    if (sub === "claude-cli") return await (await import("./account-claude-cli")).cmdClaudeCliAccounts(rest, deps);
    if (sub === "vibe-acp") return await (await import("./account-vibe-acp")).cmdVibeAcpAccounts(rest, deps);
    if (sub === "import-orca") {
      const { cmdOrcaImport } = await import("./account-orca-import");
      return await cmdOrcaImport(rest);
    }
    if (sub === "main") {
      const { cmdNativeMainAccount } = await import("./account-main");
      return await cmdNativeMainAccount(rest, deps);
    }
    if (["login", "reauth", "code", "cancel", "reset-credits", "grok-reset-coupons"].includes(sub ?? "")) {
      const { handleAccountAuthCommand } = await import("./account-auth");
      return await handleAccountAuthCommand(sub!, rest, deps) ?? 1;
    }
    return accountUsage("<subcommand>", args, ACCOUNT_USAGE)(
      sub === undefined || sub.startsWith("-") ? "An account subcommand is required." : `Unknown account subcommand: ${sub}`,
      { usage: "ocx account <subcommand> ... (see ocx help account)" });
  } catch (err) {
    // A bounded stdin or option helper can refuse input from inside any handler.
    if (err instanceof CliUsageError) return reportAccountSelectorError("invalid", err.message, args.includes("--json"));
    if (sub === "list" && args.includes("--json")) return accountJsonFailure(null);
    console.error(`account: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}
