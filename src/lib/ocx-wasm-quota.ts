import {
  MAX_LABEL_CHARS, MAX_SAFE_JS_INTEGER, MODEL_FAMILIES, QUOTA_SOURCES, QUOTA_STATUSES, QUOTA_WINDOWS,
  decOk, decodeEnum, decodeOptEnum, decodeOptStr, decodeOptU64, errEnvelope, invalidJson, isNonNegInt,
  isPlainObject, normalizeFraction, okEnvelope, type AbiResponse, type AccountRefusal, type DecodeResult,
  type ModelFamily, type QuotaBucket, type QuotaGroup, type QuotaSource, type QuotaStatus, type QuotaWindow,
  type UnifiedAccountQuota,
} from "./ocx-wasm-contract";

const NOT_ELIGIBLE_MARKERS = ["eligibility check failed"];
const NEEDS_LOGIN_MARKERS = [
  "please sign in",
  "authentication required",
  "authentication failed",
  "not logged into antigravity",
];

export function decodeQuotaBucket(raw: unknown): DecodeResult<QuotaBucket> {
  if (!isPlainObject(raw)) return invalidJson("bucket must be an object");
  if (typeof raw.id !== "string") return invalidJson("bucket.id must be a string");
  const window = decodeEnum(raw.window, QUOTA_WINDOWS, "bucket.window is invalid");
  if (!window.ok) return window;
  // JSON.parse reads 1e400 as Infinity, which the Rust parser refuses.
  if (typeof raw.remainingFraction !== "number" || !Number.isFinite(raw.remainingFraction)) {
    return invalidJson("bucket.remainingFraction must be a number");
  }
  const resetAtMs = decodeOptU64(raw, "resetAtMs");
  if (!resetAtMs.ok) return resetAtMs;
  return decOk({
    id: raw.id,
    window: window.value,
    remainingFraction: raw.remainingFraction,
    ...(resetAtMs.value !== undefined ? { resetAtMs: resetAtMs.value } : {}),
  });
}

function decodeQuotaGroup(raw: unknown): DecodeResult<QuotaGroup> {
  if (!isPlainObject(raw)) return invalidJson("quota group must be an object");
  const family = decodeEnum(raw.family, MODEL_FAMILIES, "quota group family is invalid");
  if (!family.ok) return family;
  if (typeof raw.name !== "string") return invalidJson("quota group name must be a string");
  if (raw.informational !== undefined && typeof raw.informational !== "boolean") {
    return invalidJson("quota group informational must be a boolean");
  }
  if (!Array.isArray(raw.buckets)) return invalidJson("quota group buckets must be an array");
  const buckets: QuotaBucket[] = [];
  for (const b of raw.buckets) {
    const dec = decodeQuotaBucket(b);
    if (!dec.ok) return dec;
    buckets.push(dec.value);
  }
  return decOk({
    family: family.value,
    name: raw.name,
    ...(raw.informational === true ? { informational: true } : {}),
    buckets,
  });
}

export function decodeUnifiedQuota(raw: unknown): DecodeResult<UnifiedAccountQuota> {
  if (!isPlainObject(raw)) return invalidJson("quota must be an object");
  if (typeof raw.provider !== "string") return invalidJson("quota.provider must be a string");
  const status = decodeEnum(raw.status, QUOTA_STATUSES, "quota.status is invalid");
  if (!status.ok) return status;
  const source = decodeOptEnum(raw.source, QUOTA_SOURCES, "quota.source is invalid");
  if (!source.ok) return source;
  if (!isNonNegInt(raw.checkedAtMs)) return invalidJson("quota.checkedAtMs must be a non-negative integer");
  if (!Array.isArray(raw.groups)) return invalidJson("quota.groups must be an array");
  const groups: QuotaGroup[] = [];
  for (const g of raw.groups) {
    const dec = decodeQuotaGroup(g);
    if (!dec.ok) return dec;
    groups.push(dec.value);
  }
  let refused: AccountRefusal | undefined;
  if (raw.refused !== undefined && raw.refused !== null) {
    if (!isPlainObject(raw.refused)) return invalidJson("quota.refused must be an object");
    const untilMs = decodeOptU64(raw.refused, "untilMs");
    if (!untilMs.ok) return untilMs;
    refused = untilMs.value !== undefined ? { untilMs: untilMs.value } : {};
  }
  const detail = decodeOptStr(raw, "detail");
  if (!detail.ok) return detail;
  if (raw.stale !== undefined && typeof raw.stale !== "boolean") return invalidJson("quota.stale must be a boolean");
  return decOk({
    provider: raw.provider,
    status: status.value,
    ...(source.value !== undefined ? { source: source.value } : {}),
    checkedAtMs: raw.checkedAtMs,
    groups,
    ...(refused !== undefined ? { refused } : {}),
    ...(detail.value !== undefined ? { detail: detail.value } : {}),
    ...(raw.stale === true ? { stale: true } : {}),
  });
}

export function classifyModelFamily(text: string): ModelFamily {
  const lower = text.toLowerCase();
  if (lower.includes("gemini")) return "gemini";
  if (["claude", "gpt", "opus", "sonnet"].some(name => lower.includes(name))) return "claude_gpt";
  for (const word of lower.split(/[^a-z0-9]+/)) {
    if (word === "3p") return "claude_gpt";
    if (word === "grok") return "grok";
    if (word === "muse") return "muse";
  }
  return "other";
}

function parseFixedFields(text: string, sep: string, widths: [number, number, number]): [number, number, number] | null {
  const parts = text.split(sep);
  if (parts.length !== 3) return null;
  const out: [number, number, number] = [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    const part = parts[i]!;
    if (part.length !== widths[i] || !/^\d+$/.test(part)) return null;
    out[i] = Number(part);
  }
  return out;
}

