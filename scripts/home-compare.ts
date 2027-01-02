#!/usr/bin/env bun
import { Database } from "bun:sqlite";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  diffOrderedValues,
  fromPlainJson,
  joinPtr,
  parseOrderedJson,
  pushDiff,
  sha256Hex,
  type HomeDiffEntry,
  type HomeDiffKind,
  type HomeDiffSection,
  type OrderedJsonValue,
} from "./lib/home-compare-json";

export type { HomeDiffEntry, HomeDiffKind, HomeDiffSection };

export type GenerationSnapshot =
  | { readonly kind: "absent" }
  | { readonly kind: "ready"; readonly value: number }
  | { readonly kind: "unavailable"; readonly reason: "busy" | "database" };

export interface HomeCompareOptions {
  readonly normalizeConfigPorts?: boolean;
  readonly allowExtraVolatileFiles?: readonly string[];
}

export interface HomeCompareReport {
  readonly ok: boolean;
  readonly leftHome: string;
  readonly rightHome: string;
  readonly allowlistedNormalizers: readonly string[];
  readonly ignoredVolatileFiles: readonly string[];
  readonly summary: {
    readonly configOk: boolean;
    readonly generationOk: boolean;
    readonly usageOk: boolean;
    readonly stateOk: boolean;
    readonly diffCount: number;
  };
  readonly generation: {
    readonly left: GenerationSnapshot;
    readonly right: GenerationSnapshot;
  };
  readonly usageRows: {
    readonly leftCount: number;
    readonly rightCount: number;
  };
  readonly diffs: readonly HomeDiffEntry[];
}

export const DEFAULT_ALLOWLISTED_NORMALIZERS = [
  "usage.timestamp",
  "usage.duration_ms",
  "usage.request_id",
  "state.manifest.home_id",
  "state.manifest.engine",
  "state.manifest.timestamp",
  "state.runtime_port.port",
  "state.runtime_port.pid",
  "state.runtime_port.engine",
  "state.runtime_port.serving_generation",
  "state.runtime_port.command",
  "state.runtime_port.timestamp",
  "state.runtime_port.secret",
  "state.ephemeral_secret_file",
  "state.volatile_lock_file",
] as const;

export const CONFIG_PORT_NORMALIZER = "config.loopback_port";

const DEDICATED_FILES = new Set(["config.json", "config-mutation.sqlite", "usage.jsonl"]);
const VOLATILE_EXACT_FILES = new Set([
  "ocx-host.lock",
  "config-mutation.sqlite-wal",
  "config-mutation.sqlite-shm",
  "config-mutation.sqlite-journal",
  "home-lease.sqlite",
  "home-lease.sqlite-wal",
  "home-lease.sqlite-shm",
  "home-lease.json",
  "spend-ledger-owner.sqlite",
  "spend-ledger-owner.sqlite-wal",
  "spend-ledger-owner.sqlite-shm",
  "owned-processes.json",
]);
const EPHEMERAL_SECRET_FILES = new Set([
  "admin-api-token",
  "attestation-secret",
  "service-api-token",
  "service-api-token.prev",
  "video-handle-key",
  "codex-installation-secret",
  "spend-ledger.salt",
  "thought-signature-replay.salt",
]);
const USAGE_DURATION_KEYS = new Set(["durationMs", "firstOutputMs", "genStartMs", "lastOutputMs"]);
const USAGE_ID_KEYS = new Set(["requestId", "logicalRequestId", "conversationId"]);
const USAGE_NONNEG_NUM_KEYS = [
  "totalTokens",
  "cachedInputTokens",
  "cacheReadInputTokens",
  "cacheCreationInputTokens",
  "cacheCreation1hInputTokens",
  "reasoningOutputTokens",
  "contextTotalTokens",
] as const;
const MANIFEST_TS_KEYS = new Set(["updatedAt", "writtenAt", "createdAt"]);
const RUNTIME_PORT_TS_KEYS = new Set(["startTime", "startedAt", "updatedAt", "timestamp"]);
const RUNTIME_PORT_SECRET_KEYS = new Set(["attestationSecret", "token", "secret", "nonce", "sessionToken"]);

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isNonNegFinite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

