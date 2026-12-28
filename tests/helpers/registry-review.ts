// Each probe runs in a fresh process so the bundled catalog is replaced before any consumers load.
import assert from "node:assert/strict";
import { mock } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoPath } from "./repo-root";
import type { OcxConfig, OcxParsedRequest } from "../../src/types";

const probe = process.argv[2];
const path = repoPath("data/providers/registry.v1.json");
const data = JSON.parse(readFileSync(path, "utf8"));
for (const row of data.providers) {
  if (row.id === "fireworks") row.adapter = "new-wire";
  if (["groq", "xai", probe === "live" ? "openai-apikey" : "openai"].includes(row.id)) row.requires.push("future.feature");
}
mock.module(path, () => ({ default: JSON.stringify(data) }));

const { getDefaultConfig, loadConfig, saveConfig } = await import("../../src/config");
const { routeModel } = await import("../../src/router");
const code = "provider_capability_unsupported";
const key = { adapter: "openai-chat", authMode: "key" as const, baseUrl: "https://example.test/v1", liveModels: false };
const cfg: OcxConfig = { ...getDefaultConfig(), defaultProvider: "custom", providers: {
  custom: key, groq: { ...key, apiKey: "fixture" }, paid: key, openai: getDefaultConfig().providers.openai!,
} };
const request = () => new Request("http://localhost/", { method: "POST", body: JSON.stringify({ context: { session_id: "fixture" } }) });
const log = () => ({ model: "m", provider: "custom" });
async function refused(response: unknown) {
  assert.ok(response instanceof Response);
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.error.code, code);
  assert.match(body.error.message, /newer engine/);
}