export function parseStrictUtcMs(text: string): number | undefined {
  const trimmed = text.trim();
  if (!trimmed.endsWith("Z")) return undefined;
  const body = trimmed.slice(0, -1);
  const tIdx = body.indexOf("T");
  if (tIdx < 0 || body.indexOf("T", tIdx + 1) >= 0) return undefined;
  const datePart = body.slice(0, tIdx);
  const timePart = body.slice(tIdx + 1);
  const dotIdx = timePart.indexOf(".");
  const clockPart = dotIdx >= 0 ? timePart.slice(0, dotIdx) : timePart;
  const fracPart = dotIdx >= 0 ? timePart.slice(dotIdx + 1) : undefined;
  const dateFields = parseFixedFields(datePart, "-", [4, 2, 2]);
  const clockFields = parseFixedFields(clockPart, ":", [2, 2, 2]);
  if (!dateFields || !clockFields) return undefined;
  const [year, month, day] = dateFields;
  const [hour, minute, second] = clockFields;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const monthDays = [0, 31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month] ?? 0;
  if (year < 1970 || monthDays === 0 || day === 0 || day > monthDays || hour > 23 || minute > 59 || second > 59) {
    return undefined;
  }
  let millis = 0;
  if (fracPart !== undefined) {
    if (fracPart.length === 0 || !/^\d+$/.test(fracPart)) return undefined;
    millis = Number(fracPart.padEnd(3, "0").slice(0, 3));
  }
  const sy = month > 2 ? year : year - 1;
  const sm = (month + 9) % 12;
  const days = 365 * sy + Math.floor(sy / 4) - Math.floor(sy / 100) + Math.floor(sy / 400)
    + Math.floor((153 * sm + 2) / 5) + day - 1 - 719_468;
  const ms = (((days * 24 + hour) * 60 + minute) * 60 + second) * 1000 + millis;
  return ms > 0 && ms <= MAX_SAFE_JS_INTEGER ? ms : undefined;
}

function readLabel(obj: Record<string, unknown>, key: string): string | undefined {
  const value = obj[key];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : Array.from(trimmed).slice(0, MAX_LABEL_CHARS).join("");
}

function parseBucketValue(raw: unknown): QuotaBucket | undefined {
  if (!isPlainObject(raw)) return undefined;
  const remaining = raw.remaining_fraction;
  if (typeof remaining !== "number" || !Number.isFinite(remaining)) return undefined;
  const rawWindow = readLabel(raw, "window");
  const window: QuotaWindow = rawWindow === "5h" ? "five_hour" : rawWindow === "weekly" ? "weekly" : "other";
  const id = readLabel(raw, "id") ?? rawWindow;
  if (!id) return undefined;
  const resetAtMs = typeof raw.reset_time === "string" ? parseStrictUtcMs(raw.reset_time) : undefined;
  return { id, window, remainingFraction: normalizeFraction(remaining), ...(resetAtMs !== undefined ? { resetAtMs } : {}) };
}

function parseRawQuotaGroups(rawGroups: unknown[]): QuotaGroup[] {
  const groups: QuotaGroup[] = [];
  for (const rawGroup of rawGroups) {
    if (!isPlainObject(rawGroup) || !Array.isArray(rawGroup.buckets)) continue;
    const seen = new Set<string>();
    const buckets: QuotaBucket[] = [];
    for (const rawBucket of rawGroup.buckets) {
      const bucket = parseBucketValue(rawBucket);
      if (bucket && !seen.has(bucket.id)) {
        seen.add(bucket.id);
        buckets.push(bucket);
      }
    }
    if (buckets.length === 0) continue;
    const name = readLabel(rawGroup, "name") ?? "Other";
    const family = [name, ...buckets.map(b => b.id)].map(classifyModelFamily).find(f => f !== "other") ?? "other";
    groups.push({ family, name, buckets });
  }
  return groups;
}

export function parseAntigravityUsageOutput(
  stdout: string,
  source: QuotaSource,
): AbiResponse<{ groups: QuotaGroup[] }> {
  const notUsage = () => errEnvelope<{ groups: QuotaGroup[] }>("not_usage", "output is not a valid usage JSON response");
  if (source !== "agy_usage_json" && source !== "agy_print_usage") return notUsage();
  let output: unknown;
  try { output = JSON.parse(stdout.trim()); } catch { return notUsage(); }
  if (!isPlainObject(output)) return notUsage();
  if ("num_turns" in output) {
    const turns = output.num_turns;
    if (typeof turns !== "number" || !Number.isInteger(turns) || turns < 0) return notUsage();
    if (turns > 0) return errEnvelope("model_turn", "output came from a model turn rather than a usage command");
  } else if (source !== "agy_usage_json") {
    return notUsage();
  }
  const command = output.command;
  if (output.status !== "SUCCESS" || !isPlainObject(command) || command.name !== "usage") return notUsage();
  const data = command.data;
  if (!isPlainObject(data) || !Array.isArray(data.groups)) return notUsage();
  const groups = parseRawQuotaGroups(data.groups);
  return groups.length === 0
    ? errEnvelope("no_buckets", "usage response contained no readable quota buckets")
    : okEnvelope({ groups });
}

export function classifyAntigravityUsageFailure(stdout: string, stderr: string): QuotaStatus {
  const text = `${stderr}\n${stdout}`.toLowerCase().replaceAll("proxy authentication", "");
  if (NOT_ELIGIBLE_MARKERS.some(m => text.includes(m))) return "not_eligible";
  if (NEEDS_LOGIN_MARKERS.some(m => text.includes(m))) return "needs_login";
  return "error";
}
