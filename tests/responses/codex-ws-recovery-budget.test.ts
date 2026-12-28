import { afterEach, beforeEach, expect, test } from 'bun:test';
import { handleResponses, handleResponsesCompact } from '../../src/server/responses';
import { Database } from 'bun:sqlite';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { threadRequestsDaybreak } from '../../src/codex/thread-daybreak';
import { prepareDaybreakSelection } from '../../src/server/responses/codex-daybreak-wire';
import type { RouteResult } from '../../src/router';
import { baseCompactionBody, compactionRequest } from '../helpers/compaction-routing-fixtures';
import { capRequestExecutionBudgetSends, capturePhysicalSendRecovery, createPhysicalSendReporter, createRequestExecutionBudget, type SingleUseDispatchPermit } from '../../src/lib/request-execution-budget';
import { fetchWithResetRetry, fetchWithTransientRetry, REPLAY_REFUSAL_MESSAGE } from '../../src/lib/upstream-retry';
import { acquireOwnedSpendHome } from '../helpers/owned-spend-home';
import { codexWsPool } from '../../src/server/responses/codex-ws-pool';
import { setCodexWsIncrementalUpload } from '../../src/server/responses/codex-ws-incremental';
import { setCodexWsReuseAcrossTurns } from '../../src/config/codex-ws-reuse-setting';
import { saveCodexAccountCredential } from '../../src/codex/account-store';
import { bindCodexAccountEgressConfig, unbindCodexAccountEgressConfig } from '../../src/codex/account-egress-runtime';
import { invalidateCodexModelEntitlementsForAccount, resetCodexModelEntitlementCacheForTests } from '../../src/codex/model-entitlements';
import { createSpendReservationLedger, DEFAULT_SPEND_RESERVATION_POLICY } from '../../src/lib/spend-reservation-ledger';
import { createRequestSpendTracker } from '../../src/server/responses/request-spend';
import { estimateTokens } from '../../src/lib/token-estimate';
import { addFinalRequestLog, type RequestLogContext } from '../../src/server/request-log';
import { requestLogDto } from '../../src/server/management/shared';
import type { OcxConfig } from '../../src/types';

const original = globalThis.WebSocket;
const originalFetch = globalThis.fetch;
function blueRoster(model: string, allowed = true) {
  return Response.json({ models: [model].map(slug => ({ slug, supported_in_api: true,
    visibility: 'list', available_access_programs: { cyber: [allowed ? 'daybreak_blue' : 'standard'] } })) });
}
const proxyKeys = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy'];
const message = (text: string) => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
const answer = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'fixture answer' }] };
const missing = { type: 'error', status: 400, error: { type: 'invalid_request_error', code: 'previous_response_not_found', message: 'fixture cache miss' } };
const config = { port: 0, defaultProvider: 'openai', providers: { openai: {
  adapter: 'openai-responses', baseUrl: 'https://chatgpt.com/backend-api/codex', authMode: 'forward', codexAccountMode: 'direct',
} } } as OcxConfig;
const account = 'fixture-pool-account';
const identityId = 'pabcdef';
const poolConfig: OcxConfig = { ...config,
  activeCodexAccountId: account, autoSwitchThreshold: 0, codexAccounts: [{ id: account, logLabel: identityId }],
  providers: { openai: { ...config.providers.openai!, codexAccountMode: 'pool' } },
  combos: { spend: { strategy: 'failover', targets: [{ provider: 'openai', model: 'fixture' }] } },
};
let saved: Record<string, string | undefined>;
let release: () => void;
class Socket extends EventTarget {
  static all: Socket[] = [];
  static miss: unknown;
  readyState = 0;
  frames: Record<string, any>[] = [];
  constructor(_url: string, options?: { headers?: Record<string, string> }) {
    super();
    if (options?.headers?.authorization === 'Bearer fixture-rejected-access') {
      throw new Error('fixture rejected upgrade');
    }
    Socket.all.push(this);
    queueMicrotask(() => { this.readyState = 1; this.dispatchEvent(new Event('open')); });
  }
  emit(payload: unknown) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(payload) })); }
  send(text: string) {
    const frame = JSON.parse(text); this.frames.push(frame);
    queueMicrotask(() => {
      if (frame.previous_response_id) { this.emit(Socket.miss); return; }
      const id = `fixture-response-${this.frames.length}`;
      this.emit({ type: 'response.created', response: { id } });
      this.emit({ type: 'response.completed', response: { id, status: 'completed', output: [answer] } });
    });
  }
  close() { if (this.readyState === 3) return; this.readyState = 3; this.dispatchEvent(new Event('close')); }
  ref() {}
  unref() {}
}
beforeEach(() => {
  release = acquireOwnedSpendHome();
  saved = Object.fromEntries(proxyKeys.map(key => [key, process.env[key]]));
  for (const key of proxyKeys) delete process.env[key];
  Socket.miss = missing;
  Socket.all = []; globalThis.WebSocket = Socket as unknown as typeof WebSocket;
  setCodexWsIncrementalUpload(true); setCodexWsReuseAcrossTurns(true);
});
afterEach(() => {
  codexWsPool.dispose(); setCodexWsIncrementalUpload(false); setCodexWsReuseAcrossTurns(false);
  globalThis.WebSocket = original; globalThis.fetch = originalFetch; resetCodexModelEntitlementCacheForTests();
  for (const key of proxyKeys) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
  release();
});
function budget(cap: number, enforced: boolean) {
  return createRequestExecutionBudget({ maxTotalModelSends: cap, baseSendAllowance: cap,
    finalRecoveryAllowance: 0, maxAlternateTargetSends: 0, maxTargetTransitions: 0 }, undefined,
  enforced ? { enforced: true, charge: () => true, refund: () => {}, ensureSeed: () => ({}),
    beginReporter: () => ({ start: () => {}, rebindTarget: () => true, report: () => {}, close: () => {} }) } : undefined);
}
async function run(input: unknown[], sendBudget: ReturnType<typeof budget>, initialPermit?: SingleUseDispatchPermit, runConfig = config,
  model = 'fixture', log: RequestLogContext = { model: '', provider: '' }, cyber?: string, stream = true) {
  const req = new Request('http://localhost/v1/responses', { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer fixture', 'chatgpt-account-id': 'fixture-account', 'thread-id': 'fixture-thread' },
    body: JSON.stringify({ model, input, stream, store: false, ...(cyber && { access_programs: { cyber } }),
      client_metadata: { thread_id: 'fixture-thread', turn_id: 'fixture-turn' } }) });
  return handleResponses(req, runConfig, log, { codexWsRuntimeIdentity: '1.4.4', sendBudget,
    ...(initialPermit ? { comboInitialSend: { permit: initialPermit } } : {}),
    admission: { kind: 'configured', source: 'dedicated', keyId: 'fixture-caller', contextPrincipalId: 'fixture-caller' } });
}

