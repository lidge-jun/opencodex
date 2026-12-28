import { afterEach, beforeEach, describe, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CODEX_WS_COOLDOWN_FAILURE_THRESHOLD,
  CODEX_WS_COOLDOWN_MAX_ENTRIES,
  CODEX_WS_COOLDOWN_PREFERENCE_MS,
  CODEX_WS_COOLDOWN_PROBE_LEASE_MS,
  CODEX_WS_COOLDOWN_WINDOW_MS,
  CodexWsCooldownPolicy,
  CodexWsCooldownTurn,
  codexWsCooldown,
  codexWsCooldownKey,
  resetCodexWsCooldownForTests,
  type CodexWsCooldownEvent,
} from "../../src/server/responses/codex-ws-cooldown";
import { providerFetch } from "../../src/server/responses/fetch-helpers";
import { readAttemptWire } from "../../src/server/responses/attempt-wire-marks";
import { handleResponses } from "../../src/server/responses";
import { codexWsCallerKey, setCodexWsIncrementalUpload } from "../../src/server/responses/codex-ws-incremental";
import { setCodexWsReuseAcrossTurns } from "../../src/config/codex-ws-reuse-setting";
import { codexWsPool } from "../../src/server/responses/codex-ws-pool";
import { codexWsExchange } from "../../src/server/responses/codex-ws-exchange";
import { CodexWsSession } from "../../src/server/responses/codex-ws-session";
import { prepareCodexWsRequest } from "../../src/server/responses/codex-ws-request";
import { clearAccountNeedsReauth } from "../../src/codex/auth-api";
import { clearPoolRotationState } from "../../src/codex/pool-rotation";
import { clearAccountQuota, setAccountQuotaFromParsed } from "../../src/codex/quota";
import { clearCodexUpstreamHealth, clearThreadAccountMap } from "../../src/codex/routing";
import { forgetRuntimeActiveCodexAccount } from "../../src/codex/routing/active-account";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { BOUNDED_WS_RUNTIME, streamingInit } from "../helpers/ws-upstream-fixtures";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const CODEX_URL = "https://chatgpt.com/backend-api/codex/responses";
const PROXY_ENV_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"] as const;
const BASE_TIME = Date.UTC(2026, 0, 1);

type Listener = (event: unknown) => void;
class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  static script: (ws: FakeWebSocket) => void = () => {};
  url: string;
  options?: { headers?: Record<string, string>; proxy?: string };
  sent: string[] = [];
  closed = false;
  listeners = new Map<string, Listener[]>();

  constructor(url: string, options?: { headers?: Record<string, string>; proxy?: string }) {
    this.url = url;
    this.options = options;
    FakeWebSocket.instances.push(this);
    queueMicrotask(() => FakeWebSocket.script(this));
  }
  addEventListener(type: string, listener: Listener) {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, listener: Listener) {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter(value => value !== listener));
  }
  emit(type: string, event: unknown = {}) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
  send(data: string) { this.sent.push(data); }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.emit("close", { code: 1000 });
  }
}

const RealWebSocket = globalThis.WebSocket;
const RealFetch = globalThis.fetch;
let savedProxyEnv: Record<string, string | undefined>;

function openAndFail(code = 1011) {
  return (ws: FakeWebSocket) => {
    ws.emit("open", {});
    ws.emit("close", { code });
  };
}

function openAndSucceed(ws: FakeWebSocket) {
  ws.emit("open", {});
  ws.emit("message", { data: JSON.stringify({ type: "response.created", response: { id: "r1" } }) });
  ws.emit("message", { data: JSON.stringify({ type: "response.completed", response: { id: "r1", status: "completed", output: [] } }) });
}

function installFakeWebSocket(script: (ws: FakeWebSocket) => void = openAndSucceed) {
  FakeWebSocket.script = script;
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
}

