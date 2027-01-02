import { openUsageLedger, type UsageLedgerFile } from "./ledger-file";
import { USAGE_LEDGER_MAX_ROW_BYTES } from "./ledger-layout";
import { usageLogPath } from "./log-normalize";

const DEFAULT_CHUNK_BYTES = 1024 * 1024;
const DEFAULT_MAX_LINE_BYTES = USAGE_LEDGER_MAX_ROW_BYTES * 2;
const MAX_JSON_DEPTH = 64;
const MAX_SCHEMA_KEY_BYTES = 64;
const MAX_ESCAPED_KEY_BYTES = 256;
const UNKNOWN_BUCKET = "<unknown>";

const KNOWN_TOP_LEVEL_FIELDS: ReadonlySet<string> = new Set([
  "requestKind", "classifierStage", "requestedAlias", "requestId", "client", "clientName",
  "logicalRequestId", "timestamp", "provider", "model", "surface", "apiKeyId", "admissionKind",
  "routedProvider", "inboundProtocol", "accountLogLabel", "accountTag", "conversationId",
  "resolvedModel", "servedModel", "wireModel", "requestedModel", "shadowCallRewrittenFrom",
  "requestedEffort", "effectiveEffort", "reasoningWireField", "reasoningWireValue",
  "callerServiceTier", "requestedServiceTier", "requestedSpeedLabel", "configuredServiceTier",
  "configuredSpeedLabel", "modelSupportsServiceTier", "responseServiceTier", "tierOutcome",
  "status", "durationMs", "firstOutputMs", "genStartMs", "lastOutputMs", "usageStatus", "usage",
  "totalTokens", "attempts", "attemptNormalizationDropped", "droppedAttempts", "spend",
  "priceReferenceSnapshot", "cacheProvenance", "errorCode", "terminalStatus", "closeReason",
  "upstreamError", "upstreamCondition", "rateLimitResetAt", "failureDetail", "transportPhase",
  "terminalSource", "affinity", "affinityReason", "cacheAffinity", "cacheAffinityReason",
  "conversationStateScrub", "routeDecision", "jevDecision", "claudeCompatibility", "protocolTrace",
  "requestBody", "clientDelivery", "failureStage", "failureCause", "link",
  "daybreakProgramOutcome", "daybreakProgramReason", "inferenceProvider", "persistentVerification",
]);

const KNOWN_NESTED_FIELDS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["usage", new Set([
    "providerCredits", "providerCost", "inputTokens", "outputTokens", "contextTotalTokens",
    "totalTokens", "cachedInputTokens", "cacheReadInputTokens", "cacheCreationInputTokens",
    "cacheCreation1hInputTokens", "reasoningOutputTokens", "estimated",
  ])],
  ["attempts", new Set([
    "merged", "ordinal", "provider", "credentialSource", "model", "selectedModel", "adapter",
    "status", "durationMs", "streamAborted", "firstOutputMs", "sendCount", "recoveryKinds",
    "recoveryWithheld", "usageStatus", "locallyAnswered", "accountLogLabel", "accountTag",
    "inputTokenEstimate", "usage", "totalTokens", "errorCode", "cacheProvenance",
    "labRouteSubjectId", "requestedEffort", "effectiveEffort", "reasoningWireField",
    "reasoningWireValue", "tierOutcome", "codexWsStage", "wire", "deliverySummary",
    "failureStage", "failureCause", "priceReferenceSnapshot", "inferenceProvider",
  ])],
  ["droppedAttempts", new Set(["provider", "model", "count", "sends", "costUnknown", "missing"])],
  ["spend", new Set(["sends", "settled", "unresolved", "reserved", "policyVersion", "moveReasons"])],
  ["priceReferenceSnapshot", new Set([
    "kind", "provider", "modelId", "cost4", "source", "sourceRef", "verifiedAt", "multiplier", "apiEquivalent",
  ])],
  ["routeDecision", new Set([
    "version", "decisionId", "createdAt", "requestedModel", "routeKind",
    "profile", "requirements", "candidates", "selected", "fallback", "truncated",
  ])],
  ["jevDecision", new Set([
    "version", "comboId", "backend", "selected", "gate", "latencyMs",
    "quota", "confidence", "chosenProbability", "usage", "pinned", "pinReason",
  ])],
  ["claudeCompatibility", new Set(["decision", "featureCodes", "reason"])],
  ["persistentVerification", new Set(["state", "reviews", "completed", "total", "calls", "continuations"])],
  ["protocolTrace", new Set([
    "v", "inbound", "mode", "upstream", "requestPath", "responsePath",
    "reasonCodes", "featureEffects", "attempts", "planMismatch", "contractVersion",
  ])],
  ["requestBody", new Set(["wireBytes", "encoding", "decodedBytes", "receiveMs"])],
  ["clientDelivery", new Set(["stream", "mode", "textDeltas", "firstTextMs", "lastTextMs"])],
  ["failureDetail", new Set(["code", "value", "type", "finishReason", "validation"])],
  ["tierOutcome", new Set([
    "jevQuotaPacing", "canonical", "wireKind", "wireValue", "fastOutcome", "fastDowngradeReason",
    "callerTierDropped", "callerFastSuppressedByConfig", "confirmation", "responseServiceTier",
    "responseTierAuthoritative", "firstPartyAnthropicFast", "firstPartyOpenAiFlexModel",
  ])],
  ["link", new Set(["transport", "continuation", "continuationReason", "threadRef", "turnRef"])],
]);

