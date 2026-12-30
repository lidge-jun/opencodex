import { heapStats } from 'bun:jsc';
import { createTurnReplayState, runInTurnReplayScope } from '../../src/lib/turn-replay-gate';
import { TurnReplaySealedError } from '../../src/server/responses/send-admission';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { REPLAY_REFUSAL_MESSAGE, setReplayRefusalRetryable, UPSTREAM_RESET_REPLAY_REFUSED_CODE } from '../../src/lib/upstream-retry';
import { codexWsUpstreamFetch } from '../../src/server/responses/ws-upstream';
import { codexWsPool } from '../../src/server/responses/codex-ws-pool';
import { providerFetch } from '../../src/server/responses/provider-fetch';
import { setCodexWsIncrementalUpload } from '../../src/server/responses/codex-ws-incremental';
import { setCodexWsReuseAcrossTurns } from '../../src/config/codex-ws-reuse-setting';

const url = 'https://chatgpt.com/backend-api/codex/responses';
const message = (role: string, text: string) => ({ role, content: text });
const initial = [message('user', 'retained private history '.repeat(100))];
const answer = message('assistant', 'answer');
const follow = [...initial, answer, message('user', 'next')];
const missing = { type: 'error', error: { type: 'invalid_request_error', code: 'previous_response_not_found', message: 'expired' } };
const unsupported = { type: 'error', status: 400, error: { type: 'invalid_request_error',
  code: 'unsupported_persisted_item_context', param: 'previous_response_id', message: 'unsupported fixture context' } };
const original = globalThis.WebSocket;
const proxyKeys = ['HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy'];
let saved: Record<string, string | undefined>;
let respond: (socket: Socket, frame: any) => void;
class Socket extends EventTarget {
  static all: Socket[] = [];
  readyState = 0;
  frames: any[] = [];
  texts: string[] = [];
  constructor(..._args: any[]) {
    super(); Socket.all.push(this);
    queueMicrotask(() => { this.readyState = 1; this.dispatchEvent(new Event('open')); });
  }
  emit(payload: unknown) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(payload) })); }
  complete() {
    const id = `response-${Socket.all.indexOf(this)}-${this.frames.length}`;
    this.emit({ type: 'response.created', response: { id } });
    this.emit({ type: 'response.completed', response: { id, status: 'completed', output: [answer] } });
  }
  send(text: string) {
    const frame = JSON.parse(text); this.frames.push(frame); this.texts.push(text);
    queueMicrotask(() => respond(this, frame));
  }
  close() { if (this.readyState === 3) return; this.readyState = 3; this.dispatchEvent(new Event('close')); }
  ref() {}
  unref() {}
}
beforeEach(() => {
  saved = Object.fromEntries(proxyKeys.map(key => [key, process.env[key]]));
  for (const key of proxyKeys) delete process.env[key];
  Socket.all = [];
  globalThis.WebSocket = Socket as unknown as typeof WebSocket;
  setCodexWsIncrementalUpload(true); setCodexWsReuseAcrossTurns(true);
  respond = (socket, frame) => frame.previous_response_id ? socket.emit(missing) : socket.complete();
});
afterEach(() => {
  codexWsPool.dispose(); setCodexWsIncrementalUpload(false); setCodexWsReuseAcrossTurns(false);
  globalThis.WebSocket = original;
  for (const key of proxyKeys) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
});
const fallback = (async () => { throw new Error('unexpected HTTP fallback'); }) as typeof fetch;
const init = (input: unknown[], extra: Record<string, unknown> = {}) => ({ method: 'POST',
    headers: { authorization: 'Bearer fixture', 'chatgpt-account-id': 'fixture', 'thread-id': 'thread' },
    body: JSON.stringify({ model: 'fixture-model', stream: true, store: false,
      client_metadata: { thread_id: 'thread', turn_id: 'turn' }, input, ...extra }) });
