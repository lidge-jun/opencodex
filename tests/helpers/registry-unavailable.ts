// A separate Bun process isolates module initialization (including the eager OAuth table).
import { mock } from "bun:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { repoPath } from "./repo-root";

const path = repoPath("data/providers/registry.v1.json");
const doc = JSON.parse(readFileSync(path, "utf8"));
const unavailable = ["anthropic2", "google-antigravity", "meta-muse", "nanogpt", "openai", "fireworks", process.argv[2]];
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
  custom, groq: { ...custom, alias: "saved" }, "google-antigravity": google,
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
assert.throws(() => routeCompactionModel(config, "gpt-5"), { code });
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
    ["/v1/responses", { model, input: "hello" }],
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
    assert.ok(result.status >= 400 && result.status < 500 && text.includes(code), path + " " + result.status + " " + text.slice(0, 250));
  }
  assert.equal(outbound, 0);
} finally {
  await server.stop(true);
  globalThis.fetch = clientFetch;
}