test.each([
  ['daybreak_blue', 'daybreak_blue', 'confirmed_blue'],
  ['daybreak_blue', 'standard', 'reported_standard'],
  ['daybreak_blue', undefined, 'unconfirmed'],
  [undefined, 'daybreak_blue', undefined],
] as const)('native WS program request %s, response %s', async (requested, reported, outcome) => {
  const model = 'gpt-6-sol';
  const log: RequestLogContext = { model, provider: 'openai' };
  class ProgramSocket extends Socket {
    override send(text: string) {
      this.frames.push(JSON.parse(text));
      queueMicrotask(() => this.emit({ type: 'response.completed', response: {
        id: 'fixture-program', model, status: 'completed', output: [answer],
        ...(reported && { access_programs: { cyber: reported } }),
      } }));
    }
  }
  globalThis.fetch = (async () => blueRoster(model)) as typeof fetch;
  globalThis.WebSocket = ProgramSocket as unknown as typeof WebSocket;
  const response = await run([message('test')], budget(1, false), undefined, config, model, log, requested);
  expect(await response.text()).toContain('response.completed');
  const frames = Socket.all.flatMap(socket => socket.frames);
  expect(frames.map(f => [f.type, f.model, f.access_programs])).toEqual([
    ['response.create', model, requested && { cyber: requested }],
  ]);
  addFinalRequestLog('ws-program', Date.now(), log, response.status, { closeReason: 'terminal' }, entry => {
    expect(requestLogDto(entry).daybreakProgramOutcome).toBe(outcome);
    expect(requestLogDto(entry).daybreakProgramReason).toBe(requested ? undefined : "not_requested");
  });
});

test.each([
  ['json', 'daybreak_blue', 'confirmed_blue'],
  ['stream', 'standard', 'reported_standard'],
  ['buffered', undefined, 'unconfirmed'],
  ['stream', 'daybreak_blue', 'conflicting'],
] as const)('native HTTP program evidence in %s (%s)', async (mode, cyber, outcome) => {
  const model = 'gpt-6-sol';
  const log: RequestLogContext = { model, provider: 'openai' };
  const fixture = { ...config, providers: { openai: { ...config.providers.openai!, upstreamWebsocket: false } } };
  const originalFetch = globalThis.fetch;
  const sent: unknown[] = [];
  globalThis.fetch = Object.assign(async (_url: unknown, init?: RequestInit) => {
    if (String(_url).includes("/models")) return blueRoster(model);
    sent.push(JSON.parse(String(init?.body)));
    const response = { object: 'response', id: 'native-blue', status: 'completed', model, output: [answer],
      ...(cyber && { access_programs: { cyber } }) };
    if (mode === 'json') return Response.json(response);
    const events = [
      { type: 'response.created', response: { id: response.id, model,
        ...(outcome === 'conflicting' && { access_programs: { cyber: 'standard' } }) } },
      { type: 'response.completed', response },
    ];
    return new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(''),
      { headers: { 'content-type': 'text/event-stream' } });
  }, { preconnect: originalFetch.preconnect }) as typeof fetch;
  try {
    const response = await run([message('test')], budget(1, false), undefined, fixture, model, log, 'daybreak_blue', mode === 'stream');
    expect(await response.text()).toContain('native-blue');
    expect(sent).toEqual([expect.objectContaining({ model, access_programs: { cyber: 'daybreak_blue' } })]);
    addFinalRequestLog('http-program', Date.now(), log, response.status, { closeReason: 'terminal' }, entry => {
      expect(requestLogDto(entry)).toMatchObject({ servedModel: model, status: 200, daybreakProgramOutcome: outcome });
    });
  } finally { globalThis.fetch = originalFetch; }
});

test.each([true, false])('native Blue Pool skips a standard-only active credential (eligible alternate=%s)', async eligible => {
  const model = 'gpt-6-sol';
  const alternate = 'fixture-alternate';
  const fixture = { ...poolConfig, codexPool: { poolOnly: true },
    codexAccounts: [...poolConfig.codexAccounts!, { id: alternate, logLabel: 'pabcdef2' }],
    providers: { openai: { ...poolConfig.providers.openai!, upstreamWebsocket: false, codexDaybreakModel: 'gpt-5.6-sol' } },
  } as OcxConfig;
  const sent: unknown[] = [];
  bindCodexAccountEgressConfig(fixture);
  for (const id of [account, alternate]) saveCodexAccountCredential(id, { accessToken: id + '-access', refreshToken: id + '-refresh',
    expiresAt: Date.now() + 60 * 60_000, chatgptAccountId: id + '-workspace' });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const auth = new Headers(init?.headers).get('authorization');
    if (url.pathname.endsWith('/models')) return blueRoster(model, eligible && auth === 'Bearer ' + alternate + '-access');
    if (!url.pathname.endsWith('/responses')) return Response.json({});
    const body = JSON.parse(String(init?.body));
    sent.push([auth, body.model, body.access_programs]);
    return Response.json({ object: 'response', id: 'fixture-blue', status: 'completed', model, output: [answer] });
  }) as typeof fetch;
  try {
    const log: RequestLogContext = { model, provider: 'openai' };
    const response = await run([message('test')], budget(1, false), undefined, fixture, model, log, 'daybreak_blue', false);
    const body = await response.text();
    expect(sent).toEqual(eligible ? [['Bearer ' + alternate + '-access', model, { cyber: 'daybreak_blue' }]] : []);
    if (eligible) expect(body).toContain('fixture-blue');
    else {
      expect(response.ok).toBe(false);
      expect(log.daybreakProgramReason).toBe('no_eligible_account');
    }
  } finally { unbindCodexAccountEgressConfig(fixture); }
});

