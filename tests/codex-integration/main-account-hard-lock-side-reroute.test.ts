import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { handleResponses } from "../../src/server/responses";
import { handleResponsesCompact } from "../../src/server/responses/compact";
import { captureMainQuotaWriter, clearMainAccountInfoCache, observeMainQuotaIdentity } from "../../src/codex/main-account-cache";
import { getMainAccountHardLockStatus } from "../../src/codex/main-account-hard-lock";
import { clearAccountQuota, setAccountQuotaFromParsed } from "../../src/codex/quota";
import { clearFallbackEventsForTests } from "../../src/routing/fallback-policy";
import { closeRequestHistoryIndex } from "../../src/routing/history/indexer";
import {
  HARD_LOCK_PROVENANCE_MAX_SELECTOR_BYTES, recordSessionSelection, resetHardLockSessionProvenanceForTests,
  sessionSelectionFor,
} from "../../src/server/responses/hard-lock-session-provenance";
import { clearComboRecallForTests, rememberComboForLane } from "../../src/server/responses/combo-session-recall";
import { sessionLaneIdFromRequest } from "../../src/server/request-log-conversation";
import { captureConfigGeneration } from "../../src/lib/state-store-sweeper";
import type { RequestLogContext } from "../../src/server/request-log";
import type { OcxConfig } from "../../src/types";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { createTempHome, type TempHome } from "../helpers/temp-home";

const originalFetch = globalThis.fetch;
let home: TempHome;
let releaseSpendHome: (() => void) | undefined;
let sent: Array<{ host: string; model: unknown; auth: string | null; body: Record<string, unknown> }>;

function observeMainPercent(weeklyPercent: number): void {
  const writer = captureMainQuotaWriter("side-reroute-locked-main");
  if (!writer) throw new Error("Fixture main identity was not observed");
  setAccountQuotaFromParsed("__main__", { weeklyPercent }, undefined, writer);
}

beforeEach(() => {
  sent = [];
  globalThis.fetch = (async (input, init) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(request.url);
    const body = JSON.parse(typeof init?.body === "string" ? init.body : await request.text()) as Record<string, unknown>;
    sent.push({ host: url.hostname, model: body.model, auth: new Headers(init?.headers ?? request.headers).get("authorization"), body });
    return Response.json({ id: "resp_side_fixture", status: "completed", model: String(body.model ?? ""),
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } });
  }) as typeof fetch;
  home = createTempHome("ocx-main-lock-side-reroute-");
  releaseSpendHome = acquireOwnedSpendHome();
  clearAccountQuota();
  clearMainAccountInfoCache();
  clearFallbackEventsForTests();
  clearComboRecallForTests();
  resetHardLockSessionProvenanceForTests();
  observeMainQuotaIdentity("side-reroute-locked-main");
  observeMainPercent(100);
});

afterEach(() => {
  releaseSpendHome?.();
  releaseSpendHome = undefined;
  closeRequestHistoryIndex();
  clearAccountQuota();
  clearMainAccountInfoCache();
  clearFallbackEventsForTests();
  clearComboRecallForTests();
  resetHardLockSessionProvenanceForTests();
  globalThis.fetch = originalFetch;
  home.remove();
});

function config(overrides: Partial<OcxConfig> = {}): OcxConfig {
  return {
    providers: {
      openai: { adapter: "openai-responses", authMode: "forward", codexAccountMode: "pool", baseUrl: "https://chatgpt.com/backend-api/codex" },
      gateway: { adapter: "openai-responses", authMode: "key", apiKey: "fixture-gateway-key", baseUrl: "https://gateway.example.test/v1" },
      other: { adapter: "openai-responses", authMode: "key", apiKey: "fixture-other-key", baseUrl: "https://other.example.test/v1" },
      rescue: { adapter: "openai-responses", authMode: "key", apiKey: "fixture-rescue-key", baseUrl: "https://rescue.example.test/v1" },
    },
    codexAccounts: [],
    ...overrides,
  } as OcxConfig;
}

const USER_TURN = JSON.stringify({ request_kind: "turn", thread_source: "user" });
const PRE_TURN_COMPACTION = JSON.stringify({ request_kind: "compaction",
  compaction: { trigger: "auto", reason: "model_downshift", implementation: "responses_compaction_v2", phase: "pre_turn" } });

type Caller =
  | { principal: string }
  | { loopbackScope: string };