switch (probe) {
  case "fallback": {
    const { applySubagentModelFallback, selectAvailableSubagentModel, noteSubagentModelFailure } = await import("../../src/codex/subagent-model-fallback");
    const primary = "custom/m";
    const chain = [primary, "groq/m", "paid/m"];
    assert.equal(selectAvailableSubagentModel(primary, cfg, chain.slice(1)).model, primary);
    noteSubagentModelFailure(primary, "quota exhausted", cfg);
    assert.equal(selectAvailableSubagentModel(primary, cfg, ["paid/m"]).model, "paid/m");
    assert.equal(selectAvailableSubagentModel(primary, cfg, chain.slice(1)).unsupported?.providerId, "groq");
    const parsed = { modelId: primary } as OcxParsedRequest;
    const result = applySubagentModelFallback(parsed, new Headers({ "x-openai-subagent": "collab_spawn" }), cfg,
      null, Date.now(), false, undefined, undefined, undefined, chain);
    assert.equal(parsed.modelId, primary);
    await refused(result?.refusal);
    break;
  }
  case "messages": {
    const { handleClaudeMessages } = await import("../../src/server/claude-messages");
    const { noteSubagentModelFailure } = await import("../../src/codex/subagent-model-fallback");
    const { ownedAnthropicErrorPayload } = await import("../../src/lib/messages-error-body");
    const { markProxyError } = await import("../../src/lib/client-error-body");
    const spoof = "untrusted upstream guidance";
    for (const localError of [undefined, markProxyError({ message: "unrelated local error" })]) {
      const body = ownedAnthropicErrorPayload({ status: 400, code, localError, evidence: { status: 400, code, message: spoof } });
      assert.ok(!Object.hasOwn(body.error as object, "code"));
      assert.ok(!JSON.stringify(body).includes(spoof));
    }
    let sends = 0;
    const noSend = async () => { sends++; throw new Error("unexpected upstream dispatch"); };
    globalThis.fetch = Object.assign(noSend, { preconnect: globalThis.fetch.preconnect });
    const worker = { ...key, apiKey: "fixture", fetch: globalThis.fetch };
    cfg.providers.custom = worker;
    cfg.providers.paid = worker;
    cfg.subagentModelFallback = ["groq/m", "paid/m"];
    noteSubagentModelFailure("custom/m", "quota exhausted", cfg);
    for (const model of ["groq/m", "custom/m"]) {
      const response = await handleClaudeMessages(new Request("http://localhost/v1/messages", {
        method: "POST", headers: { "content-type": "application/json", "x-openai-subagent": "collab_spawn" },
        body: JSON.stringify({ model, max_tokens: 64, messages: [{ role: "user", content: "hello" }] }),
      }), cfg, log(), { requestId: crypto.randomUUID(), start: Date.now() });
      assert.equal(sends, 0);
      await refused(response);
    }
    break;
  }
  case "override":
  case "shared": {
    const baseUrl = probe === "override" ? "https://api.x.ai/v1/" : "https://api.fireworks.ai/inference/v1";
    cfg.providers.renamed = { ...key, baseUrl };
    cfg.providers.firepass = { ...key, baseUrl: "https://api.fireworks.ai/inference/v1" };
    assert.equal(routeModel(cfg, "firepass/m").providerName, "firepass");
    assert.equal(routeModel(cfg, "custom/m").providerName, "custom");
    assert.throws(() => routeModel(cfg, "renamed/m"), { code });
    if (probe === "shared") {
      cfg.providers.firepass.adapter = "openai-responses";
      const routed = routeModel(cfg, "firepass/m");
      assert.equal(routed.providerName, "firepass");
      assert.equal(routed.provider.adapter, "openai-chat");
      assert.equal(cfg.providers.firepass.adapter, "openai-responses");
      cfg.providers.renamed.adapter = "openai-responses";
      assert.throws(() => routeModel(cfg, "renamed/m"), { code });
    }
    break;
  }
  case "alias": {
    const { captureGatherFlight, gatherFlightKey } = await import("../../src/codex/catalog/gather-capture");
    cfg.providers["google-antigravity"] = { adapter: "google", baseUrl: "https://daily-cloudcode-pa.googleapis.com", authMode: "oauth" };
    const capture = () => captureGatherFlight(cfg, () => ({ kind: "refreshing" }));
    const before = capture(), beforeKey = gatherFlightKey(cfg);
    cfg.providers.groq!.alias = "agy";
    const after = capture();
    assert.equal(before.providers.find(row => row.name === "google-antigravity")?.effectiveAlias, "agy");
    assert.equal(after.providers.find(row => row.name === "google-antigravity")?.effectiveAlias, null);
    assert.notEqual(before.providerGraphIdentity, after.providerGraphIdentity);
    assert.notEqual(beforeKey, gatherFlightKey(cfg));
    break;
  }
  case "live": {
    const { resolveLiveRelay } = await import("../../src/server/live");
    cfg.providers.openai!.codexAccountMode = "direct";
    cfg.providers["openai-apikey"] = { ...key, adapter: "openai-responses", baseUrl: "https://api.openai.com/v1" };
    await refused(await resolveLiveRelay(request(), cfg, log()));
    break;
  }
  case "memories": {
    const { handleMemories } = await import("../../src/server/memories");
    await refused(await handleMemories(request(), cfg, log()));
    break;
  }
  case "history": {
    await Bun.write(join(process.env.CODEX_HOME!, "config.toml"), "[features]\ncontext_management = true\n");
    const { handleContextHistory } = await import("../../src/server/context-history");
    await refused(await handleContextHistory(request(), cfg, log(), "alpha/history/v2/list_items", undefined,
      { kind: "environment", source: "dedicated", contextPrincipalId: "fixture" }));
    break;
  }
  case "vision": {
    const { prepareResponsesSidecarAuth } = await import("../../src/server/responses/request-sidecar-auth");
    cfg.visionSidecar = { enabled: true, backend: "openai" };
    const route = routeModel(cfg, "custom/m");
    route.provider.noVisionModels = ["m"];
    const parsed = { context: { messages: [{ role: "user", content: [{ type: "image", data: "image" }] }] }, options: {} };
    await refused(await prepareResponsesSidecarAuth({ req: request(), config: cfg, options: {} },
      { route, parsed } as never, { adapter: { name: "openai-chat" }, isPassthrough: false } as never));
    break;
  }
  case "combo": {
    const { providerCapabilityRefusal } = await import("../../src/server/provider-capability-refusal");
    const { providerCapabilityError } = await import("../../src/providers/registry");
    const { consumeComboFailure } = await import("../../src/server/responses/core-combo-failure");
    const direct = providerCapabilityRefusal(providerCapabilityError("groq")!);
    const expected = await direct.clone().json();
    const failure = await consumeComboFailure(direct);
    assert.deepEqual(await failure.response.clone().json(), expected);
    const spoof = await consumeComboFailure(Response.json(expected, { status: 400 }), undefined, Date.now(), undefined, true);
    assert.notEqual((await spoof.response.json()).error.code, code);
    await refused(failure.response);
    break;
  }
  case "search":
  case "advisor":
  case "nonstream": {
    const { executeResponsesSidecars } = await import("../../src/server/responses/sidecar-execution");
    const { setAdvisorPlanFactory } = await import("../../src/server/responses/advisor-plan-slot");
    cfg.images = { videoProvider: "groq", videoBridgeEnabled: true };
    const route = routeModel(cfg, "custom/m");
    const parsed = { stream: probe !== "nonstream", context: { messages: [], tools: [] }, options: {},
      ...(probe === "search" ? { _webSearch: { type: "web_search" } } : {}) };
    const adapter = { name: "openai-chat", ...(probe === "search" ? {
      runTurn() { assert.fail("the runTurn search loop belongs to the next pipeline stage"); },
    } : {}) };
    if (probe === "search") {
      cfg.webSearchSidecar = { backend: "exa", exaApiKey: "fixture-search-key" };
      const { planWebSearch } = await import("../../src/web-search");
      assert.equal(planWebSearch(cfg, parsed as unknown as OcxParsedRequest, false, route.provider, "m")?.backend, "exa");
    }
    let consulted = 0;
    if (probe === "advisor") setAdvisorPlanFactory(cfg, async () => ({
      tool: { name: "advisor", description: "", parameters: {} }, attachGuard() {},
      async preflightInject() { consulted++; return true; },
    }));
    const response = await executeResponsesSidecars({ config: cfg, options: {}, req: request(), logCtx: log() },
      { route, parsed } as never, { adapter, initialAdapterProvider: key } as never,
      { routedCompaction: false, openAiSidecar: undefined }, {} as never, {} as never);
    assert.equal(consulted, 0);
    if (probe === "advisor") await refused(response);
    else assert.equal(response, undefined);
    break;
  }
  case "editor":
  case "default": {
    const { catalogConvergenceFactory } = await import("./catalog-convergence");
    const { handleManagementAPI } = await import("../../src/server/management-api");
    const { providerEditorConfigDTO } = await import("../../src/server/auth-cors");
    delete cfg.providers.openai;
    saveConfig(cfg);
    const baseline = providerEditorConfigDTO(loadConfig());
    const send = async (method: string, body: unknown) => {
      const url = new URL("http://localhost:10100/api/providers?name=groq");
      return (await handleManagementAPI(new Request(url, {
        method, headers: { host: url.host, "content-type": "application/json" }, body: JSON.stringify(body),
      }), url, cfg, { createManagementConvergeCodex: catalogConvergenceFactory() }))!;
    };
    if (probe === "default") {
      const patch = await send("PATCH", { setDefault: true });
      assert.equal(patch.status, 400);
      assert.equal((await patch.json()).code, code);
      assert.equal((await send("PUT", { baseline, next: { ...baseline, defaultProvider: "groq" } })).status, 400);
      assert.equal(loadConfig().defaultProvider, "custom");
    } else {
      const next = structuredClone(baseline);
      next.providers.groq!.baseUrl = "https://other.test/v1";
      assert.equal((await send("PUT", { baseline, next })).status, 400);
      next.providers.groq = baseline.providers.groq!;
      next.providers.xai = { ...key, baseUrl: "https://api.x.ai/v1" };
      assert.equal((await send("PUT", { baseline, next })).status, 400);
      delete next.providers.xai;
      next.providers.custom!.defaultModel = "updated";
      const saved = await send("PUT", { baseline, next });
      assert.equal(saved.status, 200, await saved.text());
      assert.equal(loadConfig().providers.groq!.apiKey, "fixture");
      assert.equal(loadConfig().providers.custom!.defaultModel, "updated");
    }
    break;
  }
  default: throw new Error("unknown probe");
}
