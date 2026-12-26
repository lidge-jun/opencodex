/** Commit 3: Claude headerless 429 sibling detour + excludedAccountIds across dispatch, continuation, sidecar, and native Messages. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireOwnedSpendHome } from "../../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../../helpers/remove-tree";
import {
  bindAnthropicSessionAffinity,
  clearAnthropicAccountPoolState,
  forgetAnthropicFailoverQuorum,
  getAnthropicAccountHealthSnapshot,
  resolveAnthropicAccountForSession,
} from "../../../src/oauth/anthropic-routing";
import { anthropicRatePauseUntil } from "../../../src/oauth/anthropic-rate-limit-policy";
import { clearGenericFailoverHealth } from "../../../src/oauth/generic-account-failover";
import { getAccountSet, saveCredential, setActiveAccount } from "../../../src/oauth/store";
import { clearAccountQuotaCache, resetProviderQuotaReconcileStateForTests } from "../../../src/providers/quota";
import { clearResponseStateForTests } from "../../../src/responses/state";
import { handleResponses } from "../../../src/server/responses";
import { handleClaudeMessages } from "../../../src/server/claude-messages";
import type { RequestLogContext } from "../../../src/server/request-log";
import type { OcxConfig, OcxProviderConfig } from "../../../src/types";

const originalHome = process.env.OPENCODEX_HOME;
let home: string;
let releaseSpendHome: (() => void) | undefined;
let sent: { authorization: string | null; body: Record<string, unknown> }[];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocx-anthropic-headerless-detour-"));
  process.env.OPENCODEX_HOME = home;
  sent = [];
  clearAnthropicAccountPoolState();
  forgetAnthropicFailoverQuorum();
  clearGenericFailoverHealth();
  clearAccountQuotaCache();
  resetProviderQuotaReconcileStateForTests();
  clearResponseStateForTests();
  releaseSpendHome = acquireOwnedSpendHome();
});

afterEach(() => {
  releaseSpendHome?.();
  releaseSpendHome = undefined;
  clearAccountQuotaCache();
  clearAnthropicAccountPoolState();
  forgetAnthropicFailoverQuorum();
  clearGenericFailoverHealth();
  resetProviderQuotaReconcileStateForTests();
  clearResponseStateForTests();
  if (originalHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = originalHome;
  if (home) removeTreeWithRetry(home);
});

function credential(index: number) {
  return {
    access: `synthetic-headerless-access-${index}`,
    refresh: `synthetic-headerless-refresh-${index}`,
    expires: Date.now() + 3_600_000,
    accountId: `synthetic-headerless-account-${index}`,
  };
}

async function seed(count = 3): Promise<string[]> {
  for (let index = 0; index < count; index++) {
    await saveCredential("anthropic", credential(index));
  }
  const ids = getAccountSet("anthropic")!.accounts.map(account => account.id);
  await setActiveAccount("anthropic", ids[0]!);
  return ids;
}

function headerless429(): Response {
  return Response.json(
    { type: "error", error: { type: "rate_limit_error", message: "Rate limited without headers" } },
    { status: 429 },
  );
}

function answer(stream: boolean, text = "Rescued by sibling."): Response {
  const usage = { input_tokens: 8, output_tokens: 6 };
  const message = {
    id: "msg_synthetic", type: "message", role: "assistant", model: "claude-sonnet-4-5",
    content: [{ type: "text", text }], stop_reason: "end_turn", usage,
  };
  if (!stream) return Response.json(message);
  const frames = [
    { type: "message_start", message: { ...message, content: [], stop_reason: null } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage },
    { type: "message_stop" },
  ];
  return new Response(frames.map(f => `event: ${f.type}\ndata: ${JSON.stringify(f)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

function configFor(reply: (body: Record<string, unknown>, auth: string | null) => Response | Promise<Response>): OcxConfig {
  const provider: OcxProviderConfig & { fetch: typeof fetch } = {
    adapter: "anthropic",
    baseUrl: "https://anthropic-headerless.test",
    authMode: "oauth",
    models: ["claude-sonnet-4-5"],
    fetch: (async (_input, init) => {
      const auth = new Headers(init?.headers).get("authorization");
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sent.push({ authorization: auth, body });
      return reply(body, auth);
    }) as typeof fetch,
  };
  return {
    port: 0,
    defaultProvider: "anthropic",
    anthropicAccountPool: { enabled: true, strategy: "round-robin" },
    providers: { anthropic: provider },
  };
}

function postResponses(config: OcxConfig, body: Record<string, unknown> = {}, sessionId = "headerless-session", log: RequestLogContext = {}) {
  return handleResponses(new Request("http://localhost/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json", "session-id": sessionId },
    body: JSON.stringify({ model: "anthropic/claude-sonnet-4-5", input: "Answer briefly", stream: false, ...body }),
  }), config, log);
}

test.each(["main", "continuation", "search", "image", "native Messages"] as const)(
  "%s: headerless 429 retries once on A, then detours once to sibling B and preserves conversation affinity on A",
  async lane => {
    const [a, b, c] = await seed(3);
    const config = configFor((body, auth) => {
      if (lane === "continuation" && sent.length === 1) return answer(body.stream === true, "");
      if (auth === `Bearer ${credential(0).access}`) return headerless429();
      return answer(body.stream === true, "Rescued by B");
    });
    if (lane === "continuation") config.emptyCompletionRetry = true;
    if (lane === "search") config.webSearchSidecar = { backend: "anthropic", enabled: true };
    if (lane === "image") {
      config.images = { bridgeEnabled: true };
      config.providers.xai = { adapter: "openai-chat", baseUrl: "https://api.x.ai/v1", authMode: "key", apiKey: "synthetic-key" };
    }
    if (lane === "native Messages") {
      config.protocols = { rollout: { managedMessagesNative: true, managedMessagesNativeOAuth: true } };
      config.providers.anthropic!.baseUrl = "https://api.anthropic.com";
    }
    bindAnthropicSessionAffinity("headerless-session", a!);

    const res = lane === "native Messages"
      ? await handleClaudeMessages(new Request("http://localhost/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
        body: JSON.stringify({
          model: "anthropic/claude-sonnet-4-5",
          max_tokens: 64,
          metadata: { user_id: "user_1_account__session_headerless-session" },
          messages: [{ role: "user", content: "Answer briefly" }],
        }),
      }), config, {})
      : await postResponses(config,
        lane === "search" ? { tools: [{ type: "web_search" }], stream: true }
        : lane === "image" ? { tools: [{ type: "image_generation" }], stream: true }
        : {});

    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("Rescued by B");

    const auths = sent.map(r => r.authorization);
    // Main/search/image/native: A (initial), A (100ms retry), B (one sibling detour)
    // Continuation: A (empty), A (continuation 1), A (100ms retry), B (one sibling detour)
    const expectedLen = lane === "continuation" ? 4 : 3;
    expect(auths).toHaveLength(expectedLen);
    expect(auths[auths.length - 1]).not.toBe(`Bearer ${credential(0).access}`);
    expect(new Set(auths).size).toBe(2);

    // Neither A, B, nor C is cooled or paused.
    expect([a!, b!, c!].map(id => getAnthropicAccountHealthSnapshot(id))).toEqual([null, null, null]);
    expect([a!, b!, c!].map(id => anthropicRatePauseUntil(id))).toEqual([undefined, undefined, undefined]);

    // Conversation keeps its own account A!
    expect(resolveAnthropicAccountForSession("headerless-session", config).accountId).toBe(a!);
  },
);

test.each(["main", "continuation", "search", "native Messages"] as const)(
  "%s: headerless 429 stops after one sibling detour (never tries a 3rd account or returns to an already-tried account)",
  async lane => {
    const [a, b, c] = await seed(3);
    const config = configFor(body => {
      if (lane === "continuation" && sent.length === 1) return answer(body.stream === true, "");
      return headerless429();
    });
    if (lane === "continuation") config.emptyCompletionRetry = true;
    if (lane === "search") config.webSearchSidecar = { backend: "anthropic", enabled: true };
    if (lane === "native Messages") {
      config.protocols = { rollout: { managedMessagesNative: true, managedMessagesNativeOAuth: true } };
      config.providers.anthropic!.baseUrl = "https://api.anthropic.com";
    }

    const res = lane === "native Messages"
      ? await handleClaudeMessages(new Request("http://localhost/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
        body: JSON.stringify({ model: "anthropic/claude-sonnet-4-5", max_tokens: 64, messages: [{ role: "user", content: "hi" }] }),
      }), config, {})
      : await postResponses(config, lane === "search" ? { tools: [{ type: "web_search" }] } : {});

    await res.text();
    expect(res.status).toBe(lane === "continuation" ? 200 : 429);
    const expectedLen = lane === "continuation" ? 4 : 3;
    expect(sent).toHaveLength(expectedLen);
    // At most 2 distinct accounts (A and 1 sibling); never 3rd account C!
    expect(new Set(sent.map(r => r.authorization)).size).toBe(2);
    expect([a!, b!, c!].map(id => getAnthropicAccountHealthSnapshot(id))).toEqual([null, null, null]);
    if (lane === "main") expect(res.headers.get("retry-after")).toBeNull();
  },
);

test.each(["main", "continuation", "search"] as const)(
  "%s: excludedAccountIds prevents returning to an already-tried account even after its short pause expires",
  async lane => {
    await seed(2);
    // Account 0 returns transient Retry-After: 0.01 (10ms) -> 10ms retry -> still 429 -> detours to Account 1.
    // While Account 1 is called, Account 0's 10ms pause expires. Account 1 then returns shared-quota 429.
    // Because Account 0 is in excludedAccountIds for this request, it MUST NOT bounce back to Account 0!
    const config = configFor(async (body, auth) => {
      if (lane === "continuation" && sent.length === 1) return answer(body.stream === true, "");
      if (auth === `Bearer ${credential(0).access}`) {
        return Response.json(
          { type: "error", error: { type: "rate_limit_error", message: "short transient" } },
          { status: 429, headers: { "retry-after": "0.01" } },
        );
      }
      await Bun.sleep(25);
      return Response.json(
        { type: "error", error: { type: "rate_limit_error", message: "shared quota spent" } },
        { status: 429, headers: { "anthropic-ratelimit-unified-5h-status": "rejected", "retry-after": "60" } },
      );
    });
    if (lane === "continuation") config.emptyCompletionRetry = true;
    if (lane === "search") config.webSearchSidecar = { backend: "anthropic", enabled: true };

    const res = await postResponses(config, lane === "search" ? { tools: [{ type: "web_search" }] } : {});
    await res.text();
    expect(res.status).toBe(lane === "continuation" ? 200 : 429);
    const auths = sent.map(r => r.authorization);
    // After moving to credential(1), it must NEVER bounce back to credential(0)!
    const firstB = auths.indexOf(`Bearer ${credential(1).access}`);
    expect(firstB).toBeGreaterThan(0);
    expect(auths.slice(firstB + 1)).not.toContain(`Bearer ${credential(0).access}`);
  },
);
