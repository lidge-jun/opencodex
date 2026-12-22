import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clampCatalogModelsToObservedCodexSupport } from "../../src/codex/catalog/effort";
import { clearModelCache } from "../../src/codex/model-cache";
import { getConfigPath, loadConfig, saveConfig } from "../../src/config";
import { keepReasoningLevels, mapReasoningEffort } from "../../src/reasoning-effort";
import { startServer } from "../../src/server";
import { clearRequestLogsForTests, getRequestLogEntries } from "../../src/server/request-log";
import { fetchAllModels } from "../../src/server/management/shared";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

/** An invented level. A provider can add one at any time. */
const NEW = "future";
type Sent = { provider: string; body: Record<string, any> };

let home: string;
let previous: { ocx?: string; codex?: string };
let upstream: ReturnType<typeof Bun.serve>;
let proxy: ReturnType<typeof startServer> | undefined;
let sent: Sent[];
let live: Record<string, Record<string, string[] | undefined>>;
let failing: Set<string>;

beforeEach(() => {
  previous = { ocx: process.env.OPENCODEX_HOME, codex: process.env.CODEX_HOME };
  home = mkdtempSync(join(tmpdir(), "ocx-new-level-"));
  process.env.OPENCODEX_HOME = home;
  process.env.CODEX_HOME = join(home, "codex");
  sent = [];
  live = {};
  failing = new Set();
  clearRequestLogsForTests();
  upstream = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(request) {
    const [, provider, ...rest] = new URL(request.url).pathname.split("/");
    if (rest.at(-1) === "models") {
      return Response.json({ data: Object.entries(live[provider!] ?? {}).map(([id, efforts]) => ({ id, ...(efforts ? { reasoning_efforts: efforts } : {}) })) });
    }
    const body = await request.json() as Record<string, any>;
    sent.push({ provider: provider!, body });
    if (failing.has(provider!)) return Response.json({ error: { message: "overloaded" } }, { status: 503 });
    if (rest.at(-1) === "responses") {
      return Response.json({ id: "resp_1", object: "response", status: "completed", model: body.model,
        output: [{ type: "message", id: "m", role: "assistant", content: [{ type: "output_text", text: "OK" }] }],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } });
    }
    return Response.json({ id: "c", object: "chat.completion", model: body.model,
      choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
  } });
});

afterEach(async () => {
  await proxy?.stop(true);
  proxy = undefined;
  upstream.stop(true);
  for (const name of ["a", "b"]) clearModelCache(name);
  for (const [key, value] of [["OPENCODEX_HOME", previous.ocx], ["CODEX_HOME", previous.codex]] as const) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  removeTreeWithRetry(home);
});

const provider = (name: string, extra: Partial<OcxProviderConfig> = {}): OcxProviderConfig => ({
  adapter: "openai-responses", baseUrl: `http://127.0.0.1:${upstream.port}/${name}/v1`, authMode: "key", apiKey: "fixture-key", allowPrivateNetwork: true, ...extra,
} as OcxProviderConfig);

/** Start the proxy on this config, after discovery unless told otherwise. */
async function start(providers: Record<string, OcxProviderConfig>, extra: Partial<OcxConfig> = {}, discover = true): Promise<void> {
  writeFileSync(getConfigPath(), JSON.stringify({ port: 0, defaultProvider: "a", providers, ...extra }));
  saveConfig(loadConfig());
  if (discover) await fetchAllModels(loadConfig());
  proxy = startServer(0);
}
async function ask(model: string, effort = NEW, path = "responses", headers: Record<string, string> = {}): Promise<unknown> {
  const body = path === "responses" ? { model, input: "hi", reasoning: { effort, summary: "auto" } }
    : { model, messages: [{ role: "user", content: "hi" }], reasoning_effort: effort };
  const response = await fetch(`http://127.0.0.1:${proxy!.port}/v1/${path}`, {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ ...body, stream: false }),
  });
  await response.text();
  const last = sent.at(-1)?.body;
  return last?.reasoning?.effort ?? last?.reasoning_effort;
}

