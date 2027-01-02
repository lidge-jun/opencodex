import { test, expect, beforeEach, afterAll } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareIncrementalFrame, completeIncrementalFrame as complete,
  setCodexWsIncrementalUpload as enable, forgetIncrementalSession as forget,
  codexWsIncrementalStats as stats, codexWsCallerKey } from '../../src/server/responses/codex-ws-incremental';
import { codexWsCreateFrameExceedsLimit } from '../../src/server/responses/codex-ws-wire';
import { codexWsReuseIdentity } from '../../src/server/responses/codex-ws-pool';
import { setCodexWsReuseAcrossTurns } from '../../src/config/codex-ws-reuse-setting';
import { slimCodexHistoryJson } from '../../src/server/responses/history-slim';
import { codexWsUpstreamFetch } from '../../src/server/responses/ws-upstream';
import { codexWsPool } from '../../src/server/responses/codex-ws-pool';
import { providerFetch, codexWsAdmittedCaller } from '../../src/server/responses/provider-fetch';
import { resolveContextPrincipal } from '../../src/server/auth-cors';
import { bindUpstreamHistorySlimConfig } from '../../src/server/responses/history-slim';
import { handleResponses } from '../../src/server/responses';
import { classifyRequestPeer, runWithRequestPeer } from '../../src/lib/request-peer-scope';
import { mintConnectionReplayScope, releaseConnectionReplayScope } from '../../src/responses/state/connection-scope';
import { fakeChatGptJwt } from '../helpers/fake-chatgpt-jwt';
import { acquireOwnedSpendHome } from '../helpers/owned-spend-home';
import { removeTreeWithRetry } from '../helpers/remove-tree';
import { setAccountQuotaFromParsed, clearAccountQuota } from '../../src/codex/quota';
import { clearPoolRotationState } from '../../src/oauth/pool-kernel';
import { clearCodexUpstreamHealth, clearThreadAccountMap } from '../../src/codex/routing';
import { forgetRuntimeActiveCodexAccount } from '../../src/codex/routing/active-account';
import { clearAccountNeedsReauth } from '../../src/codex/auth-api';
import type { OcxConfig } from '../../src/types';
beforeEach(() => { enable(false); enable(true); setCodexWsReuseAcrossTurns(true); });
afterAll(() => { enable(false); setCodexWsReuseAcrossTurns(false); });
const message = (role: string, text: string) => ({ type: 'message', role,
  content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }] });
const envelope = { type: 'response.create', model: 'gpt-6.1-sol', store: false, instructions: 'keep context',
  tools: [], client_metadata: { thread_id: 'thread-1', turn_id: 'turn-1' } };
