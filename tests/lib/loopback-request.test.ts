import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { fetchGatewayModels } from "../../src/claude/gateway-cache";
import { handleAccessAudioCommand } from "../../src/cli/access-audio";
import { handleSelectedKeyTest } from "../../src/cli/access-data-plane";
import { apiJson } from "../../src/cli/account-api";
import { fetchClaudeCodeState } from "../../src/cli/claude";
import { handleDebugCommand } from "../../src/cli/debug";
import { readClientRuntimeStartedAt } from "../../src/cli/link-apply-restart";
import { withObserveStream } from "../../src/cli/observe-stream";
import { runtimeRequest } from "../../src/cli/runtime-api";
import { collectLinkConnectionGeneration } from "../../src/cli/status-link";
import { readHomeLinkStatus } from "../../src/cli/sync-link-status";
import { fetchHubReady } from "../../src/client/hub-client";
import { relayHubManagementRequest } from "../../src/client/hub-relay";
import { directIfLoopback } from "../../src/lib/loopback-request";
import * as liveness from "../../src/server/proxy-liveness";
import * as discovery from "../../src/server/runtime-discovery";
import type { OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { SERVER_BUDGET_MS } from "../helpers/test-budget";

const PROXY_KEYS = ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"];
const touched = [...PROXY_KEYS, "OPENCODEX_HOME", "OPENCODEX_ADMIN_AUTH_TOKEN"];
const saved = new Map<string, string | undefined>();
const received: string[] = [];
const proxied: string[] = [];
let local: ReturnType<typeof Bun.serve>;
let proxy: ReturnType<typeof Bun.serve>;
let home: string;
let origin: string;
let live: liveness.LiveProxy;

beforeAll(() => {
  local = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: req => {
    const { pathname } = new URL(req.url), keyed = req.headers.get("x-opencodex-api-key") === "fixture-key";
    received.push(pathname + (keyed ? " with the selected key" : ""));
    // The selected-key test sends its key only after a request without one was refused like this.
    const refused = pathname === "/v1/chat/completions" && !keyed;
    return refused ? Response.json({ error: { type: "authentication_error", code: "invalid_api_key", message: "opencodex API key required" } }, { status: 401 }) : Response.json({});
  } });
  proxy = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: req => { proxied.push(req.url); return Response.json({}); } });
  origin = local.url.origin;
  live = { hostname: "127.0.0.1", port: local.port!, pid: process.pid, source: "runtime" };
});
afterAll(async () => { await local.stop(true); await proxy.stop(true); });
beforeEach(() => {
  for (const key of touched) { saved.set(key, process.env[key]); delete process.env[key]; }
  home = mkdtempSync(join(tmpdir(), "ocx-loopback-request-"));
  process.env.OPENCODEX_HOME = home;
  process.env.OPENCODEX_ADMIN_AUTH_TOKEN = `ocx_admin_${"a".repeat(43)}`;
  for (const key of PROXY_KEYS.slice(0, 6)) process.env[key] = proxy.url.origin;
  received.length = proxied.length = 0;
});
afterEach(async () => {
  for (const key of touched) {
    const value = saved.get(key);
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  await removeTreeWithRetry(home);
});

const selectedKey = () => ({
  stdinImpl: Readable.from([Buffer.from("fixture-key")]), findLiveProxy: async () => live,
  readClientConnectionState: () => ({ kind: "disconnected" as const }),
});

/** Each caller uses its production transport; only what the two listeners received matters here. */
const callers: Array<[name: string, path: string, run: () => Promise<unknown>]> = [
  ["management request", "/api/settings", () => runtimeRequest("/api/settings", {}, { baseUrl: origin })],
  ["account request", "/api/accounts", () => apiJson({}, origin, "GET", "/api/accounts")],
  ["log stream", "/api/logs", () => withObserveStream({ findLiveProxy: async () => live },
    async stream => { await stream.get("/api/logs", new URLSearchParams()); })],
  ["link status", "/api/link/status", () => readHomeLinkStatus(undefined, { baseUrl: async () => origin })],
  ["client runtime start time", "/healthz", () => readClientRuntimeStartedAt(live)],
  ["link generation", "/readyz", () => collectLinkConnectionGeneration({ ...live, role: "client" })],
  ["Claude Code state", "/api/claude-code", () => fetchClaudeCodeState({ port: live.port } as OcxConfig, live.port)],
  ["Claude model list", "/v1/models", () => fetchGatewayModels(live.port)],
  ["Claude model list of a loopback target", "/v1/models with the selected key", () => fetchGatewayModels({ baseUrl: origin, admissionToken: "fixture-key" })],
  ["selected key test", "/v1/chat/completions with the selected key", () => handleSelectedKeyTest(["fixture-model", "--api-key-stdin", "--json"], selectedKey())],
  ["selected key transcription", "/v1/audio/transcriptions with the selected key", async () => {
    const file = join(home, "note.wav");
    await Bun.write(file, "RIFF");
    return await handleAccessAudioCommand(["transcribe", file, "--model", "whisper-1", "--api-key-stdin"], selectedKey());
  }],
  ["loopback Hub", "/readyz", () => fetchHubReady(origin)],
  ["loopback Hub relay", "/opencodex-session", () => relayHubManagementRequest(
    new Request(`${origin}/api/machine/hub-relay/opencodex-session`), "/opencodex-session", { managementUrl: origin, browserOrigin: origin })],
  ["debug settings", "/api/debug", async () => {
    const found = spyOn(liveness, "findLiveProxy").mockResolvedValue(live);
    const discovered = spyOn(discovery, "discoverRuntimeCapabilities").mockResolvedValue(null);
    try { await handleDebugCommand(["provider", "status"]); } finally { found.mockRestore(); discovered.mockRestore(); }
  }],
];

describe("requests to this machine ignore an inherited HTTP proxy", () => {
  test.each(callers)("%s", async (_name, path, run) => {
    await (await fetch(`${origin}/control`)).text();
    expect(proxied).toEqual([`${origin}/control`]);
    const quiet = [spyOn(console, "log"), spyOn(console, "error")].map(spy => spy.mockImplementation(() => {}));
    // The empty fixture answers are refused by some callers after the request is over.
    try { await run().catch(() => {}); } finally { for (const spy of quiet) spy.mockRestore(); }
    expect(received).toContain(path);
    expect(proxied).toHaveLength(1);
  }, SERVER_BUDGET_MS);
});

test("a remote Hub keeps the proxy of the environment", async () => {
  for (const url of ["http://localhost:1", "https://localhost.:1", "http://127.0.0.1:1", "http://127.8.8.8:1", "http://[::1]:1"]) expect(directIfLoopback(url)).toEqual({ proxy: false });
  for (const url of ["https://hub.example.test", "http://127.0.0.1.example.test", "http://localhost.example.test", "http://100.64.0.1:1"]) expect(directIfLoopback(url)).toEqual({});
  let init: RequestInit | undefined;
  await fetchHubReady("https://hub.example.test", { fetchImpl: (async (_input, value) => { init = value; return Response.json({}); }) as typeof fetch }).catch(() => {});
  expect(init).toBeDefined();
  expect(init).not.toHaveProperty("proxy");
});
