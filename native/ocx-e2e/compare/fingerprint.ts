import { createHash } from "node:crypto";
import type { JsonValue } from "../schema";
import { isTimingToken } from "./allowlist";
import type { Difference, Observation } from "./diff";

/**
 * - order: the same keys in another order.
 * - number, escape: the same value in another spelling, such as 42.0 and 42.
 * - missing, extra: only TypeScript has it, only Rust has it.
 * - timing: a clock value or duration that the run cannot explain, or another order of bytes and checkpoints.
 * - value: anything else.
 */
export type DiffClass = "order" | "number" | "escape" | "missing" | "extra" | "value" | "timing";

/** The text a side had on the wire, as far as the view still shows it. */
function wireText(side: Observation, escaped: boolean): string {
  if (side.type === "absent") return "";
  const spelled = spelling(side.value);
  if (spelled) return spelled.text;
  return typeof side.value === "string" && !escaped ? side.value : JSON.stringify(side.value);
}

function parsesAs(type: "number" | "string", text: string): boolean {
  try {
    return typeof JSON.parse(text) === type;
  } catch {
    return false;
  }
}

/** null also for a marker with other content. Somebody can write one into a ledger, but no output contains it. */
function spelling(value: JsonValue): { kind: "number" | "escape"; text: string } | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const { $number: number, $string: string } = value;
  if (typeof number === "string" && parsesAs("number", number)) return { kind: "number", text: number };
  if (typeof string === "string" && parsesAs("string", string)) return { kind: "escape", text: string };
  return null;
}

/** A decimal number without its spelling: sign, digits and exponent. JSON.parse would round large ones. */
function exactNumber(text: string): string {
  const [, sign = "", whole = "", fraction = "", exponent = "0"] = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(text) ?? [];
  const digits = (whole + fraction).replace(/^0+/, "");
  const trimmed = digits.replace(/0+$/, "");
  return trimmed === "" ? "0" : sign + trimmed + "e" + (BigInt(exponent) - BigInt(fraction.length) + BigInt(digits.length - trimmed.length));
}

/** The kind of spelling when both sides mean the same, otherwise null. */
export function sameMeaning(ts: JsonValue, rust: JsonValue): "number" | "escape" | null {
  const [left, right] = [spelling(ts), spelling(rust)];
  if (!left && !right) return null;
  const isKind = (value: JsonValue, spelled: ReturnType<typeof spelling>, kind: "number" | "escape") =>
    spelled ? spelled.kind === kind : typeof value === (kind === "number" ? "number" : "string");
  if (isKind(ts, left, "number") && isKind(rust, right, "number")) {
    return exactNumber(left?.text ?? String(ts)) === exactNumber(right?.text ?? String(rust)) ? "number" : null;
  }
  if (isKind(ts, left, "escape") && isKind(rust, right, "escape")) {
    return (left ? JSON.parse(left.text) : ts) === (right ? JSON.parse(right.text) : rust) ? "escape" : null;
  }
  return null;
}

