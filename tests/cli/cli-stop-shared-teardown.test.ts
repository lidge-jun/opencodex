import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  STOP_SUMMARY_SCHEMA,
  summarizeStopRun,
  type StopRunRecord,
  type StopSharedTeardownFailure,
} from "../../src/cli/stop-report";
import { restoreSharedClientStateAfterStop } from "../../src/cli/stop-restore";
import { clearRestoredStopReceipts, pruneRedundantStopReceipts } from "../../src/cli/stop-restore-guard";
import {
  claimPendingTeardown,
  clearPendingTeardown,
  listPendingTeardowns,
  pendingTeardownOutstanding,
  pendingTeardownPathFor,
  pendingTeardownsAreExactly,
  readPendingTeardown,
  selectRedundantPendingTeardowns,
  type OutstandingTeardown,
  type PendingTeardownReceipt,
} from "../../src/config/pending-teardown";
import { ConfigMutationLockError } from "../../src/config/mutation-lock";
import type { CodexNativeRestoreResult } from "../../src/codex/inject/restore";
import type { GrokInjectResult } from "../../src/grok/inject";

const originalHome = process.env.OPENCODEX_HOME;
const tempDirs: string[] = [];

function createTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "ocx-stop-shared-teardown-"));
  tempDirs.push(dir);
  process.env.OPENCODEX_HOME = dir;
  return dir;
}

