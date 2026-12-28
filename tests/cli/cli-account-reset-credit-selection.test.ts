import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { handleAccountAuthCommand } from "../../src/cli/account-auth";
import type { RuntimeApiDeps } from "../../src/cli/runtime-api";

type Captured = { method: string; path: string };

const OP_ID = "11111111-1111-4111-8111-111111111111";
const CREDIT_ID = "rc_synthetic-01";
const RECEIPT = "uai1_" + "a".repeat(64);

let output: ReturnType<typeof spyOn>;
let errors: ReturnType<typeof spyOn>;
beforeEach(() => {
  output = spyOn(console, "log").mockImplementation(() => {});
  errors = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  output.mockRestore();
  errors.mockRestore();
});

async function run(argv: string[], calls: Captured[], withReceipt = true) {
  const deps: RuntimeApiDeps = {
    baseUrl: "http://127.0.0.1:1",
    fetchImpl: (async (input, init) => {
      const url = new URL(String(input));
      calls.push({ method: init?.method ?? "GET", path: url.pathname + url.search });
      return Response.json(withReceipt ? { credits: [], accountReceipt: RECEIPT } : { credits: [] });
    }) as typeof fetch,
  };
  return handleAccountAuthCommand("reset-credits", argv, deps);
}

describe("account reset-credits --credit-id", () => {
  test("confirmed inspection requires a receipt and never authorizes a spend", async () => {
    const calls: Captured[] = [];
    expect(await run(["main", "--confirm-account", "--json"], calls)).toBe(0);
    expect(JSON.parse(output.mock.calls[0]![0])).toEqual({ credits: [], accountReceipt: RECEIPT });
    const confirm = ["main", "--consume", "--yes", "--account-receipt", RECEIPT];
    expect(await run(confirm, calls)).toBe(2);
    expect(await run([...confirm, "--operation-id", OP_ID, "--credit-id", CREDIT_ID], calls)).toBe(2);
    expect(calls).toEqual([{ method: "GET", path: "/api/codex-auth/reset-credits?accountId=__main__&confirmAccount=1" }]);
    expect(JSON.stringify(errors.mock.calls)).not.toContain(RECEIPT);
  });

  test("an old server missing the receipt fails confirmed inspection after one GET", async () => {
    const calls: Captured[] = [];
    expect(await run(["main", "--confirm-account"], calls, false)).toBe(1);
    expect(calls).toEqual([{ method: "GET", path: "/api/codex-auth/reset-credits?accountId=__main__&confirmAccount=1" }]);
  });

  test("misplaced confirmation arguments and malformed receipts fail before the request", async () => {
    const calls: Captured[] = [];
    for (const flags of [["--account-receipt", RECEIPT], ["--consume", "--yes", "--account-receipt", "invalid"],
      ["--consume", "--confirm-account", "--yes"], ["--consume", "--account-receipt", RECEIPT]]) {
      expect(await run(["main", ...flags], calls)).toBe(2);
    }
    expect(calls).toEqual([]);
  });

  test("a complete selected credit request fails before dispatch", async () => {
    const calls: Captured[] = [];
    expect(await run(["main", "--consume", "--yes", "--credit-id", CREDIT_ID, "--operation-id", OP_ID], calls)).toBe(2);
    expect(calls).toEqual([]);
  });

  test("a credit id without an operation id is rejected before dispatch", async () => {
    const calls: Captured[] = [];
    expect(await run(["acct-1", "--consume", "--yes", "--credit-id", CREDIT_ID], calls)).toBe(2);
    expect(calls).toEqual([]);
  });

  test("a credit id without a confirmed consume is a usage error and sends nothing", async () => {
    const calls: Captured[] = [];
    for (const argv of [
      ["main", "--credit-id", CREDIT_ID],
      ["main", "--yes", "--credit-id", CREDIT_ID],
      ["main", "--consume", "--credit-id", CREDIT_ID],
    ]) expect(await run(argv, calls)).toBe(2);
    expect(calls).toEqual([]);
  });

  test("a malformed, missing, inline or repeated credit id fails locally with zero POST", async () => {
    const calls: Captured[] = [];
    const confirmed = ["main", "--consume", "--yes"];
    for (const tail of [
      ["--credit-id", ""],
      ["--credit-id", "   "],
      ["--credit-id", "has space"],
      ["--credit-id", "bell\u0007"],
      ["--credit-id", "x".repeat(257)],
      ["--credit-id"],
      ["--credit-id", "--json"],
      [`--credit-id=${CREDIT_ID}`],
      ["--credit-id", CREDIT_ID, "--credit-id", "rc_other"],
    ]) expect(await run([...confirmed, ...tail], calls)).toBe(2);
    expect(calls).toEqual([]);
  });
});