export function classify({ pointer, a: ts, b: rust, isOrder }: Difference): DiffClass {
  if (isOrder) return "order";
  if (/^\/(?:timeline|client\/[^/]+\/progress)\//.test(pointer)) return "timing";
  if (rust.type === "absent") return "missing";
  if (ts.type === "absent") return "extra";
  if (isTimingToken(ts.value) || isTimingToken(rust.value)) return "timing";
  return sameMeaning(ts.value, rust.value) ?? "value";
}

/** The point of a request at which a difference shows. */
function stageOf(pointer: string): string {
  const [top = "", second = "", third = ""] = pointer.split("/").slice(1);
  if (top === "client") return "down.events";
  if (top === "upstream") return "up.request";
  if (top === "management") return second === "logs" || second === "usageTotals" ? "usage.row" : "end.settle";
  if (top === "dashboard") return "state.diff";
  if (top !== "state") return "run";
  if (third === "values" && pointer.includes("usage.jsonl")) return "usage.row";
  return third === "processes" || third === "listening" || third === "sockets" ? "end.settle" : "state.diff";
}

/**
 * stage|piece|firstDiffByte|lenDelta|diffClass, for example up.request|/upstream/p1/0/body/temperature|2|-2|number.
 * It names the kind of difference and is the same in every run. Side a of the difference is TypeScript. The length counts UTF-8 bytes, Rust minus TypeScript.
 * It does not contain the values, so a ledger entry is found by its place and patterns and not by this.
 */
export function fingerprint(difference: Difference): string {
  const { pointer, a: ts, b: rust } = difference;
  const escaped = [ts, rust].some((side) => side.type === "value" && spelling(side.value)?.kind === "escape");
  const [a, b] = [Buffer.from(wireText(ts, escaped)), Buffer.from(wireText(rust, escaped))];
  let first = 0;
  while (first < a.length && first < b.length && a[first] === b[first]) first++;
  return [stageOf(pointer), pointer.replaceAll("%", "%25").replaceAll("|", "%7C"), first, b.length - a.length, classify(difference)].join("|");
}

/** A short hash of what an engine has at a place, for lists that must not hold the value itself. */
export function digest(side: Observation): string {
  return side.type === "absent" ? "absent" : createHash("sha256").update(JSON.stringify(side.value)).digest("hex").slice(0, 12);
}

export const REPLAY_STAGES = [
  "ingress",
  "route",
  "key-order",
  "number-format",
  "sse-event-missing",
  "double-terminal",
  "usage-missing",
  "extra-dispatch",
] as const;

export type ReplayStage = (typeof REPLAY_STAGES)[number];

const STAGE_PRIORITY: Readonly<Record<ReplayStage, number>> = {
  "double-terminal": 0,
  "sse-event-missing": 1,
  "extra-dispatch": 2,
  "usage-missing": 3,
  "key-order": 4,
  "number-format": 5,
  route: 6,
  ingress: 7,
};

const PROTOCOL_KEYS: ReadonlySet<string> = new Set([
  "aborted", "abortedUploads", "activeResponses", "activeTurnCount", "after", "api", "arguments",
  "attempt", "attemptCount", "before", "body", "call_id", "choices", "client", "closeReason",
  "code", "completed", "connection", "content", "credential", "dashboard", "data", "delta",
  "description", "dispatches", "dispatchesByTarget", "done", "double-terminal", "effort",
  "encrypted_content", "ends", "error", "events", "extra-dispatch", "files", "finish_reason",
  "firstDeltaBeforeRelease", "format", "function", "gates", "headers", "id", "incomplete_details",
  "ingress", "input", "inputTokens", "input_tokens", "instructions", "interim", "invariant",
  "isDraining", "item", "item_id", "items", "key-order", "keyOrder", "last_error", "listening",
  "logs", "logsTotal", "management", "max_output_tokens", "message", "method", "mode", "model",
  "name", "networkError", "number-format", "otherRequests", "output", "outputTokens",
  "output_index", "output_tokens", "p1", "p2", "parameters", "part", "path", "processes",
  "progress", "properties", "provider", "reads", "reason", "reasoning", "received",
  "receivedRequests", "releasedGates", "requestId", "requestedModel", "required", "response",
  "role", "route", "rstInjected", "scenario", "seq", "service_tier", "sockets", "spendSettled",
  "spendSends", "spendUnresolved", "sse-event-missing", "state", "status", "statusLine",
  "statusSent", "store", "stream", "summary", "target", "temperature", "terminalCount",
  "terminalSource", "text", "timeline", "tool_choice", "tools", "top_p", "totalTokens",
  "total_tokens", "turnIndex", "type", "upstream", "usage", "usage-missing", "usageMetadata",
  "usageTotals", "value", "values",
]);

const PROTOCOL_HEADERS: ReadonlySet<string> = new Set([
  "accept", "accept-encoding", "cache-control", "connection", "content-encoding",
  "content-length", "content-type", "date", "host", "retry-after", "server",
  "transfer-encoding", "user-agent", "via", "x-opencodex-request-id", "x-powered-by",
  "x-ratelimit-remaining-requests", "x-codex-primary-used-percent",
]);

const USAGE_FIELDS = new Set([
  "usage", "usageMetadata", "usageTotals", "inputTokens", "outputTokens", "totalTokens",
  "input_tokens", "output_tokens", "total_tokens", "spendSends", "spendSettled", "spendUnresolved",
]);

const ROUTE_DISPATCH_FIELDS = new Set([
  "target", "path", "method", "connection", "seq", "statusSent", "aborted", "completed",
  "rstInjected", "credential", "reason",
]);

const ROUTE_LOG_FIELDS = new Set(["provider", "model", "requestedModel", "attemptCount"]);

function decodePointerPart(part: string): string {
  return part.replaceAll("~1", "/").replaceAll("~0", "~");
}

function escapeKeyToken(token: string): string {
  return token.replaceAll("%", "%25").replaceAll("|", "%7C");
}

function isIndexPart(part: string): boolean {
  return /^\d+$/.test(part) || /^(?:t|req-|request-)\d+$/i.test(part);
}

/**
 * Strips prompt, secret, and run-specific tokens from a JSON pointer.
 * Keeps only allowlisted protocol segments so bucket keys never leak user data.
 */
export function canonicalizeReplayPointer(pointer: string): string {
  if (!pointer.startsWith("/")) return "/?";
  const rawParts = pointer.split("/").slice(1).map(decodePointerPart);
  const out: string[] = [];
  for (let i = 0; i < rawParts.length; i++) {
    const part = rawParts[i]!;
    const prev = i > 0 ? rawParts[i - 1]! : "";
    if (prev === "headers") {
      out.push(PROTOCOL_HEADERS.has(part.toLowerCase()) ? part.toLowerCase() : "?");
    } else if (prev === "properties" || prev === "reads" || prev === "timeline") {
      out.push("?");
    } else if (prev === "keyOrder") {
      out.push(part === "" ? "" : canonicalizeReplayPointer(part).replaceAll("/", "~1"));
    } else if (prev === "values") {
      out.push(part.includes("usage.jsonl") ? "usage.jsonl" : "?");
    } else if (isIndexPart(part)) {
      out.push("*");
    } else if (PROTOCOL_KEYS.has(part)) {
      out.push(part);
    } else {
      out.push("?");
    }
  }
  return "/" + out.map(escapeKeyToken).join("/");
}

function numericValue(side: Observation): number | null {
  if (side.type !== "value") return null;
  if (typeof side.value === "number" && Number.isFinite(side.value)) return side.value;
  const spelled = spelling(side.value);
  if (spelled?.kind === "number") {
    const parsed = Number(spelled.text);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function isMissingOrZeroUsage(ts: Observation, rust: Observation): boolean {
  if (ts.type === "absent") return false;
  if (rust.type === "absent") return true;
  if (rust.value === null && ts.value !== null) return true;
  const a = numericValue(ts);
  const b = numericValue(rust);
  return a !== null && a > 0 && b === 0;
}

export interface ReplayClassification {
  stage: ReplayStage;
  code: string;
}

const UPSTREAM_META_KEYS = new Set([
  "dispatches", "dispatchesByTarget", "receivedRequests", "otherRequests",
  "abortedUploads", "releasedGates", "activeResponses", "scenario",
]);

function safeProtocolToken(raw: string, fallback: string): string {
  return PROTOCOL_KEYS.has(raw) ? raw : fallback;
}

function isWithheldProblem(problem: string): boolean {
  return /\bsecrets?\b|withheld|left out of this report|nested too deeply/i.test(problem);
}

function sanitizeCaseHandle(caseId: string): string {
  if (/^R\d{2}[A-Z]?$/.test(caseId)) return caseId;
  return "case_" + createHash("sha256").update(caseId).digest("hex").slice(0, 12);
}

function classifyUpstreamStage(parts: readonly string[], diff: Difference, kind: DiffClass): ReplayClassification {
  const [, second = "", third = "", fourth = ""] = parts;
  if (parts.length === 2 && second !== "" && !UPSTREAM_META_KEYS.has(second)) {
    if (kind === "extra") return { stage: "extra-dispatch", code: "extra_upstream_target" };
    if (kind === "missing") return { stage: "route", code: "missing_upstream_target" };
  }
  if (second === "dispatches" && parts.length === 3 && kind === "extra") {
    return { stage: "extra-dispatch", code: "extra_upstream_dispatch" };
  }
  if (!UPSTREAM_META_KEYS.has(second) && parts.length === 3 && /^\d+$/.test(third) && kind === "extra") {
    return { stage: "extra-dispatch", code: "extra_upstream_dispatch" };
  }
  if (second === "otherRequests" && kind === "extra") {
    return { stage: "extra-dispatch", code: "extra_other_request" };
  }
  if (second === "receivedRequests") {
    const a = numericValue(diff.a);
    const b = numericValue(diff.b);
    if (a !== null && b !== null && b > a) {
      return { stage: "extra-dispatch", code: "dispatch_count_increased" };
    }
    return { stage: "route", code: "dispatch_count_decreased" };
  }
  if (second === "dispatchesByTarget") {
    return { stage: "route", code: "dispatch_target_mismatch" };
  }
  const field = safeProtocolToken(fourth, "payload");
  if (ROUTE_DISPATCH_FIELDS.has(field)) {
    return { stage: "route", code: "upstream_" + field + "_" + kind };
  }
  return { stage: "ingress", code: "upstream_" + field + "_" + kind };
}

function classifyClientStage(parts: readonly string[], diff: Difference, kind: DiffClass): ReplayClassification {
  const third = parts[2] ?? "";
  if (third === "ends" || third === "terminalCount") {
    return { stage: "double-terminal", code: third === "terminalCount" ? "terminal_count_mismatch" : "terminal_sequence_" + kind };
  }
  if (parts.some((part) => USAGE_FIELDS.has(part)) && isMissingOrZeroUsage(diff.a, diff.b)) {
    return { stage: "usage-missing", code: "sse_usage_missing" };
  }
  if (third === "done" && (kind === "missing" || (diff.a.type === "value" && diff.a.value !== null && diff.b.type === "value" && diff.b.value === null))) {
    return { stage: "sse-event-missing", code: "sse_done_missing" };
  }
  if (third === "events" && kind === "missing") {
    return { stage: "sse-event-missing", code: "sse_event_missing" };
  }
  if (third === "model") return { stage: "route", code: "client_model_" + kind };
  return { stage: "ingress", code: "client_" + safeProtocolToken(third, "response") + "_" + kind };
}

export function classifyReplayStage(difference: Difference): ReplayClassification {
  const kind = classify(difference);
  if (kind === "order") return { stage: "key-order", code: "json_key_order" };
  if (kind === "number") return { stage: "number-format", code: "json_number_spelling" };
  const parts = difference.pointer.split("/").slice(1).map(decodePointerPart);
  const [top = "", second = "", third = "", fourth = ""] = parts;
  if (top === "client") return classifyClientStage(parts, difference, kind);
  if (top === "upstream") return classifyUpstreamStage(parts, difference, kind);
  if (top === "timeline") return { stage: "route", code: "dispatch_timeline_" + kind };
  if (top === "management") {
    const rawField = second === "logs" ? fourth : second;
    const field = safeProtocolToken(rawField, "state");
    if ((second === "usageTotals" || USAGE_FIELDS.has(field)) && isMissingOrZeroUsage(difference.a, difference.b)) {
      return { stage: "usage-missing", code: "management_usage_missing" };
    }
    if (second === "logs" && ROUTE_LOG_FIELDS.has(field)) {
      return { stage: "route", code: "management_" + field + "_" + kind };
    }
    return { stage: "ingress", code: "management_" + field + "_" + kind };
  }
  if (top === "state" && third === "values" && difference.pointer.includes("usage.jsonl") && isMissingOrZeroUsage(difference.a, difference.b)) {
    return { stage: "usage-missing", code: "state_usage_missing" };
  }
  return { stage: "ingress", code: safeProtocolToken(top, "payload") + "_" + kind };
}

export function classifyReplayProblem(problem: string): ReplayClassification | null {
  if (isWithheldProblem(problem)) return null;
  const lower = problem.toLowerCase();
  if (lower.includes("wrong terminalcount") || lower.includes("ends differently") || lower.includes("double terminal")) {
    return { stage: "double-terminal", code: "terminal_invariant" };
  }
  if (lower.includes("expected textconcat=") || lower.includes("missing [done]") || lower.includes("trailing truncated")) {
    return { stage: "sse-event-missing", code: "sse_stream_missing" };
  }
  if (lower.includes("unexpected dispatch")) {
    return { stage: "extra-dispatch", code: "dispatch_count_invariant" };
  }
  if (lower.includes("expected dispatches")) {
    return { stage: "route", code: "dispatch_route_invariant" };
  }
  if (lower.includes("usage") && (lower.includes("settlement") || lower.includes("missing") || lower.includes("mismatch"))) {
    return { stage: "usage-missing", code: "usage_invariant" };
  }
  if (lower.includes("expected provider") || lower.includes("route")) {
    return { stage: "route", code: "route_invariant" };
  }
  return { stage: "ingress", code: "invariant_failure" };
}

export interface ReplayFingerprint {
  id: string;
  key: string;
  stage: ReplayStage;
  code: string;
  canonicalPointer: string;
}

export type DifferenceLike = Difference | {
  pointer: string;
  ts: Observation;
  rust: Observation;
  fingerprint?: string;
};

function toDifference(input: DifferenceLike): Difference {
  if ("a" in input && "b" in input) return input;
  const isOrder = input.fingerprint?.endsWith("|order") === true || input.pointer.includes("/keyOrder/");
  return { pointer: input.pointer, a: input.ts, b: input.rust, isOrder, isWhole: false, lastItems: [] };
}

export function replayFingerprint(
  input: DifferenceLike | { stage: ReplayStage; code: string; pointer: string },
): ReplayFingerprint {
  const classified = "stage" in input
    ? { stage: input.stage, code: input.code }
    : classifyReplayStage(toDifference(input));
  const canonicalPointer = canonicalizeReplayPointer(input.pointer);
  const key = [classified.stage, escapeKeyToken(classified.code), canonicalPointer].join("|");
  const id = "fp_" + createHash("sha256").update(key).digest("hex").slice(0, 16);
  return { id, key, stage: classified.stage, code: classified.code, canonicalPointer };
}

export interface ReplayComparisonInput {
  caseId: string;
  differences: readonly DifferenceLike[];
  problems?: readonly string[];
  hasLeak?: boolean;
}

export interface ReplayFingerprintBucket {
  id: string;
  key: string;
  stage: ReplayStage;
  code: string;
  canonicalPointer: string;
  count: number;
  caseCount: number;
  sampleCases: string[];
}

export interface ReplayDeduplicationReport {
  totalComparisons: number;
  totalMismatches: number;
  uniqueBuckets: number;
  withheldComparisons: number;
  buckets: ReplayFingerprintBucket[];
}

const MAX_SAMPLE_CASES = 5;

function pickPrimaryFingerprint(entry: ReplayComparisonInput): ReplayFingerprint | null {
  const candidates: ReplayFingerprint[] = [];
  for (const diff of entry.differences) {
    if ("excusedBy" in diff && (diff as { excusedBy?: string | null }).excusedBy != null) continue;
    candidates.push(replayFingerprint(diff));
  }
  for (const problem of entry.problems ?? []) {
    const classified = classifyReplayProblem(problem);
    if (classified) {
      candidates.push(replayFingerprint({ ...classified, pointer: "/invariant/" + classified.stage }));
    }
  }
  if (candidates.length === 0) return null;
  candidates.sort((left, right) => {
    const prio = STAGE_PRIORITY[left.stage] - STAGE_PRIORITY[right.stage];
    if (prio !== 0) return prio;
    const leftInv = left.canonicalPointer.startsWith("/invariant/") ? 1 : 0;
    const rightInv = right.canonicalPointer.startsWith("/invariant/") ? 1 : 0;
    if (leftInv !== rightInv) return leftInv - rightInv;
    return left.key < right.key ? -1 : left.key > right.key ? 1 : 0;
  });
  return candidates[0]!;
}

/**
 * Deduplicates replay mismatches across runs into deterministic, secret-free buckets.
 * Collapses repeated identical root causes across varied prompts to one bucket with count.
 */
export function deduplicateReplayMismatches(inputs: readonly ReplayComparisonInput[]): ReplayDeduplicationReport {
  const buckets = new Map<string, { fp: ReplayFingerprint; count: number; cases: Set<string> }>();
  let totalMismatches = 0;
  let withheldComparisons = 0;

  for (const entry of inputs) {
    if (entry.hasLeak || (entry.problems ?? []).some(isWithheldProblem)) {
      withheldComparisons++;
      continue;
    }
    const primary = pickPrimaryFingerprint(entry);
    if (!primary) continue;
    totalMismatches++;
    const safeCaseId = sanitizeCaseHandle(entry.caseId);
    const existing = buckets.get(primary.key);
    if (existing) {
      existing.count++;
      existing.cases.add(safeCaseId);
    } else {
      buckets.set(primary.key, { fp: primary, count: 1, cases: new Set([safeCaseId]) });
    }
  }

  const sorted: ReplayFingerprintBucket[] = [...buckets.values()]
    .map(({ fp, count, cases }) => ({
      ...fp,
      count,
      caseCount: cases.size,
      sampleCases: [...cases].sort().slice(0, MAX_SAMPLE_CASES),
    }))
    .sort((a, b) => b.count - a.count || STAGE_PRIORITY[a.stage] - STAGE_PRIORITY[b.stage] || (a.key < b.key ? -1 : 1));

  return {
    totalComparisons: inputs.length,
    totalMismatches,
    uniqueBuckets: sorted.length,
    withheldComparisons,
    buckets: sorted,
  };
}
