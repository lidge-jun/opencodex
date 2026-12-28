import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { getDefaultConfig, validateConfigCandidate } from "../../src/config";
import { configSchema } from "../../src/config/schema/config-schema";
import { parseRequest } from "../../src/responses/parser";
import { COMPACT_PROMPT, SUMMARY_PREFIX } from "../../src/responses/compaction";
import { HISTORY_BUDGET_NOTICE } from "../../src/responses/compaction-history-budget";
import { prepareCompactionProtection } from "../../src/server/responses/compaction-protection";
import { isNonReplayableResponse } from "../../src/lib/upstream-retry";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { expandOwnedResponseInput, handleOwnedResponses as handleResponses } from "../helpers/response-replay-owner";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { clearResponseStateForTests } from "../../src/responses/state";

const user = (text: string) => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });
const gateway: OcxProviderConfig = { adapter: "openai-responses", baseUrl: "https://gw.example.invalid/v1", authMode: "key", apiKey: "synthetic-key", statelessResponses: true };
const policy = { sourceModels: ["gw/m"], historyMaxTokens: 2000, maxRapidCompactions: 3 };
const config = () => ({ ...getDefaultConfig(), defaultProvider: "gw", providers: { gw: gateway }, compactionProtection: policy });
const input = () => [user("Authorized pending task."), user(`${SUMMARY_PREFIX}\nPrior work is complete.`)];

