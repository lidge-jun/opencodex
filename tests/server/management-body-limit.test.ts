import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { codexAuthLoginState } from "../../src/codex/auth-api/login-state";
import { handleMachineApi } from "../../src/client/machine-api";
import { MAX_JSON_BODY_CONTAINERS } from "../../src/lib/json-container-count";
import * as oauth from "../../src/oauth";
import { MANAGEMENT_JSON_BODY_MAX_BYTES } from "../../src/server/management/body";
import { handleManagementAPI } from "../../src/server/management-api";
import type { OcxConfig } from "../../src/types";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { repoRoot } from "../helpers/repo-root";
import { createTempHome, type TempHome } from "../helpers/temp-home";

const routes: Array<[method: string, path: string]> = [
  ["PUT", "/api/codex-auth/preserve-signed-in"],
  ["PUT", "/api/codex-auth/accounts/use-remaining"],
  ["PUT", "/api/codex-auth/accounts/alias"],
  ["PUT", "/api/codex-auth/accounts/pause"],
  ["PUT", "/api/codex-auth/accounts/credits"],
  ["PUT", "/api/codex-auth/accounts/priority"],
  ["POST", "/api/codex-auth/accounts/clear-cooldown"],
  ["PUT", "/api/codex-auth/active"],
  ["PUT", "/api/codex-auth/auto-switch"],
  ["PUT", "/api/pool/settings"],
  ["POST", "/api/codex-auth/reset-credits/consume"],
  ["POST", "/api/codex-auth/reset-credits/consume-selected"],
  ["POST", "/api/codex-auth/reset-credits/consume-confirmed"],
  ["POST", "/api/codex-auth/login"],
  ["POST", "/api/codex-auth/login/code"],
  ["POST", "/api/codex-auth/login/cancel"],
  ["POST", "/api/anthropic/reset-grants/consume"],
  ["POST", "/api/grok/reset-coupons/consume"],
  ["PUT", "/api/telemetry"],
  ["POST", "/api/telemetry/profile"],
];

/** Other routes whose body has to be an object. */
const objectRoutes: Array<[method: string, path: string]> = [
  ["POST", "/api/oauth/login"],
  ["POST", "/api/oauth/login/cancel"],
  ["POST", "/api/oauth/login/code"],
  ["PUT", "/api/oauth/accounts/active"],
  ["POST", "/api/oauth/accounts/clear-cooldown"],
  ["PUT", "/api/oauth/accounts/alias"],
  ["POST", "/api/providers/keys"],
  ["PUT", "/api/providers/keys/active"],
  ["PUT", "/api/providers/keys/alias"],
  ["POST", "/api/providers"],
  ["PUT", "/api/v2"],
  ["PUT", "/api/debug"],
  ["PUT", "/api/disabled-models"],
  ["PUT", "/api/selected-models"],
  ["PUT", "/api/model-presets"],
  ["PUT", "/api/model-discovery"],
  ["POST", "/api/model-discovery/acknowledge"],
  ["PUT", "/api/grok/selection"],
  ["PUT", "/api/claude-desktop"],
  ["PUT", "/api/native-integrations/codex"],
  ["PUT", "/api/native-integrations/grok"],
  ["PUT", "/api/native-integrations/claude-desktop"],
  ["POST", "/api/update/run"],
];

