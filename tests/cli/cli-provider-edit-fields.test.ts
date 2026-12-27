import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Readable } from "node:stream";
import { handleProviderCommand } from "../../src/cli/provider";
import { handleProviderRuntimeCommand } from "../../src/cli/provider-runtime";
import type { RuntimeApiDeps } from "../../src/cli/runtime-api";
import { noteCredentialArgv } from "../../src/cli/secret-args";
import { loadConfig, saveConfig } from "../../src/config";
import * as destinationPolicy from "../../src/lib/destination-policy";
import { providerConfigSeed } from "../../src/providers/derive";
import { resolveProviderApiKey, setProviderKeychainEntryFactoryForTests } from "../../src/providers/api-key-resolve";
import { getProviderRegistryEntry } from "../../src/providers/registry";
import { handleManagementAPI } from "../../src/server/management-api";
import type { OcxConfig } from "../../src/types";
import { catalogConvergenceFactory } from "../helpers/catalog-convergence";
import { ManagementRequest } from "../helpers/management-auth";
import { createTempHome, type TempHome } from "../helpers/temp-home";

/**
 * Every option here runs the real CLI handler against the real management handler and checks the
 * saved provider, so an option the server refuses cannot pass as covered.
 */
const OLD_KEY = "synthetic-old-key-value";
const NEW_KEY = "synthetic-new-key-value";

type Call = { method: string; path: string; body?: Record<string, unknown> };
let home: TempHome;
let live: OcxConfig;
let calls: Call[];
let output: ReturnType<typeof spyOn>;
let errors: ReturnType<typeof spyOn>;
let destination: ReturnType<typeof spyOn>;

beforeEach(() => {
  home = createTempHome("ocx-provider-edit-fields-");
  calls = [];
  live = {
    port: 0,
    defaultProvider: "ark",
    providers: {
      ark: { adapter: "openai-chat", authMode: "key", baseUrl: "https://ark.example.test/v1", apiKey: OLD_KEY },
      responses: { adapter: "openai-responses", authMode: "key", baseUrl: "https://responses.example.test/v1", apiKey: "synthetic-responses" },
      google: { adapter: "google", baseUrl: "https://generativelanguage.googleapis.com", googleMode: "ai-studio", apiKey: "synthetic-google" },
      openrouter: { adapter: "openai-chat", authMode: "key", baseUrl: "https://openrouter.ai/api/v1", apiKey: "synthetic-router" },
      openai: providerConfigSeed(getProviderRegistryEntry("openai")!),
      "antigravity-acp": providerConfigSeed(getProviderRegistryEntry("antigravity-acp")!),
    },
  } as OcxConfig;
  saveConfig(live);
  output = spyOn(console, "log").mockImplementation(() => {});
  errors = spyOn(console, "error").mockImplementation(() => {});
  destination = spyOn(destinationPolicy, "providerDestinationResolvedError").mockResolvedValue(null);
});
afterEach(() => {
  output.mockRestore(); errors.mockRestore(); destination.mockRestore();
  home.remove();
});

const printed = (): string => JSON.stringify([output.mock.calls, errors.mock.calls]);
const jsonOutput = (): unknown => JSON.parse(String(output.mock.calls.at(-1)?.[0]));

/** Send one request to the real handler. */
async function manage(input: string | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input));
  return (await handleManagementAPI(new ManagementRequest(url, init), url, live, {
    createManagementConvergeCodex: catalogConvergenceFactory(),
  }))!;
}

function deps(stdin?: string, intercept?: (call: Call) => Response | undefined): RuntimeApiDeps {
  return {
    baseUrl: "http://127.0.0.1:10100",
    ...(stdin === undefined ? {} : { stdinImpl: Readable.from([Buffer.from(stdin)]) }),
    fetchImpl: (async (input, init) => {
      expect(init?.redirect).toBe("error");
      const url = new URL(String(input));
      const call: Call = { method: init?.method ?? "GET", path: url.pathname + url.search,
        ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) };
      calls.push(call);
      return intercept?.(call) ?? manage(url, init);
    }) as typeof fetch,
  };
}
const edit = (args: string[], stdin?: string, intercept?: (call: Call) => Response | undefined) =>
  handleProviderRuntimeCommand("edit", args, deps(stdin, intercept));
const saved = (name: string): Record<string, unknown> => loadConfig().providers[name] as unknown as Record<string, unknown>;

