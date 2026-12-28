// A separate Bun process isolates module initialization (including the eager OAuth table).
import { mock } from "bun:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { repoPath } from "./repo-root";

const path = repoPath("data/providers/registry.v1.json");
const doc = JSON.parse(readFileSync(path, "utf8"));
const unavailable = ["xai", "anthropic2", "google-antigravity", "meta-muse", "nanogpt", "openai", "fireworks", process.argv[2]];
const unavailableApiKey = process.argv[2] === "alibaba-token-plan";
if (unavailableApiKey) unavailable.push("openai-apikey");
for (const row of doc.providers) {
  if (row.id === "groq") row.adapter = "future-adapter";
  if (unavailable.includes(row.id)) row.requires.push("future.feature");
}
mock.module(path, () => ({ default: JSON.stringify(doc) }));

const { getDefaultConfig, getConfigPath, saveConfig, loadConfig } = await import("../../src/config");
const { startServer } = await import("../../src/server");
const { routeModel, routeCompactionModel } = await import("../../src/router");
const { routedProviderConfig } = await import("../../src/providers/routed-config");
const { OAUTH_PROVIDERS } = await import("../../src/oauth/provider-table");
const { providerManagementConfigError } = await import("../../src/server/auth-cors");
const { ALIBABA_INTL_TOKEN_PLAN_BASE_URL } = await import("../../src/providers/base-url-choices");

const { selectAvailableSubagentModel } = await import("../../src/codex/subagent-model-fallback");
const { fetchProviderModels } = await import("../../src/codex/catalog/provider-models");
const code = "provider_capability_unsupported";
const custom = { adapter: "openai-chat", baseUrl: "https://custom.invalid/v1", authMode: "key" as const, liveModels: false };
const google = { adapter: "google", baseUrl: "https://daily-cloudcode-pa.googleapis.com", googleMode: "cloud-code-assist" as const,
  authMode: "oauth" as const, models: ["gemini-3.8-flash"], liveModels: false };
const providers = {
  custom, groq: { ...custom, alias: "saved", embeddingModels: ["embed"] }, "google-antigravity": google,
  "alibaba-token-plan": { ...custom, baseUrl: ALIBABA_INTL_TOKEN_PLAN_BASE_URL },
  renamed: { ...custom, baseUrl: "https://nano-gpt.com/api/v1/" },
  renamedGroq: { ...custom, baseUrl: "https://api.groq.com/openai/v1" },
  historical: { ...custom, baseUrl: "https://api.nano-gpt.com/api/v1" },
};
saveConfig({ ...getDefaultConfig(), codexReserveEnabled: false, codexReserveMigration: 1, port: 0, defaultProvider: "custom", providers, protocols: { rollout: { geminiNativeAntigravity: true } } });
const before = readFileSync(getConfigPath(), "utf8");
const config = loadConfig();
assert.ok(OAUTH_PROVIDERS.anthropic);
for (const id of unavailable) assert.ok(!OAUTH_PROVIDERS[id]);
assert.match(providerManagementConfigError("groq", custom) ?? "", /provider_capability_unsupported/);
assert.equal(routeModel(config, "custom/model").providerName, "custom");
assert.equal(routeModel(config, "model").providerName, "custom");
for (const name of [...unavailable, "groq", "saved", "agy", "renamed", "renamedGroq", "historical", "alibaba-token-plan"]) {
  assert.throws(() => routeModel(config, name + "/model"), { code }, name);
}
assert.throws(() => routeModel({ ...config, defaultProvider: "groq" }, "model"), { code });
const canonical = getDefaultConfig().providers.openai;
assert.throws(() => routeCompactionModel({ ...config, providers: { ...providers, openai: canonical } }, "gpt-5"), { code });
assert.throws(() => routeCompactionModel(config, "openai/gpt-5"), { code });
assert.equal(routeCompactionModel(config, "gpt-5").providerName, "custom");
assert.equal(routeCompactionModel({ ...config, providers: { ...providers, openai: { ...canonical, disabled: true } } }, "gpt-5").providerName, "custom");
assert.throws(() => routedProviderConfig("renamed", providers.renamed), { code });
assert.throws(() => routeModel({ ...config, combos: { chain: { strategy: "failover",
  targets: [{ provider: "groq", model: "m" }, { provider: "custom", model: "paid" }] } } }, "combo/chain"), { code });
assert.throws(() => routeModel({ ...config, blockedModelRedirects: { "groq/model": "custom/paid" } }, "groq/model"), { code });
assert.throws(() => routeModel({ ...config, blockedModelRedirects: { "custom/model": "groq/model" } }, "custom/model"), { code });
assert.throws(() => routeModel({ ...config, routingProfiles: { chain: {
  candidates: [{ provider: "groq", model: "m" }, { provider: "custom", model: "paid" }],
} } }, "policy/chain"), { code });
assert.equal(selectAvailableSubagentModel("groq/model", config, ["custom/paid"]).model, "groq/model");
const sibling = doc.providers.find(row => row.id === "firepass");
assert.equal(routedProviderConfig("firepass", { ...custom, baseUrl: sibling.baseUrl }).adapter, sibling.adapter);

