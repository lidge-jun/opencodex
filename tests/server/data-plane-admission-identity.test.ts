import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import {
  type DataPlaneAdmission,
  hasValidApiAuth,
  isDataPlaneAdmissionSecret,
  isContextPrincipalCurrent,
  isProxyAdmissionSecret,
  requireResponsesApiAuth,
  resolveApiAuth,
  resolveContextPrincipal,
  resolveDurableReplayPrincipal,
  resolveDataPlaneAdmissionSecret,
  resolveResponsesApiAuth,
} from "../../src/server/auth-cors";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contextRelayActivated } from "../../src/codex/context-compat";
import { saveConfig } from "../../src/config";
import { startServer } from "../../src/server";
import { acpResumeConnectionForFrame, buildResponsesWsData } from "../../src/server/ws-bridge";
import type { WsData } from "../../src/server/ws-bridge";
import { clearKeptSessionsForTests, keepSessionForTests, takeKeptSession } from "../../src/adapters/agy-acp/adapter";
import { parsed as acpParsed } from "../fixtures/agy-acp/harness";
import { acpResumeOwner, httpAcpResumeOwner } from "../../src/server/responses/replay-owner";
import { notifyLiveConfigObservers } from "../../src/lib/state-store-registrations";
import { createWebsocketHandler } from "../../src/server/index/websocket-handler";
import { LIVE_SIDEBAND_ADMISSION_SWEEP_MS } from "../../src/server/index/live-sideband-admission";
import { mintConnectionReplayScope, releaseConnectionReplayScope } from "../../src/responses/state/connection-scope";
import type { OcxConfig } from "../../src/types";
import { OPENAI_PROVIDER_TIER_VERSION } from "../../src/types";
import { DEFAULT_SUBAGENT_MODELS, SUBAGENT_MODELS_VERSION } from "../../src/config/subagent-models";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const ACP_THREAD = "fixture-thread";
const acpHeaders = () => new Headers({ "thread-id": ACP_THREAD });
const acpLoopbackSocket = () => buildResponsesWsData(acpHeaders(), { kind: "loopback", source: "loopback" },
  undefined, undefined, undefined, undefined, mintConnectionReplayScope(ACP_THREAD));
const acpOwnerOf = (connection: WsData["acpResumeConnection"]) => acpResumeOwner(undefined, ACP_THREAD, connection, { apiKeys: [] });

/** Keep a tool-call session under `owner` and build the follow-up that would claim it. */
function keptAcpSession(owner: NonNullable<ReturnType<typeof acpResumeOwner>>, callId = "fixture-call") {
  let removals = 0;
  const removed = Promise.withResolvers<void>();
  const workspace = { dir: "fixture", tmp: "fixture", remove: async () => { removals++; removed.resolve(); } };
  const followUp = acpParsed({ _acpResumeOwner: owner });
  followUp.context.systemPrompt = [];
  followUp.context.messages = [
    { role: "user", content: "fixture request" },
    { role: "assistant", content: [{ type: "toolCall", id: callId, name: "read_fixture", arguments: {} }] },
    { role: "toolResult", toolName: "read_fixture", toolCallId: callId, content: "fixture result", isError: false },
  ];
  keepSessionForTests(owner, callId, "fixture-session", workspace, followUp.modelId, followUp.context.messages.slice(0, 1));
  return { workspace, followUp, removed: removed.promise, removals: () => removals };
}

const turnMetadata = (value: Record<string, unknown>) => ({ "x-codex-turn-metadata": JSON.stringify(value) });

describe("ACP continuation follows the frame's own thread", () => {
  afterEach(() => clearKeptSessionsForTests());

  const leaving: Array<[string, Record<string, unknown>]> = [
    ["a foreign client_metadata thread", { client_metadata: { thread_id: "other-thread" } }],
    ["a foreign turn-metadata thread", { client_metadata: turnMetadata({ thread_id: "other-thread" }) }],
    ["conflicting thread ids", { client_metadata: { thread_id: "other-thread", ...turnMetadata({ thread_id: ACP_THREAD }) } }],
    ["a fork of this thread", { client_metadata: turnMetadata({ forked_from_thread_id: ACP_THREAD }) }],
    ...["WarmFork", "ColdFork", "warm_fork", "cold_fork"].map(kind =>
      [`a ${kind} turn without its own thread`, { client_metadata: turnMetadata({ history_initialization: kind }) }] as [string, Record<string, unknown>]),
  ];
  test.each(leaving)("%s retires the retained session and continues nothing", async (_name, frame) => {
    const data = acpLoopbackSocket();
    const owner = acpOwnerOf(acpResumeConnectionForFrame(data, {}, acpHeaders()))!;
    const kept = keptAcpSession(owner);
    expect(acpResumeConnectionForFrame(data, frame, acpHeaders())).toBeUndefined();
    expect(owner.signal.aborted).toBe(true);
    await kept.removed;
    expect(kept.removals()).toBe(1);
    const successor = acpResumeConnectionForFrame(data, { client_metadata: { thread_id: ACP_THREAD } }, acpHeaders());
    expect(successor?.lifetime.signal.aborted).toBe(false);
    const successorOwner = acpOwnerOf(successor)!;
    expect(successorOwner.key).not.toBe(owner.key);
    expect(takeKeptSession({ ...kept.followUp, _acpResumeOwner: successorOwner }, kept.followUp.modelId)).toBeUndefined();
  });

  const staying: Array<[string, Record<string, unknown>]> = [
    ["its own client_metadata thread", { client_metadata: { thread_id: ACP_THREAD } }],
    ["a ColdResume turn", { client_metadata: turnMetadata({ thread_id: ACP_THREAD, history_initialization: "ColdResume" }) }],
    ["a cold_resume turn", { client_metadata: turnMetadata({ thread_id: ACP_THREAD, history_initialization: "cold_resume" }) }],
    ["a cold_resume warmup", { generate: false, client_metadata: turnMetadata({ thread_id: ACP_THREAD, history_initialization: "cold_resume" }) }],
    ["a forked thread's own follow-up", { client_metadata: turnMetadata({ thread_id: ACP_THREAD, parent_thread_id: "fixture-parent", forked_from_thread_id: "fixture-parent" }) }],
    ["a fork's first turn on its own thread", { client_metadata: turnMetadata({ thread_id: ACP_THREAD, history_initialization: "WarmFork", forked_from_thread_id: "fixture-parent" }) }],
    ["a SuppliedHistory turn", { client_metadata: turnMetadata({ thread_id: ACP_THREAD, history_initialization: "SuppliedHistory" }) }],
    ["a Cleared turn", { client_metadata: turnMetadata({ thread_id: ACP_THREAD, history_initialization: "Cleared" }) }],
  ];
  test.each(staying)("%s keeps the same connection and can claim the retained session", (_name, frame) => {
    const data = acpLoopbackSocket();
    const connection = acpResumeConnectionForFrame(data, {}, acpHeaders());
    const owner = acpOwnerOf(connection)!;
    const kept = keptAcpSession(owner);
    const next = acpResumeConnectionForFrame(data, frame, acpHeaders());
    expect(next).toBe(connection!);
    expect(owner.signal.aborted).toBe(false);
    const nextOwner = acpOwnerOf(next)!;
    expect(nextOwner.key).toBe(owner.key);
    expect(takeKeptSession({ ...kept.followUp, _acpResumeOwner: nextOwner }, kept.followUp.modelId)?.workspace).toBe(kept.workspace);
    expect(kept.removals()).toBe(0);
  });

  test("a Link frame never receives the live socket generation", () => {
    const data = acpLoopbackSocket();
    const live = data.acpResumeConnection!;
    data.link = {} as NonNullable<WsData["link"]>;
    expect(acpResumeConnectionForFrame(data, { client_metadata: { thread_id: ACP_THREAD } }, acpHeaders())).toBeUndefined();
    expect(live.lifetime.signal.aborted).toBe(false);
  });

  test("closing the socket removes a retained session and refuses a late registration", async () => {
    const data = acpLoopbackSocket();
    const owner = acpOwnerOf(acpResumeConnectionForFrame(data, {}, acpHeaders()))!;
    const kept = keptAcpSession(owner);
    const config = loopbackConfig();
    config.apiKeys = [];
    const handler = createWebsocketHandler({ config, deps: {} } as Parameters<typeof createWebsocketHandler>[0]);
    handler.close({ data, readyState: 3 } as Parameters<typeof handler.close>[0], 1000, "fixture closed");
    expect(owner.signal.aborted).toBe(true);
    await kept.removed;
    expect(kept.removals()).toBe(1);
    expect(takeKeptSession(kept.followUp, kept.followUp.modelId)).toBeUndefined();
    const late = keptAcpSession(owner, "late-call");
    await late.removed;
    expect(late.removals()).toBe(1);
    expect(takeKeptSession(late.followUp, late.followUp.modelId)).toBeUndefined();
  });

  test("an explicit branch removes a retained session and the branch frame cannot claim it", async () => {
    const data = acpLoopbackSocket();
    const owner = acpOwnerOf(acpResumeConnectionForFrame(data, {}, acpHeaders()))!;
    const kept = keptAcpSession(owner);
    expect(acpResumeConnectionForFrame(data, { previous_response_id: "fixture-response" }, acpHeaders())).toBeUndefined();
    await kept.removed;
    expect(kept.removals()).toBe(1);
    expect(takeKeptSession(kept.followUp, kept.followUp.modelId)).toBeUndefined();
  });
});