type PathEntryStatus =
  | { readonly kind: "absent" }
  | { readonly kind: "file" }
  | { readonly kind: "symlink" | "directory" | "other" }
  | { readonly kind: "error"; readonly message: string };

function inspectPathEntry(filePath: string): PathEntryStatus {
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink()) return { kind: "symlink" };
    if (st.isFile()) return { kind: "file" };
    if (st.isDirectory()) return { kind: "directory" };
    return { kind: "other" };
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : "";
    if (code === "ENOENT") return { kind: "absent" };
    return { kind: "error", message: error instanceof Error ? error.message : String(error) };
  }
}

function isVolatileStateFile(rel: string, extra: ReadonlySet<string>): boolean {
  return VOLATILE_EXACT_FILES.has(rel) || extra.has(rel) || rel.endsWith(".pid") || /^owned-processes-[^/]+\.json$/.test(rel);
}

function readJsonFile(
  filePath: string,
  section: HomeDiffSection,
  relFile: string,
  side: "left" | "right",
  ordered: boolean,
  diffs: HomeDiffEntry[],
): unknown {
  try {
    const raw = readFileSync(filePath, "utf8");
    return ordered ? parseOrderedJson(raw) : JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch (error) {
    pushDiff(diffs, section, relFile, "/", "parse_error", `Failed to read/parse ${side} ${relFile}: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

export function observeHomeGeneration(homeDir: string): GenerationSnapshot {
  const dbPath = join(homeDir, "config-mutation.sqlite");
  const entry = inspectPathEntry(dbPath);
  if (entry.kind === "absent") return { kind: "absent" };
  if (entry.kind !== "file") return { kind: "unavailable", reason: "database" };
  let db: Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true });
    const schema = db.query<{ schema_version: unknown }, []>("PRAGMA schema_version").get();
    if (!schema || !Number.isSafeInteger(schema.schema_version)) return { kind: "unavailable", reason: "database" };
    const row = db.query<{ value: unknown }, []>("SELECT value FROM config_generation WHERE singleton = 1").get();
    if (!row || !Number.isSafeInteger(row.value) || Number(row.value) < 0) return { kind: "unavailable", reason: "database" };
    return { kind: "ready", value: Number(row.value) };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { kind: "unavailable", reason: /SQLITE_BUSY|SQLITE_LOCKED|database (?:is|table is) locked/i.test(msg) ? "busy" : "database" };
  } finally {
    try { db?.close(); } catch { /* read-only handle already closed */ }
  }
}

function checkDedicatedPair(
  section: HomeDiffSection,
  rel: string,
  leftPath: string,
  rightPath: string,
  diffs: HomeDiffEntry[],
): "both_file" | "both_absent" | "failed" {
  const [ls, rs] = [inspectPathEntry(leftPath), inspectPathEntry(rightPath)];
  if (ls.kind === "absent" && rs.kind === "absent") return "both_absent";
  if (ls.kind === "error" || rs.kind === "error") {
    pushDiff(diffs, section, rel, "/", "parse_error", `${rel} stat error`, ls.kind === "error" ? ls.message : ls.kind, rs.kind === "error" ? rs.message : rs.kind);
    return "failed";
  }
  if ((ls.kind !== "file" && ls.kind !== "absent") || (rs.kind !== "file" && rs.kind !== "absent")) {
    pushDiff(diffs, section, rel, "/", "file_type_mismatch", `${rel} must be a regular file (${ls.kind} vs ${rs.kind})`, ls.kind, rs.kind);
    return "failed";
  }
  if (ls.kind !== rs.kind) {
    pushDiff(diffs, section, rel, "/", ls.kind === "file" ? "missing_file" : "extra_file", `${rel} present on only one side`);
    return "failed";
  }
  return "both_file";
}

function compareConfigFile(leftHome: string, rightHome: string, normalizeConfigPorts: boolean, diffs: HomeDiffEntry[]): void {
  const rel = "config.json";
  const [leftPath, rightPath] = [join(leftHome, rel), join(rightHome, rel)];
  if (checkDedicatedPair("config", rel, leftPath, rightPath, diffs) !== "both_file") return;
  const leftVal = readJsonFile(leftPath, "config", rel, "left", true, diffs) as OrderedJsonValue | undefined;
  const rightVal = readJsonFile(rightPath, "config", rel, "right", true, diffs) as OrderedJsonValue | undefined;
  if (leftVal === undefined || rightVal === undefined) return;
  diffOrderedValues("config", rel, "", leftVal, rightVal, diffs, { checkKeyOrder: true, normalizeConfigPorts, sensitive: false });
}

function compareGeneration(leftHome: string, rightHome: string, diffs: HomeDiffEntry[]): { left: GenerationSnapshot; right: GenerationSnapshot } {
  const [leftPath, rightPath] = [join(leftHome, "config-mutation.sqlite"), join(rightHome, "config-mutation.sqlite")];
  const [ls, rs] = [inspectPathEntry(leftPath), inspectPathEntry(rightPath)];
  if ((ls.kind !== "file" && ls.kind !== "absent") || (rs.kind !== "file" && rs.kind !== "absent")) {
    pushDiff(diffs, "generation", "config-mutation.sqlite", "/", "file_type_mismatch", `config-mutation.sqlite must be a regular file (${ls.kind} vs ${rs.kind})`, ls.kind, rs.kind);
    return { left: { kind: "unavailable", reason: "database" }, right: { kind: "unavailable", reason: "database" } };
  }
  const [left, right] = [observeHomeGeneration(leftHome), observeHomeGeneration(rightHome)];
  const mismatch = left.kind === "unavailable" || right.kind === "unavailable"
    || left.kind !== right.kind
    || (left.kind === "ready" && right.kind === "ready" && left.value !== right.value);
  if (mismatch) {
    pushDiff(diffs, "generation", "config-mutation.sqlite", "/config_generation", "generation_mismatch", "config-mutation.sqlite generation differs or is unavailable", left, right);
  }
  return { left, right };
}

function validateUsageBlock(usage: unknown, ptr: string, side: "left" | "right", diffs: HomeDiffEntry[]): boolean {
  if (!isPlainObject(usage)) {
    pushDiff(diffs, "usage", "usage.jsonl", ptr, "usage_schema_error", `${side} usage must be an object`);
    return false;
  }
  if (!isNonNegFinite(usage.inputTokens) || !isNonNegFinite(usage.outputTokens)) {
    pushDiff(diffs, "usage", "usage.jsonl", ptr, "usage_schema_error", `${side} usage requires non-negative finite inputTokens and outputTokens`);
    return false;
  }
  for (const key of USAGE_NONNEG_NUM_KEYS) {
    if (key in usage && !isNonNegFinite(usage[key])) {
      pushDiff(diffs, "usage", "usage.jsonl", joinPtr(ptr, key), "usage_schema_error", `${side} usage.${key} must be a non-negative finite number`);
      return false;
    }
  }
  if ("providerCredits" in usage && (typeof usage.providerCredits !== "number" || !Number.isFinite(usage.providerCredits))) {
    pushDiff(diffs, "usage", "usage.jsonl", joinPtr(ptr, "providerCredits"), "usage_schema_error", `${side} usage.providerCredits must be a finite number`);
    return false;
  }
  if ("providerCost" in usage) {
    if (!isPlainObject(usage.providerCost) || ("amountUsd" in usage.providerCost && !isNonNegFinite(usage.providerCost.amountUsd))) {
      pushDiff(diffs, "usage", "usage.jsonl", joinPtr(ptr, "providerCost"), "usage_schema_error", `${side} usage.providerCost must be an object with non-negative finite amountUsd`);
      return false;
    }
  }
  return true;
}

function validateSpendBlock(spend: unknown, ptr: string, side: "left" | "right", diffs: HomeDiffEntry[]): boolean {
  if (!isPlainObject(spend)) {
    pushDiff(diffs, "usage", "usage.jsonl", ptr, "usage_schema_error", `${side} spend must be an object`);
    return false;
  }
  for (const key of ["sends", "settled", "unresolved"] as const) {
    const v = spend[key];
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0) {
      pushDiff(diffs, "usage", "usage.jsonl", joinPtr(ptr, key), "usage_schema_error", `${side} spend.${key} must be a non-negative integer`);
      return false;
    }
  }
  return true;
}

function normalizeUsageAttempt(attempt: unknown, rowIdx: number, attemptIdx: number, side: "left" | "right", diffs: HomeDiffEntry[]): Record<string, unknown> | null {
  const ptr = `/rows/${rowIdx}/attempts/${attemptIdx}`;
  if (!isPlainObject(attempt)) {
    pushDiff(diffs, "usage", "usage.jsonl", ptr, "usage_schema_error", `${side} attempt must be a JSON object`);
    return null;
  }
  if ("totalTokens" in attempt && !isNonNegFinite(attempt.totalTokens)) {
    pushDiff(diffs, "usage", "usage.jsonl", joinPtr(ptr, "totalTokens"), "usage_schema_error", `${side} attempt.totalTokens must be a non-negative finite number`);
    return null;
  }
  if ("usage" in attempt && !validateUsageBlock(attempt.usage, joinPtr(ptr, "usage"), side, diffs)) return null;
  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(attempt)) {
    if (USAGE_DURATION_KEYS.has(key)) {
      if (!isNonNegFinite(value)) {
        pushDiff(diffs, "usage", "usage.jsonl", joinPtr(ptr, key), "usage_schema_error", `${side} attempt.${key} must be a non-negative finite number`);
        return null;
      }
      normalized[key] = "<volatile:duration_ms>";
    } else {
      normalized[key] = value;
    }
  }
  return normalized;
}

function normalizeUsageRow(
  rawLine: string,
  rowIdx: number,
  side: "left" | "right",
  mapId: (field: string, original: string) => string,
  diffs: HomeDiffEntry[],
): Record<string, unknown> | null {
  let parsed: unknown;
  try { parsed = JSON.parse(rawLine); } catch (error) {
    pushDiff(diffs, "usage", "usage.jsonl", `/rows/${rowIdx}`, "usage_schema_error", `${side} line ${rowIdx + 1} invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
  if (!isPlainObject(parsed)) {
    pushDiff(diffs, "usage", "usage.jsonl", `/rows/${rowIdx}`, "usage_schema_error", `${side} line ${rowIdx + 1} must be an object`);
    return null;
  }
  if (typeof parsed.timestamp !== "number" || !Number.isFinite(parsed.timestamp) || parsed.timestamp <= 0) {
    pushDiff(diffs, "usage", "usage.jsonl", `/rows/${rowIdx}/timestamp`, "usage_schema_error", `${side} line ${rowIdx + 1} requires numeric Unix-ms timestamp`);
    return null;
  }
  if (typeof parsed.provider !== "string" || !parsed.provider || typeof parsed.model !== "string" || !parsed.model) {
    pushDiff(diffs, "usage", "usage.jsonl", `/rows/${rowIdx}`, "usage_schema_error", `${side} line ${rowIdx + 1} requires provider and model strings`);
    return null;
  }
  if (typeof parsed.status !== "number" || !Number.isInteger(parsed.status) || parsed.status < 100 || parsed.status > 599) {
    pushDiff(diffs, "usage", "usage.jsonl", `/rows/${rowIdx}/status`, "usage_schema_error", `${side} line ${rowIdx + 1} requires integer status 100..599`);
    return null;
  }
  if ("totalTokens" in parsed && !isNonNegFinite(parsed.totalTokens)) {
    pushDiff(diffs, "usage", "usage.jsonl", `/rows/${rowIdx}/totalTokens`, "usage_schema_error", `${side} totalTokens must be a non-negative finite number`);
    return null;
  }
  if ("usage" in parsed && !validateUsageBlock(parsed.usage, `/rows/${rowIdx}/usage`, side, diffs)) return null;
  if ("spend" in parsed && !validateSpendBlock(parsed.spend, `/rows/${rowIdx}/spend`, side, diffs)) return null;

  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (key === "timestamp") {
      normalized[key] = "<volatile:timestamp_ms>";
    } else if (USAGE_DURATION_KEYS.has(key)) {
      if (!isNonNegFinite(value)) {
        pushDiff(diffs, "usage", "usage.jsonl", `/rows/${rowIdx}/${key}`, "usage_schema_error", `${side} ${key} must be a non-negative finite number`);
        return null;
      }
      normalized[key] = "<volatile:duration_ms>";
    } else if (USAGE_ID_KEYS.has(key)) {
      if (typeof value !== "string" || value.trim().length === 0) {
        pushDiff(diffs, "usage", "usage.jsonl", `/rows/${rowIdx}/${key}`, "usage_schema_error", `${side} ${key} must be a non-empty string`);
        return null;
      }
      normalized[key] = mapId(key, value);
    } else if (key === "attempts") {
      if (!Array.isArray(value)) {
        pushDiff(diffs, "usage", "usage.jsonl", `/rows/${rowIdx}/attempts`, "usage_schema_error", `${side} attempts must be an array`);
        return null;
      }
      const normAttempts: Record<string, unknown>[] = [];
      for (let a = 0; a < value.length; a += 1) {
        const norm = normalizeUsageAttempt(value[a], rowIdx, a, side, diffs);
        if (norm === null) return null;
        normAttempts.push(norm);
      }
      normalized[key] = normAttempts;
    } else {
      normalized[key] = value;
    }
  }
  return normalized;
}

function readUsageRows(filePath: string, side: "left" | "right", diffs: HomeDiffEntry[]): Array<Record<string, unknown> | null> {
  let raw: string;
  try { raw = readFileSync(filePath, "utf8"); } catch (error) {
    pushDiff(diffs, "usage", "usage.jsonl", "/", "parse_error", `Failed to read ${side} usage.jsonl: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
  const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const idMaps = new Map<string, Map<string, string>>();
  const mapId = (field: string, original: string): string => {
    let m = idMaps.get(field);
    if (!m) { m = new Map(); idMaps.set(field, m); }
    let tok = m.get(original);
    if (!tok) { tok = `<volatile:${field}#${m.size + 1}>`; m.set(original, tok); }
    return tok;
  };
  return lines.map((line, i) => normalizeUsageRow(line, i, side, mapId, diffs));
}

function compareUsageLog(leftHome: string, rightHome: string, diffs: HomeDiffEntry[]): { leftCount: number; rightCount: number } {
  const [leftPath, rightPath] = [join(leftHome, "usage.jsonl"), join(rightHome, "usage.jsonl")];
  const pair = checkDedicatedPair("usage", "usage.jsonl", leftPath, rightPath, diffs);
  if (pair !== "both_file") return { leftCount: 0, rightCount: 0 };
  const [leftRows, rightRows] = [readUsageRows(leftPath, "left", diffs), readUsageRows(rightPath, "right", diffs)];
  if (leftRows.length !== rightRows.length) {
    pushDiff(diffs, "usage", "usage.jsonl", "/rows", "usage_row_count_mismatch", `usage.jsonl row count mismatch: ${leftRows.length} vs ${rightRows.length}`, leftRows.length, rightRows.length);
  }
  const count = Math.min(leftRows.length, rightRows.length);
  for (let i = 0; i < count; i += 1) {
    const [lr, rr] = [leftRows[i], rightRows[i]];
    if (lr === null || rr === null || lr === undefined || rr === undefined) continue;
    diffOrderedValues("usage", "usage.jsonl", `/rows/${i}`, fromPlainJson(lr), fromPlainJson(rr), diffs, { checkKeyOrder: false, normalizeConfigPorts: false, sensitive: false });
  }
  return { leftCount: leftRows.length, rightCount: rightRows.length };
}

function normalizeStateManifest(value: unknown, side: "left" | "right", diffs: HomeDiffEntry[]): unknown {
  if (!isPlainObject(value)) {
    pushDiff(diffs, "state", "state-manifest.json", "/", "redacted_state_mismatch", `${side} state-manifest.json must be an object`);
    return null;
  }
  const copy: Record<string, unknown> = { ...value };
  if (typeof copy.homeId === "string" && copy.homeId.length > 0) copy.homeId = "<volatile:home_id>";
  for (const key of MANIFEST_TS_KEYS) {
    if (key in copy && (typeof copy[key] === "string" || typeof copy[key] === "number")) copy[key] = "<volatile:timestamp>";
  }
  if (isPlainObject(copy.writtenBy)) {
    const wb: Record<string, unknown> = { ...copy.writtenBy };
    if (typeof wb.engine === "string" && wb.engine.length > 0) wb.engine = "<volatile:engine>";
    copy.writtenBy = wb;
  }
  return copy;
}

function normalizeRuntimePort(value: unknown, side: "left" | "right", diffs: HomeDiffEntry[]): unknown {
  if (!isPlainObject(value)) {
    pushDiff(diffs, "state", "runtime-port.json", "/", "redacted_state_mismatch", `${side} runtime-port.json must be an object`);
    return null;
  }
  const copy: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    if (key === "port" || key === "siblingOfPort") {
      if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 65535) {
        pushDiff(diffs, "state", "runtime-port.json", `/${key}`, "redacted_state_mismatch", `${side} runtime-port.json ${key} must be 1..65535`);
        return null;
      }
      copy[key] = "<volatile:port>";
    } else if (key === "pid") {
      if (typeof v !== "number" || !Number.isInteger(v) || v <= 0) {
        pushDiff(diffs, "state", "runtime-port.json", "/pid", "redacted_state_mismatch", `${side} runtime-port.json pid must be positive integer`);
        return null;
      }
      copy[key] = "<volatile:pid>";
    } else if (key === "engine" || key === "servingGeneration") {
      if (typeof v !== "string" || v.trim().length === 0) {
        pushDiff(diffs, "state", "runtime-port.json", `/${key}`, "redacted_state_mismatch", `${side} runtime-port.json ${key} must be non-empty string`);
        return null;
      }
      copy[key] = `<volatile:${key}>`;
    } else if (key === "command") {
      if (!Array.isArray(v) || !v.every((item) => typeof item === "string")) {
        pushDiff(diffs, "state", "runtime-port.json", "/command", "redacted_state_mismatch", `${side} runtime-port.json command must be string[]`);
        return null;
      }
      copy[key] = "<volatile:command>";
    } else if (key === "clientStopOwner" && isPlainObject(v)) {
      copy[key] = { ...v, ...(typeof v.nonce === "string" ? { nonce: "<redacted:secret>" } : {}), ...(typeof v.pid === "number" ? { pid: "<volatile:pid>" } : {}), ...(typeof v.startTime === "string" ? { startTime: "<volatile:timestamp>" } : {}) };
    } else if (RUNTIME_PORT_TS_KEYS.has(key)) {
      if (typeof v !== "number" && typeof v !== "string") {
        pushDiff(diffs, "state", "runtime-port.json", `/${key}`, "redacted_state_mismatch", `${side} runtime-port.json ${key} must be a timestamp`);
        return null;
      }
      copy[key] = "<volatile:timestamp>";
    } else if (RUNTIME_PORT_SECRET_KEYS.has(key)) {
      if (typeof v !== "string" || v.trim().length === 0) {
        pushDiff(diffs, "state", "runtime-port.json", `/${key}`, "redacted_state_mismatch", `${side} runtime-port.json ${key} must be non-empty`);
        return null;
      }
      copy[key] = "<redacted:secret>";
    } else {
      copy[key] = v;
    }
  }
  return copy;
}

function collectHomeFiles(rootDir: string, relPrefix = ""): Map<string, "file" | "symlink" | "other"> {
  const files = new Map<string, "file" | "symlink" | "other">();
  if (!existsSync(rootDir)) return files;
  const dir = relPrefix ? join(rootDir, ...relPrefix.split("/")) : rootDir;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const stat = lstatSync(join(dir, entry.name));
    if (stat.isSymbolicLink()) files.set(rel, "symlink");
    else if (stat.isDirectory()) for (const [k, v] of collectHomeFiles(rootDir, rel)) files.set(k, v);
    else if (stat.isFile()) files.set(rel, "file");
    else files.set(rel, "other");
  }
  return files;
}

function isNonEmptySecretBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength === 0) return false;
  return !bytes.every((b) => b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d);
}

function compareSingleStateFile(rel: string, leftPath: string, rightPath: string, diffs: HomeDiffEntry[]): void {
  if (EPHEMERAL_SECRET_FILES.has(rel)) {
    let lBytes: Buffer;
    let rBytes: Buffer;
    try { lBytes = readFileSync(leftPath); } catch (e) { pushDiff(diffs, "state", rel, "/", "redacted_state_mismatch", `Failed to read left ${rel}: ${e instanceof Error ? e.message : String(e)}`); return; }
    try { rBytes = readFileSync(rightPath); } catch (e) { pushDiff(diffs, "state", rel, "/", "redacted_state_mismatch", `Failed to read right ${rel}: ${e instanceof Error ? e.message : String(e)}`); return; }
    if (!isNonEmptySecretBytes(lBytes) || !isNonEmptySecretBytes(rBytes)) {
      pushDiff(diffs, "state", rel, "/", "redacted_state_mismatch", `Redacted secret file ${rel} must be non-empty on both sides`, isNonEmptySecretBytes(lBytes) ? "<redacted:present>" : "<empty>", isNonEmptySecretBytes(rBytes) ? "<redacted:present>" : "<empty>");
    }
    return;
  }
  if (rel === "state-manifest.json" || rel === "runtime-port.json") {
    const [lVal, rVal] = [readJsonFile(leftPath, "state", rel, "left", false, diffs), readJsonFile(rightPath, "state", rel, "right", false, diffs)];
    if (lVal === undefined || rVal === undefined) return;
    const norm = rel === "state-manifest.json" ? normalizeStateManifest : normalizeRuntimePort;
    const [nl, nr] = [norm(lVal, "left", diffs), norm(rVal, "right", diffs)];
    if (nl !== null && nr !== null) diffOrderedValues("state", rel, "", fromPlainJson(nl), fromPlainJson(nr), diffs, { checkKeyOrder: false, normalizeConfigPorts: false, sensitive: false });
    return;
  }
  if (rel.endsWith(".json")) {
    const [lVal, rVal] = [readJsonFile(leftPath, "state", rel, "left", false, diffs), readJsonFile(rightPath, "state", rel, "right", false, diffs)];
    if (lVal !== undefined && rVal !== undefined) diffOrderedValues("state", rel, "", fromPlainJson(lVal), fromPlainJson(rVal), diffs, { checkKeyOrder: false, normalizeConfigPorts: false, sensitive: false });
    return;
  }
  let lBytes: Buffer;
  let rBytes: Buffer;
  try { lBytes = readFileSync(leftPath); } catch (e) { pushDiff(diffs, "state", rel, "/", "parse_error", `Failed to read left ${rel}: ${e instanceof Error ? e.message : String(e)}`); return; }
  try { rBytes = readFileSync(rightPath); } catch (e) { pushDiff(diffs, "state", rel, "/", "parse_error", `Failed to read right ${rel}: ${e instanceof Error ? e.message : String(e)}`); return; }
  const [lHash, rHash] = [sha256Hex(lBytes), sha256Hex(rBytes)];
  if (lHash !== rHash) {
    pushDiff(diffs, "state", rel, "/", "value_mismatch", `State file ${rel} digest mismatch`, `sha256:${lHash} (${lBytes.byteLength} bytes)`, `sha256:${rHash} (${rBytes.byteLength} bytes)`);
  }
}

