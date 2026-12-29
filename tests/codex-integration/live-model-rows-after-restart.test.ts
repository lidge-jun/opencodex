import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearModelCache } from "../../src/codex/model-cache";
import { fetchAllModels } from "../../src/server/management/model-discovery";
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

/** The provider's rows as a client list shows them: `id: context window`. */
async function listed(cfg: OcxConfig, engine: () => Promise<Response>): Promise<Record<string, number | undefined>> {
  cfg.providers[NAME]!.fetch = engine as unknown as typeof fetch;
  return Object.fromEntries((await fetchAllModels(cfg)).filter(model => model.provider === NAME).map(model => [model.id, model.contextWindow]));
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
  expect(await listed(config(), off)).toEqual(REPORTED);
  // Within the failure cooldown the provider is not asked again.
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
});

test("another destination never sees the rows, and a new answer replaces them", async () => {
  await listed(config(), on);
  restart();
  expect(await listed(config({ baseUrl: "https://other.invalid/v1" }), off)).toEqual({});
  restart();
  await listed(config(), async () => Response.json({ data: [{ id: "glow-8b", context_length: 65_536 }] }));
  restart();
  expect(await listed(config(), off)).toEqual({ "glow-8b": 65_536 });
});

test("a damaged file is ignored as a whole and replaced by the next answer", async () => {
  await listed(config(), on);
  const saved = JSON.parse(readFileSync(file(), "utf8"));
  saved.providers[0].models[1].provider = "someone-else";
  for (const content of ["{", JSON.stringify({ version: 2, providers: [] }), JSON.stringify(saved)]) {
    writeFileSync(file(), content);
    restart();
    expect(await listed(config(), off)).toEqual({});
    restart();
    await listed(config(), on);
    restart();
    expect(await listed(config(), off)).toEqual(REPORTED);
  }
});
