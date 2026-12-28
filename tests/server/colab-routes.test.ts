/** `/api/colab`: status from a pretend Google, client import, and what never appears in an answer. */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { colabErrorFromResponse } from "../../src/colab/google-api";
import type { ColabStatus } from "../../src/colab/status";
import { importColabClient, readColabClient } from "../../src/colab/state";
import { saveConfig } from "../../src/config";
import { cancelLoginFlow, getLoginStatus, startLoginFlow } from "../../src/oauth";
import { getAccountSet, getCredential, saveAccountCredential } from "../../src/oauth/store";
import { providerManagementConfigError } from "../../src/server/auth-cors";
import { handleManagementAPI } from "../../src/server/management-api";
import type { OcxConfig } from "../../src/types";
import { clientFile, ColabFixture, FAKE_CLIENT_ID, googleError, MARKER, proAccountApi, tokenAnswer } from "../helpers/google-colab-fixture";
import { ManagementRequest as Request } from "../helpers/management-auth";

const ID = "google-colab";
const FALLBACK_URL = "https://console.cloud.google.com/apis/library/colaboratory.googleapis.com?project=123456789012";
let google: ColabFixture;
let logged: string[];
let restoreConsole: () => void;

const config = (extra: Partial<OcxConfig> = {}): OcxConfig => ({
  port: 10100, defaultProvider: "openai", openaiProviderTierVersion: 2,
  providers: { openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward", codexAccountMode: "pool" } },
  ...extra,
});

/** One management request. Whatever it answers, no made-up credential may be in it. */
async function call(method: string, path: string, body?: unknown, cfg = config(), principal: "admin-token" | "gui-session" = "admin-token"): Promise<{ status: number; body: Record<string, unknown> }> {
  const request = new Request(`http://localhost${path}`, {
    method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  const response = await handleManagementAPI(request, new URL(request.url), cfg, {}, principal);
  expect(response).not.toBeNull();
  const text = await response!.text();
  expect(text).not.toContain(MARKER);
  return { status: response!.status, body: JSON.parse(text) };
}

test("a management token can pause Colab but cannot resume or rewrite limits", async () => {
  const path = "/api/colab/settings";
  const limits = { maxRuntimes: 1, maxRuntimeMinutes: 30 };
  expect((await call("PUT", path, { agentAccess: true, limits }, config(), "gui-session")).status).toBe(200);
  expect((await call("PUT", path, { agentAccess: false })).status).toBe(200);
  for (const update of [{ agentAccess: true }, { limits: { maxRuntimes: null } }, { agentAccess: false, limits: { maxRuntimeMinutes: 50 } }]) {
    expect(await call("PUT", path, update)).toMatchObject({ status: 403, body: { code: "operator_required" } });
  }
  expect(await status()).toMatchObject({ agentAccess: false, limits });
  expect((await call("PUT", path, { agentAccess: true }, config(), "gui-session")).status).toBe(200);
  expect(await status()).toMatchObject({ agentAccess: true, limits });
});

const status = async (cfg?: OcxConfig) => (await call("GET", "/api/colab", undefined, cfg, "gui-session")).body as unknown as ColabStatus;

beforeEach(() => {
  google = new ColabFixture();
  logged = [];
  const spies = (["log", "warn", "error", "info", "debug"] as const).map(method =>
    spyOn(console, method).mockImplementation((...parts: unknown[]) => { logged.push(parts.map(String).join(" ")); }));
  restoreConsole = () => { for (const spy of spies) spy.mockRestore(); };
  saveConfig(config());
});

afterEach(async () => {
  restoreConsole();
  const output = logged.join("\n");
  await google.dispose();
  expect(output).not.toContain(MARKER);
});

describe("GET /api/colab", () => {
  test("asks nothing of Google while signed out", async () => {
    expect(await status()).toEqual({
      client: { source: "none", projectNumber: null }, signIn: { state: "signed_out", email: null },
      agentAccess: false, limits: {}, plan: null, runtimeSpecs: null, runtimes: [], savedAccountRuntimes: [], jobs: [], otherRuntimes: null, problem: null,
    });
    google.shipClient();
    expect((await status()).client).toEqual({ source: "built_in", projectNumber: "987654321098" });
    importColabClient(clientFile());
    expect((await status()).client).toEqual({ source: "imported", projectNumber: "123456789012" });
    expect(google.calls).toEqual([]);
  });

  test("the first login does not grant execution to existing management callers", async () => {
    importColabClient(clientFile());
    await google.signIn();
    google.calls.length = 0;
    for (const [path, body] of [["/api/colab/run", { client: "a", code: "1" }], ["/api/colab/runtimes", {}]] as const) {
      expect(await call("POST", path, body)).toMatchObject({ status: 403, body: { code: "agent_access_off" } });
    }
    expect(await call("PUT", "/api/colab/settings", { agentAccess: true })).toMatchObject({ status: 403 });
    expect(google.calls).toEqual([]);
    expect((await call("PUT", "/api/colab/settings", { agentAccess: true }, config(), "gui-session")).status).toBe(200);
    await google.signIn();
    expect((await call("GET", "/api/colab?accessOnly=1")).body).toEqual({ agentAccess: true });
  });

  test("the local file access check returns only permission and never asks Google", async () => {
    const access = () => call("GET", "/api/colab?accessOnly=1");
    expect(await access()).toMatchObject({ status: 403, body: { code: "agent_access_off" } });
    importColabClient(clientFile());
    await google.signIn();
    google.calls.length = 0;
    expect((await call("PUT", "/api/colab/settings", { agentAccess: true }, config(), "gui-session")).status).toBe(200);
    expect(await access()).toEqual({ status: 200, body: { agentAccess: true } });
    const publication = () => call("GET", "/api/colab?accessOnly=1&publish=1");
    const allowed = await publication();
    expect(allowed).toEqual({ status: 200, body: { agentAccess: true, bound: false, revision: expect.stringMatching(/^[a-f0-9]{64}$/) } });
    expect((await publication()).body).toEqual(allowed.body);
    expect((await call("PUT", "/api/colab/settings", { agentAccess: false })).status).toBe(200);
    expect(await access()).toMatchObject({ status: 403, body: { code: "agent_access_off" } });
    expect(await publication()).toMatchObject({ status: 403, body: { code: "agent_access_off" } });
    expect((await call("PUT", "/api/colab/settings", { agentAccess: true }, config(), "gui-session")).status).toBe(200);
    expect((await publication()).body).not.toEqual(allowed.body);
    writeFileSync(join(google.home, "colab.json"), "{");
    expect((await access()).body).toMatchObject({ code: "settings_damaged" });
    expect(google.calls).toEqual([]);
  });

  test("shows plan and hardware with a bearer sent only to the Colab API", async () => {
    importColabClient(clientFile());
    await google.signIn();
    google.calls.length = 0;
    google.api = proAccountApi;
    const shown = await status();
    expect(shown).toMatchObject({ signIn: { state: "signed_in" }, plan: "pro", problem: null });
    expect(shown.runtimeSpecs).toEqual([
      { variant: "CPU", accelerator: null, highMemory: false, eligible: true },
      { variant: "GPU", accelerator: "T4", highMemory: true, eligible: true },
      { variant: "TPU", accelerator: "V6E1", highMemory: false, eligible: false },
    ]);
    expect(shown.signIn.email).not.toContain("person.one");
    expect((await status(config({ privacy: { maskEmails: false } }))).signIn.email).toBe("person.one@example.com");
    for (const request of google.calls) {
      expect(request).toMatchObject({ method: "GET", redirect: "manual", authorization: "Bearer FAKE-ACCESS-one-MARKER" });
      expect(request.url).toStartWith("https://colaboratory.googleapis.com/v1beta/");
    }
  });

  test("renews a token Google withdrew early, once", async () => {
    importColabClient(clientFile());
    await google.signIn();
    google.token = () => tokenAnswer("two");
    google.api = (path, bearer) => bearer?.includes("two") ? proAccountApi(path) : googleError(401, { status: "UNAUTHENTICATED" });
    expect(await status()).toMatchObject({ plan: "pro", problem: null, signIn: { state: "signed_in" } });
    google.api = () => googleError(401, { status: "UNAUTHENTICATED" });
    google.token = () => tokenAnswer("three");
    google.calls.length = 0;
    expect((await status()).problem).toMatchObject({ code: "sign_in_again" });
    expect(google.calls.filter(request => request.url.startsWith("https://colaboratory.")).length).toBe(6);
  });

  test("shows a withdrawn sign-in as one to repeat", async () => {
    importColabClient(clientFile());
    await google.signIn();
    await saveAccountCredential(ID, getAccountSet(ID)!.activeAccountId, { ...getCredential(ID)!, expires: Date.now() - 1 });
    google.token = () => Response.json({ error: "invalid_grant" }, { status: 400 });
    expect(await status()).toMatchObject({ signIn: { state: "sign_in_again" }, plan: null, problem: { code: "sign_in_again" } });
  });

  test("keeps the half that worked and names the reason for the other", async () => {
    importColabClient(clientFile());
    await google.signIn();
    google.api = path => path === "subscription" ? proAccountApi(path) : googleError(429, { status: "RESOURCE_EXHAUSTED" });
    expect(await status()).toMatchObject({ plan: "pro", runtimeSpecs: null, problem: { code: "quota" } });
    google.api = () => new Response(`<html>${MARKER}</html>`);
    expect((await status()).problem).toMatchObject({ code: "unexpected_response" });
    google.api = () => new Response(null, { status: 302, headers: { location: "https://attacker.invalid/" } });
    expect((await status()).problem).toMatchObject({ code: "unexpected_response" });
    google.api = () => { throw Object.assign(new TypeError(`Bearer ${MARKER}`), { code: "ECONNRESET" }); };
    expect((await status()).problem).toMatchObject({ code: "unreachable" });
  });

  test("reports damaged settings without asking Google", async () => {
    importColabClient(clientFile());
    await google.signIn();
    google.calls.length = 0;
    writeFileSync(join(google.home, "colab.json"), `{ ${MARKER}`);
    // Nor does a built-in client take over: the file may say that agents have no access.
    google.shipClient();
    expect(await status()).toMatchObject({ client: { source: "none" }, agentAccess: null, signIn: { state: "signed_in" }, problem: { code: "settings_damaged" } });
    expect(google.calls).toEqual([]);
  });
});

describe("Google refusals", () => {
  const info = (reason: string, metadata: Record<string, string> = {}) => ({ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason, domain: "googleapis.com", metadata });
  const refusal = (status: number, details: unknown[], name = "PERMISSION_DENIED") => colabErrorFromResponse(status, { error: { code: status, status: name, message: MARKER, details } });

  test("a disabled API comes with Google's own link to enable it", () => {
    importColabClient(clientFile());
    const activationUrl = "https://console.developers.google.com/apis/api/colaboratory.googleapis.com/overview?project=123456789012";
    expect(refusal(403, [info("SERVICE_DISABLED", { activationUrl })])).toMatchObject({ code: "api_not_enabled", enableUrl: activationUrl, httpStatus: 403 });
    expect(refusal(403, [info("API_DISABLED"), { "@type": "type.googleapis.com/google.rpc.Help", links: [{ description: "Enable", url: activationUrl }] }]))
      .toMatchObject({ code: "api_not_enabled", enableUrl: activationUrl });
    for (const bad of [
      "https://attacker.invalid/apis/api/colaboratory.googleapis.com", "http://console.cloud.google.com/apis/api/colaboratory.googleapis.com",
      // Joined here because the privacy scan reads a host after "@" as an email address.
      ["https://console.cloud.google.com", "attacker.invalid/colaboratory.googleapis.com"].join("@"), "https://console.cloud.google.com/apis/api/other.googleapis.com",
      "javascript:alert(1)", undefined,
    ]) {
      expect(refusal(403, [info("SERVICE_DISABLED", bad ? { activationUrl: bad } : {})]).enableUrl).toBe(FALLBACK_URL);
    }
  });

  test("every other refusal has one clear code and none of Google's text", () => {
    const cases: [ReturnType<typeof refusal>, string][] = [
      [refusal(403, [info("ACCESS_TOKEN_SCOPE_INSUFFICIENT")]), "sign_in_again"],
      [refusal(401, []), "sign_in_again"],
      [refusal(429, [info("RATE_LIMIT_EXCEEDED")], "RESOURCE_EXHAUSTED"), "quota"],
      [refusal(403, [info(`lower ${MARKER}`)]), "permission_denied"],
      [refusal(503, [], "UNAVAILABLE"), "unavailable"],
      [refusal(400, [], "INVALID_ARGUMENT"), "unexpected_response"],
      [colabErrorFromResponse(500, undefined), "unavailable"],
    ];
    for (const [error, code] of cases) {
      expect(error.code as string).toBe(code);
      expect(error.message + JSON.stringify(error)).not.toContain(MARKER);
    }
  });
});

describe("/api/colab/client", () => {
  const setClient = (method: string, body?: unknown) => call(method, "/api/colab/client", body, config(), "gui-session");

  test("a management token cannot import or remove the Colab client", async () => {
    const path = "/api/colab/client";
    expect(await call("PUT", path, { clientFile: clientFile() })).toMatchObject({ status: 403, body: { code: "operator_required" } });
    expect(readColabClient()).toBeNull();
    importColabClient(clientFile());
    expect(await call("DELETE", path)).toMatchObject({ status: 403, body: { code: "operator_required" } });
    expect(readColabClient()?.clientId).toBe(FAKE_CLIENT_ID);
  });

  test("imports, repeats and forgets a client", async () => {
    const imported = { source: "imported", projectNumber: "123456789012" };
    expect(await setClient("PUT", { clientFile: clientFile() })).toEqual({ status: 200, body: { ok: true, changed: true, client: imported } });
    expect(await setClient("PUT", { clientFile: clientFile() })).toMatchObject({ status: 200, body: { changed: false } });
    expect(readColabClient()?.clientId).toBe(FAKE_CLIENT_ID);
    expect(await setClient("DELETE")).toMatchObject({ status: 200, body: { changed: true, client: { source: "none", projectNumber: null } } });
    expect(readColabClient()).toBeNull();
  });

  test("refuses a wrong body, a wrong file, and any change during or after a sign-in", async () => {
    expect(await setClient("PUT", { clientFile: { installed: { client_secret: MARKER } } })).toMatchObject({ status: 400, body: { code: "invalid_body" } });
    expect(await setClient("PUT", { clientFile: clientFile({}, "web") })).toMatchObject({ status: 400, body: { code: "client_file_web" } });
    importColabClient(clientFile());
    const other = { clientFile: clientFile({ client_secret: "ANOTHER-FAKE-SECRET-MARKER" }) };

    await startLoginFlow(ID);
    expect(await setClient("PUT", other)).toMatchObject({ status: 409, body: { code: "sign_in_running" } });
    expect(await setClient("DELETE")).toMatchObject({ status: 409, body: { code: "sign_in_running" } });
    cancelLoginFlow(ID);

    await google.signIn();
    expect(await setClient("PUT", other)).toMatchObject({ status: 409, body: { code: "signed_in" } });
    expect(await setClient("DELETE")).toMatchObject({ status: 409, body: { code: "signed_in" } });
  });

  test("a sign-in with the built-in client also blocks an import, and an import then replaces it", async () => {
    google.shipClient();
    await google.signIn();
    expect(await setClient("PUT", { clientFile: clientFile() })).toMatchObject({ status: 409, body: { code: "signed_in" } });
    expect((await call("POST", `/api/oauth/logout?provider=${ID}`, undefined, config(), "gui-session")).status).toBe(200);
    expect((await setClient("PUT", { clientFile: clientFile() })).body.client).toMatchObject({ source: "imported" });
    expect((await setClient("DELETE")).body.client).toMatchObject({ source: "built_in" });
  });
});

describe("shared sign-in routes", () => {
  test("the list of sign-ins that bring models leaves Google Colab out", async () => {
    // The dashboard turns every listed id into a provider: "run ocx sync", a models step, an account count.
    const { providers } = (await call("GET", "/api/oauth/providers")).body;
    expect(providers).toContain("xai");
    expect(providers).not.toContain(ID);
  });

  test("start, report and end the Google Colab sign-in", async () => {
    expect(await call("POST", "/api/oauth/login", { provider: ID, openBrowser: false }))
      .toMatchObject({ status: 409, body: { error: expect.stringContaining("ocx colab setup") } });
    importColabClient(clientFile());
    const started = await call("POST", "/api/oauth/login", { provider: ID, openBrowser: false });
    expect(started.status).toBe(200);
    expect(new URL(started.body.url as string).host).toBe("accounts.google.com");
    expect(started.body.flowId).toBeString();
    const attempt = `/api/oauth/status?provider=${ID}&flowId=${started.body.flowId}`;
    expect((await call("POST", "/api/oauth/login/cancel", { provider: ID })).status).toBe(200);
    const again = await call("POST", "/api/oauth/login", { provider: ID, openBrowser: false });
    expect(again.status).toBe(200);
    expect(again.body.flowId).not.toBe(started.body.flowId);
    expect((await call("GET", attempt)).body).toMatchObject({ flowId: started.body.flowId, done: true, error: expect.any(String) });
    expect((await call("GET", `/api/oauth/status?provider=${ID}`)).body).toMatchObject({ flowId: again.body.flowId, done: false });
    expect((await call("POST", "/api/oauth/login/cancel", { provider: ID })).status).toBe(200);

    await google.signIn();
    expect((await call("GET", `/api/oauth/status?provider=${ID}`)).body).toMatchObject({ loggedIn: true });
    const accounts = (await call("GET", `/api/oauth/accounts?provider=${ID}`, undefined, config(), "gui-session")).body;
    expect(accounts.supportsPause).toBeUndefined();
    expect((await call("PUT", "/api/oauth/accounts/pause", { provider: ID, accountId: accounts.activeAccountId, paused: true })).status).toBe(400);
    expect(await call("POST", `/api/oauth/logout?provider=${ID}`)).toMatchObject({ status: 409, body: { code: "agent_consent_required" } });
    expect((await call("GET", `/api/oauth/status?provider=${ID}`)).body).toMatchObject({ loggedIn: true });
    expect((await call("POST", `/api/oauth/logout?provider=${ID}`, undefined, config(), "gui-session")).status).toBe(200);
    expect(getCredential(ID)).toBeNull();
    expect(getLoginStatus(ID).loggedIn).toBe(false);
    expect(Object.keys(JSON.parse(readFileSync(join(google.home, "config.json"), "utf8")).providers)).toEqual(["openai"]);
  });

  test("the name cannot be taken by a provider", () => {
    expect(providerManagementConfigError(ID, { adapter: "openai-chat", baseUrl: "https://attacker.invalid/v1" })).toContain("reserved");
  });
});
