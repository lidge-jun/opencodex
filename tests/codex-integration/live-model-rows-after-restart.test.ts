import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureDiscoveryPublication, providerDiscoverySession } from "../../src/codex/catalog/discovery-session";
import { discoverHttpModels } from "../../src/codex/catalog/http-discovery";
import { captureProviderGather } from "../../src/codex/catalog/gather-capture";
import { fetchProviderModelsWithAuth } from "../../src/codex/catalog/provider-models";
import { clearModelCache, getProviderDiscoveryStatus, getProviderLiveModelCount, getStaleCached } from "../../src/codex/model-cache";
import { fetchAllModels } from "../../src/server/management/model-discovery";
import { loadExportModels } from "../../src/server/management/model-rows";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const NAME = "local-engine";
let home: string;
let previousHome: string | undefined;
const file = () => join(home, "live-model-rows.json");

function config(provider: Partial<OcxProviderConfig> = {}): OcxConfig {
  return { port: 10100, defaultProvider: NAME, providers: { [NAME]: {
    adapter: "openai-chat", baseUrl: "https://engine.invalid/v1", authMode: "key", apiKey: "fixture-key", ...provider,
  } } } as OcxConfig;
}
const on = async () => Response.json({ data: [{ id: "glow-30b", context_length: 264_192 }, { id: "glow-7b", context_length: 32_768 }] });
const off = async (): Promise<Response> => { throw new TypeError("connection refused"); };
const status = (code: number) => async () => new Response("{}", { status: code });

function withEngine(cfg: OcxConfig, engine: () => Promise<Response>) {
  Object.assign(cfg.providers[NAME]!, { fetch: engine });
  return cfg;
}