test('native Blue can use the eligible caller when the active pooled account only offers Standard', async () => {
  const model = 'gpt-6-sol';
  const fixture = { ...poolConfig, providers: { openai: { ...poolConfig.providers.openai!, upstreamWebsocket: false } } };
  const sent: unknown[] = [];
  bindCodexAccountEgressConfig(fixture);
  saveCodexAccountCredential(account, { accessToken: 'fixture-pool-access', refreshToken: 'fixture-pool-refresh',
    expiresAt: Date.now() + 60 * 60_000, chatgptAccountId: 'fixture-pool-workspace' });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const auth = new Headers(init?.headers).get('authorization');
    if (url.pathname.endsWith('/models')) return blueRoster(model, auth === 'Bearer fixture');
    if (!url.pathname.endsWith('/responses')) return Response.json({});
    const body = JSON.parse(String(init?.body));
    sent.push([auth, body.model, body.access_programs]);
    return Response.json({ object: 'response', id: 'fixture-main', status: 'completed', model,
      access_programs: { cyber: 'daybreak_blue' }, output: [answer] });
  }) as typeof fetch;
  try {
    const log: RequestLogContext = { model, provider: 'openai' };
    const response = await run([message('test')], budget(1, false), undefined, fixture, model, log, 'daybreak_blue', false);
    expect(await response.text()).toContain('fixture-main');
    expect(sent).toEqual([['Bearer fixture', model, { cyber: 'daybreak_blue' }]]);
    expect(log.daybreakProgramOutcome).toBe('confirmed_blue');
  } finally { unbindCodexAccountEgressConfig(fixture); }
});

test('native Blue refuses a standard-only Direct credential before creating a socket', async () => {
  const model = 'gpt-6-sol';
  const log: RequestLogContext = { model, provider: 'openai' };
  globalThis.fetch = (async () => blueRoster(model, false)) as typeof fetch;
  const response = await run([message('test')], budget(1, false), undefined, config, model, log, 'daybreak_blue');
  expect(response.ok).toBe(false);
  expect(await response.text()).toContain('Daybreak Blue');
  expect(Socket.all).toHaveLength(0);
  expect(log.daybreakProgramReason).toBe('no_eligible_account');
});

const localThread = "00000000-0000-7000-8000-000000000001";
const otherThread = "00000000-0000-7000-8000-000000000002";
async function withThreadPreferences(runTest: (db: Database) => Promise<void>) {
  const home = mkdtempSync(join(tmpdir(), "codex-blue-"));
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  // Exercise the same SQLite root override as a desktop with a separate state directory.
  mkdirSync(join(home, "state"));
  writeFileSync(join(home, "config.toml"), "sqlite_home = " + JSON.stringify(join(home, "state")));
  const db = new Database(join(home, "state", "state_5.sqlite"));
  try {
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE threads(id TEXT PRIMARY KEY, archived INTEGER, daybreak_enabled INTEGER, model_provider TEXT, model TEXT)");
    const insert = db.query("INSERT INTO threads VALUES (?,0,1,'openai',?)");
    insert.run(localThread, "gpt-6-sol");
    insert.run(otherThread, "gpt-5.6-sol");
    await runTest(db);
  } finally {
    db.close();
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
    rmSync(home, { recursive: true });
  }
}

test("saved Blue reads only the current thread, model and live opt-in", () => withThreadPreferences(async db => {
  const own = new Headers({ "thread-id": localThread });
  const other = new Headers({ "thread-id": otherThread, "x-codex-parent-thread-id": localThread });
  const enabled = () => threadRequestsDaybreak(own, "gpt-6-sol");
  expect(enabled()).toBeTrue();
  expect(threadRequestsDaybreak(other, "gpt-5.6-sol")).toBeTrue();
  expect(threadRequestsDaybreak(other, "gpt-6-sol")).toBeFalse();
  expect(threadRequestsDaybreak(own, "gpt-6-sol", "gpt-6-sol--fast")).toBeFalse();
  db.query("UPDATE threads SET model=? WHERE id=?").run("gpt-6-sol--fast", localThread);
  expect(threadRequestsDaybreak(own, "gpt-6-sol", "gpt-6-sol--fast")).toBeTrue();
  expect(threadRequestsDaybreak(own, "gpt-6-sol", "unrelated")).toBeFalse();
  db.query("UPDATE threads SET model=? WHERE id=?").run("gpt-6-sol", localThread);
  expect(threadRequestsDaybreak(new Headers({ session_id: localThread, "x-codex-parent-thread-id": localThread }), "gpt-6-sol")).toBeFalse();
  db.exec("UPDATE threads SET daybreak_enabled = 0");
  expect(enabled()).toBeFalse();
  expect(threadRequestsDaybreak(other, "gpt-5.6-sol")).toBeFalse();
  db.exec("UPDATE threads SET daybreak_enabled = 1, archived = 1");
  expect(enabled()).toBeFalse();
  db.exec("UPDATE threads SET archived = 0, model_provider = 'custom'");
  expect(enabled()).toBeFalse();
  db.exec("UPDATE threads SET model_provider = 'openai'");
  expect(enabled()).toBeTrue();
  db.exec("ALTER TABLE threads RENAME TO old; CREATE TABLE threads AS SELECT * FROM old");
  expect(enabled()).toBeFalse();
  db.exec("DROP TABLE threads; CREATE TABLE threads(id TEXT PRIMARY KEY)");
  expect(enabled()).toBeFalse();
}));

test("saved Blue respects the client selector and login boundary", () => withThreadPreferences(async () => {
  const headers = { "thread-id": localThread, authorization: "Bearer fixture", "chatgpt-account-id": "fixture-account" };
  const route = { modelId: "gpt-6-sol", providerName: "openai", routeKind: "native", provider: config.providers.openai! } as RouteResult;
  const select = (body: object, local = true, dest = route, h: HeadersInit = headers) => {
    const req = new Request("http://localhost/v1/responses", { headers: h });
    return prepareDaybreakSelection(req, dest, config, { model: route.modelId, provider: "openai" }, body, local ? route.modelId : undefined);
  };
  for (const cyber of ["standard", "daybreak_red", "other", null, ""]) {
    const body = { model: route.modelId, access_programs: { cyber } };
    expect(select(body).nativeBlue).toBeFalse();
    expect(body.access_programs.cyber).toBe(cyber);
  }
  const plain = { model: route.modelId };
  expect(select(plain, false).nativeBlue).toBeFalse();
  expect(select(plain, true, route, { "thread-id": localThread }).nativeBlue).toBeFalse();
  expect(select(plain, true, { ...route, providerName: "foreign" }).nativeBlue).toBeFalse();
  expect(select(plain, true, { ...route, credentialDomainRewrite: true }).nativeBlue).toBeFalse();
  expect(select(plain, true, { ...route, routeKind: "policy" }).nativeBlue).toBeFalse();
  expect(select(plain, true, route, { ...headers, "x-openai-subagent": "collab_spawn" }).nativeBlue).toBeFalse();
  expect(select(plain, true, { ...route, provider: { ...route.provider, authMode: "key" } }).nativeBlue).toBeFalse();
  expect(plain).not.toHaveProperty("access_programs");
  const body = { ...plain, access_programs: { future: "unchanged" } };
  expect(select(body)).toMatchObject({ nativeBlue: true, restored: { future: "unchanged", cyber: "daybreak_blue" } });
  expect(body.access_programs).toEqual({ future: "unchanged" });
}));