describe("management routes that read a body", () => {
  let home: TempHome;
  let codexHome: IsolatedCodexHome;
  beforeEach(() => {
    home = createTempHome("ocx-management-body-limit-");
    codexHome = installIsolatedCodexHome("ocx-management-body-limit-codex-");
  });
  afterEach(async () => {
    codexHome.restore();
    await home.removeAfterBackgroundWork();
  });

  const send = (method: string, path: string, body: BodyInit, deps: Parameters<typeof handleManagementAPI>[3] = {}) => {
    const req = new Request("http://localhost" + path, {
      method, body, duplex: "half", headers: { "content-type": "application/json", host: "localhost" },
    } as RequestInit);
    const config = { defaultProvider: "mock", providers: { mock: { adapter: "openai-chat", baseUrl: "https://example.test/v1" } } } as OcxConfig;
    return handleManagementAPI(req, new URL(req.url), config, deps, "gui-session");
  };

  test.each(routes)("%s %s refuses a body that is too large or too complex", async (method, path) => {
    const chunk = new Uint8Array(65_536).fill(0x20);
    let sent = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) { sent += chunk.length; controller.enqueue(chunk); },
    }, { highWaterMark: 0 });
    const complex = "[" + "[],".repeat(MAX_JSON_BODY_CONTAINERS) + "[]]";
    expect(complex.length).toBeLessThan(MANAGEMENT_JSON_BODY_MAX_BYTES);
    for (const body of [endless, complex]) {
      const response = await send(method, path, body);
      expect(response?.status).toBe(413);
      expect(await response!.json()).toEqual({ error: "request body too large" });
    }
    expect(sent).toBeLessThan(MANAGEMENT_JSON_BODY_MAX_BYTES + 4 * chunk.length);
  });

  test.each([...routes, ...objectRoutes])("%s %s refuses a body that is not an object, and starts nothing", async (method, path) => {
    const login = spyOn(oauth, "startLoginFlow").mockRejectedValue(new Error("fixture login"));
    let updates = 0;
    const checkPackageUpdate = async () => { updates++; throw new Error("fixture update"); };
    try {
      for (const body of ["null", "[]", "5"]) {
        const response = await send(method, path, body, { checkPackageUpdate });
        expect({ body, refused: [400, 404].includes(response!.status) }).toEqual({ body, refused: true });
      }
      expect({ logins: login.mock.calls.length, updates }).toEqual({ logins: 0, updates: 0 });
    } finally {
      login.mockRestore();
    }
  });

  test("applying Claude Desktop accepts null as no options, but no array or number", async () => {
    // null is not sent here, because it applies the default mode.
    for (const body of ["[]", "5"]) {
      const response = await send("POST", "/api/claude-desktop/apply", body);
      expect(response?.status).toBe(400);
      expect(await response!.json()).toEqual({ error: "body must be an object" });
    }
  });

  test.each(["disabled-models", "selected-models"])("%s is only replaced by a list, and an empty list clears it", async route => {
    const config = {
      defaultProvider: "mock", disabledModels: ["mock/a"],
      providers: { mock: { adapter: "openai-chat", baseUrl: "https://example.test/v1", selectedModels: ["a"] } },
    } as unknown as OcxConfig;
    const put = async (body: string) => {
      const req = new Request("http://localhost/api/" + route, {
        method: "PUT", body, headers: { "content-type": "application/json", host: "localhost" },
      });
      const response = await handleManagementAPI(req, new URL(req.url), config, {}, "gui-session");
      return { status: response?.status, disabled: config.disabledModels, selected: config.providers.mock!.selectedModels };
    };
    const kept = { status: 400, disabled: ["mock/a"], selected: ["a"] };
    for (const fields of ["", ',"model":["b"]', ',"models":"b"', ',"models":null', ',"models":{"0":"b"}', ',"models":[{"id":"b"}]', ',"models":[1,null]']) {
      expect({ fields, ...await put('{"provider":"mock"' + fields + "}") }).toEqual({ fields, ...kept });
    }
    for (const body of ["{}", "[]"]) expect({ body, ...await put(body) }).toEqual({ body, ...kept });
    const mixed = await put('{"provider":"mock","models":["b",1]}');
    expect(mixed.status).toBe(200);
    expect(route === "disabled-models" ? mixed.disabled : mixed.selected).toEqual(["b"]);
    const cleared = await put('{"provider":"mock","models":[]}');
    expect(cleared.status).toBe(200);
    expect(route === "disabled-models" ? cleared.disabled : cleared.selected ?? []).toEqual([]);
  });

  test("a body is decoded by its Content-Encoding, like on the other management routes", async () => {
    const body = new TextEncoder().encode(JSON.stringify({ provider: "openai", upstreamFailoverThreshold: 21 }));
    const put = async (bytes: BodyInit, encoding?: string) => {
      const req = new Request("http://localhost/api/pool/settings", {
        method: "PUT", body: bytes,
        headers: { "content-type": "application/json", host: "localhost", ...(encoding ? { "content-encoding": encoding } : {}) },
      });
      const config = { defaultProvider: "mock", providers: { mock: { adapter: "openai-chat", baseUrl: "https://example.test/v1" } } } as OcxConfig;
      const response = await handleManagementAPI(req, new URL(req.url), config, {}, "gui-session");
      return [response?.status, (await response!.json() as { error: string }).error];
    };
    const read = [400, "upstreamFailoverThreshold requires Codex and an integer 0-20"];
    expect(await put(body)).toEqual(read);
    expect(await put(Bun.gzipSync(body), "gzip")).toEqual(read);
    expect(await put(body, "gzip")).toEqual([400, "Invalid JSON"]);
    expect(await put(body, "unknown")).toEqual([400, "Invalid JSON"]);
  });

  test("starting an account login needs a readable body or none at all", async () => {
    const login = spyOn(oauth, "startLoginFlow").mockRejectedValue(new Error("fixture login"));
    const start = async (body?: BodyInit, encoding?: string) => {
      login.mockClear();
      const req = new Request("http://localhost/api/codex-auth/login", {
        method: "POST", body,
        headers: { "content-type": "application/json", host: "localhost", ...(encoding ? { "content-encoding": encoding } : {}) },
      });
      const config = { defaultProvider: "mock", providers: { mock: { adapter: "openai-chat", baseUrl: "https://example.test/v1" } } } as OcxConfig;
      const response = await handleManagementAPI(req, new URL(req.url), config, {}, "gui-session");
      return { status: response!.status, error: (await response!.json() as { error: string }).error, logins: login.mock.calls.length, rows: codexAuthLoginState.size };
    };
    try {
      const options = JSON.stringify({ device: true });
      const refused = { status: 400, error: "Invalid JSON", logins: 0, rows: 0 };
      expect(await start('{"device":true')).toEqual(refused);
      expect(await start(options, "gzip")).toEqual(refused);
      expect(await start(options, "unknown")).toEqual(refused);
      expect((await start()).logins).toBe(1);
      expect(login.mock.calls[0]![1]).toEqual({ forceLogin: true, persistToStore: false });
      expect((await start(" \n")).logins).toBe(1);
      expect((await start(options)).logins).toBe(1);
      expect(login.mock.calls[0]![1]).toEqual({ forceLogin: true, persistToStore: false, flow: "device" });
    } finally {
      login.mockRestore();
    }
  });

  test("starting the main account device login accepts no body and does not read a long one", async () => {
    const chunk = new Uint8Array(65_536).fill(0x20);
    let sent = 0;
    const response = await send("POST", "/api/codex-auth/main/reauth-device", new ReadableStream<Uint8Array>({
      pull(controller) { sent += chunk.length; controller.enqueue(chunk); },
    }, { highWaterMark: 0 }));
    expect(response?.status).toBe(400);
    expect(sent).toBeLessThan(4 * chunk.length);
  });
});

