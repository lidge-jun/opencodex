import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readUsageLedgerRowsAtOffsets,
  scanUsageLedgerCooperatively,
  USAGE_LEDGER_BOUNDARY_DIGEST_BYTES,
  USAGE_LEDGER_MAX_LINE_BYTES,
  UsageLedgerRebuildRequiredError,
  type ReadUsageLedgerRowsOptions,
} from "../../src/usage/ledger-scanner";
import { currentUsageLogRevision, normalizePersistedUsageRow, usageLogIdentityKey, usageLogPath, usageLogRevisionKey, type PersistedUsageEntry } from "../../src/usage/log";

let testDir = "";
let previousHome: string | undefined;

function entry(requestId: string, overrides: Partial<PersistedUsageEntry> = {}): PersistedUsageEntry {
  return {
    requestId,
    timestamp: 1,
    provider: "openai",
    model: "gpt-5.5",
    status: 200,
    durationMs: 1,
    usageStatus: "reported",
    usage: { inputTokens: 1, outputTokens: 1 },
    totalTokens: 2,
    ...overrides,
  };
}

function line(requestId: string, overrides: Partial<PersistedUsageEntry> = {}): string {
  return `${JSON.stringify(entry(requestId, overrides))}\n`;
}

function indexedFixture(count = 40): { options: ReadUsageLedgerRowsOptions; contents: string; ids: string[] } {
  const ids = Array.from({ length: count }, (_, index) => `indexed-${index}`);
  const rows = ids.map(id => line(id));
  const offsets: number[] = [];
  let size = 0;
  for (const row of rows) { offsets.push(size); size += Buffer.byteLength(row); }
  const contents = rows.join("");
  writeFileSync(usageLogPath(), contents);
  const revision = currentUsageLogRevision();
  return {
    contents,
    ids,
    options: {
      offsets,
      expectedIdentityKey: usageLogIdentityKey(revision),
      expectedRevisionKey: usageLogRevisionKey(revision),
      expectedProcessedThroughBytes: size,
      expectedProcessedThroughDigest: createHash("sha256")
        .update(Buffer.from(contents).subarray(-USAGE_LEDGER_BOUNDARY_DIGEST_BYTES)).digest("hex"),
      expectedFileSize: size,
    },
  };
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  testDir = mkdtempSync(join(tmpdir(), "ocx-usage-ledger-scan-"));
  process.env.OPENCODEX_HOME = testDir;
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (testDir) rmSync(testDir, { recursive: true, force: true });
});