test.each([true, false])("saved Blue reaches native goal sends only with an eligible credential (%s)", eligible =>
  withThreadPreferences(async () => {
    const model = "gpt-6-sol";
    const calls: unknown[] = [];
    globalThis.fetch = (async (url, init) => {
      if (String(url).includes("/models")) return blueRoster(model, eligible);
      calls.push(JSON.parse(String(init?.body)).access_programs);
      return Response.json({ object: "response", id: "fixture-goal", model, status: "completed", output: [answer],
        access_programs: { cyber: "daybreak_blue" } });
    }) as typeof fetch;
    const log: RequestLogContext = { model, provider: "openai" };
    const req = new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json", authorization: "Bearer fixture",
        "chatgpt-account-id": "fixture-account", "thread-id": localThread },
      body: JSON.stringify({ model, input: [message("Continue")], stream: false, store: false }),
    });
    const res = await handleResponses(req, config, log, { admission: { kind: "loopback", source: "loopback" } });
    await res.text();
    expect(res.ok).toBe(eligible);
    expect(calls).toEqual(eligible ? [{ cyber: "daybreak_blue" }] : []);
    if (eligible) expect(log.daybreakProgramOutcome).toBe("confirmed_blue");
    else expect(log.daybreakProgramReason).toBe("no_eligible_account");
  }));

test("saved Blue stays on an eligible caller across a pooled native WebSocket turn", () =>
  withThreadPreferences(async () => {
    const model = "gpt-6-sol";
    bindCodexAccountEgressConfig(poolConfig);
    try {
      saveCodexAccountCredential(account, { accessToken: "pool-access", refreshToken: "pool-refresh",
        expiresAt: Date.now() + 60 * 60_000, chatgptAccountId: "pool-workspace" });
      globalThis.fetch = (async (url, init) => {
        if (!String(url).includes("/models")) throw new Error("unexpected HTTP dispatch");
        return blueRoster(model, new Headers(init?.headers).get("authorization") === "Bearer fixture");
      }) as typeof fetch;
      class BlueSocket extends Socket {
        override send(text: string) {
          this.frames.push(JSON.parse(text));
          queueMicrotask(() => this.emit({ type: "response.completed", response: {
            id: "fixture-saved-blue", model, status: "completed", output: [answer], access_programs: { cyber: "daybreak_blue" },
          } }));
        }
      }
      globalThis.WebSocket = BlueSocket as unknown as typeof WebSocket;
      const log: RequestLogContext = { model, provider: "openai" };
      const req = new Request("http://localhost/v1/responses", {
        method: "POST", headers: { "content-type": "application/json", authorization: "Bearer fixture",
          "chatgpt-account-id": "fixture-account", "thread-id": localThread },
        body: JSON.stringify({ model, input: [message("Continue")], stream: true, store: false }),
      });
      const res = await handleResponses(req, poolConfig, log, {
        codexWsRuntimeIdentity: "1.4.4", admission: { kind: "loopback", source: "loopback" },
      });
      expect(await res.text()).toContain("response.completed");
      expect(Socket.all.flatMap(socket => socket.frames)).toEqual([
        expect.objectContaining({ model, access_programs: { cyber: "daybreak_blue" } }),
      ]);
      expect(log.daybreakProgramOutcome).toBe("confirmed_blue");
      expect(log.accountLogLabel).not.toBe(identityId);
    } finally { unbindCodexAccountEgressConfig(poolConfig); }
  }));

test("saved Blue reaches the native compact endpoint for another enabled model", () =>
  withThreadPreferences(async () => {
    const model = "gpt-5.6-sol";
    const calls: Request[] = [];
    globalThis.fetch = (async (url, init) => {
      if (String(url).includes("/models")) return blueRoster(model);
      calls.push(new Request(url, init));
      return Response.json({ object: "response.compaction", output: [{ type: "compaction", encrypted_content: "fixture" }],
        access_programs: { cyber: "daybreak_blue" } });
    }) as typeof fetch;
    const log: RequestLogContext = { model, provider: "openai" };
    const req = compactionRequest(baseCompactionBody({ model }), undefined, {
      authorization: "Bearer fixture", "chatgpt-account-id": "fixture-account", "thread-id": otherThread,
    });
    const res = await handleResponsesCompact(req, config, log, undefined, { kind: "loopback", source: "loopback" });
    await res.text();
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(await calls[0]!.json()).toMatchObject({ model, access_programs: { cyber: "daybreak_blue" } });
    expect(log.daybreakProgramOutcome).toBe("confirmed_blue");
  }));

async function warmCombo() {
  saveCodexAccountCredential(account, { accessToken: 'fixture-pool-access', refreshToken: 'fixture-pool-refresh',
    expiresAt: Date.now() + 60 * 60_000, chatgptAccountId: 'fixture-account' });
  const initial = [message('fixture prefix '.repeat(100))];
  const warm = await run(initial, budget(1, false), undefined, poolConfig);
  expect(await warm.text()).toContain('response.completed');
  expect(Socket.all).toHaveLength(1);
  return [...initial, answer, message('next')];
}

test.each([
  ['ordinary miss', missing, undefined],
  ['retryable false', { ...missing, response: { retryable: false } }, 'upstream_response_refused'],
  ['error retryable false', { ...missing, error: { ...missing.error, retryable: false } }, 'upstream_response_refused'],
  ['nested incomplete retryable false', { ...missing, response: { incomplete_details: { retryable: false } } }, 'upstream_response_refused'],
  ['last_error retryable false', { ...missing, last_error: { retryable: false } }, 'upstream_response_refused'],
  ['header veto', { ...missing, headers: { 'X-Should-Retry': 'false', 'Retry-After': '30' } }, 'upstream_response_refused'],
  ['recognized refusal', { ...missing, last_error: { code: 'upstream_reset_replay_refused' } }, 'upstream_reset_replay_refused'],
  ['root refusal code', { ...missing, code: 'upstream_response_refused' }, 'upstream_response_refused'],
] as const)('cache-miss recovery honors %s before admission', async (_label, frame, code) => {
  const input = await warmCombo();
  Socket.miss = frame;
  const shared = budget(3, true);
  const log: RequestLogContext = { model: '', provider: '' };
  const response = await run(input, shared, undefined, poolConfig, 'fixture', log);
  const body = await response.text();
  const frames = Socket.all.flatMap(socket => socket.frames).slice(1);
  expect(frames[0]?.previous_response_id).toBe('fixture-response-1');
  expect({ sends: frames.length, charged: shared.used, started: shared.physicalStarted,
    recorded: log.activeAttempt?.sendCount, status: response.status }).toEqual(code
    ? { sends: 1, charged: 1, started: 1, recorded: 1, status: 429 }
    : { sends: 2, charged: 2, started: 2, recorded: 1, status: 200 });
  if (code) {
    expect(log.activeAttempt?.recoveryKinds).toEqual([]);
    expect(log.activeAttempt?.recoveryWithheld ?? []).toEqual([]);
    expect(log.attempts).toEqual([expect.objectContaining({ ordinal: 1, sendCount: 1, recoveryKinds: [] })]);
    expect(response.headers.get('x-should-retry')).toBe('false');
    expect(response.headers.get('retry-after')).toBeNull();
    expect(JSON.parse(body).error).toMatchObject({ code, message: REPLAY_REFUSAL_MESSAGE });
  } else {
    expect(frames[1]?.previous_response_id).toBeUndefined();
    expect(body).toContain('response.completed');
  }
});

