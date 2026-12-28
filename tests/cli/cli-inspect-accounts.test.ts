/** `ocx inspect accounts`: the account diagnostics payload, its table and its refusals. */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { handleInspectCommand } from "../../src/cli/inspect";
import { accountDiagnosticsLines } from "../../src/cli/inspect-accounts";
import type { RuntimeApiDeps } from "../../src/cli/runtime-api";
import { getAccountSet, saveCredential } from "../../src/oauth/store";
import { handleAccountDiagnosticsRoutes, type AccountDiagnosticsRow } from "../../src/server/management/account-diagnostics-routes";
import type { OcxConfig } from "../../src/types";
import { createTempHome, type TempHome } from "../helpers/temp-home";

const config = {
  port: 0, defaultProvider: "xai",
  providers: { xai: { adapter: "openai-chat", baseUrl: "https://api.x.ai/v1", authMode: "oauth", models: ["grok-a"] } },
} as unknown as OcxConfig;
let home: TempHome;
let output: ReturnType<typeof spyOn>;
let errors: ReturnType<typeof spyOn>;
let calls: string[];
const deps: RuntimeApiDeps = {
  baseUrl: "http://127.0.0.1",
  fetchImpl: (async (input, init) => {
    const url = new URL(String(input));
    calls.push(url.pathname + url.search);
    return handleAccountDiagnosticsRoutes({ req: new Request(url, init), url, config }) ?? new Response(null, { status: 404 });
  }) as typeof fetch,
};
beforeEach(() => {
  home = createTempHome("ocx-cli-inspect-accounts-");
  calls = [];
  output = spyOn(console, "log").mockImplementation(() => {});
  errors = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => { output.mockRestore(); errors.mockRestore(); home.remove(); });
const printed = (): string => output.mock.calls.flat().join("\n");

test("reads the real route for one provider, as a table or as the payload", async () => {
  await saveCredential("xai", { access: "secret-access", refresh: "secret-refresh", expires: Date.now() + 3_600_000, accountId: "u", email: "user@example.com" } as never);
  const id = getAccountSet("xai")!.accounts[0]!.id;
  expect(await handleInspectCommand(["accounts", "--provider", "xai"], deps)).toBe(0);
  expect(calls).toEqual(["/api/oauth/accounts/diagnostics?provider=xai"]);
  const row = printed().split("\n")[1]!;
  expect(row).toStartWith(id);
  expect(row).toMatch(/ yes +1 of 1 +active /);
  output.mockClear();
  expect(await handleInspectCommand(["accounts", "--provider", "xai", "--json"], deps)).toBe(0);
  expect(JSON.parse(printed())).toMatchObject({ provider: "xai", models: ["grok-a"], accounts: [{ id, eligible: true }] });
  expect(printed()).not.toContain("secret-");
});

test("an unknown provider is a failed request, a missing one a usage error", async () => {
  expect(await handleInspectCommand(["accounts", "--provider", "not-a-provider"], deps)).toBe(1);
  expect(errors.mock.calls.flat().join("\n")).toContain("unknown oauth provider");
  calls = [];
  for (const argv of [["accounts"], ["accounts", "xai"], ["accounts", "--provider"], ["accounts", "--provider", "xai", "--bogus"]]) {
    expect(await handleInspectCommand(argv, deps)).toBe(2);
  }
  expect(calls).toEqual([]);
});

test("the table states why an account cannot serve", () => {
  const now = Date.now();
  const row: AccountDiagnosticsRow = { id: "a", active: false, paused: false, needsReauth: false, eligible: true, eligibleModels: null, lastRefresh: null, cooldownUntil: null, inFlight: 0 };
  const lines = accountDiagnosticsLines({ provider: "kiro", models: null, accounts: [
    row,
    { ...row, id: "b", eligible: false, eligibleModels: [], needsReauth: true, paused: true, atCapacity: true, inFlight: 2,
      cooldownUntil: now + 30 * 60_000, lastRefresh: { at: now - 3_600_000, ok: false, reason: "rejected", status: 401 } },
  ] }, now);
  expect(lines[1]).toMatch(/^a +yes +list unknown +- +- +0 +-$/);
  expect(lines[2]).toMatch(/^b +no +0 of 0 +paused, sign in again, at capacity +30m +2 +failed \(rejected 401\) 1h ago$/);
  expect(accountDiagnosticsLines({ provider: "kiro", models: null, accounts: [] }, now)).toEqual(["No stored account for kiro. Sign in with: ocx login kiro"]);
});
