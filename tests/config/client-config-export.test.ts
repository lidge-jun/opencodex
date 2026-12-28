import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  ClientPathError,
  EXPORT_CLIENTS,
  EXPORT_CLIENT_IDS,
  OPENCODE_API_KEY_ENV,
  OPENCODE_API_KEY_ENV_REF,
  LOOPBACK_API_KEY_PLACEHOLDER,
  buildClientConfig,
  buildClientContribution,
  buildClientConfigText,
  isExportClientId,
  normalizeExportModels,
  opencodeProviderBlocks,
  ompModelsConfigPath,
  type DshGeneratedConfig,
  type ExportContext,
  type ExportModel,
  type OpencodeGeneratedConfig,
  type PiGeneratedConfig,
} from "../../src/clients/config-export";
import { buildOpencodeProviderBlockFromCatalog, opencodeCatalogFromProxyRows, opencodeGlobalConfigPath } from "../../src/cli/opencode";
import { exportModelsFromProxyRows } from "../../src/cli/export-command";
import { catalogHintsFromModelsApiItem } from "../../src/codex/catalog/provider-fetch";
import { knownToolsSupport } from "../../src/clients/config-export/contracts";
import { attachNestedSelectors } from "../../src/clients/config-export/nested-selectors";
import { routeModel } from "../../src/router";
import { resolveResponsesCodexAuth } from "../../src/server/responses/core-auth";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { clearMainAccountInfoCache } from "../../src/codex/main-account-cache";
import { clearCodexUpstreamHealth, clearThreadAccountMap } from "../../src/codex/routing";
import { clearAccountQuota } from "../../src/codex/quota";
import { tryAdmitTurn } from "../../src/server/lifecycle";
import type { OcxConfig } from "../../src/types";
import { configSchema } from "../../src/config/schema/config-schema";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import * as facade from "../../src/clients/config-export";
import { OPENCODE_PROVIDER_BLOCK_DEFAULT_CONFIG as leafDefaultConfig } from "../../src/clients/config-export/constants";
import { normalizeExportModels as leafNormalizeExportModels } from "../../src/clients/config-export/model-metadata";
import * as omp from "../../src/clients/config-export/omp";
import * as dsh from "../../src/clients/config-export/dsh";
import * as mcode from "../../src/clients/config-export/mcode";
import * as raycast from "../../src/clients/config-export/raycast";
import * as zcode from "../../src/clients/config-export/zcode";

/**
 * Fixture covering the four rows that exercise every emission branch: native,
 * routed-with-displayName, missing context window, and a context window below the
 * schema output budget (which must clamp).
 */
const FIXTURE: ExportModel[] = [
  { namespaced: "gpt-5.6-luna", native: true, provider: "openai", id: "gpt-5.6-luna", contextWindow: 272_000 },
  { namespaced: "anthropic/claude-opus-5", provider: "anthropic", id: "claude-opus-5", contextWindow: 200_000, displayName: "Claude Opus 5" },
  { namespaced: "custom/no-context", provider: "custom", id: "no-context" },
  { namespaced: "tiny/small-ctx", provider: "tiny", id: "small-ctx", contextWindow: 8_000 },
];

const BASE_URL = "http://127.0.0.1:10100/v1";

function ctx(extra?: Partial<ExportContext>): ExportContext {
  return { baseUrl: BASE_URL, models: FIXTURE, ...extra };
}

function cfg(extra?: Partial<OcxConfig>): OcxConfig {
  return {
    port: 10100,
    hostname: "127.0.0.1",
    defaultProvider: "mock",
    providers: { mock: { adapter: "openai-chat", baseUrl: "http://127.0.0.1/v1" } },
    ...extra,
  } as OcxConfig;
}

/**
 * Based on `buildOpencodeProviderBlockFromCatalog` before the serializer moved to
 * src/clients/config-export.ts, for the fixture above at port 10100 / 127.0.0.1. Inlined
 * rather than read from a file so the assertion survives without scratch state.
 *
 * Updated for authoritative output limits (#5828). The builder reproduces this; the client-config path adds a
 * dedupe+sort precondition, so it is compared entry-by-entry against the same truth.
 */
const GOLDEN_OPENCODE_BLOCK = JSON.parse(
  '{"npm":"@ai-sdk/openai","name":"OpenCodex","options":{"baseURL":"http://127.0.0.1:10100/v1","apiKey":"{env:OPENCODEX_OPENCODE_API_KEY}"},"models":{"gpt-5.6-luna":{"name":"gpt-5.6-luna (native)","limit":{"context":272000,"output":128000}},"anthropic/claude-opus-5":{"name":"Claude Opus 5 (anthropic)","limit":{"context":200000,"output":128000}},"custom/no-context":{"name":"no-context (custom)"},"tiny/small-ctx":{"name":"small-ctx (tiny)","limit":{"context":8000,"output":8000}}}}',
) as {
  npm: string;
  name: string;
  options: Record<string, unknown>;
  models: Record<string, { name: string; limit?: { context: number; output: number } }>;
};

function opencodeConfig(context: ExportContext = ctx()): OpencodeGeneratedConfig {
  return buildClientConfig("opencode", context) as OpencodeGeneratedConfig;
}

test("OpenCode selects the protocol for each concrete model in both config generations", () => {
  const models: ExportModel[] = [
    { namespaced: "mock/chat", provider: "mock", id: "chat", supportsReasoning: true, fastRowAvailable: true },
    { namespaced: "mock/responses", provider: "mock", id: "responses", supportsReasoning: true },
    { namespaced: "deepseek/deepseek-flash", provider: "deepseek", id: "deepseek-flash" },
    { namespaced: "oauth/model", provider: "oauth", id: "model" },
    { namespaced: "combo/dynamic", provider: "combo", id: "dynamic" },
    { namespaced: "unknown/cold", provider: "unknown", id: "cold" },
  ];
  const doc = opencodeConfig(ctx({ models, config: cfg({
    providers: {
      mock: { adapter: "openai-chat", baseUrl: "http://127.0.0.1/v1", allowPrivateNetwork: true,
        modelAdapters: { responses: "openai-responses" } },
      deepseek: { adapter: "openai-chat", baseUrl: "https://api.deepseek.com" },
      oauth: { adapter: "openai-chat", baseUrl: "https://example.com/v1", authMode: "oauth" },
    },
  }) }));
  const v1 = doc.provider.opencodex!;
  const v2 = doc.providers.opencodex!;
  expect(v1.npm).toBe("@ai-sdk/openai");
  expect(v2.package).toBe("@opencode/ai/providers/openai-compatible-responses");
  expect(v1.models["mock/chat"]).toMatchObject({
    provider: { npm: "@ai-sdk/openai-compatible" }, interleaved: { field: "reasoning_content" },
  });
  expect(v2.models["mock/chat"]).toMatchObject({
    package: "@opencode/ai/providers/openai-compatible", compatibility: { reasoningField: "reasoning_content" },
  });
  for (const key of ["mock/chat--fast", ...models.slice(1).map(model => model.namespaced)]) {
    expect(v1.models[key]).not.toBeUndefined();
    expect(v1.models[key]!.provider).toBeUndefined();
    expect(v1.models[key]!.interleaved).toBeUndefined();
    expect(v2.models[key]).not.toBeUndefined();
    expect(v2.models[key]!.package).toBeUndefined();
    expect(v2.models[key]!.compatibility).toBeUndefined();
  }
});

test("OpenCode managed document drops native rows in Codex Direct and keeps them in pool", () => {
  // Direct forwards the caller's own bearer while opencode sends the proxy key, so a native
  // row would only answer 401. The launcher, Pi and DSH already omit them; the managed
  // integration writes the same client's file and must agree, or an applied config lists a
  // model that fails when selected.
  const models: ExportModel[] = [
    { namespaced: "gpt-5.6-luna", provider: "openai", id: "gpt-5.6-luna", native: true, fastRowAvailable: true },
    { namespaced: "openai/gpt-routed", provider: "openai", id: "gpt-routed" },
    { namespaced: "safe/model", provider: "safe", id: "model" },
  ];
  const direct = cfg({
    providers: {
      openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", codexAccountMode: "direct" },
      safe: { adapter: "openai-chat", baseUrl: "https://safe.example/v1" },
    },
  });

  const routedKeys = ["openai/gpt-routed", "safe/model"];
  const directDoc = opencodeConfig(ctx({ models, config: direct }));
  for (const block of [directDoc.provider.opencodex!.models, directDoc.providers.opencodex!.models]) {
    // The synthetic Fast row inherits the native flag, so it must go with its parent.
    expect(Object.keys(block).sort()).toEqual(routedKeys);
  }

  const pool = cfg({ ...direct, providers: { ...direct.providers, openai: { ...direct.providers.openai!, codexAccountMode: "pool" } } });
  const poolDoc = opencodeConfig(ctx({ models, config: pool }));
  for (const block of [poolDoc.provider.opencodex!.models, poolDoc.providers.opencodex!.models]) {
    expect(Object.keys(block).sort()).toEqual(["gpt-5.6-luna", "gpt-5.6-luna--fast", ...routedKeys].sort());
  }
});

test("OpenCode, Pi-family (pi/prime/aside/omo/gentle-shell), and DSH drop bare native rows and keep account-qualified rows in Direct mode", () => {
  // Bare native `gpt-*` rows require a caller-owned bearer in Codex Direct and 401 for
  // proxy-key / loopback clients. Account-qualified `<namespace>/gpt-*` rows route with
  // `codexAccountMode: "pool"` and a fixed account, so every proxy-key/loopback export
  // keeps them while omitting only the bare form.
  const models: ExportModel[] = [
    { namespaced: "gpt-5.6-luna", provider: "openai", id: "gpt-5.6-luna", native: true, fastRowAvailable: true, contextWindow: 128_000 },
    { namespaced: "main/gpt-5.6-luna", provider: "openai", id: "main/gpt-5.6-luna", native: true, fastRowAvailable: true, contextWindow: 128_000 },
    { namespaced: "work/gpt-5.6-luna", provider: "openai", id: "work/gpt-5.6-luna", native: true, fastRowAvailable: true, contextWindow: 128_000 },
    { namespaced: "safe/model", provider: "safe", id: "model", contextWindow: 128_000 },
  ];
  const direct = cfg({
    codexAccountNamespaces: { main: "__main__", work: "acct_work" },
    providers: {
      openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", codexAccountMode: "direct" },
      safe: { adapter: "openai-chat", baseUrl: "https://safe.example/v1" },
    },
  });
  const pool = cfg({
    ...direct,
    providers: { ...direct.providers, openai: { ...direct.providers.openai!, codexAccountMode: "pool" } },
  });
  const directExpected = [
    "main/gpt-5.6-luna", "main/gpt-5.6-luna--fast",
    "safe/model",
    "work/gpt-5.6-luna", "work/gpt-5.6-luna--fast",
  ];
  const poolExpected = ["gpt-5.6-luna", "gpt-5.6-luna--fast", ...directExpected].sort();

  const doc = opencodeConfig(ctx({ models, config: direct }));
  for (const block of [doc.provider.opencodex!.models, doc.providers.opencodex!.models]) {
    expect(Object.keys(block).sort()).toEqual(directExpected);
  }

  for (const client of ["pi", "prime", "aside", "omo", "gentle-shell"] as const) {
    const directExport = buildClientConfig(client, ctx({ models, config: direct })) as PiGeneratedConfig;
    expect(directExport.providers.opencodex.models.map(m => m.id).sort()).toEqual(directExpected);
    const directContrib = buildClientContribution(client, ctx({ models, config: direct }));
    const contribModels = (directContrib.fragments[0]!.value as { models: Array<{ id: string }> }).models;
    expect(contribModels.map(m => m.id).sort()).toEqual(directExpected);

    const poolExport = buildClientConfig(client, ctx({ models, config: pool })) as PiGeneratedConfig;
    expect(poolExport.providers.opencodex.models.map(m => m.id).sort()).toEqual(poolExpected);
  }

  const dsh = dshConfig(ctx({ models, config: direct }));
  expect(dsh["llm-pi-ai"].providers.opencodex!.models.map(m => m.id).sort()).toEqual(directExpected);

  // OMP, WorkBuddy / WorkBuddy AI, Gajae, and every other exported client in EXPORT_CLIENT_IDS
  // also drop bare native rows in Codex Direct mode while keeping account-qualified rows.
  const omp = buildClientConfig("omp", ctx({ models, config: direct })) as { providers: { opencodex: { models: Array<{ id: string }> } } };
  expect(omp.providers.opencodex.models.map(m => m.id).sort()).toEqual(directExpected);
  const gajae = buildClientConfig("gajae", ctx({ models, config: direct })) as { providers: { opencodex: { models: Array<{ id: string }> } } };
  expect(gajae.providers.opencodex.models.map(m => m.id).sort()).toEqual(directExpected);
  for (const wbClient of ["workbuddy", "workbuddy-ai"] as const) {
    const wb = buildClientConfig(wbClient, ctx({ models, config: direct })) as { models: Array<{ id: string }> };
    expect(wb.models.map(m => m.id).sort()).toEqual(directExpected);
  }
  for (const client of EXPORT_CLIENT_IDS.filter(id => id !== "gemini-cli")) {
    const text = buildClientConfigText(client, ctx({ models, config: direct })).text;
    expect(text).not.toContain('"gpt-5.6-luna"');
    expect(text).not.toContain("id: gpt-5.6-luna\n");
    expect(text).toContain("work/gpt-5.6-luna");
    expect(text).toContain("safe/model");
  }
});

