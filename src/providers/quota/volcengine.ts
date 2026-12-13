/**
 * Volcengine Ark Agent Plan (AFP) & Coding Plan backend quota probe.
 *
 * Uses Volcengine's control-plane OpenAPI (`open.volcengineapi.com`, Service=`ark`,
 * Version=`2024-01-01`) with Volcengine V4 HMAC-SHA256 signing.
 *
 * Key invariants (issue #9534, cc-switch fbfddb8):
 * - Inference Bearer keys are NEVER sent to the control-plane OpenAPI (it rejects them with
 *   400 InvalidAuthorization). Quota lookup is strictly opt-in via dedicated Volcengine
 *   AccessKey credentials (`VOLCENGINE_ACCESS_KEY_ID` / `VOLCENGINE_SECRET_ACCESS_KEY`, or
 *   `ARK_ACCESS_KEY_ID` / `ARK_SECRET_ACCESS_KEY`).
 * - Plan action follows the provider's baseUrl path with NO cross-plan fallback:
 *   `/api/plan*` -> `GetAFPUsage`, `/api/coding*` -> `GetCodingPlanUsage`.
 * - Missing credentials or transient failures return `null` (unavailable, never a misleading 0%).
 * - Hard auth/signature denials return `TERMINAL_QUOTA_FAILURE`.
 */

import { createHash, createHmac } from "node:crypto";
import { providerEgressFetchInit, resolveProviderEgress } from "../../lib/provider-egress";
import { configuredOutboundFetch } from "../../lib/proxy-env";
import type { OcxProviderConfig } from "../../types";
import { markDisplayOnlyQuota, type ProviderQuota, type ProviderQuotaWindow } from "../quota-types";
import {
  asRecord,
  normalizePercent,
  normalizeResetAt,
  QUOTA_JSON_READ_FAILURE,
  readQuotaJson,
  REQUEST_TIMEOUT_MS,
  toFiniteNumber,
} from "../quota-wire";
import {
  volcengineArkPlanForBaseUrl,
  volcengineArkRegionForBaseUrl,
} from "../volcengine-ark-plan";

export type VolcengineQuotaFetchResult =
  | { kind: "quota"; source: "volcengine:afp" | "volcengine:coding-plan"; quota: ProviderQuota; credentialId: string }
  | { kind: "terminal" }
  | { kind: "unavailable" };

export const VOLCENGINE_OPENAPI_HOST = "open.volcengineapi.com";
const VOLCENGINE_API_VERSION = "2024-01-01";
const VOLCENGINE_SERVICE = "ark";
const VOLCENGINE_CONTENT_TYPE = "application/json; charset=utf-8";
const VOLCENGINE_SIGNED_HEADERS = "content-type;host;x-content-sha256;x-date";