interface SendOptions {
  caller?: Caller;
  thread?: string;
  model: string;
  metadata?: string;
  compaction?: boolean;
  websocket?: boolean;
  frameThread?: string;
  cfg?: OcxConfig;
  logCtx?: RequestLogContext;
  headers?: Record<string, string>;
}

function callerOptions(caller: Caller, websocket: boolean): Record<string, unknown> {
  if ("principal" in caller) {
    const admission = { kind: "configured", keyId: caller.principal, source: "dedicated", contextPrincipalId: caller.principal };
    return websocket ? { admission, replayPrincipal: { clientPrincipalId: caller.principal } } : { admission };
  }
  return { admission: { kind: "loopback" }, shadowFollowLocalScope: caller.loopbackScope };
}

async function send(cfg: OcxConfig, options: SendOptions) {
  const caller = options.caller ?? { principal: "principal-a" };
  const input: unknown[] = [
    { type: "reasoning", id: "rs_native", summary: [], encrypted_content: "gAAAAABm_native_ciphertext" },
    { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] },
  ];
  if (options.compaction) input.push({ type: "compaction_trigger" });
  const headers: Record<string, string> = { "content-type": "application/json", session_id: "side-session", "thread-id": options.thread ?? "thread-a", ...options.headers };
  const body: Record<string, unknown> = { model: options.model, stream: false, input };
  if (options.metadata !== undefined) {
    if (options.websocket) {
      const frame = options.frameThread ? JSON.stringify({ ...JSON.parse(options.metadata), thread_id: options.frameThread }) : options.metadata;
      body.client_metadata = { "x-codex-turn-metadata": frame };
    } else headers["x-codex-turn-metadata"] = options.metadata;
  }
  const logCtx = options.logCtx ?? { model: "", provider: "" };
  const response = await handleResponses(new Request("http://localhost/v1/responses", {
    method: "POST", headers, body: JSON.stringify(body),
  }), cfg, logCtx, {
    ...callerOptions(caller, options.websocket === true),
    ...(options.websocket ? { inboundTransport: "websocket" } : {}),
  } as never);
  return { status: response.status, text: await response.text(), headers: response.headers };
}

async function routedTurn(cfg: OcxConfig, model = "gateway/routed-a", extra: Partial<SendOptions> = {}) {
  const turn = await send(cfg, { model, metadata: USER_TURN, ...extra });
  expect(turn.status).toBe(200);
  sent = [];
}

const compaction = (cfg: OcxConfig, extra: Partial<SendOptions> = {}) =>
  send(cfg, { model: "gpt-5.3", metadata: PRE_TURN_COMPACTION, compaction: true, ...extra });