test.each(['native-first-refused', 'first-refused', 'guard-refused', 'sent-then-disconnected'] as const)('Daybreak WebSocket retry spend follows the create frame: %s', async outcome => {
  const normalFetch = globalThis.fetch;
  const alias = 'gpt-daybreak-blue-latest', concrete = 'gpt-6-sol';
  const fixture = { ...poolConfig, codexPool: { poolOnly: true } };
  bindCodexAccountEgressConfig(fixture);
  saveCodexAccountCredential(account, { accessToken: 'fixture-blue', refreshToken: 'fixture-refresh',
    expiresAt: Date.now() + 60 * 60_000, chatgptAccountId: 'fixture-blue-workspace' });
  resetCodexModelEntitlementCacheForTests();
  setCodexWsReuseAcrossTurns(false);
  const frames: Record<string, unknown>[] = [];
  let rejectedAtOpen = false, unexpectedHttp = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (new URL(input instanceof Request ? input.url : String(input)).pathname.endsWith('/models')) {
      return Response.json({ models: [alias, concrete].map(slug => ({ slug, supported_in_api: true,
        visibility: 'list', available_access_programs: { cyber: ['daybreak_blue'] } })) });
    }
    unexpectedHttp++;
    return new Response(null, { status: 500 });
  }) as typeof fetch;
  class DaybreakSocket extends Socket {
    constructor(url: string, options?: { headers?: Record<string, string> }) {
      super(url, options);
      if ((frames.length === 0 && outcome.endsWith('first-refused')) || (frames.length === 1 && outcome === 'guard-refused')) {
        invalidateCodexModelEntitlementsForAccount(account);
        rejectedAtOpen = true;
      }
    }
    override send(text: string) {
      const frame = JSON.parse(text);
      frames.push(frame);
      queueMicrotask(() => frames.length === 1 ? this.emit({ type: 'error', status: 400,
        error: { code: 'invalid_request_error', message: `The '${concrete}' model is not supported when using Codex with a ChatGPT account.` } }) : this.close());
    }
  }
  globalThis.WebSocket = DaybreakSocket as unknown as typeof WebSocket;
  try {
    const lines: string[] = [];
    const ledger = createSpendReservationLedger({ salt: 'fixture-blue-spend', journal: { read: () => [...lines], append: line => { lines.push(line); } },
      policy: { ...DEFAULT_SPEND_RESERVATION_POLICY, pool: { maxTokens: 100_000 } } });
    const log: RequestLogContext = { model: '', provider: '', spendInputEstimateTokens: 10 };
    const tracker = createRequestSpendTracker(log, undefined, ledger);
    const shared = capRequestExecutionBudgetSends(createRequestExecutionBudget(undefined, undefined, tracker), 2);
    const native = outcome === 'native-first-refused';
    const response = await run([message('test')], shared, undefined, fixture, native ? concrete : alias, log, native ? 'daybreak_blue' : undefined);
    await response.text().catch(() => undefined); // A socket that closes after the frame may surface a broken body.
    const sends = outcome.endsWith('first-refused') ? 0 : outcome === 'guard-refused' ? 1 : 2;
    expect(log.daybreakProgramOutcome).toBe(sends ? 'unconfirmed' : undefined);
    expect(frames.map(frame => [frame.type, frame.model, frame.access_programs])).toEqual(
      Array.from({ length: sends }, () => ['response.create', concrete, { cyber: 'daybreak_blue' }]));
    expect(rejectedAtOpen).toBe(sends < 2);
    expect(unexpectedHttp).toBe(0);
    expect(shared.used).toBe(sends);
    expect(shared.physicalStarted).toBe(sends);
    expect(lines.map(line => JSON.parse(line)).filter(record => record.kind === 'dispatch')).toHaveLength(sends);
    tracker.settle(undefined);
    await ledger.waitForReporterDrain();
    if (sends === 0) expect(ledger.snapshot('pool', 'openai')).toBeUndefined();
    else expect(ledger.snapshot('pool', 'openai')).toMatchObject({ reserved: 0, unresolved: sends * 10 });
  } finally {
    globalThis.fetch = normalFetch;
    resetCodexModelEntitlementCacheForTests();
    unbindCodexAccountEgressConfig(fixture);
  }
});

test.each([1, 2])('stored credential replay accounts for admitted cache recovery (replay slots=%s)', async replaySlots => {
  const prefix = [message('fixture prefix '.repeat(100))];
  const input = [...prefix, answer, message('next')];
  const saveToken = (accessToken: string) => saveCodexAccountCredential(account, {
    accessToken, refreshToken: 'fixture-pool-refresh', expiresAt: Date.now() + 60 * 60_000,
    chatgptAccountId: 'fixture-account',
  });
  saveToken('fixture-rejected-access');
  const shared = budget(1 + replaySlots, true);
  const log: RequestLogContext = { model: '', provider: '' };
  const originalFetch = globalThis.fetch;
  let sendsBeforeReplay = 0;
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    expect(String(input)).toBe('https://chatgpt.com/backend-api/codex/responses');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture-rejected-access');
    sendsBeforeReplay = shared.physicalStarted;
    // Publish the replacement as the rejected request completes, avoiding any real refresh call.
    saveToken('fixture-pool-access');
    const warm = await run(prefix, budget(1, false), undefined, poolConfig);
    expect(await warm.text()).toContain('response.completed');
    return Response.json({ error: { code: 'invalid_token' } }, { status: 401 });
  }, { preconnect: originalFetch.preconnect }) as typeof fetch;
  try {
    const response = await run(input, shared, undefined, poolConfig, 'fixture', log);
    const body = await response.text();
    const frames = Socket.all.flatMap(socket => socket.frames);
    expect(sendsBeforeReplay).toBe(1);
    expect(frames[1]?.previous_response_id).toBe('fixture-response-1');
    expect(frames).toHaveLength(1 + replaySlots);
    expect(body).toContain(replaySlots === 2 ? 'response.completed' : 'previous_response_not_found');
    expect(shared.used - sendsBeforeReplay).toBe(replaySlots);
    expect(log.activeAttempt?.sendCount).toBe(replaySlots);
  } finally { globalThis.fetch = originalFetch; }
});