const clientFetch = globalThis.fetch;
let outbound = 0;
globalThis.fetch = Object.assign(async () => { outbound++; throw new Error("unexpected outbound request"); }, { preconnect: clientFetch.preconnect });
// Media and embeddings can select a configured row without going through routeModel.
const { selectImagesProvider, selectOpenAiImagesProvider } = await import("../../src/providers/openai-sidecar");
const { planImageBridge, planVideoBridge, resolveVideoProviderRow, resolveStandaloneXaiImageBridgeTarget } = await import("../../src/images/plan");
const { handleImages } = await import("../../src/server/images");
const { resolveLiveRelay } = await import("../../src/server/live");
const { resolveAudioUpstream } = await import("../../src/server/audio-upstream");
const mediaRow = { ...custom, apiKey: "fixture", adapter: "openai-responses" };
const xai = { ...custom, apiKey: "fixture", baseUrl: "https://api.x.ai/v1" };
const bridge = { bridgeEnabled: true, videoBridgeEnabled: true };
const media = { ...config, images: bridge, providers: { xai, groq: mediaRow,
  renamed: { ...mediaRow, baseUrl: "https://api.nano-gpt.com/api/v1" } } };
for (const name of ["groq", "renamed", "xai"]) {
  const video = resolveVideoProviderRow(media, name, name);
  assert.ok(!video.ok && video.error.includes(code), name + " video");
  const selected = selectImagesProvider({ ...media, images: { provider: name } });
  assert.ok(!selected.keyed && !selected.forwardCandidates.length && selected.error?.includes(code), name + " images");
}
const parsed = { options: {}, context: {}, _imageGeneration: { toolNames: [], originalTool: {} } } as unknown as import("../../src/types").OcxParsedRequest;
for (const providers of [{ xai }, { renamedXai: xai }]) {
  const target = { ...media, providers };
  assert.throws(() => resolveStandaloneXaiImageBridgeTarget(target), { code });
  await assert.rejects(planImageBridge(target, parsed, custom), { code });
  await assert.rejects(planVideoBridge(target, parsed, custom), { code });
}
const api = { ...mediaRow, baseUrl: "https://api.openai.com/v1" };
const builtin = { ...config, providers: { ...getDefaultConfig().providers, "openai-apikey": api } };
const builtinSelection = selectOpenAiImagesProvider(builtin);
assert.ok(!builtinSelection.keyed && !builtinSelection.forwardCandidates.length && builtinSelection.error?.includes(code));
const customOpenAi = { ...builtin, providers: { ...builtin.providers, openai: mediaRow } };
const eligible = selectOpenAiImagesProvider(customOpenAi);
if (unavailableApiKey) assert.equal(eligible.unsupported?.providerId, "openai-apikey");
else assert.equal(eligible.keyed?.providerName, "openai-apikey");
const request = () => new Request("http://localhost/v1/images/generations", { method: "POST", body: JSON.stringify({ prompt: "test" }) });
const log = () => ({ model: "test", provider: "unknown" });
for (const target of [media, { ...media, images: { provider: "renamed" } }, builtin,
  ...(unavailableApiKey ? [customOpenAi] : []), { ...config, providers: { "google-antigravity": google } }]) {
  const refusal = await handleImages(request(), target, "generations", log());
  assert.equal((await refusal.json()).error.code, code);
}
for (const refusal of [await resolveLiveRelay(request(), builtin, log()), await resolveAudioUpstream(new Headers(), builtin, log(), { admission: { kind: "loopback", source: "loopback" }, model: undefined })]) {
  assert.ok(refusal instanceof Response);
  assert.equal((await refusal.json()).error.code, code);
}

process.env.OPENCODEX_ADMIN_AUTH_TOKEN = "registry-test-admin";
const server = startServer(0);
try {
  assert.equal(readFileSync(getConfigPath(), "utf8"), before);
  const response = await clientFetch(new URL("/api/provider-presets", server.url), { headers: { "x-opencodex-api-key": "registry-test-admin" } });
  assert.equal(response.status, 200);
  const presets = await response.json() as { providers: { id: string }[] };
  assert.ok(presets.providers.some(row => row.id === "anthropic"));
  assert.ok(!presets.providers.some(row => unavailable.includes(row.id) || row.id === "groq"));
  assert.deepEqual(await fetchProviderModels("groq", { ...custom, models: ["unavailable"] }, 0), []);
  const model = "groq/model";
  const messages = [{ role: "user", content: "hello" }];
  const requests = [
    ["/v1/embeddings", { model: "groq/embed", input: "hello" }],
    ["/v1/videos", { model, prompt: "hello" }],
    ["/v1/responses", { model, input: "hello" }],
    ["/v1/responses/compact", { model, input: [] }],
    ["/v1/chat/completions", { model, messages }],
    ["/v1/messages", { model, messages, max_tokens: 12 }],
    ["/api/chat", { model, messages }],
    ["/v1beta/interactions", { model, input: "hello" }],
    ["/v1beta/models/gemini-3.8-flash:generateContent", { contents: [{ role: "user", parts: [{ text: "hello" }] }] }],
  ] as const;
  for (const [path, body] of requests) {
    const result = await clientFetch(new URL(path, server.url), {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const text = await result.text();
    if (path === "/v1/embeddings" || path === "/v1/videos" || path === "/v1/responses/compact") assert.equal(JSON.parse(text).error.code, code, path);
    assert.ok(result.status >= 400 && result.status < 500 && text.includes(code), path + " " + result.status + " " + text.slice(0, 250));
  }
  assert.equal(outbound, 0);
} finally {
  await server.stop(true);
  globalThis.fetch = clientFetch;
}