const frame = (input: any[], extras = {}) => JSON.stringify({ ...envelope, ...extras, input });
const answer = { ...message('assistant', 'hello'), id: 'msg-server', status: 'completed' };
const ALICE = 'principal:alice';
const prepare = (session: object, text: string, caller: string | undefined = ALICE) => prepareIncrementalFrame(session, text, caller);
function seed(session: object, input = [message('user', 'prefix')], extras = {}) {
  const plan = prepare(session, frame(input, extras))!;
  complete(plan, { id: 'resp-original', status: 'completed', output: [answer] });
  return input;
}
test('only acknowledged output anchors an exact prefix and new turn metadata permits delta', () => {
  const stamp = 'x-codex-ws-stream-request-start-ms';
  const session = {}; const input = seed(session, undefined, { client_metadata: { ...envelope.client_metadata, [stamp]: '1798900000000' } });
  const client_metadata = { thread_id: 'thread-1', turn_id: 'turn-2', [stamp]: '1798900000123' };
  const next = message('user', 'next');
  const plan = prepare(session, frame([...input, message('assistant', 'hello'), next], { client_metadata }))!;
  expect(plan.delta).toBe(true);
  expect(JSON.parse(plan.frameText)).toEqual({ ...envelope, client_metadata, previous_response_id: 'resp-original', input: [next] });
  forget(session);
});
test('only the admitted caller that seeded a prefix may continue it', () => {
  const next = frame([message('user', 'prefix'), answer, message('user', 'next')]);
  const same = {}; seed(same);
  expect(prepare(same, next, ALICE)!.delta).toBe(true); forget(same);
  // A different caller on the same socket state falls back to the full frame and the
  // retained prefix is dropped, so the original caller cannot be continued afterwards either.
  const shared = {}; seed(shared);
  const other = prepare(shared, next, 'principal:bob')!;
  expect(other.delta).toBe(false);
  expect(other.frameText).toBe(next);
  expect(JSON.parse(other.frameText).previous_response_id).toBeUndefined();
  expect(prepare(shared, next, ALICE)!.delta).toBe(false);
  // A request without an admitted caller neither inherits nor seeds a prefix.
  const anonymous = {}; seed(anonymous);
  const before = stats().unidentifiedCaller;
  expect(prepareIncrementalFrame(anonymous, next, undefined)).toBeUndefined();
  expect(stats().unidentifiedCaller).toBe(before + 1);
  expect(prepare(anonymous, next, ALICE)!.delta).toBe(false);
  forget(shared); forget(anonymous);
});
test('caller keys come only from admission state', () => {
  expect(codexWsCallerKey('abc')).toBe('principal:abc');
  expect(codexWsCallerKey(undefined)).toBeUndefined();
  const config = { apiKeys: [{ id: 'k1', key: 'ocx-key-one-0123456789' }] } as any;
  const req = (headers: Record<string, string> = {}) => new Request('http://127.0.0.1/v1/responses', { headers });
  const loopback = { kind: 'loopback', source: 'loopback' } as const;
  const caller = (request: Request, options: { replayPrincipal?: { clientPrincipalId: string | undefined }; admission?: any }) =>
    codexWsAdmittedCaller(options.replayPrincipal, () => resolveContextPrincipal(request, config, options.admission));
  expect(caller(req(), { admission: { kind: 'configured', keyId: 'k1', source: 'bearer', contextPrincipalId: 'p1' } }))
    .toBe('principal:p1');
  expect(caller(req({ 'x-opencodex-api-key': 'ocx-key-one-0123456789' }), { admission: loopback }))
    .toMatch(/^principal:[0-9a-f]{64}$/);
  expect(caller(req({ 'x-opencodex-api-key': 'not-a-key' }), { admission: loopback })).toBeUndefined();
  expect(caller(req(), { admission: { kind: 'environment', source: 'bearer' } })).toBeUndefined();
  expect(caller(req(), { admission: undefined })).toBeUndefined();
  // A combo attempt carries the principal captured before provisional credentials were stripped.
  expect(caller(req(), { replayPrincipal: { clientPrincipalId: 'p2' }, admission: loopback }))
    .toBe('principal:p2');
});
test('edited history, changed instructions and tool arguments preserve full requests', () => {
  for (const change of ['prefix', 'instructions', 'tools']) {
    const session = {}; const input = seed(session);
    const text = frame([...(change === 'prefix' ? [message('user', 'edited')] : input), answer, message('user', 'next')],
      change === 'instructions' ? { instructions: 'new policy' } : change === 'tools' ? { tools: [{ name: 'new-tool' }] } : {});
    const plan = prepare(session, text)!;
    expect(plan.delta).toBe(false); expect(plan.frameText).toBe(text); forget(session);
  }
});
for (const [field, before, after] of [
  ['id', 'msg-original', 'msg-edited'],
  ['status', 'completed', 'in_progress'],
  ['metadata', { turn_id: 'original' }, { turn_id: 'edited' }],
  ['internal_chat_message_metadata_passthrough', { create_time: 1 }, { create_time: 2 }],
] as const) {
  test(`changed prepared input ${field} forces a full create`, () => {
    const session = {};
    const input = message('user', 'already sent input');
    seed(session, [{ ...input, [field]: before }]);
    const full = frame([{ ...input, [field]: after }, answer, message('user', 'next')]);
    const plan = prepare(session, full)!;
    expect(plan.delta).toBe(false);
    expect(plan.frameText).toBe(full);
  });
}
test('UNKNOWN and failed turns cannot seed future deltas; disposed sessions lose state', () => {
  const session = {}; const first = prepare(session, frame([message('user', 'prefix')]))!;
  complete(first, { id: 'resp-failed', status: 'failed', output: [answer] });
  expect(prepare(session, frame([message('user', 'prefix'), answer, message('user', 'next')]))!.delta).toBe(false);
  seed(session); forget(session);
  expect(prepare(session, frame([message('user', 'prefix'), answer, message('user', 'next')]))!.delta).toBe(false);
});
test('account, thread and proxy changes cannot claim the previous socket identity', () => {
  const url = 'https://chatgpt.com/backend-api/codex/responses';
  const headers = { authorization: 'Bearer fake-account-one', 'chatgpt-account-id': 'acct-one', 'thread-id': 'thread-1' };
  const text = frame([message('user', 'hello')]);
  const first = codexWsReuseIdentity(url, headers, text, 'http://proxy-one', undefined, ALICE)!;
  expect(first).not.toBeNull();
  expect(codexWsReuseIdentity(url, { ...headers, authorization: 'Bearer fake-two' }, text, 'http://proxy-one', undefined, ALICE)!.key).not.toBe(first.key);
  expect(codexWsReuseIdentity(url, { ...headers, 'chatgpt-account-id': 'acct-two' }, text, 'http://proxy-one', undefined, ALICE)!.scope).not.toBe(first.scope);
  expect(codexWsReuseIdentity(url, headers, frame([message('user', 'hello')], { client_metadata: { thread_id: 'thread-2', turn_id: 'turn-1' } }), 'http://proxy-one', undefined, ALICE)).toBeNull();
  expect(codexWsReuseIdentity(url, headers, text, 'http://proxy-two', undefined, ALICE)!.key).not.toBe(first.key);
});
test('a full history above WS frame limit can produce a small delta on an established chain', () => {
  const session = {}; const big = message('user', 'A'.repeat(8 * 1024 * 1024));
  const first = prepare(session, frame([big]))!;
  complete(first, { id: 'resp-big', status: 'completed', output: [answer] });
  const full = frame([big, answer, message('user', 'B'.repeat(8 * 1024 * 1024))]);
  const delta = prepare(session, full)!;
  expect(codexWsCreateFrameExceedsLimit(full)).toBe(true);
  expect(delta.delta).toBe(true);
  expect(codexWsCreateFrameExceedsLimit(delta.frameText)).toBe(false);
  forget(session);
});
test('a completed media prefix above 64 MiB retains compact keys and the delta keeps its full recovery frame', () => {
  const session = {};
  const payload = 'A'.repeat(8 * 1024 * 1024);
  const image = { type: 'input_image', image_url: 'data:image/png;base64,' + payload };
  const audio = { type: 'input_audio', audio_url: 'data:audio/wav;base64,' + payload };
  const input = Array.from({ length: 4 }, () => ({ type: 'message', role: 'user', content: [image, audio] }));
  const before = stats().overMemoryLimit;
  const first = prepare(session, frame(input))!;
  expect(first.fullBytes).toBeGreaterThan(64 * 1024 * 1024);
  complete(first, { id: 'resp-large', status: 'completed', output: [answer] });
  expect(stats().overMemoryLimit).toBe(before);
  expect(stats().retainedSessions).toBe(1);
  expect(stats().retainedBytes).toBeLessThan(4096);
  const next = message('user', 'one more');
  const full = frame([...input, answer, next]);
  const follow = prepare(session, full)!;
  expect(follow.delta).toBe(true);
  expect(follow.fullFrameText === full).toBe(true);
  expect(follow.fullBytes).toBe(Buffer.byteLength(full));
  expect(JSON.parse(follow.frameText)).toEqual({ ...envelope, previous_response_id: 'resp-large', input: [next] });
  expect(stats().retainedBytes).toBe(0);
});

test('text that exceeds the same 64 MiB budget still cannot seed a delta', () => {
  const before = stats().overMemoryLimit;
  const plan = prepare({}, frame([message('user', 'A'.repeat(64 * 1024 * 1024))]))!;
  expect(plan.retainable).toBe(false);
  complete(plan, { id: 'resp-large-text', status: 'completed', output: [] });
  expect(stats().overMemoryLimit).toBe(before + 1);
  expect(stats().retainedSessions).toBe(0);
});