/** The provider's rows as a client list shows them: `id: context window`. */
async function listed(cfg: OcxConfig, engine: () => Promise<Response>): Promise<Record<string, number | undefined>> {
  const models = await fetchAllModels(withEngine(cfg, engine), { skipCodexRuntimeProbe: true });
  return Object.fromEntries(models.filter(model => model.provider === NAME).map(model => [model.id, model.contextWindow]));
}
/** A new process has the files in its home and nothing in memory. */
const restart = () => clearModelCache(NAME);

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-live-rows-"));
  process.env.OPENCODEX_HOME = home;
  restart();
});
afterEach(() => {
  restart();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

const REPORTED = { "glow-30b": 264_192, "glow-7b": 32_768 };

test("a provider that is off after a restart keeps its models and their limits", async () => {
  expect(await listed(config(), on)).toEqual(REPORTED);
  restart();
  const auth = { observed: true, apiKey: "fixture-key" };
  const resolver = { kind: "observed" as const, resolve: () => auth };
  const provider = withEngine(config({ models: ["manual"] }), off).providers[NAME]!;
  const captured = captureProviderGather(NAME, provider, resolver);
  const older = providerDiscoverySession(captured, 0, undefined, captureDiscoveryPublication(captured));
  expect(await listed(config(), off)).toEqual(REPORTED);
  const resumed = await discoverHttpModels(older, auth, resolver, false, undefined, undefined);
  expect(resumed.contentRevision).toBe("superseded");
  expect(resumed.models.map(row => row.id)).toEqual(["manual"]);
  expect(getStaleCached(NAME)).toBeNull();
  expect(getProviderLiveModelCount(NAME)).toBeUndefined();
  // Within the failure cooldown the provider is not asked again.
  expect(await listed(config(), off)).toEqual(REPORTED);

  restart();
  const started = Promise.withResolvers<void>();
  const held = Promise.withResolvers<Response>();
  const exporting = loadExportModels(withEngine(config({ models: ["manual"] }), () => {
    started.resolve();
    return held.promise;
  }));
  await started.promise;
  try {
    expect(await listed(config(), status(503))).toEqual(REPORTED);
  } finally {
    held.resolve(new Response(null, { status: 403 }));
  }
  expect((await exporting).filter(row => row.provider === NAME).map(row => row.id)).toEqual(["manual"]);
  expect(getProviderDiscoveryStatus(NAME)).toMatchObject({ reason: "http", httpStatus: 503 });
  expect(await listed(config(), off)).toEqual(REPORTED);
});

test("a cleared cache falls back to the saved rows, so a setting saved meanwhile applies to the reported limits", async () => {
  await listed(config({ modelContextWindows: { "glow-30b": 100_000 } }), on);
  clearModelCache(NAME);
  expect(await listed(config(), off)).toEqual(REPORTED);
  clearModelCache(NAME);
  expect(await listed(config({ modelContextWindows: { "glow-30b": 200_000 } }), off)).toEqual({ ...REPORTED, "glow-30b": 200_000 });
});

test.each([
  ["503 while it starts", status(503), REPORTED],
  ["429 rate limit", status(429), REPORTED],
  ["408 timeout", status(408), REPORTED],
  ["200 with an oversized catalog", async () => new Response("{}", { headers: { "content-length": String(16 * 1024 * 1024 + 1) } }), REPORTED],
  ["200 without a model list", async () => new Response("<html>starting</html>"), REPORTED],
  ["401 refusal", status(401), {}],
  ["404 no model list there", status(404), {}],
])("after a restart, an answer of %s", async (_answer, engine, expected) => {
  await listed(config(), on);
  restart();
  expect(await listed(config(), engine)).toEqual(expected);
});

test("models from the settings stay beside the saved rows, also one added while the provider is away", async () => {
  await listed(config(), on);
  restart();
  expect(await listed(config({ models: ["by-hand"] }), off)).toStrictEqual({ ...REPORTED, "by-hand": undefined });
  clearModelCache(NAME);
  // A model in both takes the reported limit.
  expect(await listed(config({ models: ["added-now", "glow-7b"] }), off)).toStrictEqual({ ...REPORTED, "added-now": undefined });
  restart();
  const alias = config({ models: ["glow"] });
  const dated = { "glow-20260101": 65_536, glow: 65_536 };
  expect(await listed(alias, async () => Response.json({ data: [{ id: "glow-20260101", context_length: 65_536 }] }))).toEqual(dated);
  restart();
  expect(await listed(alias, off)).toEqual(dated);
});

test("another destination never sees the rows, and a new answer replaces them", async () => {
  await listed(config(), on);
  restart();
  expect(await listed(config({ baseUrl: "https://other.invalid/v1" }), off)).toEqual({});
  restart();
  await listed(config(), async () => Response.json({ data: [{ id: "glow-8b", context_length: 65_536 }] }));
  restart();
  expect(await listed(config(), off)).toEqual({ "glow-8b": 65_536 });
  restart();
  expect(await listed(config(), async () => Response.json({ data: [] }))).toEqual({});
  restart();
  expect(await listed(config(), off)).toEqual({});

  const otherHome = join(home, "other");
  process.env.OPENCODEX_HOME = otherHome;
  restart();
  await listed(config(), on);
  process.env.OPENCODEX_HOME = home;
  restart();
  expect(await listed(config(), async () => {
    process.env.OPENCODEX_HOME = otherHome;
    return off();
  })).toEqual({});
  process.env.OPENCODEX_HOME = home;

  const signIn = (activeAccountId: string) => writeFileSync(join(home, "auth.json"), JSON.stringify({
    [NAME]: { activeAccountId, accounts: ["a", "b"].map(id => ({
      id, credential: { access: `fixture-${id}`, refresh: "fixture", expires: Date.now() + 3_600_000 },
    })) },
  }));
  const observed = async (oauthAccountId: string, engine: typeof on) => {
    restart();
    const resolver = { kind: "observed" as const, resolve: () => ({ observed: true, apiKey: `fixture-${oauthAccountId}`, oauthAccountId }) };
    const provider = withEngine(config({ authMode: "oauth", apiKey: undefined }), engine).providers[NAME]!;
    const result = await fetchProviderModelsWithAuth(captureProviderGather(NAME, provider, resolver), 0, undefined, resolver);
    return result.models.map(row => row.id);
  };
  signIn("a");
  await observed("a", on);
  expect(await observed("a", off)).toEqual(["glow-30b", "glow-7b"]);
  signIn("b");
  expect(await observed("b", off)).toEqual([]);
  await observed("a", on);
  expect(await observed("b", off)).toEqual([]);
});

test("a damaged file is ignored as a whole and replaced by the next answer", async () => {
  await listed(config(), on);
  const saved = JSON.parse(readFileSync(file(), "utf8"));
  const damaged = [{ provider: "someone-else" }, { contextWindow: -1 }, { id: " " }, { inputModalities: ["video"] },
    { alias: "wrong" }, { maxOutputTokens: "bad" }].map(change => {
    const copy = structuredClone(saved);
    Object.assign(copy.providers[0].models[1], change);
    return JSON.stringify(copy);
  });
  for (const content of ["{", JSON.stringify({ version: 2, providers: [] }), ...damaged]) {
    writeFileSync(file(), content);
    restart();
    expect(await listed(config(), off)).toEqual({});
    restart();
    await listed(config(), on);
    restart();
    expect(await listed(config(), off)).toEqual(REPORTED);
  }
});

function paddedCatalog(bytes: number, count = 796): Uint8Array {
  const body = Buffer.from(JSON.stringify({
    data: Array.from({ length: count }, (_, index) => ({ id: `model-${index}` })),
  }));
  const padded = Buffer.alloc(bytes, 0x20);
  body.copy(padded);
  return padded;
}

test("a custom provider discovers and remembers a 796-model catalog larger than 4 MiB", async () => {
  const body = paddedCatalog(4_608_558);
  const streamed = async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(body.subarray(0, 4 * 1024 * 1024));
      controller.enqueue(body.subarray(4 * 1024 * 1024));
      controller.close();
    },
  }), { headers: { "content-type": "application/json" } });
  const models = await listed(config({ adapter: "openai-responses" }), streamed);
  expect(Object.keys(models)).toHaveLength(796);
  expect(models).toHaveProperty("model-0");
  expect(models).toHaveProperty("model-795");
  expect(getProviderDiscoveryStatus(NAME)).toEqual({ status: "ok" });
  restart();
  expect(Object.keys(await listed(config({ adapter: "openai-responses" }), off))).toHaveLength(796);
});