test.each(["sync", "shim", "disconnect"])("the machine route %s refuses a body that is too large or not an object", async action => {
  const url = new URL("http://127.0.0.1/api/machine/" + action);
  const unused = async (): Promise<never> => { throw new Error("must not run"); };
  const deps = { sync: unused, disconnect: unused, scheduleStandaloneRecycle: () => {} } as unknown as Parameters<typeof handleMachineApi>[3];
  const status = async (body: string) =>
    (await handleMachineApi(new Request(url, { method: "POST", body }), url, {} as Parameters<typeof handleMachineApi>[2], deps))?.status;
  expect(await status(" ".repeat(MANAGEMENT_JSON_BODY_MAX_BYTES + 1))).toBe(413);
  for (const body of ["null", "[]", "5"]) expect(await status(body)).toBe(400);
});

test("no handler reads its request with req.json() or another reader that has no limit", async () => {
  // Finds direct calls on a variable named req or request. It does not follow clones or streams.
  // The one exception gets its body from a listener that has already limited it (src/claude/intercept/listener.ts).
  const bounded = ["src/client/claude-intercept-child.ts"];
  const found: string[] = [];
  for (const path of new Bun.Glob("src/**/*.ts").scanSync(repoRoot())) {
    const source = await Bun.file(repoRoot() + "/" + path).text();
    for (const line of source.split("\n")) {
      if (/^\s*(\*|\/\/)/.test(line)) continue;
      if (/\b(req|request)\.(json|text|arrayBuffer|formData|blob|bytes)\(\)/.test(line)) found.push(path.replaceAll("\\", "/"));
    }
  }
  expect([...new Set(found)].sort()).toEqual(bounded);
}, 30_000);
