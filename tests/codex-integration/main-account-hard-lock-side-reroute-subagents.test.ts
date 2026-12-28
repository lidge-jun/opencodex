import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { handleResponses } from "../../src/server/responses";
import { captureMainQuotaWriter, clearMainAccountInfoCache, observeMainQuotaIdentity } from "../../src/codex/main-account-cache";
import { clearAccountQuota, setAccountQuotaFromParsed } from "../../src/codex/quota";
import { clearFallbackEventsForTests } from "../../src/routing/fallback-policy";
import { closeRequestHistoryIndex } from "../../src/routing/history/indexer";
import { resetHardLockSessionProvenanceForTests } from "../../src/server/responses/hard-lock-session-provenance";
import { hardLockRosterGuidance } from "../../src/server/responses/hard-lock-roster-guidance";
import { previewRouteModel } from "../../src/router";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { deleteAllScopedHealth, setScopedHealth } from "../../src/codex/routing/health-store";
import type { OcxConfig } from "../../src/types";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { createTempHome, type TempHome } from "../helpers/temp-home";

const originalFetch = globalThis.fetch;
let home: TempHome;
let releaseSpendHome: (() => void) | undefined;
let sent: Array<{ host: string; model: unknown; auth: string | null; body: string }>;

function observeMainPercent(weeklyPercent: number): void {
  const writer = captureMainQuotaWriter("side-subagents-locked-main");
  if (!writer) throw new Error("Fixture main identity was not observed");
  setAccountQuotaFromParsed("__main__", { weeklyPercent }, undefined, writer);
}

beforeEach(() => {
  sent = [];
  globalThis.fetch = (async (input, init) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const body = JSON.parse(typeof init?.body === "string" ? init.body : await request.text()) as Record<string, unknown>;
    sent.push({ host: new URL(request.url).hostname, model: body.model,
      auth: new Headers(init?.headers ?? request.headers).get("authorization"), body: JSON.stringify(body) });
    return Response.json({ id: "resp_side_subagent_fixture", status: "completed", model: String(body.model ?? ""),
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } });
  }) as typeof fetch;
  home = createTempHome("ocx-main-lock-side-subagents-");
  releaseSpendHome = acquireOwnedSpendHome();
  clearAccountQuota();
  clearMainAccountInfoCache();
  clearFallbackEventsForTests();
  resetHardLockSessionProvenanceForTests();
  observeMainQuotaIdentity("side-subagents-locked-main");
  observeMainPercent(100);
});

afterEach(() => {
  releaseSpendHome?.();
  releaseSpendHome = undefined;
  closeRequestHistoryIndex();
  clearAccountQuota();
  clearMainAccountInfoCache();
  clearFallbackEventsForTests();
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
    },
    codexAccounts: [],
    ...overrides,
  } as OcxConfig;
}

const meta = (value: Record<string, unknown>) => JSON.stringify(value);
const USER_TURN = meta({ request_kind: "turn", thread_source: "user" });

interface Send {
  thread: string;
  model: string;
  metadata?: string;
  headers?: Record<string, string>;
  principal?: string;
  websocket?: boolean;
}

async function send(cfg: OcxConfig, options: Send): Promise<number> {
  const principal = options.principal ?? "principal-a";
  const headers: Record<string, string> = { "content-type": "application/json", session_id: "side-session", "thread-id": options.thread, ...options.headers };
  const body: Record<string, unknown> = { model: options.model, stream: false,
    input: [
      { type: "reasoning", id: "rs_native", summary: [], encrypted_content: "gAAAAABm_native_ciphertext" },
      { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] },
    ] };
  if (options.metadata !== undefined) {
    if (options.websocket) body.client_metadata = { "x-codex-turn-metadata": options.metadata };
    else headers["x-codex-turn-metadata"] = options.metadata;
  }
  const admission = { kind: "configured", keyId: principal, source: "dedicated", contextPrincipalId: principal };
  const response = await handleResponses(new Request("http://localhost/v1/responses", {
    method: "POST", headers, body: JSON.stringify(body),
  }), cfg, { model: "", provider: "" }, {
    admission,
    ...(options.websocket ? { inboundTransport: "websocket", replayPrincipal: { clientPrincipalId: principal } } : {}),
  } as never);
  await response.text();
  return response.status;
}

async function routedParent(cfg: OcxConfig, websocket = false, thread = "thread-a"): Promise<void> {
  expect(await send(cfg, { thread, model: "gateway/routed-a", metadata: USER_TURN, websocket })).toBe(200);
  sent = [];
}