describe("compaction protection config and request policy", () => {
  test("off by default; valid config roundtrips and malformed optional blocks degrade alone", () => {
    expect(getDefaultConfig().compactionProtection).toBeUndefined();
    expect(validateConfigCandidate(config()).ok).toBe(true);
    expect(configSchema.parse(config()).compactionProtection).toEqual(policy);
    for (const value of [{ ...policy, sourceModels: [] }, { ...policy, sourceModels: ["*"] }, { ...policy, historyMaxTokens: 0 },
      { ...policy, maxRapidCompactions: 0 }, { ...policy, historyMaxTokens: 1.5 }, { ...policy, unknown: true }]) {
      const invalid = { ...config(), compactionProtection: value };
      expect(validateConfigCandidate(invalid).ok).toBe(false);
      expect(configSchema.parse(invalid).compactionProtection).toBeUndefined();
      expect(configSchema.parse(invalid).providers.gw).toBeDefined();
    }
  });

  test("newest original task stays stable across changing checkpoint text; refusal is nonreplayable", async () => {
    const lane = randomUUID();
    for (let index = 0; index < 5; index++) {
      const body = { model: "m", input: [user("Authorized pending task."), user(`${SUMMARY_PREFIX}\ncheckpoint ${index}`), { type: "compaction_trigger" }] };
      const parsed = parseRequest(body);
      parsed._compactionRequest = true;
      const outcome = prepareCompactionProtection({ req: new Request("http://localhost/v1/responses", { headers: { "thread-id": lane } }),
        config: config(), logCtx: { model: "", provider: "" }, options: {}, parsed, provider: gateway, providerName: "gw", adapterName: "openai-responses" });
      expect(parsed._compactionHistoryMaxTokens).toBe(2000);
      if (index < 3) expect(outcome.refusal).toBeUndefined();
      else {
        expect(outcome.refusal?.status).toBe(400);
        expect(isNonReplayableResponse(outcome.refusal!)).toBe(true);
        expect(await outcome.refusal!.json()).toMatchObject({ error: { code: "compaction_loop_detected" } });
      }
    }
  });

  test("manual metadata agrees, WS ignores handshake metadata, and authenticated principals isolate lanes", () => {
    const lane = randomUUID();
    const manual = JSON.stringify({ request_kind: "compaction", compaction: { trigger: "manual" } });
    const check = (principal: string, options = {}, client: Record<string, string> = {}) => {
      const body = { model: "m", input: [...input(), user(COMPACT_PROMPT)], client_metadata: client };
      const parsed = parseRequest(body); parsed._admissionPrincipalId = principal;
      return prepareCompactionProtection({ req: new Request("http://localhost/v1/responses", { headers: { "thread-id": lane, "x-codex-turn-metadata": manual } }),
        config: config(), logCtx: { model: "", provider: "" }, options, parsed, provider: gateway, providerName: "gw", adapterName: "openai-responses" });
    };
    for (let index = 0; index < 5; index++) expect(check("a").refusal).toBeUndefined();
    for (let index = 0; index < 3; index++) expect(check("a", { inboundTransport: "websocket" }).refusal).toBeUndefined();
    expect(check("a", { inboundTransport: "websocket" }).refusal?.status).toBe(400);
    expect(check("b", { inboundTransport: "websocket" }).refusal).toBeUndefined();
    expect(check("a", { inboundTransport: "websocket" }, { "x-codex-turn-metadata": manual }).refusal).toBeUndefined();
  });

  test("model scope, native destination, adapter type and missing lane fail narrow", () => {
    for (const variant of ["off", "other-model", "native", "chat", "no-lane"]) {
      const cfg = config();
      if (variant === "off") delete (cfg as OcxConfig).compactionProtection;
      if (variant === "other-model") cfg.compactionProtection = { ...policy, sourceModels: ["other/*"] };
      const provider = variant === "native" ? { ...gateway, baseUrl: "https://api.openai.com/v1" } : gateway;
      const parsed = parseRequest({ model: "m", input: [...input(), { type: "compaction_trigger" }] });
      const req = new Request("http://localhost/v1/responses", { headers: variant === "no-lane" ? {} : { "thread-id": randomUUID() } });
      for (let index = 0; index < 5; index++) expect(prepareCompactionProtection({ req, config: cfg, logCtx: { model: "", provider: "" }, options: {},
        parsed, provider, providerName: "gw", adapterName: variant === "chat" ? "openai-chat" : "openai-responses" }).refusal).toBeUndefined();
      expect(parsed._compactionHistoryMaxTokens).toBe(variant === "no-lane" ? 2000 : undefined);
    }
  });

  test("multimodal instructions and external task envelopes reset an exhausted task without turn metadata", () => {
    const image = { type: "input_image", image_url: "https://example.invalid/synthetic.png" };
    for (const task of [
      { type: "message", role: "user", content: [{ type: "input_text", text: "Inspect the new synthetic image." }, image] },
      { type: "message", role: "user", content: [image] },
      { type: "function_call_output", id: "task_synthetic", namespace: "functions", name: "task", output: "A new authorized external task." },
      { type: "function_call_output", id: "task_synthetic", namespace: "functions", name: "task", output: [{ type: "input_text", text: "Inspect this task image." }, image] },
    ]) {
      const lane = randomUUID();
      const check = (items: unknown[]) => {
        const parsed = parseRequest({ model: "m", input: [...input(), ...items, { type: "compaction_trigger" }] });
        parsed._compactionRequest = true;
        return prepareCompactionProtection({ req: new Request("http://localhost/v1/responses", { headers: { "thread-id": lane } }),
          config: config(), logCtx: { model: "", provider: "" }, options: {}, parsed, provider: gateway, providerName: "gw", adapterName: "openai-responses" });
      };
      for (let index = 0; index < 3; index++) expect(check([]).refusal).toBeUndefined();
      expect(check([]).refusal?.status).toBe(400);
      for (let index = 0; index < 3; index++) expect(check([task]).refusal).toBeUndefined();
      expect(check([task]).refusal?.status).toBe(400);
    }
  });
});