test('only the inline payload is compact, with exact settings, neighboring text and tool arguments', () => {
  const session = {};
  const payload = 'A'.repeat(8192);
  const image = { type: 'input_image', image_url: 'data:image/png;base64,' + payload, detail: 'original' };
  const caption = { type: 'input_text', text: 'caption-' + payload };
  const input = { type: 'message', role: 'user', content: [caption, image] };
  const settings = { instructions: '保留'.repeat(3000) };
  const call = { type: 'function_call', call_id: 'call-a', name: 'run', arguments: 'a'.repeat(8192) };
  const next = { type: 'function_call_output', call_id: 'call-a', output: 'done' };
  const first = prepare(session, frame([input], settings))!;
  const key = first.items[0]!;
  expect(key).toContain(caption.text);
  expect(key).toContain('data:image/png;base64,');
  expect(key).not.toContain(image.image_url);
  expect(key).toContain('"detail":"original"');
  expect(first.envelope).toContain(settings.instructions);
  const tag = key.match(/#8192:[a-f0-9]{64}:/)?.[0];
  expect(tag).toBeDefined();
  const acknowledge = () => complete(first, { id: 'resp-call', status: 'completed',
    output: [{ ...call, id: 'server-only', status: 'completed' }] });
  acknowledge();
  const follow = prepare(session, frame([input, call, next], settings))!;
  expect(follow.delta).toBe(true);
  expect(follow.items[1]).toContain(call.arguments);
  expect(JSON.parse(follow.frameText).input).toEqual([next]);
  for (const [edited, output, options, caller] of [
    [{ ...input, content: [caption, { ...image, detail: 'low' }] }, call, settings, ALICE],
    [{ ...input, content: [caption, { ...image, image_url: 'data:image/gif;base64,' + payload }] }, call, settings, ALICE],
    [{ ...input, content: [caption, { ...image, image_url: tag + '"data:image/png;base64,"' }] }, call, settings, ALICE],
    [{ ...input, content: [image, caption] }, call, settings, ALICE],
    [{ ...input, content: [{ ...caption, text: caption.text + '!' }, image] }, call, settings, ALICE],
    [input, { ...call, arguments: call.arguments.slice(0, -1) + 'b' }, settings, ALICE],
    [input, call, { instructions: settings.instructions.slice(0, -1) + '变' }, ALICE],
    [input, call, settings, 'principal:bob'],
  ] as const) {
    acknowledge();
    const raw = frame([edited, output, next], options);
    const plan = prepare(session, raw, caller)!;
    expect(plan.delta).toBe(false);
    expect(plan.frameText).toBe(raw);
  }
});

for (const [label, field, prefix, wrap] of [
  ['image', 'image_url', 'data:image/png;base64,', (url: string) =>
    ({ role: 'user', content: [{ type: 'input_image', image_url: url }] })],
  ['audio', 'audio_url', 'data:audio/wav;base64,', (url: string) =>
    ({ type: 'message', role: 'user', content: [{ type: 'input_audio', audio_url: url }] })],
  ['tool audio', 'audio_url', 'data:audio/mpeg;base64,', (url: string) =>
    ({ type: 'function_call_output', call_id: 'a', output: [{ type: 'input_audio', audio_url: url }] })],
  ['raw audio', 'audio_url', '', (url: string) =>
    ({ type: 'custom_tool_call_output', call_id: 'b', output: [{ type: 'input_audio', audio_url: url, format: 'wav' }] })],
  ['video', 'video_url', 'data:video/mp4;base64,', (url: string) =>
    ({ type: 'message', role: 'user', content: [{ type: 'input_video', video_url: url }] })],
  ['screenshot', 'image_url', 'data:image/png;base64,', (url: string) =>
    ({ type: 'computer_call_output', call_id: 'c', output: { type: 'computer_screenshot', image_url: url } })],
] as const) {
  test(`matching inline ${label} permits a delta, a one-byte edit requires the original full create`, () => {
    const session = {};
    const url = prefix + 'A'.repeat(8192);
    const input = wrap(url);
    const first = prepare(session, frame([input]))!;
    expect(first.items[0]).toContain('"' + field + '":#8192:');
    expect(first.items[0]).not.toContain(url);
    const done = { id: 'resp-media', status: 'completed', output: [answer] };
    complete(first, done);
    const next = message('user', 'next');
    const follow = prepare(session, frame([input, answer, next]))!;
    expect(follow.delta).toBe(true);
    expect(JSON.parse(follow.frameText).input).toEqual([next]);
    complete(first, done);
    const raw = frame([wrap(url.slice(0, -1) + 'B'), answer, next]);
    const edit = prepare(session, raw)!;
    expect(edit.delta).toBe(false);
    expect(edit.frameText).toBe(raw);
  });
}

test('audio format and original URL header stay significant even for identical encoded bytes', () => {
  const session = {};
  const payload = 'A'.repeat(4100);
  const audio = (format: string, header = '') => ({ role: 'user', content: [
    { type: 'input_audio', format, audio_url: header + payload },
  ] });
  const first = prepare(session, frame([audio('wav')]))!;
  expect(first.items[0]).toContain('"audio_url":#4100:');
  for (const changed of [audio('mp3'), audio('wav', 'data:audio/wav;base64,')]) {
    complete(first, { id: 'resp-audio', status: 'completed', output: [answer] });
    const full = frame([changed, answer, message('user', 'next')]);
    const plan = prepare(session, full)!;
    expect(plan.delta).toBe(false);
    expect(plan.frameText).toBe(full);
  }
});

test('text, small media, remote references and ambiguous audio stay literal', () => {
  const payload = 'A'.repeat(8192);
  const url = 'data:image/png;base64,' + payload;
  const media = { type: 'input_image', image_url: url };
  for (const part of [
    { type: 'input_text', text: url }, { type: 'input_file', file_data: url },
    { type: 'input_image', image_url: 'data:image/png;base64,' + 'A'.repeat(4096) },
    { type: 'input_image', image_url: 'https://example.invalid/' + payload },
    { type: 'input_image', image_url: 'data:audio/wav;base64,' + payload },
    { type: 'input_audio', audio_url: payload },
    { type: 'input_audio', audio_url: 'data:audio/wav;base64,' + payload + '!!!!' },
    { type: 'input_audio', audio_url: 'https://example.invalid/' + payload, format: 'wav' },
  ]) {
    const input = { role: 'user', content: [part] };
    const plan = prepare({}, frame([input]))!;
    expect(JSON.parse(plan.items[0]!)).toEqual(input);
  }
  const other = prepare({}, frame([{ type: 'function_call', arguments: { content: [media] } },
    { type: 'reasoning', encrypted_content: payload }], { tools: [media] }))!;
  expect(other.items[0]).toContain(url);
  expect(other.items[1]).toContain(payload);
  expect(other.envelope).toContain(url);
});

test('pre-existing stateful lanes and disabled feature remain untouched', () => {
  expect(prepare({}, frame([message('user', 'delta')], { previous_response_id: 'already-owned' }))).toBeUndefined();
  expect(prepare({}, frame([message('user', 'delta')], { stream_id: 'native-lane' }))).toBeUndefined();
  enable(false); expect(prepare({}, frame([message('user', 'hello')]))).toBeUndefined(); enable(true);
  expect(stats().retainedBytes).toBe(0);
});
test('item-reference ids remain semantic while server-only assistant timestamps may be absent', () => {
  const session = {}; const first = prepare(session, frame([{ type: 'item_reference', id: 'item-one' }]))!;
  complete(first, { id: 'resp-ref', status: 'completed', output: [{ ...answer,
    metadata: { turn_id: 'server-turn' }, internal_chat_message_metadata_passthrough: { create_time: 123, turn_id: 'server-turn' } }] });
  const same = prepare(session, frame([{ type: 'item_reference', id: 'item-one' }, message('assistant', 'hello'), message('user', 'next')]))!;
  expect(same.delta).toBe(true);
  complete(first, { id: 'resp-ref', status: 'completed', output: [answer] });
  const edited = prepare(session, frame([{ type: 'item_reference', id: 'item-two' }, message('assistant', 'hello'), message('user', 'next')]))!;
  expect(edited.delta).toBe(false); forget(session);
});
test('image-once policy composes with delta: tool continuation omits image, later policy reset sends a stub', () => {
  const session = {};
  const image = { type: 'message', role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,' + 'A'.repeat(2048) }] };
  const call = { type: 'function_call', call_id: 'call-image', name: 'inspect', arguments: '{}' };
  const firstFrame = frame([image]);
  expect(slimCodexHistoryJson(firstFrame)).toBeNull();
  const first = prepare(session, firstFrame)!;
  complete(first, { id: 'resp-image', status: 'completed', output: [call] });
  const output = { type: 'function_call_output', call_id: 'call-image', output: 'inspection done' };
  const toolFrame = frame([image, call, output]);
  expect(slimCodexHistoryJson(toolFrame)).toBeNull();
  const continuation = prepare(session, toolFrame)!;
  expect(continuation.delta).toBe(true);
  expect(JSON.parse(continuation.frameText).input).toEqual([output]);
  expect(continuation.frameText).not.toContain('data:image');
  complete(continuation, { id: 'resp-tool', status: 'completed', output: [answer] });
  const next = slimCodexHistoryJson(frame([image, call, output, answer, message('user', 'new user turn')]))!;
  expect(next).toContain('image omitted');
  const reset = prepare(session, next)!;
  expect(reset.delta).toBe(false);
  expect(reset.frameText).not.toContain('data:image');
  forget(session);
});
test('empty reasoning content is equivalent to omission; ciphertext and nonempty content stay exact', () => {
  const input = [message('user', 'reasoning test')];
  const reasoning = { type: 'reasoning', id: 'rs-one', summary: [], content: [], encrypted_content: 'opaque-same-ciphertext' };
  const session = {};
  const first = prepare(session, frame(input))!;
  complete(first, { id: 'resp-reason', status: 'completed', output: [reasoning, answer] });
  const { content, ...clientReasoning } = reasoning;
  const same = prepare(session, frame([...input, clientReasoning, answer, message('user', 'next')]))!;
  expect(same.delta).toBe(true);
  complete(first, { id: 'resp-reason', status: 'completed', output: [reasoning, answer] });
  const changed = prepare(session, frame([...input, { ...clientReasoning, encrypted_content: 'changed-ciphertext' }, answer, message('user', 'next')]))!;
  expect(changed.delta).toBe(false);
  complete(first, { id: 'resp-reason', status: 'completed', output: [reasoning, answer] });
  const nonempty = prepare(session, frame([...input, { ...clientReasoning, content: [{ type: 'reasoning_text', text: 'changed text' }] }, answer, message('user', 'next')]))!;
  expect(nonempty.delta).toBe(false); forget(session);
});

test('physical WS exchange sends delta on the same explicit proxy and new request id', async () => {
  const original = globalThis.WebSocket;
  const keys = ['HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy'];
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  const sockets: Socket[] = [];
  class Socket extends EventTarget {
    readyState = 0;
    frames: any[] = [];
    constructor(readonly url: string, readonly options: { proxy?: string }) {
      super(); sockets.push(this);
      queueMicrotask(() => { this.readyState = 1; this.dispatchEvent(new Event('open')); });
    }
    send(text: string) {
      this.frames.push(JSON.parse(text));
      const id = 'response-' + this.frames.length;
      queueMicrotask(() => {
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'response.created', response: { id } }) }));
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'response.completed', response: { id, status: 'completed', output: [answer] } }) }));
      });
    }
    close() { if (this.readyState === 3) return; this.readyState = 3; this.dispatchEvent(new Event('close')); }
    ref() {}
    unref() {}
  }
  globalThis.WebSocket = Socket as unknown as typeof WebSocket;
  let fallbackCalls = 0;
  const fallback = (async () => { fallbackCalls++; return new Response('unexpected'); }) as typeof fetch;
  const init = (input: any[], request: string): RequestInit => ({ method: 'POST',
    headers: { authorization: 'Bearer fixture', 'chatgpt-account-id': 'fixture-account',
      'thread-id': 'thread-1', 'x-client-request-id': request },
    body: JSON.stringify({ ...envelope, type: undefined, stream: true, input }) });
  const run = (input: any[], request: string) => codexWsUpstreamFetch(
    'https://chatgpt.com/backend-api/codex/responses', init(input, request), fallback, '1.4.4',
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, 'http://proxy.example:8080', ALICE);
  try {
    const first = [message('user', 'retained input')];
    expect(await (await run(first, 'request-one')).text()).toContain('response.completed');
    expect(await (await run([...first, answer, message('user', 'new input')], 'request-two')).text()).toContain('response.completed');
    expect(sockets).toHaveLength(1);
    const socket = sockets[0]!;
    expect(socket.options.proxy).toBe('http://proxy.example:8080');
    expect(socket.frames[1].previous_response_id).toBe('response-1');
    expect(socket.frames[1].input).toEqual([message('user', 'new input')]);
    expect(socket.frames[1].client_metadata['x-client-request-id']).toBe('request-two');
    // Dispose the acknowledged socket: a new connection must start with full history.
    codexWsPool.dispose();
    const full = [...first, answer, message('user', 'new input'), answer, message('user', 'after disconnect')];
    await (await run(full, 'request-three')).text();
    expect(sockets).toHaveLength(2);
    expect(sockets[1]!.frames[0].previous_response_id).toBeUndefined();
    expect(sockets[1]!.frames[0].input).toEqual(full);
    expect(fallbackCalls).toBe(0);
  } finally {
    codexWsPool.dispose(); globalThis.WebSocket = original;
    for (const key of keys) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
  }
});

