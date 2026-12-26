/** Commit 4: Anthropic proven spent 5h/7d window may pass 6 accounts while keeping the 18-send ceiling and shared constant intact. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireOwnedSpendHome } from "../../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../../helpers/remove-tree";
import {
  clearAnthropicAccountPoolState,
  forgetAnthropicFailoverQuorum,
} from "../../../src/oauth/anthropic-routing";
import {
  ANTHROPIC_PROVEN_SPENT_WINDOW_MAX_ACCOUNTS,
  hasExplicitAnthropicWindowRejection,
} from "../../../src/oauth/anthropic-rate-limit-policy";
import {
  clearGenericFailoverHealth,
  GENERIC_OAUTH_MAX_ACCOUNTS_PER_REQUEST,
} from "../../../src/oauth/generic-account-failover";
import { getAccountSet, saveCredential, setActiveAccount } from "../../../src/oauth/store";
import { clearAccountQuotaCache, resetProviderQuotaReconcileStateForTests } from "../../../src/providers/quota";
import { clearResponseStateForTests } from "../../../src/responses/state";
import { handleResponses } from "../../../src/server/responses";
import { handleClaudeMessages } from "../../../src/server/claude-messages";
import type { OcxConfig, OcxProviderConfig } from "../../../src/types";

const originalHome = process.env.OPENCODEX_HOME;
let home: string;
let releaseSpendHome: (() => void) | undefined;
let sent: { authorization: string | null }[];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocx-anthropic-pass-six-"));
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

async function seed(count: number): Promise<string[]> {
  for (let index = 0; index < count; index++) {
    await saveCredential("anthropic", {
      access: `synthetic-pass6-access-${index}`,
      refresh: `synthetic-pass6-refresh-${index}`,
      expires: Date.now() + 3_600_000,
      accountId: `synthetic-pass6-account-${index}`,
    });
  }
  const ids = getAccountSet("anthropic")!.accounts.map(account => account.id);
  await setActiveAccount("anthropic", ids[0]!);
  return ids;
}

function answer(stream: boolean, text = "Reached healthy account."): Response {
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

function configFor(reply: (body: Record<string, unknown>, auth: string | null, index: number) => Response): OcxConfig {
  const provider: OcxProviderConfig & { fetch: typeof fetch } = {
    adapter: "anthropic",
    baseUrl: "https://anthropic-pass6.test",
    authMode: "oauth",
    models: ["claude-sonnet-4-5"],
    fetch: (async (_input, init) => {
      const auth = new Headers(init?.headers).get("authorization");
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sent.push({ authorization: auth });
      return reply(body, auth, sent.length);
    }) as typeof fetch,
  };
  return {
    port: 0,
    defaultProvider: "anthropic",
    anthropicAccountPool: { enabled: true, strategy: "round-robin" },
    providers: { anthropic: provider },
  };
}

test("shared constant stays 6 and explicit window predicate requires 5h or 7d rejected", () => {
  expect(GENERIC_OAUTH_MAX_ACCOUNTS_PER_REQUEST).toBe(6);
  expect(ANTHROPIC_PROVEN_SPENT_WINDOW_MAX_ACCOUNTS).toBe(18);
  expect(hasExplicitAnthropicWindowRejection(new Headers({ "anthropic-ratelimit-unified-5h-status": "rejected" }))).toBe(true);
  expect(hasExplicitAnthropicWindowRejection(new Headers({ "anthropic-ratelimit-unified-7d-status": "rejected" }))).toBe(true);
  expect(hasExplicitAnthropicWindowRejection(new Headers({ "anthropic-ratelimit-unified-status": "rejected" }))).toBe(false);
  expect(hasExplicitAnthropicWindowRejection(new Headers({ "anthropic-ratelimit-unified-7d_oi-status": "rejected" }))).toBe(false);
  expect(hasExplicitAnthropicWindowRejection(new Headers({ "retry-after": "60" }))).toBe(false);
  expect(hasExplicitAnthropicWindowRejection(new Headers())).toBe(false);
});

test.each(["main", "search", "native Messages"] as const)(
  "%s: explicit 5h/7d window rejection passes 6 accounts and succeeds on account 8",
  async lane => {
    await seed(8);
    const config = configFor((body, _auth, index) => {
      if (index <= 7) {
        const windowHeader = index % 2 === 1 ? "anthropic-ratelimit-unified-5h-status" : "anthropic-ratelimit-unified-7d-status";
        return Response.json(
          { type: "error", error: { type: "rate_limit_error", message: "Window spent" } },
          { status: 429, headers: { [windowHeader]: "rejected", "retry-after": "60" } },
        );
      }
      return answer(body.stream === true);
    });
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
      : await handleResponses(new Request("http://localhost/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "anthropic/claude-sonnet-4-5",
          input: "hi",
          stream: lane === "search",
          ...(lane === "search" ? { tools: [{ type: "web_search" }] } : {}),
        }),
      }), config, { model: "", provider: "" });

    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Reached healthy account.");
    expect(sent).toHaveLength(8);
    expect(new Set(sent.map(s => s.authorization)).size).toBe(8);
  },
);

test.each(["aggregate-429", "entitlement-403", "revoked-401"] as const)(
  "non-proven-window refusal (%s) still stops at 6 accounts",
  async refusalKind => {
    await seed(8);
    const config = configFor((body, _auth, index) => {
      if (index <= 7) {
        if (refusalKind === "aggregate-429") {
          return Response.json(
            { type: "error", error: { type: "rate_limit_error", message: "Aggregate rejected" } },
            { status: 429, headers: { "anthropic-ratelimit-unified-status": "rejected", "retry-after": "60" } },
          );
        }
        if (refusalKind === "entitlement-403") {
          return Response.json(
            { type: "error", error: { type: "permission_error", message: "Your account does not have access to Claude Code" } },
            { status: 403 },
          );
        }
        return Response.json(
          { type: "error", error: { type: "authentication_error", message: "OAuth access token has been revoked." } },
          { status: 401 },
        );
      }
      return answer(body.stream === true);
    });

    const res = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "anthropic/claude-sonnet-4-5", input: "hi", stream: false }),
    }), config, { model: "", provider: "" });

    await res.text();
    expect(res.status).toBe(refusalKind === "aggregate-429" ? 429 : refusalKind === "entitlement-403" ? 403 : 401);
    expect(sent).toHaveLength(6);
  },
);

test("proven spent window still respects the 18-send physical ceiling on a 20-account pool", async () => {
  await seed(20);
  const config = configFor((body, _auth, index) => {
    if (index <= 19) {
      return Response.json(
        { type: "error", error: { type: "rate_limit_error", message: "5h window spent" } },
        { status: 429, headers: { "anthropic-ratelimit-unified-5h-status": "rejected", "retry-after": "60" } },
      );
    }
    return answer(body.stream === true);
  });

  const res = await handleResponses(new Request("http://localhost/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "anthropic/claude-sonnet-4-5", input: "hi", stream: false }),
  }), config, { model: "", provider: "" });

  await res.text();
  expect(res.status).toBe(429);
  expect(sent).toHaveLength(18);
});
