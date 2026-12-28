/** A refused newer snapshot ends the queued Windows spill jobs without touching the continuations they were for. */
import { afterEach, beforeEach, describe, expect, spyOn, test, type Mock } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  awaitResponseSpillPublicationTailForTests, clearResponseStateForTests, configureResponseStatePersistence, expandPreviousResponseInput, flushResponseState,
  pendingResponseSpillMetricsForTests, rememberResponseState, responseStateMetrics, responseStatePersistenceMode, setResponseSpillShutdownBudgetForTests,
  setResponseStateByteCapForTests, setSpilledResponseByteCapForTests, sweepExpiredResponseStates, sweepOrphanedResponseSpills, evictOldestResponseContinuationForBudget,
} from "../../src/responses/state";
import { responseSpillDirectory } from "../../src/responses/spill-store";
import {
  resetHardenedStateForTests, setAsyncIcaclsRunnerForTests, setIcaclsRunnerForTests, setPlatformForTests,
} from "../../src/lib/windows-secret-acl";
import {
  resetWindowsPrincipalForTests, setAsyncWindowsPrincipalRunnerForTests, setWindowsPrincipalRunnerForTests,
} from "../../src/lib/windows-user-principal";
import { stateStoreFormat } from "../../src/state/format-guard";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const OK = { success: true, exitCode: 0, timedOut: false, stdout: "" };
const DENIED = { success: false, exitCode: 5, timedOut: false, stdout: "" };
const SID = { success: true, exitCode: 0, timedOut: false, stdout: "S-1-5-21-1-2-3-1001\nocx-test\n" };