describe("hard lock: native compaction of a routed session (Responses HTTP)", () => {
  test("follows the thread's routed model on the routed credential, without native ciphertext", async () => {
    const cfg = config();
    expect(getMainAccountHardLockStatus(cfg).state).toBe("blocked");
    await routedTurn(cfg);
    const result = await compaction(cfg);
    expect(result.status).toBe(200);
    expect(sent.map(s => [s.host, s.model])).toEqual([["gateway.example.test", "routed-a"]]);
    expect(sent[0]!.auth).toBe("Bearer fixture-gateway-key");
    expect(JSON.stringify(sent[0]!.body)).not.toContain("gAAAAABm_native_ciphertext");
  });

  test("without a routed record keeps the usage_limit_reached refusal Codex retries on its current model", async () => {
    const result = await compaction(config());
    expect(result.status).toBe(429);
    expect(result.text).toContain("usage_limit_reached");
    expect(sent).toEqual([]);
  });

  test("a configured lock fallback does not stand in for missing provenance", async () => {
    const cfg = config({ codexMainAccountHardLockFallback: { model: "rescue/rescue-model" } } as Partial<OcxConfig>);
    expect((await compaction(cfg)).status).toBe(429);
    expect(sent).toEqual([]);
  });

  test("another principal's routed record proves nothing for this principal", async () => {
    const cfg = config();
    await routedTurn(cfg);
    expect((await compaction(cfg, { caller: { principal: "principal-b" } })).status).toBe(429);
    expect(sent).toEqual([]);
  });

  test("concurrent threads each follow their own routed model", async () => {
    const cfg = config();
    await routedTurn(cfg, "gateway/routed-a", { thread: "thread-a" });
    await routedTurn(cfg, "other/routed-b", { thread: "thread-b" });
    expect((await compaction(cfg, { thread: "thread-b" })).status).toBe(200);
    expect((await compaction(cfg, { thread: "thread-a" })).status).toBe(200);
    expect(sent.map(s => [s.host, s.model])).toEqual([
      ["other.example.test", "routed-b"], ["gateway.example.test", "routed-a"],
    ]);
  });

  test("an explicit native user turn keeps the lock behavior, even after an earlier routed turn", async () => {
    const cfg = config({ codexMainAccountHardLockFallback: { model: "rescue/rescue-model" } } as Partial<OcxConfig>);
    await routedTurn(cfg);
    // The native user turn itself is served by the configured fallback rewrite (HL1-owned
    // behavior); what it records is the user's native selection, not the fallback destination.
    expect((await send(cfg, { model: "gpt-5.3", metadata: USER_TURN })).status).toBe(200);
    sent = [];
    expect((await compaction(cfg)).status).toBe(429);
    expect(sent).toEqual([]);
  });

  test("combo selections and turns without user provenance record nothing", async () => {
    const cfg = config({ combos: { mixed: { targets: [{ provider: "openai", model: "gpt-5.3" }, { provider: "gateway", model: "routed-a" }] } } } as Partial<OcxConfig>);
    await send(cfg, { model: "combo/mixed", metadata: USER_TURN, thread: "thread-combo" });
    await send(cfg, { model: "gateway/routed-a", metadata: JSON.stringify({ request_kind: "turn" }), thread: "thread-helper" });
    await send(cfg, { model: "gateway/routed-a", thread: "thread-legacy" });
    sent = [];
    for (const thread of ["thread-combo", "thread-helper", "thread-legacy"]) {
      expect((await compaction(cfg, { thread })).status).toBe(429);
    }
    expect(sent).toEqual([]);
  });

  test("malformed compaction metadata is not proof", async () => {
    const cfg = config();
    await routedTurn(cfg);
    expect((await compaction(cfg, { metadata: "{not json" })).status).toBe(429);
    expect(sent).toEqual([]);
  });

  test("an open lock leaves the native compaction on its native route", async () => {
    const cfg = config();
    await routedTurn(cfg);
    observeMainPercent(10);
    await compaction(cfg);
    expect(sent.some(s => s.host === "gateway.example.test")).toBe(false);
  });

  test("an unresolvable proven target uses the configured fallback; a policy refusal is returned as is", async () => {
    await routedTurn(config());
    // gateway is removed: the recorded selector now only reaches the default provider.
    const withoutGateway = config({ defaultProvider: "rescue", codexMainAccountHardLockFallback: { model: "rescue/rescue-model" } } as Partial<OcxConfig>);
    delete (withoutGateway.providers as Record<string, unknown>).gateway;
    expect((await compaction(withoutGateway)).status).toBe(200);
    expect(sent.map(s => [s.host, s.model])).toEqual([["rescue.example.test", "rescue-model"]]);

    sent = [];
    await routedTurn(config(), "gateway/routed-a", { thread: "thread-policy" });
    const refused = await compaction(config({ fallback: { provider: false } } as Partial<OcxConfig>), { thread: "thread-policy" });
    expect(refused.status).toBe(429);
    expect(refused.headers.get("x-opencodex-fallback")).toBe("refused");
    expect(sent).toEqual([]);
  });

  test("a native compactionRouting destination follows the session and logs the conversation's own selector", async () => {
    const cfg = config({ compactionRouting: { model: "gpt-5.4", triggers: ["auto"] } } as Partial<OcxConfig>);
    await routedTurn(cfg);
    const logCtx: RequestLogContext = { model: "", provider: "" };
    const result = await send(cfg, { model: "gateway/routed-a", metadata: PRE_TURN_COMPACTION, compaction: true, logCtx });
    expect(result.status).toBe(200);
    expect(sent.map(s => [s.host, s.model])).toEqual([["gateway.example.test", "routed-a"]]);
    expect(logCtx.requestedModel).toBe("gateway/routed-a");
  });

  test("the session decision runs before the lane's bare-model combo recall", async () => {
    const cfg = config({ combos: { prior: { targets: [{ provider: "other", model: "prior-model" }] } } } as Partial<OcxConfig>);
    await routedTurn(cfg);
    const lane = sessionLaneIdFromRequest(new Headers({ session_id: "side-session", "thread-id": "thread-a" }));
    rememberComboForLane(lane, "prior", { provider: "other", model: "prior-model" }, "gpt-5.3", captureConfigGeneration());
    expect((await compaction(cfg)).status).toBe(200);
    expect(sent.map(s => [s.host, s.model])).toEqual([["gateway.example.test", "routed-a"]]);
  });

  test("a shadow intercept that matches the request keeps its operator destination", async () => {
    const cfg = config({ shadowCallIntercept: { enabled: true, model: "other/helper-model", sourceModels: ["gpt-5.3"] } } as Partial<OcxConfig>);
    await routedTurn(cfg);
    await compaction(cfg);
    expect(sent.some(s => s.model === "routed-a")).toBe(false);
  });
});