describe("usage ledger cooperative scanner", () => {
  test("ASCII usage metadata does not repeat Unicode normalization for each ledger row (#7846)", async () => {
    const row = entry("ascii-metadata", {
      servedModel: "gpt-5.5", callerServiceTier: "priority", responseServiceTier: "default",
      shadowCallRewrittenFrom: "openai/helper",
    });
    writeFileSync(usageLogPath(), `${JSON.stringify(row)}\n`.repeat(100));
    const unicodeNormalize = spyOn(String.prototype, "normalize");
    try {
      const result = await scanUsageLedgerCooperatively({ onEntry: () => {} });
      expect(result.parsedRows).toBe(100);
      expect(unicodeNormalize).toHaveBeenCalledTimes(0);
    } finally {
      unicodeNormalize.mockRestore();
    }
  });

  test("normalization preserves byte-exact legacy, redacted, nested and rejected row shapes (#7846)", async () => {
    const base = entry("equivalence");
    const attempt = {
      ordinal: 1, provider: "openai", model: "gpt-5.5", adapter: "responses", status: 200,
      durationMs: 1, sendCount: 1, recoveryKinds: [], usageStatus: "reported",
      usage: { inputTokens: 1, outputTokens: 1 },
    };
    const expectedBase = JSON.stringify(base);
    const cases: Array<[unknown, string | undefined]> = [
      [base, expectedBase],
      [{ requestId: "legacy", provider: "openai" }, '{"requestId":"legacy","provider":"openai"}'],
      [null, undefined], [[], undefined], ["row", undefined],
      [{ requestId: 1, provider: "openai" }, undefined], [{ requestId: "missing-provider" }, undefined],
      [{ ...base, callerServiceTier: "  priority\u0000  ", servedModel: "gpt-5.5", extra: "drop" },
        '{"requestId":"equivalence","timestamp":1,"provider":"openai","model":"gpt-5.5","servedModel":"gpt-5.5","callerServiceTier":"priority","status":200,"durationMs":1,"usageStatus":"reported","usage":{"inputTokens":1,"outputTokens":1},"totalTokens":2}'],
      [{ ...base, servedModel: "openai/gpt-5.5", resolvedModel: "openai/gpt-5.5", attempts: [null, attempt, { ...attempt, status: 0 }] },
        expectedBase.slice(0, -1) + ',"attempts":[' + JSON.stringify(attempt) + ']}'],
      [{ ...base, callerServiceTier: "author%69zation=fixture-value", servedModel: "gpt-\u200b5.5" },
        '{"requestId":"equivalence","timestamp":1,"provider":"openai","model":"gpt-5.5","callerServiceTier":"author%69zation=[REDACTED]","status":200,"durationMs":1,"usageStatus":"reported","usage":{"inputTokens":1,"outputTokens":1},"totalTokens":2}'],
    ];
    for (const [input, expected] of cases) expect(JSON.stringify(normalizePersistedUsageRow(input))).toBe(expected);
    writeFileSync(usageLogPath(), cases.map(([input]) => JSON.stringify(input)).join("\n") + "\n");
    const scanned: string[] = [];
    const result = await scanUsageLedgerCooperatively({ onEntry: row => { scanned.push(JSON.stringify(row)); } });
    expect(scanned).toEqual(cases.flatMap(([, expected]) => expected === undefined ? [] : [expected]));
    expect(result.invalidRows).toBe(5);
  });

  test("a missing ledger is a complete empty snapshot", async () => {
    const entries: PersistedUsageEntry[] = [];
    const result = await scanUsageLedgerCooperatively({ onEntry: value => entries.push(value) });

    expect(result).toMatchObject({
      revision: null,
      parsedRows: 0,
      invalidRows: 0,
      oversizedRows: 0,
      bytesRead: 0,
      processedThroughBytes: 0,
    });
    expect(result.processedThroughDigest).toHaveLength(64);
    expect(entries).toEqual([]);
  });

  test("frames UTF-8 and CRLF rows before decoding even at one-byte read boundaries", async () => {
    const contents = [
      JSON.stringify(entry("요청-🙂", { provider: "공급자", model: "모델-한글" })),
      JSON.stringify(entry("request-two", { provider: "anthropic", model: "claude-fable-5" })),
    ].join("\r\n") + "\r\n";
    writeFileSync(usageLogPath(), contents);

    const entries: PersistedUsageEntry[] = [];
    const result = await scanUsageLedgerCooperatively({
      chunkBytes: 1,
      onEntry: value => entries.push(value),
    });

    expect(entries.map(value => [value.requestId, value.provider, value.model])).toEqual([
      ["요청-🙂", "공급자", "모델-한글"],
      ["request-two", "anthropic", "claude-fable-5"],
    ]);
    expect(result).toMatchObject({
      parsedRows: 2,
      invalidRows: 0,
      oversizedRows: 0,
      bytesRead: Buffer.byteLength(contents),
    });
    expect(result.revision?.size).toBe(Buffer.byteLength(contents));
    expect(result.processedThroughBytes).toBe(Buffer.byteLength(contents));
  });

  test("the checkpoint digest tracks the last 64 KiB after the rolling window wraps", async () => {
    const contents = Array.from({ length: 1_000 }, (_, index) => line(`digest-${index}`)).join("");
    const bytes = Buffer.from(contents);
    expect(bytes.byteLength).toBeGreaterThan(USAGE_LEDGER_BOUNDARY_DIGEST_BYTES);
    writeFileSync(usageLogPath(), bytes);

    const result = await scanUsageLedgerCooperatively({ onEntry: () => {} });
    const expected = createHash("sha256")
      .update(bytes.subarray(bytes.byteLength - USAGE_LEDGER_BOUNDARY_DIGEST_BYTES))
      .digest("hex");

    expect(result.processedThroughDigest).toBe(expected);
  });

  test("yields while scanning a large ledger and visits every row once", async () => {
    const rows = Array.from({ length: 2_100 }, (_, index) => line(`row-${index}`));
    writeFileSync(usageLogPath(), rows.join(""));
    let timerRan = false;
    setTimeout(() => { timerRan = true; }, 0);
    let totalTokens = 0;

    const result = await scanUsageLedgerCooperatively({
      chunkBytes: 128,
      onEntry: value => { totalTokens += value.totalTokens ?? 0; },
    });

    expect(timerRan).toBe(true);
    expect(result.parsedRows).toBe(2_100);
    expect(result.invalidRows).toBe(0);
    expect(totalTokens).toBe(4_200);
  });

  test("yields between expensive rows even when the ledger fits in one read", async () => {
    const rows = Array.from({ length: 40 }, (_, index) => line(`slow-${index}`));
    writeFileSync(usageLogPath(), rows.join(""));
    let elapsed = 0;
    let visited = 0;
    let visitedAtTimer = -1;
    const clock = spyOn(performance, "now").mockImplementation(() => elapsed);
    const timer = setTimeout(() => { visitedAtTimer = visited; }, 0);
    try {
      const result = await scanUsageLedgerCooperatively({
        onEntry() { visited += 1; elapsed += 10; },
      });
      expect(visitedAtTimer).toBeGreaterThan(0);
      expect(visitedAtTimer).toBeLessThan(rows.length);
      expect(result.parsedRows).toBe(rows.length);
      expect(result.processedThroughBytes).toBe(Buffer.byteLength(rows.join("")));
      // Pausing between rows must not change the checkpoint a scan publishes.
      clock.mockRestore();
      const unpaused = await scanUsageLedgerCooperatively({ onEntry() {} });
      expect(result.processedThroughDigest).toBe(unpaused.processedThroughDigest);
    } finally {
      clearTimeout(timer);
      clock.mockRestore();
    }
  });

  test("honors cancellation delivered between expensive rows in one read", async () => {
    writeFileSync(usageLogPath(), Array.from({ length: 40 }, (_, index) => line(`abort-${index}`)).join(""));
    let elapsed = 0;
    let visited = 0;
    const clock = spyOn(performance, "now").mockImplementation(() => elapsed);
    const abort = new AbortController();
    const reason = new Error("cancel slow scan");
    const timer = setTimeout(() => abort.abort(reason), 0);
    try {
      await expect(scanUsageLedgerCooperatively({
        signal: abort.signal,
        onEntry() { visited += 1; elapsed += 10; },
      })).rejects.toBe(reason);
      expect(visited).toBeLessThan(40);
    } finally {
      clearTimeout(timer);
      clock.mockRestore();
    }
  });

  test("skips malformed, invalid UTF-8, oversized, and torn final rows with bounded recovery", async () => {
    const exactlyAtLimit = Buffer.concat([
      Buffer.alloc(USAGE_LEDGER_MAX_LINE_BYTES, 0x20),
      Buffer.from("\n"),
    ]);
    const oversized = Buffer.from(`${"x".repeat(USAGE_LEDGER_MAX_LINE_BYTES + 1)}\n`);
    const torn = Buffer.from(JSON.stringify(entry("valid-json-without-lf")));
    const parts = [
      Buffer.from(line("valid")),
      Buffer.from("{not-json}\n"),
      Buffer.from(`${JSON.stringify({ requestId: "missing-provider" })}\n`),
      Buffer.from([0xff, 0x0a]),
      Buffer.from("\r\n"),
      exactlyAtLimit,
      oversized,
      Buffer.from(line("after-oversized")),
      torn,
    ];
    const contents = Buffer.concat(parts);
    const starts = parts.map((_, index) => parts.slice(0, index).reduce((total, part) => total + part.byteLength, 0));
    writeFileSync(usageLogPath(), contents);
    const ids: string[] = [];
    const skipped: number[] = [];

    const result = await scanUsageLedgerCooperatively({
      onEntry: value => ids.push(value.requestId),
      onSkippedRow: rowStartBytes => skipped.push(rowStartBytes),
    });

    expect(ids).toEqual(["valid", "after-oversized"]);
    // Each skipped row is reported where it starts; blank lines are not rows.
    expect(skipped).toEqual([1, 2, 3, 6, 8].map(index => starts[index]));
    expect(result).toMatchObject({
      parsedRows: 2,
      invalidRows: 4,
      oversizedRows: 1,
      bytesRead: contents.byteLength,
      processedThroughBytes: contents.byteLength - torn.byteLength,
    });
  });

  test("the line ceiling leaves headroom for an extreme writer-shaped attempt row", async () => {
    const attempts = Array.from({ length: 1_000 }, (_, index) => ({
      ordinal: index + 1,
      provider: "openai",
      model: "gpt-5.5",
      adapter: "openai-responses",
      status: 200,
      durationMs: 1,
      sendCount: 1,
      recoveryKinds: [],
      usageStatus: "reported" as const,
      usage: { inputTokens: 1, outputTokens: 1 },
      totalTokens: 2,
    }));
    const contents = line("many-attempts", { attempts });
    expect(Buffer.byteLength(contents)).toBeLessThan(USAGE_LEDGER_MAX_LINE_BYTES);
    writeFileSync(usageLogPath(), contents);

    const ids: string[] = [];
    const result = await scanUsageLedgerCooperatively({ onEntry: value => ids.push(value.requestId) });

    expect(ids).toEqual(["many-attempts"]);
    expect(result).toMatchObject({ parsedRows: 1, invalidRows: 0, oversizedRows: 0 });
    expect(result.processedThroughDigest).toBe(
      createHash("sha256")
        .update(Buffer.from(contents).subarray(-USAGE_LEDGER_BOUNDARY_DIGEST_BYTES))
        .digest("hex"),
    );
  });

  test("uses the opened EOF and leaves a concurrent append for the next scan", async () => {
    const initial = Array.from({ length: 1_500 }, (_, index) => line(`initial-${index}`)).join("");
    writeFileSync(usageLogPath(), initial);
    const firstIds: string[] = [];
    const firstScan = scanUsageLedgerCooperatively({
      chunkBytes: 128,
      onEntry: value => firstIds.push(value.requestId),
    });
    queueMicrotask(() => appendFileSync(usageLogPath(), line("appended")));

    const first = await firstScan;
    expect(first.revision?.size).toBe(Buffer.byteLength(initial));
    expect(first.bytesRead).toBe(Buffer.byteLength(initial));
    expect(first.processedThroughBytes).toBe(Buffer.byteLength(initial));
    expect(firstIds).toHaveLength(1_500);
    expect(firstIds).not.toContain("appended");

    const secondIds: string[] = [];
    const second = await scanUsageLedgerCooperatively({ onEntry: value => secondIds.push(value.requestId) });
    expect(second.parsedRows).toBe(1_501);
    expect(secondIds.at(-1)).toBe("appended");
  });

  test("continuous pure appends during verification do not invalidate the captured prefix", async () => {
    const rows = Array.from({ length: 15_000 }, (_, index) => line(`stable-${index}`));
    const initial = rows.join("");
    expect(Buffer.byteLength(initial)).toBeGreaterThan(2 * 1024 * 1024);
    writeFileSync(usageLogPath(), initial);
    let callbacks = 0;
    const scan = scanUsageLedgerCooperatively({ onEntry: () => { callbacks += 1; } });
    let appendIndex = 0;
    const interval = setInterval(() => {
      appendFileSync(usageLogPath(), line(`concurrent-${appendIndex++}`));
    }, 0);

    try {
      const result = await scan;
      expect(result.parsedRows).toBe(15_000);
      expect(callbacks).toBe(15_000);
      expect(result.revision?.size).toBe(Buffer.byteLength(initial));
    } finally {
      clearInterval(interval);
    }
    expect(appendIndex).toBeGreaterThan(0);
  });

  test("an append scan visits only bytes after the previous LF checkpoint", async () => {
    const initial = `${line("first")}${line("second")}`;
    writeFileSync(usageLogPath(), initial);
    const initialIds: string[] = [];
    const first = await scanUsageLedgerCooperatively({ onEntry: value => initialIds.push(value.requestId) });
    expect(initialIds).toEqual(["first", "second"]);

    const appended = `${line("third")}${line("fourth")}`;
    appendFileSync(usageLogPath(), appended);
    const appendedIds: string[] = [];
    const second = await scanUsageLedgerCooperatively({
      startAtBytes: first.processedThroughBytes,
      expectedIdentityKey: usageLogIdentityKey(first.revision),
      expectedProcessedThroughDigest: first.processedThroughDigest,
      onEntry: value => appendedIds.push(value.requestId),
    });

    expect(appendedIds).toEqual(["third", "fourth"]);
    expect(second.bytesRead).toBe(Buffer.byteLength(appended));
    expect(second.processedThroughBytes).toBe(Buffer.byteLength(initial + appended));
  });

  test("a torn EOF keeps the checkpoint behind it and is counted once after completion", async () => {
    const committed = line("committed");
    const completedRow = Buffer.from(JSON.stringify(entry("완성-🙂")));
    const splitAt = completedRow.indexOf(Buffer.from("🙂")) + 2;
    writeFileSync(usageLogPath(), Buffer.concat([
      Buffer.from(committed),
      completedRow.subarray(0, splitAt),
    ]));
    const firstIds: string[] = [];
    const first = await scanUsageLedgerCooperatively({
      chunkBytes: 3,
      onEntry: value => firstIds.push(value.requestId),
    });
    expect(firstIds).toEqual(["committed"]);
    expect(first.invalidRows).toBe(1);
    expect(first.processedThroughBytes).toBe(Buffer.byteLength(committed));
    expect(first.processedThroughDigest).toBe(
      createHash("sha256").update(committed).digest("hex"),
    );

    appendFileSync(usageLogPath(), Buffer.concat([
      completedRow.subarray(splitAt),
      Buffer.from("\n"),
    ]));
    const completedIds: string[] = [];
    const second = await scanUsageLedgerCooperatively({
      chunkBytes: 2,
      startAtBytes: first.processedThroughBytes,
      expectedIdentityKey: usageLogIdentityKey(first.revision),
      expectedProcessedThroughDigest: first.processedThroughDigest,
      onEntry: value => completedIds.push(value.requestId),
    });
    expect(completedIds).toEqual(["완성-🙂"]);
    expect(second.invalidRows).toBe(0);

    const afterIds: string[] = [];
    const third = await scanUsageLedgerCooperatively({
      startAtBytes: second.processedThroughBytes,
      expectedIdentityKey: usageLogIdentityKey(second.revision),
      expectedProcessedThroughDigest: second.processedThroughDigest,
      onEntry: value => afterIds.push(value.requestId),
    });
    expect(afterIds).toEqual([]);
    expect(third.bytesRead).toBe(0);
  });

  test("incremental preconditions fail with explicit rebuild-required reasons", async () => {
    const contents = `${line("first")}${line("second")}`;
    writeFileSync(usageLogPath(), contents);
    const full = await scanUsageLedgerCooperatively({ onEntry: () => {} });

    const wrongIdentity = scanUsageLedgerCooperatively({
      startAtBytes: full.processedThroughBytes,
      expectedIdentityKey: "not-the-ledger",
      expectedProcessedThroughDigest: full.processedThroughDigest,
      onEntry: () => {},
    });
    await expect(wrongIdentity).rejects.toMatchObject({
      code: "usage_ledger_rebuild_required",
      reason: "identity_mismatch",
    });

    const middleOfRow = scanUsageLedgerCooperatively({
      startAtBytes: 2,
      expectedIdentityKey: usageLogIdentityKey(full.revision),
      expectedProcessedThroughDigest: full.processedThroughDigest,
      onEntry: () => {},
    });
    await expect(middleOfRow).rejects.toMatchObject({
      code: "usage_ledger_rebuild_required",
      reason: "boundary_mismatch",
    });

    writeFileSync(usageLogPath(), line("short"));
    const shrink = scanUsageLedgerCooperatively({
      startAtBytes: full.processedThroughBytes,
      expectedIdentityKey: usageLogIdentityKey(full.revision),
      expectedProcessedThroughDigest: full.processedThroughDigest,
      onEntry: () => {},
    });
    await expect(shrink).rejects.toBeInstanceOf(UsageLedgerRebuildRequiredError);
    await expect(shrink).rejects.toMatchObject({ reason: "shrink" });
  });

  test("a nonzero checkpoint requires both its identity and trailing digest", async () => {
    writeFileSync(usageLogPath(), line("checkpoint"));
    const full = await scanUsageLedgerCooperatively({ onEntry: () => {} });

    await expect(scanUsageLedgerCooperatively({
      startAtBytes: full.processedThroughBytes,
      expectedProcessedThroughDigest: full.processedThroughDigest,
      onEntry: () => {},
    })).rejects.toBeInstanceOf(TypeError);
    await expect(scanUsageLedgerCooperatively({
      startAtBytes: full.processedThroughBytes,
      expectedIdentityKey: usageLogIdentityKey(full.revision),
      onEntry: () => {},
    })).rejects.toBeInstanceOf(TypeError);
  });

  test("a boundary digest rejects a same-identity rewrite before the append offset", async () => {
    const original = `${line("aaaa")}${line("bbbb")}`;
    writeFileSync(usageLogPath(), original);
    const full = await scanUsageLedgerCooperatively({ onEntry: () => {} });
    const rewritten = original.replace("aaaa", "zzzz");
    expect(Buffer.byteLength(rewritten)).toBe(Buffer.byteLength(original));
    writeFileSync(usageLogPath(), rewritten);

    const scan = scanUsageLedgerCooperatively({
      startAtBytes: full.processedThroughBytes,
      expectedIdentityKey: usageLogIdentityKey(full.revision),
      expectedProcessedThroughDigest: full.processedThroughDigest,
      onEntry: () => {},
    });
    await expect(scan).rejects.toMatchObject({
      code: "usage_ledger_rebuild_required",
      reason: "content_changed",
    });
  });

  test("the returned checkpoint digest stays paired with bytes captured by the scan", async () => {
    const original = line("old-checkpoint");
    const rewritten = line("new-checkpoint");
    expect(Buffer.byteLength(rewritten)).toBe(Buffer.byteLength(original));
    writeFileSync(usageLogPath(), original);
    // This fixture rewrites after verification; elapsed-time yields have separate coverage.
    const clock = spyOn(performance, "now").mockReturnValue(0);
    try {
      let abortChecks = 0;
      const rewriteAfterVerification = {
        get aborted() {
          abortChecks += 1;
          if (abortChecks === 4) writeFileSync(usageLogPath(), rewritten);
          return false;
        },
      } as AbortSignal;

      const ids: string[] = [];
      const result = await scanUsageLedgerCooperatively({
        signal: rewriteAfterVerification,
        onEntry: value => ids.push(value.requestId),
      });
      const originalDigest = createHash("sha256").update(original).digest("hex");
      expect(abortChecks).toBeGreaterThanOrEqual(4);
      expect(ids).toEqual(["old-checkpoint"]);
      expect(result.processedThroughDigest).toBe(originalDigest);

      await expect(scanUsageLedgerCooperatively({
        startAtBytes: result.processedThroughBytes,
        expectedIdentityKey: usageLogIdentityKey(result.revision),
        expectedProcessedThroughDigest: result.processedThroughDigest,
        onEntry: () => {},
      })).rejects.toMatchObject({
        code: "usage_ledger_rebuild_required",
        reason: "content_changed",
      });
    } finally {
      clock.mockRestore();
    }
  });

  test("rejects a shrink while the scanner is yielded", async () => {
    writeFileSync(
      usageLogPath(),
      Array.from({ length: 1_500 }, (_, index) => line(`old-${index}`)).join(""),
    );
    const scan = scanUsageLedgerCooperatively({ chunkBytes: 128, onEntry: () => {} });
    queueMicrotask(() => writeFileSync(usageLogPath(), line("replacement")));

    await expect(scan).rejects.toMatchObject({
      code: "usage_ledger_rebuild_required",
      reason: "shrink",
    });
  });

  test("rejects when the path is replaced while the original descriptor stays readable", async () => {
    writeFileSync(
      usageLogPath(),
      Array.from({ length: 1_500 }, (_, index) => line(`old-${index}`)).join(""),
    );
    const scan = scanUsageLedgerCooperatively({ chunkBytes: 128, onEntry: () => {} });
    queueMicrotask(() => {
      renameSync(usageLogPath(), `${usageLogPath()}.old`);
      writeFileSync(usageLogPath(), line("replacement"));
    });

    await expect(scan).rejects.toMatchObject({
      code: "usage_ledger_rebuild_required",
      reason: "identity_mismatch",
    });
  });

  test("rejects a same-inode rewrite plus growth instead of publishing a mixed snapshot", async () => {
    writeFileSync(
      usageLogPath(),
      Array.from({ length: 1_500 }, (_, index) => line(`old-${String(index).padStart(4, "0")}`)).join(""),
    );
    const scan = scanUsageLedgerCooperatively({ chunkBytes: 128, onEntry: () => {} });
    queueMicrotask(() => {
      writeFileSync(
        usageLogPath(),
        Array.from({ length: 1_600 }, (_, index) => line(`new-${String(index).padStart(4, "0")}`)).join(""),
      );
    });

    await expect(scan).rejects.toMatchObject({
      code: "usage_ledger_rebuild_required",
      reason: "content_changed",
    });
  });

  test("honors an existing abort and an abort delivered at a cooperative yield", async () => {
    const beforeStart = new AbortController();
    const beforeStartReason = new Error("stop-before-start");
    beforeStart.abort(beforeStartReason);
    await expect(scanUsageLedgerCooperatively({
      signal: beforeStart.signal,
      onEntry: () => {},
    })).rejects.toBe(beforeStartReason);

    writeFileSync(
      usageLogPath(),
      Array.from({ length: 1_500 }, (_, index) => line(`abort-${index}`)).join(""),
    );
    const duringScan = new AbortController();
    const duringScanReason = new Error("stop-during-scan");
    let callbacks = 0;
    const scan = scanUsageLedgerCooperatively({
      signal: duringScan.signal,
      chunkBytes: 128,
      onEntry: () => { callbacks += 1; },
    });
    queueMicrotask(() => duringScan.abort(duringScanReason));

    await expect(scan).rejects.toBe(duringScanReason);
    expect(callbacks).toBeGreaterThan(0);
    expect(callbacks).toBeLessThan(1_500);
  });

  test("propagates accumulator failures instead of misclassifying them as invalid rows", async () => {
    writeFileSync(usageLogPath(), line("callback-error"));
    const sentinel = new Error("accumulator failed");

    await expect(scanUsageLedgerCooperatively({
      onEntry: () => { throw sentinel; },
    })).rejects.toBe(sentinel);
  });
});