function compareStateFiles(leftHome: string, rightHome: string, extraAllowed: ReadonlySet<string>, diffs: HomeDiffEntry[]): string[] {
  const [leftFiles, rightFiles] = [collectHomeFiles(leftHome), collectHomeFiles(rightHome)];
  const allPaths = [...new Set([...leftFiles.keys(), ...rightFiles.keys()])].sort();
  const ignoredVolatileFiles: string[] = [];
  for (const rel of allPaths) {
    if (DEDICATED_FILES.has(rel)) continue;
    if (isVolatileStateFile(rel, extraAllowed)) { ignoredVolatileFiles.push(rel); continue; }
    const [lk, rk] = [leftFiles.get(rel), rightFiles.get(rel)];
    if (lk === undefined || rk === undefined) {
      pushDiff(diffs, "state", rel, "/", lk === undefined ? "extra_file" : "missing_file", `State file ${rel} present on only one side`);
      continue;
    }
    if (lk !== "file" || rk !== "file") {
      pushDiff(diffs, "state", rel, "/", "file_type_mismatch", `State entry ${rel} must be a regular file (${lk} vs ${rk})`, lk, rk);
      continue;
    }
    compareSingleStateFile(rel, join(leftHome, ...rel.split("/")), join(rightHome, ...rel.split("/")), diffs);
  }
  return ignoredVolatileFiles;
}