describe("hard lock: native compaction of a routed session (WebSocket frames)", () => {
  test("per-frame metadata proves the session for a principal", async () => {
    const cfg = config();
    await routedTurn(cfg, "gateway/routed-a", { websocket: true });
    expect((await compaction(cfg, { websocket: true })).status).toBe(200);
    expect(sent.map(s => [s.host, s.model])).toEqual([["gateway.example.test", "routed-a"]]);
  });

  test("a frame naming another thread than its connection is not captured", async () => {
    const cfg = config();
    await routedTurn(cfg, "gateway/routed-a", { websocket: true });
    expect((await compaction(cfg, { websocket: true, frameThread: "thread-forked" })).status).toBe(429);
    expect(sent).toEqual([]);
  });

  test("an unidentified loopback socket is scoped to its own connection scope", async () => {
    const cfg = config();
    await routedTurn(cfg, "gateway/routed-a", { websocket: true, caller: { loopbackScope: "local-scope-1" } });
    expect((await compaction(cfg, { websocket: true, caller: { loopbackScope: "local-scope-2" } })).status).toBe(429);
    expect((await compaction(cfg, { websocket: true, caller: { loopbackScope: "local-scope-1" } })).status).toBe(200);
    expect(sent.map(s => s.model)).toEqual(["routed-a"]);
  });
});

describe("hard lock: session provenance transitions (review follow-ups)", () => {
  test("applies the routed-name budget in UTF-8 bytes and preserves capture order", () => {
    const cfg = config();
    const turn = (seq: number) => ({ ownKey: "fixture-session", seq, writer: true });
    const prefix = "gateway/";
    const label = prefix + "é".repeat((HARD_LOCK_PROVENANCE_MAX_SELECTOR_BYTES - prefix.length) / 2);
    recordSessionSelection(turn(1), cfg, label, 1);
    expect(sessionSelectionFor(turn(1), cfg, "own", 1)).toEqual({ kind: "routed", selector: label });
    recordSessionSelection(turn(3), cfg, label + "é", 3);
    recordSessionSelection(turn(2), cfg, "gateway/model", 4);
    expect(sessionSelectionFor(turn(3), cfg, "own", 4)).toEqual({ kind: "none" });
    recordSessionSelection(turn(4), cfg, "gateway/model", 5);
    expect(sessionSelectionFor(turn(4), cfg, "own", 5)).toEqual({ kind: "routed", selector: "gateway/model" });
  });

  for (const websocket of [false, true]) {
    test("a later combo selection replaces the earlier routed proof" + (websocket ? " (WebSocket)" : ""), async () => {
      const cfg = config({ combos: { mixed: { targets: [{ provider: "openai", model: "gpt-5.3" }, { provider: "gateway", model: "routed-a" }] } } } as Partial<OcxConfig>);
      await routedTurn(cfg, "gateway/routed-a", { websocket });
      await send(cfg, { model: "combo/mixed", metadata: USER_TURN, websocket });
      sent = [];
      expect((await compaction(cfg, { websocket })).status).toBe(429);
      expect(sent).toEqual([]);
    });

    test("a spawned child's compaction does not overwrite the child's routed selection" + (websocket ? " (WebSocket)" : ""), async () => {
      const cfg = config();
      const child = { thread: "child-thread", headers: { "x-openai-subagent": "collab_spawn", "x-codex-parent-thread-id": "thread-a" } };
      await routedTurn(cfg, "gateway/routed-a", { ...child, websocket, metadata: JSON.stringify({ request_kind: "turn", thread_source: "subagent" }) });
      expect((await compaction(cfg, { ...child, websocket })).status).toBe(200);
      expect((await compaction(cfg, { ...child, websocket })).status).toBe(200);
      expect(sent.map(s => s.model)).toEqual(["routed-a", "routed-a"]);
    });

    test("a shadow match on the original selector wins over a native compactionRouting rewrite" + (websocket ? " (WebSocket)" : ""), async () => {
      const cfg = config({
        compactionRouting: { model: "gpt-5.4", triggers: ["auto"] },
        shadowCallIntercept: { enabled: true, model: "other/helper-model", sourceModels: ["gpt-5.3"] },
      } as Partial<OcxConfig>);
      await routedTurn(cfg, "gateway/routed-a", { websocket });
      await compaction(cfg, { websocket });
      expect(sent.some(s => s.model === "routed-a")).toBe(false);
    });
  }

  test("a removed routed provider with a native default provider uses the fallback, or keeps the refusal", async () => {
    await routedTurn(config());
    const withFallback = config({ defaultProvider: "openai", codexMainAccountHardLockFallback: { model: "rescue/rescue-model" } } as Partial<OcxConfig>);
    delete (withFallback.providers as Record<string, unknown>).gateway;
    expect((await compaction(withFallback)).status).toBe(200);
    expect(sent.map(s => [s.host, s.model])).toEqual([["rescue.example.test", "rescue-model"]]);

    sent = [];
    const withoutFallback = config({ defaultProvider: "openai" } as Partial<OcxConfig>);
    delete (withoutFallback.providers as Record<string, unknown>).gateway;
    expect((await compaction(withoutFallback)).status).toBe(429);
    expect(sent).toEqual([]);
  });
});