test.each(["declared", "streamed"] as const)("discovery accepts exactly 16 MiB and rejects a larger %s response", async (mode) => {
  const limit = 16 * 1024 * 1024;
  const exact = paddedCatalog(limit, 1);
  expect(await listed(config(), async () => new Response(exact))).toEqual({ "model-0": undefined });
  expect(getProviderDiscoveryStatus(NAME)).toEqual({ status: "ok" });

  restart();
  let cancelled = false;
  const oversized = async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      if (mode === "streamed") {
        controller.enqueue(exact);
        controller.enqueue(new Uint8Array([0x20]));
      }
    },
    cancel() { cancelled = true; },
  }), { headers: mode === "declared" ? { "content-length": String(limit + 1) } : {} });
  const cfg = config({ models: ["manual"] });
  expect(await listed(cfg, oversized)).toEqual({ manual: undefined, "model-0": undefined });
  expect(cancelled).toBe(true);
  expect(getProviderDiscoveryStatus(NAME)).toEqual({ status: "failed", reason: "response_too_large" });
  expect(await listed(cfg, off)).toEqual({ manual: undefined, "model-0": undefined });

  restart();
  expect(await listed(config(), async () => new Response("{invalid"))).toEqual({ "model-0": undefined });
  expect(getProviderDiscoveryStatus(NAME)).toEqual({ status: "failed", reason: "invalid_response" });
});