function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmacSha256(key: string | Buffer, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

function rfc3986Encode(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, ch =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/** Alphabetically sorted canonical query string shared by V4 signature and request URL. */
export function volcengineCanonicalQuery(action: string, region: string): string {
  const pairs: Array<[string, string]> = [
    ["Action", action],
    ["Region", region],
    ["Version", VOLCENGINE_API_VERSION],
  ];
  pairs.sort((a, b) => a[0].localeCompare(b[0]));
  return pairs.map(([k, v]) => `${rfc3986Encode(k)}=${rfc3986Encode(v)}`).join("&");
}

function formatVolcengineDate(now: Date): { xDate: string; shortDate: string } {
  const iso = now.toISOString(); // YYYY-MM-DDTHH:mm:ss.sssZ
  const shortDate = `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}`;
  const time = `${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}`;
  return { xDate: `${shortDate}T${time}Z`, shortDate };
}

/**
 * Volcengine OpenAPI V4 HMAC-SHA256 signing.
 *
 * Differs from AWS SigV4 in two required details:
 * 1. Canonical/SignedHeaders are ASCII-sorted (`content-type;host;x-content-sha256;x-date`).
 * 2. Algorithm is `HMAC-SHA256`, scope ends with `request`, and `kDate = HMAC(SK, shortDate)`
 *    with no `AWS4` prefix.
 */
export function signVolcengineOpenApiRequest(params: {
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  canonicalQuery: string;
  body?: string;
  now?: Date;
}): { authorization: string; xDate: string; xContentSha256: string; contentType: string } {
  const { xDate, shortDate } = formatVolcengineDate(params.now ?? new Date());
  const xContentSha256 = sha256Hex(params.body ?? "");
  const canonicalHeaders =
    `content-type:${VOLCENGINE_CONTENT_TYPE}\n`
    + `host:${VOLCENGINE_OPENAPI_HOST}\n`
    + `x-content-sha256:${xContentSha256}\n`
    + `x-date:${xDate}\n`;
  const canonicalRequest = [
    "POST",
    "/",
    params.canonicalQuery,
    canonicalHeaders,
    VOLCENGINE_SIGNED_HEADERS,
    xContentSha256,
  ].join("\n");

  const credentialScope = `${shortDate}/${params.region}/${VOLCENGINE_SERVICE}/request`;
  const stringToSign = [
    "HMAC-SHA256",
    xDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmacSha256(params.secretAccessKey, shortDate);
  const kRegion = hmacSha256(kDate, params.region);
  const kService = hmacSha256(kRegion, VOLCENGINE_SERVICE);
  const kSigning = hmacSha256(kService, "request");
  const signature = hmacSha256(kSigning, stringToSign).toString("hex");

  const authorization =
    `HMAC-SHA256 Credential=${params.accessKeyId}/${credentialScope}, `
    + `SignedHeaders=${VOLCENGINE_SIGNED_HEADERS}, Signature=${signature}`;
  return { authorization, xDate, xContentSha256, contentType: VOLCENGINE_CONTENT_TYPE };
}

function isVolcengineAuthErrorCode(code: string): boolean {
  const lower = code.toLowerCase();
  return lower.includes("auth")
    || lower.includes("signature")
    || lower.includes("accesskey")
    || lower.includes("accessdenied")
    || lower.includes("denied")
    || lower.includes("unauthorized")
    || lower.includes("forbidden")
    || lower.includes("credential")
    || lower.includes("token");
}

function extractVolcengineErrorCode(body: Record<string, unknown>): string | undefined {
  const meta = asRecord(body.ResponseMetadata);
  const err = asRecord(meta?.Error) ?? asRecord(body.Error);
  if (!err) return undefined;
  const code = typeof err.Code === "string" ? err.Code.trim() : "";
  const msg = typeof err.Message === "string" ? err.Message.trim() : "";
  if (!code && !msg) return undefined;
  return code || "UnknownError";
}

function formatAfpAmount(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 100) / 100);
}

/** Parse `GetAFPUsage` response Result into a `ProviderQuota`, or undefined if no active windows. */
export function parseVolcengineAfpQuota(payload: unknown, now = Date.now()): ProviderQuota | undefined {
  const root = asRecord(payload);
  if (!root) return undefined;
  const result = asRecord(root.Result) ?? root;
  const quota: ProviderQuota = { updatedAt: now };
  const customWindows: ProviderQuotaWindow[] = [];
  let count = 0;

  const readWindow = (key: string): { percent: number; resetAt?: number; remaining: number; limit: number } | undefined => {
    const win = asRecord(result[key]);
    if (!win) return undefined;
    const limit = toFiniteNumber(win.Quota);
    if (limit === undefined || limit <= 0) return undefined;
    const rawUsed = win.Used === undefined ? 0 : toFiniteNumber(win.Used);
    if (rawUsed === undefined || rawUsed < 0) return undefined;
    const used = rawUsed;
    const percent = normalizePercent((used / limit) * 100);
    if (percent === undefined) return undefined;
    const resetAt = normalizeResetAt(win.ResetTime ?? win.ResetTimestamp);
    const remaining = Math.max(0, limit - used);
    return { percent, ...(resetAt !== undefined ? { resetAt } : {}), remaining, limit };
  };

  const fiveHour = readWindow("AFPFiveHour");
  if (fiveHour) {
    quota.fiveHourPercent = fiveHour.percent;
    if (fiveHour.resetAt !== undefined) quota.fiveHourResetAt = fiveHour.resetAt;
    count += 1;
  }
  const daily = readWindow("AFPDaily");
  if (daily) {
    customWindows.push({
      label: "Daily",
      displayLabel: `Daily (${formatAfpAmount(daily.remaining)} / ${formatAfpAmount(daily.limit)} AFP remaining)`,
      percent: daily.percent,
      ...(daily.resetAt !== undefined ? { resetAt: daily.resetAt } : {}),
    });
    count += 1;
  }
  const weekly = readWindow("AFPWeekly");
  if (weekly) {
    quota.weeklyPercent = weekly.percent;
    if (weekly.resetAt !== undefined) quota.weeklyResetAt = weekly.resetAt;
    count += 1;
  }
  const monthly = readWindow("AFPMonthly");
  if (monthly) {
    quota.monthlyPercent = monthly.percent;
    if (monthly.resetAt !== undefined) quota.monthlyResetAt = monthly.resetAt;
    count += 1;
  }

  if (count === 0) return undefined;
  if (customWindows.length > 0) quota.customWindows = customWindows;
  return quota;
}

/** Parse `GetCodingPlanUsage` response Result into a `ProviderQuota`, or undefined if empty. */
export function parseVolcengineCodingPlanQuota(payload: unknown, now = Date.now()): ProviderQuota | undefined {
  const root = asRecord(payload);
  if (!root) return undefined;
  const result = asRecord(root.Result) ?? root;
  const rawList = result.QuotaUsage ?? result.Usages ?? result.Details;
  if (!Array.isArray(rawList)) return undefined;

  const quota: ProviderQuota = { updatedAt: now };
  let count = 0;
  for (const item of rawList) {
    const row = asRecord(item);
    if (!row) continue;
    const rawLabel = row.Level ?? row.Type ?? row.Period ?? row.Label ?? row.Window;
    if (typeof rawLabel !== "string") continue;
    const label = rawLabel.trim().toLowerCase();
    const rawPct = toFiniteNumber(row.Percent ?? row.UsedPercent ?? row.UsagePercent);
    const percent = normalizePercent(rawPct);
    if (percent === undefined) continue;
    const resetAt = normalizeResetAt(row.ResetTime ?? row.ResetTimestamp);

    if (["session", "5h", "fivehour", "five_hour", "rolling_5h"].includes(label)) {
      quota.fiveHourPercent = percent;
      if (resetAt !== undefined) quota.fiveHourResetAt = resetAt;
      count += 1;
    } else if (["weekly", "week", "7d"].includes(label)) {
      quota.weeklyPercent = percent;
      if (resetAt !== undefined) quota.weeklyResetAt = resetAt;
      count += 1;
    } else if (["monthly", "month"].includes(label)) {
      quota.monthlyPercent = percent;
      if (resetAt !== undefined) quota.monthlyResetAt = resetAt;
      count += 1;
    }
  }
  return count > 0 ? quota : undefined;
}

function resolveVolcengineQuotaAccessKeys(): { accessKeyId: string; secretAccessKey: string } | null {
  const volcId = (process.env.VOLCENGINE_ACCESS_KEY_ID ?? "").trim();
  const volcSecret = (process.env.VOLCENGINE_SECRET_ACCESS_KEY ?? "").trim();
  if (volcId || volcSecret) {
    return volcId && volcSecret ? { accessKeyId: volcId, secretAccessKey: volcSecret } : null;
  }
  const arkId = (process.env.ARK_ACCESS_KEY_ID ?? "").trim();
  const arkSecret = (process.env.ARK_SECRET_ACCESS_KEY ?? "").trim();
  return arkId && arkSecret ? { accessKeyId: arkId, secretAccessKey: arkSecret } : null;
}

/**
 * Probe Volcengine Ark subscription quota (`GetAFPUsage` for `/api/plan*`, `GetCodingPlanUsage`
 * for `/api/coding*`). Opt-in via AK/SK env vars; never sends the inference API key.
 */
export async function probeVolcenginePlanQuota(
  provider: string,
  config: OcxProviderConfig,
): Promise<VolcengineQuotaFetchResult> {
  const plan = volcengineArkPlanForBaseUrl(config.baseUrl);
  if (!plan) return { kind: "unavailable" };
  const creds = resolveVolcengineQuotaAccessKeys();
  if (!creds) return { kind: "unavailable" };

  const region = volcengineArkRegionForBaseUrl(config.baseUrl);
  const action = plan === "agent" ? "GetAFPUsage" : "GetCodingPlanUsage";
  const canonicalQuery = volcengineCanonicalQuery(action, region);
  const url = `https://${VOLCENGINE_OPENAPI_HOST}/?${canonicalQuery}`;
  const signed = signVolcengineOpenApiRequest({
    accessKeyId: creds.accessKeyId,
    secretAccessKey: creds.secretAccessKey,
    region,
    canonicalQuery,
  });

  const egress = resolveProviderEgress({ providerName: provider, provider: config, url });
  let response: Response;
  try {
    response = await configuredOutboundFetch(url, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": signed.contentType,
        "X-Date": signed.xDate,
        "X-Content-Sha256": signed.xContentSha256,
        Authorization: signed.authorization,
      },
      body: "",
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      ...providerEgressFetchInit(egress),
    });
  } catch {
    return { kind: "unavailable" };
  }

  if (response.status === 401 || response.status === 403) {
    void response.body?.cancel().catch(() => undefined);
    return { kind: "terminal" };
  }

  const parsed = await readQuotaJson(response);
  if (parsed === QUOTA_JSON_READ_FAILURE) {
    return response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429
      ? { kind: "terminal" }
      : { kind: "unavailable" };
  }
  const body = asRecord(parsed);
  if (!body) return { kind: "unavailable" };

  const errorCode = extractVolcengineErrorCode(body);
  if (errorCode !== undefined) {
    return isVolcengineAuthErrorCode(errorCode) ? { kind: "terminal" } : { kind: "unavailable" };
  }
  if (!response.ok) return { kind: "unavailable" };

  const quota = plan === "agent"
    ? parseVolcengineAfpQuota(body)
    : parseVolcengineCodingPlanQuota(body);
  if (!quota) return { kind: "unavailable" };

  const source = plan === "agent" ? "volcengine:afp" : "volcengine:coding-plan";
  // Display-only: AK/SK belongs to the Volcengine account, separate from the inference key pool.
  return { kind: "quota", source, quota: markDisplayOnlyQuota(quota), credentialId: creds.accessKeyId };
}
