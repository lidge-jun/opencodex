import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { clearComboSelectionState, clearComboTargetCooldowns } from "../../src/combos";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { clearAccountNeedsReauth } from "../../src/codex/account-runtime-state";
import { clearAccountQuota } from "../../src/codex/quota";
import { clearCodexUpstreamHealth } from "../../src/codex/routing";
import { noteSubagentModelFailure, resetSubagentModelFallbackStateForTests } from "../../src/codex/subagent-model-fallback";
import { clearResponseStateForTests, flushResponseState } from "../../src/responses/state";
import { handleResponses } from "../../src/server/responses";
import * as admission from "../../src/server/responses/combo-admission-snapshot";
import { clearRequestLogsForTests, type RequestLogContext } from "../../src/server/request-log";
import type { OcxConfig } from "../../src/types";
import { responsesSuccess } from "../helpers/combo-failover-upstream";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { createTempHome, type TempHome } from "../helpers/temp-home";

/**
 * Moves a Codex account namespace to another account at every point of a request where other code
 * can run, and checks which account each upstream send uses. Reads of the mapping that follow each
 * other without an await count as one point, because no config write can land between them. An
 * await added there later becomes a new point and is tested without changing this file.
 *
 * A Combo fixes its accounts when it takes its admission snapshot. A move after that may refuse the
 * request but never lets the new account serve it. A subagent fallback has no snapshot and fixes the
 * account with its route, which the request log records in the same step.
 */
const MODEL = "gpt-5.6-sol";
const FIRST = { provider: "team-a", model: MODEL };
const SECOND = { provider: "team-b", model: MODEL };
const ACCOUNTS = ["a", "b", "c"];
const MOVED = { "team-a": "pool-c", "team-b": "pool-b" };
const TOOL_OUTPUT = [{ type: "function_call_output", call_id: "call_1", output: "ok" }];

type Reply = (sends: number, model: string) => Response;
let temp: TempHome;
let releaseSpendHome: (() => void) | undefined;
let fetchSpy: ReturnType<typeof spyOn> | undefined;
let sends: string[] = [];
let reply: Reply;
const served: Reply = (_sends, model) => Response.json(responsesSuccess("served", model));

function resetState(): void {
  clearCodexUpstreamHealth();
  clearComboSelectionState();
  clearComboTargetCooldowns();
  clearAccountQuota();
  for (const account of ACCOUNTS) clearAccountNeedsReauth(`pool-${account}`);
  clearRequestLogsForTests();
  clearResponseStateForTests();
  resetSubagentModelFallbackStateForTests();
  sends = [];
}

beforeEach(() => {
  temp = createTempHome("ocx-combo-account-rebind-");
  releaseSpendHome = acquireOwnedSpendHome();
  resetState();
  for (const account of ACCOUNTS) {
    saveCodexAccountCredential(`pool-${account}`, {
      accessToken: `access-${account}`, refreshToken: `refresh-${account}`,
      expiresAt: Date.now() + 3_600_000, chatgptAccountId: `account-${account}`,
    });
  }
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (_input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const account = String(headers.get("chatgpt-account-id")).replace("account-", "");
    expect(headers.get("authorization")).toBe(`Bearer access-${account}`);
    sends.push(account);
    return reply(sends.length, MODEL);
  }) as typeof fetch);
});

afterEach(async () => {
  fetchSpy?.mockRestore();
  fetchSpy = undefined;
  await flushResponseState();
  resetState();
  releaseSpendHome?.();
  releaseSpendHome = undefined;
  await temp.removeAfterBackgroundWork();
});