describe("spill jobs after a newer snapshot was refused", () => {
  let home = "";
  let warn: Mock<typeof console.warn>;
  let answer: (result: typeof OK) => void = () => {};
  const priorHome = process.env.OPENCODEX_HOME;
  const snapshot = (): string => join(home, "responses-state.json");
  const files = (): string[] => existsSync(responseSpillDirectory()) ? readdirSync(responseSpillDirectory()) : [];
  const remember = (id: string): void => rememberResponseState({ model: "test/model", input: id + "x".repeat(6_000), store: false },
    { id, output: [], status: "completed" }, undefined, { force: true });
  const replays = (id: string): boolean => JSON.stringify(expandPreviousResponseInput({ previous_response_id: id, input: "again" })).includes(id + "xxx");

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), "ocx-spill-refusal-"));
    process.env.OPENCODEX_HOME = home;
    warn = spyOn(console, "warn").mockImplementation(() => {});
    configureResponseStatePersistence("disk");
    clearResponseStateForTests();
    setPlatformForTests("linux");
    remember("resp_saved");
    await flushResponseState();
    // From here on spills wait for the ACL command, as on Windows, until the test answers it.
    setPlatformForTests("win32");
    setWindowsPrincipalRunnerForTests(() => SID);
    setAsyncWindowsPrincipalRunnerForTests(async () => SID);
    setIcaclsRunnerForTests(() => DENIED);
    const gate = new Promise<typeof OK>(resolve => { answer = resolve; });
    setAsyncIcaclsRunnerForTests(() => gate);
  });

  afterEach(async () => {
    answer(DENIED);
    await awaitResponseSpillPublicationTailForTests();
    setResponseSpillShutdownBudgetForTests(null);
    setResponseStateByteCapForTests(null);
    setSpilledResponseByteCapForTests(null);
    setAsyncIcaclsRunnerForTests(null);
    setIcaclsRunnerForTests(null);
    setPlatformForTests(null);
    setWindowsPrincipalRunnerForTests(null);
    setAsyncWindowsPrincipalRunnerForTests(null);
    resetWindowsPrincipalForTests();
    resetHardenedStateForTests();
    clearResponseStateForTests();
    configureResponseStatePersistence("disk");
    warn.mockRestore();
    removeTreeWithRetry(home);
    if (priorHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = priorHome;
  });

  const all = ["resp_saved", "resp_second", "resp_third"];

  /** Spill jobs for all three continuations: the first one waits for its ACL command, the others behind it. */
  async function queueAll(): Promise<void> {
    setResponseStateByteCapForTests(1_000);
    remember("resp_second");
    remember("resp_third");
    expect(pendingResponseSpillMetricsForTests().count).toBe(all.length);
    // Large enough for all of them from now on, so only a spill job could take them out of memory.
    setResponseStateByteCapForTests(null);
    await Bun.sleep(0);
  }

  function refuse(): void {
    writeFileSync(snapshot(), JSON.stringify({ version: stateStoreFormat("responses-state").format + 1, states: [] }));
    sweepOrphanedResponseSpills();
    expect(responseStatePersistenceMode()).toBe("memory-only");
  }

  for (const [name, result] of [["fail", DENIED], ["succeed", OK]] as const) {
    test("continuations stay replayable when their jobs would " + name + " afterwards", async () => {
      await queueAll();
      refuse();
      const before = readFileSync(snapshot(), "utf8");
      const failures = responseStateMetrics().spillWriteFailures;
      answer(result);
      await awaitResponseSpillPublicationTailForTests();
      expect(all.filter(replays)).toEqual(all);
      expect(pendingResponseSpillMetricsForTests()).toEqual({ count: 0, bytes: 0 });
      expect(responseStateMetrics().spillWriteFailures).toBe(failures);
      expect(files()).toEqual([]);
      expect(readFileSync(snapshot(), "utf8")).toBe(before);
    });
  }

  test("making room for a job that finds the newer snapshot starts no job", async () => {
    setPlatformForTests("linux");
    setResponseStateByteCapForTests(1_000);
    remember("resp_spilled");
    setResponseStateByteCapForTests(null);
    await flushResponseState();
    remember("resp_second");
    expect(files().length).toBeGreaterThan(0);
    const kept = files();
    setPlatformForTests("win32");
    // Room for the job only once a spilled continuation is gone, and that removal checks the format.
    setSpilledResponseByteCapForTests(15_000);
    writeFileSync(snapshot(), JSON.stringify({ version: stateStoreFormat("responses-state").format + 1, states: [] }));
    expect(evictOldestResponseContinuationForBudget()).toBe(0);
    expect(responseStatePersistenceMode()).toBe("memory-only");
    expect(pendingResponseSpillMetricsForTests()).toEqual({ count: 0, bytes: 0 });
    answer(DENIED);
    await awaitResponseSpillPublicationTailForTests();
    expect([replays("resp_spilled"), replays("resp_second")]).toEqual([true, true]);
    expect(files()).toEqual(kept);
  });

  test("a disk limit that finds the newer snapshot removes no spilled continuation", async () => {
    setPlatformForTests("linux");
    setResponseStateByteCapForTests(1_000);
    remember("resp_second");
    remember("resp_third");
    await flushResponseState();
    const kept = files();
    expect(kept.length).toBeGreaterThanOrEqual(2);
    expect(all.filter(replays)).toEqual(all);
    writeFileSync(snapshot(), JSON.stringify({ version: stateStoreFormat("responses-state").format + 1, states: [] }));
    setSpilledResponseByteCapForTests(1);
    expect(sweepExpiredResponseStates()).toBe(0);
    expect(responseStatePersistenceMode()).toBe("memory-only");
    expect(all.filter(replays)).toEqual(all);
    expect(files()).toEqual(kept);
  });

  test("a continuation too large for memory goes alone when its job ends", async () => {
    const small = (id: string) => rememberResponseState({ model: "test/model", input: "tiny marker", store: false }, { id, output: [], status: "completed" }, undefined, { force: true });
    setResponseStateByteCapForTests(5_000);
    await Bun.sleep(0);
    small("resp_small");
    remember("resp_large");
    refuse();
    await Bun.sleep(0);
    expect(replays("resp_large")).toBe(false);
    expect(JSON.stringify(expandPreviousResponseInput({ previous_response_id: "resp_small", input: "again" }))).toContain("tiny marker");
  });

  test("a shutdown that is already draining the jobs keeps the continuations as well", async () => {
    await queueAll();
    setResponseSpillShutdownBudgetForTests({ totalMs: 60, fallbackReserveMs: 30 });
    const flushed = flushResponseState();
    refuse();
    await flushed;
    expect(all.filter(replays)).toEqual(all);
    expect(files()).toEqual([]);
  });
});