function completedSse(): Response {
  return new Response(`event: response.completed\ndata: ${JSON.stringify({
    type: "response.completed", response: { id: "http", status: "completed", output: [] },
  })}\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function installHttpStub(answer: () => Response = completedSse) {
  const calls: RequestInit[] = [];
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(init ?? {});
    return answer();
  }) as typeof fetch;
  return calls;
}

function at(ms: number): void {
  setSystemTime(new Date(BASE_TIME + ms));
}

function providerConfig(overrides: Partial<OcxProviderConfig> = {}): OcxProviderConfig {
  return {
    adapter: "openai-responses",
    baseUrl: "https://chatgpt.com/backend-api/codex",
    authMode: "forward",
    codexAccountMode: "pool",
    upstreamWebsocketCooldown: true,
    ...overrides,
  };
}

async function sendTurn(options: {
  account?: string;
  proxy?: string;
  provider?: Partial<OcxProviderConfig>;
  turn?: CodexWsCooldownTurn;
  body?: Record<string, unknown>;
  init?: RequestInit;
  window?: string;
  caller?: string;
} = {}) {
  if (options.proxy === undefined) delete process.env.HTTPS_PROXY;
  else process.env.HTTPS_PROXY = options.proxy;
  const wrapped = providerFetch(providerConfig(options.provider), BOUNDED_WS_RUNTIME, {
    providerName: "openai",
    account: options.account === undefined ? undefined : () => ({
      id: options.account!, scope: `codexAccounts.${options.account}.egress`,
    }),
    codexWsCooldown: options.turn,
    codexWsCaller: codexWsCallerKey(options.caller),
  });
  const init = options.init ?? streamingInit(options.body);
  if (options.window !== undefined) {
    init.headers = { ...(init.headers as Record<string, string>), "x-codex-window-id": options.window };
  }
  const response = await wrapped(CODEX_URL, init);
  let text = "";
  let textError: unknown;
  try { text = await response.text(); } catch (error) { textError = error; }
  return { response, status: response.status, text, textError };
}

async function directExchange(script: (ws: FakeWebSocket) => void, cooldown: {
  onSettlement?: (outcome: unknown) => void;
  onCooldownActivity?: () => void;
} = {}): Promise<{ status: number; text: string }> {
  installFakeWebSocket(script);
  const init = streamingInit();
  const prepared = prepareCodexWsRequest(CODEX_URL, init)!;
  const session = new CodexWsSession("wss://chatgpt.com/backend-api/codex/responses", prepared.headers, true);
  try {
    if (!session.busy) session.reserve();
    const response = await codexWsExchange({
      session, url: CODEX_URL, init, prepared,
      sseFallback: Object.assign(async () => { throw new Error("unexpected fallback"); }, { preconnect: globalThis.fetch.preconnect }),
      ...cooldown,
    });
    const text = await response.text();
    return { status: response.status, text };
  } finally {
    session.dispose();
  }
}

async function sendOutcome(options: Parameters<typeof sendTurn>[0] = {}) {
  try {
    return await sendTurn(options);
  } catch (error) {
    return { response: undefined, status: 0, text: "", textError: error };
  }
}

function totalWsSends(): number {
  return FakeWebSocket.instances.reduce((sum, ws) => sum + ws.sent.length, 0);
}

function installFakeSequence(scripts: Array<(ws: FakeWebSocket) => void>) {
  const queue = [...scripts];
  FakeWebSocket.script = ws => {
    const next = queue.shift() ?? openAndSucceed;
    next(ws);
  };
}

const KEY = (account = "A", egress = "proxy-1") => codexWsCooldownKey({
  account, destination: CODEX_URL, egress,
});

function openPreference(policy: CodexWsCooldownPolicy, key: string, now: number): void {
  const first = policy.begin(key, now);
  if (first.transport !== "wss") throw new Error("expected wss");
  policy.settle(first, { kind: "failure", closeCode: 1011, stage: "no-upstream-frame" }, now);
  const second = policy.begin(key, now);
  if (second.transport !== "wss") throw new Error("expected wss");
  policy.settle(second, { kind: "failure", closeCode: 1011, stage: "no-upstream-frame" }, now);
}

beforeEach(() => {
  savedProxyEnv = Object.fromEntries(PROXY_ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of PROXY_ENV_KEYS) delete process.env[key];
  FakeWebSocket.instances = [];
  FakeWebSocket.script = openAndSucceed;
  resetCodexWsCooldownForTests();
  setSystemTime(new Date(BASE_TIME));
});

afterEach(() => {
  setCodexWsIncrementalUpload(false);
  setCodexWsReuseAcrossTurns(false);
  codexWsPool.dispose();
  resetCodexWsCooldownForTests();
  setSystemTime();
  globalThis.WebSocket = RealWebSocket;
  globalThis.fetch = RealFetch;
  FakeWebSocket.instances = [];
  FakeWebSocket.script = openAndSucceed;
  for (const key of PROXY_ENV_KEYS) {
    if (savedProxyEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedProxyEnv[key];
  }
});

describe("Codex WebSocket cooldown policy state", () => {
  test("uses the proposed initial policy constants", () => {
    expect(CODEX_WS_COOLDOWN_WINDOW_MS).toBe(300_000);
    expect(CODEX_WS_COOLDOWN_FAILURE_THRESHOLD).toBe(2);
    expect(CODEX_WS_COOLDOWN_PREFERENCE_MS).toBe(120_000);
    expect(CODEX_WS_COOLDOWN_MAX_ENTRIES).toBe(512);
    expect(CODEX_WS_COOLDOWN_PROBE_LEASE_MS).toBe(90_000);
  });

  test("two distinct qualifying failures open a 120s preference; rolling-window exact boundary expires the oldest", () => {
    let now = 0;
    const events: CodexWsCooldownEvent[] = [];
    const policy = new CodexWsCooldownPolicy({ clock: () => now, emit: event => events.push(event) });
    const key = KEY("A", "route-1");
    const first = policy.begin(key, now);
    expect(first.transport).toBe("wss");
    policy.settle(first, { kind: "failure", closeCode: 1011, stage: "no-upstream-frame" }, now);
    // The same logical turn settled twice is still one distinct turn.
    policy.settle(first, { kind: "failure", closeCode: 1011, stage: "no-upstream-frame" }, now);
    expect(policy.begin(key, now).transport).toBe("wss");

    now = CODEX_WS_COOLDOWN_WINDOW_MS - 1;
    const second = policy.begin(key, now);
    expect(second.transport).toBe("wss");
    policy.settle(second, { kind: "failure", closeCode: 1011, stage: "no-upstream-frame" }, now);
    expect(policy.begin(key, now)).toEqual({ transport: "https", reason: "preference" });

    now += CODEX_WS_COOLDOWN_PREFERENCE_MS - 1;
    expect(policy.begin(key, now)).toEqual({ transport: "https", reason: "preference" });
    now += 1;
    const probe = policy.begin(key, now);
    expect(probe).toMatchObject({ transport: "wss", reason: "probe", probeGeneration: 1 });
    expect(policy.ownsProbeLease(probe)).toBe(true);
    expect(events.map(event => Object.keys(event).sort())).toEqual(
      events.map(() => ["closeCode", "reason", "stage", "transport"]),
    );

    // At exactly 300 seconds the first failure has aged out, so only the new failure counts.
    const boundaryKey = KEY("A", "boundary");
    let boundaryNow = 0;
    const boundaryPolicy = new CodexWsCooldownPolicy({ clock: () => boundaryNow, emit: () => {} });
    const b1 = boundaryPolicy.begin(boundaryKey, boundaryNow);
    boundaryPolicy.settle(b1, { kind: "failure", closeCode: 1011, stage: "no-upstream-frame" }, boundaryNow);
    boundaryNow = CODEX_WS_COOLDOWN_WINDOW_MS;
    const b2 = boundaryPolicy.begin(boundaryKey, boundaryNow);
    boundaryPolicy.settle(b2, { kind: "failure", closeCode: 1011, stage: "no-upstream-frame" }, boundaryNow);
    expect(boundaryPolicy.begin(boundaryKey, boundaryNow).transport).toBe("wss");
    boundaryNow += 1;
    const b3 = boundaryPolicy.begin(boundaryKey, boundaryNow);
    boundaryPolicy.settle(b3, { kind: "failure", closeCode: 1011, stage: "no-upstream-frame" }, boundaryNow);
    expect(boundaryPolicy.begin(boundaryKey, boundaryNow)).toEqual({ transport: "https", reason: "preference" });
  });

  test("simultaneous callers use HTTP while one generation-tagged probe is active; neutral releases it", () => {
    let now = 0;
    const policy = new CodexWsCooldownPolicy({ clock: () => now, emit: () => {} });
    const key = KEY();
    openPreference(policy, key, now);
    now += CODEX_WS_COOLDOWN_PREFERENCE_MS;
    const probe = policy.begin(key, now);
    expect(probe).toMatchObject({ transport: "wss", reason: "probe", probeGeneration: 1 });
    expect(policy.begin(key, now)).toEqual({ transport: "https", reason: "probe-active" });
    expect(policy.begin(key, now)).toEqual({ transport: "https", reason: "probe-active" });

    policy.settle(probe, { kind: "neutral", closeCode: null, stage: "protocol-refusal" }, now);
    expect(policy.snapshot(now)).toMatchObject({ activeLeases: 0, probes: 1 });
    const next = policy.begin(key, now);
    expect(next).toMatchObject({ transport: "wss", reason: "probe", probeGeneration: 2 });
    // The old generation is stale after replacement.
    policy.settle(probe, { kind: "failure", closeCode: 1011, stage: "no-upstream-frame" }, now);
    expect(policy.begin(key, now)).toEqual({ transport: "https", reason: "probe-active" });
    policy.settle(next, { kind: "success", closeCode: null }, now);
    expect(policy.snapshot(now)).toEqual({ size: 0, activeLeases: 0, preferences: 0, probes: 0 });
    expect(policy.begin(key, now)).toMatchObject({ transport: "wss", reason: "normal", probeGeneration: null });
  });

  test("a qualifying probe failure reopens; abandoned leases reclaim at the exchange deadline", () => {
    let now = 0;
    const policy = new CodexWsCooldownPolicy({ clock: () => now, emit: () => {} });
    const key = KEY();
    openPreference(policy, key, now);
    now += CODEX_WS_COOLDOWN_PREFERENCE_MS;
    const probe = policy.begin(key, now);
    expect(probe).toMatchObject({ transport: "wss", probeGeneration: 1 });
    now += CODEX_WS_COOLDOWN_PROBE_LEASE_MS;
    // The exchange deadline is exact: an expired lease is reclaimed and replaced.
    const replacement = policy.begin(key, now);
    expect(replacement).toMatchObject({ transport: "wss", reason: "probe", probeGeneration: 2 });
    // A stale callback from the abandoned generation cannot clear or reopen the new lease.
    policy.settle(probe, { kind: "success", closeCode: null }, now);
    policy.settle(probe, { kind: "failure", closeCode: 1011, stage: "no-upstream-frame" }, now);
    expect(policy.begin(key, now)).toEqual({ transport: "https", reason: "probe-active" });
    policy.settle(replacement, { kind: "failure", closeCode: 1011, stage: "no-upstream-frame" }, now);
    expect(policy.begin(key, now)).toEqual({ transport: "https", reason: "preference" });
    now += CODEX_WS_COOLDOWN_PREFERENCE_MS - 1;
    expect(policy.begin(key, now)).toEqual({ transport: "https", reason: "preference" });
    now += 1;
    expect(policy.begin(key, now)).toMatchObject({ transport: "wss", reason: "probe", probeGeneration: 3 });
  });

  test("probe lease renewal follows a live prelude and stale generations stay isolated", () => {
    let now = 0;
    const events: CodexWsCooldownEvent[] = [];
    const policy = new CodexWsCooldownPolicy({ clock: () => now, emit: event => events.push(event) });
    const key = KEY();
    openPreference(policy, key, now);
    now += CODEX_WS_COOLDOWN_PREFERENCE_MS;
    const startedAt = now;
    const probe = policy.begin(key, now);
    expect(probe).toMatchObject({ transport: "wss", reason: "probe", probeGeneration: 1 });

    now = startedAt + 80_000;
    expect(policy.renewProbeLease(probe, now)).toBe(true);
    now = startedAt + 100_000; // Past the original 90s deadline, inside the renewed lease.
    expect(policy.begin(key, now)).toEqual({ transport: "https", reason: "probe-active" });
    now = startedAt + CODEX_WS_COOLDOWN_PROBE_LEASE_MS + 80_000 - 1;
    expect(policy.begin(key, now)).toEqual({ transport: "https", reason: "probe-active" });
    now += 1;
    const replacement = policy.begin(key, now);
    expect(replacement).toMatchObject({ transport: "wss", reason: "probe", probeGeneration: 2 });
    expect(policy.renewProbeLease(probe, now)).toBe(false);
    policy.settle(probe, { kind: "success", closeCode: null }, now);
    expect(events.at(-1)).toEqual({ transport: "wss", reason: "stale", stage: "setup", closeCode: null });
    expect(policy.begin(key, now)).toEqual({ transport: "https", reason: "probe-active" });
    expect(policy.renewProbeLease(replacement, now)).toBe(true);
    policy.settle(replacement, { kind: "success", closeCode: null }, now);
    expect(policy.snapshot(now)).toEqual({ size: 0, activeLeases: 0, preferences: 0, probes: 0 });
  });

  test("a matching-generation terminal outcome settles after lease expiry without replacement", () => {
    let now = 0;
    const policy = new CodexWsCooldownPolicy({ clock: () => now, emit: () => {} });
    const successKey = KEY("expired-success", "route-1");
    openPreference(policy, successKey, now);
    now += CODEX_WS_COOLDOWN_PREFERENCE_MS;
    const successProbe = policy.begin(successKey, now);
    expect(successProbe).toMatchObject({ transport: "wss", reason: "probe", probeGeneration: 1 });
    now += CODEX_WS_COOLDOWN_PROBE_LEASE_MS + 5_000;
    policy.settle(successProbe, { kind: "success", closeCode: null }, now);
    expect(policy.snapshot(now)).toEqual({ size: 0, activeLeases: 0, preferences: 0, probes: 0 });

    const failureKey = KEY("expired-failure", "route-2");
    openPreference(policy, failureKey, now);
    now += CODEX_WS_COOLDOWN_PREFERENCE_MS;
    const failureProbe = policy.begin(failureKey, now);
    expect(failureProbe).toMatchObject({ transport: "wss", reason: "probe", probeGeneration: 1 });
    now += CODEX_WS_COOLDOWN_PROBE_LEASE_MS + 5_000;
    policy.settle(failureProbe, { kind: "failure", closeCode: 1011, stage: "no-upstream-frame" }, now);
    expect(policy.begin(failureKey, now)).toEqual({ transport: "https", reason: "preference" });
    now += CODEX_WS_COOLDOWN_PREFERENCE_MS;
    expect(policy.begin(failureKey, now)).toMatchObject({ transport: "wss", reason: "probe", probeGeneration: 2 });
  });

  test("events, keys and snapshots never expose private route identity", () => {
    const account = "stored-account-6f1a";
    const destination = "https://private-destination.example/backend?tenant=secret";
    const egress = "http://user:secret-pass@proxy.example.test:8443";
    const caller = codexWsCallerKey("private-principal-9c3d");
    const key = codexWsCooldownKey({ caller, window: "private-window-7b2c", account, destination, egress });
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    let now = 0;
    const events: CodexWsCooldownEvent[] = [];
    const policy = new CodexWsCooldownPolicy({ clock: () => now, emit: event => events.push(event) });
    openPreference(policy, key, now);
    now += CODEX_WS_COOLDOWN_PREFERENCE_MS;
    const probe = policy.begin(key, now);
    expect(probe.transport).toBe("wss");
    policy.settle(probe, { kind: "failure", closeCode: 1011, stage: "no-upstream-frame" }, now);
    const exposed = JSON.stringify({ key, events, snapshot: policy.snapshot(now) });
    for (const secret of ["private-principal-9c3d", "private-window-7b2c", account, destination, egress, "secret-pass", "private-destination"]) {
      expect(exposed).not.toContain(secret);
    }
    expect(events.every(event =>
      Object.keys(event).sort().join(",") === "closeCode,reason,stage,transport")).toBe(true);
  });

  test("successful WS completion clears state; normal HTTP preference keeps failure history logical", () => {
    let now = 0;
    const policy = new CodexWsCooldownPolicy({ clock: () => now, emit: () => {} });
    const key = KEY();
    const failure = policy.begin(key, now);
    policy.settle(failure, { kind: "failure", closeCode: 1011, stage: "no-upstream-frame" }, now);
    const success = policy.begin(key, now + 1000);
    policy.settle(success, { kind: "success", closeCode: null }, now + 1000);
    expect(policy.snapshot(now + 1000)).toEqual({ size: 0, activeLeases: 0, preferences: 0, probes: 0 });
    // One failure remains until its window ages; neutral completion does not clear it.
    const again = policy.begin(key, now + 1000);
    policy.settle(again, { kind: "neutral", closeCode: null, stage: "after-response-started" }, now + 1000);
    const second = policy.begin(key, now + 1001);
    policy.settle(second, { kind: "failure", closeCode: 1011, stage: "no-upstream-frame" }, now + 1001);
    expect(policy.begin(key, now + 1002).transport).toBe("wss");
  });

  test("a successful turn does not invalidate other same-epoch decisions", () => {
    let now = 0;
    const policy = new CodexWsCooldownPolicy({ clock: () => now, emit: () => {} });
    const key = KEY();
    const a = policy.begin(key, now);
    const b = policy.begin(key, now);
    const c = policy.begin(key, now);
    policy.settle(a, { kind: "success", closeCode: null }, now);
    policy.settle(b, { kind: "failure", closeCode: 1011, stage: "no-upstream-frame" }, now);
    policy.settle(c, { kind: "failure", closeCode: 1011, stage: "no-upstream-frame" }, now);
    expect(policy.begin(key, now)).toEqual({ transport: "https", reason: "preference" });
  });

  test("late success from an ordinary turn cannot release an active probe lease", () => {
    let now = 0;
    const events: CodexWsCooldownEvent[] = [];
    const policy = new CodexWsCooldownPolicy({ clock: () => now, emit: event => events.push(event) });
    const key = KEY();
    // This turn began before the preference opened; it may answer much later.
    const late = policy.begin(key, now);
    expect(late).toMatchObject({ transport: "wss", reason: "normal" });
    if (late.transport !== "wss") throw new Error("expected ordinary wss decision");
    openPreference(policy, key, now);
    now += CODEX_WS_COOLDOWN_PREFERENCE_MS;
    const probe = policy.begin(key, now);
    expect(probe).toMatchObject({ transport: "wss", reason: "probe", probeGeneration: 1 });
    policy.settle(late, { kind: "success", closeCode: null }, now);
    expect(policy.begin(key, now)).toMatchObject({ transport: "https", reason: "probe-active" });
    expect(policy.snapshot(now)).toEqual({ size: 1, activeLeases: 1, preferences: 0, probes: 1 });
    policy.settle(probe, { kind: "failure", closeCode: 1011, stage: "no-upstream-frame" }, now);
    expect(policy.begin(key, now)).toMatchObject({ transport: "https", reason: "preference" });
  });

  test("a probe decision owns its lease only while that exact unexpired generation is active", () => {
    let now = 0;
    const policy = new CodexWsCooldownPolicy({ clock: () => now, emit: () => {} });
    const key = KEY();
    openPreference(policy, key, now);
    now += CODEX_WS_COOLDOWN_PREFERENCE_MS;
    const probe = policy.begin(key, now);
    expect(policy.ownsProbeLease(probe)).toBe(true);
    now += CODEX_WS_COOLDOWN_PROBE_LEASE_MS;
    expect(policy.ownsProbeLease(probe)).toBe(false);
    const replacement = policy.begin(key, now);
    expect(policy.ownsProbeLease(probe)).toBe(false);
    expect(policy.ownsProbeLease(replacement)).toBe(true);
  });

  test("an abandoned probe stops occupying capacity at its lease deadline", () => {
    const policy = new CodexWsCooldownPolicy({ maxEntries: 1, probeLeaseMs: 10, emit: () => {} });
    const key = KEY("abandoned");
    openPreference(policy, key, 0);
    const start = CODEX_WS_COOLDOWN_PREFERENCE_MS;
    expect(policy.begin(key, start).reason).toBe("probe");
    expect(policy.begin(KEY("next"), start + 9).reason).toBe("capacity");
    expect(policy.begin(KEY("next"), start + 10).reason).toBe("normal");
  });

  test("bounded map evicts an idle record and bypasses new keys when saturated by active leases", () => {
    let now = 0;
    const events: CodexWsCooldownEvent[] = [];
    const policy = new CodexWsCooldownPolicy({
      clock: () => now, maxEntries: 2, probeLeaseMs: 1_000_000,
      emit: event => events.push(event),
    });
    // key1 is idle, so it makes room for key3. Its failure is still inside the window.
    const k1 = KEY("one");
    const d1 = policy.begin(k1, now);
    policy.settle(d1, { kind: "failure", closeCode: 1011, stage: "no-upstream-frame" }, now);
    // key2 holds an active probe lease across the eviction.
    const k2 = KEY("two");
    openPreference(policy, k2, now);
    now += CODEX_WS_COOLDOWN_PREFERENCE_MS;
    const probe2 = policy.begin(k2, now);
    expect(probe2.transport).toBe("wss");
    now += 1_000;
    const k3 = KEY("three");
    const k3Decision = policy.begin(k3, now);
    expect(k3Decision.transport).toBe("wss");
    policy.settle(k3Decision, { kind: "neutral", closeCode: null, stage: "cancelled" }, now);
    expect(policy.snapshot(now)).toMatchObject({ size: 2, activeLeases: 1 });
    // Fill the remaining slot with another active lease; a new key bypasses without evicting either lease.
    const k4 = KEY("four");
    const k4First = policy.begin(k4, now);
    policy.settle(k4First, { kind: "failure", closeCode: 1011, stage: "no-upstream-frame" }, now);
    const k4Second = policy.begin(k4, now);
    policy.settle(k4Second, { kind: "failure", closeCode: 1011, stage: "no-upstream-frame" }, now);
    now += CODEX_WS_COOLDOWN_PREFERENCE_MS;
    const probe4 = policy.begin(k4, now);
    expect(probe4.transport).toBe("wss");
    expect(policy.snapshot(now)).toMatchObject({ size: 2, activeLeases: 2 });
    const bypass = policy.begin(KEY("five"), now);
    expect(bypass).toMatchObject({ transport: "wss", reason: "capacity", bypass: true });
    expect(policy.snapshot(now)).toMatchObject({ size: 2, activeLeases: 2 });
    expect(events.at(-1)).toEqual({ transport: "wss", reason: "capacity", stage: "decision", closeCode: null });
  });

  test("an expired idle record is evicted before a live one that was used longer ago", () => {
    const policy = new CodexWsCooldownPolicy({ maxEntries: 2, emit: () => {} });
    const fail = (key: string, now: number) => policy.settle(policy.begin(key, now), { kind: "failure", closeCode: 1011, stage: "no-upstream-frame" }, now);
    const live = KEY("live"), expired = KEY("expired");
    fail(live, 0);
    policy.settle(policy.begin(expired, 100_000), { kind: "neutral", closeCode: null, stage: "cancelled" }, 100_000);
    // The map is full. Going by last use alone would drop the live record and forget its failure.
    policy.settle(policy.begin(KEY("new"), 200_000), { kind: "neutral", closeCode: null, stage: "cancelled" }, 200_000);
    fail(live, 200_000);
    expect(policy.begin(live, 200_000)).toEqual({ transport: "https", reason: "preference" });
  });

  test("settlement is idempotent and stale completion after replacement is ignored", () => {
    let now = 0;
    const policy = new CodexWsCooldownPolicy({ clock: () => now, emit: () => {} });
    const key = KEY();
    openPreference(policy, key, now);
    now += CODEX_WS_COOLDOWN_PREFERENCE_MS;
    const first = policy.begin(key, now);
    policy.settle(first, { kind: "neutral", closeCode: null, stage: "cancelled" }, now);
    policy.settle(first, { kind: "failure", closeCode: 1011, stage: "no-upstream-frame" }, now);
    expect(policy.begin(key, now)).toMatchObject({ transport: "wss", reason: "probe", probeGeneration: 2 });
  });

  test("a neutral pre-send fallback does not consume the logical turn's failure budget", () => {
    let now = 0;
    const policy = new CodexWsCooldownPolicy({ clock: () => now, emit: () => {} });
    const key = KEY();
    const firstTurn = new CodexWsCooldownTurn();
    const firstDecision = firstTurn.decide(key, policy);
    policy.settle(firstDecision, { kind: "neutral", closeCode: null, stage: "fallback" }, now);
    const retried = firstTurn.decide(key, policy);
    expect(retried).toEqual(firstDecision);
    policy.settle(retried, { kind: "failure", closeCode: 1011, stage: "no-upstream-frame" }, now + 1);
    // A duplicate settlement of the same logical turn still counts once.
    policy.settle(retried, { kind: "failure", closeCode: 1011, stage: "no-upstream-frame" }, now + 2);
    const check = policy.begin(key, now + 3);
    expect(check.transport).toBe("wss");
    policy.settle(check, { kind: "neutral", closeCode: null, stage: "fallback" }, now + 3);

    const secondTurn = new CodexWsCooldownTurn();
    const secondDecision = secondTurn.decide(key, policy);
    policy.settle(secondDecision, { kind: "neutral", closeCode: null, stage: "fallback" }, now + 4);
    const secondRetry = secondTurn.decide(key, policy);
    expect(secondRetry).toEqual(secondDecision);
    policy.settle(secondRetry, { kind: "failure", closeCode: 1011, stage: "no-upstream-frame" }, now + 5);
    expect(policy.begin(key, now + 6)).toEqual({ transport: "https", reason: "preference" });
  });
});

describe("providerFetch cooldown integration", () => {
  test("WS, WS, HTTP for account A; account B, alternate egress, explicit HTTP and disabled flag are unaffected; HTTP failure keeps the preference", async () => {
    const http = installHttpStub(completedSse);
    installFakeWebSocket(openAndFail());
    at(0);
    const first = await sendTurn({ account: "A", proxy: "http://proxy-1.test:8080" });
    expect(first.status).toBe(502);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(FakeWebSocket.instances[0]!.sent).toHaveLength(1);
    expect(FakeWebSocket.instances[0]!.options?.proxy).toBe("http://proxy-1.test:8080");

    at(1000);
    const second = await sendTurn({ account: "A", proxy: "http://proxy-1.test:8080" });
    expect(second.status).toBe(502);
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(FakeWebSocket.instances[1]!.sent).toHaveLength(1);

    // Preference opens for 120s: no WS dial, only HTTP.
    const third = await sendTurn({ account: "A", proxy: "http://proxy-1.test:8080" });
    expect(third.status).toBe(200);
    expect(third.text).toContain("response.completed");
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(http).toHaveLength(1);

    // HTTP failure supplies no WS evidence and does not clear the preference.
    installHttpStub(() => new Response("unavailable", { status: 503 }));
    const httpFailure = await sendTurn({ account: "A", proxy: "http://proxy-1.test:8080" });
    expect(httpFailure.status).toBe(503);
    expect(FakeWebSocket.instances).toHaveLength(2);
    // Another account and another egress route have separate keys.
    installHttpStub(completedSse);
    installFakeWebSocket(openAndSucceed);
    const otherAccount = await sendTurn({ account: "B", proxy: "http://proxy-1.test:8080" });
    expect(otherAccount.status).toBe(200);
    expect(FakeWebSocket.instances).toHaveLength(3);
    const otherEgress = await sendTurn({ account: "A", proxy: "http://proxy-2.test:8080" });
    expect(otherEgress.status).toBe(200);
    expect(FakeWebSocket.instances).toHaveLength(4);
    // The preference still holds for A on egress 1 after the other route's success.
    const stillHttp = await sendTurn({ account: "A", proxy: "http://proxy-1.test:8080" });
    expect(stillHttp.status).toBe(200);
    expect(FakeWebSocket.instances).toHaveLength(4);
    // Explicit HTTP wins over WS selection.
    const explicitHttp = await sendTurn({
      account: "A", proxy: "http://proxy-1.test:8080", provider: { upstreamWebsocket: false },
    });
    expect(explicitHttp.status).toBe(200);
    expect(FakeWebSocket.instances).toHaveLength(4);
    // Disabling the flag rolls back to ordinary WS selection even while state exists.
    const disabled = await sendTurn({
      account: "A", proxy: "http://proxy-1.test:8080", provider: { upstreamWebsocketCooldown: false },
    });
    expect(disabled.status).toBe(200);
    expect(FakeWebSocket.instances).toHaveLength(5);
    // Direct mode is not canonical pooled traffic: it neither consults nor clears the preference.
    const direct = await sendTurn({
      account: "A", proxy: "http://proxy-1.test:8080", provider: { codexAccountMode: "direct" },
    });
    expect(direct.status).toBe(200);
    expect(FakeWebSocket.instances).toHaveLength(6);
    const stillPreferredAfterDirect = await sendTurn({ account: "A", proxy: "http://proxy-1.test:8080" });
    expect(stillPreferredAfterDirect.status).toBe(200);
    expect(FakeWebSocket.instances).toHaveLength(6);
  });

  test("exact rolling-window and preference-expiry boundaries are enforced", async () => {
    const http = installHttpStub(completedSse);
    installFakeWebSocket(openAndFail());
    // At the rolling-window boundary the oldest failure has expired.
    at(0);
    await sendTurn({ account: "boundary-rolling", proxy: "http://proxy-1.test:8080" });
    at(CODEX_WS_COOLDOWN_WINDOW_MS);
    await sendTurn({ account: "boundary-rolling", proxy: "http://proxy-1.test:8080" });
    installFakeWebSocket(openAndSucceed);
    const healthy = await sendTurn({ account: "boundary-rolling", proxy: "http://proxy-1.test:8080" });
    expect(healthy.status).toBe(200);
    expect(FakeWebSocket.instances).toHaveLength(3);

    // Preference expires at exactly 120000: the probe is allowed then, not one millisecond earlier.
    const started = CODEX_WS_COOLDOWN_WINDOW_MS + 10;
    at(started);
    installFakeWebSocket(openAndFail());
    await sendTurn({ account: "boundary-pref", proxy: "http://proxy-1.test:8080" });
    await sendTurn({ account: "boundary-pref", proxy: "http://proxy-1.test:8080" });
    const wsAfterOpen = FakeWebSocket.instances.length;
    const httpBefore = http.length;
    at(started + CODEX_WS_COOLDOWN_PREFERENCE_MS - 1);
    const before = await sendTurn({ account: "boundary-pref", proxy: "http://proxy-1.test:8080" });
    expect(before.status).toBe(200);
    expect(FakeWebSocket.instances).toHaveLength(wsAfterOpen);
    expect(http).toHaveLength(httpBefore + 1);
    installFakeWebSocket(openAndSucceed);
    at(started + CODEX_WS_COOLDOWN_PREFERENCE_MS);
    const probe = await sendTurn({ account: "boundary-pref", proxy: "http://proxy-1.test:8080" });
    expect(probe.status).toBe(200);
    expect(FakeWebSocket.instances).toHaveLength(wsAfterOpen + 1);
    expect(http).toHaveLength(httpBefore + 1);
  });

  test("a healthy conversation cannot clear another window's failures on the same account", async () => {
    const http = installHttpStub(completedSse);
    installFakeWebSocket(openAndFail());
    at(0);
    expect((await sendTurn({ account: "A", proxy: "http://proxy-1.test:8080", window: "failing-window" })).status).toBe(502);
    at(1_000);
    installFakeWebSocket(openAndSucceed);
    expect((await sendTurn({ account: "A", proxy: "http://proxy-1.test:8080", window: "healthy-window" })).status).toBe(200);
    at(2_000);
    installFakeWebSocket(openAndFail());
    expect((await sendTurn({ account: "A", proxy: "http://proxy-1.test:8080", window: "failing-window" })).status).toBe(502);
    const after = await sendTurn({ account: "A", proxy: "http://proxy-1.test:8080", window: "failing-window" });
    expect(after.status).toBe(200);
    expect(FakeWebSocket.instances).toHaveLength(3);
    expect(http).toHaveLength(1);
    installFakeWebSocket(openAndSucceed);
    expect((await sendTurn({ account: "A", proxy: "http://proxy-1.test:8080", window: "healthy-window" })).status).toBe(200);
    expect(FakeWebSocket.instances).toHaveLength(4);
  });

  test.each([
    ["the same window id", "shared-window"], ["no window id", undefined], ["an invalid window id", "x".repeat(257)],
  ])("one caller's disconnects never move another caller on the same account to HTTP (%s)", async (_case, window) => {
    const http = installHttpStub(completedSse);
    const turn = (caller?: string) => sendTurn({ account: "A", proxy: "http://proxy-1.test:8080", window, caller });
    installFakeWebSocket(openAndFail());
    at(0);
    for (let i = 0; i < 2; i++) expect((await turn("key-1")).status).toBe(502);
    installFakeWebSocket(openAndSucceed);
    // Another key and a request without a key both stay on WebSocket, and their success clears nothing.
    for (const other of ["key-2", undefined]) expect((await turn(other)).status).toBe(200);
    expect({ sockets: FakeWebSocket.instances.length, http: http.length }).toEqual({ sockets: 4, http: 0 });
    expect((await turn("key-1")).status).toBe(200);
    expect({ sockets: FakeWebSocket.instances.length, http: http.length }).toEqual({ sockets: 4, http: 1 });
  });

  test("the caller stays with a submission that retries on another account", async () => {
    installHttpStub(completedSse);
    installFakeWebSocket(openAndFail());
    at(0);
    for (let i = 0; i < 2; i++) {
      // As the alternate-account retry does: it passes the shared turn, but no caller of its own.
      const turn = new CodexWsCooldownTurn(codexWsCallerKey("key-1"));
      expect((await sendTurn({ account: "B", proxy: "http://proxy-1.test:8080", turn })).status).toBe(502);
    }
    installFakeWebSocket(openAndSucceed);
    await sendTurn({ account: "B", proxy: "http://proxy-1.test:8080" });
    expect(FakeWebSocket.instances).toHaveLength(3);
    await sendTurn({ account: "B", proxy: "http://proxy-1.test:8080", caller: "key-1" });
    expect(FakeWebSocket.instances).toHaveLength(3);
  });

  test("an HTTP turn after repeated disconnects records why, and its body is sent once", async () => {
    const http = installHttpStub(completedSse);
    installFakeWebSocket(openAndFail());
    at(0);
    for (let i = 0; i < 2; i++) await sendTurn({ account: "A" });
    const sentBefore = totalWsSends();
    const turn = await sendTurn({ account: "A" });
    expect(readAttemptWire(turn.response)).toMatchObject({ transport: "https", wsFallback: "recent-disconnects" });
    expect({ http: http.length, ws: totalWsSends() - sentBefore }).toEqual({ http: 1, ws: 0 });
  });

  test("a refused or failed HTTP turn is not sent again", async () => {
    const http = installHttpStub(() => { throw new TypeError("fixture network error"); });
    installFakeWebSocket(openAndFail());
    at(0);
    for (let i = 0; i < 2; i++) await sendTurn({ account: "A" });
    const sentBefore = totalWsSends();
    expect((await sendOutcome({ account: "A" })).textError).toMatchObject({ message: "fixture network error" });
    expect({ http: http.length, ws: totalWsSends() - sentBefore }).toEqual({ http: 1, ws: 0 });
  });

  test("the setting adds no second parse of the request body", async () => {
    installFakeWebSocket(openAndSucceed);
    const parses = async (upstreamWebsocketCooldown: boolean) => {
      const init = streamingInit({ input: "single-parse-marker" });
      const spy = spyOn(JSON, "parse");
      try {
        expect((await sendTurn({ account: "A", init, provider: { upstreamWebsocketCooldown } })).status).toBe(200);
        return spy.mock.calls.filter(([text]) => typeof text === "string" && text.includes("single-parse-marker")).length;
      } finally { spy.mockRestore(); }
    };
    expect(await parses(true)).toBe(await parses(false));
  });

  test("a new generation window probes while the prior window remains on HTTP", async () => {
    installHttpStub(completedSse);
    installFakeWebSocket(openAndFail());
    at(0);
    for (let i = 0; i < 2; i++) {
      expect((await sendTurn({ account: "A", proxy: "http://proxy-1.test:8080", window: "window-old" })).status).toBe(502);
    }
    installFakeWebSocket(openAndSucceed);
    const fresh = await sendTurn({ account: "A", proxy: "http://proxy-1.test:8080", window: "window-new" });
    expect(fresh.status).toBe(200);
    expect(FakeWebSocket.instances).toHaveLength(3);
    const old = await sendTurn({ account: "A", proxy: "http://proxy-1.test:8080", window: "window-old" });
    expect(old.status).toBe(200);
    expect(FakeWebSocket.instances).toHaveLength(3);
  });

  test("absent or malformed window header falls back to the account-scoped cooldown", async () => {
    installHttpStub(completedSse);
    installFakeWebSocket(openAndFail());
    at(0);
    for (let i = 0; i < 2; i++) {
      expect((await sendTurn({ account: "fallback", proxy: "http://proxy-1.test:8080" })).status).toBe(502);
    }
    expect((await sendTurn({ account: "fallback", proxy: "http://proxy-1.test:8080" })).status).toBe(200);
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect((await sendTurn({ account: "fallback", proxy: "http://proxy-1.test:8080", window: "x".repeat(257) })).status).toBe(200);
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  test("simultaneous callers use HTTP while one probe runs; stale callbacks after lease replacement cannot reopen or clear", async () => {
    const http = installHttpStub(completedSse);
    installFakeWebSocket(openAndFail());
    at(0);
    await sendTurn({ account: "probe", proxy: "http://proxy-1.test:8080" });
    await sendTurn({ account: "probe", proxy: "http://proxy-1.test:8080" });
    const wsBeforeProbe = FakeWebSocket.instances.length;
    const httpBeforeProbe = http.length;

    // Freeze time at preference expiry and hold the probe open.
    at(CODEX_WS_COOLDOWN_PREFERENCE_MS);
    let pendingProbe: FakeWebSocket | undefined;
    installFakeWebSocket(ws => { pendingProbe = ws; ws.emit("open", {}); });
    const probeTurn = sendTurn({ account: "probe", proxy: "http://proxy-1.test:8080" });
    for (let attempt = 0; attempt < 20 && !pendingProbe; attempt++) await Promise.resolve();
    expect(pendingProbe).toBeDefined();
    expect(FakeWebSocket.instances).toHaveLength(wsBeforeProbe + 1);
    installFakeWebSocket(openAndSucceed);
    const concurrent = await sendTurn({ account: "probe", proxy: "http://proxy-1.test:8080" });
    expect(concurrent.status).toBe(200);
    expect(FakeWebSocket.instances).toHaveLength(wsBeforeProbe + 1);
    expect(http).toHaveLength(httpBeforeProbe + 1);

    pendingProbe!.emit("message", { data: JSON.stringify({ type: "response.created", response: { id: "p1" } }) });
    pendingProbe!.emit("message", { data: JSON.stringify({ type: "response.completed", response: { id: "p1", status: "completed", output: [] } }) });
    await probeTurn;

    // Abandon the next probe lease at the 90s exchange deadline, replace it, then deliver the old callback.
    const staleKey = "stale";
    at(CODEX_WS_COOLDOWN_PREFERENCE_MS + 10);
    installFakeWebSocket(openAndFail());
    await sendTurn({ account: staleKey, proxy: "http://proxy-1.test:8080" });
    await sendTurn({ account: staleKey, proxy: "http://proxy-1.test:8080" });
    at(CODEX_WS_COOLDOWN_PREFERENCE_MS + 10 + CODEX_WS_COOLDOWN_PREFERENCE_MS);
    let oldProbe: FakeWebSocket | undefined;
    installFakeWebSocket(ws => { oldProbe = ws; ws.emit("open", {}); });
    const oldTurn = sendTurn({ account: staleKey, proxy: "http://proxy-1.test:8080" });
    for (let attempt = 0; attempt < 20 && !oldProbe; attempt++) await Promise.resolve();
    at(CODEX_WS_COOLDOWN_PREFERENCE_MS + 10 + CODEX_WS_COOLDOWN_PREFERENCE_MS + CODEX_WS_COOLDOWN_PROBE_LEASE_MS);
    let newProbe: FakeWebSocket | undefined;
    installFakeWebSocket(ws => { newProbe = ws; ws.emit("open", {}); });
    const newTurn = sendTurn({ account: staleKey, proxy: "http://proxy-1.test:8080" });
    for (let attempt = 0; attempt < 20 && !newProbe; attempt++) await Promise.resolve();
    expect(newProbe).toBeDefined();
    expect(FakeWebSocket.instances.filter(ws => ws === oldProbe)).toHaveLength(1);
    // Close the abandoned probe; its failure must be ignored while generation 2 holds the lease.
    oldProbe!.emit("close", { code: 1011 });
    await oldTurn;
    const whileLease = await sendTurn({ account: staleKey, proxy: "http://proxy-1.test:8080" });
    expect(whileLease.status).toBe(200);
    // Still the new probe lease (HTTP), not a reopened preference? Both use HTTP; inspect underlying state.
    expect(codexWsCooldown.snapshot(Date.now()).activeLeases).toBe(1);
    newProbe!.emit("message", { data: JSON.stringify({ type: "response.created", response: { id: "p2" } }) });
    newProbe!.emit("message", { data: JSON.stringify({ type: "response.completed", response: { id: "p2", status: "completed", output: [] } }) });
    await newTurn;
    expect(codexWsCooldown.snapshot(Date.now())).toEqual({ size: 0, activeLeases: 0, preferences: 0, probes: 0 });
    installFakeWebSocket(openAndSucceed);
    const normalAfter = await sendTurn({ account: staleKey, proxy: "http://proxy-1.test:8080" });
    expect(normalAfter.status).toBe(200);
  });

  test("a >90s streaming probe settles recovery at its first application response and late completion leaves no probe state", async () => {
    const http = installHttpStub(completedSse);
    installFakeWebSocket(openAndFail());
    at(0);
    await sendTurn({ account: "long-probe", proxy: "http://proxy-1.test:8080" });
    await sendTurn({ account: "long-probe", proxy: "http://proxy-1.test:8080" });
    expect(codexWsCooldown.snapshot(Date.now()).preferences).toBe(1);
    const probeStart = CODEX_WS_COOLDOWN_PREFERENCE_MS;
    at(probeStart);
    let probeSocket: FakeWebSocket | undefined;
    installFakeWebSocket(ws => { probeSocket = ws; ws.emit("open", {}); });
    const probeTurn = sendTurn({ account: "long-probe", proxy: "http://proxy-1.test:8080" });
    for (let attempt = 0; attempt < 20 && !probeSocket; attempt++) await Promise.resolve();
    expect(probeSocket).toBeDefined();
    const wsAfterProbe = FakeWebSocket.instances.length;
    const httpBefore = http.length;
    at(probeStart + 1000);
    probeSocket!.emit("message", { data: JSON.stringify({ type: "response.created", response: { id: "long" } }) });
    expect(codexWsCooldown.snapshot(Date.now())).toEqual({ size: 0, activeLeases: 0, preferences: 0, probes: 0 });
    at(probeStart + CODEX_WS_COOLDOWN_PROBE_LEASE_MS + 30_000);
    probeSocket!.emit("message", { data: JSON.stringify({
      type: "response.completed", response: { id: "long", status: "completed", output: [] },
    }) });
    const result = await probeTurn;
    expect(result.status).toBe(200);
    expect(result.text).toContain("response.completed");
    expect(codexWsCooldown.snapshot(Date.now())).toEqual({ size: 0, activeLeases: 0, preferences: 0, probes: 0 });
    installFakeWebSocket(openAndSucceed);
    const next = await sendTurn({ account: "long-probe", proxy: "http://proxy-1.test:8080" });
    expect(next.status).toBe(200);
    expect(FakeWebSocket.instances).toHaveLength(wsAfterProbe + 1);
    expect(http).toHaveLength(httpBefore);
  });

  test("a probe prelude kept alive past the lease deadline retains one probe until the first response", async () => {
    const http = installHttpStub(completedSse);
    installFakeWebSocket(openAndFail());
    at(0);
    await sendTurn({ account: "extended-prelude", proxy: "http://proxy-1.test:8080" });
    await sendTurn({ account: "extended-prelude", proxy: "http://proxy-1.test:8080" });
    const probeStart = CODEX_WS_COOLDOWN_PREFERENCE_MS;
    at(probeStart);
    let probeSocket: FakeWebSocket | undefined;
    installFakeWebSocket(ws => { probeSocket = ws; ws.emit("open", {}); });
    const probeTurn = sendTurn({ account: "extended-prelude", proxy: "http://proxy-1.test:8080" });
    for (let attempt = 0; attempt < 20 && !probeSocket; attempt++) await Promise.resolve();
    expect(probeSocket).toBeDefined();
    const wsAfterProbe = FakeWebSocket.instances.length;
    const httpBefore = http.length;
    at(probeStart + 80_000);
    probeSocket!.emit("pong", {});
    at(probeStart + 100_000);
    const whileRenewed = await sendTurn({ account: "extended-prelude", proxy: "http://proxy-1.test:8080" });
    expect(whileRenewed.status).toBe(200);
    expect(FakeWebSocket.instances).toHaveLength(wsAfterProbe);
    expect(http).toHaveLength(httpBefore + 1);
    expect(codexWsCooldown.snapshot(Date.now())).toMatchObject({ size: 1, activeLeases: 1, probes: 1 });
    at(probeStart + 150_000);
    probeSocket!.emit("message", { data: JSON.stringify({
      type: "codex.response.metadata", headers: { "x-codex-primary-used-percent": "10" },
    }) });
    at(probeStart + 200_000);
    const stillSingleProbe = await sendTurn({ account: "extended-prelude", proxy: "http://proxy-1.test:8080" });
    expect(stillSingleProbe.status).toBe(200);
    expect(FakeWebSocket.instances).toHaveLength(wsAfterProbe);
    expect(http).toHaveLength(httpBefore + 2);
    at(probeStart + 210_000);
    probeSocket!.emit("message", { data: JSON.stringify({ type: "response.created", response: { id: "prelude" } }) });
    expect(codexWsCooldown.snapshot(Date.now())).toEqual({ size: 0, activeLeases: 0, preferences: 0, probes: 0 });
    probeSocket!.emit("message", { data: JSON.stringify({
      type: "response.completed", response: { id: "prelude", status: "completed", output: [] },
    }) });
    const result = await probeTurn;
    expect(result.status).toBe(200);
    expect(result.text).toContain("response.created");
    expect(result.text).toContain("response.completed");
  });

  test("response.incomplete clears a probe instead of leaving every later turn in expired-probe state", async () => {
    installHttpStub(completedSse);
    installFakeWebSocket(openAndFail());
    at(0);
    await sendTurn({ account: "incomplete-probe", proxy: "http://proxy-1.test:8080" });
    await sendTurn({ account: "incomplete-probe", proxy: "http://proxy-1.test:8080" });
    const probeStart = CODEX_WS_COOLDOWN_PREFERENCE_MS;
    at(probeStart);
    let probeSocket: FakeWebSocket | undefined;
    installFakeWebSocket(ws => {
      probeSocket = ws;
      ws.emit("open", {});
      ws.emit("message", { data: JSON.stringify({ type: "response.created", response: { id: "incomplete" } }) });
    });
    const probeTurn = sendTurn({ account: "incomplete-probe", proxy: "http://proxy-1.test:8080" });
    for (let attempt = 0; attempt < 20 && !probeSocket; attempt++) await Promise.resolve();
    expect(probeSocket).toBeDefined();
    expect(codexWsCooldown.snapshot(Date.now())).toEqual({ size: 0, activeLeases: 0, preferences: 0, probes: 0 });
    probeSocket!.emit("message", { data: JSON.stringify({
      type: "response.incomplete",
      response: { id: "incomplete", status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [] },
    }) });
    const result = await probeTurn;
    expect(result.status).toBe(200);
    expect(result.text).toContain("response.incomplete");
    expect(codexWsCooldown.snapshot(Date.now())).toEqual({ size: 0, activeLeases: 0, preferences: 0, probes: 0 });
    installFakeWebSocket(openAndSucceed);
    const next = await sendTurn({ account: "incomplete-probe", proxy: "http://proxy-1.test:8080" });
    expect(next.status).toBe(200);
    expect(FakeWebSocket.instances).toHaveLength(4);
  });

  test("incremental upload callers that fall back to HTTP send the complete body without acquiring a WS socket", async () => {
    setCodexWsIncrementalUpload(true);
    const http = installHttpStub(completedSse);
    installFakeWebSocket(openAndFail());
    at(0);
    const headers = {
      authorization: "Bearer test", "chatgpt-account-id": "acc-a", "thread-id": "thread-1",
      "content-type": "application/json",
    };
    const body = {
      model: "gpt-5.5", stream: true, store: false,
      input: [{ role: "user", content: [{ type: "input_text", text: "hello incremental" }] }],
      client_metadata: { thread_id: "thread-1", turn_id: "turn-1" },
    };
    const init = (): RequestInit => ({ method: "POST", headers, body: JSON.stringify(body) });
    const wrapped = providerFetch(providerConfig(), BOUNDED_WS_RUNTIME, {
      providerName: "openai",
      account: () => ({ id: "incremental", scope: "codexAccounts.incremental.egress" }),
      codexWsCaller: "principal:fixture",
    });
    const first = await wrapped(CODEX_URL, init());
    expect(first.status).toBe(502);
    await first.text();
    expect(FakeWebSocket.instances).toHaveLength(1);
    const frame = JSON.parse(FakeWebSocket.instances[0]!.sent[0]!) as Record<string, unknown>;
    expect(frame.input).toEqual(body.input);
    expect(frame.previous_response_id).toBeUndefined();

    const secondWrapped = providerFetch(providerConfig(), BOUNDED_WS_RUNTIME, {
      providerName: "openai",
      account: () => ({ id: "incremental", scope: "codexAccounts.incremental.egress" }),
      codexWsCaller: "principal:fixture",
    });
    const second = await secondWrapped(CODEX_URL, init());
    expect(second.status).toBe(502);
    await second.text();
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(http).toHaveLength(0);

    const thirdWrapped = providerFetch(providerConfig(), BOUNDED_WS_RUNTIME, {
      providerName: "openai",
      account: () => ({ id: "incremental", scope: "codexAccounts.incremental.egress" }),
      codexWsCaller: "principal:fixture",
    });
    const third = await thirdWrapped(CODEX_URL, init());
    expect(third.status).toBe(200);
    await third.text();
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(http).toHaveLength(1);
    const sentBody = JSON.parse(String(http[0]!.body)) as Record<string, unknown>;
    expect(sentBody.input).toEqual(body.input);
    expect(sentBody.previous_response_id).toBeUndefined();
  });

  test("non-qualifying failures do not open a preference and every turn's sends match the feature-off baseline", async () => {
    const scenarios: Array<{
      name: string;
      script: (ws: FakeWebSocket) => void;
      init?: (controller: AbortController) => RequestInit;
      abort?: (controller: AbortController) => unknown;
      expected: (outcome: Awaited<ReturnType<typeof sendOutcome>>) => { status: number; textError: boolean };
    }> = [
      {
        name: "dial-failure",
        script: ws => ws.emit("close", {}),
        expected: outcome => ({ status: outcome.status, textError: !!outcome.textError }),
      },
      {
        name: "quota-refusal",
        script: ws => {
          ws.emit("open", {});
          ws.emit("message", { data: JSON.stringify({
            type: "error", status_code: 429,
            error: { type: "usage_limit_reached", code: "usage_limit_reached", message: "limit" },
          }) });
        },
        expected: outcome => ({ status: outcome.status, textError: !!outcome.textError }),
      },
      {
        name: "protocol-close",
        script: ws => { ws.emit("open", {}); ws.emit("close", { code: 1009 }); },
        expected: outcome => ({ status: outcome.status, textError: !!outcome.textError }),
      },
      {
        name: "late-disconnect",
        script: ws => {
          ws.emit("open", {});
          ws.emit("message", { data: JSON.stringify({ type: "response.created", response: { id: "late" } }) });
          ws.emit("close", { code: 1006 });
        },
        expected: outcome => ({ status: outcome.status, textError: !!outcome.textError }),
      },
    ];
    const http = installHttpStub(completedSse);
    for (const scenario of scenarios) {
      const results: Record<"off" | "on", Array<{ ws: number; sends: number; http: number; status: number; textError: boolean }>> = { off: [], on: [] };
      for (const enabled of ["off", "on"] as const) {
        const account = `${scenario.name}-${enabled}`;
        for (let turn = 0; turn < 3; turn++) {
          const beforeWs = FakeWebSocket.instances.length;
          const beforeSends = totalWsSends();
          const beforeHttp = http.length;
          installFakeWebSocket(turn < 2 ? scenario.script : openAndSucceed);
          const outcome = await sendOutcome({
            account, proxy: "http://proxy-negative.test:8080",
            provider: { upstreamWebsocketCooldown: enabled === "on" },
          });
          results[enabled].push({
            ws: FakeWebSocket.instances.length - beforeWs,
            sends: totalWsSends() - beforeSends,
            http: http.length - beforeHttp,
            ...scenario.expected(outcome),
          });
        }
      }
      expect(results.on).toEqual(results.off);
      expect(results.on[2]).toMatchObject({ ws: 1, sends: 1, http: 0, status: 200, textError: false });
    }

    // User abort and the local DeadlineError settle neutrally too.
    for (const kind of ["abort", "deadline"] as const) {
      const results: Record<"off" | "on", Array<{ ws: number; sends: number; http: number; status: number }>> = { off: [], on: [] };
      for (const enabled of ["off", "on"] as const) {
        const account = `${kind}-${enabled}`;
        for (let turn = 0; turn < 3; turn++) {
          const controller = new AbortController();
          const beforeWs = FakeWebSocket.instances.length;
          const beforeSends = totalWsSends();
          const beforeHttp = http.length;
          installFakeWebSocket(turn < 2 ? ws => {
            ws.emit("open", {});
            controller.abort(kind === "deadline" ? new DOMException("deadline", "TimeoutError") : new Error("cancelled"));
          } : openAndSucceed);
          const outcome = await sendOutcome({
            account, proxy: "http://proxy-negative.test:8080",
            provider: { upstreamWebsocketCooldown: enabled === "on" },
            init: { ...streamingInit(), signal: controller.signal },
          });
          results[enabled].push({
            ws: FakeWebSocket.instances.length - beforeWs,
            sends: totalWsSends() - beforeSends,
            http: http.length - beforeHttp,
            status: outcome.status,
          });
        }
      }
      expect(results.on).toEqual(results.off);
      expect(results.on[2]).toMatchObject({ ws: 1, sends: 1, http: 0, status: 200 });
    }
  });

  test("WS-only continuations and active steering operations are never redirected", async () => {
    const http = installHttpStub(completedSse);
    installFakeWebSocket(openAndFail());
    at(0);
    await sendTurn({ account: "continuation", proxy: "http://proxy-1.test:8080" });
    await sendTurn({ account: "continuation", proxy: "http://proxy-1.test:8080" });
    const wsBefore = FakeWebSocket.instances.length;
    const httpBefore = http.length;
    installFakeWebSocket(openAndSucceed);
    for (const body of [
      { stream_id: "lane-1" },
      { previous_response_id: "resp-server" },
      { generate: false },
    ]) {
      const result = await sendTurn({
        account: "continuation", proxy: "http://proxy-1.test:8080", body,
      });
      expect(result.status).toBe(200);
    }
    expect(FakeWebSocket.instances).toHaveLength(wsBefore + 3);
    expect(http).toHaveLength(httpBefore);

    // Active steering keeps its dedicated WS channel even while the account prefers HTTP.
    let attached = false;
    const steering = {
      kind: "steering" as const,
      relayActive: false,
      get attached() { return attached; },
      ended: false,
      attach() { attached = true; return () => { attached = false; }; },
      observe() { return false; },
      steer() {},
      continue() { return false; },
    };
    installFakeWebSocket(openAndFail());
    const wrapped = providerFetch(providerConfig(), BOUNDED_WS_RUNTIME, {
      providerName: "openai",
      account: () => ({ id: "continuation", scope: "codexAccounts.continuation.egress" }),
      nativeControl: steering,
    });
    process.env.HTTPS_PROXY = "http://proxy-1.test:8080";
    const response = await wrapped(CODEX_URL, streamingInit());
    await response.text();
    expect(FakeWebSocket.instances).toHaveLength(wsBefore + 4);
    expect(http).toHaveLength(httpBefore);
  });

  test("a shared logical turn freezes an HTTP preference across internal retries", async () => {
    const http = installHttpStub(completedSse);
    installFakeWebSocket(openAndFail());
    at(0);
    await sendTurn({ account: "frozen", proxy: "http://proxy-1.test:8080" });
    await sendTurn({ account: "frozen", proxy: "http://proxy-1.test:8080" });
    at(CODEX_WS_COOLDOWN_PREFERENCE_MS);
    const turn = new CodexWsCooldownTurn();
    // First attempt claims the probe and is held; a frozen decision would not re-claim while the lease is active,
    // and a later retry after expiry still uses the same frozen transport.
    let pending: FakeWebSocket | undefined;
    installFakeWebSocket(ws => { pending = ws; ws.emit("open", {}); });
    const first = sendTurn({
      account: "frozen", proxy: "http://proxy-1.test:8080", turn,
    });
    for (let attempt = 0; attempt < 20 && !pending; attempt++) await Promise.resolve();
    expect(pending).toBeDefined();
    // Internal retry before the probe settles keeps the frozen WS decision instead of consulting probe-active.
    let retrySocket: FakeWebSocket | undefined;
    installFakeWebSocket(ws => { retrySocket = ws; ws.emit("open", {}); });
    const retry = sendTurn({
      account: "frozen", proxy: "http://proxy-1.test:8080", turn,
    });
    for (let attempt = 0; attempt < 20 && !retrySocket; attempt++) await Promise.resolve();
    expect(retrySocket).toBeDefined();
    pending!.emit("message", { data: JSON.stringify({ type: "response.created", response: { id: "f1" } }) });
    pending!.emit("message", { data: JSON.stringify({ type: "response.completed", response: { id: "f1", status: "completed", output: [] } }) });
    retrySocket!.emit("message", { data: JSON.stringify({ type: "response.created", response: { id: "f2" } }) });
    retrySocket!.emit("message", { data: JSON.stringify({ type: "response.completed", response: { id: "f2", status: "completed", output: [] } }) });
    await first;
    await retry;
    expect(http).toHaveLength(0);
  });

  test("a retry after a neutral pre-send fallback still counts its qualifying failure once", async () => {
    const unavailableHttp = installHttpStub(() => new Response("unavailable", { status: 503 }));
    at(0);
    for (let submission = 0; submission < 2; submission++) {
      const turn = new CodexWsCooldownTurn();
      installFakeWebSocket(ws => { ws.emit("error", {}); });
      const fallback = await sendTurn({ account: "retry-neutral", proxy: "http://proxy-1.test:8080", turn });
      expect(fallback.status).toBe(503);
      expect(unavailableHttp).toHaveLength(submission + 1);
      installFakeWebSocket(openAndFail());
      const retry = await sendTurn({ account: "retry-neutral", proxy: "http://proxy-1.test:8080", turn });
      expect(retry.status).toBe(502);
    }
    const completedHttp = installHttpStub(completedSse);
    installFakeWebSocket(openAndSucceed);
    const wsBefore = FakeWebSocket.instances.length;
    const third = await sendTurn({ account: "retry-neutral", proxy: "http://proxy-1.test:8080" });
    expect(third.status).toBe(200);
    expect(FakeWebSocket.instances).toHaveLength(wsBefore);
    expect(completedHttp).toHaveLength(1);
  });

  test("a retry does not dial WebSocket after its cached probe lease is taken or expires", async () => {
    const http = installHttpStub(completedSse);
    installFakeWebSocket(openAndFail());
    at(0);
    await sendTurn({ account: "retry-lease", proxy: "http://proxy-1.test:8080" });
    await sendTurn({ account: "retry-lease", proxy: "http://proxy-1.test:8080" });
    at(CODEX_WS_COOLDOWN_PREFERENCE_MS);
    const turn = new CodexWsCooldownTurn();
    const first = await sendTurn({ account: "retry-lease", proxy: "http://proxy-1.test:8080", turn });
    expect(first.status).toBe(502);
    expect(codexWsCooldown.snapshot(Date.now()).activeLeases).toBe(0);
    // Simulate an internal retry that still holds the same logical turn after the probe released.
    const wsBefore = FakeWebSocket.instances.length;
    const retry = await sendTurn({ account: "retry-lease", proxy: "http://proxy-1.test:8080", turn });
    expect(retry.status).toBe(200);
    expect(FakeWebSocket.instances).toHaveLength(wsBefore);
    expect(http).toHaveLength(1);
  });

  test("first wrapped 429 on a probe is neutral, while a valid created response is success", async () => {
    const outcomes: unknown[] = [];
    const denied = await directExchange(ws => {
      ws.emit("open", {});
      ws.emit("message", { data: JSON.stringify({ type: "error", status_code: 429, error: { code: "rate_limit_exceeded", message: "slow" } }) });
    }, { onSettlement: outcome => outcomes.push(outcome) });
    expect(denied.status).toBe(429);
    expect(outcomes).toEqual([{ kind: "neutral", closeCode: null, stage: "protocol-refusal" }]);

    const accepted: unknown[] = [];
    const created = await directExchange(ws => {
      ws.emit("open", {});
      ws.emit("message", { data: JSON.stringify({ type: "response.created", response: { id: "accepted" } }) });
      ws.emit("message", { data: JSON.stringify({ type: "response.completed", response: { id: "accepted", status: "completed", output: [] } }) });
    }, { onSettlement: outcome => accepted.push(outcome) });
    expect(created.status).toBe(200);
    expect(accepted).toEqual([{ kind: "success", closeCode: null }]);
  });

  test("a rate limit reported inside the stream proves that the socket answered, and is delivered once", async () => {
    const outcomes: unknown[] = [];
    const limited = await directExchange(ws => {
      ws.emit("open", {});
      ws.emit("message", { data: JSON.stringify({ type: "error", error: { type: "rate_limit_error", code: "rate_limit_exceeded", message: "slow" } }) });
    }, { onSettlement: outcome => outcomes.push(outcome) });
    expect(limited.text.split("rate_limit_exceeded")).toHaveLength(2);
    expect(outcomes).toEqual([{ kind: "success", closeCode: null }]);
    expect(totalWsSends()).toBe(1);
  });

  test("a correlation-rejected first response never records cooldown success", async () => {
    const outcomes: unknown[] = [];
    installFakeWebSocket(ws => {
      ws.emit("open", {});
      ws.emit("message", { data: JSON.stringify({ type: "response.created", response: { id: "first" } }) });
      ws.emit("message", { data: JSON.stringify({ type: "response.completed", response: { id: "first", status: "completed", output: [] } }) });
    });
    const init = streamingInit();
    const prepared = prepareCodexWsRequest(CODEX_URL, init)!;
    const session = new CodexWsSession("wss://chatgpt.com/backend-api/codex/responses", prepared.headers, true);
    try {
      expect(session.reserve()).toBe(true);
      const warm = await codexWsExchange({ session, url: CODEX_URL, init, prepared,
        sseFallback: async () => { throw new Error("unexpected fallback"); } });
      await warm.text();
      expect(session.reused).toBe(true);
      expect(session.reserve()).toBe(true);
      const ws = FakeWebSocket.instances[0]!;
      ws.send = data => {
        ws.sent.push(data);
        ws.emit("message", { data: JSON.stringify({ type: "response.created", response: { id: "first" } }) });
      };
      const rejected = await codexWsExchange({ session, url: CODEX_URL, init, prepared,
        sseFallback: async () => { throw new Error("unexpected fallback"); },
        onSettlement: outcome => outcomes.push(outcome) });
      expect(rejected.status).toBe(502);
      expect(outcomes).toEqual([{ kind: "neutral", closeCode: null, stage: "no-response-event" }]);
      await rejected.text();
    } finally { session.dispose(); }
  });
});

describe("canonical pooled Codex integration", () => {
  const ACCOUNT_A = "work";
  const ACCOUNT_B = "other";
  const HOME_KEYS = ["HOME", "OPENCODEX_HOME", "CODEX_HOME"] as const;
  const PROXY_A1 = "http://proxy-work-1.test:8080/";
  const PROXY_A2 = "http://proxy-work-2.test:8080/";
  let home = "";
  let previousHomes: Array<string | undefined>;
  let releaseSpend: (() => void) | undefined;

  function clearPoolState(): void {
    for (const id of [ACCOUNT_A, ACCOUNT_B]) clearAccountNeedsReauth(id);
    forgetRuntimeActiveCodexAccount();
    clearCodexUpstreamHealth();
    clearThreadAccountMap();
    clearPoolRotationState();
    clearAccountQuota();
  }

  function poolConfig(overrides: Partial<OcxProviderConfig> = {}): OcxConfig {
    return {
      port: 0,
      defaultProvider: "openai",
      activeCodexAccountId: ACCOUNT_A,
      activeCodexAccountPinned: ACCOUNT_A,
      autoSwitchThreshold: 0,
      upstreamFailoverThreshold: 0,
      accountPoolStrategy: "fill-first",
      providers: {
        openai: {
          adapter: "openai-responses",
          baseUrl: "https://chatgpt.com/backend-api/codex",
          authMode: "forward",
          codexAccountMode: "pool",
          upstreamWebsocketCooldown: true,
          ...overrides,
        },
      },
      codexAccounts: [
        { id: ACCOUNT_A, label: "Work display label", egress: { proxy: PROXY_A1 } },
        { id: ACCOUNT_B, label: "Other display label", egress: { proxy: PROXY_A1 } },
      ],
    } as OcxConfig;
  }

  function poolRequest(body: Record<string, unknown> = {}, apiKey?: string): Request {
    return new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json", "x-codex-window-id": "pool-window",
        ...(apiKey ? { "x-opencodex-api-key": apiKey } : {}) },
      body: JSON.stringify({ model: "gpt-5.5", input: "hello", stream: true, store: false, ...body }),
    });
  }

  async function sendPool(config: OcxConfig, body: Record<string, unknown> = {}, apiKey?: string) {
    const beforeWs = FakeWebSocket.instances.length;
    const beforeSends = totalWsSends();
    const http = (globalThis.fetch as typeof fetch & { calls?: RequestInit[] }).calls ?? [];
    const beforeHttp = http.length;
    const response = await handleResponses(poolRequest(body, apiKey), config, { model: "", provider: "openai" } as never, {
      codexWsRuntimeIdentity: BOUNDED_WS_RUNTIME,
      ...(apiKey ? { admission: { kind: "loopback" } as const } : {}),
    });
    let text = "";
    let textError: unknown;
    try { text = await response.text(); } catch (error) { textError = error; }
    return {
      response,
      status: response.status,
      text,
      textError,
      ws: FakeWebSocket.instances.length - beforeWs,
      wsSends: totalWsSends() - beforeSends,
      http: http.length - beforeHttp,
    };
  }

  function installPoolHttpStub(answer: () => Response = completedSse) {
    const calls: RequestInit[] = [];
    const stub = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(init ?? {});
      return answer();
    }) as typeof fetch & { calls: RequestInit[] };
    stub.calls = calls;
    globalThis.fetch = stub;
    return calls;
  }

  beforeEach(() => {
    previousHomes = HOME_KEYS.map(key => process.env[key]);
    home = mkdtempSync(join(tmpdir(), "ocx-ws-cooldown-pool-"));
    for (const key of HOME_KEYS) process.env[key] = home;
    releaseSpend = acquireOwnedSpendHome();
    clearPoolState();
    for (const id of [ACCOUNT_A, ACCOUNT_B]) setAccountQuotaFromParsed(id, { weeklyPercent: 10 });
    writeFileSync(join(home, "codex-accounts.json"), JSON.stringify(Object.fromEntries(
      [ACCOUNT_A, ACCOUNT_B].map(id => [id, {
        credential: {
          accessToken: `${id}-access`, refreshToken: `${id}-grant`,
          expiresAt: Date.now() + 3_600_000, chatgptAccountId: `acc-${id}`,
        },
        generation: 1,
        refreshGrantFingerprint: createHash("sha256").update(`codex-refresh-grant:${id}-grant`).digest("hex"),
      }]),
    )));
    setCodexWsIncrementalUpload(true);
  });

  afterEach(() => {
    releaseSpend?.();
    releaseSpend = undefined;
    clearPoolState();
    for (const [index, key] of HOME_KEYS.entries()) {
      if (previousHomes[index] === undefined) delete process.env[key];
      else process.env[key] = previousHomes[index];
    }
    removeTreeWithRetry(home);
  });

  test("account A on two egress routes and account B on the first keep independent preferences", async () => {
    const http = installPoolHttpStub(completedSse);
    installFakeWebSocket(openAndFail());
    const config = poolConfig();
    at(0);
    const first = await sendPool(config);
    expect(first).toMatchObject({ status: 502, ws: 1, wsSends: 1, http: 0 });
    expect(FakeWebSocket.instances[0]!.options?.proxy).toBe(PROXY_A1);
    expect(FakeWebSocket.instances[0]!.options?.headers?.authorization).toBe("Bearer work-access");
    expect(FakeWebSocket.instances[0]!.options?.headers?.["chatgpt-account-id"]).toBe("acc-work");

    at(1000);
    const second = await sendPool(config);
    expect(second).toMatchObject({ status: 502, ws: 1, wsSends: 1, http: 0 });
    // The third turn for A/route 1 is HTTP/SSE only, with the final account and egress kept intact.
    const third = await sendPool(config);
    expect(third).toMatchObject({ status: 200, ws: 0, http: 1 });
    expect(third.text).toContain("response.completed");
    const sentHeaders = new Headers(http[0]!.headers);
    expect(sentHeaders.get("authorization")).toBe("Bearer work-access");
    expect(sentHeaders.get("chatgpt-account-id")).toBe("acc-work");
    expect((http[0] as { proxy?: unknown }).proxy).toBe(PROXY_A1);

    // Account B on the same first egress route is unaffected.
    installFakeWebSocket(openAndSucceed);
    config.activeCodexAccountId = ACCOUNT_B;
    config.activeCodexAccountPinned = ACCOUNT_B;
    forgetRuntimeActiveCodexAccount();
    clearThreadAccountMap();
    clearPoolRotationState();
    const other = await sendPool(config);
    expect(other).toMatchObject({ status: 200, ws: 1, http: 0 });
    expect(FakeWebSocket.instances.at(-1)!.options?.proxy).toBe(PROXY_A1);
    expect(FakeWebSocket.instances.at(-1)!.options?.headers?.authorization).toBe("Bearer other-access");

    // A's alternate egress route has its own partition and remains unaffected.
    config.activeCodexAccountId = ACCOUNT_A;
    config.activeCodexAccountPinned = ACCOUNT_A;
    forgetRuntimeActiveCodexAccount();
    clearThreadAccountMap();
    clearPoolRotationState();
    config.codexAccounts![0]!.egress = { proxy: PROXY_A2 };
    const alternate = await sendPool(config);
    expect(alternate).toMatchObject({ status: 200, ws: 1, http: 0 });
    expect(FakeWebSocket.instances.at(-1)!.options?.proxy).toBe(PROXY_A2);
    config.codexAccounts![0]!.egress = { proxy: PROXY_A1 };
    const stillPreferred = await sendPool(config);
    expect(stillPreferred).toMatchObject({ status: 200, ws: 0, http: 1 });

    // Config reload disables the policy immediately and explicit HTTP still wins.
    config.providers.openai!.upstreamWebsocketCooldown = false;
    const disabled = await sendPool(config);
    expect(disabled).toMatchObject({ status: 200, ws: 1, http: 0 });
    config.providers.openai!.upstreamWebsocket = false;
    const explicitHttp = await sendPool(config);
    expect(explicitHttp).toMatchObject({ status: 200, ws: 0, http: 1 });
  });

  test("pool accounts without configured egress use the account-id fallback partition", async () => {
    const http = installPoolHttpStub(completedSse);
    installFakeWebSocket(openAndFail());
    const config = poolConfig();
    for (const account of config.codexAccounts!) delete account.egress;
    at(0);
    const first = await sendPool(config);
    expect(first).toMatchObject({ status: 502, ws: 1, wsSends: 1, http: 0 });
    expect(FakeWebSocket.instances[0]!.options?.proxy).toBeUndefined();
    at(1000);
    const second = await sendPool(config);
    expect(second).toMatchObject({ status: 502, ws: 1, wsSends: 1, http: 0 });
    expect(codexWsCooldown.snapshot(Date.now()).preferences).toBe(1);
    const third = await sendPool(config);
    expect(third).toMatchObject({ status: 200, ws: 0, http: 1 });
    expect(third.text).toContain("response.completed");
    expect((http[0] as { proxy?: unknown } | undefined)?.proxy).toBeUndefined();
    expect(new Headers(http[0]!.headers).get("authorization")).toBe("Bearer work-access");

    // Account B without configured egress remains an independent fallback partition.
    installFakeWebSocket(openAndSucceed);
    config.activeCodexAccountId = ACCOUNT_B;
    config.activeCodexAccountPinned = ACCOUNT_B;
    forgetRuntimeActiveCodexAccount();
    clearThreadAccountMap();
    clearPoolRotationState();
    const other = await sendPool(config);
    expect(other).toMatchObject({ status: 200, ws: 1, http: 0 });
    expect(FakeWebSocket.instances.at(-1)!.options?.proxy).toBeUndefined();
    expect(FakeWebSocket.instances.at(-1)!.options?.headers?.authorization).toBe("Bearer other-access");
  });

  test("two API keys on one account and window keep separate preferences through the whole request", async () => {
    installPoolHttpStub(completedSse);
    installFakeWebSocket(openAndFail());
    const config = poolConfig();
    config.apiKeys = ["one", "two"].map(id => ({ id, name: id, key: "fixture-api-key-" + id, createdAt: "2026-01-01T00:00:00.000Z" }));
    at(0);
    for (let i = 0; i < 2; i++) expect(await sendPool(config, {}, "fixture-api-key-one")).toMatchObject({ status: 502, ws: 1, http: 0 });
    installFakeWebSocket(openAndSucceed);
    expect(await sendPool(config, {}, "fixture-api-key-two")).toMatchObject({ status: 200, ws: 1, http: 0 });
    expect(await sendPool(config)).toMatchObject({ status: 200, ws: 1, http: 0 });
    expect(await sendPool(config, {}, "fixture-api-key-one")).toMatchObject({ status: 200, ws: 0, http: 1 });
  });

  test("a successful probe turn clears the HTTP preference and returns the next turn to WebSocket", async () => {
    const http = installPoolHttpStub(completedSse);
    installFakeWebSocket(openAndFail());
    at(0);
    const config = poolConfig();
    for (let turn = 0; turn < 2; turn++) {
      const outcome = await sendPool(config);
      expect(outcome).toMatchObject({ status: 502, ws: 1, wsSends: 1, http: 0 });
    }
    expect(http).toHaveLength(0);
    expect(codexWsCooldown.snapshot(Date.now()).preferences).toBe(1);

    // Plain turns inside the preference window stay on HTTP/SSE without adding WS evidence.
    const httpTurn = await sendPool(config);
    expect(httpTurn).toMatchObject({ status: 200, ws: 0, http: 1 });
    expect(httpTurn.text).toContain("response.completed");
    expect(codexWsCooldown.snapshot(Date.now()).preferences).toBe(1);

    // The first turn at expiry is the single probe and its success clears the preference.
    at(CODEX_WS_COOLDOWN_PREFERENCE_MS);
    installFakeWebSocket(openAndSucceed);
    const wsBeforeProbe = FakeWebSocket.instances.length;
    const probe = await sendPool(config);
    expect(probe).toMatchObject({ status: 200, ws: 1, wsSends: 1, http: 0 });
    expect(probe.text).toContain("response.completed");
    expect(FakeWebSocket.instances).toHaveLength(wsBeforeProbe + 1);
    expect(http).toHaveLength(1);
    expect(codexWsCooldown.snapshot(Date.now())).toEqual({ size: 0, activeLeases: 0, preferences: 0, probes: 0 });

    // The following turn returns to the ordinary WebSocket lane.
    const returned = await sendPool(config);
    expect(returned).toMatchObject({ status: 200, ws: 1, wsSends: 1, http: 0 });
    expect(returned.text).toContain("response.completed");
    expect(FakeWebSocket.instances).toHaveLength(wsBeforeProbe + 2);
    expect(http).toHaveLength(1);
    expect(codexWsCooldown.snapshot(Date.now())).toEqual({ size: 0, activeLeases: 0, preferences: 0, probes: 0 });
  });

  test.each([
    ["absent", undefined],
    ["disabled", { enabled: false }],
    ["enabled", {}],
    ["two replacements", { replacements: 2 }],
  ] as const)("retryOnReset %s keeps failing-turn sends identical to feature-off and routes the third turn to HTTP", async (_label, retryOnReset) => {
    const results: Record<"off" | "on", Array<{ ws: number; wsSends: number; http: number; status: number; completed: boolean }>> = { off: [], on: [] };
    for (const enabled of ["off", "on"] as const) {
      resetCodexWsCooldownForTests();
      FakeWebSocket.instances = [];
      const http = installPoolHttpStub(completedSse);
      installFakeWebSocket(openAndFail());
      clearPoolState();
      for (const id of [ACCOUNT_A, ACCOUNT_B]) setAccountQuotaFromParsed(id, { weeklyPercent: 10 });
      at(0);
      const config = poolConfig({
        upstreamWebsocketCooldown: enabled === "on",
        ...(retryOnReset === undefined ? {} : { retryOnReset }),
      });
      for (let turn = 0; turn < 3; turn++) {
        const outcome = await sendPool(config);
        results[enabled].push({
          ws: outcome.ws, wsSends: outcome.wsSends,
          http: outcome.http, status: outcome.status,
          completed: outcome.text.includes("response.completed"),
        });
      }
      const retryEnabled = retryOnReset !== undefined && retryOnReset.enabled !== false;
      expect(http).toHaveLength(retryEnabled ? 3 : enabled === "on" ? 1 : 0);
    }
    // Every failing WS turn (1 and 2) sends exactly as it did with the feature off.
    expect(results.on[0]).toEqual(results.off[0]);
    expect(results.on[1]).toEqual(results.off[1]);
    expect(results.on[0]).toMatchObject({
      ws: 1, wsSends: 1, http: retryOnReset === undefined || retryOnReset.enabled === false ? 0 : 1,
      status: retryOnReset === undefined || retryOnReset.enabled === false ? 502 : 200,
    });
    // The third turn uses HTTP once regardless of retryOnReset; the policy never changes its retry behavior.
    expect(results.on[2]).toMatchObject({ ws: 0, http: 1, status: 200, completed: true });
    expect(results.off[2]).toMatchObject({
      ws: 1, wsSends: 1, http: retryOnReset === undefined || retryOnReset.enabled === false ? 0 : 1,
    });
  });

  test.each([
    ["forbidden", undefined],
    ["permitted", {}],
  ] as const)("socket death during the probe with replacement %s reopens immediately without clearing or double-counting", async (_label, retryOnReset) => {
    const http = installPoolHttpStub(completedSse);
    installFakeWebSocket(openAndFail());
    at(0);
    const config = poolConfig({
      ...(retryOnReset === undefined ? {} : { retryOnReset }),
    });
    // Open the 120s preference with two qualifying disconnects.
    for (let turn = 0; turn < 2; turn++) {
      const outcome = await sendPool(config);
      expect(outcome.textError).toBeUndefined();
    }
    expect(http).toHaveLength(retryOnReset === undefined ? 0 : 2);
    // Preference expires: this turn claims the single probe.
    at(CODEX_WS_COOLDOWN_PREFERENCE_MS);
    const wsBeforeProbe = FakeWebSocket.instances.length;
    const httpBeforeProbe = http.length;
    const probe = await sendPool(config);
    expect(probe.ws).toBe(1);
    expect(probe.wsSends).toBe(1);
    expect(probe.http).toBe(retryOnReset === undefined ? 0 : 1);
    expect(probe.status).toBe(retryOnReset === undefined ? 502 : 200);
    expect(FakeWebSocket.instances).toHaveLength(wsBeforeProbe + 1);
    expect(http).toHaveLength(httpBeforeProbe + (retryOnReset === undefined ? 0 : 1));
    // The probe failure reopened the preference immediately; the HTTP replacement neither cleared nor
    // double-counted it, so the next turn is HTTP within the new 120s window.
    expect(codexWsCooldown.snapshot(Date.now()).preferences).toBe(1);
    installFakeWebSocket(openAndSucceed);
    const afterProbe = await sendPool(config);
    expect(afterProbe).toMatchObject({ status: 200, ws: 0, http: 1 });
    expect(codexWsCooldown.snapshot(Date.now()).preferences).toBe(1);
    // Exactly at the reopened 120s boundary another probe is allowed and its success clears state.
    at(CODEX_WS_COOLDOWN_PREFERENCE_MS * 2);
    const secondProbe = await sendPool(config);
    expect(secondProbe).toMatchObject({ status: 200, ws: 1 });
    expect(codexWsCooldown.snapshot(Date.now())).toEqual({ size: 0, activeLeases: 0, preferences: 0, probes: 0 });
  });
});

describe("upstreamWebsocketCooldown configuration", () => {
  test("config schema rejects non-boolean values and accepts true/false", async () => {
    const { getDefaultConfig, validateConfigCandidate } = await import("../../src/config");
    const { providerEditorConfigDTO, parseProviderEditorConfigDTO, providerManagementConfigError } = await import("../../src/server/auth-cors");
    const base = {
      adapter: "openai-responses" as const, authMode: "forward" as const,
      baseUrl: "https://chatgpt.com/backend-api/codex",
    };
    for (const value of [true, false]) {
      const result = validateConfigCandidate({
        ...getDefaultConfig(), providers: { openai: { ...base, codexAccountMode: "pool", upstreamWebsocketCooldown: value } },
      });
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.config.providers.openai?.upstreamWebsocketCooldown).toBe(value);
      const seed = { ...base, codexAccountMode: "pool" as const, upstreamWebsocketCooldown: value };
      expect(providerManagementConfigError("openai", seed)).toBeNull();
      const dto = providerEditorConfigDTO({ ...getDefaultConfig(), providers: { openai: seed } });
      expect(dto.providers.openai?.upstreamWebsocketCooldown).toBe(value);
      const parsed = parseProviderEditorConfigDTO(dto);
      expect(parsed.ok).toBe(true);
      if (parsed.ok) expect(parsed.value.providers.openai?.upstreamWebsocketCooldown).toBe(value);
    }
    for (const value of ["true", "false", 1, 0, null, {}, []]) {
      const result = validateConfigCandidate({
        ...getDefaultConfig(), providers: { openai: { ...base, codexAccountMode: "pool", upstreamWebsocketCooldown: value } },
      });
      expect(result.ok).toBe(false);
      expect(providerManagementConfigError("openai", {
        ...base, codexAccountMode: "pool", upstreamWebsocketCooldown: value,
      })).toContain("upstreamWebsocketCooldown");
    }
  });

  test("provider management PATCH/GET and canonical POST round-trip the flag", async () => {
    const { getDefaultConfig, loadConfig, saveConfig } = await import("../../src/config");
    const destinationPolicy = await import("../../src/lib/destination-policy");
    const { handleProviderRoutes } = await import("../../src/server/management/provider-routes");
    const { providerConfigSeed } = await import("../../src/providers/derive");
    const { getProviderRegistryEntry } = await import("../../src/providers/registry");
    const { ManagementRequest } = await import("../helpers/management-auth");
    const directory = mkdtempSync(join(tmpdir(), "ocx-ws-cooldown-config-"));
    const previousHome = process.env.OPENCODEX_HOME;
    process.env.OPENCODEX_HOME = directory;
    const dns = spyOn(destinationPolicy, "providerDestinationResolvedError").mockResolvedValue(null);
    try {
      const config = getDefaultConfig();
      config.providers.openai = providerConfigSeed(getProviderRegistryEntry("openai")!);
      saveConfig(config);
      const context = (path: string, method: string, body?: unknown) => {
        const url = new URL(`http://localhost${path}`);
        return {
          url, config, version: "fixture",
          req: new ManagementRequest(url, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }),
          deps: { saveConfig: () => {}, clearThreadAccountMap: () => {}, clearProviderQuotaCache: () => {} },
          convergeCodexCatalog: mock(async () => ({ status: "committed", changed: true, degraded: false, notices: [] } as const)),
          syncClaudeAgentDefsBestEffort: mock(async () => {}),
        };
      };
      const patch = await handleProviderRoutes(context("/api/providers?name=openai", "PATCH", {
        upstreamWebsocketCooldown: true,
      }));
      expect(patch?.status).toBe(200);
      expect(loadConfig().providers.openai?.upstreamWebsocketCooldown).toBe(true);
      const get = await handleProviderRoutes(context("/api/providers", "GET"));
      const rows = await get!.json() as Array<{ name: string; upstreamWebsocketCooldown?: boolean }>;
      expect(rows.find(row => row.name === "openai")?.upstreamWebsocketCooldown).toBe(true);
      const patchInvalid = await handleProviderRoutes(context("/api/providers?name=openai", "PATCH", {
        upstreamWebsocketCooldown: "yes",
      }));
      expect(patchInvalid?.status).toBe(400);
      // A full POST that omits the field preserves the stored opt-in.
      const seed = providerConfigSeed(getProviderRegistryEntry("openai")!);
      const post = await handleProviderRoutes(context("/api/providers", "POST", { name: "openai", provider: seed }));
      expect(post?.status).toBe(200);
      expect(loadConfig().providers.openai?.upstreamWebsocketCooldown).toBe(true);
      // Explicit full POST values replace the stored opt-in in both directions.
      const postFalse = await handleProviderRoutes(context("/api/providers", "POST", {
        name: "openai", provider: { ...seed, upstreamWebsocketCooldown: false },
      }));
      expect(postFalse?.status).toBe(200);
      expect(loadConfig().providers.openai?.upstreamWebsocketCooldown).toBe(false);
      const getFalse = await handleProviderRoutes(context("/api/providers", "GET"));
      const falseRows = await getFalse!.json() as Array<{ name: string; upstreamWebsocketCooldown?: boolean }>;
      expect(falseRows.find(row => row.name === "openai")?.upstreamWebsocketCooldown).toBe(false);
      const postTrue = await handleProviderRoutes(context("/api/providers", "POST", {
        name: "openai", provider: { ...seed, upstreamWebsocketCooldown: true },
      }));
      expect(postTrue?.status).toBe(200);
      expect(loadConfig().providers.openai?.upstreamWebsocketCooldown).toBe(true);
      const getTrue = await handleProviderRoutes(context("/api/providers", "GET"));
      const trueRows = await getTrue!.json() as Array<{ name: string; upstreamWebsocketCooldown?: boolean }>;
      expect(trueRows.find(row => row.name === "openai")?.upstreamWebsocketCooldown).toBe(true);
      const postInvalid = await handleProviderRoutes(context("/api/providers", "POST", {
        name: "openai", provider: { ...seed, upstreamWebsocketCooldown: "yes" },
      }));
      expect(postInvalid?.status).toBe(400);
    } finally {
      dns.mockRestore();
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousHome;
      removeTreeWithRetry(directory);
    }
  });
});