export function compareHomes(leftHomeRaw: string, rightHomeRaw: string, options: HomeCompareOptions = {}): HomeCompareReport {
  const [leftHome, rightHome] = [resolve(leftHomeRaw), resolve(rightHomeRaw)];
  if (!existsSync(leftHome) || !statSync(leftHome).isDirectory()) throw new Error(`Left OPENCODEX_HOME is not a directory: ${leftHome}`);
  if (!existsSync(rightHome) || !statSync(rightHome).isDirectory()) throw new Error(`Right OPENCODEX_HOME is not a directory: ${rightHome}`);

  const normalizeConfigPorts = options.normalizeConfigPorts === true;
  const allowlistedNormalizers = [...DEFAULT_ALLOWLISTED_NORMALIZERS, ...(normalizeConfigPorts ? [CONFIG_PORT_NORMALIZER] : [])];
  const diffs: HomeDiffEntry[] = [];
  compareConfigFile(leftHome, rightHome, normalizeConfigPorts, diffs);
  const generation = compareGeneration(leftHome, rightHome, diffs);
  const usageRows = compareUsageLog(leftHome, rightHome, diffs);
  const ignoredVolatileFiles = compareStateFiles(leftHome, rightHome, new Set(options.allowExtraVolatileFiles ?? []), diffs);

  return {
    ok: diffs.length === 0,
    leftHome,
    rightHome,
    allowlistedNormalizers,
    ignoredVolatileFiles,
    summary: {
      configOk: !diffs.some((d) => d.section === "config"),
      generationOk: !diffs.some((d) => d.section === "generation"),
      usageOk: !diffs.some((d) => d.section === "usage"),
      stateOk: !diffs.some((d) => d.section === "state"),
      diffCount: diffs.length,
    },
    generation,
    usageRows,
    diffs,
  };
}