for (const { pool, ceiling, recovered, maxTrackedSends } of [
  { pool: 100, ceiling: 10, recovered: false },
  { pool: 100, ceiling: 20, recovered: true },
  { pool: undefined, ceiling: 10, recovered: false },
  { pool: undefined, ceiling: 20, recovered: true },
  { pool: undefined, ceiling: 20, recovered: false, maxTrackedSends: 2 },
  { pool: undefined, ceiling: undefined, recovered: true },
]) {
  test(`Combo cache-miss resend requires fresh spend on its selected account (pool=${pool}, ceiling=${ceiling}, capacity=${maxTrackedSends})`, async () => {
    const input = await warmCombo();

    const ledger = createSpendReservationLedger({ salt: 'fixture-spend', journal: { read: () => [], append: () => {} },
      policy: { ...DEFAULT_SPEND_RESERVATION_POLICY, pool: { maxTokens: pool }, identity: { maxTokens: ceiling },
        ...(maxTrackedSends === undefined ? {} : { maxTrackedSends }) } });
    const log: RequestLogContext = { model: '', provider: '', spendInputEstimateTokens: 10 };
    const tracker = createRequestSpendTracker(log, undefined, ledger);
    const shared = createRequestExecutionBudget(undefined, undefined, tracker);
    const response = await run(input, shared, undefined, poolConfig, 'combo/spend', log);
    const body = await response.text();
    const frames = Socket.all.flatMap(socket => socket.frames);
    expect(frames[1]?.previous_response_id).toBe('fixture-response-1');
    expect(frames).toHaveLength(recovered ? 3 : 2);
    if (recovered) expect(frames[2]!.input).toEqual(input);
    expect(response.status).toBe(recovered ? 200 : 400);
    expect(body).toContain(recovered ? 'response.completed' : 'previous_response_not_found');
    expect(shared.used).toBe(recovered ? 2 : 1);
    expect(shared.physicalStarted).toBe(pool !== undefined ? (recovered ? 2 : 1) : 0);
    expect(ledger.snapshot('identity', identityId)?.reserved).toBe(recovered && ceiling !== undefined ? 20 : 10);
    expect(ledger.snapshot('pool', 'openai')?.reserved).toBe(recovered ? 20 : 10);
    tracker.settle(recovered ? { inputTokens: 7 } : undefined);
    await ledger.waitForReporterDrain();
    const settled = recovered ? 7 : 0;
    expect(ledger.snapshot('identity', identityId)).toMatchObject({ reserved: 0, settled, unresolved: ceiling === undefined ? 0 : 10 });
    expect(ledger.snapshot('pool', 'openai')).toMatchObject({ reserved: 0, settled, unresolved: 10 });
  });
}

for (const recovered of [false, true]) {
  test(`unseeded Combo prices both sends under an identity-only ceiling (recovered=${recovered})`, async () => {
    const input = await warmCombo();
    const estimated = estimateTokens(JSON.stringify({ ...Socket.all[0]!.frames[0], input }), 'fixture');
    expect(estimated).toBeGreaterThan(0);
    const ledger = createSpendReservationLedger({ salt: 'fixture-spend', journal: { read: () => [], append: () => {} },
      policy: { ...DEFAULT_SPEND_RESERVATION_POLICY, identity: { maxTokens: (recovered ? 2 : 1) * estimated } } });
    const log: RequestLogContext = { model: '', provider: '' };
    const tracker = createRequestSpendTracker(log, undefined, ledger);
    const shared = createRequestExecutionBudget(undefined, undefined, tracker);

    const response = await run(input, shared, undefined, poolConfig, 'combo/spend', log);
    const body = await response.text();
    const frames = Socket.all.flatMap(socket => socket.frames);
    expect(frames[1]?.previous_response_id).toBe('fixture-response-1');
    expect(frames).toHaveLength(recovered ? 3 : 2);
    expect(response.status).toBe(recovered ? 200 : 400);
    expect(body).toContain(recovered ? 'response.completed' : 'previous_response_not_found');
    expect(shared.used).toBe(recovered ? 2 : 1);
    expect(ledger.snapshot('identity', identityId)?.reserved).toBe((recovered ? 2 : 1) * estimated);
    expect(ledger.snapshot('pool', 'openai')?.reserved ?? 0).toBe(recovered ? estimated : 0);
    if (recovered) expect(frames[2]!.input).toEqual(input);

    tracker.settle(recovered ? { inputTokens: 7 } : undefined);
    await ledger.waitForReporterDrain();
    expect(ledger.snapshot('identity', identityId)).toMatchObject({ reserved: 0, settled: recovered ? 7 : 0, unresolved: estimated });
  });
}

test('recovery with no input estimate cannot reserve another send', () => {
  const ledger = createSpendReservationLedger({ salt: 'fixture-spend', journal: { read: () => [], append: () => {} },
    policy: { ...DEFAULT_SPEND_RESERVATION_POLICY, pool: { maxTokens: 100 } } });
  const tracker = createRequestSpendTracker({ provider: 'openai' }, undefined, ledger);
  const shared = createRequestExecutionBudget(undefined, undefined, tracker);

  expect(shared.reserveDispatch({ sendClass: 'transient', targetKey: 'openai/fixture', incrementalRecovery: {} }))
    .toEqual({ allowed: false, reason: 'spend-exhausted' });
  expect(shared.used).toBe(0);
  expect(ledger.snapshot('pool', 'openai')).toBeUndefined();
});