afterEach(() => {
  if (originalHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = originalHome;
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function codexOk(message = "Codex config restored."): CodexNativeRestoreResult {
  return {
    success: true,
    message,
    artifacts: {
      config: { state: "ok", changed: true, action: "journal-restored", message },
      catalog: { state: "ok", changed: true, removed: 1, kept: 2, path: "/tmp/catalog.json", message: "Catalog restored." },
      history: { state: "ok", changed: false, rows: 0, files: 0, ejectedRows: 0, message: "No history pending." },
    },
  };
}

function codexCatalogBusy(): CodexNativeRestoreResult {
  return {
    success: false,
    message: "Codex config restored. Codex catalog could not be restored: busy. Codex resume history restoration was skipped.",
    artifacts: {
      config: { state: "ok", changed: true, action: "journal-restored", message: "Codex config restored." },
      catalog: { state: "failed", changed: false, removed: 0, kept: 0, path: "/tmp/catalog.json", message: "Codex catalog could not be restored: busy." },
      history: { state: "skipped", changed: false, rows: 0, files: 0, ejectedRows: 0, message: "Skipped." },
    },
  };
}

function codexConfigLocked(retryable = true): CodexNativeRestoreResult {
  return {
    success: false,
    message: "another opencodex process is writing Codex configuration — retry shortly",
    artifacts: {
      config: {
        state: "failed",
        changed: false,
        action: "failed",
        retryable,
        message: "another opencodex process is writing Codex configuration — retry shortly",
      },
      catalog: { state: "skipped", changed: false, removed: 0, kept: 0, path: null, message: "Skipped." },
      history: { state: "skipped", changed: false, rows: 0, files: 0, ejectedRows: 0, message: "Skipped." },
    },
  };
}

function makeReceipt(overrides: Partial<PendingTeardownReceipt> & { nonce: string }): PendingTeardownReceipt {
  return {
    ownerPid: 999991,
    createdAt: "2026-12-23T09:00:00.000Z",
    endpoint: { hostname: "127.0.0.1", port: 10100 },
    endpointSource: "exact",
    ...overrides,
  };
}

function writeRawReceipt(dir: string, receipt: PendingTeardownReceipt): void {
  writeFileSync(join(dir, `pending-teardown-${receipt.nonce}.json`), JSON.stringify(receipt, null, 2) + "\n");
}

function baseRecord(overrides: Partial<StopRunRecord> = {}): StopRunRecord {
  return {
    service: "absent",
    proxy: "stopped",
    sharedTeardown: "restored",
    inheritedTeardownBlocks: false,
    receiptClearFailed: false,
    ...overrides,
  };
}

describe("Issue #9674: shared teardown transient retry and structured diagnostics", () => {
  test("config and catalog share the delay budget without replaying restored config", async () => {
    let codexCalls = 0;
    const sleeps: number[] = [];
    const result = await restoreSharedClientStateAfterStop(() => {}, {
      sleep: async ms => { sleeps.push(ms); },
      retryDelaysMs: [10, 20],
      readConnection: () => ({ kind: "disconnected" }),
      hasLinkEvidence: async () => false,
      createGuard: () => ({ boundary: () => "restore", run: fn => fn() }),
      restoreCodex: async options => {
        if (++codexCalls === 1) return codexConfigLocked();
        expect(await options?.waitForCatalogRetry?.()).toBe(true);
        expect(await options?.waitForCatalogRetry?.()).toBe(false);
        return codexCatalogBusy();
      },
      stripGrok: (): GrokInjectResult => ({ ok: true, changed: false, message: "No Grok block." }),
    });

    expect(codexCalls).toBe(2);
    expect(sleeps).toEqual([10, 20]);
    expect(result.other).toBe(true);
    expect(result.historyOnly).toBe(false);
    expect(result.historyDeferred).toBe(false);
    expect(result.failures).toEqual([{ step: "codex-catalog", reason: "busy", retryable: true }]);
  });

  test("reports late catalog contention without replaying the completed write", async () => {
    const late = codexCatalogBusy();
    Object.assign(late.artifacts.catalog, { changed: true, removed: 1, retryable: false });
    let calls = 0;
    let waits = 0;
    const result = await restoreSharedClientStateAfterStop(() => {}, {
      sleep: async () => { waits++; },
      readConnection: () => ({ kind: "disconnected" }),
      hasLinkEvidence: async () => false,
      createGuard: () => ({ boundary: () => "restore", run: fn => fn() }),
      restoreCodex: async () => { calls++; return late; },
      stripGrok: () => ({ ok: true, changed: false, message: "No Grok block." }),
    });
    expect(calls).toBe(1);
    expect(waits).toBe(0);
    expect(result.failures).toEqual([{ step: "codex-catalog", reason: "busy", retryable: false }]);
  });

  test("retries transient Grok config lock and succeeds", async () => {
    let grokCalls = 0;
    const sleeps: number[] = [];
    const result = await restoreSharedClientStateAfterStop(() => {}, {
      sleep: async ms => { sleeps.push(ms); },
      retryDelaysMs: [10, 20],
      readConnection: () => ({ kind: "disconnected" }),
      hasLinkEvidence: async () => false,
      createGuard: () => ({ boundary: () => "restore", run: fn => fn() }),
      restoreCodex: async () => codexOk(),
      stripGrok: (): GrokInjectResult => {
        grokCalls += 1;
        if (grokCalls < 3) {
          return {
            ok: false,
            changed: false,
            retryable: true,
            skippedReason: "locked",
            message: "Grok config write refused: another OpenCodex writer is active; retry shortly.",
          };
        }
        return { ok: true, changed: true, message: "Removed the opencodex managed block from Grok config." };
      },
    });

    expect(grokCalls).toBe(3);
    expect(sleeps).toEqual([10, 20]);
    expect(result.other).toBe(false);
    expect(result.failures).toBeUndefined();
  });

  test("retries thrown ConfigMutationLockError during Codex restore and succeeds", async () => {
    let codexCalls = 0;
    const result = await restoreSharedClientStateAfterStop(() => {}, {
      sleep: async () => {},
      retryDelaysMs: [5, 10],
      readConnection: () => ({ kind: "disconnected" }),
      hasLinkEvidence: async () => false,
      createGuard: () => ({ boundary: () => "restore", run: fn => fn() }),
      restoreCodex: async () => {
        codexCalls += 1;
        if (codexCalls === 1) throw new ConfigMutationLockError("database is locked");
        return codexOk();
      },
      stripGrok: (): GrokInjectResult => ({ ok: true, changed: false, message: "No Grok block." }),
    });

    expect(codexCalls).toBe(2);
    expect(result.other).toBe(false);
    expect(result.failures).toBeUndefined();
  });

  test("does NOT retry non-retryable failures and returns closed per-substep diagnostics", async () => {
    let codexCalls = 0;
    let grokCalls = 0;
    const result = await restoreSharedClientStateAfterStop(() => {}, {
      sleep: async () => { throw new Error("should not sleep on non-retryable failure"); },
      retryDelaysMs: [10, 20],
      readConnection: () => ({ kind: "disconnected" }),
      hasLinkEvidence: async () => false,
      createGuard: () => ({ boundary: () => "restore", run: fn => fn() }),
      restoreCodex: async () => {
        codexCalls += 1;
        return {
          success: false,
          ownershipRefusal: "foreign-owner",
          message: "Codex home is bound to another OpenCodex home.",
          artifacts: {
            config: { state: "skipped", changed: false, action: "owned-fields-stripped", message: "Skipped." },
            catalog: { state: "skipped", changed: false, removed: 0, kept: 0, path: null, message: "Skipped." },
            history: { state: "skipped", changed: false, rows: 0, files: 0, ejectedRows: 0, message: "Skipped." },
          },
        };
      },
      stripGrok: (): GrokInjectResult => {
        grokCalls += 1;
        return {
          ok: false,
          changed: false,
          skippedReason: "orphaned-marker",
          message: "Grok config cleanup refused: found the opencodex begin marker without its end marker.",
        };
      },
    });

    expect(codexCalls).toBe(1);
    expect(grokCalls).toBe(1);
    expect(result.other).toBe(true);
    expect(result.failures).toEqual([
      { step: "codex-ownership", reason: "ownership-refused", retryable: false },
      { step: "grok-config", reason: "orphaned-marker", retryable: false },
    ]);
  });

  test("reports exhausted retryable failures with closed step/reason and retryable=true", async () => {
    let codexCalls = 0;
    const result = await restoreSharedClientStateAfterStop(() => {}, {
      sleep: async () => {},
      retryDelaysMs: [5, 10],
      readConnection: () => ({ kind: "disconnected" }),
      hasLinkEvidence: async () => false,
      createGuard: () => ({ boundary: () => "restore", run: fn => fn() }),
      restoreCodex: async () => {
        codexCalls += 1;
        return codexConfigLocked(true);
      },
      stripGrok: (): GrokInjectResult => ({ ok: true, changed: false, message: "No Grok block." }),
    });

    expect(codexCalls).toBe(3);
    expect(result.other).toBe(true);
    expect(result.failures).toEqual([
      { step: "codex-config", reason: "locked", retryable: true },
    ]);
  });

  test("summarizeStopRun surfaces sharedTeardownFailures only when sharedTeardown failed", () => {
    const failures: StopSharedTeardownFailure[] = [
      { step: "codex-catalog", reason: "busy", retryable: true },
      { step: "grok-config", reason: "locked", retryable: true },
    ];
    const failedSummary = summarizeStopRun(
      baseRecord({ sharedTeardown: "failed", sharedTeardownFailures: failures }),
      { failed: true, historyOnly: false, historyDeferred: false, exitCode: 1 },
    );
    expect(failedSummary.schema).toBe(STOP_SUMMARY_SCHEMA);
    expect(failedSummary.sharedTeardown).toBe("failed");
    expect(failedSummary.sharedTeardownFailures).toEqual(failures);
    expect(failedSummary.message).toBe(
      "The shared teardown failed (codex-catalog: busy, grok-config: locked); client configuration may still point at the stopped proxy.",
    );

    // Without failures array, message keeps exact historical wording and field is omitted.
    const plainFailed = summarizeStopRun(
      baseRecord({ sharedTeardown: "failed" }),
      { failed: true, historyOnly: false, historyDeferred: false, exitCode: 1 },
    );
    expect("sharedTeardownFailures" in plainFailed).toBe(false);
    expect(plainFailed.message).toBe(
      "The shared teardown failed; client configuration may still point at the stopped proxy.",
    );

    // Clean stop omits sharedTeardownFailures even if somehow attached to record.
    const clean = summarizeStopRun(
      baseRecord({ sharedTeardown: "restored", sharedTeardownFailures: failures }),
      { failed: false, historyOnly: false, historyDeferred: false, exitCode: 0 },
    );
    expect("sharedTeardownFailures" in clean).toBe(false);
  });
});

describe("Issue #9674: stale pending-teardown receipt deduplication and fail-closed invariants", () => {
  test("prunes 34 redundant abandoned receipts while keeping this run's exact receipt on disk", () => {
    const dir = createTempHome();
    const olderNonces: string[] = [];
    for (let i = 0; i < 34; i += 1) {
      const nonce = i.toString(16).padStart(32, "0");
      olderNonces.push(nonce);
      writeRawReceipt(dir, makeReceipt({
        nonce,
        createdAt: new Date(Date.UTC(2026, 11, 23, 8, 0, i)).toISOString(),
      }));
    }
    const current = claimPendingTeardown({ hostname: "127.0.0.1", port: 10100 }, "exact");
    const inherited = listPendingTeardowns().filter(
      read => read.state === "valid" && read.receipt.nonce !== current.nonce,
    );

    const pruned = pruneRedundantStopReceipts(inherited, olderNonces, current.nonce);
    expect(pruned.size).toBe(34);
    for (const nonce of olderNonces) {
      expect(pruned.has(nonce)).toBe(true);
      expect(existsSync(pendingTeardownPathFor(nonce))).toBe(false);
    }
    // Current receipt survives, so pendingTeardownOutstanding stays true and historyDeferred exclusivity holds.
    expect(existsSync(pendingTeardownPathFor(current.nonce))).toBe(true);
    expect(pendingTeardownOutstanding()).toBe(true);
    expect(pendingTeardownsAreExactly([current.nonce])).toBe(true);
  });

  test("without a current claim, keeps the newest valid exact receipt per distinct endpoint", () => {
    const dir = createTempHome();
    const n1 = "00000000000000000000000000000001";
    const n2 = "00000000000000000000000000000002";
    const n3 = "00000000000000000000000000000003";
    const nOtherPort = "00000000000000000000000000000004";
    const nOtherHost = "00000000000000000000000000000005";

    writeRawReceipt(dir, makeReceipt({ nonce: n1, createdAt: "2026-12-23T08:00:01.000Z" }));
    writeRawReceipt(dir, makeReceipt({ nonce: n2, createdAt: "2026-12-23T08:00:03.000Z" }));
    writeRawReceipt(dir, makeReceipt({ nonce: n3, createdAt: "2026-12-23T08:00:02.000Z" }));
    writeRawReceipt(dir, makeReceipt({
      nonce: nOtherPort,
      endpoint: { hostname: "127.0.0.1", port: 10200 },
      createdAt: "2026-12-23T08:00:01.000Z",
    }));
    writeRawReceipt(dir, makeReceipt({
      nonce: nOtherHost,
      endpoint: { hostname: "localhost", port: 10100 },
      createdAt: "2026-12-23T08:00:01.000Z",
    }));

    const reads = listPendingTeardowns();
    const pruned = pruneRedundantStopReceipts(reads, [n1, n2, n3, nOtherPort, nOtherHost], undefined);

    expect([...pruned].sort()).toEqual([n1, n3]);
    expect(pendingTeardownsAreExactly([n2, nOtherPort, nOtherHost])).toBe(true);
  });

  test("never prunes guessed, handover, link-fenced, digest-bearing, invalid, or unrecovered receipts", () => {
    const dir = createTempHome();
    const nPlain1 = "00000000000000000000000000000010";
    const nPlain2 = "00000000000000000000000000000011";
    const nGuessed = "00000000000000000000000000000012";
    const nHandover = "00000000000000000000000000000013";
    const nLinkFence = "00000000000000000000000000000014";
    const nLinkDigest = "00000000000000000000000000000015";
    const nUnrecovered = "00000000000000000000000000000016";
    const nInvalid = "00000000000000000000000000000017";

    writeRawReceipt(dir, makeReceipt({ nonce: nPlain1, createdAt: "2026-12-23T08:00:01.000Z" }));
    writeRawReceipt(dir, makeReceipt({ nonce: nPlain2, createdAt: "2026-12-23T08:00:02.000Z" }));
    writeRawReceipt(dir, makeReceipt({ nonce: nGuessed, endpointSource: "guessed" }));
    writeRawReceipt(dir, makeReceipt({ nonce: nHandover, handover: "update-restart" }));
    writeRawReceipt(dir, makeReceipt({ nonce: nLinkFence, ownerStartTime: "2026-12-23T08:00:00Z" }));
    writeRawReceipt(dir, makeReceipt({
      nonce: nLinkDigest,
      inheritedTeardownDigest: "a".repeat(64),
    }));
    writeRawReceipt(dir, makeReceipt({ nonce: nUnrecovered, createdAt: "2026-12-23T08:00:00.000Z" }));
    writeFileSync(join(dir, `pending-teardown-${nInvalid}.json`), "{broken json");

    const reads: OutstandingTeardown[] = listPendingTeardowns();
    // Only pass the nonces that would be in recoveredNonces (excludes nUnrecovered, nGuessed, nInvalid).
    // Even if special receipts appeared in recoveredNonces, selectRedundantPendingTeardowns must refuse them.
    const selected = selectRedundantPendingTeardowns(
      reads,
      [nPlain1, nPlain2, nGuessed, nHandover, nLinkFence, nLinkDigest],
      makeReceipt({ nonce: "ffffffffffffffffffffffffffffffff", endpointSource: "guessed" }),
    );
    // A guessed current receipt must NOT supersede nPlain2; only nPlain1 is superseded by nPlain2.
    expect(selected.redundant).toEqual([{ nonce: nPlain1, keeperNonce: nPlain2 }]);

    const pruned = pruneRedundantStopReceipts(
      reads,
      [nPlain1, nPlain2, nGuessed, nHandover, nLinkFence, nLinkDigest],
      undefined,
    );
    expect([...pruned]).toEqual([nPlain1]);
    for (const survivor of [nPlain2, nGuessed, nHandover, nLinkFence, nLinkDigest, nUnrecovered, nInvalid]) {
      expect(existsSync(pendingTeardownPathFor(survivor))).toBe(true);
    }
  });
});

describe("Issue #9674: Windows transient sharing retries on pending-teardown IO and receipt clear", () => {
  test("readPendingTeardown retries transient Windows EBUSY instead of marking receipt invalid", () => {
    const dir = createTempHome();
    const receipt = claimPendingTeardown({ hostname: "127.0.0.1", port: 10100 }, "exact");
    const raw = JSON.stringify(receipt, null, 2) + "\n";
    let attempts = 0;

    const read = readPendingTeardown(receipt.nonce, {
      platform: "win32",
      sleep: () => {},
      readFile: () => {
        attempts += 1;
        if (attempts < 3) {
          const err = new Error("busy") as NodeJS.ErrnoException;
          err.code = "EBUSY";
          throw err;
        }
        return raw;
      },
    });

    expect(attempts).toBe(3);
    expect(read).toEqual({ state: "valid", receipt });
    expect(existsSync(join(dir, `pending-teardown-${receipt.nonce}.json`))).toBe(true);
  });

  test("clearPendingTeardown retries transient Windows EACCES before succeeding", () => {
    createTempHome();
    const receipt = claimPendingTeardown({ hostname: "127.0.0.1", port: 10100 }, "exact");
    let attempts = 0;

    const cleared = clearPendingTeardown(receipt.nonce, {
      platform: "win32",
      sleep: () => {},
      unlink: () => {
        attempts += 1;
        if (attempts < 3) {
          const err = new Error("locked") as NodeJS.ErrnoException;
          err.code = "EACCES";
          throw err;
        }
      },
    });

    expect(attempts).toBe(3);
    expect(cleared).toBe(true);
  });

  test("clearRestoredStopReceipts retries pre-entry ConfigMutationLockError and clears receipts", () => {
    const dir = createTempHome();
    mkdirSync(dir, { recursive: true });
    const receipt = claimPendingTeardown({ hostname: "127.0.0.1", port: 10100 }, "exact");
    const record: Pick<StopRunRecord, "sharedTeardown" | "receiptClearFailed"> = {
      sharedTeardown: "restored",
      receiptClearFailed: false,
    };
    let lockCalls = 0;

    const failed = clearRestoredStopReceipts(record, [receipt.nonce], true, {
      sleep: () => {},
      withLock: fn => {
        lockCalls += 1;
        if (lockCalls < 3) throw new ConfigMutationLockError("database is locked");
        return fn();
      },
    });

    expect(lockCalls).toBe(3);
    expect(failed).toBe(false);
    expect(record.sharedTeardown).toBe("restored");
    expect(record.receiptClearFailed).toBe(false);
    expect(existsSync(pendingTeardownPathFor(receipt.nonce))).toBe(false);
  });

  test("classifies surviving Link route receipt failure with closed link-file-routing diagnostic", async () => {
    const result = await restoreSharedClientStateAfterStop(() => {}, {
      sleep: async () => {},
      retryDelaysMs: [5],
      readConnection: () => ({ kind: "disconnected" }),
      hasLinkEvidence: async () => true,
      createGuard: () => ({ boundary: () => "restore", run: fn => fn() }),
    });

    expect(result.other).toBe(true);
    expect(result.failures).toEqual([
      { step: "link-file-routing", reason: "link-receipt-remains", retryable: false },
    ]);
  });

  test("pruneRedundantStopReceipts refuses to unlink duplicates if the keeper disappears before lock entry", () => {
    const dir = createTempHome();
    const older = "00000000000000000000000000000021";
    const keeper = "00000000000000000000000000000022";
    writeRawReceipt(dir, makeReceipt({ nonce: older, createdAt: "2026-12-23T08:00:01.000Z" }));
    writeRawReceipt(dir, makeReceipt({ nonce: keeper, createdAt: "2026-12-23T08:00:02.000Z" }));

    const reads = listPendingTeardowns();
    const pruned = pruneRedundantStopReceipts(reads, [older, keeper], undefined, {
      withLock: fn => {
        // Simulate keeper disappearing before the critical section verifies it.
        rmSync(pendingTeardownPathFor(keeper), { force: true });
        return fn();
      },
    });

    expect(pruned.size).toBe(0);
    expect(existsSync(pendingTeardownPathFor(older))).toBe(true);
  });
});