export interface UsageLedgerFieldStat {
  field: string;
  bytes: number;
  sharePct: number;
  lines: number;
  avgBytesPerLine: number;
}

export interface UsageLedgerFieldReport {
  totalBytes: number;
  lines: number;
  parsedLines: number;
  blankLines: number;
  malformedLines: number;
  oversizedLines: number;
  attributedBytes: number;
  framingBytes: number;
  unparsedBytes: number;
  fields: UsageLedgerFieldStat[];
  nestedFields: UsageLedgerFieldStat[];
}

interface AnalyzeUsageLedgerFieldsOptions {
  ledgerPath?: string;
  chunkBytes?: number;
  maxLineBytes?: number;
}

interface FieldCounter { bytes: number; lines: number }
interface MemberSpan { field: string; bytes: number }

const isWs = (b: number): boolean => b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d;
const isHex = (b: number): boolean => (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x46) || (b >= 0x61 && b <= 0x66);
const round2 = (value: number): number => Math.round(value * 100) / 100;

function skipWs(buf: Buffer, pos: number, end: number): number {
  while (pos < end && isWs(buf[pos]!)) pos += 1;
  return pos;
}

const isCont = (b: number): boolean => (b & 0xc0) === 0x80;

function scanUtf8Char(buf: Buffer, pos: number, end: number): number {
  const b0 = buf[pos]!;
  if (b0 >= 0xc2 && b0 <= 0xdf) {
    return pos + 1 < end && isCont(buf[pos + 1]!) ? pos + 2 : -1;
  }
  if (b0 >= 0xe0 && b0 <= 0xef) {
    if (pos + 2 >= end) return -1;
    const b1 = buf[pos + 1]!;
    if (!isCont(buf[pos + 2]!)) return -1;
    if (b0 === 0xe0) return b1 >= 0xa0 && b1 <= 0xbf ? pos + 3 : -1;
    if (b0 === 0xed) return b1 >= 0x80 && b1 <= 0x9f ? pos + 3 : -1;
    return isCont(b1) ? pos + 3 : -1;
  }
  if (b0 >= 0xf0 && b0 <= 0xf4) {
    if (pos + 3 >= end) return -1;
    const b1 = buf[pos + 1]!;
    if (!isCont(buf[pos + 2]!) || !isCont(buf[pos + 3]!)) return -1;
    if (b0 === 0xf0) return b1 >= 0x90 && b1 <= 0xbf ? pos + 4 : -1;
    if (b0 === 0xf4) return b1 >= 0x80 && b1 <= 0x8f ? pos + 4 : -1;
    return isCont(b1) ? pos + 4 : -1;
  }
  return -1;
}