for (const maxTokens of [11, 12]) {
  test(`cache-miss recovery prices the prepared input under an explicit compact send cap (pool=${maxTokens})`, async () => {
    const ledger = createSpendReservationLedger({ salt: 'fixture-spend', journal: { read: () => [], append: () => {} },
      policy: { ...DEFAULT_SPEND_RESERVATION_POLICY, pool: { maxTokens } } });
    const tracker = createRequestSpendTracker({ provider: 'openai', spendOutputCeilingTokens: 1 }, undefined, ledger);
    const shared = capRequestExecutionBudgetSends(createRequestExecutionBudget(undefined, undefined, tracker), 2)!;
    const refusal = new Response('fixture cache miss', { status: 400 });
    let resends = 0;
    const response = await fetchWithTransientRetry(async () => {
      const recovered = await capturePhysicalSendRecovery()!(async dispatch => {
        dispatch();
        resends++;
      }, 10);
      return recovered ? new Response('recovered') : refusal;
    }, { attempts: 3, onSendsConsumed: createPhysicalSendReporter(shared, () => ({ poolId: 'openai' })) });

    const recovered = maxTokens === 12;
    expect(response.status).toBe(recovered ? 200 : 400);
    expect(resends).toBe(recovered ? 1 : 0);
    expect(shared.used).toBe(recovered ? 2 : 1);
    expect(shared.physicalStarted).toBe(shared.used);
    expect(ledger.snapshot('pool', 'openai')?.reserved).toBe(recovered ? 12 : 1);
    tracker.settle(undefined);
    await ledger.waitForReporterDrain();
    expect(ledger.snapshot('pool', 'openai')?.unresolved).toBe(recovered ? 12 : 1);
  });
}

