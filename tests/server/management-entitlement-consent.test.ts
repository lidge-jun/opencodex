import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, saveConfig } from "../../src/config";
import { handleManagementAPI } from "../../src/server/management-api";
import {
  createManagementSessionControl, initializeManagementAuthState, issueGuiSession, managementPrincipal,
  managementSessionIssuance, requireManagementAuth,
} from "../../src/server/management-auth";
import type { OcxConfig } from "../../src/types";
import { ManagementRequest } from "../helpers/management-auth";
import { removeTreeWithRetry } from "../helpers/remove-tree";

/**
 * Entitlement-spending routes through the real management dispatcher: the principal and
 * GUI-session issuance must reach the Codex and Grok consume gates. Every probe stops at
 * validation or the gate, so no credential is read and nothing is sent upstream.
 */
const previousHome = process.env.OPENCODEX_HOME;
const ORIGIN = "http://localhost:10100";
const USER_AGENT = "entitlement-consent-fixture";
let home = "";
let upstream: ReturnType<typeof spyOn>;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocx-entitlement-consent-"));
  process.env.OPENCODEX_HOME = home;
  saveConfig({ port: 10100, hostname: "127.0.0.1", defaultProvider: "mock",
    providers: { mock: { adapter: "openai-chat", baseUrl: "http://127.0.0.1:1/v1", apiKey: "k", allowPrivateNetwork: true, models: ["m"] } },
  } as OcxConfig);
  upstream = spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected upstream fetch"));
});

afterEach(() => {
  upstream.mockRestore();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

type State = ReturnType<typeof initializeManagementAuthState>;
type Caller = { state: State; headers: Record<string, string> };

function dashboard(config: OcxConfig): Caller {
  const state = initializeManagementAuthState(config);
  const session = issueGuiSession(new ManagementRequest(ORIGIN + "/opencodex-session", {
    headers: { Host: new URL(ORIGIN).host, Origin: ORIGIN },
  }), config, state)!;
  expect(session.issuance).not.toBe("remembered-admin");
  return { state, headers: { "X-OpenCodex-API-Key": session.token, "X-OpenCodex-GUI-Origin": session.browserOrigin,
    "X-OpenCodex-CSRF-Token": session.csrfToken } };
}

function adminToken(config: OcxConfig): Caller {
  const state = initializeManagementAuthState(config);
  return { state, headers: { "X-OpenCodex-API-Key": state.token! } };
}

/** A remembered-admin dashboard session, freshly enrolled or resumed from its device cookie after a restart. */
async function remembered(config: OcxConfig, resumed: boolean): Promise<Caller> {
  let state = initializeManagementAuthState(config);
  const enroll = new ManagementRequest(ORIGIN + "/api/session/remember", {
    method: "POST", headers: { Origin: ORIGIN, "User-Agent": USER_AGENT, "X-OpenCodex-API-Key": state.token! },
  });
  const response = (await handleManagementAPI(enroll, new URL(enroll.url), config, {}, managementPrincipal(enroll, state, config)!,
    createManagementSessionControl(state), { trustedLoopback: true, guiSessionIssuance: managementSessionIssuance(enroll, state) }))!;
  expect(response.status).toBe(200);
  const enrolled = await response.json() as { session: ReturnType<typeof issueGuiSession>; device: { proof: string } };
  const cookie = response.headers.get("Set-Cookie")!.split(";")[0]!;
  let session = enrolled.session;
  if (resumed) {
    state = initializeManagementAuthState(config);
    session = issueGuiSession(new ManagementRequest(ORIGIN + "/opencodex-session", { headers: {
      Host: new URL(ORIGIN).host, Origin: ORIGIN, "User-Agent": USER_AGENT, Cookie: cookie,
      "X-OpenCodex-Device-Proof": enrolled.device.proof,
    } }), config, state);
  }
  expect(session?.issuance).toBe("remembered-admin");
  return { state, headers: { "User-Agent": USER_AGENT, Cookie: cookie, "X-OpenCodex-API-Key": session!.token,
    "X-OpenCodex-GUI-Origin": session!.browserOrigin, "X-OpenCodex-CSRF-Token": session!.csrfToken } };
}

async function dispatch(config: OcxConfig, caller: Caller, method: string, path: string, body?: unknown): Promise<Response> {
  const url = new URL(path, ORIGIN);
  const headers = new Headers({ Origin: ORIGIN, "content-type": "application/json", ...caller.headers });
  const req = new ManagementRequest(url, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  expect(requireManagementAuth(req, caller.state, config)).toBeNull();
  return (await handleManagementAPI(req, url, config, {}, managementPrincipal(req, caller.state, config)!, undefined, {
    trustedLoopback: true, guiSessionIssuance: managementSessionIssuance(req, caller.state),
  }))!;
}

const CONSUME = [
  ["/api/codex-auth/reset-credits/consume", {}, { error: "accountId required" }],
  ["/api/codex-auth/reset-credits/consume-selected", {}, { error: "accountId required" }],
  ["/api/codex-auth/reset-credits/consume-confirmed", {}, { error: "accountId required" }],
  ["/api/grok/reset-coupons/consume", { operationId: "not-a-uuid" }, { error: { code: "invalid_operation_id" } }],
] as const;

test.each(CONSUME)("POST %s refuses admin-token and remembered-admin callers; a dashboard session reaches validation", async (path, body, validation) => {
  const config = loadConfig();
  for (const caller of [adminToken(config), await remembered(config, false), await remembered(config, true)]) {
    const denied = await dispatch(config, caller, "POST", path, body);
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: { code: "session_required", message: "Spending a reset requires a dashboard session." } });
  }
  const human = await dispatch(config, dashboard(config), "POST", path, body);
  expect(human.status).toBe(400);
  expect(await human.json()).toMatchObject(validation);
  expect(upstream).not.toHaveBeenCalled();
});

test.each([
  ["/api/codex-auth/reset-credits", { error: "accountId required" }],
  ["/api/grok/reset-coupons", { error: { code: "no_account" } }],
] as const)("GET %s inspection stays open to admin-token and remembered-admin callers", async (path, handled) => {
  const config = loadConfig();
  for (const caller of [adminToken(config), await remembered(config, false), await remembered(config, true)]) {
    const response = await dispatch(config, caller, "GET", path);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject(handled);
  }
  expect(upstream).not.toHaveBeenCalled();
});