function scanString(buf: Buffer, pos: number, end: number): number {
  if (pos >= end || buf[pos] !== 0x22) return -1;
  pos += 1;
  while (pos < end) {
    const byte = buf[pos]!;
    if (byte === 0x22) return pos + 1;
    if (byte < 0x20) return -1;
    if (byte >= 0x80) {
      pos = scanUtf8Char(buf, pos, end);
      if (pos < 0) return -1;
      continue;
    }
    if (byte === 0x5c) {
      pos += 1;
      if (pos >= end) return -1;
      const esc = buf[pos]!;
      if (esc === 0x75) {
        if (pos + 4 >= end || !isHex(buf[pos + 1]!) || !isHex(buf[pos + 2]!) || !isHex(buf[pos + 3]!) || !isHex(buf[pos + 4]!)) return -1;
        pos += 5;
        continue;
      }
      if (esc !== 0x22 && esc !== 0x5c && esc !== 0x2f && esc !== 0x62 && esc !== 0x66 && esc !== 0x6e && esc !== 0x72 && esc !== 0x74) return -1;
    }
    pos += 1;
  }
  return -1;
}

function scanNumber(buf: Buffer, pos: number, end: number): number {
  if (pos < end && buf[pos] === 0x2d) pos += 1;
  if (pos >= end) return -1;
  if (buf[pos] === 0x30) pos += 1;
  else if (buf[pos]! >= 0x31 && buf[pos]! <= 0x39) {
    pos += 1;
    while (pos < end && buf[pos]! >= 0x30 && buf[pos]! <= 0x39) pos += 1;
  } else return -1;
  if (pos < end && buf[pos] === 0x2e) {
    pos += 1;
    if (pos >= end || buf[pos]! < 0x30 || buf[pos]! > 0x39) return -1;
    while (pos < end && buf[pos]! >= 0x30 && buf[pos]! <= 0x39) pos += 1;
  }
  if (pos < end && (buf[pos] === 0x65 || buf[pos] === 0x45)) {
    pos += 1;
    if (pos < end && (buf[pos] === 0x2b || buf[pos] === 0x2d)) pos += 1;
    if (pos >= end || buf[pos]! < 0x30 || buf[pos]! > 0x39) return -1;
    while (pos < end && buf[pos]! >= 0x30 && buf[pos]! <= 0x39) pos += 1;
  }
  return pos;
}

function matchLiteral(buf: Buffer, pos: number, end: number, literal: string): number {
  if (pos + literal.length > end) return -1;
  for (let i = 0; i < literal.length; i += 1) {
    if (buf[pos + i] !== literal.charCodeAt(i)) return -1;
  }
  return pos + literal.length;
}

function scanValue(buf: Buffer, pos: number, end: number, depth: number): number {
  if (depth > MAX_JSON_DEPTH || pos >= end) return -1;
  const byte = buf[pos]!;
  if (byte === 0x22) return scanString(buf, pos, end);
  if (byte === 0x7b) return scanObject(buf, pos, end, depth + 1);
  if (byte === 0x5b) return scanArray(buf, pos, end, depth + 1);
  if (byte === 0x74) return matchLiteral(buf, pos, end, "true");
  if (byte === 0x66) return matchLiteral(buf, pos, end, "false");
  if (byte === 0x6e) return matchLiteral(buf, pos, end, "null");
  if (byte === 0x2d || (byte >= 0x30 && byte <= 0x39)) return scanNumber(buf, pos, end);
  return -1;
}

function scanArray(buf: Buffer, pos: number, end: number, depth: number): number {
  pos = skipWs(buf, pos + 1, end);
  if (pos < end && buf[pos] === 0x5d) return pos + 1;
  while (pos < end) {
    pos = scanValue(buf, pos, end, depth);
    if (pos < 0) return -1;
    pos = skipWs(buf, pos, end);
    if (pos >= end) return -1;
    if (buf[pos] === 0x5d) return pos + 1;
    if (buf[pos] !== 0x2c) return -1;
    pos = skipWs(buf, pos + 1, end);
  }
  return -1;
}