describe.each(["openai-responses", "openai-chat"] as const)("a level OpenCodex does not know, over %s (#10031)", adapter => {
  test("reaches the provider when its live list has it", async () => {
    live.a = { nova: ["low", "high", NEW] };
    await start({ a: provider("a", { adapter }) });
    expect(await ask("a/nova")).toBe(NEW);
    expect(await ask("a/nova", "high")).toBe("high");
  });

  test("the live list is read in the provider's own words, not after a configured list replaced it", async () => {
    live.a = { nova: ["low", "high", NEW] };
    await start({ a: provider("a", { adapter, modelReasoningEfforts: { nova: ["low", "high"] } }) });
    expect(await ask("a/nova")).toBe(NEW);
  });

  test("a level the user configured is sent although the live list does not have it", async () => {
    live.a = { nova: ["low", "high"] };
    await start({ a: provider("a", { adapter, modelReasoningEfforts: { nova: ["low", NEW] } }) });
    expect(await ask("a/nova")).toBe(NEW);
  });

  test("is left out after a switch to a model that does not list it", async () => {
    live.a = { nova: ["low", NEW], older: ["low", "high"] };
    await start({ a: provider("a", { adapter }) });
    expect(await ask("a/nova")).toBe(NEW);
    expect(await ask("a/older")).toBeUndefined();
    expect(getRequestLogEntries().map(row => row.requestedEffort)).toContain(`${NEW}->none`);
    expect(await ask("a/older", "high")).toBe("high");
  });

  test("is left out when a combo falls back to a model that does not list it", async () => {
    // Names of their own: a failed target rests for a while, also across tests.
    const [first, second] = [`first-${adapter}`, `second-${adapter}`];
    live = { [first]: { nova: ["low", NEW] }, [second]: { older: ["low", "high"] } };
    failing.add(first);
    await start({ [first]: provider(first, { adapter }), [second]: provider(second, { adapter }) }, {
      defaultProvider: first,
      combos: { pair: { strategy: "failover", targets: [{ provider: first, model: "nova" }, { provider: second, model: "older" }] } },
    } as Partial<OcxConfig>);
    try {
      await ask("combo/pair");
      const efforts = (name: string) => sent.filter(row => row.provider === name).map(row => row.body.reasoning?.effort ?? row.body.reasoning_effort ?? null);
      expect(efforts(first)[0]).toBe(NEW);
      expect(efforts(second)).toEqual([null]);
    } finally { for (const name of [first, second]) clearModelCache(name); }
  });
});

test("a Chat Completions request to a Chat Completions provider gets the same answer", async () => {
  live.a = { nova: ["low", NEW], older: ["low", "high"], bare: undefined };
  await start({ a: provider("a", { adapter: "openai-chat" }) });
  expect(await ask("a/nova", NEW, "chat/completions")).toBe(NEW);
  expect(await ask("a/older", NEW, "chat/completions")).toBeUndefined();
  expect(getRequestLogEntries().map(row => row.requestedEffort)).toContain(`${NEW}->none`);
  expect(await ask("a/older", "high", "chat/completions")).toBe("high");
});

test.each(["responses", "chat/completions"])("an effort cap also holds for a level without a known rank, over %s", async path => {
  live.a = { nova: ["low", "high", NEW] };
  await start({ a: provider("a", { adapter: path === "responses" ? "openai-responses" : "openai-chat" }) }, { effortCap: "high" } as Partial<OcxConfig>);
  // The cap covers sub-agent turns, so this is one.
  const child = { "x-openai-subagent": "collab_spawn" };
  expect(await ask("a/nova", NEW, path, child)).toBe("high");
  expect(getRequestLogEntries().map(row => row.requestedEffort)).toContain(`${NEW}->high`);
  expect(await ask("a/nova", "low", path, child)).toBe("low");
});

describe("a level nobody can judge stays as it is", () => {
  test("a model without any list, and a configured list before discovery has run", async () => {
    live.a = { bare: undefined };
    await start({ a: provider("a") });
    expect(await ask("a/bare")).toBe(NEW);
    await proxy!.stop(true);
    clearModelCache("a");
    await start({ a: provider("a", { modelReasoningEfforts: { nova: ["low", "high"] } }) }, {}, false);
    expect(await ask("a/nova")).toBe(NEW);
  });

  test("a provider without a live list is judged by its configured list", async () => {
    await start({ a: provider("a", { liveModels: false, models: ["nova"], modelReasoningEfforts: { nova: ["low", "high"] } }) }, {}, false);
    expect(await ask("a/nova")).toBeUndefined();
    expect(sent.at(-1)!.body.reasoning).toEqual({ summary: "auto" });
  });

  test("none still reaches the provider unchanged", async () => {
    live.a = { nova: ["low", "high"] };
    await start({ a: provider("a") });
    expect(await ask("a/nova", "none")).toBe("none");
  });
});

describe("new levels in lists", () => {
  test("they follow the known ones, once, and words that are not levels are dropped", () => {
    expect(keepReasoningLevels([NEW, "high", "low", NEW, "auto", "enabled", "Bad Name", ""])).toEqual(["low", "high", NEW]);
  });

  test("a known level is never raised to a new one, and a new one never replaces a known one", () => {
    const route = provider("a", { modelReasoningEfforts: { nova: ["low", NEW], only: [NEW] } });
    expect(mapReasoningEffort(route, "nova", "max")).toBe("low");
    expect(mapReasoningEffort(route, "only", "high")).toBeUndefined();
    expect(mapReasoningEffort(route, "nova", "other")).toBeUndefined();
  });

  test("the catalog for this machine keeps them from Codex 0.138.0", () => {
    const rows = () => [{ slug: "vendor/nova", default_reasoning_level: NEW, supported_reasoning_levels: ["low", NEW].map(effort => ({ effort })) }];
    const known = new Set(["low", "medium", "high"]);
    const kept = rows();
    expect(clampCatalogModelsToObservedCodexSupport(kept, known, "0.138.0").removedEfforts).toEqual([]);
    expect(kept).toEqual(rows());
    for (const version of ["0.137.0", null]) {
      expect(clampCatalogModelsToObservedCodexSupport(rows(), known, version).removedEfforts).toEqual([NEW]);
    }
  });
});