for (const retry of [fetchWithResetRetry, fetchWithTransientRetry]) {
  test(`${retry.name} refuses recovery when its only slot funded the delta`, async () => {
    const shared = budget(4, false);
    let recoverySends = 0;
    const refused = new Response('fixture cache miss', { status: 400 });
    const result = await retry(async () => {
      const recovered = await capturePhysicalSendRecovery()!(async dispatch => {
        dispatch();
        recoverySends++;
      });
      return recovered ? new Response('unexpected recovery') : refused;
    }, { attempts: 1, onSendsConsumed: createPhysicalSendReporter(shared, () => ({ poolId: 'fixture' })) });
    expect(result).toBe(refused);
    expect(recoverySends).toBe(0);
    expect(shared.used).toBe(1);
  });
}
for (const enforced of [false, true]) for (const prepaid of [false, true]) {
  for (const [cap, expectedSends] of [[2, 2], [3, 3], [4, 3]] as const) for (const failure of ['503', 'reset'] as const) {
    test(`providerFetch bounds failed HTTP recovery (cap=${cap}, failure=${failure}, enforced=${enforced}, prepaid=${prepaid})`, async () => {
      const initial = [message('a'.repeat(8 * 1024 * 1024))];
      expect(await (await run(initial, budget(1, enforced))).text()).toContain('response.completed');
      const shared = budget(cap, enforced);
      const booking = prepaid ? shared.reserveDispatch({ sendClass: 'initial', targetKey: 'fixture-target', countedExternally: true }) : undefined;
      if (booking && !booking.allowed) throw new Error('fixture initial reservation refused');
      const permit = booking?.allowed ? booking.permit : undefined;
      let httpSends = 0;
      const fetchBefore = globalThis.fetch;
      globalThis.fetch = Object.assign(async () => {
        httpSends++;
        if (failure === 'reset') throw Object.assign(new Error('fixture reset'), { code: 'ECONNRESET' });
        return new Response('fixture transient', { status: 503 });
      }, { preconnect: fetchBefore.preconnect }) as typeof fetch;
      try {
        const runConfig = { ...config, providers: { openai: { ...config.providers.openai!, retryOnReset: {} } } };
        const response = await run([...initial, answer, message('b'.repeat(8 * 1024 * 1024))], shared, permit, runConfig);
        const body = await response.text();
        expect(httpSends).toBe(expectedSends - 1);
        expect(Socket.all.flatMap(socket => socket.frames)).toHaveLength(2);
        expect(shared.used).toBe(expectedSends);
        if (enforced) expect(shared.physicalStarted).toBe(expectedSends);
        expect(response.status).toBe(failure === '503' ? 503 : 429);
        expect(body).toContain(failure === '503' ? 'fixture transient' : 'upstream_reset_replay_refused');
        permit?.release();
        expect(shared.used).toBe(expectedSends);
      } finally { globalThis.fetch = fetchBefore; permit?.release(); }
    });
  }
}
for (const lane of ['Codex HTTP-only', 'non-Codex'] as const) {
  for (const refused of [false, true]) {
    test(`${lane} combo prepaid receipt follows physical HTTP dispatch (refused=${refused})`, async () => {
      let sends = 0;
      let workflowStarts = 0;
      const shared = createRequestExecutionBudget({ maxTotalModelSends: 3, baseSendAllowance: 3,
        finalRecoveryAllowance: 0, maxAlternateTargetSends: 0, maxTargetTransitions: 0 }, undefined,
      { charge: () => true, refund: () => {}, startRequest: () => {}, beforePhysicalSend: () => { workflowStarts++; return true; } });
      const booking = shared.reserveDispatch({ sendClass: 'initial', targetKey: 'fixture-target', countedExternally: true });
      if (!booking.allowed) throw new Error('fixture reservation refused');
      const execute = (async () => {
        sends++;
        return new Response('fixture wire response', { status: 418 });
      }) as typeof fetch;
      const provider = { ...config.providers.openai!, upstreamWebsocket: false, fetch: execute,
        ...(lane === 'non-Codex' ? { baseUrl: 'https://fixture.invalid/v1', authMode: 'key' as const, apiKey: 'fixture' } : {}),
        ...(refused ? { proxy: 'http://egress.invalid:3128' } : {}),
      };
      try {
        const response = await run([message('fixture input')], shared, booking.permit,
          { ...config, providers: { openai: provider } });
        const body = await response.text();
        if (refused) expect(body).toContain('egress');
        else expect(body).toContain('fixture wire response');
        booking.permit.release();
        expect(Socket.all).toHaveLength(0);
        expect(sends).toBe(refused ? 0 : 1);
        expect(workflowStarts).toBe(refused ? 0 : 1);
        expect(shared.used).toBe(refused ? 0 : 1);
      } finally { booking.permit.release(); }
    });
  }
}
for (const enforced of [false, true]) for (const failure of ['503', 'reset'] as const) {
  test(`providerFetch keeps ordinary HTTP retries at two sends (failure=${failure}, enforced=${enforced})`, async () => {
    setCodexWsIncrementalUpload(false);
    let httpSends = 0;
    const fetchBefore = globalThis.fetch;
    globalThis.fetch = Object.assign(async () => {
      httpSends++;
      if (failure === 'reset') throw Object.assign(new Error('fixture reset'), { code: 'ECONNRESET' });
      return new Response('fixture transient', { status: 503 });
    }, { preconnect: fetchBefore.preconnect }) as typeof fetch;
    try {
      const shared = budget(2, enforced);
      const runConfig = { ...config, providers: { openai: { ...config.providers.openai!, retryOnReset: {} } } };
      const response = await run([message('a'.repeat(17 * 1024 * 1024))], shared, undefined, runConfig);
      const body = await response.text();
      expect(httpSends).toBe(2);
      // Each retry checks its own handshake. Neither upgrade spends a generation.
      expect(Socket.all.map(socket => socket.frames.length)).toEqual([0, 0]);
      expect(shared.used).toBe(2);
      if (enforced) expect(shared.physicalStarted).toBe(2);
      expect(response.status).toBe(failure === '503' ? 503 : 429);
      expect(body).toContain(failure === '503' ? 'fixture transient' : 'upstream_reset_replay_refused');
    } finally { globalThis.fetch = fetchBefore; }
  });
}
for (const ceiling of [1, 2]) test(`a cache-miss recovery claims the workflow send ceiling at physical admission (\`#8149\`, ceiling=${ceiling})`, async () => {
  const initial = [message('fixture prefix '.repeat(100))];
  await (await run(initial, budget(1, false))).text();
  let claims = 0;
  const shared = createRequestExecutionBudget({ maxTotalModelSends: 3, baseSendAllowance: 3,
    finalRecoveryAllowance: 0, maxAlternateTargetSends: 0, maxTargetTransitions: 0 }, undefined,
  { charge: () => true, refund: () => {}, startRequest: () => {}, beforePhysicalSend: () => ++claims <= ceiling });
  const response = await run([...initial, answer, message('next')], shared);
  const body = await response.text();
  // The delta claims one root send; the full recovery must claim its own before it leaves.
  expect(claims).toBe(2);
  expect(Socket.all[0]!.frames).toHaveLength(ceiling === 1 ? 2 : 3);
  expect(response.status).toBe(ceiling === 1 ? 400 : 200);
  expect(body).toContain(ceiling === 1 ? 'previous_response_not_found' : 'response.completed');
});
for (const enforced of [false, true]) {
  for (const cap of [1, 2]) test(`providerFetch retains a combo's prepaid budget during recovery (cap=${cap}, enforced=${enforced})`, async () => {
    const initial = [message('fixture prefix '.repeat(100))];
    await (await run(initial, budget(1, enforced))).text();
    const shared = budget(cap, enforced);
    const booking = shared.reserveDispatch({ sendClass: 'initial', targetKey: 'fixture-target', countedExternally: true });
    expect(booking.allowed).toBe(true);
    if (!booking.allowed) throw new Error('fixture initial reservation refused');
    const response = await run([...initial, answer, message('next')], shared, booking.permit);
    const body = await response.text();
    expect(response.status).toBe(cap === 1 ? 400 : 200);
    expect(body).toContain(cap === 1 ? 'previous_response_not_found' : 'response.completed');
    expect(Socket.all[0]!.frames).toHaveLength(cap + 1);
    expect(shared.used).toBe(cap);
    if (enforced) expect(shared.physicalStarted).toBe(cap);
    booking.permit.release();
    expect(shared.used).toBe(cap);
  });
  test(`providerFetch refuses a cache-miss resend at one send (enforced=${enforced})`, async () => {
    const initial = [message('fixture prefix '.repeat(100))];
    expect(await (await run(initial, budget(1, enforced))).text()).toContain('response.completed');
    const shared = budget(1, enforced);
    const response = await run([...initial, answer, message('next')], shared);
    const body = await response.text();
    expect(Socket.all[0]!.frames).toHaveLength(2);
    expect(response.status).toBe(400);
    expect(body).toContain('previous_response_not_found');
    expect(shared.used).toBe(1);
    if (enforced) expect(shared.physicalStarted).toBe(1);
  });
  test(`providerFetch charges both delta and full recovery exactly once (enforced=${enforced})`, async () => {
    const initial = [message('fixture prefix '.repeat(100))];
    await (await run(initial, budget(1, enforced))).text();
    const shared = budget(2, enforced);
    const input = [...initial, answer, message('next')];
    const response = await run(input, shared);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('response.completed');
    expect(Socket.all[0]!.frames).toHaveLength(3);
    expect(Socket.all[0]!.frames[2]!.input).toEqual(input);
    expect(shared.used).toBe(2);
    if (enforced) expect(shared.physicalStarted).toBe(2);
  });
  test(`providerFetch refuses oversized HTTP recovery at one send (enforced=${enforced})`, async () => {
    const initial = [message('a'.repeat(8 * 1024 * 1024))];
    await (await run(initial, budget(1, enforced))).text();
    let httpSends = 0;
    const fetchBefore = globalThis.fetch;
    globalThis.fetch = Object.assign(async () => { httpSends++; return new Response('unexpected recovery'); }, { preconnect: fetchBefore.preconnect }) as typeof fetch;
    try {
      const shared = budget(1, enforced);
      const response = await run([...initial, answer, message('b'.repeat(8 * 1024 * 1024))], shared);
      const body = await response.text();
      expect(httpSends).toBe(0);
      expect(response.status).toBe(400);
      expect(body).toContain('previous_response_not_found');
      expect(Socket.all[0]!.frames).toHaveLength(2);
      expect(shared.used).toBe(1);
      if (enforced) expect(shared.physicalStarted).toBe(1);
    } finally { globalThis.fetch = fetchBefore; }
  });
  test(`providerFetch charges oversized HTTP recovery exactly once (enforced=${enforced})`, async () => {
    const initial = [message('a'.repeat(8 * 1024 * 1024))];
    await (await run(initial, budget(1, enforced))).text();
    let httpSends = 0;
    const fetchBefore = globalThis.fetch;
    const input = [...initial, answer, message('b'.repeat(8 * 1024 * 1024))];
    globalThis.fetch = Object.assign(async (_url: unknown, init?: RequestInit) => {
      httpSends++;
      const encoding = new Headers(init?.headers).get('content-encoding');
      const raw = init!.body as Uint8Array;
      const decoded = encoding === 'zstd' ? Bun.zstdDecompressSync(raw)
        : encoding === 'gzip' ? Bun.gunzipSync(raw)
        : raw;
      const body = JSON.parse(new TextDecoder().decode(decoded));
      expect(body.input).toEqual(input);
      expect(body.previous_response_id).toBeUndefined();
      return new Response('full HTTP recovery', { headers: { 'content-type': 'text/event-stream' } });
    }, { preconnect: fetchBefore.preconnect }) as typeof fetch;
    try {
      const shared = budget(2, enforced);
      const response = await run(input, shared);
      expect(await response.text()).toContain('full HTTP recovery');
      expect(httpSends).toBe(1);
      expect(Socket.all[0]!.frames).toHaveLength(2);
      expect(shared.used).toBe(2);
      if (enforced) expect(shared.physicalStarted).toBe(2);
    } finally { globalThis.fetch = fetchBefore; }
  });
}