describe("provider edit saves each field on the running proxy", () => {
  const routing = { order: ["anthropic", "google-vertex"], allowFallbacks: false };
  test.each<[string, string, string, string, unknown]>([
    ["google", "--project", "my-project", "project", "my-project"],
    ["google", "--location", "us-central1", "location", "us-central1"],
    ["responses", "--preserve-responses-reasoning", "on", "preserveResponsesReasoningContent", true],
    ["ark", "--transient-retry", '{"enabled":true,"attempts":3,"holdMaxMs":2000}', "transientRetryOn5xx", { enabled: true, attempts: 3, holdMaxMs: 2000 }],
    ["openai", "--transient-retry", '{"attempts":2}', "transientRetryOn5xx", { attempts: 2 }],
    ["openai", "--daybreak-model", "gpt-5.6", "codexDaybreakModel", "gpt-5.6"],
    ["ark", "--model-context-window", "a=b/c:1=200000", "modelContextWindows", { "a=b/c:1": 200000 }],
    ["openrouter", "--openrouter-routing", JSON.stringify(routing), "openRouterRouting", routing],
    ["openrouter", "--model-openrouter-routing", 'z-ai/glm={"only":["z-ai"]}', "modelOpenRouterRouting", { "z-ai/glm": { only: ["z-ai"] } }],
    ["ark", "--auto-review-model", "reviewer", "autoReviewModel", "reviewer"],
    ["ark", "--auto-review-override", "m=other/reviewer", "autoReviewModelOverrides", { m: "other/reviewer" }],
    ["antigravity-acp", "--restrict-to-local-interactive", "on", "restrictToLocalInteractive", true],
    ["antigravity-acp", "--quota-polling", "off", "quotaPolling", false],
    ["antigravity-acp", "--account-pool-strategy", "round-robin", "accountPoolStrategy", "round-robin"],
  ])("%s %s %s, then - clears it", async (name, option, value, field, expected) => {
    expect(await edit([name, option, value, "--json"])).toBe(0);
    expect(calls).toHaveLength(1);
    expect(Object.keys(calls[0]!.body!)).toEqual([field]);
    expect(saved(name)[field]).toEqual(expected);
    expect(jsonOutput()).toMatchObject({ success: true, name });

    expect(await edit([name, `${option}=-`, "--json"])).toBe(0);
    expect(calls).toHaveLength(2);
    expect(saved(name)[field]).toBeUndefined();
  });

  test("per-model options repeat, merge with saved entries and remove one entry", async () => {
    expect(await edit(["ark", "--model-context-window", "a=1000", "--model-context-window=b=2000", "--auto-review-override", "a=r1", "--auto-review-override", "b=r2"])).toBe(0);
    expect(await edit(["ark", "--model-context-window", "a=-", "--model-context-window", "c=3000", "--auto-review-override", "a=-"])).toBe(0);
    expect(calls[1]!.body).toEqual({ modelContextWindows: { a: null, c: 3000 }, autoReviewModelOverrides: { a: null } });
    expect(saved("ark")).toMatchObject({ modelContextWindows: { b: 2000, c: 3000 }, autoReviewModelOverrides: { b: "r2" } });
    expect(await edit(["ark", "--model-context-window", "__proto__=4000"])).toBe(0);
    expect(Object.entries(saved("ark").modelContextWindows as object)).toContainEqual(["__proto__", 4000]);
  });

  test("new options combine with existing ones in one request", async () => {
    expect(await edit(["ark", "--note", "kept", "--context-window", "9000", "--auto-review-model", "r"])).toBe(0);
    expect(calls.map(call => call.body)).toEqual([{ contextWindow: 9000, autoReviewModel: "r", note: "kept" }]);
  });

  test.each([
    ["ark", "--transient-retry", "{"], ["ark", "--transient-retry", '{"attempts":0}'], ["ark", "--transient-retry", '{"other":1}'],
    ["ark", "--transient-retry", "null"], ["ark", "--daybreak-model", "gpt-5.6"], ["openai", "--daybreak-model", "gpt-latest"],
    ["ark", "--model-context-window", "m"], ["ark", "--model-context-window", "m=0"], ["ark", "--model-context-window", "m=1.5"],
    ["ark", "--model-context-window", "=5"], ["ark", "--model-context-window", " m=5"], ["ark", "--model-context-window", "m=9007199254740992"],
    ["ark", "--model-context-window", "m=1", "--model-context-window", "m=2"], ["ark", "--model-context-window", "-", "--model-context-window", "m=2"],
    ["openrouter", "--openrouter-routing", "[]"], ["openrouter", "--openrouter-routing", '{"order":[]}'], ["openrouter", "--openrouter-routing", '{"sort":"price"}'],
    ["openrouter", "--model-openrouter-routing", "m=x"], ["openrouter", "--model-openrouter-routing", "m={"],
    ["ark", "--auto-review-model", "two words"], ["openai", "--auto-review-model", "m"], ["openai", "--auto-review-override", "-"],
    ["ark", "--auto-review-override", "m=a=b"], ["ark", "--auto-review-override", "constructor=m"],
    ["ark", "--preserve-responses-reasoning", "yes"], ["antigravity-acp", "--quota-polling", "true"],
    ["antigravity-acp", "--restrict-to-local-interactive"], ["antigravity-acp", "--account-pool-strategy", "quota"],
    ["ark", "--project", "a", "--project", "b"], ["ark", "--project"],
  ])("refuses %s %s %s before any request", async (...args) => {
    expect(await edit(args)).toBe(2);
    expect(calls).toEqual([]);
    expect(output).not.toHaveBeenCalled();
  });

  test.each([
    ["ark", "--quota-polling", "off"],
    ["ark", "--openrouter-routing", '{"allowFallbacks":true}'],
  ])("a rule only the server can check exits 2 and saves nothing: %s %s", async (...args) => {
    const before = saved(args[0]!);
    expect(await edit(args)).toBe(2);
    expect(calls).toHaveLength(1);
    expect(saved(args[0]!)).toEqual(before);
    expect(printed()).toContain("saved nothing");
  });
});