test("ACP continuation authority requires a verified principal and the same thread-bound socket", () => {
  const headers = new Headers({ "thread-id": "fixture-thread" });
  const admission = { kind: "loopback", source: "loopback" } as const;
  const config = remoteConfig();
  const principal = (index: number) => resolveContextPrincipal(request({ "x-api-key": config.apiKeys![index]!.key }), config, admission);
  const a = principal(0);
  const b = principal(1);
  const socket = () => buildResponsesWsData(headers, admission, undefined, undefined, undefined, undefined, undefined, a);
  const first = socket().acpResumeConnection;
  const second = socket().acpResumeConnection;
  const retained = acpResumeOwner(a, "fixture-thread", first, config);
  const key = retained?.key;
  expect(key).toBeDefined();
  expect(acpResumeOwner(a, "fixture-thread", first, config)?.key).toBe(key);
  expect(acpResumeOwner(b, "fixture-thread", first, config)).toBeUndefined();
  expect(acpResumeOwner(a, "fixture-thread", second, config)?.key).not.toBe(key);
  expect(acpResumeOwner(undefined, "fixture-thread", first, config)).toBeUndefined();
  expect(acpResumeOwner(a, "different-thread", first, config)).toBeUndefined();
  expect(acpResumeOwner(a, "fixture-thread", undefined, config)).toBeUndefined();
  expect(retained?.signal.aborted).toBe(false);
  expect(acpResumeOwner(a, "fixture-thread", first, { apiKeys: [] })).toBeUndefined();
  expect(retained?.signal.aborted).toBe(true);
  expect(acpResumeOwner(a, "fixture-thread", first, config)).toBeUndefined();
  expect(buildResponsesWsData(new Headers(), admission).acpResumeConnection).toBeUndefined();
});

test("revoking an API key retires its keyed HTTP ACP sessions without another request and keeps other keys", () => {
  const admission = { kind: "loopback", source: "loopback" } as const;
  const config = remoteConfig();
  const principal = (index: number) => resolveContextPrincipal(request({ "x-api-key": config.apiKeys![index]!.key }), config, admission);
  const revoked = httpAcpResumeOwner(principal(0), "fixture-thread", config)!;
  const kept = httpAcpResumeOwner(principal(1), "fixture-thread", config)!;
  expect(httpAcpResumeOwner(principal(0), "fixture-thread", config)?.signal).toBe(revoked.signal);
  notifyLiveConfigObservers({ ...config, apiKeys: config.apiKeys!.slice(1) });
  expect(revoked.signal.aborted).toBe(true);
  expect(kept.signal.aborted).toBe(false);
});

test("HTTP ACP retention requires a current key and a nonblank conversation thread", () => {
  const admission = { kind: "loopback", source: "loopback" } as const;
  const config = remoteConfig();
  const principal = resolveContextPrincipal(request({ "x-api-key": config.apiKeys![0]!.key }), config, admission);
  const first = httpAcpResumeOwner(principal, "thread-a", config)!;
  expect(first).toBeDefined();
  for (const missing of [undefined, "", " \t "]) {
    expect(httpAcpResumeOwner(principal, missing, config)).toBeUndefined();
  }
  expect(httpAcpResumeOwner(undefined, "thread-a", config)).toBeUndefined();
  expect(first.signal.aborted).toBe(false);
  expect(httpAcpResumeOwner(principal, "thread-a", config)?.key).toBe(first.key);
  expect(httpAcpResumeOwner(principal, "  thread-a  ", config)?.key).toBe(first.key);
  const second = httpAcpResumeOwner(principal, "thread-b", config)!;
  expect(second).toBeDefined();
  expect(second.key).not.toBe(first.key);
});

test("explicit HTTP continuation selectors stay on the fresh ACP session path", () => {
  const admission = { kind: "loopback", source: "loopback" } as const;
  const config = remoteConfig();
  const principal = resolveContextPrincipal(request({ "x-api-key": config.apiKeys![0]!.key }), config, admission);
  expect(httpAcpResumeOwner(principal, "fixture-thread", config, { model: "antigravity-acp/gemini-3.8-flash", input: [] })).toBeDefined();
  expect(httpAcpResumeOwner(principal, "fixture-thread", config, { previous_response_id: "resp_1" })).toBeUndefined();
  expect(httpAcpResumeOwner(principal, "fixture-thread", config, { conversation: "conv_1" })).toBeUndefined();
  expect(httpAcpResumeOwner(principal, "fixture-thread", config, { stream_id: undefined })).toBeUndefined();
});