test('a planner failure on deeply nested items falls back to a full frame and drops the prefix', () => {
  const session = {}; seed(session);
  const nested = JSON.parse('['.repeat(20_000) + ']'.repeat(20_000));
  const deep = { type: 'function_call_output', call_id: 'call_deep', output: nested };
  const full = frame([message('user', 'prefix'), answer, deep]);
  expect(() => prepare(session, full)).not.toThrow();
  expect(prepare(session, full)).toBeUndefined();
  const next = prepare(session, frame([message('user', 'prefix')]))!;
  expect(next.delta).toBe(false);
  expect(() => complete(next, { id: 'resp-deep', status: 'completed', output: [deep] })).not.toThrow();
  // The failed completion retained nothing, so the next turn is a full create.
  expect(prepare(session, frame([message('user', 'prefix'), answer, message('user', 'after')]))!.delta).toBe(false);
  forget(session);
});

class RecordingSocket extends EventTarget {
  static all: RecordingSocket[] = [];
  static maxMessageBytes?: string;
  readyState = 0;
  frames: any[] = [];
  constructor(readonly url: string, readonly options: unknown) {
    super(); RecordingSocket.all.push(this);
    queueMicrotask(() => {
      if (RecordingSocket.maxMessageBytes !== undefined) {
        this.dispatchEvent(new MessageEvent('handshake', { data: { statusCode: 101,
          rawHeaders: ['x-codex-websocket-max-message-bytes', RecordingSocket.maxMessageBytes] } }));
      }
      this.readyState = 1;
      this.dispatchEvent(new Event('open'));
    });
  }
  send(text: string) {
    this.frames.push(JSON.parse(text));
    const id = 'response-' + this.frames.length;
    queueMicrotask(() => {
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'response.created', response: { id } }) }));
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'response.completed', response: { id, status: 'completed', output: [answer] } }) }));
    });
  }
  close() { if (this.readyState === 3) return; this.readyState = 3; this.dispatchEvent(new Event('close')); }
  ref() {}
  unref() {}
}

