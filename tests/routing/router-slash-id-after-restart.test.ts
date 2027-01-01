import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { liveRosterDestination, rememberLiveModelIds, rememberedLiveModelIds, resetLiveModelIdsForTests } from "../../src/codex/live-model-ids";
import { clearModelCache, setCached } from "../../src/codex/model-cache";
import type { CatalogModel } from "../../src/codex/catalog";
import { getConfigPath, loadConfig } from "../../src/config";
import { coldRosterIds, knownModelIdsForProvider, routeModel } from "../../src/router";
import { parseSyntheticRowId } from "../../src/server/fast-row";
import { PROVIDER_REGISTRY } from "../../src/providers/registry";
import { fetchAllModels } from "../../src/server/management/model-discovery";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const PROVIDER = "slash-vendor";
const URL_A = "https://vendor.invalid/v1";
const NEW_ID = "newvendor/nova-9";
const ENCODED = "newvendor-nova-9";

let home: string;
let previousHome: string | undefined;
const file = () => join(home, "live-model-ids.json");
const save = (name: string, baseUrl: string, ids: string[], dir?: string) =>
  rememberLiveModelIds(name, liveRosterDestination(name, { adapter: "openai-chat", baseUrl }), ids, dir);
const saved = (name: string, baseUrl: string) => rememberedLiveModelIds(name, () => liveRosterDestination(name, { adapter: "openai-chat", baseUrl }));

function config(provider: Partial<OcxProviderConfig> = {}, extra: Partial<OcxConfig> = {}, name = PROVIDER): OcxConfig {
  return {
    port: 10100, defaultProvider: name,
    providers: { [name]: { adapter: "openai-chat", baseUrl: URL_A, authMode: "key", apiKey: "fixture-key", ...provider } },
    ...extra,
  } as OcxConfig;
}
const routed = (cfg: OcxConfig, id: string) => routeModel(cfg, `${PROVIDER}/${id}`).modelId;
const live = (...ids: string[]) => setCached(PROVIDER, ids.map(id => ({ id, provider: PROVIDER }) as CatalogModel));

/** Run ordinary discovery against a stub `/models`, the way the dashboard or a client list does. */
async function discover(cfg: OcxConfig, ids: string[], name = PROVIDER): Promise<void> {
  cfg.providers[name]!.fetch = (async () => Response.json({ data: ids.map(id => ({ id })) })) as unknown as typeof fetch;
  await fetchAllModels(cfg);
}
/** A new process has the files in its home and nothing in memory. */
function restart(name = PROVIDER): void {
  clearModelCache(name);
  resetLiveModelIdsForTests();
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-slash-restart-"));
  process.env.OPENCODEX_HOME = home;
  restart();
});