test("keyless ACP uses the live server-issued loopback connection without granting a principal", () => {
  const headers = new Headers({ "thread-id": "fixture-thread" });
  const admission = { kind: "loopback", source: "loopback" } as const;
  const scope = mintConnectionReplayScope("fixture-thread")!;
  const socket = (proof?: typeof scope) => buildResponsesWsData(headers, admission, undefined, undefined, undefined, undefined, proof);
  const original = socket(scope).acpResumeConnection;
  const config = { apiKeys: [] };
  const retained = acpResumeOwner(undefined, "fixture-thread", original, config)!;
  expect(retained.key).toBeDefined();
  expect(acpResumeOwner(undefined, "fixture-thread", original, config)?.key).toBe(retained.key);
  expect(socket().acpResumeConnection).toBeUndefined();
  const reconnect = socket(mintConnectionReplayScope("fixture-thread")).acpResumeConnection;
  expect(acpResumeOwner(undefined, "fixture-thread", reconnect, config)?.key).not.toBe(retained.key);
  expect(acpResumeOwner(undefined, "other-thread", original, config)).toBeUndefined();
  expect(acpResumeOwner("a-named-principal", "fixture-thread", original, config)).toBeUndefined();
  expect(acpResumeOwner(undefined, "fixture-thread", socket({} as typeof scope).acpResumeConnection, config)).toBeUndefined();
  releaseConnectionReplayScope(scope);
  expect(acpResumeOwner(undefined, "fixture-thread", original, config)).toBeUndefined();
  expect(retained.signal.aborted).toBe(true);
  expect(acpResumeOwner(undefined, "fixture-thread", reconnect, config)).toBeDefined();
});

test("an explicit continuation or new history retires only its prior ACP socket generation", () => {
  const headers = new Headers({ "thread-id": "fixture-thread" });
  const admission = { kind: "loopback", source: "loopback" } as const;
  const socket = () => buildResponsesWsData(headers, admission, undefined, undefined, undefined, undefined, mintConnectionReplayScope("fixture-thread"));
  const data = socket();
  const other = socket();
  for (const frame of [{ conversation: "fixture-conversation" }, { previous_response_id: "fixture-response" }, { stream_id: "fixture-stream" }]) {
    const previous = acpResumeConnectionForFrame(data, {}, headers)!;
    expect(acpResumeConnectionForFrame(data, frame, headers)).toBeUndefined();
    expect(previous.lifetime.signal.aborted).toBe(true);
    expect(acpResumeConnectionForFrame(data, {}, headers)?.id).not.toBe(previous.id);
  }
  const previous = data.acpResumeConnection!;
  const fresh = acpResumeConnectionForFrame(data, {
    client_metadata: { "x-codex-turn-metadata": JSON.stringify({ history_initialization: "New" }) },
  }, headers);
  expect(previous.lifetime.signal.aborted).toBe(true);
  expect(fresh?.id).not.toBe(previous.id);
  expect(other.acpResumeConnection?.lifetime.signal.aborted).toBe(false);
});

test("only a new-history WebSocket warmup retires the prior ACP conversation before it completes", () => {
  const thread = "fixture-thread";
  const data = buildResponsesWsData(new Headers({ "thread-id": thread }), { kind: "loopback", source: "loopback" },
    undefined, undefined, undefined, undefined, mintConnectionReplayScope(thread));
  const original = data.acpResumeConnection!;
  const completed: AbortSignal[] = [];
  const handler = createWebsocketHandler({ config: loopbackConfig(), deps: {} } as Parameters<typeof createWebsocketHandler>[0]);
  const socket = {
    data, readyState: 1, send(text: string) {
      if (JSON.parse(text).type === "response.completed") completed.push(data.acpResumeConnection!.lifetime.signal);
      return 1;
    },
  } as unknown as Parameters<typeof handler.message>[0];
  const warmup = { type: "response.create", generate: false, model: "fixture-model" };
  handler.message(socket, JSON.stringify(warmup));
  expect(data.acpResumeConnection).toBe(original);
  handler.message(socket, JSON.stringify({ ...warmup, client_metadata: { "x-codex-turn-metadata": JSON.stringify({ history_initialization: "New" }) } }));
  const fresh = data.acpResumeConnection!;
  expect(original.lifetime.signal.aborted).toBe(true);
  expect(fresh.lifetime.signal.aborted).toBe(false);
  handler.message(socket, JSON.stringify(warmup));
  expect(completed).toEqual([original.lifetime.signal, fresh.lifetime.signal, fresh.lifetime.signal]);
  expect(data.acpResumeConnection).toBe(fresh);
});

/** A Responses socket admitted at its handshake by `secret`; each turn returns what it answered. */
function keySocketTurns(config: OcxConfig, secret: string) {
  const admission = resolveDataPlaneAdmissionSecret(secret, config)!;
  const data = buildResponsesWsData(new Headers(), admission);
  const frames: Array<{ type: string; status?: number; error?: { type?: string; code?: string } }> = [];
  const handler = createWebsocketHandler({ config, deps: {} } as Parameters<typeof createWebsocketHandler>[0]);
  const socket = {
    data, readyState: 1, send(text: string) { frames.push(JSON.parse(text)); return 1; },
  } as unknown as Parameters<typeof handler.message>[0];
  return () => {
    frames.length = 0;
    handler.message(socket, JSON.stringify({ type: "response.create", generate: false, model: "test/gpt-test" }));
    return frames.map(frame => frame.type === "error" ? [frame.status, frame.error?.type, frame.error?.code] : frame.type);
  };
}

const refusedTurn = [[401, "authentication_error", "invalid_api_key"]];

test("a key disabled, expired or deleted after the handshake takes no new turn on its open socket", () => {
  const config = remoteConfig();
  const key = config.apiKeys![0]!;
  const turn = keySocketTurns(config, key.key);
  expect(turn()).toContain("response.completed");
  key.disabled = true;
  expect(turn()).toEqual(refusedTurn);
  delete key.disabled;
  key.expiresAt = new Date(Date.now() - 1).toISOString();
  expect(turn()).toEqual(refusedTurn);
  key.expiresAt = new Date(Date.now() + 60_000).toISOString();
  expect(turn()).toContain("response.completed");
  config.apiKeys = config.apiKeys!.slice(1);
  expect(turn()).toEqual(refusedTurn);
});