describe("usage ledger indexed row reader", () => {
  test("folds a single page cooperatively without retaining entries", async () => {
    const { options, ids, contents } = indexedFixture();
    expect(Buffer.byteLength(contents)).toBeLessThan(USAGE_LEDGER_BOUNDARY_DIGEST_BYTES);
    const seen: Array<[string, number]> = [];
    let elapsed = 0;
    let visitedAtTimer = -1;
    const clock = spyOn(performance, "now").mockImplementation(() => elapsed);
    const timer = setTimeout(() => { visitedAtTimer = seen.length; }, 0);
    try {
      const result = await readUsageLedgerRowsAtOffsets({
        ...options,
        onEntry(value, offset) { seen.push([value.requestId, offset]); elapsed += 10; },
      });
      expect(visitedAtTimer).toBeGreaterThan(0);
      expect(visitedAtTimer).toBeLessThan(ids.length);
      expect(seen).toEqual(ids.map((id, index) => [id, options.offsets[index]]));
      expect(result).toEqual({ entries: [], unreadableOffsets: [] });
    } finally {
      clearTimeout(timer);
      clock.mockRestore();
    }
  });

  test("cancels inside one page with the original reason and closes its descriptor", async () => {
    const { options, ids } = indexedFixture();
    const controller = new AbortController();
    const reason = new Error("cancel indexed page");
    let visited = 0;
    let elapsed = 0;
    const clock = spyOn(performance, "now").mockImplementation(() => elapsed);
    const opened = spyOn(fs, "openSync");
    const closed = spyOn(fs, "closeSync");
    const timer = setTimeout(() => controller.abort(reason), 0);
    try {
      await expect(readUsageLedgerRowsAtOffsets({
        ...options,
        signal: controller.signal,
        onEntry() { visited += 1; elapsed += 10; },
      })).rejects.toBe(reason);
      expect(visited).toBeGreaterThan(0);
      expect(visited).toBeLessThan(ids.length);
      const fd = opened.mock.results[0]?.value as number;
      expect(typeof fd).toBe("number");
      expect(closed).toHaveBeenCalledWith(fd);
      expect(() => fs.fstatSync(fd)).toThrow();
    } finally {
      clearTimeout(timer);
      closed.mockRestore();
      opened.mockRestore();
      clock.mockRestore();
    }
  });

  test("propagates a fold failure instead of treating the row as unreadable", async () => {
    const { options } = indexedFixture(2);
    const reason = new Error("indexed fold failed");
    let visited = 0;
    await expect(readUsageLedgerRowsAtOffsets({
      ...options,
      onEntry() { visited += 1; throw reason; },
    })).rejects.toBe(reason);
    expect(visited).toBe(1);
  });

  test("keeps the returned-array contract and selected row order without a fold callback", async () => {
    const { options, ids } = indexedFixture(5);
    const selected = [0, 2, 4];
    const result = await readUsageLedgerRowsAtOffsets({
      ...options,
      offsets: selected.map(index => options.offsets[index]!),
    });
    expect(result.entries).toEqual(selected.map(index => entry(ids[index]!)));
    expect(result.unreadableOffsets).toEqual([]);
  });

  test("rejects a rewrite plus append even when every selected row fits the cached read window", async () => {
    const { options, contents } = indexedFixture();
    expect(Buffer.byteLength(contents)).toBeLessThan(USAGE_LEDGER_BOUNDARY_DIGEST_BYTES);
    let elapsed = 0;
    let rewritten = false;
    const clock = spyOn(performance, "now").mockImplementation(() => elapsed);
    const timer = setTimeout(() => {
      writeFileSync(usageLogPath(), contents.replace("indexed-0", "changed-0") + line("appended"));
      rewritten = true;
    }, 0);
    try {
      await expect(readUsageLedgerRowsAtOffsets({
        ...options,
        onEntry() { elapsed += 10; },
      })).rejects.toMatchObject({ code: "usage_ledger_rebuild_required", reason: "content_changed" });
      expect(rewritten).toBe(true);
    } finally {
      clearTimeout(timer);
      clock.mockRestore();
    }
  });

  test("accepts a pure append while folding exactly the original selection once", async () => {
    const { options, ids } = indexedFixture();
    const seen: string[] = [];
    let elapsed = 0;
    let appended = false;
    const clock = spyOn(performance, "now").mockImplementation(() => elapsed);
    const timer = setTimeout(() => { appendFileSync(usageLogPath(), line("appended")); appended = true; }, 0);
    try {
      const result = await readUsageLedgerRowsAtOffsets({
        ...options,
        onEntry(value) { seen.push(value.requestId); elapsed += 10; },
      });
      expect(appended).toBe(true);
      expect(seen).toEqual(ids);
      expect(result).toEqual({ entries: [], unreadableOffsets: [] });
    } finally {
      clearTimeout(timer);
      clock.mockRestore();
    }
  });

  test.each(["replacement", "shrink", "rewrite-append", "abort"] as const)(
    "refuses %s delivered during cooperative verification",
    async kind => {
      const { options, contents, ids } = indexedFixture();
      const controller = new AbortController();
      const reason = new Error("cancel indexed verification");
      let visited = 0;
      let elapsed = 0;
      let mutationRan = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const clock = spyOn(performance, "now").mockImplementation(() => elapsed);
      const realRead = fs.readSync;
      const reads = spyOn(fs, "readSync").mockImplementation((...args: Parameters<typeof fs.readSync>) => {
        const result = realRead(...args);
        // Arm the race only after every row was folded and verification reads fresh bytes.
        if (visited === ids.length && timer === undefined) {
          elapsed += 10;
          timer = setTimeout(() => {
            if (kind === "replacement") {
              renameSync(usageLogPath(), `${usageLogPath()}.old`);
              writeFileSync(usageLogPath(), contents);
            } else if (kind === "shrink") {
              writeFileSync(usageLogPath(), line("short"));
            } else if (kind === "rewrite-append") {
              writeFileSync(usageLogPath(), contents.replace("indexed-0", "changed-0") + line("appended-again"));
            } else controller.abort(reason);
            mutationRan = true;
          }, 0);
        }
        return result;
      });
      try {
        const read = readUsageLedgerRowsAtOffsets({
          ...options,
          signal: controller.signal,
          onEntry() {
            visited += 1;
            // Force a verification pass while leaving every selected row unchanged.
            if (visited === ids.length) appendFileSync(usageLogPath(), line("appended"));
          },
        });
        if (kind === "abort") await expect(read).rejects.toBe(reason);
        else await expect(read).rejects.toMatchObject({
          code: "usage_ledger_rebuild_required",
          reason: kind === "replacement" ? "identity_mismatch" : kind === "shrink" ? "shrink" : "content_changed",
        });
        expect(mutationRan).toBe(true);
        expect(visited).toBe(ids.length);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        reads.mockRestore();
        clock.mockRestore();
      }
    },
  );

  test("honors cancellation from the final callback without needing another row or timer", async () => {
    const { options } = indexedFixture(1);
    const controller = new AbortController();
    const reason = new Error("cancel after final indexed row");
    await expect(readUsageLedgerRowsAtOffsets({
      ...options,
      signal: controller.signal,
      onEntry() { controller.abort(reason); },
    })).rejects.toBe(reason);
  });
});