describe("provider edit --api-key-stdin", () => {
  const keyIds = () => ((saved("ark").apiKeyPool ?? []) as Array<{ id: string; key: string }>);
  const add = (key: string) => manage("http://127.0.0.1:10100/api/providers/keys", { method: "POST", body: JSON.stringify({ name: "ark", key }) });

  test("the provider PATCH refuses a key, which is why the key endpoints carry it", async () => {
    const response = await manage("http://127.0.0.1:10100/api/providers?name=ark", { method: "PATCH", body: JSON.stringify({ apiKey: NEW_KEY }) });
    expect(response.status).toBe(400);
    expect(saved("ark").apiKey).toBe(OLD_KEY);
  });

  test.each(["", "\n", "\r\n"])("replaces the active key and keeps other pool keys, ending %j", async ending => {
    await add("synthetic-spare-key");
    await add(OLD_KEY);
    expect(await edit(["ark", "--api-key-stdin", "--json"], NEW_KEY + ending)).toBe(0);
    expect(saved("ark").apiKey).toBe(NEW_KEY);
    expect(keyIds().map(entry => entry.key).sort()).toEqual([NEW_KEY, "synthetic-spare-key"].sort());
    expect(calls.map(call => call.method)).toEqual(["GET", "POST", "GET", "DELETE", "GET"]);
    expect(jsonOutput()).toMatchObject({ success: true, name: "ark", active: true, previousKeyRemoved: true });
    expect(printed()).not.toContain(NEW_KEY);
    expect(printed()).not.toContain(OLD_KEY);
  });

  test("a first key and an unchanged key remove nothing", async () => {
    delete live.providers.ark!.apiKey;
    saveConfig(live);
    for (let run = 0; run < 2; run++) {
      calls = [];
      expect(await edit(["ark", "--api-key-stdin", "--json"], NEW_KEY)).toBe(0);
      expect(calls.map(call => call.method)).toEqual(["GET", "POST", "GET"]);
      expect(jsonOutput()).toMatchObject({ success: true, previousKeyId: null, previousKeyRemoved: false });
    }
    expect(saved("ark").apiKey).toBe(NEW_KEY);
  });

  test("a stored but paused key does not cost the working one", async () => {
    const { id } = await (await add(NEW_KEY)).json() as { id: string };
    await add(OLD_KEY);
    expect((await manage("http://127.0.0.1:10100/api/providers/keys/pause", { method: "PUT", body: JSON.stringify({ name: "ark", id, paused: true }) })).status).toBe(200);
    expect(await edit(["ark", "--api-key-stdin", "--json"], NEW_KEY)).toBe(1);
    expect(calls.map(call => call.method)).toEqual(["GET", "POST", "GET"]);
    expect(saved("ark").apiKey).toBe(OLD_KEY);
    expect(jsonOutput()).toMatchObject({ success: false, active: false, previousKeyRemoved: false, problem: "key_paused" });
  });

  test("a failed removal is reported and leaves the new key active", async () => {
    expect(await edit(["ark", "--api-key-stdin"], NEW_KEY,
      call => call.method === "DELETE" ? Response.json({ error: NEW_KEY }, { status: 500 }) : undefined)).toBe(1);
    expect(saved("ark").apiKey).toBe(NEW_KEY);
    expect(printed()).toContain("the previous key is still stored");
    expect(printed()).toContain("ocx account list ark");
    expect(printed()).not.toContain(NEW_KEY);
  });

  test.each([true, false])("a key stored as a keychain reference is stored again from the piped key, item present: %p", async present => {
    const items = new Map<string, string>();
    setProviderKeychainEntryFactoryForTests((_service, account) => ({
      getPassword: () => items.get(account) ?? null,
      setPassword: value => { items.set(account, value); },
      deletePassword: () => items.delete(account),
    }));
    try {
      const { id } = await (await add(NEW_KEY)).json() as { id: string };
      await manage("http://127.0.0.1:10100/api/providers/keys/alias", { method: "PUT", body: JSON.stringify({ name: "ark", id, alias: "team" }) });
      await add(OLD_KEY);
      expect((await manage("http://127.0.0.1:10100/api/providers/keychain", { method: "POST", body: JSON.stringify({ name: "ark", action: "store" }) })).status).toBe(200);
      expect(JSON.stringify(saved("ark"))).not.toContain(NEW_KEY);
      if (!present) for (const [account, value] of items) if (value === NEW_KEY) items.delete(account);
      setProviderKeychainEntryFactoryForTests((_service, account) => ({
        getPassword: () => items.get(account) ?? null, setPassword: () => {}, deletePassword: () => false,
      }));

      const inUse: Array<string | undefined> = [];
      expect(await edit(["ark", "--api-key-stdin", "--json"], NEW_KEY, call => {
        if (calls.length > 2) inUse.push(resolveProviderApiKey(live.providers.ark!.apiKey));
        return undefined;
      })).toBe(0);
      expect(calls.map(call => call.method)).toEqual(["GET", "POST", "GET", "DELETE", "POST", "GET", "DELETE", "GET"]);
      expect(new Set(inUse)).toEqual(new Set([NEW_KEY]));
      expect(resolveProviderApiKey(live.providers.ark!.apiKey)).toBe(NEW_KEY);
      expect(keyIds()).toMatchObject([{ id, key: NEW_KEY, label: "team" }]);
      expect(jsonOutput()).toMatchObject({ success: true, active: true, previousKeyRemoved: true });
    } finally { setProviderKeychainEntryFactoryForTests(null); }
  });

  test("a removal whose reply is lost is reported from the stored keys", async () => {
    let lost = false;
    const base = deps(NEW_KEY);
    const fetchImpl = (async (input, init) => {
      const response = await base.fetchImpl!(input, init);
      if (init?.method !== "DELETE") return response;
      lost = true;
      return Response.json({}, { status: 500 });
    }) as typeof fetch;
    expect(await handleProviderRuntimeCommand("edit", ["ark", "--api-key-stdin", "--json"], { ...base, fetchImpl })).toBe(0);
    expect(lost).toBe(true);
    expect(keyIds().map(entry => entry.key)).toEqual([NEW_KEY]);
    expect(jsonOutput()).toMatchObject({ success: true, previousKeyRemoved: true });
  });

  test("the keychain command does not print a word typed beside the flag", async () => {
    for (const argv of [["--api-key-stdin", NEW_KEY], ["ark", NEW_KEY, "--api-key-stdin"]]) {
      noteCredentialArgv(["provider", "keychain", ...argv]);
      try { expect(await handleProviderRuntimeCommand("keychain", argv, deps(""))).toBe(2); }
      finally { noteCredentialArgv([]); }
    }
    expect(calls).toEqual([]);
    expect(printed().toLowerCase()).not.toContain(NEW_KEY);
  });

  test("an old key the target cannot identify is reported, never called replaced", async () => {
    await add("synthetic-spare-key");
    live.providers.ark!.apiKey = "synthetic-unlisted-key";
    saveConfig(live);
    expect(await edit(["ark", "--api-key-stdin", "--json"], NEW_KEY)).toBe(1);
    expect(saved("ark").apiKey).toBe(NEW_KEY);
    expect(jsonOutput()).toMatchObject({ success: false, active: true, previousKeyId: null, problem: "previous_unknown" });
  });

  test("a failed confirming read keeps the old key and still prints a result", async () => {
    expect(await edit(["ark", "--api-key-stdin", "--json"], NEW_KEY,
      call => call.method === "GET" && calls.length > 1 ? Response.json({}, { status: 500 }) : undefined)).toBe(1);
    expect(calls.map(call => call.method)).toEqual(["GET", "POST", "GET"]);
    expect(keyIds().map(entry => entry.key)).toEqual([OLD_KEY, NEW_KEY]);
    expect(jsonOutput()).toMatchObject({ success: false, active: null, previousKeyRemoved: false, problem: "active_unknown" });
  });

  test("a key chosen by someone else before the removal is not reported as the new one", async () => {
    const { id } = await (await add("synthetic-spare-key")).json() as { id: string };
    await add(OLD_KEY);
    expect(await edit(["ark", "--api-key-stdin", "--json"], NEW_KEY, call => {
      if (call.method === "DELETE") live.providers.ark!.apiKey = live.providers.ark!.apiKeyPool!.find(entry => entry.id === id)!.key;
      if (call.method === "DELETE") saveConfig(live);
      return undefined;
    })).toBe(1);
    expect(jsonOutput()).toMatchObject({ success: false, active: false, problem: "not_active" });
  });

  test.each([
    [`--api-key-stdin=${NEW_KEY}`, "edit", "ark"], ["add", "ark", `--api-key-stdin=${NEW_KEY}`], ["add", "ark", "--api-key-stdin", NEW_KEY],
    ["test", "ark", `--api-key-stdin=${NEW_KEY}`], ["test", "ark", "--api-key-stdin", NEW_KEY], ["show", "ark", `--api-key-stdin=${NEW_KEY}`],
    ["set-default", "ark", "--live", `--api-key-stdin=${NEW_KEY}`], ["pacing", "ark", `--api-key-stdin=${NEW_KEY}`],
  ])("another provider command never prints a key attached to the flag: %#", async (...argv) => {
    const exitCode = process.exitCode;
    const exit = spyOn(process, "exit").mockImplementation((() => { throw new Error("exit"); }) as never);
    try { await handleProviderCommand(argv, deps("")).catch(() => {}); }
    finally { exit.mockRestore(); process.exitCode = exitCode ?? 0; }
    expect(errors).toHaveBeenCalled();
    expect(calls).toEqual([]);
    expect(printed()).not.toContain(NEW_KEY);
  });

  test("a provider without API-key authentication is refused with exit 2", async () => {
    expect(await edit(["openai", "--api-key-stdin"], NEW_KEY)).toBe(2);
    expect(calls.map(call => call.method)).toEqual(["GET", "POST"]);
    expect(printed()).not.toContain(NEW_KEY);
  });

  test("a response that repeats the key is never printed", async () => {
    expect(await edit(["ark", "--api-key-stdin", "--json"], NEW_KEY,
      call => call.method === "POST" ? Response.json({ ok: true, id: `id-${NEW_KEY}` }, { status: 201 }) : undefined)).toBe(1);
    expect(printed()).not.toContain(NEW_KEY);
  });

  test.each([
    ["ark", `--api-key-stdin=${NEW_KEY}`], ["ark", "--api-key-stdin", NEW_KEY], [NEW_KEY, "--api-key-stdin", "ark"],
    ["--api-key-stdin", NEW_KEY], ["ark", "--api-key-stdin", "--api-key", NEW_KEY], ["ark", "--api-key-stdin", `--api-key=${NEW_KEY}`],
    ["ark", "--api-key-stdin", "--note", NEW_KEY], ["ark", "--api-key-stdin", "--api-key-stdin"], ["--api-key-stdin"],
  ])("a key typed as an argument is refused without an echo: %#", async (...args) => {
    // One spelling reads as a provider name, so it also needs an unusable stdin to be refused.
    expect(await edit(args, "")).toBe(2);
    expect(calls).toEqual([]);
    expect(printed()).not.toContain(NEW_KEY);
  });

  test.each([["empty", ""], ["blank", " \n"], ["two lines", `${NEW_KEY}\nsecond`],
    ["an environment reference", "${UNSET_VAR}"], ["a short environment reference", "$UNSET_VAR"], ["a keychain reference", "keychain:ark"],
    ["two credential documents", '{"type":"service_account"}\n{"type":"service_account"}'], ["too long", "k".repeat(64 * 1024 + 1)]])(
    "unusable input sends nothing: %s", async (_name, stdin) => {
      expect(await edit(["ark", "--api-key-stdin"], stdin)).toBe(2);
      expect(calls).toEqual([]);
      expect(printed()).not.toContain(NEW_KEY);
    });

  test("a terminal is refused instead of waiting for typed input", async () => {
    const terminal = Object.assign(Readable.from([NEW_KEY]), { isTTY: true });
    expect(await handleProviderRuntimeCommand("edit", ["ark", "--api-key-stdin"], { ...deps(), stdinImpl: terminal })).toBe(2);
    expect(calls).toEqual([]);
  });
});