test("a secret rotated away after the handshake takes no new turn; the replacement's socket keeps going", () => {
  const config = remoteConfig();
  const key = config.apiKeys![0]!;
  const replacement = "ocx_data_firstreplacement";
  key.pendingRotation = {
    id: "rotation", key: replacement, createdAt: "2026-07-31T00:00:00.000Z", expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  const original = keySocketTurns(config, key.key);
  const rotated = keySocketTurns(config, replacement);
  expect(original()).toContain("response.completed");
  expect(rotated()).toContain("response.completed");
  // Committing the rotation, as api-key-rotation.ts does: the replacement becomes the key.
  key.key = replacement;
  delete key.pendingRotation;
  expect(original()).toEqual(refusedTurn);
  expect(rotated()).toContain("response.completed");
  // A rotation abandoned or left to expire retires the secret it offered.
  const abandoned = "ocx_data_firstabandoned";
  key.pendingRotation = { id: "abandoned", key: abandoned, createdAt: "2026-07-31T00:00:00.000Z", expiresAt: new Date(Date.now() + 60_000).toISOString() };
  const pending = keySocketTurns(config, abandoned);
  expect(pending()).toContain("response.completed");
  key.pendingRotation.expiresAt = new Date(Date.now() - 1).toISOString();
  expect(pending()).toEqual(refusedTurn);
  expect(rotated()).toContain("response.completed");
});

/** An attached live sideband relay admitted by `admission`, recording what reached each side. */
function liveSideband(handler: ReturnType<typeof createWebsocketHandler>, admission: DataPlaneAdmission) {
  const relayed: unknown[] = [];
  const closes: Array<[number, string]> = [];
  const upstreamCloses: number[] = [];
  const listeners = new Map<string, (event: { code: number; reason: string }) => void>();
  const upstream = {
    readyState: 1,
    bufferedAmount: 0,
    send(frame: unknown) { relayed.push(frame); },
    close(code: number, reason: string) {
      upstreamCloses.push(code);
      upstream.readyState = 3;
      listeners.get("close")?.({ code, reason });
    },
    addEventListener(type: string, listener: (event: { code: number; reason: string }) => void) { listeners.set(type, listener); },
    removeEventListener() {},
  };
  let released = 0;
  const data: WsData = {
    kind: "live-sideband",
    admission,
    liveUpstream: upstream as unknown as WebSocket,
    liveUpstreamHandoff: { failure: () => undefined, take: () => ({ ok: true, frames: [] }) },
    liveOpened: true,
    liveTurnAdmissionLease: { release: () => { released++; } } as unknown as WsData["liveTurnAdmissionLease"],
  };
  const socket = {
    data,
    readyState: 1,
    send: () => 1,
    close(code: number, reason: string) {
      if (socket.readyState !== 1) return;
      socket.readyState = 3;
      closes.push([code, reason]);
      handler.close(socket as unknown as Parameters<typeof handler.close>[0], code, reason);
    },
  };
  const ws = socket as unknown as Parameters<typeof handler.message>[0];
  handler.open(ws);
  return { send: (frame: string) => handler.message(ws, frame), relayed, closes, upstreamCloses, released: () => released };
}

const revokedSideband: Array<[number, string]> = [[4401, "api key revoked"]];

test("a key disabled after a live sideband handshake stops relaying its next frame and closes the call", () => {
  const config = remoteConfig();
  const key = config.apiKeys![0]!;
  const handler = createWebsocketHandler({ config, deps: {} } as Parameters<typeof createWebsocketHandler>[0]);
  const relay = liveSideband(handler, resolveDataPlaneAdmissionSecret(key.key, config)!);
  relay.send("before");
  expect(relay.relayed).toEqual(["before"]);
  key.disabled = true;
  relay.send("after");
  expect(relay.relayed).toEqual(["before"]);
  expect(relay.closes).toEqual(revokedSideband);
  expect(relay.upstreamCloses).toEqual([4401]);
  expect(relay.released()).toBe(1);
});

test("a quiet live sideband whose key is revoked closes at the next sweep; loopback and current keys keep relaying", () => {
  jest.useFakeTimers();
  try {
    const config = remoteConfig();
    const [first, second] = config.apiKeys!;
    const handler = createWebsocketHandler({ config, deps: {} } as Parameters<typeof createWebsocketHandler>[0]);
    const expired = liveSideband(handler, resolveDataPlaneAdmissionSecret(first!.key, config)!);
    const current = liveSideband(handler, resolveDataPlaneAdmissionSecret(second!.key, config)!);
    const loopback = liveSideband(handler, { kind: "loopback", source: "loopback" });
    first!.expiresAt = new Date(Date.now() - 1).toISOString();
    jest.advanceTimersByTime(LIVE_SIDEBAND_ADMISSION_SWEEP_MS - 1);
    expect(expired.closes).toEqual([]);
    jest.advanceTimersByTime(1);
    expect(expired.closes).toEqual(revokedSideband);
    expect(expired.upstreamCloses).toEqual([4401]);
    config.apiKeys = [];
    current.send("still relayed");
    expect(current.closes).toEqual(revokedSideband);
    loopback.send("loopback frame");
    jest.advanceTimersByTime(LIVE_SIDEBAND_ADMISSION_SWEEP_MS);
    expect(loopback.relayed).toEqual(["loopback frame"]);
    expect(loopback.closes).toEqual([]);
  } finally {
    jest.useRealTimers();
  }
});

test.each([false, true])("closing a socket retires its ACP owner before turn cancellation (authenticated=%s)", authenticated => {
  const thread = "fixture-thread";
  const headers = new Headers({ "thread-id": thread });
  const admission = { kind: "loopback", source: "loopback" } as const;
  const config = loopbackConfig();
  if (!authenticated) config.apiKeys = [];
  const principal = authenticated
    ? resolveContextPrincipal(request({ "x-api-key": config.apiKeys![0]!.key }), config, admission)
    : undefined;
  const data = () => buildResponsesWsData(headers, admission, undefined, undefined, undefined, undefined,
    authenticated ? undefined : mintConnectionReplayScope(thread), principal);
  const first = data();
  const other = data();
  const retired = acpResumeOwner(principal, thread, first.acpResumeConnection, config)!;
  const live = acpResumeOwner(principal, thread, other.acpResumeConnection, config)!;
  const cancelledWith: boolean[] = [];
  first.cancel = () => { cancelledWith.push(retired.signal.aborted); };
  const handler = createWebsocketHandler({ config, deps: {} } as Parameters<typeof createWebsocketHandler>[0]);
  const socket = (value: typeof first) => ({ data: value, readyState: 3 }) as Parameters<typeof handler.close>[0];
  expect(retired.signal.aborted).toBe(false);
  handler.close(socket(first), 1000, "fixture closed");
  // Observe the captured signals directly: an owner lookup can itself retire stale authority.
  expect(retired.signal.aborted).toBe(true);
  expect(cancelledWith).toEqual([true]);
  expect(live.signal.aborted).toBe(false);
  expect(first.replayScope).toBeUndefined();
  handler.close(socket(other), 1000, "fixture cleanup");
});

// The admission path already knew WHICH key matched and threw it away. These
// tests pin two things at once: the id now survives, and no admission decision
// changed while it started surviving.

const previousDataToken = process.env.OPENCODEX_API_AUTH_TOKEN;
const previousAdminToken = process.env.OPENCODEX_ADMIN_AUTH_TOKEN;

function remoteConfig(): OcxConfig {
  return {
    port: 0,
    hostname: "0.0.0.0",
    defaultProvider: "test",
    providers: {
      test: { adapter: "openai-chat", baseUrl: "https://example.test/v1", disabled: true, models: ["gpt-test"] },
    },
    apiKeys: [
      { id: "first-key", name: "first", key: "ocx_data_firstsecret", createdAt: "2026-07-31T00:00:00.000Z" },
      { id: "second-key", name: "second", key: "ocx_data_secondsecret", createdAt: "2026-07-31T00:00:00.000Z" },
    ],
  };
}

function loopbackConfig(): OcxConfig {
  return { ...remoteConfig(), hostname: "127.0.0.1" };
}

function request(headers: Record<string, string> = {}): Request {
  return new Request("https://proxy.test/v1/responses", { method: "POST", headers });
}

beforeEach(() => {
  delete process.env.OPENCODEX_API_AUTH_TOKEN;
});

afterEach(() => {
  if (previousDataToken === undefined) delete process.env.OPENCODEX_API_AUTH_TOKEN;
  else process.env.OPENCODEX_API_AUTH_TOKEN = previousDataToken;
});

describe("resolveDataPlaneAdmissionSecret", () => {
  test("current and unexpired pending secrets resolve to the same stable id", () => {
    const config = remoteConfig();
    config.apiKeys![0]!.pendingRotation = {
      id: "rotation-1",
      key: "ocx_data_pendingsecret",
      createdAt: new Date(Date.now() - 1_000).toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    expect(resolveDataPlaneAdmissionSecret("ocx_data_firstsecret", config)).toMatchObject({ keyId: "first-key" });
    expect(resolveDataPlaneAdmissionSecret("ocx_data_pendingsecret", config)).toMatchObject({ keyId: "first-key" });
    config.apiKeys![0]!.pendingRotation!.expiresAt = new Date(Date.now() - 1).toISOString();
    expect(resolveDataPlaneAdmissionSecret("ocx_data_pendingsecret", config)).toBeNull();
  });
  test("principal identity binds secret rotation while preserving promotion and transport identity", () => {
    const config = remoteConfig();
    const key = config.apiKeys![0]!;
    const principal = (token: string, source: "dedicated" | "bearer" = "dedicated") => {
      const admission = resolveDataPlaneAdmissionSecret(token, config, source);
      expect(admission).not.toBeNull();
      return admission && "contextPrincipalId" in admission ? admission.contextPrincipalId : undefined;
    };
    const initial = principal(key.key);
    expect(initial).toMatch(/^[a-f0-9]{64}$/);
    expect(principal(key.key, "bearer")).toBe(initial);
    expect(principal(config.apiKeys![1]!.key)).not.toBe(initial);
    key.pendingRotation = { id: "rotation", key: "ocx_data_new_secret",
      createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString() };
    const pending = principal(key.pendingRotation.key);
    expect(pending).not.toBe(initial);
    const old = key.key;
    key.key = key.pendingRotation.key;
    delete key.pendingRotation;
    expect(principal(key.key)).toBe(pending);
    expect(resolveDataPlaneAdmissionSecret(old, config)).toBeNull();
  });
  test("names the configured key that actually matched", () => {
    const config = remoteConfig();
    expect(resolveDataPlaneAdmissionSecret("ocx_data_firstsecret", config)).toEqual({
      kind: "configured",
      keyId: "first-key",
      source: "dedicated",
      contextPrincipalId: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
  });

  test("resolves the SECOND key to its own id, not the first", () => {
    const config = remoteConfig();
    // The whole point of the refactor: the id must be the matched entry's, not
    // whichever entry happens to be first.
    expect(resolveDataPlaneAdmissionSecret("ocx_data_secondsecret", config)).toEqual({
      kind: "configured",
      keyId: "second-key",
      source: "dedicated",
      contextPrincipalId: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
  });

  test("the environment token has no configured key to name", () => {
    process.env.OPENCODEX_API_AUTH_TOKEN = "env-secret";
    expect(resolveDataPlaneAdmissionSecret("env-secret", remoteConfig())).toEqual({ kind: "environment", source: "dedicated", contextPrincipalId: expect.stringMatching(/^[a-f0-9]{64}$/) });
  });

  test.each([
    ["an unknown token", "not-a-key"],
    ["an empty token", ""],
    ["whitespace only", "   "],
  ])("rejects %s", (_label, token) => {
    expect(resolveDataPlaneAdmissionSecret(token, remoteConfig())).toBeNull();
  });

  test("a key that only shares a prefix does not match", () => {
    expect(resolveDataPlaneAdmissionSecret("ocx_data_first", remoteConfig())).toBeNull();
  });
});

describe("retained loopback replay principal revalidation", () => {
  const principalFor = (config: OcxConfig, key: string) => resolveContextPrincipal(
    request({ "x-opencodex-api-key": key }), config, { kind: "loopback", source: "loopback" },
  );

  test("key replacement, key-id replacement and deletion revoke the captured identity", () => {
    const config = loopbackConfig();
    const key = config.apiKeys![0]!;
    const original = principalFor(config, key.key);
    expect(isContextPrincipalCurrent(original, config)).toBe(true);
    key.name = "changed label";
    expect(isContextPrincipalCurrent(original, config)).toBe(true);
    key.key = "ocx_data_replacement";
    expect(isContextPrincipalCurrent(original, config)).toBe(false);
    const replacement = principalFor(config, key.key);
    expect(isContextPrincipalCurrent(replacement, config)).toBe(true);
    key.id = "replacement-key-id";
    expect(isContextPrincipalCurrent(replacement, config)).toBe(false);
    const renamed = principalFor(config, key.key);
    config.apiKeys = [];
    expect(isContextPrincipalCurrent(renamed, config)).toBe(false);
    expect(isContextPrincipalCurrent(undefined, config)).toBe(false);
  });

  test("pending rotation expires, while promotion preserves only the promoted secret", () => {
    const config = loopbackConfig();
    const key = config.apiKeys![0]!;
    const original = principalFor(config, key.key);
    key.pendingRotation = { id: "rotation", key: "ocx_data_pending",
      createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString() };
    const pending = principalFor(config, key.pendingRotation.key);
    expect(isContextPrincipalCurrent(pending, config)).toBe(true);
    key.pendingRotation.expiresAt = new Date(Date.now() - 1).toISOString();
    expect(isContextPrincipalCurrent(pending, config)).toBe(false);
    key.key = key.pendingRotation.key;
    delete key.pendingRotation;
    expect(isContextPrincipalCurrent(pending, config)).toBe(true);
    expect(isContextPrincipalCurrent(original, config)).toBe(false);
  });

  test("environment replacement and credential-shadowing follow the admission resolver", () => {
    const config = loopbackConfig();
    const secret = config.apiKeys![0]!.key;
    const configured = principalFor(config, secret);
    process.env.OPENCODEX_API_AUTH_TOKEN = secret;
    const environment = principalFor(config, secret);
    expect(environment).not.toBe(configured);
    expect(isContextPrincipalCurrent(environment, config)).toBe(true);
    expect(isContextPrincipalCurrent(configured, config)).toBe(false);
    process.env.OPENCODEX_API_AUTH_TOKEN = "replacement-env-secret";
    expect(isContextPrincipalCurrent(environment, config)).toBe(false);
    expect(isContextPrincipalCurrent(configured, config)).toBe(true);
    delete process.env.OPENCODEX_API_AUTH_TOKEN;
    expect(isContextPrincipalCurrent(environment, config)).toBe(false);
  });

  test("an earlier configured duplicate cannot inherit the later key's identity", () => {
    const config = loopbackConfig();
    const second = config.apiKeys![1]!;
    const original = principalFor(config, second.key);
    config.apiKeys![0]!.key = second.key;
    expect(isContextPrincipalCurrent(original, config)).toBe(false);
    expect(isContextPrincipalCurrent(principalFor(config, second.key), config)).toBe(true);
  });
});

describe("no admission decision changed", () => {
  test.each([
    ["configured key", "ocx_data_firstsecret", true],
    ["second configured key", "ocx_data_secondsecret", true],
    ["unknown token", "nope", false],
    ["empty token", "", false],
  ])("isDataPlaneAdmissionSecret agrees with the resolver for %s", (_label, token, expected) => {
    const config = remoteConfig();
    expect(isDataPlaneAdmissionSecret(token, config)).toBe(expected);
    expect(resolveDataPlaneAdmissionSecret(token, config) !== null).toBe(expected);
  });

  test("the never-forward-upstream guard still recognizes a configured key", () => {
    const config = remoteConfig();
    expect(isProxyAdmissionSecret("ocx_data_firstsecret", config)).toBe(true);
    // Legacy 40-hex shape and the other proxy prefixes are unaffected.
    expect(isProxyAdmissionSecret(`ocx_${"a".repeat(40)}`, config)).toBe(true);
    expect(isProxyAdmissionSecret("sk-some-upstream-key", config)).toBe(false);
  });
});

describe("the two wrappers still differ", () => {
  test("bearer admission is accepted on both paths and names its source (#1686)", () => {
    const config = remoteConfig();
    const bearer = request({ authorization: "Bearer ocx_data_firstsecret" });

    // /v1/models and /v1/messages take bearer...
    expect(resolveApiAuth(bearer, config)).toEqual({ kind: "configured", keyId: "first-key", source: "bearer", contextPrincipalId: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(hasValidApiAuth(bearer, config)).toBe(true);

    // ...and Responses now does too. Rejecting it meant a Codex client configured with
    // `env_key` could not reach Direct at all. It is safe ONLY because the upstream
    // credential is substituted rather than forwarded -- see materializeCodexUpstreamAuth.
    // The source is recorded so that substitution can be made conditional on it.
    expect(resolveResponsesApiAuth(request({ authorization: "Bearer ocx_data_firstsecret" }), config))
      .toEqual({ kind: "configured", keyId: "first-key", source: "bearer", contextPrincipalId: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(requireResponsesApiAuth(request({ authorization: "Bearer ocx_data_firstsecret" }), config)).toBeNull();
  });

  test("a bearer that is NOT our secret stays unadmitted on the Responses path (#1686)", () => {
    const config = remoteConfig();
    // This is the Codex Direct passthrough case: an upstream ChatGPT bearer must not be
    // mistaken for admission, or the two bearer domains would mix after all.
    const foreign = request({ authorization: "Bearer sk-some-upstream-key" });
    expect(resolveResponsesApiAuth(foreign, config)).toBeNull();
    expect(requireResponsesApiAuth(foreign, config)?.status).toBe(401);
  });

  test("the dedicated header still wins over a bearer (#1686)", () => {
    const config = remoteConfig();
    const both = request({
      "x-opencodex-api-key": "ocx_data_secondsecret",
      authorization: "Bearer ocx_data_firstsecret",
    });
    expect(resolveResponsesApiAuth(both, config))
      .toEqual({ kind: "configured", keyId: "second-key", source: "dedicated", contextPrincipalId: expect.stringMatching(/^[a-f0-9]{64}$/) });
  });

  test("x-api-key is accepted only by the broad path", () => {
    const config = remoteConfig();
    expect(resolveApiAuth(request({ "x-api-key": "ocx_data_firstsecret" }), config)).not.toBeNull();
    expect(resolveResponsesApiAuth(request({ "x-api-key": "ocx_data_firstsecret" }), config)).toBeNull();
  });

  test("the dedicated header works on both", () => {
    const config = remoteConfig();
    const dedicated = () => request({ "x-opencodex-api-key": "ocx_data_secondsecret" });
    expect(resolveApiAuth(dedicated(), config)).toEqual({ kind: "configured", keyId: "second-key", source: "dedicated", contextPrincipalId: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(resolveResponsesApiAuth(dedicated(), config)).toEqual({ kind: "configured", keyId: "second-key", source: "dedicated", contextPrincipalId: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(requireResponsesApiAuth(dedicated(), config)).toBeNull();
  });
});

describe("loopback binds", () => {
  test("admit without reading a token, and say so", () => {
    const config = loopbackConfig();
    expect(resolveApiAuth(request(), config)).toEqual({ kind: "loopback", source: "loopback" });
    expect(resolveResponsesApiAuth(request(), config)).toEqual({ kind: "loopback", source: "loopback" });
    expect(hasValidApiAuth(request(), config)).toBe(true);
    expect(requireResponsesApiAuth(request(), config)).toBeNull();
  });

  test("still let a context caller name itself with a real key", () => {
    const config = loopbackConfig();
    const admission = resolveApiAuth(request(), config)!;
    // Admission is unchanged: the relay asks the identity question separately, so a caller that
    // volunteers a real key owns its sessions even here, and one that volunteers nothing does not.
    expect(resolveContextPrincipal(request(), config, admission)).toBeUndefined();
    expect(resolveContextPrincipal(request({ "x-opencodex-api-key": "ocx_data_wrongsecret" }), config, admission)).toBeUndefined();

    const first = resolveContextPrincipal(request({ "x-opencodex-api-key": "ocx_data_firstsecret" }), config, admission);
    const bearer = resolveContextPrincipal(request({ authorization: "Bearer ocx_data_firstsecret" }), config, admission);
    const second = resolveContextPrincipal(request({ "x-opencodex-api-key": "ocx_data_secondsecret" }), config, admission);
    expect(first).toBeString();
    expect(bearer).toBe(first!);
    expect(second).not.toBe(first!);
  });

  test("the activation gate re-reads a changed config and fails closed on a bad home", () => {
    const home = mkdtempSync(join(tmpdir(), "ocx-context-gate-"));
    const configPath = join(home, "config.toml");
    writeFileSync(configPath, "[features]\ncontext_management.experimental_mode = true\n");
    expect(contextRelayActivated(configPath)).toBe(true);
    // No reset seam here on purpose: turning the feature off has to take effect on its own,
    // which is the whole point of keying the cache on the config identity.
    writeFileSync(configPath, "[features]\ncontext_management.experimental_mode = false\n");
    expect(contextRelayActivated(configPath)).toBe(false);
    writeFileSync(configPath, "model = \"gpt-5.5\"\n");
    expect(contextRelayActivated(configPath)).toBe(false);
    expect(contextRelayActivated(join(home, "absent.toml"))).toBe(false);

    const previous = process.env.CODEX_HOME;
    process.env.CODEX_HOME = join(home, "not-a-directory-here");
    try {
      // An unreadable CODEX_HOME is a refusal, never an exception: this runs during model turns.
      expect(contextRelayActivated()).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previous;
    }
    removeTreeWithRetry(home);
  });

  test("a remote bind keeps naming the principal from its own admission", () => {
    const config = remoteConfig();
    const admission = resolveApiAuth(request({ "x-opencodex-api-key": "ocx_data_firstsecret" }), config)!;
    expect(resolveContextPrincipal(request(), config, admission))
      .toBe(resolveContextPrincipal(request({ "x-opencodex-api-key": "ocx_data_firstsecret" }), config, admission));
    expect(resolveContextPrincipal(request(), config, undefined)).toBeUndefined();
  });
});

describe("the Responses WebSocket handshake", () => {
  test("opens for a configured key", async () => {
    const home = mkdtempSync(join(tmpdir(), "ocx-admission-ws-"));
    const previousHome = process.env.OPENCODEX_HOME;
    process.env.OPENCODEX_HOME = home;
    process.env.OPENCODEX_ADMIN_AUTH_TOKEN = "admin-secret-for-ws";
    const config = remoteConfig();
    config.websockets = true;
    // Keep this real handshake out of unrelated first-upgrade writes and native sync.
    config.clientIntegrations = { codex: false };
    config.openaiProviderTierVersion = OPENAI_PROVIDER_TIER_VERSION;
    config.subagentModelsVersion = SUBAGENT_MODELS_VERSION;
    config.subagentModels = [...DEFAULT_SUBAGENT_MODELS];
    saveConfig(config);
    const server = startServer(0);
    try {
      const target = new URL("/v1/responses", server.url);
      target.protocol = "ws:";
      const opened = await new Promise<boolean>(resolve => {
        const socket = new WebSocket(target, {
          headers: { "X-OpenCodex-API-Key": "ocx_data_secondsecret" },
        } as unknown as string[]);
        let settled = false;
        let opened = false;
        let failed = false;
        const finish = (value: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(value);
        };
        socket.addEventListener("open", () => {
          opened = true;
          try { socket.close(); } catch { finish(false); }
        });
        socket.addEventListener("error", () => {
          failed = true;
          try { socket.close(); } catch { finish(false); }
        });
        socket.addEventListener("close", () => finish(opened && !failed));
        const timer = setTimeout(() => {
          try { socket.close(); } catch { /* already closed */ }
          finish(false);
        }, 5_000);
      });
      // The handshake now branches on the resolver rather than the boolean
      // wrapper, so this pins that the rewrite did not change who gets in.
      expect(opened).toBe(true);
    } finally {
      await server.stop(true);
      if (previousAdminToken === undefined) delete process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
      else process.env.OPENCODEX_ADMIN_AUTH_TOKEN = previousAdminToken;
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousHome;
      removeTreeWithRetry(home);
    }
  });

  /**
   * `ws.data` is not reachable from a client socket, so this phase cannot prove
   * end-to-end that the admission arrives in the per-frame context — nothing
   * READS it yet. What is provable here is that the handshake stores it and the
   * type carries it; phase 3, which adds the consumer, drives a real frame and
   * asserts the emitted log row carries the key id.
   */
  test("the upgrade payload carries the resolved admission", () => {
    // This is the exact object the handshake hands to `server.upgrade`, so
    // dropping `admission` from the payload fails here rather than passing a
    // socket-opened assertion that never looked at it.
    const headers = new Headers({ "x-forwarded-for": "ignored" });
    const principal = { clientPrincipalId: "admitted-replay-owner" };
    const payload = buildResponsesWsData(headers, { kind: "configured", keyId: "second-key", source: "dedicated" },
      undefined, "lane", "codex_cli", principal);
    expect(payload.admission).toEqual({ kind: "configured", keyId: "second-key", source: "dedicated" });
    expect(payload.headers).toBe(headers);
    expect(payload.client).toBe("codex_cli");
    expect(payload.replayPrincipal).toBe(principal);
    expect(payload.sessionLaneId).toBe("lane");
  });

  // The phase-2 guard that asserted no telemetry symbols existed yet has served
  // its purpose and is gone: phase 3 is what adds them, and a guard that must be
  // deleted by the next commit is a scheduling note, not a test. What survives is
  // the payload assertion above, which stays true regardless of who consumes it.
});


describe("durable structural replay principal", () => {
  const signing = new Uint8Array(32).fill(17);
  test("same verified local credential has stable scope, independent of process principal", () => {
    const config=loopbackConfig(), req=request({"x-opencodex-api-key":"ocx_data_firstsecret"});
    const first=resolveDurableReplayPrincipal(req, config, {kind:"loopback",source:"loopback"}, signing);
    expect(first).toBeDefined();
    expect(resolveDurableReplayPrincipal(req, config, {kind:"configured",source:"dedicated",keyId:"first-key",contextPrincipalId:"different-process-principal"}, signing)).toBe(first);
    expect(first).not.toContain("ocx_data_firstsecret");
  });
  test("missing admission, wrong key, keyless loopback and mismatched named admission refuse scope", () => {
    const config=loopbackConfig(), req=request({"x-opencodex-api-key":"ocx_data_firstsecret"});
    expect(resolveDurableReplayPrincipal(req, config, undefined, signing)).toBeUndefined();
    expect(resolveDurableReplayPrincipal(request(), config, {kind:"loopback",source:"loopback"}, signing)).toBeUndefined();
    expect(resolveDurableReplayPrincipal(request({"authorization":"Bearer upstream-only"}),config,{kind:"loopback",source:"loopback"},signing)).toBeUndefined();
    expect(resolveDurableReplayPrincipal(req,config,{kind:"configured",source:"dedicated",keyId:"second-key"},signing)).toBeUndefined();
    expect(resolveDurableReplayPrincipal(req,config,{kind:"loopback",source:"loopback"},new Uint8Array(31))).toBeUndefined();
  });
  test("explicit credential or signing-key rotation changes structural ownership", () => {
    const config=loopbackConfig(), admission={kind:"loopback",source:"loopback"} as const;
    const first=resolveDurableReplayPrincipal(request({"x-opencodex-api-key":"ocx_data_firstsecret"}),config,admission,signing);
    expect(resolveDurableReplayPrincipal(request({"x-opencodex-api-key":"ocx_data_secondsecret"}),config,admission,signing)).not.toBe(first);
    expect(resolveDurableReplayPrincipal(request({"x-opencodex-api-key":"ocx_data_firstsecret"}),config,admission,new Uint8Array(32).fill(18))).not.toBe(first);
  });
});

describe("a repeated new-history marker within one Codex turn (#9734)", () => {
  afterEach(() => clearKeptSessionsForTests());

  const TURN = "fixture-turn";
  const turnFields = { thread_id: ACP_THREAD, turn_id: TURN, request_kind: "turn", history_initialization: "new" };
  const newTurn = (extra: Record<string, unknown> = {}, frame: Record<string, unknown> = {}) =>
    ({ ...frame, client_metadata: turnMetadata({ ...turnFields, ...extra }) });

  test("keeps the generation, so the next tool round can claim the session the previous round kept", () => {
    const data = acpLoopbackSocket();
    const original = acpResumeConnectionForFrame(data, {}, acpHeaders())!;
    const first = acpResumeConnectionForFrame(data, newTurn(), acpHeaders())!;
    expect(original.lifetime.signal.aborted).toBe(true);
    expect(first.id).not.toBe(original.id);
    const owner = acpOwnerOf(first)!;
    const kept = keptAcpSession(owner);
    for (const round of [newTurn(), newTurn({ history_initialization: "New" })]) {
      expect(acpResumeConnectionForFrame(data, round, acpHeaders())).toBe(first);
      expect(owner.signal.aborted).toBe(false);
    }
    const nextOwner = acpOwnerOf(data.acpResumeConnection)!;
    expect(nextOwner.key).toBe(owner.key);
    // The kept session still has to match the continuation itself.
    const changedSystem = { ...kept.followUp, context: { ...kept.followUp.context, systemPrompt: ["changed instructions"] } };
    expect(takeKeptSession({ ...changedSystem, _acpResumeOwner: nextOwner }, kept.followUp.modelId)).toBeUndefined();
    expect(takeKeptSession({ ...kept.followUp, _acpResumeOwner: nextOwner }, kept.followUp.modelId)?.workspace).toBe(kept.workspace);
    expect(kept.removals()).toBe(0);
  });

  // [case, first frame, second frame, whether the second frame continues nothing]
  const rotating: Array<[string, Record<string, unknown>, Record<string, unknown>, boolean]> = [
    ["a changed turn id", newTurn(), newTurn({ turn_id: "fixture-turn-2" }), false],
    ["a missing turn id", newTurn({ turn_id: undefined }), newTurn({ turn_id: undefined }), false],
    ["a blank turn id", newTurn({ turn_id: "  " }), newTurn({ turn_id: "  " }), false],
    ["a padded turn id", newTurn({ turn_id: ` ${TURN} ` }), newTurn({ turn_id: ` ${TURN} ` }), false],
    ["a non-string turn id", newTurn({ turn_id: 7 }), newTurn({ turn_id: 7 }), false],
    ["fork metadata on the repeat", newTurn(), newTurn({ forked_from_thread_id: "fixture-parent" }), false],
    ["fork metadata on both frames", newTurn({ forked_from_thread_id: "fixture-parent" }), newTurn({ forked_from_thread_id: "fixture-parent" }), false],
    ["turn metadata without a thread", newTurn({ thread_id: undefined }), newTurn({ thread_id: undefined }), false],
    ["a non-turn request kind", newTurn({ request_kind: "compaction" }), newTurn({ request_kind: "compaction" }), false],
    ["a capitalized request kind", newTurn({ request_kind: "Turn" }), newTurn({ request_kind: "Turn" }), false],
    ["a missing request kind", newTurn({ request_kind: undefined }), newTurn({ request_kind: undefined }), false],
    ["another thread", newTurn(), newTurn({ thread_id: "other-thread" }), true],
    ["a conflicting top-level thread", newTurn(), { client_metadata: { thread_id: "other-thread", ...turnMetadata(turnFields) } }, true],
    ["an explicit previous response", newTurn(), newTurn({}, { previous_response_id: "fixture-response" }), true],
    ["a conversation", newTurn(), newTurn({}, { conversation: "fixture-conversation" }), true],
    ["a stream id", newTurn(), newTurn({}, { stream_id: "fixture-stream" }), true],
  ];
  test.each(rotating)("after %s the repeated marker still retires the retained session", async (_name, first, second, alternate) => {
    const data = acpLoopbackSocket();
    const owner = acpOwnerOf(acpResumeConnectionForFrame(data, first, acpHeaders()))!;
    const kept = keptAcpSession(owner);
    const next = acpResumeConnectionForFrame(data, second, acpHeaders());
    expect(owner.signal.aborted).toBe(true);
    await kept.removed;
    expect(kept.removals()).toBe(1);
    if (alternate) expect(next).toBeUndefined();
    else expect(acpOwnerOf(next)!.key).not.toBe(owner.key);
    const successor = acpOwnerOf(data.acpResumeConnection)!;
    expect(takeKeptSession({ ...kept.followUp, _acpResumeOwner: successor }, kept.followUp.modelId)).toBeUndefined();
  });

  test("an intervening frame clears the recorded turn, so a later marker of that turn starts fresh", async () => {
    const data = acpLoopbackSocket();
    const first = acpResumeConnectionForFrame(data, newTurn(), acpHeaders())!;
    expect(acpResumeConnectionForFrame(data, newTurn({ history_initialization: undefined }), acpHeaders())).toBe(first);
    const owner = acpOwnerOf(first)!;
    const kept = keptAcpSession(owner);
    expect(acpResumeConnectionForFrame(data, newTurn(), acpHeaders())).not.toBe(first);
    expect(owner.signal.aborted).toBe(true);
    await kept.removed;
    expect(kept.removals()).toBe(1);
  });

  test("a Link frame gets no generation even for the recorded turn", () => {
    const data = acpLoopbackSocket();
    const first = acpResumeConnectionForFrame(data, newTurn(), acpHeaders())!;
    data.link = {} as NonNullable<WsData["link"]>;
    expect(acpResumeConnectionForFrame(data, newTurn(), acpHeaders())).toBeUndefined();
    expect(first.lifetime.signal.aborted).toBe(false);
  });

  test("each socket records its own turn", () => {
    const a = acpLoopbackSocket();
    const b = acpLoopbackSocket();
    const aFirst = acpResumeConnectionForFrame(a, newTurn(), acpHeaders())!;
    const bOriginal = b.acpResumeConnection!;
    const bFirst = acpResumeConnectionForFrame(b, newTurn(), acpHeaders())!;
    expect(bOriginal.lifetime.signal.aborted).toBe(true);
    expect(bFirst.id).not.toBe(aFirst.id);
    expect(aFirst.lifetime.signal.aborted).toBe(false);
    expect(acpResumeConnectionForFrame(a, newTurn(), acpHeaders())).toBe(aFirst);
    expect(acpResumeConnectionForFrame(b, newTurn(), acpHeaders())).toBe(bFirst);
  });

  test("a new-history warmup records its turn before the handler answers it", () => {
    const data = acpLoopbackSocket();
    const original = data.acpResumeConnection!;
    const handler = createWebsocketHandler({ config: loopbackConfig(), deps: {} } as Parameters<typeof createWebsocketHandler>[0]);
    const socket = { data, readyState: 1, send: () => 1 } as unknown as Parameters<typeof handler.message>[0];
    const warmup = { type: "response.create", generate: false, model: "fixture-model" };
    handler.message(socket, JSON.stringify(newTurn({}, warmup)));
    const fresh = data.acpResumeConnection!;
    expect(original.lifetime.signal.aborted).toBe(true);
    handler.message(socket, JSON.stringify(newTurn({}, warmup)));
    expect(data.acpResumeConnection).toBe(fresh);
    expect(fresh.lifetime.signal.aborted).toBe(false);
    handler.message(socket, JSON.stringify(warmup));
    handler.message(socket, JSON.stringify(newTurn({}, warmup)));
    expect(fresh.lifetime.signal.aborted).toBe(true);
    expect(data.acpResumeConnection).not.toBe(fresh);
  });
});

test("Responses admission treats empty dedicated headers as absent and rejects nonempty invalid credentials", () => {
  const config = {
    hostname: "0.0.0.0",
    providers: {},
    port: 10100,
    apiKeys: [{ id: "docs-key", name: "docs", key: "docs-secret", createdAt: "2026-11-04T00:00:00Z" }],
  } as Parameters<typeof resolveResponsesApiAuth>[1];
  const resolve = (dedicated: string) => resolveResponsesApiAuth(new Request("https://proxy.test/v1/responses", {
    headers: { authorization: "Bearer docs-secret", "x-opencodex-api-key": dedicated },
  }), config);
  for (const empty of ["", " ", "\t  "]) {
    expect(resolve(empty)).toMatchObject({ kind: "configured", keyId: "docs-key", source: "bearer" });
  }
  expect(resolve(" invalid-secret ")).toBeNull();
  expect(resolve(" docs-secret ")).toMatchObject({ kind: "configured", keyId: "docs-key", source: "dedicated" });
});