describe("real handler outbound policy", () => {
  const originalFetch = globalThis.fetch;
  const priorHome = process.env.OPENCODEX_HOME;
  let home: string;
  let release: (() => void) | undefined;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "ocx-compaction-protection-"));
    process.env.OPENCODEX_HOME = home; clearResponseStateForTests(); release = acquireOwnedSpendHome();
  });
  afterEach(() => {
    globalThis.fetch = originalFetch; release?.(); release = undefined; clearResponseStateForTests(); removeTreeWithRetry(home);
    if (priorHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = priorHome;
  });
  test("budgeted previous_response_id continuations retain and deduplicate complete canonical replay", async () => {
    const sent: Record<string, unknown>[] = [];
    globalThis.fetch = (async (_request: RequestInfo | URL, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)));
      const index = sent.length;
      return Response.json({ id: `resp_budget_${index}`, object: "response", status: "completed", output: [
        { type: "message", id: `msg_budget_${index}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: `answer_${index}`, annotations: [] }] },
      ], usage: { input_tokens: 100, output_tokens: 10 } });
    }) as typeof fetch;
    let canonical: unknown[] = [...Array.from({ length: 180 }, (_, index) => user(`old_${index} ` + "Earlier synthetic work. ".repeat(200))), ...input()];
    let previous: string | undefined;
    for (let turn = 0; turn < 3; turn++) {
      const response = await handleResponses(new Request("http://localhost/v1/responses", { method: "POST",
        headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "gw/m", stream: false, store: true,
          input: canonical, ...(previous ? { previous_response_id: previous } : {}) }),
      }), config(), { model: "", provider: "" });
      expect(response.status).toBe(200);
      const result = await response.json() as { id: string; output: unknown[] };
      const payload = JSON.stringify(sent[turn]);
      expect(payload).toContain(HISTORY_BUDGET_NOTICE);
      expect(payload).not.toContain("old_0 " );
      expect(payload).toContain("Authorized pending task.");
      if (turn > 0) expect(payload.match(new RegExp(`answer_${turn}`, "g"))).toHaveLength(1);
      canonical = [...canonical, ...result.output, user(`Follow-up ${turn}: verify only.`)];
      const expanded = expandOwnedResponseInput({ model: "m", previous_response_id: result.id, input: canonical }) as { input: unknown[] };
      expect(expanded.input).toEqual(canonical);
      expect(JSON.stringify(expanded)).toContain("old_0 " );
      expect(JSON.stringify(expanded)).not.toContain(HISTORY_BUDGET_NOTICE);
      previous = result.id;
    }
  });
  test("config reaches the actual wire, repeated compact sends stop before the upstream, and a new task resumes", async () => {
    const sent: Record<string, unknown>[] = [];
    globalThis.fetch = (async (_request: RequestInfo | URL, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)));
      return Response.json({ id: `resp_test_${sent.length}`, object: "response", status: "completed", output: [
        { type: "message", id: `msg_test_${sent.length}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: "Synthetic checkpoint.", annotations: [] }] },
      ], usage: { input_tokens: 100, output_tokens: 10 } });
    }) as typeof fetch;
    const lane = randomUUID();
    const history = [...Array.from({ length: 180 }, (_, index) => user(`old_${index} ` + "Earlier synthetic work. ".repeat(200))), ...input()];
    const send = async (compact: boolean, newTask = false) => {
      const response = await handleResponses(new Request("http://localhost/v1/responses", { method: "POST",
        headers: { "content-type": "application/json", "thread-id": lane }, body: JSON.stringify({ model: "gw/m", stream: false,
          input: [...history, ...(newTask ? [user("New task: only report status.")] : []), ...(compact ? [{ type: "compaction_trigger" }] : [])] }),
      }), config(), { model: "", provider: "" });
      const body = await response.json();
      return { response, body };
    };
    expect((await send(false)).response.status).toBe(200);
    expect(JSON.stringify(sent[0])).toContain(HISTORY_BUDGET_NOTICE);
    expect(JSON.stringify(sent[0])).not.toContain("old_0 " );
    for (let round = 0; round < 3; round++) {
      expect((await send(true)).response.status).toBe(200);
      for (let request = 0; request < 3; request++) expect((await send(false)).response.status).toBe(200);
    }
    const count = sent.length;
    const blocked = await send(true);
    expect(blocked.response.status).toBe(400);
    expect(blocked.body).toMatchObject({ error: { code: "compaction_loop_detected" } });
    expect(sent).toHaveLength(count);
    expect((await send(true, true)).response.status).toBe(200);
    expect(sent).toHaveLength(count + 1);
  });
});