afterEach(() => {
  restart();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

describe("a model id containing a slash after a restart (#10017)", () => {
  test("a model discovered before the restart is sent upstream under its real id", async () => {
    writeFileSync(getConfigPath(), JSON.stringify(config()));
    const before = loadConfig();
    await discover(before, ["old/model-1", NEW_ID, "plain-model"]);
    expect(routed(before, ENCODED)).toBe(NEW_ID);
    restart();
    expect(routed(loadConfig(), ENCODED)).toBe(NEW_ID);
    expect(routed(loadConfig(), NEW_ID)).toBe(NEW_ID);
    expect(routed(loadConfig(), "plain-model")).toBe("plain-model");
  });

  test("a built-in provider keeps working too, including an id that repeats its name", async () => {
    const name = "openrouter";
    writeFileSync(getConfigPath(), JSON.stringify(config({ baseUrl: "https://openrouter.ai/api/v1" }, {}, name)));
    try {
      const before = loadConfig();
      await discover(before, [NEW_ID, "openrouter/brand-new-router"], name);
      restart(name);
      expect(routeModel(loadConfig(), `${name}/${ENCODED}`).modelId).toBe(NEW_ID);
      expect(routeModel(loadConfig(), "openrouter/brand-new-router").modelId).toBe("openrouter/brand-new-router");
    } finally { clearModelCache(name); }
  });

  test.each(["newvendor/nova--fast", "newvendor/nova--high", "nova--fast", "nova--high"])(
    "a real id that ends like a fast or effort row is still that model: %s", async id => {
      const cfg = { ...config({ models: ["newvendor/nova", "nova"] }), cursorEffortRows: true } as OcxConfig;
      writeFileSync(getConfigPath(), JSON.stringify(cfg));
      const none = { fastRow: null, effortRow: null };
      const selector = `${PROVIDER}/${id.replace("/", "-")}`;
      expect(parseSyntheticRowId(selector, loadConfig())).not.toEqual(none);
      const before = loadConfig();
      await discover(before, ["newvendor/nova", "nova", id]);
      expect(parseSyntheticRowId(selector, before)).toEqual(none);
      restart();
      expect(parseSyntheticRowId(selector, loadConfig())).toEqual(none);
      expect(routeModel(loadConfig(), selector).modelId).toBe(id);
    });

  test("the last list replaces the one before it", async () => {
    writeFileSync(getConfigPath(), JSON.stringify(config()));
    await discover(loadConfig(), [NEW_ID]);
    clearModelCache(PROVIDER);
    await discover(loadConfig(), ["other/model-2"]);
    restart();
    expect(routed(loadConfig(), ENCODED)).toBe(ENCODED);
    expect(routed(loadConfig(), "other-model-2")).toBe("other/model-2");
  });
});

describe("remembered ids are only a last resort for decoding", () => {
  beforeEach(() => save(PROVIDER, URL_A, [NEW_ID, `${PROVIDER}/auto`]));

  test("another base URL never uses them, and a trailing slash is not another URL", () => {
    expect(routed(config({ baseUrl: "https://elsewhere.invalid/v1" }), ENCODED)).toBe(ENCODED);
    expect(routed(config({ baseUrl: "https://elsewhere.invalid/v1" }), "auto")).toBe("auto");
    expect(routed(config({ baseUrl: `${URL_A}/` }), ENCODED)).toBe(NEW_ID);
    expect(routed(config({ modelDiscovery: { skipInvalidRows: false } }), ENCODED)).toBe(NEW_ID);
    expect(routed(config({ modelDiscovery: { skipInvalidRows: true } }), ENCODED)).toBe(ENCODED);
    const strict = config({ modelDiscovery: { profile: "codex-catalog" } });
    const lenient = config({ modelDiscovery: { profile: "codex-catalog", skipInvalidRows: true } });
    expect(routed(strict, ENCODED)).toBe(ENCODED);
    rememberLiveModelIds(PROVIDER, liveRosterDestination(PROVIDER, lenient.providers[PROVIDER]!), [NEW_ID]);
    restart();
    expect(routed(lenient, ENCODED)).toBe(NEW_ID);
    expect(routed(strict, ENCODED)).toBe(ENCODED);
    expect(routed(config(), ENCODED)).toBe(ENCODED);
  });

  test("a sign-in provider uses them only for the account they came from", () => {
    const signIn = (activeAccountId?: string) => writeFileSync(join(home, "auth.json"), JSON.stringify(activeAccountId ? {
      [PROVIDER]: { activeAccountId, accounts: ["a", "b"].map(id => ({
        id, credential: { access: `fixture-${id}`, refresh: "fixture", expires: Date.now() + 3_600_000 },
      })) },
    } : {}));
    const oauth = { adapter: "openai-chat", baseUrl: URL_A, authMode: "oauth" as const };
    const decoded = () => coldRosterIds(PROVIDER, config({ authMode: "oauth", apiKey: undefined }).providers[PROVIDER]!);
    signIn("a");
    expect(decoded()).toEqual([]);
    rememberLiveModelIds(PROVIDER, liveRosterDestination(PROVIDER, oauth), [NEW_ID]);
    restart();
    expect(decoded()).toEqual([NEW_ID]);
    signIn("b");
    expect(decoded()).toEqual([]);
    signIn();
    expect(liveRosterDestination(PROVIDER, oauth)).toBeUndefined();
    expect(decoded()).toEqual([]);
  });

  test("a built-in sign-in provider matches its saved ids when its row leaves the sign-in mode out", async () => {
    const name = "command-code";
    const entry = PROVIDER_REGISTRY.find(row => row.id === name)!;
    expect(entry.authKind).toBe("oauth");
    const row = { adapter: entry.adapter, baseUrl: entry.baseUrl };
    writeFileSync(join(home, "auth.json"), JSON.stringify({ [name]: { activeAccountId: "a", accounts: [
      { id: "a", credential: { access: "fixture", refresh: "fixture", expires: Date.now() + 3_600_000 } },
    ] } }));
    const cfg = { port: 10100, defaultProvider: name, providers: { [name]: row } } as OcxConfig;
    try {
      await discover(cfg, [NEW_ID], name);
      restart(name);
      expect(routeModel(cfg, `${name}/${ENCODED}`).modelId).toBe(NEW_ID);
      expect(coldRosterIds(name, { ...row, authMode: "oauth" })).toEqual([NEW_ID]);
    } finally { clearModelCache(name); }
  });

  test("an account file that cannot be read never fails a request or a discovery", async () => {
    mkdirSync(join(home, "auth.json"));
    const oauth = config({ authMode: "oauth", apiKey: undefined });
    save(PROVIDER, URL_A, [NEW_ID]);
    expect(liveRosterDestination(PROVIDER, oauth.providers[PROVIDER]!)).toBeUndefined();
    expect(coldRosterIds(PROVIDER, oauth.providers[PROVIDER]!)).toEqual([]);
    expect(routed(oauth, ENCODED)).toBe(ENCODED);
    await discover(config(), [NEW_ID]);
    restart();
    expect(routed(config(), ENCODED)).toBe(NEW_ID);
  });

  test("after an API key change the request keeps its server and key, and only the spelling comes from the old list", () => {
    const next = config({ apiKey: "fixture-key-2" });
    const sent = () => {
      const route = routeModel(next, `${PROVIDER}/${ENCODED}`);
      return [route.provider.baseUrl, route.provider.apiKey, route.modelId];
    };
    expect(sent()).toEqual([URL_A, "fixture-key-2", NEW_ID]);
    expect(routed(next, "never-listed")).toBe("never-listed");
    live(ENCODED);
    expect(sent()).toEqual([URL_A, "fixture-key-2", ENCODED]);
    // Both spellings on one server have one name in Codex. Discovery then refuses to pick one.
    live(ENCODED, NEW_ID);
    expect(sent).toThrow("ambiguous model id");
  });

  test("a live list, a fixed list and a configured id each win", () => {
    expect(routed(config({ liveModels: false }), ENCODED)).toBe(ENCODED);
    expect(routed(config({ models: [ENCODED] }), ENCODED)).toBe(ENCODED);
    expect(routed(config({}, { customModels: [{ provider: PROVIDER, modelId: ENCODED }] } as Partial<OcxConfig>), ENCODED)).toBe(ENCODED);
    expect(routed(config({ modelDisplayNames: { "named/nova-9": "Nova" } }), "named-nova-9")).toBe("named/nova-9");
    live("something-else");
    expect(routed(config(), ENCODED)).toBe(ENCODED);
  });

  test("they are not known models: nothing can list them, alias them or be blocked by them", () => {
    const cfg = config({ modelAliases: { nova: "missing/model" } }, { defaultModelAliases: true });
    expect(knownModelIdsForProvider(PROVIDER, cfg.providers[PROVIDER]!, cfg)).toEqual([]);
  });

  test("a concrete redirect target keeps the exact id that was selected", () => {
    const cfg = config({}, {
      blockedModelRedirects: { "gpt-5.5": `${PROVIDER}/${ENCODED}` },
    } as Partial<OcxConfig>);
    cfg.providers.openai = { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward" };
    expect(routeModel(cfg, "gpt-5.5")).toMatchObject({ providerName: PROVIDER, modelId: ENCODED });
  });

  test("two display names with one display form end the lookup, also when the last list has just one of them", () => {
    save(PROVIDER, URL_A, ["a/b-c"]);
    restart();
    expect(routed(config(), "a-b-c")).toBe("a/b-c");
    expect(routed(config({ modelDisplayNames: { "a/b-c": "One", "a-b/c": "Two" } }), "a-b-c")).toBe("a-b-c");
  });

  test("two real ids with one display form are not guessed, and the request still goes out", () => {
    save(PROVIDER, URL_A, [NEW_ID, ENCODED]);
    expect(routed(config(), ENCODED)).toBe(ENCODED);
    save(PROVIDER, URL_A, ["a/b-c", "a-b/c"]);
    expect(routed(config(), "a-b-c")).toBe("a-b-c");
  });
});

describe("the saved file", () => {
  test("holds no URL and only the ids that need decoding, and is written once per change", () => {
    save(PROVIDER, URL_A, ["plain-model", NEW_ID]);
    const text = readFileSync(file(), "utf8");
    expect(text).not.toContain("vendor.invalid");
    expect(text).not.toContain("plain-model");
    if (process.platform !== "win32") expect(statSync(file()).mode & 0o777).toBe(0o600);
    writeFileSync(file(), `${text}  `);
    save(PROVIDER, URL_A, [NEW_ID, "another-plain-model"]);
    expect(readFileSync(file(), "utf8")).toBe(`${text}  `);
  });

  test("a provider without slash ids never creates it", () => {
    save(PROVIDER, URL_A, ["plain-model"]);
    expect(existsSync(file())).toBe(false);
  });

  test("an entry saved by another process is kept", () => {
    save(PROVIDER, URL_A, [NEW_ID]);
    const other = JSON.parse(readFileSync(file(), "utf8"));
    other.providers.push({ ...other.providers[0], name: "other-vendor" });
    writeFileSync(file(), JSON.stringify(other));
    save(PROVIDER, URL_A, [NEW_ID, "x/y"]);
    resetLiveModelIdsForTests();
    expect(saved("other-vendor", URL_A)).toEqual([NEW_ID]);
    expect(saved(PROVIDER, URL_A)).toEqual([NEW_ID, "x/y"]);
  });

  test.each([
    ["not JSON", "{"], ["another version", JSON.stringify({ version: 2, providers: [] })], ["null", "null"],
    ["bad rows", JSON.stringify({ version: 1, providers: [null, 1, { name: PROVIDER }, { name: PROVIDER, destination: "x", ids: [null, 4] }] })],
  ])("a damaged file is ignored: %s", (_name, content) => {
    writeFileSync(file(), content);
    expect(routed(config(), ENCODED)).toBe(ENCODED);
    save(PROVIDER, URL_A, [NEW_ID]);
    resetLiveModelIdsForTests();
    expect(routed(config(), ENCODED)).toBe(NEW_ID);
  });

  test("a save that failed or was lost is repaired by the next discovery of the same list", () => {
    mkdirSync(file());
    save(PROVIDER, URL_A, [NEW_ID]);
    rmSync(file(), { recursive: true });
    save(PROVIDER, URL_A, [NEW_ID]);
    resetLiveModelIdsForTests();
    expect(routed(config(), ENCODED)).toBe(NEW_ID);
    rmSync(file());
    save(PROVIDER, URL_A, [NEW_ID]);
    expect(existsSync(file())).toBe(true);
  });

  test("a discovery that began under another home writes nothing", () => {
    const other = join(home, "other");
    mkdirSync(other);
    save(PROVIDER, URL_A, [NEW_ID], other);
    expect(existsSync(join(other, "live-model-ids.json"))).toBe(false);
    expect(existsSync(file())).toBe(false);
  });

  test("a clash beyond the size limit is still not guessed", () => {
    save(PROVIDER, URL_A, [...Array.from({ length: 2_000 }, (_, i) => `v/m${i}`), "v-m0"]);
    restart();
    expect(routed(config(), "v-m0")).toBe("v-m0");
    expect(routed(config(), "v-m1")).toBe("v/m1");
  });

  test.each([
    ["too many ids", (row: object) => [{ ...row, ids: Array.from({ length: 2_001 }, (_, i) => `v/m${i}`) }]],
    ["too many providers", (row: object) => Array.from({ length: 257 }, (_, i) => ({ ...row, name: i ? `p${i}` : PROVIDER }))],
    ["a provider twice", (row: object) => [row, row]],
    ["a control character", (row: object) => [{ ...row, ids: [NEW_ID, "vendor/evil\u0000model"] }]],
    ["one bad row after a good one", (row: object) => [row, { name: "other" }]],
  ])("a file with %s is ignored as a whole and replaced by the next list", (_name, rows) => {
    save(PROVIDER, URL_A, [NEW_ID]);
    const good = JSON.parse(readFileSync(file(), "utf8")).providers[0];
    writeFileSync(file(), JSON.stringify({ version: 1, providers: rows(good) }));
    restart();
    expect(saved(PROVIDER, URL_A)).toEqual([]);
    save(PROVIDER, URL_A, [NEW_ID]);
    restart();
    expect(saved(PROVIDER, URL_A)).toEqual([NEW_ID]);
    expect(JSON.parse(readFileSync(file(), "utf8")).providers).toHaveLength(1);
  });

  test("a file above the size limit is ignored", () => {
    save(PROVIDER, URL_A, [NEW_ID]);
    writeFileSync(file(), readFileSync(file(), "utf8") + " ".repeat(1024 * 1024));
    restart();
    expect(saved(PROVIDER, URL_A)).toEqual([]);
  });

  test("ids and providers are bounded, and odd provider names are plain keys", () => {
    save("__proto__", URL_A, [NEW_ID]);
    save("constructor", URL_A, [NEW_ID]);
    expect(saved("toString", URL_A)).toEqual([]);
    save(PROVIDER, URL_A, [`v/${"x".repeat(300)}`, ...Array.from({ length: 2_500 }, (_, i) => `v/m${i}`)]);
    resetLiveModelIdsForTests();
    expect(saved("constructor", URL_A)).toEqual([NEW_ID]);
    expect(saved(PROVIDER, URL_A)).toHaveLength(2_000);
  });
});