test("HTTP-layer Direct-mode auth resolution across loopback, dedicated proxy key, proxy bearer, and caller Codex JWT", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ocx-direct-cred-routing-"));
  const oldCodex = process.env.CODEX_HOME;
  const oldOcx = process.env.OPENCODEX_HOME;
  process.env.CODEX_HOME = dir;
  process.env.OPENCODEX_HOME = dir;
  clearThreadAccountMap();
  clearCodexUpstreamHealth();
  clearAccountQuota();
  clearMainAccountInfoCache();
  try {
    const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const makeJwt = (sub: string, accountId: string) =>
      `${part({ alg: "none" })}.${part({ sub, exp: Math.floor(Date.now() / 1000) + 3600, "https://api.openai.com/auth": { chatgpt_account_id: accountId } })}.sig`;

    const callerJwt = makeJwt("caller-user", "acct-caller-distinct");
    const storedMainJwt = makeJwt("stored-main-user", "acct-stored-main-distinct");
    const storedWorkJwt = makeJwt("stored-work-user", "acct-stored-work-distinct");
    const proxySecret = "ocx-proxy-admission-secret-distinct";

    writeFileSync(join(dir, "auth.json"), JSON.stringify({
      tokens: { access_token: storedMainJwt, refresh_token: "fake-main-refresh", account_id: "acct-stored-main-distinct" },
    }));
    clearMainAccountInfoCache();
    saveCodexAccountCredential("acct_work", {
      accessToken: storedWorkJwt,
      refreshToken: "fake-work-refresh",
      expiresAt: Date.now() + 3600_000,
      chatgptAccountId: "acct-stored-work-distinct",
    });

    const directConfig = cfg({
      codexAccounts: [{ id: "acct_work", email: "work@example.test", chatgptAccountId: "acct-stored-work-distinct", isMain: false }],
      codexAccountNamespaces: { main: "__main__", work: "acct_work" },
      providers: {
        openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", codexAccountMode: "direct" },
      },
    });

    const resolveHttp = async (model: string, headers: Record<string, string>, admission?: { kind: "configured"; keyId: string; source: "dedicated" | "bearer" }) => {
      const lease = tryAdmitTurn();
      expect(lease).not.toBeNull();
      try {
        const route = routeModel(directConfig, model);
        const req = new Request("http://127.0.0.1:10100/v1/responses", { method: "POST", headers });
        return {
          route,
          result: await resolveResponsesCodexAuth(req, directConfig, route, {
            admission,
            turnAdmissionLease: lease!,
          }),
        };
      } finally {
        lease?.release();
      }
    };

    // 1. Loopback placeholder (Pi/Prime/Aside/omo/Gentle Shell/OpenCode/OMP/WorkBuddy/Gajae on loopback):
    //    - bare `gpt-5.6-luna` stays in caller-Direct mode without substituting stored credentials
    //      (so the placeholder key reaches upstream and 401s — why exports omit bare Direct rows);
    //    - `main/gpt-5.6-luna` resolves to stored `main-pool` with storedMainJwt;
    //    - `work/gpt-5.6-luna` resolves to exact stored `acct_work` with storedWorkJwt.
    const loopbackBare = await resolveHttp("gpt-5.6-luna", { authorization: `Bearer ${LOOPBACK_API_KEY_PLACEHOLDER}` });
    expect(loopbackBare.route.codexAccountMode).toBe("direct");
    expect(loopbackBare.result.ok).toBe(true);
    if (loopbackBare.result.ok) {
      expect(loopbackBare.result.authCtx).toMatchObject({ kind: "main", accountId: null });
      expect(loopbackBare.result.substituteMainCredential).toBe(false);
      expect(loopbackBare.result.headers.get("authorization")).toBe(`Bearer ${LOOPBACK_API_KEY_PLACEHOLDER}`);
      expect(loopbackBare.result.headers.get("authorization")).not.toContain(storedMainJwt);
      expect(loopbackBare.result.headers.get("authorization")).not.toContain(storedWorkJwt);
    }

    const loopbackMain = await resolveHttp("main/gpt-5.6-luna", { authorization: `Bearer ${LOOPBACK_API_KEY_PLACEHOLDER}` });
    expect(loopbackMain.result.ok).toBe(true);
    if (loopbackMain.result.ok) {
      expect(loopbackMain.result.authCtx).toMatchObject({ kind: "main-pool", accountId: "__main__", fixedAccount: true });
      expect(loopbackMain.result.headers.get("authorization")).toBe(`Bearer ${storedMainJwt}`);
      expect(loopbackMain.result.headers.get("chatgpt-account-id")).toBe("acct-stored-main-distinct");
    }

    const loopbackWork = await resolveHttp("work/gpt-5.6-luna", { authorization: `Bearer ${LOOPBACK_API_KEY_PLACEHOLDER}` });
    expect(loopbackWork.result.ok).toBe(true);
    if (loopbackWork.result.ok) {
      expect(loopbackWork.result.authCtx).toMatchObject({ kind: "pool", accountId: "acct_work", fixedAccount: true });
      expect(loopbackWork.result.headers.get("authorization")).toBe(`Bearer ${storedWorkJwt}`);
      expect(loopbackWork.result.headers.get("chatgpt-account-id")).toBe("acct-stored-work-distinct");
    }

    // 2. Dedicated proxy admission header (`x-opencodex-api-key`, OpenCode non-loopback path):
    //    - bare `gpt-5.6-luna` never substitutes stored credentials or leaks proxySecret;
    //    - `work/gpt-5.6-luna` resolves strictly to stored `acct_work` and never leaks proxySecret.
    const dedicatedAdmission = { kind: "configured" as const, keyId: "k1", source: "dedicated" as const };
    const dedicatedBare = await resolveHttp("gpt-5.6-luna", {
      "x-opencodex-api-key": proxySecret,
      authorization: `Bearer ${LOOPBACK_API_KEY_PLACEHOLDER}`,
    }, dedicatedAdmission);
    expect(dedicatedBare.result.ok).toBe(true);
    if (dedicatedBare.result.ok) {
      expect(dedicatedBare.result.authCtx).toMatchObject({ kind: "main", accountId: null });
      expect(dedicatedBare.result.substituteMainCredential).toBe(false);
      expect(dedicatedBare.result.headers.get("authorization")).toBe(`Bearer ${LOOPBACK_API_KEY_PLACEHOLDER}`);
      expect(dedicatedBare.result.headers.get("authorization")).not.toContain(storedMainJwt);
      expect(dedicatedBare.result.headers.get("authorization")).not.toContain(proxySecret);
    }

    const dedicatedWork = await resolveHttp("work/gpt-5.6-luna", {
      "x-opencodex-api-key": proxySecret,
      authorization: `Bearer ${LOOPBACK_API_KEY_PLACEHOLDER}`,
    }, dedicatedAdmission);
    expect(dedicatedWork.result.ok).toBe(true);
    if (dedicatedWork.result.ok) {
      expect(dedicatedWork.result.headers.get("authorization")).toBe(`Bearer ${storedWorkJwt}`);
      expect(dedicatedWork.result.headers.get("authorization")).not.toContain(proxySecret);
    }

    // 3. Proxy bearer admission (`Authorization: Bearer <proxySecret>`, admission.source === "bearer"):
    //    - bare `gpt-5.6-luna` substitutes stored main credential (never forwards proxySecret);
    //    - `work/gpt-5.6-luna` resolves strictly to stored `acct_work` (never stored main or proxySecret).
    const bearerAdmission = { kind: "configured" as const, keyId: "k1", source: "bearer" as const };
    const bearerBare = await resolveHttp("gpt-5.6-luna", { authorization: `Bearer ${proxySecret}` }, bearerAdmission);
    expect(bearerBare.result.ok).toBe(true);
    if (bearerBare.result.ok) {
      expect(bearerBare.result.substituteMainCredential).toBe(true);
      expect(bearerBare.result.headers.get("authorization")).toBe(`Bearer ${storedMainJwt}`);
      expect(bearerBare.result.headers.get("authorization")).not.toContain(proxySecret);
    }

    const bearerWork = await resolveHttp("work/gpt-5.6-luna", { authorization: `Bearer ${proxySecret}` }, bearerAdmission);
    expect(bearerWork.result.ok).toBe(true);
    if (bearerWork.result.ok) {
      expect(bearerWork.result.authCtx).toMatchObject({ kind: "pool", accountId: "acct_work", fixedAccount: true });
      expect(bearerWork.result.headers.get("authorization")).toBe(`Bearer ${storedWorkJwt}`);
    }

    // 4. Caller carrying its own distinct Codex JWT:
    //    - `work/gpt-5.6-luna` (non-main namespace) uses exact stored `acct_work` (never callerJwt);
    //    - `main/gpt-5.6-luna` preserves the pre-existing #7410 caller-owned `main` contract (`callerJwt`).
    const callerHeaders = { authorization: `Bearer ${callerJwt}`, "chatgpt-account-id": "acct-caller-distinct" };
    const callerWork = await resolveHttp("work/gpt-5.6-luna", callerHeaders);
    expect(callerWork.result.ok).toBe(true);
    if (callerWork.result.ok) {
      expect(callerWork.result.authCtx).toMatchObject({ kind: "pool", accountId: "acct_work", fixedAccount: true });
      expect(callerWork.result.headers.get("authorization")).toBe(`Bearer ${storedWorkJwt}`);
      expect(callerWork.result.headers.get("chatgpt-account-id")).toBe("acct-stored-work-distinct");
    }

    const callerMain = await resolveHttp("main/gpt-5.6-luna", callerHeaders);
    expect(callerMain.result.ok).toBe(true);
    if (callerMain.result.ok) {
      expect(callerMain.result.authCtx).toMatchObject({ kind: "main", accountId: null });
      expect(callerMain.result.headers.get("authorization")).toBe(`Bearer ${callerJwt}`);
      expect(callerMain.result.headers.get("chatgpt-account-id")).toBe("acct-caller-distinct");
    }
  } finally {
    clearThreadAccountMap();
    clearCodexUpstreamHealth();
    clearAccountQuota();
    clearMainAccountInfoCache();
    if (oldCodex === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = oldCodex;
    if (oldOcx === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = oldOcx;
    removeTreeWithRetry(dir);
  }
});

function piConfig(context: ExportContext = ctx()): PiGeneratedConfig {
  return buildClientConfig("pi", context) as PiGeneratedConfig;
}

function dshConfig(context: ExportContext = ctx()): DshGeneratedConfig {
  return buildClientConfig("dsh", context) as DshGeneratedConfig;
}

describe("split config-export public facade", () => {
  test("keeps canonical singleton and registry function identities", () => {
    expect(facade.OPENCODE_PROVIDER_BLOCK_DEFAULT_CONFIG).toBe(leafDefaultConfig);
    expect(facade.normalizeExportModels).toBe(leafNormalizeExportModels);
    const leaves = [
      ["omp", omp.buildOmpClientConfig, omp.summarizeOmp, omp.buildOmpContribution],
      ["dsh", dsh.buildDshClientConfig, dsh.summarizeDsh, dsh.buildDshContribution],
      ["mcode", mcode.buildMcodeClientConfig, mcode.summarizeMcode, mcode.buildMcodeContribution],
      ["zcode", zcode.buildZcodeClientConfig, zcode.summarizeZcode, zcode.buildZcodeContribution],
      ["raycast", raycast.buildRaycastClientConfig, raycast.summarizeRaycast, raycast.buildRaycastContribution],
    ] as const;
    for (const [id, build, summarize, contribute] of leaves) {
      expect(EXPORT_CLIENTS[id].build).toBe(build);
      expect(EXPORT_CLIENTS[id].summarize).toBe(summarize);
      expect(EXPORT_CLIENTS[id].buildContribution).toBe(contribute);
    }
  });

  test("preserves each moved format's serialized fields, order and owned fragment", () => {
    const context = ctx({ models: [{
      namespaced: "test/known", provider: "test", id: "known", contextWindow: 8192,
      inputModalities: ["text", "image"], reasoningEfforts: ["none", "high"],
    }] });
    const cases = [
      ["omp", ["providers", "opencodex"], '{"providers":{"opencodex":{"baseUrl":"http://127.0.0.1:10100/v1","api":"openai-completions","apiKey":"opencodex-loopback","models":[{"id":"test/known","name":"known (test)","input":["text","image"],"contextWindow":8192,"maxTokens":8192,"reasoning":true,"thinking":{"mode":"effort","efforts":["high"]}}]}}}'],
      ["dsh", ["llm-pi-ai", "providers", "opencodex"], '{"llm-pi-ai":{"providers":{"opencodex":{"displayName":"OpenCodex","api":"openai-responses","baseURL":"http://127.0.0.1:10100/v1","headers":{"Authorization":"Bearer ocx_data_dsh"},"models":[{"id":"test/known","name":"known (test)","input":["text","image"],"contextWindow":8192,"reasoningEfforts":{"high":"high"}}]}}}}'],
      ["mcode", ["custom_provider", "opencodex"], '{"custom_provider":{"opencodex":{"name":"OpenCodex","kind":"custom","enabled":true,"api":"anthropic-messages","options":{"apiKey":"opencodex-loopback","baseURL":"http://127.0.0.1:10100","authMode":"api-key"},"models":{"test/known":{"limit":{"context":8192},"thinking":{"effortOptions":["high"]}}}}}}'],
      ["zcode", ["provider", "opencodex"], '{"provider":{"opencodex":{"name":"OpenCodex","kind":"openai","enabled":true,"source":"custom","options":{"apiKey":"opencodex-loopback","baseURL":"http://127.0.0.1:10100/v1","apiKeyRequired":true},"models":{"test/known":{"name":"known (test)","modalities":{"input":["text","image"],"output":["text"]},"limit":{"context":8192},"reasoning":{"enabled":true,"variants":["high"]}}}}}}'],
    ] as const;
    for (const [id, path, expectedBytes] of cases) {
      const built = buildClientConfigText(id, context);
      expect(JSON.stringify(built.document)).toBe(expectedBytes);
      expect(EXPORT_CLIENTS[id].summarize(built.document)).toEqual({ modelCount: 1, modelsWithoutLimits: 0 });
      const expectedDocument = JSON.parse(expectedBytes);
      const expectedValue = path.reduce((value, key) => value[key], expectedDocument);
      expect(facade.buildClientContribution(id, context)).toEqual({
        clientId: id, fragments: [{ path, value: expectedValue }],
      });
      if (id === "zcode") {
        expect(built.format).toBe("json");
        expect(built.text).toBe(JSON.stringify(expectedDocument, null, 2) + "\n");
      }
    }
  });
});


describe("relocated OpenCode serializer (accept criterion 1)", () => {
  test("the builder reproduces the updated golden byte-for-byte", () => {
    const block = buildOpencodeProviderBlockFromCatalog(10100, FIXTURE, "127.0.0.1");
    expect(JSON.stringify(block)).toBe(JSON.stringify(GOLDEN_OPENCODE_BLOCK));
  });

  test("buildClientConfig('opencode') emits the same entries as the golden", () => {
    const block = opencodeConfig().provider.opencodex!;
    expect(block.npm).toBe(GOLDEN_OPENCODE_BLOCK.npm);
    expect(block.name).toBe(GOLDEN_OPENCODE_BLOCK.name);
    expect(block.options).toEqual(GOLDEN_OPENCODE_BLOCK.options);
    // Sort order differs from the golden by design (dedupe+sort precondition); the
    // per-entry values are the truth being preserved.
    expect(Object.keys(block.models).sort()).toEqual(Object.keys(GOLDEN_OPENCODE_BLOCK.models).sort());
    for (const [key, expected] of Object.entries(GOLDEN_OPENCODE_BLOCK.models)) {
      expect(block.models[key]).toEqual(expected);
    }
  });

  test("carries the V1 schema and only the opencodex provider key", () => {
    const config = opencodeConfig();
    expect(config.$schema).toBe("https://opencode.ai/config.json");
    expect(Object.keys(config.provider)).toEqual(["opencodex"]);
  });

  test("a non-loopback bind moves admission to the header branch", () => {
    const block = opencodeConfig(ctx({ config: cfg({ hostname: "0.0.0.0" }) })).provider.opencodex!;
    expect(block.options.apiKey).toBe(LOOPBACK_API_KEY_PLACEHOLDER);
    expect(block.options.headers).toEqual({ "x-opencodex-api-key": OPENCODE_API_KEY_ENV_REF });
  });

  test("a loopback bind keeps the apiKey branch", () => {
    const block = opencodeConfig(ctx({ config: cfg({ hostname: "127.0.0.1" }) })).provider.opencodex!;
    expect(block.options.apiKey).toBe(OPENCODE_API_KEY_ENV_REF);
    expect(block.options.headers).toBeUndefined();
  });

  test("the label carries the provider suffix, not a bare display name", () => {
    const models = opencodeConfig().provider.opencodex!.models;
    expect(models["gpt-5.6-luna"]!.name).toBe("gpt-5.6-luna (native)");
    expect(models["anthropic/claude-opus-5"]!.name).toBe("Claude Opus 5 (anthropic)");
    expect(models["custom/no-context"]!.name).toBe("no-context (custom)");
  });

  test("a catalog row with no provider falls back to the routed label", () => {
    // Nullish fallback, preserved verbatim from the pre-move builder: an ABSENT provider
    // becomes "routed", while an empty string is passed through unchanged.
    const block = buildOpencodeProviderBlockFromCatalog(10100, [
      { namespaced: "mystery", id: "mystery" },
      { namespaced: "blank", id: "blank", provider: "" },
    ], "127.0.0.1");
    expect(block.models["mystery"]!.name).toBe("mystery (routed)");
    expect(block.models["blank"]!.name).toBe("blank ()");
  });

  test("a row whose id is absent labels from the namespaced selector", () => {
    const block = buildOpencodeProviderBlockFromCatalog(10100, [
      { namespaced: "acme/only-namespaced", provider: "acme" },
    ], "127.0.0.1");
    expect(block.models["acme/only-namespaced"]!.name).toBe("acme/only-namespaced (acme)");
  });

  test("a non-positive or non-finite context window drops the limit block entirely", () => {
    const block = buildOpencodeProviderBlockFromCatalog(10100, [
      { namespaced: "a/zero", provider: "a", id: "zero", contextWindow: 0 },
      { namespaced: "b/negative", provider: "b", id: "negative", contextWindow: -1 },
      { namespaced: "c/nan", provider: "c", id: "nan", contextWindow: Number.NaN },
    ], "127.0.0.1");
    for (const entry of Object.values(block.models)) {
      expect(entry.limit).toBeUndefined();
    }
  });
});

test("NanoGPT detailed model metadata exports tool support to both OpenCode generations", () => {
  const id = "TEE/test-model";
  const namespaced = "nanogpt/TEE-test-model";
  const hints = catalogHintsFromModelsApiItem("nanogpt", {
    id, context_length: 262144, capabilities: { tool_calling: true },
  });
  expect(hints.capabilities).toContain("tools");
  const model: ExportModel = {
    id, namespaced, provider: "nanogpt", contextWindow: hints.contextWindow,
    supportsTools: knownToolsSupport(hints),
  };
  const doc = opencodeConfig(ctx({ models: [model] }));
  expect(doc.provider.opencodex!.models[namespaced]!.tool_call).toBe(true);
  expect(doc.providers.opencodex!.models[namespaced]!.capabilities?.tools).toBe(true);
  expect(knownToolsSupport(catalogHintsFromModelsApiItem("nanogpt", {
    id, capabilities: { tool_calling: false },
  }))).toBeUndefined();
});

/**
 * Each generation receives the effort dialect it actually consumes: V1 maps and V2 arrays.
 */
describe("OpenCode V2 block (reasoning-effort variants)", () => {
  const LADDER_ROWS: ExportModel[] = [
    // Deliberately out of canonical order, with a duplicate and an unknown value.
    { namespaced: "opencode-go/glm-5.3", provider: "opencode-go", id: "glm-5.3", reasoningEfforts: ["max", "low", "high", "low", "turbo"], contextWindow: 1_000_000 },
    // Both none and minimal reach the proxy as explicit controls.
    { namespaced: "opencode-go/deepseek-v4-flash", provider: "opencode-go", id: "deepseek-v4-flash", reasoningEfforts: ["high", "minimal", "none"], contextWindow: 1_000_000 },
    { namespaced: "opencode-go/no-ladder", provider: "opencode-go", id: "no-ladder", contextWindow: 1_000_000 },
    { namespaced: "opencode-go/empty-ladder", provider: "opencode-go", id: "empty-ladder", reasoningEfforts: [], contextWindow: 1_000_000 },
    // A none-only ladder permits disabling reasoning, not a fabricated positive rung.
    { namespaced: "opencode-go/none-only", provider: "opencode-go", id: "none-only", reasoningEfforts: ["none"], contextWindow: 1_000_000 },
  ];

  function ladderCtx(config: OcxConfig = cfg()): ExportContext {
    return { baseUrl: BASE_URL, models: LADDER_ROWS, config };
  }

  test("one variant per declared effort, in canonical ladder order", () => {
    const models = (buildClientConfig("opencode", ladderCtx()) as OpencodeGeneratedConfig)
      .providers.opencodex!.models;
    expect(models["opencode-go/glm-5.3"]!.variants).toEqual([
      { id: "low", settings: { reasoningEffort: "low" } },
      { id: "high", settings: { reasoningEffort: "high" } },
      { id: "max", settings: { reasoningEffort: "max" } },
    ]);
    expect(models["opencode-go/deepseek-v4-flash"]!.variants).toEqual([
      { id: "none", settings: { reasoningEffort: "none" } },
      { id: "minimal", settings: { reasoningEffort: "minimal" } },
      { id: "high", settings: { reasoningEffort: "high" } },
    ]);
  });

  test("declared `none` remains a selectable explicit off control", () => {
    const models = (buildClientConfig("opencode", ladderCtx()) as OpencodeGeneratedConfig)
      .providers.opencodex!.models;
    const ids = models["opencode-go/deepseek-v4-flash"]!.variants!.map(variant => variant.id);
    expect(ids).toContain("none");
    expect(models["opencode-go/none-only"]!.variants).toEqual([{ id: "none", settings: { reasoningEffort: "none" } }]);
  });

  test("a model without a usable ladder suppresses automatically invented variants", () => {
    const models = (buildClientConfig("opencode", ladderCtx()) as OpencodeGeneratedConfig)
      .providers.opencodex!.models;
    expect(models["opencode-go/no-ladder"]!.variants).toEqual([]);
    expect(models["opencode-go/empty-ladder"]!.variants).toEqual([]);
  });

  test("the legacy block receives an options map instead of native settings arrays", () => {
    const config = buildClientConfig("opencode", ladderCtx()) as OpencodeGeneratedConfig;
    expect(config.provider.opencodex!.models["opencode-go/glm-5.3"]!.variants).toEqual({
      low: { reasoningEffort: "low" }, high: { reasoningEffort: "high" }, max: { reasoningEffort: "max" },
    });
    for (const entry of Object.values(config.provider.opencodex!.models)) expect(entry).not.toHaveProperty("settings");
  });

  test("both blocks describe the same model set and the same connection", () => {
    const config = buildClientConfig("opencode", ladderCtx()) as OpencodeGeneratedConfig;
    const v1 = config.provider.opencodex!;
    const v2 = config.providers.opencodex!;
    expect(Object.keys(v2.models)).toEqual(Object.keys(v1.models));
    expect(v2.settings).toEqual(v1.options);
    // opencode V2 merges both blocks by provider and model id, so the same ids must not
    // produce duplicate picker entries.
    expect(v2.package).toBe("@opencode/ai/providers/openai-compatible-responses");
    for (const [key, entry] of Object.entries(v2.models)) {
      expect(entry.name).toBe(v1.models[key]!.name);
      expect(entry.limit).toEqual(v1.models[key]!.limit);
    }
  });

  test("a non-loopback bind moves admission to the header branch in both blocks", () => {
    const config = buildClientConfig("opencode", ladderCtx(cfg({ hostname: "0.0.0.0" }))) as OpencodeGeneratedConfig;
    const { headers, ...settings } = config.provider.opencodex!.options;
    expect(headers).toEqual({ "x-opencodex-api-key": OPENCODE_API_KEY_ENV_REF });
    expect(settings.apiKey).toBe(LOOPBACK_API_KEY_PLACEHOLDER);
    expect(config.providers.opencodex!.headers).toEqual(headers);
    expect(config.providers.opencodex!.settings).toEqual(settings);
  });
});

describe("Pi serializer (accept criterion 2)", () => {
  test("Pi emits a proven raw nested selector and leaves every unproven row alone", () => {
    const input = ctx({ models: [
      { namespaced: "openrouter/openrouter-free", provider: "openrouter", id: "openrouter/free", fastRowAvailable: true,
        nestedNamespaced: "openrouter/openrouter/free" },
      { namespaced: "openrouter/org-cold", provider: "openrouter", id: "org/cold" },
      { namespaced: "provider/chosen-alias", provider: "provider", id: "org/model" },
      { namespaced: "gpt-5.6-luna", native: true, provider: "openai", id: "gpt-5.6-luna" },
    ] });
    const provider = piConfig(input).providers.opencodex!;
    expect(provider.models.map(model => model.id)).toEqual([
      "gpt-5.6-luna", "openrouter/openrouter/free", "openrouter/openrouter/free--fast", "openrouter/org-cold",
      "provider/chosen-alias",
    ]);
    expect(buildClientContribution("pi", input).fragments[0]!.value).toEqual(provider);
    const omo = buildClientConfig("omo", input) as PiGeneratedConfig;
    expect(omo.providers.opencodex!.models.map(model => model.id)).toEqual([
      "gpt-5.6-luna", "openrouter/openrouter-free", "openrouter/openrouter-free--fast", "openrouter/org-cold",
      "provider/chosen-alias",
    ]);
  });

  test("a flattened management row exports a Pi selector that routes to the native slug", () => {
    const config = cfg({ defaultProvider: "openrouter", providers: {
      openrouter: { adapter: "openai-chat", baseUrl: "https://openrouter.example.test/v1", models: ["openrouter/free"] },
    } });
    const models = attachNestedSelectors(config, exportModelsFromProxyRows([
      { namespaced: "openrouter/openrouter-free", provider: "openrouter", id: "openrouter/free" },
    ], config));
    const selector = piConfig(ctx({ models, config })).providers.opencodex!.models[0]!.id;
    expect(selector).toBe("openrouter/openrouter/free");
    expect(routeModel(config, selector)).toMatchObject({ providerName: "openrouter", modelId: "openrouter/free" });
  });

  test("the serving configuration proves a nested selector, or the encoded key stays (#8172)", () => {
    const nested = (models: string[]) => cfg({ defaultProvider: "acme", providers: {
      acme: { adapter: "openai-chat", baseUrl: "https://acme.example.test/v1", models },
    } });
    const row = { namespaced: "acme/org-model", provider: "acme", id: "org/model" };
    // Proven: the raw spelling reaches the same concrete model, and so does its Fast row.
    expect(attachNestedSelectors(nested(["org/model"]), [{ ...row, fastRowAvailable: true }])[0]!.nestedNamespaced)
      .toBe("acme/org/model");
    // Cold inventory: the encoded key cannot be decoded, so nothing proves the raw one equivalent.
    expect(attachNestedSelectors(nested([]), [row])[0]!.nestedNamespaced).toBeUndefined();
    // A self-namespaced model owns the raw spelling; it must never be handed to the other row.
    const both = attachNestedSelectors(nested(["org/model", "acme/org/model"]), [
      row, { namespaced: "acme/acme-org-model", provider: "acme", id: "acme/org/model" },
    ]);
    expect(both.map(model => model.nestedNamespaced)).toEqual([undefined, "acme/acme/org/model"]);
    // Another row already keyed by the raw spelling keeps it; the candidate is withdrawn.
    const claimed = attachNestedSelectors(nested(["org/model"]), [
      row, { namespaced: "acme/org/model", provider: "other", id: "model" },
    ]);
    expect(claimed[0]!.nestedNamespaced).toBeUndefined();
    // An explicit alias is not an encoded slug, and a stale candidate never survives a reload.
    const reloaded = attachNestedSelectors(nested([]), [
      { namespaced: "acme/chosen", provider: "acme", id: "org/model" },
      { ...row, nestedNamespaced: "acme/org/model" },
    ]);
    expect(reloaded.map(model => model.nestedNamespaced)).toEqual([undefined, undefined]);
  });

  test("models is an array keyed by id, not a keyed object", () => {
    const provider = piConfig().providers.opencodex!;
    expect(Array.isArray(provider.models)).toBe(true);
    expect(provider.models.map(model => model.id)).toEqual([
      "anthropic/claude-opus-5",
      "custom/no-context",
      "gpt-5.6-luna",
      "tiny/small-ctx",
    ]);
  });

  test("provider envelope names the OpenAI-compatible dialect and the loopback placeholder", () => {
    const provider = piConfig().providers.opencodex!;
    expect(provider.baseUrl).toBe(BASE_URL);
    expect(provider.api).toBe("openai-completions");
    expect(provider.apiKey).toBe(LOOPBACK_API_KEY_PLACEHOLDER);
    expect(provider.compat?.sendSessionAffinityHeaders).toBe(true);
    expect(buildClientContribution("pi", ctx()).fragments[0]!.value).toEqual(provider);
  });

  test("tells Pi to send system instead of developer, on export and contribution alike (#5664)", () => {
    // Pi sends `developer` for reasoning models; the native Chat route forwards roles verbatim,
    // and upstreams such as DashScope compatible-mode reject that role with a 400.
    expect(piConfig().providers.opencodex!.compat).toEqual({
      sendSessionAffinityHeaders: true,
      supportsDeveloperRole: false,
    });
    expect(buildClientContribution("pi", ctx()).fragments[0]!.value)
      .toHaveProperty("compat.supportsDeveloperRole", false);
  });

  test("cost is omitted on every entry — zeros would assert routed models are free", () => {
    for (const model of piConfig().providers.opencodex!.models) {
      expect(model).not.toHaveProperty("cost");
    }
    expect(JSON.stringify(piConfig())).not.toContain("cost");
  });

  test("reasoning is emitted only for rows with a non-empty effort ladder", () => {
    // The shared fixture carries no ladder anywhere: every entry stays reasoning-free.
    for (const model of piConfig().providers.opencodex!.models) {
      expect(model).not.toHaveProperty("reasoning");
    }
    const config = piConfig(ctx({
      models: [
        { namespaced: "a/reasoning", provider: "a", id: "reasoning", reasoningEfforts: ["low", "high"] },
        { namespaced: "b/none", provider: "b", id: "none", reasoningEfforts: [] },
        { namespaced: "c/plain", provider: "c", id: "plain" },
        { namespaced: "d/off", provider: "d", id: "off", reasoningEfforts: ["none", "minimal", "low"] },
      ],
    }));
    const models = config.providers.opencodex!.models;
    expect(models.find(model => model.id === "a/reasoning")!.reasoning).toBe(true);
    // Pi's level scale is constrained to the ladder: members map to themselves, everything
    // else (incl. minimal, which the Codex ladder has no equivalent for) is hidden.
    expect(models.find(model => model.id === "a/reasoning")!.thinkingLevelMap).toEqual({
      off: null,
      minimal: null,
      low: "low",
      medium: null,
      high: "high",
      xhigh: null,
      max: null,
    });
    // The none sentinel maps pi's off level to "none" (the proxy omits the parameter);
    // minimal maps to itself.
    expect(models.find(model => model.id === "d/off")!.thinkingLevelMap).toEqual({
      off: "none",
      minimal: "minimal",
      low: "low",
      medium: null,
      high: null,
      xhigh: null,
      max: null,
    });
    // An ultra-only ladder has no exact pi level: pi's max maps to the only declared tier
    // so the model's sole reasoning level is actually selectable.
    const ultraOnly = piConfig(ctx({
      models: [{ namespaced: "e/ultra", provider: "e", id: "ultra", reasoningEfforts: ["ultra"] }],
    }));
    expect(ultraOnly.providers.opencodex!.models[0]!.thinkingLevelMap).toMatchObject({
      max: "ultra",
      off: null,
      minimal: null,
    });
    // An explicit empty ladder is the catalog's "no reasoning" statement; no boolean.
    expect(models.find(model => model.id === "b/none")).not.toHaveProperty("reasoning");
    expect(models.find(model => model.id === "c/plain")).not.toHaveProperty("reasoning");
  });

  test("contextWindow and maxTokens are omitted when the context window is unknown", () => {
    const entry = piConfig().providers.opencodex!.models.find(model => model.id === "custom/no-context")!;
    expect(entry).not.toHaveProperty("contextWindow");
    expect(entry).not.toHaveProperty("maxTokens");
    expect(entry).toEqual({ id: "custom/no-context", name: "no-context (custom)", input: ["text"] });
  });

  test("maxTokens uses the known output limit and clamps to a smaller context window", () => {
    const models = piConfig().providers.opencodex!.models;
    const large = models.find(model => model.id === "gpt-5.6-luna")!;
    expect(large.contextWindow).toBe(272_000);
    expect(large.maxTokens).toBe(128_000);
    const small = models.find(model => model.id === "tiny/small-ctx")!;
    expect(small.contextWindow).toBe(8_000);
    expect(small.maxTokens).toBe(8_000);
  });

  test("input defaults to text and passes through declared modalities", () => {
    const config = piConfig(ctx({
      models: [
        { namespaced: "a/plain", provider: "a", id: "plain" },
        { namespaced: "b/multi", provider: "b", id: "multi", inputModalities: ["text", "image"] },
        { namespaced: "c/empty", provider: "c", id: "empty", inputModalities: [] },
      ],
    }));
    const models = config.providers.opencodex!.models;
    expect(models.find(model => model.id === "a/plain")!.input).toEqual(["text"]);
    expect(models.find(model => model.id === "b/multi")!.input).toEqual(["text", "image"]);
    expect(models.find(model => model.id === "c/empty")!.input).toEqual(["text"]);
  });

  test("Pi reuses the OpenCode label rule verbatim", () => {
    const piNames = piConfig().providers.opencodex!.models.map(model => model.name).sort();
    const opencodeNames = Object.values(opencodeConfig().provider.opencodex!.models)
      .map(entry => entry.name)
      .sort();
    expect(piNames).toEqual(opencodeNames);
  });
});

describe("OMP serializer", () => {
  test("writes the full routed catalog in OMP's models.yml provider shape", () => {
    const built = buildClientConfigText("omp", ctx());
    expect(built.format).toBe("yaml");
    const document = buildClientConfig("omp", ctx()) as PiGeneratedConfig;
    expect(document.providers.opencodex!.models.map(model => model.id)).toEqual([
      "anthropic/claude-opus-5",
      "custom/no-context",
      "gpt-5.6-luna",
      "tiny/small-ctx",
    ]);
    expect(built.text).toContain("providers:");
    expect(built.text).toContain("anthropic/claude-opus-5");
    expect(built.text).toContain("apiKey: opencodex-loopback");
  });

  test("keeps the provider on completions while opting native OpenAI models into Responses", () => {
    const models = [
      {
        namespaced: "gpt-5.6-terra",
        native: true,
        provider: "openai",
        id: "gpt-5.6-terra",
        contextWindow: 272_000,
        inputModalities: ["text", "image"],
        reasoningEfforts: ["low", "high"],
        defaultReasoningEffort: "high",
      },
      {
        namespaced: "command-code/muse-spark-1.2",
        provider: "command-code",
        id: "muse-spark-1.2",
        contextWindow: 128_000,
        reasoningEfforts: ["medium", "xhigh"],
      },
    ] satisfies ExportModel[];
    const document = buildClientConfig("omp", ctx({ models })) as {
      providers: { opencodex: { api: string; models: Array<Record<string, unknown>> } };
    };
    const provider = document.providers.opencodex;
    expect(provider.api).toBe("openai-completions");

    const native = provider.models.find(model => model.id === "gpt-5.6-terra")!;
    expect(native.api).toBe("openai-responses");
    expect(native.input).toEqual(["text", "image"]);
    expect(native.reasoning).toBe(true);
    expect(native.thinking).toEqual({ mode: "effort", efforts: ["low", "high"], defaultLevel: "high" });

    const routed = provider.models.find(model => model.id === "command-code/muse-spark-1.2")!;
    expect(routed).not.toHaveProperty("api");
  });

  test("emits OMP reasoning metadata only for the accepted effort vocabulary", () => {
    const document = buildClientConfig("omp", ctx({
      models: [{
        namespaced: "gpt-5.6-luna",
        native: true,
        provider: "openai",
        id: "gpt-5.6-luna",
        reasoningEfforts: [" LOW ", "high", "ultra", "none", "high"],
        defaultReasoningEffort: "ULTRA",
      }],
    })) as {
      providers: { opencodex: { models: Array<Record<string, unknown>> } };
    };
    const model = document.providers.opencodex.models[0]!;
    expect(model.reasoning).toBe(true);
    expect(model.thinking).toEqual({ mode: "effort", efforts: ["low", "high"] });
  });

  test("does not emit reasoning or thinking when no supported efforts are declared", () => {
    const document = buildClientConfig("omp", ctx({
      models: [{
        namespaced: "command-code/muse-spark-1.2",
        provider: "command-code",
        id: "muse-spark-1.2",
        reasoningEfforts: ["ultra", "none"],
      }],
    })) as {
      providers: { opencodex: { models: Array<Record<string, unknown>> } };
    };
    expect(document.providers.opencodex.models[0]).not.toHaveProperty("reasoning");
    expect(document.providers.opencodex.models[0]).not.toHaveProperty("thinking");
  });
});

describe("DSH rc.6 serializer", () => {
  test("owns only llm-pi-ai.providers.opencodex with a loopback Responses profile", () => {
    const document = dshConfig();
    expect(Object.keys(document)).toEqual(["llm-pi-ai"]);
    expect(Object.keys(document["llm-pi-ai"].providers)).toEqual(["opencodex"]);
    const provider = document["llm-pi-ai"].providers.opencodex!;
    expect(provider.displayName).toBe("OpenCodex");
    expect(provider.api).toBe("openai-responses");
    expect(provider.baseURL).toBe(BASE_URL);
    expect(provider.headers).toEqual({ Authorization: "Bearer ocx_data_dsh" });
    expect(provider).not.toHaveProperty("apiKeyEnv");
    expect(document).not.toHaveProperty("agent-default-model");
    expect(document).not.toHaveProperty("deepseek-official");
  });

  test("exports only representable modalities and authoritative context windows", () => {
    const document = dshConfig(ctx({
      models: [
        { namespaced: "a/unknown", provider: "a", id: "unknown", inputModalities: ["video"] },
        { namespaced: "a/mixed", provider: "a", id: "mixed", inputModalities: ["audio", "image", "image"] },
        { namespaced: "a/audio", provider: "a", id: "audio", inputModalities: ["audio"] },
        { namespaced: "a/context", provider: "a", id: "context", contextWindow: 128_000.9 },
        { namespaced: "a/fraction", provider: "a", id: "fraction", contextWindow: 0.5 },
        { namespaced: "a/zero", provider: "a", id: "zero", contextWindow: 0 },
      ],
    }));
    const models = document["llm-pi-ai"].providers.opencodex!.models;
    expect(models.map(model => model.id)).toEqual(["a/context", "a/fraction", "a/mixed", "a/unknown", "a/zero"]);
    expect(models.find(model => model.id === "a/unknown")?.input).toEqual(["text"]);
    expect(models.find(model => model.id === "a/mixed")?.input).toEqual(["image"]);
    expect(models.find(model => model.id === "a/context")?.contextWindow).toBe(128_000);
    expect(models.find(model => model.id === "a/fraction")).not.toHaveProperty("contextWindow");
    expect(models.find(model => model.id === "a/zero")).not.toHaveProperty("contextWindow");
    // DSH reads maxTokens as the real output ceiling and falls back to 32768 without it,
    // so a known limit must ride along with the context window (see #5828 for the same
    // failure in the other exporters). No context window means no limit claim either.
    for (const model of models) expect(model).not.toHaveProperty("maxTokens");
    const withLimit = dshConfig(ctx({
      models: [{ namespaced: "a/limit", provider: "a", id: "limit", contextWindow: 200_000, maxTokens: 128_000 }],
    }))["llm-pi-ai"].providers.opencodex!.models;
    expect(withLimit[0]!.maxTokens).toBe(128_000);
  });

  test("maps only authoritative effort levels to DSH level-to-wire entries", () => {
    const document = dshConfig(ctx({
      models: [
        {
          namespaced: "a/reasoning",
          provider: "a",
          id: "reasoning",
          reasoningEfforts: ["off", "minimal", " LOW ", "medium", "high", "xhigh", "ultra", "unknown", "low"],
        },
        { namespaced: "a/ultra", provider: "a", id: "ultra", reasoningEfforts: ["ultra"] },
        { namespaced: "a/none", provider: "a", id: "none", reasoningEfforts: ["off", "minimal"] },
      ],
    }));
    const models = document["llm-pi-ai"].providers.opencodex!.models;
    expect(models.find(model => model.id === "a/reasoning")?.reasoningEfforts).toEqual({
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: "ultra",
    });
    expect(models.find(model => model.id === "a/ultra")?.reasoningEfforts).toEqual({ max: "ultra" });
    expect(models.find(model => model.id === "a/none")).not.toHaveProperty("reasoningEfforts");
    expect(JSON.stringify(document)).toContain('"ultra"');
    expect(JSON.stringify(document)).not.toContain('"minimal"');
    expect(JSON.stringify(document)).not.toContain('"off"');
  });

  test("Direct drops native OpenAI and OpenAI-backed combos, failing closed on unknown combos", () => {
    const models: ExportModel[] = [
      { namespaced: "gpt-5.6-luna", provider: "openai", id: "gpt-5.6-luna", native: true },
      { namespaced: "openai/gpt-routed", provider: "openai", id: "gpt-routed" },
      { namespaced: "safe/model", provider: "safe", id: "model" },
      { namespaced: "combo/safe", provider: "combo", id: "safe" },
      { namespaced: "combo/mixed", provider: "combo", id: "mixed" },
      { namespaced: "combo/unknown", provider: "combo", id: "unknown" },
    ];
    const direct = cfg({
      providers: {
        openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", codexAccountMode: "direct" },
        safe: { adapter: "openai-chat", baseUrl: "https://safe.example/v1" },
      },
      combos: {
        safe: { targets: [{ provider: "safe", model: "model" }] },
        mixed: { targets: [{ provider: "safe", model: "model" }, { provider: "openai", model: "gpt-5.6-luna" }] },
      },
    });
    const ids = dshConfig(ctx({ models, config: direct }))["llm-pi-ai"].providers.opencodex!.models.map(model => model.id);
    expect(ids).toEqual(["combo/safe", "safe/model"]);

    const pool = cfg({ ...direct, providers: { ...direct.providers, openai: { ...direct.providers.openai!, codexAccountMode: "pool" } } });
    expect(dshConfig(ctx({ models, config: pool }))["llm-pi-ai"].providers.opencodex!.models).toHaveLength(models.length);
  });
});

describe("no credential ever reaches the output (accept criterion 3)", () => {
  const LIVE_KEY = "ocx_live_do_not_serialize_0123456789";

  test("neither serializer emits an ocx_ key even when one exists in config", () => {
    const withKey = cfg({ apiKeys: [{ key: LIVE_KEY }] } as Partial<OcxConfig>);
    const context = ctx({ config: withKey });
    for (const client of EXPORT_CLIENT_IDS) {
      const serialized = JSON.stringify(buildClientConfig(client, context));
      // DSH requires this fixed non-secret loopback bearer. Remove only that
      // exact placeholder before checking that no credential-shaped value leaked.
      expect(serialized.replaceAll("ocx_data_dsh", "")).not.toContain("ocx_");
      expect(serialized).not.toContain(LIVE_KEY);
    }
  });

  test("each client emits only its own documented env reference", () => {
    expect(JSON.stringify(opencodeConfig())).toContain(OPENCODE_API_KEY_ENV_REF);
    expect(JSON.stringify(piConfig())).toContain(LOOPBACK_API_KEY_PLACEHOLDER);
    expect(JSON.stringify(piConfig())).not.toContain("{env:");
  });
});

describe("stable ordering (accept criterion 4)", () => {
  const shuffled: ExportModel[] = [FIXTURE[3]!, FIXTURE[1]!, FIXTURE[0]!, FIXTURE[2]!];

  test("shuffled input produces byte-identical output for both clients", () => {
    for (const client of EXPORT_CLIENT_IDS) {
      const first = JSON.stringify(buildClientConfig(client, ctx()));
      const second = JSON.stringify(buildClientConfig(client, ctx({ models: shuffled })));
      expect(second).toBe(first);
    }
  });

  test("repeated calls with the same input are byte-identical", () => {
    for (const client of EXPORT_CLIENT_IDS) {
      expect(JSON.stringify(buildClientConfig(client, ctx()))).toBe(JSON.stringify(buildClientConfig(client, ctx())));
    }
  });

  test("normalizeExportModels dedupes by namespaced with first-wins and sorts", () => {
    const normalized = normalizeExportModels([
      { namespaced: "z/last", provider: "z", id: "last" },
      { namespaced: "a/dup", provider: "a", id: "dup", displayName: "First wins" },
      { namespaced: "a/dup", provider: "a", id: "dup", displayName: "Second loses" },
    ]);
    expect(normalized.map(model => model.namespaced)).toEqual(["a/dup", "z/last"]);
    expect(normalized[0]!.displayName).toBe("First wins");
  });

  test("a duplicate namespaced row is emitted once by both serializers", () => {
    const dupes = ctx({
      models: [
        { namespaced: "gpt-5.6-luna", native: true, provider: "openai", id: "gpt-5.6-luna", contextWindow: 272_000 },
        { namespaced: "gpt-5.6-luna", provider: "openai", id: "gpt-5.6-luna", displayName: "Shadow" },
      ],
    });
    expect(Object.keys(opencodeConfig(dupes).provider.opencodex!.models)).toEqual(["gpt-5.6-luna"]);
    expect(piConfig(dupes).providers.opencodex!.models).toHaveLength(1);
    expect(piConfig(dupes).providers.opencodex!.models[0]!.name).toBe("gpt-5.6-luna (native)");
  });
});

describe("hub-resolved Fast exports", () => {
  const eligible: ExportModel = {
    namespaced: "remote/model", provider: "remote", id: "model", displayName: "Remote Model",
    fastRowAvailable: true, contextWindow: 8192, inputModalities: ["text", "image"], supportsTools: true,
    reasoningEfforts: ["none", "high", "ultra"], defaultReasoningEffort: "high",
  };

  test("preserves underlying metadata, labels Fast, and normalizes idempotently without mutation", () => {
    const native = Object.freeze({ ...eligible, namespaced: "native-model", id: "native-model", provider: "openai", native: true });
    const input = Object.freeze([native, Object.freeze({ ...eligible })]);
    const before = JSON.stringify(input);
    const expanded = normalizeExportModels(input);
    expect(expanded.map(model => model.namespaced)).toEqual([
      "native-model", "native-model--fast", "remote/model", "remote/model--fast",
    ]);
    expect(expanded[1]).toEqual({
      ...native, namespaced: "native-model--fast", displayName: "Remote Model Fast", fastRowAvailable: false,
    });
    expect(expanded[3]).toEqual({
      ...eligible, namespaced: "remote/model--fast", displayName: "Remote Model Fast", fastRowAvailable: false,
    });
    expect(normalizeExportModels(expanded)).toEqual(expanded);
    expect(JSON.stringify(input)).toBe(before);
  });

  test("reserves all exact IDs before synthesis in either order and keeps the first duplicate", () => {
    const real = { ...eligible, namespaced: "remote/model--fast", id: "real-fast", displayName: "Real model", fastRowAvailable: false };
    const shadow = { ...real, displayName: "Shadow loses", fastRowAvailable: true };
    for (const input of [[eligible, real, shadow], [real, shadow, eligible]]) {
      const expanded = normalizeExportModels(input);
      expect(expanded).toEqual([eligible, real]);
      expect(normalizeExportModels(expanded)).toEqual(expanded);
    }
    const unavailable = { ...eligible, fastRowAvailable: false };
    expect(normalizeExportModels([unavailable, eligible])).toEqual([unavailable]);
    expect(normalizeExportModels([eligible, unavailable]).map(model => model.namespaced))
      .toEqual(["remote/model", "remote/model--fast"]);
  });

  // Gemini CLI is started with a model name and has no list to put one in.
  const listingClients = EXPORT_CLIENT_IDS.filter(client => client !== "gemini-cli");

  for (const client of listingClients) {
    test(`${client} emits only hub-approved selectors and remains stable across ordering and re-expansion`, () => {
      const absent: ExportModel = { namespaced: "remote/old-hub", provider: "remote", id: "old-hub", contextWindow: 8192 };
      const disabled = { ...eligible, namespaced: "remote/off", fastRowAvailable: false };
      const models = [eligible, absent, disabled];
      const context = ctx({ models, config: cfg({ fastRows: false }) });
      const document = buildClientConfig(client, context);
      const bytes = JSON.stringify(document);
      expect(EXPORT_CLIENTS[client].summarize(document).modelCount).toBe(4);
      expect(bytes).toContain('"remote/model--fast"');
      expect(bytes).not.toContain("remote/off--fast");
      expect(bytes).not.toContain("remote/old-hub--fast");
      expect(bytes).not.toContain("--fast--fast");
      expect(bytes).not.toContain("fastRowAvailable");
      expect(JSON.stringify(buildClientConfig(client, { ...context, models: [...models].reverse() }))).toBe(bytes);
      expect(JSON.stringify(buildClientConfig(client, { ...context, models: normalizeExportModels(models) }))).toBe(bytes);
      // Local default-on cannot override an old or explicitly disabled hub.
      const localOn = buildClientConfig(client, ctx({ models: [absent, disabled], config: cfg({ fastRows: true }) }));
      expect(EXPORT_CLIENTS[client].summarize(localOn).modelCount).toBe(2);
      expect(JSON.stringify(localOn)).not.toContain("--fast");
    });
  }

  test("an eligible real suffix-shaped model has a valid Fast sibling in every client", () => {
    const real = { ...eligible, namespaced: "remote/model--fast", id: "model--fast" };
    for (const client of listingClients) {
      const context = ctx({ models: [real] });
      const document = buildClientConfig(client, context);
      expect(EXPORT_CLIENTS[client].summarize(document).modelCount).toBe(2);
      expect(JSON.stringify(document)).toContain('"remote/model--fast--fast"');
      expect(buildClientConfig(client, { ...context, models: normalizeExportModels([real]) })).toEqual(document);
    }
  });

  test("pi Fast rows retain modalities, context and the exact thinking ladder", () => {
    const models = piConfig(ctx({ models: [eligible] })).providers.opencodex!.models;
    expect(models).toHaveLength(2);
    expect(models[1]).toEqual({
      id: "remote/model--fast", name: "Remote Model Fast (remote)", input: ["text", "image"],
      contextWindow: 8192, maxTokens: 8192, reasoning: true,
      thinkingLevelMap: { off: "none", minimal: null, low: null, medium: null, high: "high", xhigh: null, max: "ultra" },
    });
  });

  test("direct OpenCode V1 and V2 expand the hub projection and preserve limits, variants and auth", () => {
    const sparse = { namespaced: "z/sparse", fastRowAvailable: true };
    const real = { ...eligible, namespaced: "remote/model--fast", displayName: "Exact row", fastRowAvailable: false };
    const catalog = [sparse, eligible, real, { ...real, displayName: "Duplicate loses" }];
    const blocks = opencodeProviderBlocks(BASE_URL, catalog, cfg({ fastRows: false }));
    for (const block of [blocks.v1, blocks.v2]) {
      expect(Object.keys(block.models)).toEqual(["z/sparse", "remote/model", "remote/model--fast", "z/sparse--fast"]);
      expect(block.models["remote/model--fast"]!.name).toBe("Exact row (remote)");
      expect(block.models["z/sparse--fast"]!.name).toBe("z/sparse Fast (routed)");
    }
    const expanded = opencodeProviderBlocks(BASE_URL, [eligible], cfg({ fastRows: false }));
    // A Fast row is a second selector for the same model, so it inherits the capabilities the
    // base row declared. Without them opencode would gate images on exactly the row a user who
    // turned Fast on selects (#4286).
    expect(expanded.v1.models["remote/model--fast"]).toEqual({
      name: "Remote Model Fast (remote)", limit: { context: 8192, output: 8192 },
      attachment: true, modalities: { input: ["text", "image"], output: ["text"] },
      reasoning: true,
      options: { reasoningEffort: "high" },
      tool_call: true,
      variants: { none: { reasoningEffort: "none" }, high: { reasoningEffort: "high" }, ultra: { reasoningEffort: "ultra" } },
    });
    expect(expanded.v2.models["remote/model--fast"]).toEqual({
      name: "Remote Model Fast (remote)", limit: { context: 8192, output: 8192 },
      capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
      settings: { reasoningEffort: "high" },
      variants: [
        { id: "none", settings: { reasoningEffort: "none" } },
        { id: "high", settings: { reasoningEffort: "high" } },
        { id: "ultra", settings: { reasoningEffort: "ultra" } },
      ],
    });
    expect(expanded.v1.options).toEqual({ baseURL: BASE_URL, apiKey: OPENCODE_API_KEY_ENV_REF });
    expect(expanded.v2.settings).toEqual({ baseURL: BASE_URL, apiKey: OPENCODE_API_KEY_ENV_REF });
    const remote = opencodeProviderBlocks(BASE_URL, [eligible], cfg({ hostname: "0.0.0.0" }));
    const { headers, ...settings } = remote.v1.options;
    expect(headers).toEqual({ "x-opencodex-api-key": OPENCODE_API_KEY_ENV_REF });
    expect(settings).toEqual({ baseURL: BASE_URL, apiKey: LOOPBACK_API_KEY_PLACEHOLDER });
    expect(remote.v2.headers).toEqual(headers);
    expect(remote.v2.settings).toEqual(settings);
  });

  test("opencodeClientExport timeouts are omitted by default and emitted into both blocks when set", () => {
    const off = opencodeProviderBlocks(BASE_URL, [eligible], cfg({ fastRows: false }));
    for (const conn of [off.v1.options, off.v2.settings]) {
      expect(conn).not.toHaveProperty("headerTimeout");
      expect(conn).not.toHaveProperty("chunkTimeout");
      expect(conn).not.toHaveProperty("timeout");
    }
    const full = opencodeProviderBlocks(BASE_URL, [eligible], cfg({
      fastRows: false,
      opencodeClientExport: { headerTimeoutMs: false, chunkTimeoutMs: 1_800_000, timeoutMs: 3_600_000 },
    } as Partial<OcxConfig>));
    const expected = { baseURL: BASE_URL, apiKey: OPENCODE_API_KEY_ENV_REF, headerTimeout: false, chunkTimeout: 1_800_000, timeout: 3_600_000 };
    expect(full.v1.options).toEqual(expected);
    expect(full.v2.settings).toEqual(expected);

    // A partial block emits only the fields the operator set.
    const partial = opencodeProviderBlocks(BASE_URL, [eligible], cfg({
      fastRows: false,
      opencodeClientExport: { headerTimeoutMs: false },
    } as Partial<OcxConfig>));
    expect(partial.v1.options).toEqual({ baseURL: BASE_URL, apiKey: OPENCODE_API_KEY_ENV_REF, headerTimeout: false });
    expect(partial.v2.settings).toEqual(partial.v1.options);
  });

  test("OpenCode's public document writes only the configured chunk timeout in both formats", () => {
    const result = opencodeConfig(ctx({
      baseUrl: BASE_URL,
      models: [eligible],
      config: cfg({ fastRows: false, opencodeClientExport: { chunkTimeoutMs: 30_000 } }),
    }));
    const expected = { baseURL: BASE_URL, apiKey: OPENCODE_API_KEY_ENV_REF, chunkTimeout: 30_000 };
    expect(result.provider.opencodex!.options).toEqual(expected);
    expect(result.providers.opencodex!.settings).toEqual(expected);
  });

  test("configSchema keeps valid opencodeClientExport timeouts and degrades malformed per-field values", () => {
    const base = { port: 10100, defaultProvider: "mock", providers: { mock: { adapter: "openai-chat", baseUrl: "https://api.example.com/v1" } } };
    const valid = configSchema.parse({ ...base, opencodeClientExport: { headerTimeoutMs: false, chunkTimeoutMs: 1_800_000, timeoutMs: 3_600_000 } });
    expect(valid.opencodeClientExport).toEqual({ headerTimeoutMs: false, chunkTimeoutMs: 1_800_000, timeoutMs: 3_600_000 });

    // A malformed per-field value is dropped (opencode keeps its native wait) without failing the
    // whole parse or taking the sibling fields down with it.
    const salvaged = configSchema.parse({ ...base, opencodeClientExport: { headerTimeoutMs: "nope", chunkTimeoutMs: -5, timeoutMs: 600_000 } });
    expect(salvaged.opencodeClientExport).toEqual({ timeoutMs: 600_000 });

    // An entirely malformed block degrades to undefined rather than rejecting the config.
    const dropped = configSchema.parse({ ...base, opencodeClientExport: 42 });
    expect(dropped.opencodeClientExport).toBeUndefined();
  });

  test("each generation owns its modalities map, so an edit to one cannot move the other", () => {
    const blocks = opencodeProviderBlocks(BASE_URL, [eligible], cfg({ fastRows: false }));
    blocks.v1.models["remote/model"]!.modalities!.input.push("audio");
    expect(blocks.v2.models["remote/model"]!.capabilities!.input).toEqual(["text", "image"]);
  });

  test("both CLI projections retain hub true/false/absence despite conflicting local settings", () => {
    for (const localFast of [false, true]) {
      for (const hubFast of [undefined, false, true]) {
        const row = { ...eligible, fastRowAvailable: hubFast };
        const config = cfg({ fastRows: localFast }); // No matching remote provider locally.
        const catalog = opencodeCatalogFromProxyRows([row], config);
        const models = exportModelsFromProxyRows([row], config);
        expect(catalog[0]!.fastRowAvailable).toBe(hubFast);
        expect(models[0]!.fastRowAvailable).toBe(hubFast);
        if (hubFast === undefined) {
          expect(catalog[0]).not.toHaveProperty("fastRowAvailable");
          expect(models[0]).not.toHaveProperty("fastRowAvailable");
        }
        const expected = hubFast === true ? ["remote/model", "remote/model--fast"] : ["remote/model"];
        expect(normalizeExportModels(models).map(model => model.namespaced)).toEqual(expected);
        const direct = opencodeProviderBlocks(BASE_URL, catalog, config);
        expect(Object.keys(direct.v1.models)).toEqual(expected);
        expect(Object.keys(direct.v2.models)).toEqual(expected);
      }
    }
  });

  test("filtered and duplicate rows cannot donate availability; a hub collision decision survives filtering", () => {
    const visible = { ...eligible, fastRowAvailable: false };
    const rows = [
      { ...eligible, disabled: true }, visible, eligible,
      { ...eligible, namespaced: "remote/model--fast", disabled: true },
    ];
    const config = cfg({ fastRows: true });
    const projected = exportModelsFromProxyRows(rows, config);
    expect(projected).toEqual([visible]);
    expect(normalizeExportModels(projected)).toEqual([visible]);
    const blocks = opencodeProviderBlocks(BASE_URL, opencodeCatalogFromProxyRows(rows, config), config);
    expect(Object.keys(blocks.v1.models)).toEqual(["remote/model"]);
    expect(Object.keys(blocks.v2.models)).toEqual(["remote/model"]);
  });

  test("a disabled duplicate cannot donate its modalities to the visible row", () => {
    // `exportModelsFromProxyRows` used to re-join modalities from the RAW `/api/models` rows,
    // keyed by `namespaced` with the first row winning — so a hidden or disabled duplicate
    // could hand its modality list to the visible entry, the same donation the availability and
    // ladder rules already refuse. The catalog entry carries them now, so the row that is
    // exported is the row that declares.
    const shadowed = { ...eligible, fastRowAvailable: false, inputModalities: ["text"] };
    const rows = [
      { ...eligible, fastRowAvailable: false, disabled: true, inputModalities: ["text", "image", "audio"] },
      shadowed,
    ];
    const config = cfg({ fastRows: false });
    expect(exportModelsFromProxyRows(rows, config)).toEqual([shadowed]);
    const blocks = opencodeProviderBlocks(BASE_URL, opencodeCatalogFromProxyRows(rows, config), config);
    expect(blocks.v1.models["remote/model"]!.modalities).toEqual({ input: ["text"], output: ["text"] });
    expect(blocks.v2.models["remote/model"]!.capabilities).toEqual({ tools: true, input: ["text"], output: ["text"] });
  });
});

describe("EXPORT_CLIENTS registry", () => {
  test("covers exactly the twenty-four file-toggle clients", () => {
    expect(EXPORT_CLIENT_IDS).toEqual(["qoder", "qoder-cn", "workbuddy", "workbuddy-ai", "opencode", "pi", "omp", "hermes", "openclaw", "kimi", "gajae", "dsh", "mcode", "zcode", "commandcode", "prime", "aside", "raycast", "omo", "cline", "kilo", "droid", "gentle-shell", "t3code", "github-copilot-app", "github-copilot", "gemini-cli"]);
    for (const id of EXPORT_CLIENT_IDS) expect(isExportClientId(id)).toBe(true);
    // The exception clients keep their own surfaces and are not export clients.
    expect(isExportClientId("claude-desktop")).toBe(false);
    expect(isExportClientId("grok")).toBe(false);
  });

  /**
   * Full-text goldens, not field spot-checks. Adding four clients must not move
   * a single byte for the two that already shipped — indentation and the one
   * trailing newline included — and only a fixed expected string proves that.
   */
  test("opencode bytes carry both provider generations, to the last newline", () => {
    const built = buildClientConfigText("opencode", ctx({ config: cfg() }));
    expect(built.format).toBe("json");
    expect(built.text).toBe(`{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "opencodex": {
      "npm": "@ai-sdk/openai",
      "name": "OpenCodex",
      "options": {
        "baseURL": "http://127.0.0.1:10100/v1",
        "apiKey": "{env:OPENCODEX_OPENCODE_API_KEY}"
      },
      "models": {
        "anthropic/claude-opus-5": {
          "name": "Claude Opus 5 (anthropic)",
          "limit": {
            "context": 200000,
            "output": 128000
          }
        },
        "custom/no-context": {
          "name": "no-context (custom)"
        },
        "gpt-5.6-luna": {
          "name": "gpt-5.6-luna (native)",
          "limit": {
            "context": 272000,
            "output": 128000
          }
        },
        "tiny/small-ctx": {
          "name": "small-ctx (tiny)",
          "limit": {
            "context": 8000,
            "output": 8000
          }
        }
      }
    }
  },
  "providers": {
    "opencodex": {
      "package": "@opencode/ai/providers/openai-compatible-responses",
      "name": "OpenCodex",
      "settings": {
        "baseURL": "http://127.0.0.1:10100/v1",
        "apiKey": "{env:OPENCODEX_OPENCODE_API_KEY}"
      },
      "models": {
        "anthropic/claude-opus-5": {
          "name": "Claude Opus 5 (anthropic)",
          "limit": {
            "context": 200000,
            "output": 128000
          },
          "variants": []
        },
        "custom/no-context": {
          "name": "no-context (custom)",
          "variants": []
        },
        "gpt-5.6-luna": {
          "name": "gpt-5.6-luna (native)",
          "limit": {
            "context": 272000,
            "output": 128000
          },
          "variants": []
        },
        "tiny/small-ctx": {
          "name": "small-ctx (tiny)",
          "limit": {
            "context": 8000,
            "output": 8000
          },
          "variants": []
        }
      }
    }
  }
}
`);
  });

  test("pi bytes include session affinity, to the last newline", () => {
    const built = buildClientConfigText("pi", ctx({ config: cfg() }));
    expect(built.format).toBe("json");
    expect(built.text).toBe(`{
  "providers": {
    "opencodex": {
      "baseUrl": "http://127.0.0.1:10100/v1",
      "api": "openai-completions",
      "apiKey": "opencodex-loopback",
      "compat": {
        "sendSessionAffinityHeaders": true,
        "supportsDeveloperRole": false
      },
      "models": [
        {
          "id": "anthropic/claude-opus-5",
          "name": "Claude Opus 5 (anthropic)",
          "input": [
            "text"
          ],
          "contextWindow": 200000,
          "maxTokens": 128000
        },
        {
          "id": "custom/no-context",
          "name": "no-context (custom)",
          "input": [
            "text"
          ]
        },
        {
          "id": "gpt-5.6-luna",
          "name": "gpt-5.6-luna (native)",
          "input": [
            "text"
          ],
          "contextWindow": 272000,
          "maxTokens": 128000
        },
        {
          "id": "tiny/small-ctx",
          "name": "small-ctx (tiny)",
          "input": [
            "text"
          ],
          "contextWindow": 8000,
          "maxTokens": 8000
        }
      ]
    }
  }
}
`);
  });

  test("every spec declares a format, a summarizer and a contribution", () => {
    for (const id of EXPORT_CLIENT_IDS) {
      const spec = EXPORT_CLIENTS[id];
      expect(["json", "yaml", "toml", "json5", "dotenv"]).toContain(spec.format);
      expect(typeof spec.summarize).toBe("function");
      expect(typeof spec.buildContribution).toBe("function");
      // The filename's extension must match the declared format, so a reader
      // never has to guess which one is authoritative. Kilo's destination is
      // `.jsonc` while serialize stays pretty JSON (`format: "json"`).
      const extension = spec.filename.slice(spec.filename.lastIndexOf(".") + 1);
      expect(extension).toBe(id === "kilo" ? "jsonc" : spec.format === "dotenv" ? "env" : spec.format);
    }
  });

  test("each spec's id matches its registry key", () => {
    for (const id of EXPORT_CLIENT_IDS) {
      expect(EXPORT_CLIENTS[id].id).toBe(id);
    }
  });

  test("every filename's extension matches its declared format", () => {
    const extensionFor = { json: "json", yaml: "yaml", toml: "toml", json5: "json5", dotenv: "env" } as const;
    for (const id of EXPORT_CLIENT_IDS) {
      const spec = EXPORT_CLIENTS[id];
      if (id === "kilo") {
        expect(spec.filename.endsWith(".jsonc")).toBe(true);
        expect(spec.format).toBe("json");
        continue;
      }
      expect(spec.filename.endsWith(`.${extensionFor[spec.format]}`)).toBe(true);
    }
  });

  test("every spec can summarize its own document and name its fragments", () => {
    for (const id of EXPORT_CLIENT_IDS) {
      expect(typeof EXPORT_CLIENTS[id].summarize).toBe("function");
      expect(typeof EXPORT_CLIENTS[id].buildContribution).toBe("function");
    }
  });

  test("filenames name the destination file, not the product", () => {
    expect(EXPORT_CLIENTS.opencode.filename).toBe("opencode.json");
    expect(EXPORT_CLIENTS.pi.filename).toBe("pi-models.json");
    expect(EXPORT_CLIENTS.omp.filename).toBe("omp-models.yaml");
    expect(EXPORT_CLIENTS.hermes.filename).toBe("hermes-config.yaml");
    expect(EXPORT_CLIENTS.openclaw.filename).toBe("openclaw.json5");
    expect(EXPORT_CLIENTS.kimi.filename).toBe("kimi-config.toml");
    expect(EXPORT_CLIENTS.gajae.filename).toBe("gajae-models.yaml");
    expect(EXPORT_CLIENTS.mcode.filename).toBe("mcode-config.yaml");
    expect(EXPORT_CLIENTS.zcode.filename).toBe("config.json");
  });

  test("the opencode destination reuses the launcher's XDG resolution", () => {
    const xdg = { XDG_CONFIG_HOME: "/xdg" } as NodeJS.ProcessEnv;
    expect(EXPORT_CLIENTS.opencode.destination(xdg)).toBe(opencodeGlobalConfigPath(xdg));
    expect(EXPORT_CLIENTS.opencode.destination(xdg)).toBe(join("/xdg", "opencode", "opencode.json"));
    const noXdg = {} as NodeJS.ProcessEnv;
    expect(EXPORT_CLIENTS.opencode.destination(noXdg)).toBe(join(homedir(), ".config", "opencode", "opencode.json"));
  });

  test("the pi destination is the documented global models file", () => {
    expect(EXPORT_CLIENTS.pi.destination({} as NodeJS.ProcessEnv)).toBe(join(homedir(), ".pi", "agent", "models.json"));
  });

  test("the OMP destination follows its global agent directory and profile selectors", () => {
    const home = mkdtempSync(join(tmpdir(), "ocx-omp-destination-"));
    try {
      const defaultAgentDir = join(home, ".omp", "agent");
      expect(ompModelsConfigPath({} as NodeJS.ProcessEnv, home)).toBe(join(defaultAgentDir, "models.yml"));

      mkdirSync(defaultAgentDir, { recursive: true });
      writeFileSync(join(defaultAgentDir, "models.yaml"), "providers: {}\n");
      expect(ompModelsConfigPath({} as NodeJS.ProcessEnv, home)).toBe(join(defaultAgentDir, "models.yaml"));
      writeFileSync(join(defaultAgentDir, "models.yml"), "providers: {}\n");
      expect(ompModelsConfigPath({} as NodeJS.ProcessEnv, home)).toBe(join(defaultAgentDir, "models.yml"));

      const configDir = "custom-omp";
      const configRoot = join(home, configDir);
      const profiled = { OMP_PROFILE: "work", PI_CONFIG_DIR: configDir } as NodeJS.ProcessEnv;
      expect(ompModelsConfigPath(profiled, home)).toBe(
        join(configRoot, "profiles", "work", "agent", "models.yml"),
      );
      expect(ompModelsConfigPath({ PI_CONFIG_DIR: configDir } as NodeJS.ProcessEnv, home)).toBe(
        join(configRoot, "agent", "models.yml"),
      );
      expect(ompModelsConfigPath({ PI_PROFILE: "legacy", PI_CONFIG_DIR: configDir } as NodeJS.ProcessEnv, home)).toBe(
        join(configRoot, "profiles", "legacy", "agent", "models.yml"),
      );
      // OMP_PROFILE wins by presence, so an explicit blank selects the default
      // profile instead of inheriting a legacy PI_PROFILE.
      expect(ompModelsConfigPath({
        OMP_PROFILE: "  ",
        PI_PROFILE: "legacy",
        PI_CONFIG_DIR: configDir,
      } as NodeJS.ProcessEnv, home)).toBe(
        join(configRoot, "agent", "models.yml"),
      );
      expect(() => ompModelsConfigPath({ OMP_PROFILE: ".." } as NodeJS.ProcessEnv, home)).toThrow(ClientPathError);
      expect(() => ompModelsConfigPath({ OMP_PROFILE: "NUL.txt" } as NodeJS.ProcessEnv, home)).toThrow(ClientPathError);
    } finally {
      removeTreeWithRetry(home);
    }
  });

  test("apiKeyEnv and exportHint name the variable the config references", () => {
    expect(EXPORT_CLIENTS.opencode.apiKeyEnv).toBe(OPENCODE_API_KEY_ENV);
    expect(EXPORT_CLIENTS.opencode.exportHint).toContain(OPENCODE_API_KEY_ENV);
    expect(EXPORT_CLIENTS.pi.apiKeyEnv).toBe("");
    expect(EXPORT_CLIENTS.pi.exportHint).toContain("loopback");
    for (const id of EXPORT_CLIENT_IDS) {
      expect(EXPORT_CLIENTS[id].exportHint).not.toContain("ocx_");
    }
  });

  test("build() on a spec matches buildClientConfig for the same context", () => {
    for (const id of EXPORT_CLIENT_IDS) {
      expect(JSON.stringify(EXPORT_CLIENTS[id].build(ctx()))).toBe(JSON.stringify(buildClientConfig(id, ctx())));
    }
  });

  test("an empty catalog still yields a structurally valid document", () => {
    const empty = ctx({ models: [] });
    expect(opencodeConfig(empty).provider.opencodex!.models).toEqual({});
    expect(piConfig(empty).providers.opencodex!.models).toEqual([]);
  });
});


test("renamed CommandCode gathered effort tables reach DSH and ZCode exports", async () => {
  const { gatherRoutedModels } = await import("../../src/codex/catalog");
  const { clearModelCache } = await import("../../src/codex/model-cache");
  const { installIsolatedCodexHome } = await import("../helpers/isolated-codex-home");
  const isolated = installIsolatedCodexHome("ocx-renamed-provider-export-");
  const known = "deepseek/deepseek-v4-flash";
  const overridden = "deepseek/deepseek-v4.1-flash";
  const config = cfg({ defaultProvider: "CommandCode", providers: { CommandCode: {
    adapter: "openai-chat", authMode: "key", baseUrl: "https://api.commandcode.ai/provider/v1",
    liveModels: false, models: [known, overridden, "unknown-model"],
    modelReasoningEfforts: { [overridden]: ["low"] },
  } } });
  try {
    clearModelCache();
    const gathered = await gatherRoutedModels(config);
    const rows = gathered.map(row => ({ ...row, namespaced: `CommandCode/${row.id}` }));
    const models = exportModelsFromProxyRows(rows, config);
    const context = ctx({ models, config });
    const dshConfig = dsh.buildDshClientConfig(context);
    const dshModels = Object.values(dshConfig["llm-pi-ai"].providers).flatMap(provider => provider.models);
    expect(dshModels.find(model => model.id === `CommandCode/${known}`)?.reasoningEfforts).toEqual({
      low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max",
    });
    expect(dshModels.find(model => model.id === `CommandCode/${overridden}`)?.reasoningEfforts).toEqual({ low: "low" });
    expect(dshModels.find(model => model.id === "CommandCode/unknown-model")?.reasoningEfforts).toBeUndefined();
    for (const id of [known, overridden, "unknown-model"]) {
      expect(dshModels.find(model => model.id === `CommandCode/${id}`)).toBeDefined();
    }
    const zcodeModels = Object.assign({}, ...Object.values(zcode.buildZcodeClientConfig(context).provider).map(provider => provider.models)) as Record<string, zcode.ZcodeModelEntry>;
    expect(zcodeModels[`CommandCode/${known}`]).toBeDefined();
    expect(zcodeModels[`CommandCode/${known}`]!.reasoning?.variants).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(zcodeModels[`CommandCode/${overridden}`]).toBeDefined();
    expect(zcodeModels[`CommandCode/${overridden}`]!.reasoning?.variants).toEqual(["low"]);
    expect(zcodeModels["CommandCode/unknown-model"]).toBeDefined();
    expect(zcodeModels["CommandCode/unknown-model"]!.reasoning).toBeUndefined();
  } finally {
    clearModelCache();
    isolated.restore();
  }
});

describe("authoritative client output limits (#5828)", () => {
  for (const [provider, id, contextWindow, expected] of [
    ["anthropic", "claude-opus-5", 200_000, 128_000],
    ["anthropic-apikey", "claude-opus-5", 200_000, 128_000],
    ["xai", "grok-4.20-0309-reasoning", 2_000_000, 30_000],
    ["anthropic", "claude-opus-5", 8_000, 8_000],
    ["custom", "unknown", 200_000, 32_000],
    ["custom", "unknown", 8_000, 8_000],
  ] as const) {
    test(`${provider}/${id} with context ${contextWindow} exports ${expected}`, () => {
      const model = { provider, id, namespaced: `${provider}/${id}`, contextWindow };
      const context = ctx({ models: [model] });
      const block = opencodeConfig(context).provider.opencodex!;
      expect(block.models[model.namespaced]!.limit!.output).toBe(expected);
      for (const client of ["pi", "omp", "gajae"] as const) {
        const config = buildClientConfig(client, context) as PiGeneratedConfig;
        expect(config.providers.opencodex!.models[0]!.maxTokens).toBe(expected);
      }
    });
  }
});

test("explicit output metadata takes precedence and survives Fast expansion", () => {
  for (const maxTokens of [60_000, 300_000, 0, NaN, Infinity]) {
    const model: ExportModel = { provider: "anthropic", id: "claude-opus-5", namespaced: "anthropic/claude-opus-5", contextWindow: 200_000, maxTokens, fastRowAvailable: true };
    const expected = maxTokens > 0 && Number.isFinite(maxTokens) ? Math.min(maxTokens, 200_000) : 128_000;
    for (const client of ["pi", "omp", "gajae"] as const) {
      const config = buildClientConfig(client, ctx({ models: [model] })) as PiGeneratedConfig;
      expect(config.providers.opencodex!.models).toHaveLength(2);
      for (const entry of config.providers.opencodex!.models) expect(entry.maxTokens).toBe(expected);
    }
  }
});