function scanObject(buf: Buffer, pos: number, end: number, depth: number): number {
  pos = skipWs(buf, pos + 1, end);
  if (pos < end && buf[pos] === 0x7d) return pos + 1;
  while (pos < end) {
    pos = scanString(buf, pos, end);
    if (pos < 0) return -1;
    pos = skipWs(buf, pos, end);
    if (pos >= end || buf[pos] !== 0x3a) return -1;
    pos = skipWs(buf, pos + 1, end);
    pos = scanValue(buf, pos, end, depth);
    if (pos < 0) return -1;
    pos = skipWs(buf, pos, end);
    if (pos >= end) return -1;
    if (buf[pos] === 0x7d) return pos + 1;
    if (buf[pos] !== 0x2c) return -1;
    pos = skipWs(buf, pos + 1, end);
  }
  return -1;
}

/** Resolve a JSON key strictly against a static allowlist; unknown keys never leave this function. */
function resolveSafeKey(buf: Buffer, keyStart: number, keyEnd: number, allowlist: ReadonlySet<string>): string | null {
  const rawLen = keyEnd - keyStart - 2;
  if (rawLen <= 0 || rawLen > MAX_ESCAPED_KEY_BYTES) return null;
  let hasEscape = false;
  for (let i = keyStart + 1; i < keyEnd - 1; i += 1) {
    const byte = buf[i]!;
    if (byte === 0x5c) { hasEscape = true; break; }
    if (byte > 0x7f) return null;
  }
  if (!hasEscape) {
    if (rawLen > MAX_SCHEMA_KEY_BYTES) return null;
    const candidate = buf.toString("ascii", keyStart + 1, keyEnd - 1);
    return allowlist.has(candidate) ? candidate : null;
  }
  try {
    const decoded = JSON.parse(buf.toString("utf-8", keyStart, keyEnd));
    return typeof decoded === "string" && allowlist.has(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

function scanNestedObject(
  buf: Buffer, pos: number, end: number, prefix: string, allowlist: ReadonlySet<string>, nestedOut: MemberSpan[],
): number {
  pos = skipWs(buf, pos + 1, end);
  if (pos < end && buf[pos] === 0x7d) return pos + 1;
  while (pos < end) {
    const keyStart = pos;
    const keyEnd = scanString(buf, pos, end);
    if (keyEnd < 0) return -1;
    pos = skipWs(buf, keyEnd, end);
    if (pos >= end || buf[pos] !== 0x3a) return -1;
    pos = skipWs(buf, pos + 1, end);
    const valueEnd = scanValue(buf, pos, end, 2);
    if (valueEnd < 0) return -1;
    const safeKey = resolveSafeKey(buf, keyStart, keyEnd, allowlist);
    nestedOut.push({ field: `${prefix}${safeKey ?? UNKNOWN_BUCKET}`, bytes: valueEnd - keyStart });
    pos = skipWs(buf, valueEnd, end);
    if (pos >= end) return -1;
    if (buf[pos] === 0x7d) return pos + 1;
    if (buf[pos] !== 0x2c) return -1;
    pos = skipWs(buf, pos + 1, end);
  }
  return -1;
}

function scanNestedArrayOfObjects(
  buf: Buffer, pos: number, end: number, prefix: string, allowlist: ReadonlySet<string>, nestedOut: MemberSpan[],
): number {
  pos = skipWs(buf, pos + 1, end);
  if (pos < end && buf[pos] === 0x5d) return pos + 1;
  while (pos < end) {
    pos = buf[pos] === 0x7b
      ? scanNestedObject(buf, pos, end, prefix, allowlist, nestedOut)
      : scanValue(buf, pos, end, 2);
    if (pos < 0) return -1;
    pos = skipWs(buf, pos, end);
    if (pos >= end) return -1;
    if (buf[pos] === 0x5d) return pos + 1;
    if (buf[pos] !== 0x2c) return -1;
    pos = skipWs(buf, pos + 1, end);
  }
  return -1;
}

function parseLineFields(buf: Buffer, topOut: MemberSpan[], nestedOut: MemberSpan[]): "blank" | "parsed" | "malformed" {
  const end = buf.byteLength;
  let pos = skipWs(buf, 0, end);
  if (pos === end) return "blank";
  if (buf[pos] !== 0x7b) return "malformed";
  pos = skipWs(buf, pos + 1, end);
  if (pos < end && buf[pos] === 0x7d) return skipWs(buf, pos + 1, end) === end ? "parsed" : "malformed";
  while (pos < end) {
    const keyStart = pos;
    const keyEnd = scanString(buf, pos, end);
    if (keyEnd < 0) return "malformed";
    pos = skipWs(buf, keyEnd, end);
    if (pos >= end || buf[pos] !== 0x3a) return "malformed";
    pos = skipWs(buf, pos + 1, end);
    if (pos >= end) return "malformed";
    const safeTop = resolveSafeKey(buf, keyStart, keyEnd, KNOWN_TOP_LEVEL_FIELDS);
    const nestedAllow = safeTop ? KNOWN_NESTED_FIELDS.get(safeTop) : undefined;
    const valueEnd = nestedAllow && buf[pos] === 0x7b
      ? scanNestedObject(buf, pos, end, `${safeTop}.`, nestedAllow, nestedOut)
      : nestedAllow && buf[pos] === 0x5b
        ? scanNestedArrayOfObjects(buf, pos, end, `${safeTop}[].`, nestedAllow, nestedOut)
        : scanValue(buf, pos, end, 1);
    if (valueEnd < 0) return "malformed";
    topOut.push({ field: safeTop ?? UNKNOWN_BUCKET, bytes: valueEnd - keyStart });
    pos = skipWs(buf, valueEnd, end);
    if (pos >= end) return "malformed";
    if (buf[pos] === 0x7d) return skipWs(buf, pos + 1, end) === end ? "parsed" : "malformed";
    if (buf[pos] !== 0x2c) return "malformed";
    pos = skipWs(buf, pos + 1, end);
  }
  return "malformed";
}

function addSpans(spans: readonly MemberSpan[], counters: Map<string, FieldCounter>, seenOnLine: Set<string>): number {
  let total = 0;
  seenOnLine.clear();
  for (const span of spans) {
    total += span.bytes;
    let entry = counters.get(span.field);
    if (!entry) {
      entry = { bytes: 0, lines: 0 };
      counters.set(span.field, entry);
    }
    entry.bytes += span.bytes;
    if (!seenOnLine.has(span.field)) {
      seenOnLine.add(span.field);
      entry.lines += 1;
    }
  }
  return total;
}

function buildStats(counters: Map<string, FieldCounter>, totalBytes: number): UsageLedgerFieldStat[] {
  return [...counters.entries()]
    .map(([field, counter]) => ({
      field,
      bytes: counter.bytes,
      sharePct: totalBytes > 0 ? round2((counter.bytes / totalBytes) * 100) : 0,
      lines: counter.lines,
      avgBytesPerLine: counter.lines > 0 ? round2(counter.bytes / counter.lines) : 0,
    }))
    .sort((left, right) => right.bytes - left.bytes || left.field.localeCompare(right.field));
}

function emptyReport(): UsageLedgerFieldReport {
  return {
    totalBytes: 0, lines: 0, parsedLines: 0, blankLines: 0, malformedLines: 0,
    oversizedLines: 0, attributedBytes: 0, framingBytes: 0, unparsedBytes: 0,
    fields: [], nestedFields: [],
  };
}

export function analyzeUsageLedgerFields(options?: AnalyzeUsageLedgerFieldsOptions): UsageLedgerFieldReport {
  const path = options?.ledgerPath ?? usageLogPath();
  const chunkBytes = options?.chunkBytes ?? DEFAULT_CHUNK_BYTES;
  const maxLineBytes = options?.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
  if (!Number.isSafeInteger(chunkBytes) || chunkBytes <= 0) throw new RangeError("chunkBytes must be a positive safe integer");
  if (!Number.isSafeInteger(maxLineBytes) || maxLineBytes <= 0) throw new RangeError("maxLineBytes must be a positive safe integer");

  let ledger: UsageLedgerFile;
  try {
    ledger = openUsageLedger(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyReport();
    throw error;
  }

  const topCounters = new Map<string, FieldCounter>();
  const nestedCounters = new Map<string, FieldCounter>();
  const seenOnLine = new Set<string>();
  const topSpans: MemberSpan[] = [];
  const nestedSpans: MemberSpan[] = [];
  let totalBytes = 0, lines = 0, parsedLines = 0, blankLines = 0, malformedLines = 0, oversizedLines = 0;
  let attributedBytes = 0, framingBytes = 0, unparsedBytes = 0;

  const commitLine = (lineBuf: Buffer, lineStartOffset: number, lineEndOffset: number): void => {
    const stored = ledger.storedBytes(lineStartOffset, lineEndOffset);
    if (stored === 0) return;
    const effectiveBuf = stored < lineBuf.byteLength ? lineBuf.subarray(0, stored) : lineBuf;
    const lineBytes = effectiveBuf.byteLength;
    totalBytes += lineBytes;
    lines += 1;
    topSpans.length = 0;
    nestedSpans.length = 0;
    const kind = parseLineFields(effectiveBuf, topSpans, nestedSpans);
    if (kind === "blank") { blankLines += 1; framingBytes += lineBytes; return; }
    if (kind === "malformed") { malformedLines += 1; unparsedBytes += lineBytes; return; }
    parsedLines += 1;
    const lineAttributed = addSpans(topSpans, topCounters, seenOnLine);
    addSpans(nestedSpans, nestedCounters, seenOnLine);
    attributedBytes += lineAttributed;
    framingBytes += lineBytes - lineAttributed;
  };

  const commitOversized = (lineStartOffset: number, lineEndOffset: number): void => {
    const stored = ledger.storedBytes(lineStartOffset, lineEndOffset);
    if (stored === 0) return;
    totalBytes += stored;
    lines += 1;
    oversizedLines += 1;
    unparsedBytes += stored;
  };

  try {
    const chunk = Buffer.allocUnsafe(chunkBytes);
    let pending: Buffer[] = [];
    let pendingBytes = 0, lineStartOffset = 0, position = 0;
    let oversizedMode = false;

    for (;;) {
      const count = ledger.read(chunk, 0, chunk.byteLength, position);
      if (count === 0) break;
      const slice = chunk.subarray(0, count);
      const chunkStart = position;
      position += count;
      let from = 0;
      while (from < count) {
        const nl = slice.indexOf(0x0a, from);
        if (nl >= 0) {
          const pieceLen = nl - from + 1;
          const lineEndOffset = chunkStart + nl + 1;
          const stored = ledger.storedBytes(lineStartOffset, lineEndOffset);
          if (oversizedMode) {
            commitOversized(lineStartOffset, lineEndOffset);
            oversizedMode = false;
          } else if (stored > maxLineBytes) {
            commitOversized(lineStartOffset, lineEndOffset);
            pending = [];
            pendingBytes = 0;
          } else if (pendingBytes === 0) {
            commitLine(slice.subarray(from, nl + 1), lineStartOffset, lineEndOffset);
          } else {
            const needed = Math.min(pieceLen, Math.max(0, stored - pendingBytes));
            if (needed > 0) pending.push(Buffer.from(slice.subarray(from, from + needed)));
            commitLine(Buffer.concat(pending, stored), lineStartOffset, lineEndOffset);
            pending = [];
            pendingBytes = 0;
          }
          lineStartOffset = lineEndOffset;
          from = nl + 1;
          continue;
        }
        const remLen = count - from;
        if (!oversizedMode) {
          if (ledger.storedBytes(lineStartOffset, chunkStart + count) > maxLineBytes) {
            oversizedMode = true;
            pending = [];
            pendingBytes = 0;
          } else {
            pending.push(Buffer.from(slice.subarray(from, count)));
            pendingBytes += remLen;
          }
        }
        break;
      }
    }

    if (oversizedMode) commitOversized(lineStartOffset, position);
    else if (pendingBytes > 0) commitLine(Buffer.concat(pending, pendingBytes), lineStartOffset, position);
  } finally {
    ledger.close();
  }

  return {
    totalBytes, lines, parsedLines, blankLines, malformedLines, oversizedLines,
    attributedBytes, framingBytes, unparsedBytes,
    fields: buildStats(topCounters, totalBytes),
    nestedFields: buildStats(nestedCounters, totalBytes),
  };
}
