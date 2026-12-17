import { afterEach, describe, expect, test } from "bun:test";
import { loginChatGPTDevice } from "../../src/oauth/chatgpt-device";
import { OrcaRouterOAuthFlow } from "../../src/oauth/orcarouter";
import {
  discoverAntigravityProject,
  refreshAntigravityToken,
  validateAntigravityImportCredential,
} from "../../src/oauth/google-antigravity";

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

function unreadStreamResponse(status: number, onCancel: () => void | Promise<void>): Response {
  const bytes = new TextEncoder().encode(`{"error":"status-${status}"}`);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
    },
    cancel() {
      return onCancel();
    },
  });
  return new Response(body, { status, headers: { "Content-Type": "application/json" } });
}

describe("OAuth non-2xx and pending response body cancellation", () => {
  test("a rejected cancellation never replaces the provider's status error", async () => {
    let cancelled = 0;
    globalThis.fetch = (async () => unreadStreamResponse(503, async () => {
      cancelled += 1;
      throw new Error("synthetic cancellation rejection");
    })) as typeof fetch;
    await expect(loginChatGPTDevice({})).rejects.toThrow(/HTTP 503/);
    expect(cancelled).toBe(1);
  });

  test("chatgpt-device cancels unread bodies on usercode 500, poll 404 pending, poll 500, and token exchange 500", async () => {
    let cancelled = 0;

    // 1. requestUserCode 500
    globalThis.fetch = (async () => unreadStreamResponse(500, () => { cancelled += 1; })) as typeof fetch;
    await expect(loginChatGPTDevice({})).rejects.toThrow(/HTTP 500/);

    // 2. poll 404 pending (short normalized interval) followed by 500 terminal
    let pollAttempts = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/usercode")) {
        return Response.json({ device_auth_id: "dev-1", user_code: "CODE-1111", interval: 0.001 });
      }
      if (url.includes("/deviceauth/token")) {
        pollAttempts += 1;
        return unreadStreamResponse(pollAttempts === 1 ? 404 : 500, () => { cancelled += 1; });
      }
      throw new Error(`unexpected fetch to ${url}`);
    }) as typeof fetch;
    await expect(loginChatGPTDevice({})).rejects.toThrow(/HTTP 500/);

    // 3. token exchange 500
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/usercode")) {
        return Response.json({ device_auth_id: "dev-2", user_code: "CODE-2222", interval: 0.001 });
      }
      if (url.includes("/deviceauth/token")) {
        return Response.json({ authorization_code: "auth-code", code_verifier: "verifier" });
      }
      return unreadStreamResponse(500, () => { cancelled += 1; });
    }) as typeof fetch;
    await expect(loginChatGPTDevice({})).rejects.toThrow(/HTTP 500/);

    await Promise.resolve();
    expect(cancelled).toBe(4);
  });

  test("orcarouter cancels unread error body on key exchange failure", async () => {
    let cancelled = 0;
    const flow = new OrcaRouterOAuthFlow({});
    await flow.generateAuthUrl("state-1", "http://127.0.0.1:51733/callback");

    globalThis.fetch = (async () => unreadStreamResponse(502, () => { cancelled += 1; })) as typeof fetch;
    await expect(flow.exchangeToken("code-1", "state-1", "http://127.0.0.1:51733/callback"))
      .rejects.toThrow("OrcaRouter key exchange failed with HTTP 502");

    await Promise.resolve();
    expect(cancelled).toBe(1);
  });

  test("google-antigravity cancels unread bodies across postToken, loadCodeAssist, onboardUser, and userinfo", async () => {
    let cancelled = 0;

    // 1. postToken non-2xx
    globalThis.fetch = (async () => unreadStreamResponse(500, () => { cancelled += 1; })) as typeof fetch;
    await expect(refreshAntigravityToken("synthetic-refresh")).rejects.toThrow("Antigravity token request failed: 500");

    // 2. loadCodeAssist 500 -> fallback onboardUser hard 400 (no retry sleep)
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes(":loadCodeAssist")) return unreadStreamResponse(500, () => { cancelled += 1; });
      if (url.includes(":onboardUser")) return unreadStreamResponse(400, () => { cancelled += 1; });
      throw new Error(`unexpected fetch to ${url}`);
    }) as typeof fetch;
    expect(await discoverAntigravityProject("synthetic-access")).toBeUndefined();

    // 3. userinfo non-2xx during validateAntigravityImportCredential
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("oauth2.googleapis.com/token")) {
        return Response.json({ access_token: "synthetic-access", expires_in: 3600 });
      }
      if (url.includes(":loadCodeAssist")) {
        return Response.json({ cloudaicompanionProject: "project-1" });
      }
      if (url.includes("/userinfo")) {
        return unreadStreamResponse(403, () => { cancelled += 1; });
      }
      throw new Error(`unexpected fetch to ${url}`);
    }) as typeof fetch;
    await expect(validateAntigravityImportCredential("synthetic-refresh"))
      .rejects.toThrow("Antigravity identity request failed: 403");

    await Promise.resolve();
    expect(cancelled).toBe(4);
  });
});
