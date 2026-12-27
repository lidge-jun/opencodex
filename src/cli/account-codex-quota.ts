/** `ocx account quota` and `ocx account failover`: stored Codex pool state held by the running proxy. */
import { MAIN_CODEX_ACCOUNT_ID } from "../codex/account-id";
import { resetAtToMs } from "../codex/quota-types";
import { apiError, apiJson, proxyUnreachable, resolveBaseUrl, type AccountDeps } from "./account-api";
import { formatColumns, isoTime } from "./account-table";
import { accountUsage } from "./account-usage";
import { terminalSafeText } from "./runtime-api";

const QUOTA_USAGE = "Usage: ocx account quota [openai] [--json]";
const FAILOVER_USAGE = "Usage: ocx account failover openai [status|<0-20>] [--json]";
const MAX_FAILOVER_THRESHOLD = 20;

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function used(percent: unknown, resetAt: unknown): string {
  if (typeof percent !== "number" || !Number.isFinite(percent)) return "-";
  const reset = typeof resetAt === "number" ? isoTime(resetAtToMs(resetAt)) : "-";
  return `${percent}%${reset === "-" ? "" : ` (resets ${reset})`}`;
}

function quotaRow(id: string, quota: Record<string, unknown>): string[] {
  const other = (Array.isArray(quota.customWindows) ? quota.customWindows : []).filter(record)
    .map(window => `${terminalSafeText(String(window.label))} ${used(window.percent, window.resetAt)}`);
  return [
    id === MAIN_CODEX_ACCOUNT_ID ? "main" : terminalSafeText(id),
    used(quota.shortPercent, quota.shortResetAt), used(quota.weeklyPercent, quota.weeklyResetAt),
    used(quota.monthlyPercent, quota.monthlyResetAt), other.join(", ") || "-", isoTime(quota.updatedAt),
  ];
}

/** Print what the proxy last stored. No request leaves for the provider. */
export async function cmdCodexQuota(args: string[], deps: AccountDeps): Promise<number> {
  const usage = accountUsage("quota", args, QUOTA_USAGE);
  const wantsJson = args.includes("--json");
  const rest = args.filter(arg => arg !== "--json");
  if (rest.length > 1 || (rest.length === 1 && rest[0] !== "openai") || args.length - rest.length > 1) return usage();
  const baseUrl = await resolveBaseUrl(deps);
  if (!baseUrl) return proxyUnreachable();
  const result = await apiJson(deps, baseUrl, "GET", "/api/codex-auth/quota");
  if (result.status === 0) return proxyUnreachable(result.transportError);
  if (result.status !== 200) return apiError(result.json, "failed to read the stored Codex quota", result.status);
  const quotas = result.json.quotas;
  if (!record(quotas) || !Object.values(quotas).every(record)) return apiError({}, "invalid stored Codex quota response", 502);
  if (wantsJson) console.log(JSON.stringify(result.json, null, 2));
  else if (Object.keys(quotas).length === 0) console.log("openai: no stored quota readings. Next: ocx account refresh openai");
  else console.log(formatColumns(["ACCOUNT", "SHORT USED", "WEEKLY USED", "MONTHLY USED", "OTHER", "UPDATED"],
    Object.entries(quotas).map(([id, quota]) => quotaRow(id, quota as Record<string, unknown>))));
  return 0;
}

/** Read or set how many consecutive transient failures move new sessions to another account. */
export async function cmdCodexFailover(args: string[], deps: AccountDeps): Promise<number> {
  const usage = accountUsage("failover", args, FAILOVER_USAGE);
  const wantsJson = args.includes("--json");
  const [provider, action = "status", ...extra] = args.filter(arg => arg !== "--json");
  if (provider !== "openai" || extra.length > 0) return usage();
  const requested = action === "status" ? undefined : /^\d{1,2}$/.test(action) ? Number(action) : NaN;
  if (requested !== undefined && !(requested <= MAX_FAILOVER_THRESHOLD)) {
    return usage(`Error: failover threshold must be an integer 0-${MAX_FAILOVER_THRESHOLD}`);
  }
  const baseUrl = await resolveBaseUrl(deps);
  if (!baseUrl) return proxyUnreachable();
  if (requested !== undefined) {
    const saved = await apiJson(deps, baseUrl, "PUT", "/api/codex-auth/failover", { threshold: requested });
    if (saved.status === 0) return proxyUnreachable(saved.transportError);
    if (saved.status !== 200) return apiError(saved.json, "failed to set the failover threshold", saved.status);
  }
  // The write answers only `ok`, so the value printed is always the one the proxy reads back.
  const active = await apiJson(deps, baseUrl, "GET", "/api/codex-auth/active");
  if (active.status === 0) return proxyUnreachable(active.transportError);
  if (active.status !== 200) return apiError(active.json, "failed to read the failover threshold", active.status);
  const threshold = active.json.upstreamFailoverThreshold;
  if (typeof threshold !== "number") return apiError({}, "the proxy did not report a failover threshold", 502);
  if (requested !== undefined && threshold !== requested) {
    return apiError({}, `the proxy reports failover threshold ${threshold} after saving ${requested}`, 502);
  }
  if (wantsJson) console.log(JSON.stringify({ ok: true, provider, upstreamFailoverThreshold: threshold, enabled: threshold > 0 }, null, 2));
  else console.log(threshold > 0
    ? `openai: new sessions fail over after ${threshold} consecutive transient failure${threshold === 1 ? "" : "s"}`
    : "openai: failover after transient failures is off");
  return 0;
}