const GUARDIAN = { "x-openai-subagent": "guardian", "x-codex-parent-thread-id": "thread-a" };

describe("hard lock: auto-review and helpers of a routed session", () => {
  for (const websocket of [false, true]) {
    const label = websocket ? " (WebSocket)" : "";

    test("an auto-review request follows the parent thread's routed model" + label, async () => {
      const cfg = config();
      await routedParent(cfg, websocket);
      expect(await send(cfg, { thread: "review-1", model: "codex-auto-review", headers: GUARDIAN, websocket,
        metadata: meta({ request_kind: "turn", thread_source: "guardian_review" }) })).toBe(200);
      expect(sent.map(s => [s.host, s.model])).toEqual([["gateway.example.test", "routed-a"]]);
      expect(sent[0]!.auth).toBe("Bearer fixture-gateway-key");
      expect(sent[0]!.body).not.toContain("gAAAAABm_native_ciphertext");
    });

    test("a user-turn request on a connection that carries the auto-review header keeps its native choice" + label, async () => {
      const cfg = config();
      await routedParent(cfg, websocket);
      expect(await send(cfg, { thread: "review-1", model: "gpt-5.3", headers: GUARDIAN, websocket, metadata: USER_TURN })).toBe(429);
      expect(sent).toEqual([]);
    });

    test("a helper feature thread follows the thread that started it" + label, async () => {
      const cfg = config();
      await routedParent(cfg, websocket);
      expect(await send(cfg, { thread: "title-1", model: "gpt-5.3", headers: { "x-codex-parent-thread-id": "thread-a" }, websocket,
        metadata: meta({ request_kind: "turn", thread_source: "thread_title" }) })).toBe(200);
      expect(sent.map(s => s.model)).toEqual(["routed-a"]);
    });

    test("a review maintenance agent follows its parent" + label, async () => {
      const cfg = config();
      await routedParent(cfg, websocket);
      expect(await send(cfg, { thread: "review-agent", model: "gpt-5.3", websocket,
        headers: { "x-openai-subagent": "review", "x-codex-parent-thread-id": "thread-a" } })).toBe(200);
      expect(sent.map(s => s.model)).toEqual(["routed-a"]);
    });

    test("side chat, memory, missing and unknown metadata are not side markers" + label, async () => {
      const cfg = config();
      await routedParent(cfg, websocket);
      const parent = { "x-codex-parent-thread-id": "thread-a" };
      for (const metadata of [
        meta({ request_kind: "turn", thread_source: "tui_side_chat" }),
        meta({ request_kind: "turn", thread_source: "automation" }),
        meta({ request_kind: "turn", thread_source: "some_future_feature" }),
        meta({ request_kind: "memory" }),
        meta({ request_kind: "turn" }),
        "{not json",
        undefined,
      ]) {
        expect(await send(cfg, { thread: "helper-x", model: "gpt-5.3", headers: parent, websocket, ...(metadata !== undefined ? { metadata } : {}) })).toBe(429);
      }
      expect(sent).toEqual([]);
    });

    test("a native spawned child is never rewritten, even under a routed parent" + label, async () => {
      const cfg = config({ subagentModels: ["gpt-5.3"] } as Partial<OcxConfig>);
      await routedParent(cfg, websocket);
      expect(await send(cfg, { thread: "child-1", model: "gpt-5.3", websocket,
        headers: { "x-openai-subagent": "collab_spawn", "x-codex-parent-thread-id": "thread-a" },
        metadata: meta({ request_kind: "turn", thread_source: "subagent" }) })).toBe(429);
      expect(sent).toEqual([]);
    });

    test("a routed child's own record proves the session for its own auto-review" + label, async () => {
      const cfg = config();
      await routedParent(cfg, websocket);
      expect(await send(cfg, { thread: "child-2", model: "other/routed-b", websocket,
        headers: { "x-openai-subagent": "collab_spawn", "x-codex-parent-thread-id": "thread-a" },
        metadata: meta({ request_kind: "turn", thread_source: "subagent" }) })).toBe(200);
      sent = [];
      expect(await send(cfg, { thread: "review-of-child", model: "codex-auto-review", websocket,
        headers: { "x-openai-subagent": "guardian", "x-codex-parent-thread-id": "child-2" } })).toBe(200);
      expect(sent.map(s => [s.host, s.model])).toEqual([["other.example.test", "routed-b"]]);
    });
  }

  test("auto-review keeps the refusal under a native, foreign or missing parent", async () => {
    const cfg = config();
    expect(await send(cfg, { thread: "thread-native", model: "gpt-5.3", metadata: USER_TURN })).toBe(429);
    await routedParent(cfg);
    expect(await send(cfg, { thread: "r-native", model: "codex-auto-review", headers: { ...GUARDIAN, "x-codex-parent-thread-id": "thread-native" } })).toBe(429);
    expect(await send(cfg, { thread: "r-foreign", model: "codex-auto-review", headers: GUARDIAN, principal: "principal-b" })).toBe(429);
    expect(await send(cfg, { thread: "r-orphan", model: "codex-auto-review", headers: { "x-openai-subagent": "guardian" } })).toBe(429);
    expect(sent).toEqual([]);
  });

  test("a native user frame on the same connection keeps its own explicit selection", async () => {
    const cfg = config();
    await routedParent(cfg, true);
    expect(await send(cfg, { thread: "thread-a", model: "gpt-5.3", metadata: USER_TURN, websocket: true })).toBe(429);
    expect(sent).toEqual([]);
  });
});