async function withRecordingSockets(run: () => Promise<void>): Promise<void> {
  const original = globalThis.WebSocket;
  const keys = ['HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy'];
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  RecordingSocket.all = [];
  globalThis.WebSocket = RecordingSocket as unknown as typeof WebSocket;
  try { await run(); } finally {
    codexWsPool.dispose(); globalThis.WebSocket = original; RecordingSocket.all = [];
    RecordingSocket.maxMessageBytes = undefined;
    for (const key of keys) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
  }
}

const CODEX_URL = 'https://chatgpt.com/backend-api/codex/responses';
const wsInit = (input: any[], request: string): RequestInit => ({ method: 'POST',
  headers: { authorization: 'Bearer fixture', 'chatgpt-account-id': 'fixture-account',
    'thread-id': 'thread-1', 'x-client-request-id': request },
  body: JSON.stringify({ ...envelope, type: undefined, stream: true, input }) });

test('keyless loopback requests each use a one-shot socket and send a full create', async () => {
  await withRecordingSockets(async () => {
    const config = { port: 0, defaultProvider: 'openai', providers: {} };
    const provider = { adapter: 'openai-responses', baseUrl: CODEX_URL } as const;
    const admission = { kind: 'loopback', source: 'loopback' } as const;
    const first = [message('user', 'first local turn')];
    const follow = [...first, answer, message('user', 'next')];
    const before = stats();
    for (const [i, input] of [first, follow].entries()) {
      const init = wsInit(input, `loopback-${i}`);
      const request = new Request('http://127.0.0.1/v1/responses', init);
      const caller = codexWsAdmittedCaller(undefined, () => resolveContextPrincipal(request, config, admission));
      const fetcher = providerFetch(provider, '1.4.4', { providerName: 'openai', codexWsCaller: caller });
      expect(await (await fetcher(CODEX_URL, init)).text()).toContain('response.completed');
    }
    // The skipped requests are counted, so an enabled setting without effect shows its reason.
    expect(stats()).toEqual({ ...before, unidentifiedCaller: before.unidentifiedCaller + 2 });
    expect(RecordingSocket.all.map(socket => socket.frames.length)).toEqual([1, 1]);
    const second = RecordingSocket.all[1]!.frames[0];
    expect(second.previous_response_id).toBeUndefined();
    expect(second.input).toEqual(follow);
    expect(RecordingSocket.all.every(socket => socket.readyState === 3)).toBe(true);
  });
});

test('identical named provider routes keep separate sockets and prefixes', async () => {
  await withRecordingSockets(async () => {
    const provider = { adapter: 'openai-responses', baseUrl: CODEX_URL } as const;
    const first = [message('user', 'first route turn')];
    const headers = { authorization: 'Bearer fixture', 'chatgpt-account-id': 'fixture-account', 'thread-id': 'thread-1' };
    const identityFor = (providerName: string) =>
      codexWsReuseIdentity(CODEX_URL, headers, frame(first), undefined, undefined, ALICE, providerName)!;
    expect(identityFor('codex-east').scope).not.toBe(identityFor('codex-west').scope);
    const next = message('user', 'next');
    const follow = [...first, answer, next];
    const send = async (providerName: string, input: any[], requestId: string) => {
      const fetcher = providerFetch(provider, '1.4.4', { providerName, codexWsCaller: ALICE });
      expect(await (await fetcher(CODEX_URL, wsInit(input, requestId))).text()).toContain('response.completed');
    };
    await send('codex-east', first, 'east-one');
    await send('codex-west', follow, 'west-one');
    await send('codex-east', follow, 'east-two');
    expect(RecordingSocket.all.map(socket => socket.frames.length)).toEqual([2, 1]);
    const east = RecordingSocket.all[0]!.frames[1];
    const west = RecordingSocket.all[1]!.frames[0];
    expect(west.previous_response_id).toBeUndefined();
    expect(west.input).toEqual(follow);
    expect(east.previous_response_id).toBe('response-1');
    expect(east.input).toEqual([next]);
  });
});