function config(combo: Record<string, unknown>): OcxConfig {
  return {
    port: 0,
    defaultProvider: "openai",
    providers: { openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward", codexAccountMode: "pool" } },
    codexAccounts: ACCOUNTS.map(account => ({ id: `pool-${account}`, email: `${account}@example.test`, isMain: false })),
    activeCodexAccountId: "pool-a",
    codexAccountNamespaces: { "team-a": "pool-a", "team-b": "pool-b" },
    combos: { fixture: { strategy: "failover", ...combo } },
  } as unknown as OcxConfig;
}

function subagentConfig(): OcxConfig {
  const value = config({ quotaOnlyFallback: true, allowMeteredTargets: true, alias: "auto-model", targets: [FIRST] });
  value.providers.home = { adapter: "openai-chat", baseUrl: "https://home.example.test/v1", apiKey: "fixture", models: ["m0"] };
  value.subagentModelFallback = ["auto-model"];
  noteSubagentModelFailure("home/m0", "429", value);
  return value;
}

/** Applies the move just before read number `moveAt`, and reports which reads other code can precede. */
function watch(value: OcxConfig, moveAt: number) {
  let reads = 0;
  let turn = 0;
  let turnOfLastRead = -1;
  let scheduled = false;
  const points: number[] = [];
  let fixedAt = Infinity;
  const takeSnapshot = admission.snapshotComboAdmission;
  const snapshot = spyOn(admission, "snapshotComboAdmission").mockImplementation((...args) => {
    const taken = takeSnapshot(...args);
    fixedAt = Math.min(fixedAt, reads);
    return taken;
  });
  const log: RequestLogContext = { model: "", provider: "" };
  let decision: RequestLogContext["routeDecision"];
  Object.defineProperty(log, "routeDecision", {
    configurable: true, enumerable: true,
    get: () => decision,
    set(value: RequestLogContext["routeDecision"]) {
      decision = value;
      // Earlier decisions are for the model the client named, before the fallback replaced it.
      if ("subagentModelFallbackTo" in log) fixedAt = Math.min(fixedAt, reads);
    },
  });
  const onRead = (key: PropertyKey): void => {
    if (key !== "codexAccountNamespaces") return;
    reads += 1;
    if (turn !== turnOfLastRead) points.push(reads);
    turnOfLastRead = turn;
    if (!scheduled) {
      scheduled = true;
      queueMicrotask(() => { turn += 1; scheduled = false; });
    }
    if (reads === moveAt) value.codexAccountNamespaces = { ...MOVED };
  };
  const watched = new Proxy(value, {
    get(target, key, receiver) { onRead(key); return Reflect.get(target, key, receiver); },
    // The admission snapshot reads data properties through their descriptors.
    getOwnPropertyDescriptor(target, key) { onRead(key); return Reflect.getOwnPropertyDescriptor(target, key); },
  });
  return { watched, points, snapshot, log, fixed: () => moveAt > fixedAt };
}

function send(
  value: OcxConfig, model: string, input: unknown, headers: Record<string, string>,
  log: RequestLogContext = { model: "", provider: "" },
): Promise<Response> {
  return handleResponses(new Request("http://localhost/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json", "thread-id": "fixture-lane", ...headers },
    body: JSON.stringify({ model, input, stream: false }),
  }), value, log, { admission: { kind: "loopback", source: "loopback" } });
}

const SUBAGENT = { "x-openai-subagent": "collab_spawn" };
const busyOnce: Reply = (count, model) => count < 2 ? new Response("busy", { status: 503 }) : served(count, model);
const spentFirst: Reply = (count, model) => count > 1 ? served(count, model) : Response.json({
  error: { type: "usage_limit_reached", code: "usage_limit_reached", message: "The usage limit has been reached" },
}, { status: 429, headers: { "retry-after": "60" } });

test.each([
  { name: "a single target", make: () => config({ targets: [FIRST] }), stays: "a", moves: "c" },
  { name: "a single target with a retry", make: () => config({ targets: [FIRST] }), reply: busyOnce, stays: "a,a", moves: "c,c" },
  { name: "failover to a second target", make: () => config({ targets: [FIRST, SECOND] }), reply: spentFirst, stays: "a,b", moves: "c,b" },
  { name: "a tool-loop continuation", make: () => config({ quotaOnlyFallback: true, targets: [FIRST] }), stays: "a", continues: true },
  { name: "a subagent fallback", make: subagentConfig, model: "home/m0", headers: SUBAGENT, stays: "a", moves: "c" },
  { name: "a subagent fallback continuation", make: subagentConfig, model: "home/m0", headers: SUBAGENT, stays: "a", continues: true },
])("moving a namespace during $name never splits the request across accounts", async scenario => {
  const model = scenario.model ?? "combo/fixture";
  const headers: Record<string, string> = scenario.headers ?? {};
  const run = async (moveAt: number) => {
    resetState();
    const value = scenario.make();
    reply = served;
    if (scenario.continues) {
      const first = await send(value, model, "hello", headers);
      expect(first.status, await first.text()).toBe(200);
      sends = [];
    }
    reply = scenario.reply ?? served;
    const { watched, points, snapshot, log, fixed } = watch(value, moveAt);
    try {
      const response = await send(watched, model, scenario.continues ? TOOL_OUTPUT : "hello", headers, log);
      await response.text();
      return { accounts: sends.join(","), status: response.status, points, fixed: fixed() };
    } finally {
      snapshot.mockRestore();
    }
  };

  const unmoved = await run(0);
  expect(unmoved).toMatchObject({ accounts: scenario.stays, status: 200 });
  expect(unmoved.points.length).toBeGreaterThan(1);
  let started = false;
  for (const point of unmoved.points) {
    const { accounts, status, fixed } = await run(point);
    if (accounts === "") {
      expect(status, `point ${point}`).toBeGreaterThanOrEqual(400);
    } else if (accounts === scenario.stays) {
      started = true;
    } else {
      // The new account may only serve a request whose account was not fixed yet.
      expect({ point, accounts, fixed: started || fixed })
        .toEqual({ point, accounts: scenario.moves ?? "none, because the turn belongs to account a", fixed: false });
    }
  }
  expect(started).toBe(true);
}, 60_000);
