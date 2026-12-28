/**
 * Mistral Vibe (ACP, local) beside the Mistral API provider through the real server (#9569).
 *
 * The owner's acceptance test: with both providers configured and Vibe selected, a missing
 * executable, a signed-out Vibe, an exhausted allowance and a cancelled turn each surface their own
 * reason, the Mistral API mock receives zero requests in every case, and a separate API
 * conversation still works afterwards. The agent is a fake (tests/fixtures/vibe-acp).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { clearComboSelectionState, clearComboTargetCooldowns } from "../../src/combos";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../../src/config";
import { startServer } from "../../src/server";
import { handleResponsesWithPolicyFallback } from "../../src/server/responses/policy-fallback";
import { vibeAcpPreflightResponse } from "../../src/server/responses/vibe-acp-preflight";
import type { RouteDecisionTraceV1 } from "../../src/routing/trace";
import type { RequestLogContext } from "../../src/server/request-log";
import type { OcxConfig } from "../../src/types";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { managementFetch } from "../helpers/management-auth";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { fixturePath } from "../helpers/repo-root";

const shellLiteral = (value: string): string => "'" + value.replaceAll("'", "'\"'\"'") + "'";
const saved: Record<string, string | undefined> = {};
let testDir = "";
let isolatedCodexHome: IsolatedCodexHome | null = null;
let recordFile = "";
let scenarioFile = "";
let wrapper = "";
let apiRequests: string[] = [];
let api: ReturnType<typeof Bun.serve> | undefined;

beforeEach(() => {
  for (const key of ["OPENCODEX_HOME", "OPENCODEX_VIBE_ACP_BIN", "MISTRAL_API_KEY", "OCX_VIBE_ACP_DELEGATION"]) saved[key] = process.env[key];
  delete process.env.OCX_VIBE_ACP_DELEGATION;
  isolatedCodexHome = installIsolatedCodexHome("ocx-vibe-acp-codex-");
  testDir = mkdtempSync(join(tmpdir(), "ocx-vibe-acp-server-"));
  process.env.OPENCODEX_HOME = join(testDir, "home");
  // A key in the proxy's own environment must never reach the agent.
  process.env.MISTRAL_API_KEY = "host-mistral-key-must-not-leak";
  recordFile = join(testDir, "record.jsonl");
  scenarioFile = join(testDir, "scenario");
  writeFileSync(scenarioFile, "answer");
  wrapper = join(testDir, "vibe-acp");
  writeFileSync(wrapper, `#!/bin/sh
VIBE_FAKE_SCENARIO_FILE=${shellLiteral(scenarioFile)} VIBE_FAKE_RECORD_FILE=${shellLiteral(recordFile)} exec ${shellLiteral(process.execPath)} ${shellLiteral(fixturePath("vibe-acp/fake-vibe-acp.ts"))} "$@"
`);
  chmodSync(wrapper, 0o755);
  process.env.OPENCODEX_VIBE_ACP_BIN = wrapper;
  apiRequests = [];
  api = Bun.serve({
    port: 0,
    fetch: async req => {
      apiRequests.push(new URL(req.url).pathname);
      const body = await req.json() as { stream?: boolean };
      const chunk = { id: "c1", object: "chat.completion.chunk", model: "mistral-small", choices: [{ index: 0, delta: { role: "assistant", content: "api answer" }, finish_reason: null }] };
      const end = { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } };
      if (body.stream) return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(end)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
      return Response.json({ id: "c1", object: "chat.completion", model: "mistral-small", choices: [{ index: 0, message: { role: "assistant", content: "api answer" }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } });
    },
  });
});

afterEach(async () => {
  await api?.stop(true);
  for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  isolatedCodexHome?.restore();
  isolatedCodexHome = null;
  if (testDir) removeTreeWithRetry(testDir);
});

function config(): OcxConfig {
  return {
    port: 0, hostname: "127.0.0.1", defaultProvider: "mistral-vibe-acp",
    providers: {
      // The registry's mistral row has a fixed endpoint, so the API side is the same openai-chat wire under
      // a custom name pointed at the mock; a real Mistral endpoint is never contacted by this test.
      "mistral-api": { adapter: "openai-chat", baseUrl: `http://127.0.0.1:${api!.port}/v1`, allowPrivateNetwork: true, apiKey: "test-mistral-api-key", models: ["mistral-small"], liveModels: false },
      "mistral-vibe-acp": { adapter: "vibe-acp", baseUrl: "https://docs.mistral.ai/vibe/code/use-vibe-in-other-ides", models: ["vibe"], liveModels: false },
    },
  } as OcxConfig;
}

const turn = (model: string, text = "Explain how this project runs its tests.") =>
  JSON.stringify({ model, stream: true, input: [{ role: "user", content: [{ type: "input_text", text }] }] });

const records = () => existsSync(recordFile) ? readFileSync(recordFile, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];

describe.skipIf(process.platform === "win32")("mistral-vibe-acp beside the Mistral API provider", () => {
  test("every Vibe failure and a cancelled turn stop with their reason and send nothing to the Mistral API", async () => {
    saveConfig(config());
    const server = startServer(0);
    try {
      const post = (body: string, signal?: AbortSignal) =>
        fetch(new URL("/v1/responses", server.url), { method: "POST", headers: { "content-type": "application/json" }, body, signal });

      // A working Vibe turn first: the answer streams and the agent never sees a Mistral API key.
      const answered = await (await post(turn("mistral-vibe-acp/vibe"))).text();
      expect(answered).toContain("vibe says hello");
      expect(answered).toContain("response.completed");
      expect(JSON.stringify(records()[0]!.env)).not.toContain("host-mistral-key-must-not-leak");
      expect(records()[0]!.env.MISTRAL_API_KEY).toBeUndefined();

      for (const [scenario, code] of [["signed-out", "vibe_acp_auth_required"], ["allowance", "vibe_acp_allowance_exhausted"]] as const) {
        writeFileSync(scenarioFile, scenario);
        const text = await (await post(turn("mistral-vibe-acp/vibe"))).text();
        expect(text, scenario).toContain(code);
        expect(text, scenario).not.toContain("api answer");
        // The agent's own error text never reaches the client.
        expect(text, scenario).not.toContain("sk-nevershow");
        expect(text, scenario).not.toContain("Usage limit reached for your Vibe plan");
      }

      writeFileSync(scenarioFile, "slow");
      const controller = new AbortController();
      const response = await post(turn("mistral-vibe-acp/vibe"), controller.signal);
      const reader = response.body!.getReader();
      let seen = "";
      while (!seen.includes("working on it")) {
        const { value, done } = await reader.read();
        if (done) break;
        seen += new TextDecoder().decode(value);
      }
      controller.abort();
      await reader.cancel().catch(() => {});
      const deadline = Date.now() + 10_000;
      while (!records().some(record => record.cancelled === "vibe-1") && Date.now() < deadline) await Bun.sleep(50);
      expect(records().some(record => record.cancelled === "vibe-1")).toBe(true);

      process.env.OPENCODEX_VIBE_ACP_BIN = join(testDir, "missing", "vibe-acp");
      const missing = await (await post(turn("mistral-vibe-acp/vibe"))).text();
      expect(missing).toContain("vibe_acp_unavailable");

      // Nothing above reached the Mistral API.
      expect(apiRequests).toEqual([]);

      // A separate conversation on the API provider still works, with neither provider changed.
      const apiText = await (await post(turn("mistral-api/mistral-small", "Hello API"))).text();
      expect(apiText).toContain("api answer");
      expect(apiRequests).toEqual(["/v1/chat/completions"]);
    } finally {
      await server.stop(true);
    }
  }, 60_000);

  test.each([true, false])("an exhausted Vibe combo cannot fall through to a paid API (stream=%s)", async stream => {
    clearComboSelectionState();
    clearComboTargetCooldowns();
    const base = config();
    base.combos = { pair: { strategy: "failover", targets: [
      { provider: "mistral-vibe-acp", model: "vibe" }, { provider: "mistral-api", model: "mistral-small" },
    ] } };
    saveConfig(base);
    writeFileSync(scenarioFile, "allowance");
    const server = startServer(0);
    try {
      const response = await fetch(new URL("/v1/responses", server.url), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...JSON.parse(turn("combo/pair")), stream }),
      });
      const text = await response.text();
      expect(records()).toHaveLength(1);
      expect(apiRequests).toEqual([]);
      expect(text).toContain("vibe_acp_allowance_exhausted");
    } finally {
      await server.stop(true);
    }
  }, 30_000);

  test("a subagent turn passes by default (D7) and is refused by preflight when OCX_VIBE_ACP_DELEGATION=0", async () => {
    saveConfig(config());
    const server = startServer(0);
    try {
      const openResponse = await fetch(new URL("/v1/responses", server.url), {
        method: "POST",
        headers: { "content-type": "application/json", "x-codex-turn-metadata": JSON.stringify({ subagent_kind: "thread_spawn" }) },
        body: turn("mistral-vibe-acp/vibe"),
      });
      expect(openResponse.status).toBe(200);
      expect(await openResponse.text()).toContain("vibe says hello");
      const openCount = records().length;

      process.env.OCX_VIBE_ACP_DELEGATION = "0";
      const response = await fetch(new URL("/v1/responses", server.url), {
        method: "POST",
        headers: { "content-type": "application/json", "x-codex-turn-metadata": JSON.stringify({ subagent_kind: "thread_spawn" }) },
        body: turn("mistral-vibe-acp/vibe"),
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: { type: "permission_error", code: "vibe_acp_interactive_only" } });
      expect(records().length).toBe(openCount);
      expect(apiRequests).toEqual([]);
    } finally {
      await server.stop(true);
    }
  }, 30_000);

  test("the dashboard provider test never sends a model listing for a Vibe row", async () => {
    const listing: string[] = [];
    const upstream = Bun.serve({ port: 0, fetch: req => { listing.push(new URL(req.url).pathname); return Response.json({ data: [{ id: "listed" }] }); } });
    const base = config();
    base.providers["my-vibe"] = { adapter: "vibe-acp", baseUrl: `http://127.0.0.1:${upstream.port}/v1`, allowPrivateNetwork: true, models: ["vibe"], liveModels: true } as never;
    saveConfig(base);
    const server = startServer(0);
    try {
      const response = await managementFetch(new URL("/api/providers/test?name=my-vibe", server.url), { method: "POST" });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ applicable: false, reason: "static_catalog" });
      expect(listing).toEqual([]);
    } finally {
      await server.stop(true);
      await upstream.stop(true);
    }
  }, 30_000);
});

describe("mistral-vibe-acp inside a routing profile", () => {
  test("a refused Vibe candidate ends the request instead of hopping to the Mistral API candidate", async () => {
    const trace: RouteDecisionTraceV1 = {
      version: 1, decisionId: "decision-vibe", createdAt: 1, requestedModel: "policy/mistral", routeKind: "policy",
      profile: { id: "mistral", revision: "rev-1" }, requirements: [],
      candidates: [
        { provider: "mistral-vibe-acp", model: "vibe", eligible: true, exclusions: [], score: { total: 0.9, components: {} } },
        { provider: "mistral-api", model: "mistral-small", eligible: true, exclusions: [], score: { total: 0.8, components: {} } },
      ],
      selected: { candidateIndex: 0, provider: "mistral-vibe-acp", model: "vibe", reason: "highest-score" },
    };
    const seen: string[] = [];
    const request = new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "policy/mistral", input: "hello", stream: false }),
    });
    const logCtx = { requestedModel: "policy/mistral", routeDecision: trace, attempts: [] } as unknown as RequestLogContext;
    process.env.OCX_VIBE_ACP_DELEGATION = "0";
    const response = await handleResponsesWithPolicyFallback(request, config(), logCtx, {}, {
      runCore: async (req, _config, context, options) => {
        const body = await req.json() as { model: string };
        options.onRequestBodyParsed?.(body);
        context.routeDecision = trace;
        seen.push(body.model);
        if (seen.length > 1) return Response.json({ status: "completed" });
        return vibeAcpPreflightResponse({
          adapterName: "vibe-acp", provider: undefined, requestHeaders: req.headers, forwardHeaders: new Headers(), body,
          comboAttempt: false, internalDecisionCall: false, subagentFallback: false, policyRoute: true, logCtx: context,
        })!;
      },
    });
    expect(seen).toEqual(["policy/mistral"]);
    expect(response.status).toBe(403);
    // Outside a listener scope the caller is not proven local, so the local-only code answers; either
    // refusal is final, and the API candidate is never tried.
    expect(await response.json()).toMatchObject({ error: { type: "permission_error", code: "vibe_acp_local_only" } });
  });
});