describe("hard lock: denied destinations and compaction writers (review round 2)", () => {
  const denied = () => config({ deniedModels: ["gateway/routed-a"], codexMainAccountHardLockFallback: { model: "rescue/rescue-model" } } as Partial<OcxConfig>);

  for (const websocket of [false, true]) {
    test("a proven destination denied afterwards fails closed without the fallback" + (websocket ? " (WebSocket)" : ""), async () => {
      await routedTurn(config(), "gateway/routed-a", { websocket });
      expect((await compaction(denied(), { websocket })).status).toBe(429);
      expect(sent).toEqual([]);
    });

    test("a compaction input labeled as a user turn is a compaction and keeps the routed proof" + (websocket ? " (WebSocket)" : ""), async () => {
      const cfg = config();
      await routedTurn(cfg, "gateway/routed-a", { websocket });
      expect((await compaction(cfg, { websocket, metadata: USER_TURN })).status).toBe(200);
      expect((await compaction(cfg, { websocket })).status).toBe(200);
      expect(sent.map(s => s.model)).toEqual(["routed-a", "routed-a"]);
    });
  }

  test("/responses/compact fails closed on a denied proven destination", async () => {
    await routedTurn(config());
    const response = await handleResponsesCompact(new Request("http://localhost/v1/responses/compact", {
      method: "POST",
      headers: { "content-type": "application/json", session_id: "side-session", "thread-id": "thread-a" },
      body: JSON.stringify({ model: "gpt-5.3", input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] }] }),
    }), denied(), { model: "", provider: "" }, undefined,
    { kind: "configured", keyId: "principal-a", source: "dedicated", contextPrincipalId: "principal-a" } as never);
    await response.text();
    expect(sent.some(s => s.host === "rescue.example.test" || s.host === "gateway.example.test")).toBe(false);
  });
});

describe("hard lock: /responses/compact of a routed session", () => {
  test("follows the thread's routed model", async () => {
    const cfg = config();
    await routedTurn(cfg);
    const response = await handleResponsesCompact(new Request("http://localhost/v1/responses/compact", {
      method: "POST",
      headers: { "content-type": "application/json", session_id: "side-session", "thread-id": "thread-a" },
      body: JSON.stringify({ model: "gpt-5.3", input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] }] }),
    }), cfg, { model: "", provider: "" }, undefined,
    { kind: "configured", keyId: "principal-a", source: "dedicated", contextPrincipalId: "principal-a" } as never);
    await response.text();
    expect(sent.some(s => s.host === "gateway.example.test" && s.model === "routed-a")).toBe(true);
    expect(sent.some(s => s.host === "chatgpt.com")).toBe(false);
  });
});