describe("hard lock: subagent roster guidance", () => {
  const routed = previewRouteModel(config(), "gateway/routed-a");
  const native = previewRouteModel(config(), "gpt-5.3");
  const roster = { subagentModels: ["gpt-5.3", "gateway/routed-a"], subagentModelFallback: ["gpt-5.4", "other/routed-b"], injectionModel: "gpt-5.3" };

  test("a routed request's guidance leaves out native rows while the lock blocks", () => {
    expect(hardLockRosterGuidance(config(roster as Partial<OcxConfig>), routed)).toEqual({
      subagentModels: ["gateway/routed-a"], subagentModelFallback: ["other/routed-b"],
    });
  });

  test("a native row stays only while a Pool account can serve that model's quota scope", () => {
    saveCodexAccountCredential("pool-a", { accessToken: "access-pool-a", refreshToken: "refresh-pool-a",
      expiresAt: Date.now() + 60 * 60_000, chatgptAccountId: "acct-pool-a" });
    const withPool = config({ ...roster, codexAccounts: [{ id: "pool-a", email: "pool@example.test", isMain: false, plan: "pro" }] } as Partial<OcxConfig>);
    try {
      expect(hardLockRosterGuidance(withPool, routed).subagentModels).toEqual(["gpt-5.3", "gateway/routed-a"]);
      setScopedHealth("pool-a", "shared", { consecutiveFailures: 0, lastFailureStatus: 429, lastFailureAt: Date.now(),
        cooldownUntil: Date.now() + 60_000, cooldownSince: Date.now(), cooldownSource: "reset-derived", cooldownGeneration: 1 });
      expect(hardLockRosterGuidance(withPool, routed).subagentModels).toEqual(["gateway/routed-a"]);
    } finally {
      deleteAllScopedHealth("pool-a");
    }
  });

  test("a native row pinned to a non-main account stays, in Direct mode and under excluded Pool plans", () => {
    saveCodexAccountCredential("pool-b", { accessToken: "access-pool-b", refreshToken: "refresh-pool-b",
      expiresAt: Date.now() + 60 * 60_000, chatgptAccountId: "acct-pool-b" });
    const base = config({
      subagentModels: ["gpt-5.3", "work/gpt-5.3", "gateway/routed-a"],
      codexAccountNamespaces: { work: "pool-b" },
      codexAccounts: [{ id: "pool-b", email: "work@example.test", isMain: false, plan: "plus" }],
    } as Partial<OcxConfig>);
    const direct = { ...base, providers: { ...base.providers, openai: { ...base.providers.openai!, codexAccountMode: "direct" as const } } } as OcxConfig;
    expect(hardLockRosterGuidance(direct, routed).subagentModels).toEqual(["work/gpt-5.3", "gateway/routed-a"]);
    const excluded = { ...base, codexPool: { excludedPlans: ["plus"] } } as unknown as OcxConfig;
    expect(hardLockRosterGuidance(excluded, routed).subagentModels).toEqual(["work/gpt-5.3", "gateway/routed-a"]);
  });

  test("an open lock, a native request or a serving Pool keeps the configured roster", () => {
    const full = { injectionModel: "gpt-5.3", subagentModels: roster.subagentModels, subagentModelFallback: roster.subagentModelFallback };
    expect(hardLockRosterGuidance(config(roster as Partial<OcxConfig>), native)).toEqual(full);
    observeMainPercent(10);
    expect(hardLockRosterGuidance(config(roster as Partial<OcxConfig>), routed)).toEqual(full);
  });
});