test('a second admitted caller on one credential, account and thread gets a full upload', async () => {
  await withRecordingSockets(async () => {
    let fallbackCalls = 0;
    const fallback = (async () => { fallbackCalls++; return new Response('unexpected'); }) as unknown as typeof fetch;
    const run = (input: any[], request: string, caller: string | undefined) => codexWsUpstreamFetch(CODEX_URL, wsInit(input, request), fallback, '1.4.4',
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, caller);
    const first = [message('user', 'alice private turn')];
    const follow = [...first, answer, message('user', 'next')];
    await (await run(first, 'alice-one', ALICE)).text();
    // Different caller, identical upstream credential/account/thread and a matching prefix.
    await (await run(follow, 'bob-one', 'principal:bob')).text();
    await (await run(follow, 'anon-one', undefined)).text();
    await (await run(follow, 'alice-two', ALICE)).text();
    const frames = RecordingSocket.all.flatMap(socket => socket.frames);
    const byRequest = (id: string) => frames.find(f => f.client_metadata['x-client-request-id'] === id);
    for (const id of ['bob-one', 'anon-one']) {
      expect(byRequest(id).previous_response_id).toBeUndefined();
      expect(byRequest(id).input).toEqual(follow);
    }
    expect(byRequest('alice-two').previous_response_id).toBe('response-1');
    expect(byRequest('alice-two').input).toEqual([message('user', 'next')]);
    const aliceSocket = RecordingSocket.all.find(socket => socket.frames.some(f => f.client_metadata['x-client-request-id'] === 'alice-one'))!;
    expect(aliceSocket.frames.map(f => f.client_metadata['x-client-request-id'])).toEqual(['alice-one', 'alice-two']);
    expect(RecordingSocket.all).toHaveLength(3);
    expect(fallbackCalls).toBe(0);
  });
});

test('a larger handshake limit admits a cold full create and seeds the next delta', async () => {
  await withRecordingSockets(async () => {
    RecordingSocket.maxMessageBytes = String(256 * 1024 * 1024);
    const first = message('user', 'A'.repeat(17 * 1024 * 1024));
    const next = message('user', 'next');
    const provider = { adapter: 'openai-responses', baseUrl: CODEX_URL,
      fetch: (async () => { throw new Error('unexpected HTTP fallback'); }) as typeof fetch } as const;
    const send = providerFetch(provider, '1.4.4', { providerName: 'openai', codexWsCaller: ALICE });
    for (const [i, input] of [[first], [first, answer, next]].entries()) {
      const response = await send(CODEX_URL, wsInit(input, `large-${i}`));
      expect(await response.text()).toContain('response.completed');
    }
    expect(RecordingSocket.all).toHaveLength(1);
    const frames = RecordingSocket.all[0]!.frames;
    expect(frames).toHaveLength(2);
    expect(frames[0].input).toEqual([first]);
    expect(frames[1].previous_response_id).toBe('response-1');
    expect(frames[1].input).toEqual([next]);
  });
});

test('a cold oversized create without a usable advertisement falls back before sending', async () => {
  await withRecordingSockets(async () => {
    RecordingSocket.maxMessageBytes = 'invalid';
    let fallbackCalls = 0;
    const fallback = (async () => { fallbackCalls++; return new Response('sse'); }) as unknown as typeof fetch;
    const big = message('user', 'A'.repeat(17 * 1024 * 1024));
    const response = await codexWsUpstreamFetch(CODEX_URL, wsInit([big], 'request-cold'), fallback, '1.4.4');
    expect(await response.text()).toBe('sse');
    expect(fallbackCalls).toBe(1);
    expect(RecordingSocket.all).toHaveLength(1);
    expect(RecordingSocket.all[0]!.frames).toHaveLength(0);
    expect(RecordingSocket.all[0]!.readyState).toBe(3);
  });
});

test('history slimming applies to the init a WS dispatch override supplies', async () => {
  // beforeEach enables codexWsIncrementalUpload; with upstreamHistorySlim both options are on.
  const live: { upstreamHistorySlim?: 'off' | 'codex' } = { upstreamHistorySlim: 'codex' };
  bindUpstreamHistorySlimConfig(live);
  try {
    await withRecordingSockets(async () => {
      let overrides = 0;
      let httpSends = 0;
      const provider = Object.assign({ adapter: 'openai-responses', baseUrl: CODEX_URL },
        { fetch: (async () => { httpSends++; return new Response('unexpected'); }) as unknown as typeof fetch });
      const fetcher = providerFetch(provider as never, '1.4.4', {
        dispatchOverride: async (input, init, execute) => { overrides++; return execute(input, { ...init }); },
      });
      const image = { type: 'input_image', image_url: 'data:image/png;base64,' + 'A'.repeat(8_000) };
      const input = [{ ...message('user', 'look'), content: [{ type: 'input_text', text: 'look' }, image] }, answer, message('user', 'again')];
      expect(await (await fetcher(CODEX_URL, wsInit(input, 'request-override'))).text()).toContain('response.completed');
      expect(overrides).toBe(1);
      expect(httpSends).toBe(0);
      expect(RecordingSocket.all).toHaveLength(1);
      const sent = JSON.stringify(RecordingSocket.all[0]!.frames[0]);
      expect(sent).not.toContain('data:image');
      expect(sent).toContain('image omitted');
    });
  } finally { bindUpstreamHistorySlimConfig(null); }
});

function loopbackCodexConfig(codexAccountMode: 'direct' | 'pool', accounts?: string[]): OcxConfig {
  return {
    port: 0, defaultProvider: 'openai',
    providers: { openai: { adapter: 'openai-responses', baseUrl: 'https://chatgpt.com/backend-api/codex', authMode: 'forward', codexAccountMode } },
    ...(accounts ? { codexAccounts: accounts.map(id => ({ id, label: id })) } : {}),
  } as OcxConfig;
}

