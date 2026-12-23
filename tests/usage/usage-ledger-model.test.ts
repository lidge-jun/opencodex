/** Several programs, pieces of rows, waits and faults in any order: see tests/helpers/usage-ledger-model.ts. */
import { expect, test } from "bun:test";
import { everyOrder, failureAfterStop, randomCase, situations, useLedgerModel } from "../helpers/usage-ledger-model";

useLedgerModel(process.platform === "win32");

const FIRST = Number(process.env.OCX_LEDGER_MODEL_SEED ?? 1);
const CASES = Number(process.env.OCX_LEDGER_MODEL_CASES ?? 500);
/** 1 tries every order, which takes hours in one process. OCX_LEDGER_MODEL_OFFSET splits it over several. */
const STRIDE = Number(process.env.OCX_LEDGER_MODEL_STRIDE ?? 1999);

test("random cases keep every row exactly once", async () => {
  const failed: string[] = [];
  const excused: Record<string, number> = {};
  let rows = 0;
  for (let seed = FIRST; seed < FIRST + CASES; seed += 1) {
    const model = await randomCase(seed);
    rows += model.rows.length;
    for (const [reason, count] of Object.entries(model.excused)) excused[reason] = (excused[reason] ?? 0) + count;
    if (model.problems.length === 0) continue;
    if (failed.length === 0) console.log(model.trace.join("\n"));
    failed.push("seed " + seed + ": " + model.problems.join("; "));
  }
  console.log(CASES + " cases from seed " + FIRST + ", " + rows + " rows, " + failed.length + " failed, not expected: " + JSON.stringify(excused));
  expect(failed.slice(0, 10)).toEqual([]);
}, 24 * 60 * 60_000);

test.each(situations)("a row in two pieces keeps its place in every order: %s", async situation => {
  const { cases, failed, excused, trace } = await everyOrder(situation, STRIDE, Number(process.env.OCX_LEDGER_MODEL_OFFSET ?? 0));
  if (trace.length > 0) console.log(trace.join("\n"));
  console.log(situation + ": " + cases + " orders, " + failed.length + " failed, not expected: " + JSON.stringify(excused));
  expect(failed.slice(0, 10)).toEqual([]);
}, 24 * 60 * 60_000);

test("what cannot be read once does not count as missing", async () => {
  const { cases, failed } = await failureAfterStop("restoring a renamed file");
  expect(cases).toBeGreaterThan(300);
  expect(failed.slice(0, 10)).toEqual([]);
}, 600_000);
