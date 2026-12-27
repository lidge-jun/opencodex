import { describe, expect, test } from "bun:test";
import { createSpendReservationLedger } from "../../src/lib/spend-reservation-ledger";
import {
  createShippedSpendLedger, spendCheckpoint, spendTestJournal, spendTestPolicy, testSpendSalt as salt,
} from "../helpers/shipped-spend-ledger";

const request = (sendId: string, inputTokens: number) =>
  ({ sendId, scopes: { poolId: "P" }, inputTokens, outputCeilingTokens: 0 });
const policy = spendTestPolicy();
const spent = spendCheckpoint([["P", 60, 0]]);
const annotation = { v: 2, kind: "annotation", ignorable: true, note: { nested: [1, null] } };
const open = (records: unknown[], overrides = {}) => {
  const journal = spendTestJournal(records);
  return { journal, ledger: createSpendReservationLedger({ journal, salt, policy: { ...policy, ...overrides }, now: () => 3 }) };
};

describe("spend journal records from a newer build", () => {
  test("an ignorable unknown record is skipped and the budget is still enforced", () => {
    // First, middle and final positions: a complete final record is not a torn tail.
    const { ledger } = open([annotation, spent, annotation, annotation]);
    expect(ledger.corruptRecords).toBe(0);
    expect(ledger.degraded).toBe(false);
    expect(ledger.snapshot("pool", "P")).toMatchObject({ settled: 60, reserved: 0, unresolved: 0 });
    expect(ledger.reserve(request("over", 41))).toMatchObject({
      reserved: false, denial: { reason: "spend-limit-exceeded", projected: 101, limit: 100 },
    });
    expect(ledger.reserve(request("fits", 40)).reserved).toBe(true);
    expect(ledger.reserve(request("next", 1))).toMatchObject({ reserved: false, denial: { reason: "spend-limit-exceeded" } });
  });

  test("the shipped 2.80.0 parser refused the same journal", () => {
    const ledger = createShippedSpendLedger({ journal: spendTestJournal([annotation, spent]), salt, policy, now: () => 3 });
    expect(ledger.corruptRecords).toBe(1);
    expect(ledger.reserve(request("fits", 40)).reserved).toBe(false);
  });

  test.each([
    ["no flag", { v: 1, kind: "annotation", at: 2 }],
    ["flag false", { v: 1, kind: "annotation", at: 2, ignorable: false }],
    ["flag as string", { v: 1, kind: "annotation", at: 2, ignorable: "true" }],
    ["flag as number", { v: 1, kind: "annotation", at: 2, ignorable: 1 }],
    ["nested flag", { v: 1, kind: "annotation", at: 2, meta: { ignorable: true } }],
    ["no kind", { v: 2, ignorable: true }],
    ["empty kind", { v: 2, kind: "", ignorable: true }],
    ["no version", { kind: "annotation", ignorable: true }],
    ["invalid version", { v: 0, kind: "annotation", ignorable: true }],
    ["array", [{ v: 2, kind: "annotation", ignorable: true }]],
    ["flag inside broken JSON", '{"v":2,"kind":"annotation","ignorable":true'],
  ])("an unrecognized record still refuses admission: %s", (_name, record) => {
    const { ledger } = open([spent, record, spendCheckpoint([["P", 60, 0]], 2)]);
    expect(ledger.corruptRecords).toBe(1);
    expect(ledger.reserve(request("fits", 40))).toMatchObject({ reserved: false, denial: { reason: "journal-corrupt" } });
  });

  test.each(["reserve", "dispatch", "settle", "lost", "abandon", "forget", "drop", "checkpoint"])(
    "the flag cannot hide a %s record this build cannot read", (kind) => {
      for (const v of [1, 2]) {
        const { ledger } = open([spent, { v, kind, ignorable: true }]);
        expect(ledger.corruptRecords).toBe(1);
        expect(ledger.reserve(request("fits", 40))).toMatchObject({ reserved: false, denial: { reason: "journal-corrupt" } });
      }
    });

  test("the flag does not stop a readable accounting record from counting", () => {
    const { ledger } = open([{ ...spendCheckpoint([["P", 100, 0]]), ignorable: true }]);
    expect(ledger.corruptRecords).toBe(0);
    expect(ledger.snapshot("pool", "P")?.settled).toBe(100);
    expect(ledger.reserve(request("any", 1)).reserved).toBe(false);
  });

  test("skipped records count toward compaction, which drops them and keeps the spend", () => {
    const { journal, ledger } = open([spent, annotation, annotation], { compactAfterRecords: 3 });
    expect(ledger.reserve(request("fits", 10)).reserved).toBe(true);
    expect(journal.lines).toHaveLength(1);
    expect(journal.lines[0]).not.toContain("annotation");
    const replay = createSpendReservationLedger({ journal, salt, policy, now: () => 4 });
    expect(replay.corruptRecords).toBe(0);
    expect(replay.snapshot("pool", "P")).toMatchObject({ settled: 60, unresolved: 10 });
  });
});

