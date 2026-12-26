import { describe, expect, test } from "bun:test";
import { CompactionLoopGuard, COMPACTION_PROGRESS_REQUESTS, RAPID_COMPACTION_WINDOW_MS } from "../../src/server/responses/compaction-loop-guard";

describe("rapid compaction circuit breaker", () => {
  test("three rapid compactions with 3-5 accepted requests between them stop before a fourth", () => {
    const guard = new CompactionLoopGuard();
    let now = 1000;
    const check = (compact: boolean) => guard.check({ lane: "a", task: "t", compact, limit: 3, now: now += 1000 });
    for (let round = 0; round < 3; round++) {
      expect(check(true).blocked).toBe(false);
      for (let count = 0; count < 3 + round; count++) check(false).accepted();
    }
    expect(check(true).blocked).toBe(true);
    expect(check(true).blocked).toBe(true);
    expect(check(false).blocked).toBe(false);
  });

  test("new task, explicit new turn, manual request, progress and cooldown independently reset", () => {
    for (const reset of ["task", "turn", "manual", "progress", "time"]) {
      const guard = new CompactionLoopGuard();
      const base = { lane: "a", task: "t", turn: "turn_1", compact: true, limit: 1, now: 1000 };
      expect(guard.check(base).blocked).toBe(false);
      expect(guard.check({ ...base, now: 2000 }).blocked).toBe(true);
      if (reset === "progress") for (let i = 0; i < COMPACTION_PROGRESS_REQUESTS; i++) guard.check({ ...base, compact: false, now: 3000 }).accepted();
      expect(guard.check({ ...base, now: reset === "time" ? 1000 + RAPID_COMPACTION_WINDOW_MS : 4000,
        ...(reset === "task" ? { task: "t2" } : {}), ...(reset === "turn" ? { turn: "turn_2" } : {}), manual: reset === "manual",
      }).blocked).toBe(false);
    }
  });

  test("failed/unaccepted requests and stale in-flight receipts cannot reset the circuit", () => {
    const guard = new CompactionLoopGuard();
    const base = { lane: "a", task: "old", compact: true, limit: 1, now: 1000 };
    const stale = guard.check({ ...base, compact: false });
    expect(guard.check(base).blocked).toBe(false);
    for (let i = 0; i < 20; i++) guard.check({ ...base, compact: false });
    expect(guard.check(base).blocked).toBe(true);
    expect(guard.check({ ...base, task: "new" }).blocked).toBe(false);
    for (let i = 0; i < 20; i++) stale.accepted();
    expect(guard.check({ ...base, task: "new" }).blocked).toBe(true);
  });

  test("the first explicit turn resets an exhausted chain, while omitted turns do not", () => {
    const guard = new CompactionLoopGuard();
    const base = { lane: "a", task: "t", compact: true, limit: 3, now: 1000 };
    for (let index = 0; index < 3; index++) expect(guard.check(base).blocked).toBe(false);
    expect(guard.check(base).blocked).toBe(true);
    expect(guard.check({ ...base, turn: "first_turn" }).blocked).toBe(false);
    expect(guard.check(base).blocked).toBe(false);
    expect(guard.check({ ...base, turn: "first_turn" }).blocked).toBe(false);
    expect(guard.check(base).blocked).toBe(true);
    expect(guard.check({ ...base, turn: "first_turn" }).blocked).toBe(true);
  });

  test("manual compaction resets without consuming the automatic allowance", () => {
    const guard = new CompactionLoopGuard();
    const base = { lane: "a", task: "t", compact: true, limit: 3, now: 1000 };
    for (let i = 0; i < 3; i++) expect(guard.check(base).blocked).toBe(false);
    expect(guard.check(base).blocked).toBe(true);
    expect(guard.check({ ...base, manual: true }).blocked).toBe(false);
    for (let i = 0; i < 3; i++) expect(guard.check(base).blocked).toBe(false);
    expect(guard.check(base).blocked).toBe(true);
  });

  test("lanes are isolated, accepted receipts are single-use, and memory has size/TTL limits", () => {
    const guard = new CompactionLoopGuard();
    const base = { lane: "a", task: "t", compact: true, limit: 1, now: 1000 };
    guard.check(base);
    const receipt = guard.check({ ...base, compact: false });
    for (let i = 0; i < 20; i++) receipt.accepted();
    expect(guard.check(base).blocked).toBe(true);
    expect(guard.check({ ...base, lane: "b" }).blocked).toBe(false);
    for (let i = 0; i < 1500; i++) guard.check({ ...base, lane: `lane_${i}` });
    expect(guard.size).toBe(1024);
    guard.check({ ...base, now: 31 * 60_000 });
    expect(guard.size).toBe(1);
  });
});