function parseCliArgs(argv: readonly string[]): { leftHome: string; rightHome: string; json: boolean; normalizeConfigPorts: boolean } {
  let json = false;
  let normalizeConfigPorts = false;
  const positional: string[] = [];
  for (const arg of argv) {
    if (arg === "--json") json = true;
    else if (arg === "--normalize-config-ports") normalizeConfigPorts = true;
    else if (arg.startsWith("-")) throw new Error(`Unknown option: ${arg}`);
    else positional.push(arg);
  }
  if (positional.length !== 2) {
    throw new Error("Usage: bun scripts/home-compare.ts <left-home> <right-home> [--json] [--normalize-config-ports]");
  }
  return { leftHome: positional[0]!, rightHome: positional[1]!, json, normalizeConfigPorts };
}

if (import.meta.main) {
  try {
    const cli = parseCliArgs(process.argv.slice(2));
    const report = compareHomes(cli.leftHome, cli.rightHome, { normalizeConfigPorts: cli.normalizeConfigPorts });
    if (cli.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`home-compare: ${report.ok ? "PASS" : "FAIL"} (diffs=${report.summary.diffCount}, usageRows=${report.usageRows.leftCount}/${report.usageRows.rightCount}, ignoredVolatile=${report.ignoredVolatileFiles.length})`);
      for (const d of report.diffs) console.log(`- [${d.section}] ${d.file}${d.path} (${d.kind}): ${d.message}`);
    }
    process.exit(report.ok ? 0 : 1);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }
}
