/**
 * #10282 — Incremental delta journal and bounded compaction for `responses-state.json`.
 *
 * Covers:
 * - Active traffic over a large (>1 MiB) snapshot appends only dirty/deleted entries to
 *   `responses-state.json.delta.jsonl` without rewriting `responses-state.json`.
 * - Crash recovery replays base snapshot + puts/updates/deletes without shutdown flush.
 * - Crash-truncated trailing lines, corrupt lines, and digest-mismatched stale journals
 *   degrade safely without losing valid entries.
 * - Bounded compaction triggers on byte ceiling, record ceiling, empty store, and graceful
 *   shutdown (`flushResponseState`), unlinking the delta journal after atomic replace.
 * - Security/self-healing fallback when base snapshot or journal permissions/identity drift.
 * - Spill coordination: uncompacted journal spill stubs are recognized by read-only spill
 *   inspection and superseded spill unlinks drain safely after durable delta append.
 * - Memory-only mode (#10241) ignores and preserves pre-existing snapshot + delta journal pairs.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as atomicWrite from "../../src/config/atomic-write";
import {
  clearResponseStateForTests,
  clearResponseStateMemoryForTests,
  configureResponseStatePersistence,
  expandPreviousResponseInput,
  flushResponseState,
  inspectResponseSpillStorage,
  previousResponseReplayFailure,
  rememberResponseState,
  RESPONSE_TTL_MS,
  responseStatePersistMetricsForTests,
  runPendingResponseStatePersistForTests,
  setResponseStateByteCapForTests,
  setResponseStateDeltaCompactionThresholdsForTests,
  sweepExpiredResponseStates,
} from "../../src/responses/state";
import { responseSpillDirectory } from "../../src/responses/spill-store";
import { awaitResponseSpillPublicationTailForTests } from "../../src/responses/state/spill-queue";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const OWNER = "c".repeat(64);

function remember(id: string, text: string, opts: { thread?: string; owner?: string } = {}): void {
  rememberResponseState(
    { model: "test/model", input: text, store: false },
    { id, output: [{ type: "message", role: "assistant", content: `reply:${text}` }], status: "completed" },
    undefined,
    {
      force: true,
      ...(opts.thread ? { clientThreadId: opts.thread } : {}),
      ...(opts.owner ? { replayOwnerKey: opts.owner } : {}),
    },
  );
}

describe("responses-state incremental delta journal and bounded compaction (#10282)", () => {
  let home: string;
  let priorHome: string | undefined;
  let releaseSpend: () => void;
  let snapshot: string;
  let journal: string;

  beforeEach(() => {
    priorHome = process.env.OPENCODEX_HOME;
    home = mkdtempSync(join(tmpdir(), "ocx-state-delta-"));
    process.env.OPENCODEX_HOME = home;
    snapshot = join(home, "responses-state.json");
    journal = `${snapshot}.delta.jsonl`;
    releaseSpend = acquireOwnedSpendHome();
    configureResponseStatePersistence("disk");
    setResponseStateDeltaCompactionThresholdsForTests(null);
    setResponseStateByteCapForTests(null);
    clearResponseStateForTests();
  });

  afterEach(async () => {
    setResponseStateDeltaCompactionThresholdsForTests(null);
    setResponseStateByteCapForTests(null);
    configureResponseStatePersistence("disk");
    try {
      await flushResponseState();
    } finally {
      try {
        releaseSpend();
      } finally {
        clearResponseStateForTests();
        removeTreeWithRetry(home);
        if (priorHome === undefined) delete process.env.OPENCODEX_HOME;
        else process.env.OPENCODEX_HOME = priorHome;
      }
    }
  });

  /** Seed a realistic >1.5 MiB base snapshot using production thresholds. */
  async function seedLargeBaseSnapshot(count = 4, charCount = 250 * 1024): Promise<void> {
    for (let i = 0; i < count; i += 1) {
      remember(`resp_base_${i}`, `${i}:${"a".repeat(charCount)}`);
    }
    await flushResponseState();
    expect(existsSync(snapshot)).toBe(true);
    expect(existsSync(journal)).toBe(false);
    expect(statSync(snapshot).size).toBeGreaterThan(1 * 1024 * 1024);
  }

  test("active mutations over a large snapshot append small deltas without rewriting responses-state.json", async () => {
    await seedLargeBaseSnapshot();
    const past = new Date(Date.now() - 60_000);
    utimesSync(snapshot, past, past);
    const baseStatBefore = statSync(snapshot, { bigint: true });

    const atomicSpy = spyOn(atomicWrite, "atomicWriteFileAsync");
    try {
      for (let i = 0; i < 5; i += 1) {
        remember(`resp_inc_${i}`, `small-turn-${i}`);
        await runPendingResponseStatePersistForTests();
      }

      // Base snapshot was never rewritten across all 5 debounced persists!
      expect(atomicSpy).not.toHaveBeenCalled();
      const baseStatAfter = statSync(snapshot, { bigint: true });
      expect(baseStatAfter.ino).toBe(baseStatBefore.ino);
      expect(baseStatAfter.mtimeMs).toBe(baseStatBefore.mtimeMs);
      expect(baseStatAfter.size).toBe(baseStatBefore.size);

      // Delta journal holds only the 5 tiny appends (orders of magnitude smaller than the base snapshot).
      expect(existsSync(journal)).toBe(true);
      const journalStat = statSync(journal);
      expect(journalStat.size).toBeGreaterThan(0);
      expect(journalStat.size).toBeLessThan(16 * 1024);
      if (process.platform !== "win32") {
        expect(journalStat.mode & 0o777).toBe(0o600);
      }
      expect(responseStatePersistMetricsForTests().journalRecords).toBe(5);
    } finally {
      atomicSpy.mockRestore();
    }
  });

  test("crash recovery replays base snapshot plus delta puts, updates, and deletes without shutdown flush", async () => {
    setResponseStateDeltaCompactionThresholdsForTests({ enableFromBytes: 0, minCompactBytes: 256 * 1024, maxCompactBytes: 256 * 1024 });
    remember("resp_keep", "base-keep");
    remember("resp_update", "v1");
    remember("resp_expire", "will-expire");
    await flushResponseState();

    // Update one entry, add a new entry, and persist incrementally.
    remember("resp_update", "v2-updated");
    remember("resp_added", "brand-new");
    await runPendingResponseStatePersistForTests();
    expect(existsSync(journal)).toBe(true);

    // Expire the older base entries (keep resp_added by advancing just past base, or expire all base?
    // Set distinct timestamps by waiting 2 ms would be flaky; instead test delete via replacement + reload,
    // and test expiry deletion separately with a newer turn.)
    const nowSpy = spyOn(Date, "now").mockReturnValue(Date.now() + 10_000);
    try {
      remember("resp_newer", "survives-expiry");
      await runPendingResponseStatePersistForTests();
      // Expire entries created before nowSpy - 5_000 (resp_keep, resp_update, resp_expire, resp_added? wait: resp_added was before nowSpy).
      const expired = sweepExpiredResponseStates(Date.now() + RESPONSE_TTL_MS - 5_000);
      expect(expired).toBeGreaterThanOrEqual(1);
      await runPendingResponseStatePersistForTests();
      expect(existsSync(journal)).toBe(true);
    } finally {
      nowSpy.mockRestore();
    }

    // Simulate hard crash (no flushResponseState).
    clearResponseStateMemoryForTests();

    const expandedNewer = expandPreviousResponseInput({ previous_response_id: "resp_newer", input: "next" }) as { input: unknown[] };
    expect(JSON.stringify(expandedNewer.input)).toContain("survives-expiry");

    // Deleted/expired entry must NOT resurrect from the base snapshot.
    const expiredReq = { previous_response_id: "resp_expire", input: "after-crash" };
    const expandedExpired = expandPreviousResponseInput(expiredReq);
    expect(expandedExpired).toBe(expiredReq);
  });

  test("crash-truncated tail lines and corrupt lines are ignored while earlier committed deltas recover", async () => {
    setResponseStateDeltaCompactionThresholdsForTests({ enableFromBytes: 0, minCompactBytes: 256 * 1024, maxCompactBytes: 256 * 1024 });
    remember("resp_base", "base-data");
    await flushResponseState();

    remember("resp_good_1", "committed-1");
    await runPendingResponseStatePersistForTests();
    remember("resp_good_2", "committed-2");
    await runPendingResponseStatePersistForTests();
    expect(existsSync(journal)).toBe(true);

    // Append a corrupt line AND a crash-truncated trailing line without newline.
    appendFileSync(journal, "not-valid-json\n{\"v\":1,\"op\":\"put\",\"id\":\"resp_trunc");

    clearResponseStateMemoryForTests();
    const rBase = expandPreviousResponseInput({ previous_response_id: "resp_base", input: "x" }) as { input: unknown[] };
    const r1 = expandPreviousResponseInput({ previous_response_id: "resp_good_1", input: "x" }) as { input: unknown[] };
    const r2 = expandPreviousResponseInput({ previous_response_id: "resp_good_2", input: "x" }) as { input: unknown[] };
    expect(JSON.stringify(rBase.input)).toContain("base-data");
    expect(JSON.stringify(r1.input)).toContain("committed-1");
    expect(JSON.stringify(r2.input)).toContain("committed-2");

    const truncReq = { previous_response_id: "resp_trunc", input: "x" };
    expect(expandPreviousResponseInput(truncReq)).toBe(truncReq);
  });

  for (const [name, cut] of [
    ["a line that a crash cut short", () => appendFileSync(journal, "{\"v\":1,\"op\":\"put\",\"id\":\"resp_trunc")],
    ["a header that a crash cut short", () => truncateSync(journal, 10)],
  ] as const) test("a record is not appended to " + name, async () => {
    setResponseStateDeltaCompactionThresholdsForTests({ enableFromBytes: 0, minCompactBytes: 256 * 1024, maxCompactBytes: 256 * 1024 });
    remember("resp_base", "base-data");
    await flushResponseState();
    remember("resp_before", "before-crash");
    await runPendingResponseStatePersistForTests();
    cut();
    const before = statSync(journal).size > 10 ? [["resp_before", "before-crash"]] : [];
    clearResponseStateMemoryForTests();
    remember("resp_after", "after-crash");
    await runPendingResponseStatePersistForTests();
    clearResponseStateMemoryForTests();
    for (const [id, text] of [["resp_base", "base-data"], ...before, ["resp_after", "after-crash"]]) {
      expect(JSON.stringify(expandPreviousResponseInput({ previous_response_id: id, input: "x" }))).toContain(text!);
    }
  });

  test("a stale delta journal whose base digest does not match responses-state.json is ignored", async () => {
    setResponseStateDeltaCompactionThresholdsForTests({ enableFromBytes: 0, minCompactBytes: 256 * 1024, maxCompactBytes: 256 * 1024 });
    remember("resp_epoch1", "epoch-1");
    await flushResponseState();

    remember("resp_stale_delta", "stale-from-epoch-1");
    await runPendingResponseStatePersistForTests();
    const savedStaleJournal = readFileSync(journal);

    // Compact to a newer snapshot epoch, then plant the old journal back on disk
    // (simulating a crash between atomic snapshot rename and journal unlink).
    remember("resp_epoch2", "epoch-2");
    await flushResponseState();
    expect(existsSync(journal)).toBe(false);
    writeFileSync(journal, savedStaleJournal, { mode: 0o600 });

    // Even if we replace snapshot with a third snapshot lacking resp_stale_delta,
    // the mismatched journal must be ignored completely.
    const thirdSnapshot = JSON.stringify({
      version: 2,
      states: [[
        "resp_epoch3",
        {
          createdAt: Date.now(),
          items: [{ role: "user", content: "epoch-3" }],
          providerOutputStart: 1,
        },
      ]],
    });
    writeFileSync(snapshot, thirdSnapshot, { mode: 0o600 });

    clearResponseStateMemoryForTests();
    const r3 = expandPreviousResponseInput({ previous_response_id: "resp_epoch3", input: "x" }) as { input: unknown[] };
    expect(JSON.stringify(r3.input)).toContain("epoch-3");
    const staleReq = { previous_response_id: "resp_stale_delta", input: "x" };
    expect(expandPreviousResponseInput(staleReq)).toBe(staleReq);
  });

  test("bounded compaction folds journal into responses-state.json on byte ceiling, record ceiling, and shutdown flush", async () => {
    // 1. Record-count ceiling triggers compaction automatically.
    setResponseStateDeltaCompactionThresholdsForTests({
      enableFromBytes: 0,
      minCompactBytes: 1024 * 1024,
      maxCompactBytes: 1024 * 1024,
      maxRecords: 3,
    });
    remember("resp_c_base", "seed");
    await flushResponseState();

    remember("resp_c_1", "one");
    await runPendingResponseStatePersistForTests();
    remember("resp_c_2", "two");
    await runPendingResponseStatePersistForTests();
    expect(existsSync(journal)).toBe(true);
    expect(responseStatePersistMetricsForTests().journalRecords).toBe(2);

    // 4th record (2 existing + 2 new = 4 > maxRecords=3) triggers automatic compaction.
    remember("resp_c_3", "three");
    remember("resp_c_4", "four");
    await runPendingResponseStatePersistForTests();
    expect(existsSync(journal)).toBe(false);
    expect(responseStatePersistMetricsForTests().journalRecords).toBe(0);
    const afterRecordCompact = JSON.parse(readFileSync(snapshot, "utf8")) as { states: Array<[string, unknown]> };
    expect(afterRecordCompact.states.map(([id]) => id)).toEqual(
      expect.arrayContaining(["resp_c_base", "resp_c_1", "resp_c_2", "resp_c_3", "resp_c_4"]),
    );

    // 2. Byte ceiling triggers compaction automatically.
    setResponseStateDeltaCompactionThresholdsForTests({
      enableFromBytes: 0,
      minCompactBytes: 1024,
      maxCompactBytes: 1024,
      maxRecords: 100,
    });
    remember("resp_b_1", "small");
    await runPendingResponseStatePersistForTests();
    expect(existsSync(journal)).toBe(true);

    remember("resp_b_2", "x".repeat(2048));
    await runPendingResponseStatePersistForTests();
    expect(existsSync(journal)).toBe(false);
    const afterByteCompact = JSON.parse(readFileSync(snapshot, "utf8")) as { states: Array<[string, unknown]> };
    expect(afterByteCompact.states.map(([id]) => id)).toContain("resp_b_2");

    // 3. Age ceiling triggers compaction automatically.
    setResponseStateDeltaCompactionThresholdsForTests({
      enableFromBytes: 0,
      minCompactBytes: 1024 * 1024,
      maxCompactBytes: 1024 * 1024,
      maxRecords: 100,
      maxAgeMs: 1_000,
    });
    remember("resp_age_1", "age-1");
    await runPendingResponseStatePersistForTests();
    expect(existsSync(journal)).toBe(true);
    const futureNow = spyOn(Date, "now").mockReturnValue(Date.now() + 5_000);
    try {
      remember("resp_age_2", "age-2");
      await runPendingResponseStatePersistForTests();
      expect(existsSync(journal)).toBe(false);
      const afterAgeCompact = JSON.parse(readFileSync(snapshot, "utf8")) as { states: Array<[string, unknown]> };
      expect(afterAgeCompact.states.map(([id]) => id)).toEqual(expect.arrayContaining(["resp_age_1", "resp_age_2"]));
    } finally {
      futureNow.mockRestore();
    }

    // 4. Graceful shutdown (`flushResponseState`) compacts an active journal even with no pending timer.
    setResponseStateDeltaCompactionThresholdsForTests({
      enableFromBytes: 0,
      minCompactBytes: 1024 * 1024,
      maxCompactBytes: 1024 * 1024,
      maxRecords: 100,
      maxAgeMs: 30 * 60 * 1_000,
    });
    remember("resp_shutdown_delta", "compact-on-stop");
    await runPendingResponseStatePersistForTests();
    expect(existsSync(journal)).toBe(true);

    await flushResponseState();
    expect(existsSync(journal)).toBe(false);
    const afterShutdown = JSON.parse(readFileSync(snapshot, "utf8")) as { states: Array<[string, unknown]> };
    expect(afterShutdown.states.map(([id]) => id)).toContain("resp_shutdown_delta");
  });

  test.skipIf(process.platform === "win32")(
    "falls back to full atomic compaction when journal is symlinked or has broadened permissions",
    async () => {
      setResponseStateDeltaCompactionThresholdsForTests({ enableFromBytes: 0, minCompactBytes: 256 * 1024, maxCompactBytes: 256 * 1024 });
      remember("resp_sec_base", "base");
      await flushResponseState();

      // Create journal, then broaden its mode to 0o644.
      remember("resp_sec_1", "one");
      await runPendingResponseStatePersistForTests();
      expect(existsSync(journal)).toBe(true);
      chmodSync(journal, 0o644);

      remember("resp_sec_2", "two");
      await runPendingResponseStatePersistForTests();
      // Append refused -> fell back to atomic compaction and removed widened journal!
      expect(existsSync(journal)).toBe(false);
      expect(statSync(snapshot).mode & 0o777).toBe(0o600);
      expect(JSON.parse(readFileSync(snapshot, "utf8")).states.map(([id]: [string]) => id)).toContain("resp_sec_2");

      // Replace journal path with a symlink target before next write.
      const decoy = join(home, "decoy.txt");
      writeFileSync(decoy, "do-not-touch");
      remember("resp_sec_3", "three");
      await runPendingResponseStatePersistForTests();
      rmSync(journal, { force: true });
      symlinkSync(decoy, journal);

      remember("resp_sec_4", "four");
      await runPendingResponseStatePersistForTests();
      expect(readFileSync(decoy, "utf8")).toBe("do-not-touch");
      expect(existsSync(journal)).toBe(false);
      expect(JSON.parse(readFileSync(snapshot, "utf8")).states.map(([id]: [string]) => id)).toContain("resp_sec_4");
    },
  );

  test("uncompacted delta journal spill stubs remain owned during inspection and survive crash recovery", async () => {
    setResponseStateDeltaCompactionThresholdsForTests({ enableFromBytes: 0, minCompactBytes: 256 * 1024, maxCompactBytes: 256 * 1024 });
    // Entries above the resident cap go directly to spill. Windows publishes a spill off the event loop and
    // keeps the entry resident until then: persisting earlier would journal the payload, and a small resident
    // seed would be demoted to make room. So both entries spill, and each publication settles first.
    setResponseStateByteCapForTests(2_048);
    remember("resp_sp_base", "b".repeat(4_096));
    await awaitResponseSpillPublicationTailForTests();
    await flushResponseState();
    expect(inspectResponseSpillStorage().ownedFiles).toBe(1);

    // The base snapshot holds the first stub. This one is recorded only in the delta journal.
    remember("resp_sp_big", "s".repeat(4_096), { thread: "t-spill", owner: OWNER });
    await awaitResponseSpillPublicationTailForTests();
    await runPendingResponseStatePersistForTests();

    expect(existsSync(journal)).toBe(true);
    expect(existsSync(responseSpillDirectory())).toBe(true);

    // Simulate crash (before compaction); read-only spill inspection must still count the journaled spill as owned.
    clearResponseStateMemoryForTests();
    const inspection = inspectResponseSpillStorage();
    expect(inspection.files).toBe(2);
    expect(inspection.ownedFiles).toBe(2);
    expect(inspection.orphanFiles).toBe(0);

    // Reload from base snapshot + delta journal and materialize the spilled entry.
    const replayed = expandPreviousResponseInput(
      { previous_response_id: "resp_sp_big", input: "after-crash" },
      "t-spill",
      OWNER,
    ) as { input: unknown[] };
    expect(previousResponseReplayFailure(replayed)).toBeUndefined();
    expect(JSON.stringify(replayed.input)).toContain("s".repeat(100));

    // Replacing the spilled entry with a newer generation and appending the delta
    // drains the superseded spill file once the new stub is durable in the journal.
    remember("resp_sp_big", "n".repeat(4_096), { thread: "t-spill", owner: OWNER });
    await awaitResponseSpillPublicationTailForTests();
    await runPendingResponseStatePersistForTests();
    expect(existsSync(journal)).toBe(true);
    clearResponseStateMemoryForTests();
    const inspectionAfterReplace = inspectResponseSpillStorage();
    expect(inspectionAfterReplace.files).toBe(2);
    expect(inspectionAfterReplace.ownedFiles).toBe(2);
    expect(inspectionAfterReplace.orphanFiles).toBe(0);
    const replayedNew = expandPreviousResponseInput(
      { previous_response_id: "resp_sp_big", input: "after-replace" },
      "t-spill",
      OWNER,
    ) as { input: unknown[] };
    expect(previousResponseReplayFailure(replayedNew)).toBeUndefined();
    expect(JSON.stringify(replayedNew.input)).toContain("n".repeat(100));
  });

  test("memory-only mode (#10241) ignores and leaves a seeded snapshot + delta journal pair untouched", async () => {
    setResponseStateDeltaCompactionThresholdsForTests({ enableFromBytes: 0, minCompactBytes: 256 * 1024, maxCompactBytes: 256 * 1024 });
    remember("resp_mo_base", "base-secret", { thread: "t-mo", owner: OWNER });
    await flushResponseState();
    remember("resp_mo_delta", "delta-secret", { thread: "t-mo", owner: OWNER });
    await runPendingResponseStatePersistForTests();
    expect(existsSync(snapshot)).toBe(true);
    expect(existsSync(journal)).toBe(true);

    const past = new Date(Date.now() - 3_600_000);
    utimesSync(snapshot, past, past);
    utimesSync(journal, past, past);
    const snapBytes = readFileSync(snapshot);
    const snapMtime = statSync(snapshot).mtimeMs;
    const journalBytes = readFileSync(journal);
    const journalMtime = statSync(journal).mtimeMs;

    // Restart in memory-only mode.
    configureResponseStatePersistence("memory-only");
    clearResponseStateMemoryForTests();

    for (const id of ["resp_mo_base", "resp_mo_delta"]) {
      const req = { previous_response_id: id, input: "probe" };
      const res = expandPreviousResponseInput(req, "t-mo", OWNER);
      expect(res).toBe(req);
      expect(previousResponseReplayFailure(res)).toEqual({ code: "previous_response_not_found", reason: "missing" });
    }

    remember("resp_mo_live", "ram-only", { thread: "t-mo", owner: OWNER });
    await runPendingResponseStatePersistForTests();
    await flushResponseState();

    expect(readFileSync(snapshot)).toEqual(snapBytes);
    expect(statSync(snapshot).mtimeMs).toBe(snapMtime);
    expect(readFileSync(journal)).toEqual(journalBytes);
    expect(statSync(journal).mtimeMs).toBe(journalMtime);
  });
});
