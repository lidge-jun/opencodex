import { afterAll, expect, test } from "bun:test";
import { providerConfigSchema } from "../../src/config/schema/leaf-validators";
import { deriveProviderPresets, enrichProviderFromRegistry, providerConfigSeed } from "../../src/providers/derive";
import { getProviderRegistryEntry } from "../../src/providers/registry";
import { routedProviderConfig } from "../../src/providers/routed-config";
import { handleResponses } from "../../src/server/responses";
import { applyProviderCompatPatchFields, carryProviderCompatFields, providerCompatFieldConfigError, sampleProviderOverwrite } from "../../src/server/management/provider-overwrite-carry";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";

const releaseSpendHome = acquireOwnedSpendHome();
afterAll(() => releaseSpendHome());

const local: OcxProviderConfig = { adapter: "openai-responses", baseUrl: "http://127.0.0.1:18086/v1", authMode: "local", allowPrivateNetwork: true };

test("the oMLX preset is a local Responses destination with phase inference seeded", () => {
  const entry = getProviderRegistryEntry("omlx")!;
  expect(entry).toMatchObject({ adapter: "openai-responses", baseUrl: "http://localhost:8000/v1", authKind: "local", messagePhaseInference: true });
  expect(providerConfigSeed(entry).messagePhaseInference).toBe(true);
  expect(deriveProviderPresets().find(preset => preset.id === "omlx")).toMatchObject({ auth: "local", adapter: "openai-responses", baseUrl: "http://localhost:8000/v1" });
  for (const other of ["ollama", "vllm", "lm-studio", "openai"]) {
    expect(providerConfigSeed(getProviderRegistryEntry(other)!).messagePhaseInference).toBeUndefined();
  }
});

test("an oMLX config saved before the preset backfills at load and route time, while false wins", () => {
  const loaded = { ...local };
  enrichProviderFromRegistry("omlx", loaded);
  expect(loaded.messagePhaseInference).toBe(true);
  expect(loaded.baseUrl).toBe("http://127.0.0.1:18086/v1");
  expect(routedProviderConfig("omlx", local).messagePhaseInference).toBe(true);
  expect(routedProviderConfig("omlx", { ...local, messagePhaseInference: false }).messagePhaseInference).toBe(false);
  const explicitFalse = { ...local, messagePhaseInference: false };
  enrichProviderFromRegistry("omlx", explicitFalse);
  expect(explicitFalse.messagePhaseInference).toBe(false);
  expect(routedProviderConfig("custom-local", local).messagePhaseInference).toBeUndefined();
  expect(providerConfigSchema.parse(loaded).messagePhaseInference).toBe(true);
});

test("a same-destination save keeps an explicit false over a newly seeded true, and a move drops it", () => {
  const stored = { ...local, messagePhaseInference: false };
  const candidate = { ...local };
  const sample = sampleProviderOverwrite(candidate);
  enrichProviderFromRegistry("omlx", candidate);
  expect(candidate.messagePhaseInference).toBe(true);
  carryProviderCompatFields(candidate, stored, sample);
  expect(candidate.messagePhaseInference).toBe(false);
  const moved = { ...local, baseUrl: "http://other.lan:8000/v1" };
  carryProviderCompatFields(moved, stored, sampleProviderOverwrite(moved));
  expect(moved.messagePhaseInference).toBeUndefined();
});

test("PATCH sets, clears and type-checks messagePhaseInference", () => {
  for (const value of [true, false]) {
    const next = { ...local };
    expect(applyProviderCompatPatchFields({ messagePhaseInference: value }, next, "omlx")).toEqual({ touched: true });
    expect(next.messagePhaseInference).toBe(value);
  }
  const cleared = { ...local, messagePhaseInference: false };
  expect(applyProviderCompatPatchFields({ messagePhaseInference: null }, cleared, "omlx")).toEqual({ touched: true });
  expect(cleared.messagePhaseInference).toBeUndefined();
  for (const value of ["true", 1, {}, []]) {
    expect(providerCompatFieldConfigError({ messagePhaseInference: value })).toBe("messagePhaseInference must be a boolean");
    expect(applyProviderCompatPatchFields({ messagePhaseInference: value }, { ...local }, "omlx")).toEqual({ error: "messagePhaseInference must be a boolean" });
  }
});

const frame = (event: Record<string, unknown>) => "event: " + String(event.type) + "\ndata: " + JSON.stringify(event) + "\n\n";
const message = (id: string, text: string) => ({ id, type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] });
const call = { id: "fc_1", type: "function_call", status: "completed", call_id: "call_1", name: "get_time", arguments: "{\"city\":\"Seoul\"}" };

/** An oMLX-shaped upstream: narration, a tool call, no phase field anywhere. */
function phaselessUpstream() {
  const body = [
    frame({ type: "response.created", response: { id: "resp_1", status: "in_progress", output: [] } }),
    frame({ type: "response.output_item.added", output_index: 0, item: { ...message("msg_1", ""), status: "in_progress", content: [] } }),
    frame({ type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: "msg_1", delta: "I'll check the time." }),
    frame({ type: "response.output_item.done", output_index: 0, item: message("msg_1", "I'll check the time.") }),
    frame({ type: "response.output_item.added", output_index: 1, item: { ...call, status: "in_progress", arguments: "" } }),
    frame({ type: "response.output_item.done", output_index: 1, item: call }),
    frame({ type: "response.completed", response: { id: "resp_1", status: "completed", output: [message("msg_1", "I'll check the time."), call],
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } }),
  ].join("");
  return Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(body, { headers: { "content-type": "text/event-stream" } }) });
}

async function phasesThrough(providerName: string, provider: OcxProviderConfig): Promise<unknown[]> {
  const server = phaselessUpstream();
  try {
    const config: OcxConfig = { port: 0, defaultProvider: providerName, providers: { [providerName]: { ...provider, baseUrl: server.url + "v1" } } };
    const response = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: providerName + "/Qwen4-35B-A3B", stream: true, store: false,
        input: [{ role: "user", content: [{ type: "input_text", text: "What time is it in Seoul?" }] }],
        tools: [{ type: "function", name: "get_time", parameters: { type: "object", properties: { city: { type: "string" } } } }] }),
    }), config, { model: "", provider: "" });
    expect(response.status).toBe(200);
    const events = (await response.text()).split("\n").filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6)));
    return events.filter(event => event.type === "response.output_item.done" && event.item.type === "message").map(event => event.item.phase);
  } finally { server.stop(true); }
}

test("an oMLX route marks narration before a tool call as commentary without any explicit flag", async () => {
  expect(await phasesThrough("omlx", local)).toEqual(["commentary"]);
});

test("an explicit false and an unrelated custom provider keep the upstream bytes", async () => {
  expect(await phasesThrough("omlx", { ...local, messagePhaseInference: false })).toEqual([undefined]);
  expect(await phasesThrough("custom-local", local)).toEqual([undefined]);
});
