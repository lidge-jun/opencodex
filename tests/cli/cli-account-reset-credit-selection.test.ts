import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { handleAccountAuthCommand } from "../../src/cli/account-auth";
import type { RuntimeApiDeps } from "../../src/cli/runtime-api";

/**
 * Choosing one Codex reset credit by its opaque ID. The ID only travels with a
 * confirmed consume, rides beside (never in place of) operationId, and a bad
 * value fails before any POST instead of letting the server pick a credit.
 * A targeted spend goes to its own route: an older server ignores an unknown
 * `creditId` on `/consume` and would spend whichever credit it picks.
 */
type Captured = { method: string; path: string; body?: unknown };

const OP_ID = "11111111-1111-4111-8111-111111111111";
const CREDIT_ID = "rc_synthetic-01";
const GENERIC = "/api/codex-auth/reset-credits/consume";
const SELECTED = "/api/codex-auth/reset-credits/consume-selected";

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

/** `selectedRoute: false` models a server from before `/consume-selected`: it answers 404. */
function fake(calls: Captured[], selectedRoute = true): RuntimeApiDeps {
  return {
    baseUrl: "http://127.0.0.1:1",
    fetchImpl: (async (input, init) => {
      const url = new URL(String(input));
      calls.push({ method: init?.method ?? "GET", path: url.pathname,
        ...(init?.body === undefined ? {} : { body: JSON.parse(String(init.body)) }) });
      if (url.pathname === SELECTED && !selectedRoute) return Response.json({ error: "Not found" }, { status: 404 });
      return Response.json({ code: "reset", remaining: 1 });
    }) as typeof fetch,
  };
}

async function run(argv: string[], calls: Captured[], selectedRoute = true): Promise<number | null> {
  return handleAccountAuthCommand("reset-credits", argv, fake(calls, selectedRoute));
}

describe("account reset-credits --credit-id", () => {
  test("the credit id goes to consume-selected as creditId, beside operationId", async () => {
    const calls: Captured[] = [];
    expect(await run(["main", "--consume", "--yes", "--credit-id", CREDIT_ID, "--operation-id", OP_ID], calls)).toBe(0);
    expect(calls).toEqual([{ method: "POST", path: SELECTED, body: { accountId: "__main__", creditId: CREDIT_ID, operationId: OP_ID } }]);
  });

  test("a credit id without an operation id adds no operationId key", async () => {
    const calls: Captured[] = [];
    expect(await run(["acct-1", "--consume", "--yes", "--credit-id", CREDIT_ID], calls)).toBe(0);
    expect(calls).toEqual([{ method: "POST", path: SELECTED, body: { accountId: "acct-1", creditId: CREDIT_ID } }]);
  });

  test("omitting the flag keeps the legacy route and payload with no creditId key", async () => {
    const calls: Captured[] = [];
    expect(await run(["main", "--consume", "--yes"], calls)).toBe(0);
    expect(calls).toEqual([{ method: "POST", path: GENERIC, body: { accountId: "__main__" } }]);
  });

  test("an older server's 404 on consume-selected fails without a generic consume", async () => {
    const calls: Captured[] = [];
    expect(await run(["main", "--consume", "--yes", "--credit-id", CREDIT_ID, "--operation-id", OP_ID], calls, false)).not.toBe(0);
    // Falling back would let the old server spend a credit the operator did not choose.
    expect(calls.map(call => call.path)).toEqual([SELECTED]);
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