function run(input = follow, caller = 'principal:alice', extra: Record<string, unknown> = {},
  dispatch?: (body?: BodyInit | null) => void, signal?: AbortSignal, http = fallback, guard?: () => void, pace?: () => Promise<void>) {
  return codexWsUpstreamFetch(url, { ...init(input, extra), signal },
  http, '1.4.4', undefined, guard, undefined, pace, dispatch, undefined, undefined, undefined, caller);
}
async function seed(input = initial) { expect(await (await run(input)).text()).toContain('response.completed'); }

test('a committed image delta releases its full recovery payload before completion', async () => {
  const size = 10 * 1024 ** 2;
  const next = message('user', 'follow');
  const fetcher = providerFetch({ adapter: 'openai-responses', baseUrl: 'https://chatgpt.com/backend-api/codex' },
    '1.5.0', { codexWsCaller: 'principal:alice' });
  const request = (...tail: unknown[]) => fetcher(url, init([
    { role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,' + 'A'.repeat(size) }] }, ...tail,
  ]));
  expect(await (await request()).text()).toContain('response.completed');
  const socket = Socket.all[0]!;
  socket.frames.length = socket.texts.length = 0;
  const live = async () => { await Bun.sleep(0); Bun.gc(true); return heapStats().extraMemorySize; };
  await live();
  const before = await live();
  respond = s => s.emit({ type: 'response.created', response: { id: 'delta' } });
  const response = await request(answer, next);
  expect(socket.frames[0].input).toEqual([next]);
  await live();
  expect(await live() - before).toBeLessThan(size / 2);
  socket.emit({ type: 'response.completed', response: { id: 'delta', status: 'completed', output: [answer] } });
  expect(await response.text()).toContain('response.completed');
  respond = s => s.complete();
  expect(await (await request(answer, next, answer, message('user', 'again'))).text()).toContain('response.completed');
  expect(socket.frames[1].previous_response_id).toBe('delta');
});

test('a proxy delta cache miss resends the exact full create once and seeds its completed history', async () => {
  await seed(); let dispatches = 0; let guards = 0;
  const response = await run(follow, 'principal:alice', {}, () => dispatches++, undefined, fallback, () => guards++);
  expect(await response.text()).toContain('response.completed');
  expect(Socket.all).toHaveLength(1);
  const frames = Socket.all[0]!.frames;
  expect(frames).toHaveLength(3);
  expect(frames[1].input).toEqual([follow[2]]);
  expect(frames[1].previous_response_id).toBe('response-0-1');
  expect(frames[2]).toEqual({ ...frames[0], input: follow });
  expect(dispatches).toBe(2); expect(guards).toBe(3);
  await (await run([...follow, answer, message('user', 'third')])).text();
  expect(frames[3].previous_response_id).toBe('response-0-3');
});

test('the physical-send callback reports the delta and then the full recovery frame that left (`#8453`)', async () => {
  await seed(); const reported: (BodyInit | null | undefined)[] = [];
  expect(await (await run(follow, 'principal:alice', {}, body => reported.push(body))).text()).toContain('response.completed');
  const texts = Socket.all[0]!.texts;
  expect(texts).toHaveLength(3);
  expect(reported).toEqual([texts[1], texts[2]]);
  expect(JSON.parse(reported[0] as string).previous_response_id).toBe('response-0-1');
  expect(JSON.parse(reported[1] as string)).toEqual({ ...Socket.all[0]!.frames[0], input: follow });
});

test('providerFetch books a delta once and hands the recovery frame to its own observer (`#8453`)', async () => {
  const provider = { adapter: 'openai-responses', baseUrl: 'https://chatgpt.com/backend-api/codex' };
  const initialBodies: (BodyInit | null | undefined)[] = [];
  const recoveryBodies: (BodyInit | null | undefined)[] = [];
  const wireSends: unknown[] = [];
  let permits = 0;
  const fetcher = providerFetch(provider as never, '1.4.4', { codexWsCaller: 'principal:alice',
    onWireSend: event => wireSends.push(event),
    onPhysicalDispatch: body => initialBodies.push(body), onRecoveryPhysicalDispatch: body => recoveryBodies.push(body),
    captureCodexWsRecovery: () => async send => { await send(() => { permits++; }); return true; } });
  expect(await (await fetcher(url, init(initial))).text()).toContain('response.completed');
  initialBodies.length = 0;
  expect(await (await fetcher(url, init(follow))).text()).toContain('response.completed');
  const texts = Socket.all[0]!.texts;
  expect(texts).toHaveLength(3);
  expect(initialBodies).toEqual([texts[1]]);
  expect(permits).toBe(1);
  expect(recoveryBodies).toEqual([texts[2]]);
  expect(wireSends).toEqual(Array.from({ length: 3 }, () => ({ serviceTier: undefined, model: 'fixture-model' })));
  expect(JSON.parse(recoveryBodies[0] as string).previous_response_id).toBeUndefined();
});

test.each([missing, unsupported])('a caller-supplied previous_response_id is surfaced without replay (%j)', async error => {
  respond = socket => socket.emit(error);
  const text = await (await run([message('user', 'explicit')], 'principal:alice', { previous_response_id: 'caller-owned' })).text();
  expect(text).toContain(error.error.code);
  expect(Socket.all.flatMap(socket => socket.frames)).toHaveLength(1);
});

test.each([missing, unsupported])('recovery never loops when the full create is also refused (%j)', async error => {
  await seed(); respond = socket => socket.emit(error);
  expect(await (await run()).text()).toContain(error.error.code);
  expect(Socket.all[0]!.frames).toHaveLength(3);
});

for (const wrapper of [{ status: '400' }, { status: 400, status_code: 400 }, { status: null }, { status: 500 }]) {
  test(`an invalid or non-refusal status cannot authorize recovery: ${JSON.stringify(wrapper)}`, async () => {
    await seed(); respond = socket => socket.emit({ ...missing, ...wrapper });
    await (await run()).text();
    expect(Socket.all[0]!.frames).toHaveLength(2);
  });
}

test('a replay-unsafe cache miss cannot authorize recovery even without refusal holding', async () => {
  await seed();
  respond = socket => socket.emit({ ...missing, replayUnsafe: true });
  expect(await (await run()).text()).toContain('previous_response_not_found');
  expect(Socket.all[0]!.frames).toHaveLength(2);
});

test('a wrapped 400 cache miss recovers without projecting the intermediate refusal', async () => {
  await seed(); respond = (socket, frame) => frame.previous_response_id
    ? socket.emit({ ...missing, status: 400 }) : socket.complete();
  const response = await run();
  expect(response.status).toBe(200);
  expect(await response.text()).toContain('response.completed');
  expect(Socket.all[0]!.frames).toHaveLength(3);
});

test('an unsupported persisted continuation resends the retained create and seeds the next delta', async () => {
  await seed();
  respond = (socket, frame) => frame.previous_response_id ? socket.emit(unsupported) : socket.complete();
  let dispatches = 0;
  let pacingChecks = 0;
  const res = await run(follow, 'principal:alice', {}, () => dispatches++, undefined, fallback,
    undefined, async () => { pacingChecks++; });
  expect(res.status).toBe(200);
  expect(await res.text()).toContain('response.completed');
  expect(Socket.all).toHaveLength(1);
  const frames = Socket.all[0]!.frames;
  expect(frames).toHaveLength(3);
  expect(frames[1].previous_response_id).toBe('response-0-1');
  expect(frames[1].input).toEqual([follow[2]]);
  expect(frames[2]).toEqual({ ...frames[0], input: follow });
  expect({ dispatches, pacingChecks }).toEqual({ dispatches: 2, pacingChecks: 1 });
  respond = socket => socket.complete();
  await (await run([...follow, answer, message('user', 'third')])).text();
  expect(frames[3].previous_response_id).toBe('response-0-3');
});

test.each([
  { status: 500 },
  { status: 400, status_code: 400 },
  { error: { ...unsupported.error, param: 'input' } },
  { error: { ...unsupported.error, type: 'server_error' } },
  { code: 'server_is_overloaded' },
  { output: [{ type: 'message', role: 'assistant' }] },
])('a different error envelope cannot authorize persisted-context recovery (%j)', async change => {
  await seed();
  respond = socket => socket.emit({ ...unsupported, ...change });
  await (await run()).text();
  expect(Socket.all[0]!.frames).toHaveLength(2);
});

test('a denied recovery permit preserves the upstream persisted-context refusal', async () => {
  await seed();
  respond = socket => socket.emit(unsupported);
  let checks = 0;
  const fetcher = providerFetch({ adapter: 'openai-responses', baseUrl: 'https://chatgpt.com/backend-api/codex' } as never,
    '1.4.4', { codexWsCaller: 'principal:alice', captureCodexWsRecovery: () => async () => { checks++; return false; } });
  const response = await fetcher(url, init(follow));
  expect(response.status).toBe(400);
  expect((await response.json()).error).toMatchObject(unsupported.error);
  expect(checks).toBe(1);
  expect(Socket.all.flatMap(socket => socket.frames)).toHaveLength(2);
});

test('an unsupported persisted continuation with an explicit veto never resends', async () => {
  await seed();
  respond = socket => socket.emit({ ...unsupported, headers: { 'x-should-retry': 'false' } });
  const response = await run();
  expect(response.headers.get('x-should-retry')).toBe('false');
  expect((await response.json()).error.code).toBe('upstream_response_refused');
  expect(Socket.all[0]!.frames).toHaveLength(2);
});

test('client cancellation after a delta send cannot authorize recovery', async () => {
  await seed(); const controller = new AbortController();
  respond = socket => { controller.abort(); socket.emit(missing); };
  await expect(run(follow, 'principal:alice', {}, undefined, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  expect(Socket.all[0]!.frames).toHaveLength(2);
});

test('an unknown delivery close cannot resend a delta', async () => {
  await seed(); respond = socket => socket.close();
  expect((await run()).status).toBe(502);
  expect(Socket.all[0]!.frames).toHaveLength(2);
});

test('recovery reacquires pacing and checks cancellation after that wait', async () => {
  await seed(); const controller = new AbortController(); let waits = 0;
  await expect(run(follow, 'principal:alice', {}, undefined, controller.signal, fallback, undefined,
    async () => { waits++; controller.abort(); })).rejects.toMatchObject({ name: 'AbortError' });
  expect(waits).toBe(1);
  expect(Socket.all[0]!.frames).toHaveLength(2);
});

test('another admitted caller cannot inherit a recovered prefix', async () => {
  await seed(); expect(await (await run()).text()).toContain('response.completed');
  await (await run([...follow, answer, message('user', 'bob')], 'principal:bob')).text();
  expect(Socket.all).toHaveLength(2);
  expect(Socket.all[1]!.frames[0].previous_response_id).toBeUndefined();
  expect(Socket.all[1]!.frames[0].input).toEqual([...follow, answer, message('user', 'bob')]);
});

test.each([missing, unsupported])('a refusal after response output commitment cannot resend the create (%j)', async error => {
  await seed(); respond = socket => { socket.emit({ type: 'response.created', response: { id: 'started' } }); socket.emit(error); };
  expect(await (await run()).text()).toContain(error.error.code);
  expect(Socket.all[0]!.frames).toHaveLength(2);
});

test('a foreign stream cache miss cannot authorize a resend', async () => {
  await seed(); respond = socket => socket.emit({ ...missing, stream_id: 'foreign' });
  const response = await run();
  expect(response.status).toBe(502);
  expect(Socket.all[0]!.frames).toHaveLength(2);
});

test('recovery rechecks dispatch admission before a second physical create', async () => {
  await seed(); let guards = 0;
  const response = await run(follow, 'principal:alice', {}, undefined, undefined, fallback,
    () => { if (++guards === 3) throw new Error('admission revoked'); });
  expect(response.status).toBe(502);
  expect(guards).toBe(3);
  expect(Socket.all[0]!.frames).toHaveLength(2);
});

test('an oversized retained full create recovers over HTTP with its original complete body', async () => {
  const big = [message('user', 'a'.repeat(8 * 1024 * 1024))]; await seed(big);
  const input = [...big, answer, message('user', 'b'.repeat(8 * 1024 * 1024))];
  let sends = 0;
  const http = (async (target: unknown, init?: RequestInit) => {
    sends++; expect(target).toBe(url);
    const body = JSON.parse(init!.body as string);
    expect(body.input).toEqual(input); expect(body.previous_response_id).toBeUndefined();
    return new Response('full HTTP response');
  }) as typeof fetch;
  expect(await (await run(input, 'principal:alice', {}, undefined, undefined, http)).text()).toBe('full HTTP response');
  expect(sends).toBe(1); expect(Socket.all[0]!.frames).toHaveLength(2);
  expect(Socket.all[0]!.readyState).toBe(3);
});

for (const retryable of [false, true]) test.each(['none', 'body', 'header', 'metadata header'])(
  `WS cache-miss reset refusal honors %s veto (retryable=${retryable})`, async veto => {
    setReplayRefusalRetryable(retryable);
    try {
      await seed();
      respond = socket => {
        if (veto === 'metadata header') socket.emit({ type: 'codex.response.metadata', headers: { 'x-should-retry': false } });
        socket.emit({ ...missing, status: 400, code: UPSTREAM_RESET_REPLAY_REFUSED_CODE,
          ...(veto === 'body' ? { retryable: false } : {}),
          ...(veto === 'header' ? { headers: { 'X-Should-Retry': 'false' } } : {}) });
      };
      let sends = 0;
      const response = await run(follow, 'principal:alice', {}, () => sends++);
      const allowRetry = retryable && veto === 'none';
      expect({ sends, status: response.status, retry: response.headers.get('x-should-retry') })
        .toEqual({ sends: 1, status: allowRetry ? 502 : 429, retry: String(allowRetry) });
      expect((await response.json()).error.code).toBe(UPSTREAM_RESET_REPLAY_REFUSED_CODE);
    } finally { setReplayRefusalRetryable(false); }
  },
);

test.each([{ error: { ...missing.error, cause: { code: 'upstream_response_refused' } } },
  { error: { ...missing.error, cause: { retryable: false } } },
  { incomplete_details: { retryable: false } }])(
  'a cache miss with a nested replay veto stops after one charged send (%j)', async carrier => {
    await seed();
    respond = (socket, frame) => frame.previous_response_id
      ? socket.emit({ ...missing, status: 400, ...carrier }) : socket.complete();
    let sends = 0;
    const response = await run(follow, 'principal:alice', {}, () => sends++);
    const body = await response.text();
    expect({ sends, status: response.status, veto: response.headers.get('x-should-retry') })
      .toEqual({ sends: 1, status: 429, veto: 'false' });
    expect(JSON.parse(body).error).toMatchObject({ code: 'upstream_response_refused', message: REPLAY_REFUSAL_MESSAGE });
    expect(response.headers.get('retry-after')).toBeNull();
    expect(body).not.toContain('expired');
  },
);

test('an in-frame veto seals the turn, and a later send of that turn never leaves', async () => {
  await seed();
  respond = (socket, frame) => frame.previous_response_id
    ? socket.emit({ ...missing, status: 400, incomplete_details: { retryable: false } }) : socket.complete();
  const state = createTurnReplayState();
  await runInTurnReplayScope(state, async () => {
    let sends = 0;
    await (await run(follow, 'principal:alice', {}, () => sends++)).text();
    expect(state.seal).toBe('body-veto');
    const frames = () => Socket.all.reduce((count, socket) => count + socket.frames.length, 0);
    const before = frames();
    await expect(run(follow, 'principal:alice', {}, () => sends++)).rejects.toBeInstanceOf(TurnReplaySealedError);
    expect({ sends, frames: frames() }).toEqual({ sends: 1, frames: before });
  });
});