function loopbackJwtRequest(input: unknown[], jwt: string, accountId: string, extraHeaders: Record<string, string> = {}): Request {
  return new Request('http://127.0.0.1:10100/v1/responses', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${jwt}`, 'chatgpt-account-id': accountId, 'thread-id': 'thread-loop', ...extraHeaders },
    body: JSON.stringify({ model: 'gpt-5.4', store: false, stream: true, input, client_metadata: { thread_id: 'thread-loop', turn_id: 'turn-1' } }),
  });
}

async function sendLoopbackTurn(config: OcxConfig, req: Request, opts: Parameters<typeof handleResponses>[3] = {}, peer = classifyRequestPeer('public', '127.0.0.1', undefined, req.headers)) {
  const res = await runWithRequestPeer(peer, () => handleResponses(req, config, { model: '', provider: 'openai' } as never, {
    codexWsRuntimeIdentity: '1.4.4', admission: { kind: 'loopback', source: 'loopback' }, ...opts,
  }));
  return res.text();
}

function withTempPoolHome(accounts: string[], run: () => Promise<void>): Promise<void> {
  const keys = ['OPENCODEX_HOME', 'CODEX_HOME', 'HOME', 'USERPROFILE'] as const;
  const saved = keys.map(k => process.env[k]);
  const home = mkdtempSync(join(tmpdir(), 'ocx-ws-inc-pool-'));
  for (const k of keys) process.env[k] = home;
  const releaseSpend = acquireOwnedSpendHome();
  const clear = () => { clearPoolRotationState(); clearAccountQuota(); clearCodexUpstreamHealth(); clearThreadAccountMap(); forgetRuntimeActiveCodexAccount(); clearAccountNeedsReauth(); };
  clear();
  for (const id of accounts) setAccountQuotaFromParsed(id, { weeklyPercent: 10 });
  writeFileSync(join(home, 'codex-accounts.json'), JSON.stringify(Object.fromEntries(accounts.map(id => [id, {
    credential: { accessToken: `${id}-token`, refreshToken: `${id}-refresh`, expiresAt: Date.now() + 3_600_000, chatgptAccountId: `acct-${id}` },
    generation: 1, refreshGrantFingerprint: createHash('sha256').update(`codex-refresh-grant:${id}-refresh`).digest('hex'),
  }]))));
  return run().finally(() => {
    releaseSpend(); clear();
    for (const [i, k] of keys.entries()) { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; }
    removeTreeWithRetry(home);
  });
}

test('loopback ChatGPT OAuth JWT enables socket reuse and incremental deltas in direct and pool modes, isolated per bearer', async () => {
  await withRecordingSockets(async () => {
    await withTempPoolHome(['acct-p1'], async () => {
      const jwtA = fakeChatGptJwt({ chatgpt_account_id: 'acct-shared', sub: 'user-a', jti: 'tok-a' });
      const jwtB = fakeChatGptJwt({ chatgpt_account_id: 'acct-shared', sub: 'user-b', jti: 'tok-b' });
      const jwtRotated = fakeChatGptJwt({ chatgpt_account_id: 'acct-shared', sub: 'user-a', jti: 'tok-a2' });
      const first = [message('user', 'direct turn 1')];
      const follow = [...first, answer, message('user', 'direct turn 2')];
      const directCfg = loopbackCodexConfig('direct');
      const before = stats();
      expect(await sendLoopbackTurn(directCfg, loopbackJwtRequest(first, jwtA, 'acct-shared'))).toContain('response.completed');
      expect(await sendLoopbackTurn(directCfg, loopbackJwtRequest(follow, jwtA, 'acct-shared'))).toContain('response.completed');
      expect(stats().deltaCreates).toBe(before.deltaCreates + 1);
      expect(stats().savedFrameBytes).toBeGreaterThan(before.savedFrameBytes);
      expect(stats().unidentifiedCaller).toBe(before.unidentifiedCaller);
      expect(RecordingSocket.all).toHaveLength(1);
      expect(RecordingSocket.all[0]!.frames[1].previous_response_id).toBe('response-1');
      // Distinct JWT with identical chatgpt_account_id claim stays strictly isolated.
      expect(await sendLoopbackTurn(directCfg, loopbackJwtRequest(follow, jwtB, 'acct-shared'))).toContain('response.completed');
      expect(RecordingSocket.all).toHaveLength(2);
      expect(RecordingSocket.all[1]!.frames[0].previous_response_id).toBeUndefined();
      // Token rotation opens a fresh socket with a cold full create.
      expect(await sendLoopbackTurn(directCfg, loopbackJwtRequest(follow, jwtRotated, 'acct-shared'))).toContain('response.completed');
      expect(RecordingSocket.all).toHaveLength(3);
      expect(RecordingSocket.all[2]!.frames[0].previous_response_id).toBeUndefined();
      // Pool mode with same loopback JWT also reuses and sends deltas.
      codexWsPool.dispose();
      RecordingSocket.all = [];
      const poolCfg = loopbackCodexConfig('pool', ['acct-p1']);
      const poolBefore = stats();
      expect(await sendLoopbackTurn(poolCfg, loopbackJwtRequest(first, jwtA, 'acct-shared'))).toContain('response.completed');
      expect(await sendLoopbackTurn(poolCfg, loopbackJwtRequest(follow, jwtA, 'acct-shared'))).toContain('response.completed');
      expect(stats().deltaCreates).toBe(poolBefore.deltaCreates + 1);
      expect(stats().unidentifiedCaller).toBe(poolBefore.unidentifiedCaller);
      expect(RecordingSocket.all).toHaveLength(1);
      expect(RecordingSocket.all[0]!.frames[1].previous_response_id).toBe('response-1');
      // Distinct JWT with identical chatgpt_account_id on same pool account stays isolated.
      expect(await sendLoopbackTurn(poolCfg, loopbackJwtRequest(follow, jwtB, 'acct-shared'))).toContain('response.completed');
      expect(RecordingSocket.all).toHaveLength(2);
      expect(RecordingSocket.all[1]!.frames[0].previous_response_id).toBeUndefined();
    });
  });
});

test('non-loopback, forwarded, unrecognized API key, revoked WS principal, and unauthenticated HTTP fail closed', async () => {
  await withRecordingSockets(async () => {
    await withTempPoolHome([], async () => {
      const jwt = fakeChatGptJwt({ chatgpt_account_id: 'acct-fail-closed', jti: 'tok-fc' });
      const first = [message('user', 'seed')];
      const follow = [...first, answer, message('user', 'next')];
      const cfg = loopbackCodexConfig('direct');
      const before = stats().unidentifiedCaller;
      const reqForwarded = loopbackJwtRequest(first, jwt, 'acct-fail-closed', { 'x-forwarded-for': '203.0.113.9' });
      await sendLoopbackTurn(cfg, reqForwarded);
      await sendLoopbackTurn(cfg, loopbackJwtRequest(first, jwt, 'acct-fail-closed'), {}, classifyRequestPeer('public', '192.0.2.5'));
      await sendLoopbackTurn(cfg, loopbackJwtRequest(first, jwt, 'acct-fail-closed', { 'x-opencodex-api-key': 'not-a-key' }));
      await sendLoopbackTurn(cfg, loopbackJwtRequest(first, jwt, 'acct-fail-closed'), { replayPrincipal: { clientPrincipalId: undefined }, replayPrincipalRevoked: true, inboundTransport: 'websocket' });
      const { bridgedConversationScope, isUnrecognizedLoopbackApiKey } = await import('../../src/server/responses/shadow-follow-conversation');
      const wsBadKey = isUnrecognizedLoopbackApiKey(true, new Headers({ 'x-opencodex-api-key': 'not-a-key' }));
      expect(wsBadKey).toBe(true);
      await sendLoopbackTurn(cfg, loopbackJwtRequest(first, jwt, 'acct-fail-closed'), { unrecognizedApiKeyHeader: wsBadKey, inboundTransport: 'websocket' });
      const chatScope = bridgedConversationScope(loopbackJwtRequest(first, jwt, 'acct-fail-closed', { 'x-api-key': 'not-a-key' }), cfg, { kind: 'loopback', source: 'loopback' });
      expect(chatScope.unrecognizedApiKeyHeader).toBe(true);
      await sendLoopbackTurn(cfg, loopbackJwtRequest(first, jwt, 'acct-fail-closed'), chatScope);
      const unauthReq = new Request('http://127.0.0.1:10100/v1/responses', {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer fixture', 'chatgpt-account-id': 'acct-fail-closed', 'thread-id': 'thread-loop' },
        body: JSON.stringify({ model: 'gpt-5.4', store: false, stream: true, input: follow, client_metadata: { thread_id: 'thread-loop', turn_id: 'turn-1' } }),
      });
      await sendLoopbackTurn(cfg, unauthReq);
      expect(stats().unidentifiedCaller).toBe(before + 7);
      expect(RecordingSocket.all).toHaveLength(7);
      expect(RecordingSocket.all.every(s => s.frames.length === 1 && s.frames[0].previous_response_id === undefined)).toBe(true);
    });
  });
});

test('loopback WS with live ConnectionReplayScope reuses within socket and isolates across sockets', async () => {
  await withRecordingSockets(async () => {
    await withTempPoolHome(['acct-ws'], async () => {
      const cfg = loopbackCodexConfig('pool', ['acct-ws']);
      const scopeA = mintConnectionReplayScope('thread-ws')!;
      const scopeB = mintConnectionReplayScope('thread-ws')!;
      const wsReq = (input: unknown[]) => new Request('http://127.0.0.1:10100/v1/responses', {
        method: 'POST', headers: { 'content-type': 'application/json', 'thread-id': 'thread-ws' },
        body: JSON.stringify({ model: 'gpt-5.4', store: false, stream: true, input, client_metadata: { thread_id: 'thread-ws', turn_id: 'turn-1' } }),
      });
      const first = [message('user', 'ws turn 1')];
      const follow = [...first, answer, message('user', 'ws turn 2')];
      try {
        const before = stats();
        await sendLoopbackTurn(cfg, wsReq(first), { inboundTransport: 'websocket', replayScope: scopeA, callerDirectAuth: null });
        await sendLoopbackTurn(cfg, wsReq(follow), { inboundTransport: 'websocket', replayScope: scopeA, callerDirectAuth: null });
        expect(stats().deltaCreates).toBe(before.deltaCreates + 1);
        expect(RecordingSocket.all).toHaveLength(1);
        expect(RecordingSocket.all[0]!.frames[1].previous_response_id).toBe('response-1');
        // Second WS socket with its own scope stays isolated.
        await sendLoopbackTurn(cfg, wsReq(follow), { inboundTransport: 'websocket', replayScope: scopeB, callerDirectAuth: null });
        expect(RecordingSocket.all).toHaveLength(2);
        expect(RecordingSocket.all[1]!.frames[0].previous_response_id).toBeUndefined();
      } finally { releaseConnectionReplayScope(scopeA); releaseConnectionReplayScope(scopeB); }
    });
  });
});

test('alternate-account pool retry preserves codexWsCaller and seeds incremental reuse on the new account', async () => {
  await withRecordingSockets(async () => {
    await withTempPoolHome(['acct-a', 'acct-b'], async () => {
      const originalSend = RecordingSocket.prototype.send;
      let firstAttempt = true;
      RecordingSocket.prototype.send = function (text: string) {
        if (firstAttempt) {
          firstAttempt = false;
          this.frames.push(JSON.parse(text));
          queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', {
            data: JSON.stringify({ type: 'error', status: 429, error: { type: 'rate_limit_error', code: 'rate_limit_exceeded', message: 'quota' } }),
          })));
          return;
        }
        originalSend.call(this, text);
      };
      try {
        const jwt = fakeChatGptJwt({ chatgpt_account_id: 'acct-retry', jti: 'tok-retry' });
        const cfg = loopbackCodexConfig('pool', ['acct-a', 'acct-b']);
        const first = [message('user', 'retry turn 1')];
        const follow = [...first, answer, message('user', 'retry turn 2')];
        const before = stats();
        expect(await sendLoopbackTurn(cfg, loopbackJwtRequest(first, jwt, 'acct-retry'))).toContain('response.completed');
        expect(await sendLoopbackTurn(cfg, loopbackJwtRequest(follow, jwt, 'acct-retry'))).toContain('response.completed');
        expect(stats().unidentifiedCaller).toBe(before.unidentifiedCaller);
        expect(stats().deltaCreates).toBe(before.deltaCreates + 1);
        const reused = RecordingSocket.all.find(s => s.frames.length === 2);
        expect(reused).toBeDefined();
        expect(reused!.frames[1].previous_response_id).toBe('response-1');
      } finally { RecordingSocket.prototype.send = originalSend; }
    });
  });
});
