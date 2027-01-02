import { expect, test } from "bun:test";
import { carryProxyError, markProxyError, proxyErrorCode } from "../../src/lib/client-error-body";
import { drainedInnerErrorMessage, handleNativeChat } from "../../src/server/native-chat-bridge";
import { autoCompactionAbortResponse } from "../../src/server/responses/gpt-compaction-routing";
import { autoHeaders, baseConfig } from "../helpers/compaction-fixture";
import { handleGeminiGeneration } from "../../src/server/gemini-inbound";
import { handleOllamaGeneration } from "../../src/server/ollama-inbound";

test("native errors preserve only trusted manual-compaction guidance", async () => {
  const response = (code: string) => new Response(JSON.stringify({ error: { code, message: "private" } }), { status: 503 });
  expect(await drainedInnerErrorMessage(markProxyError(response("auto_compaction_manual_required"), undefined, "auto_compaction_manual_required"))).toContain("/compact");
  expect(await drainedInnerErrorMessage(response("auto_compaction_manual_required"))).toBe("upstream unavailable; retry later");
  expect(await drainedInnerErrorMessage(markProxyError(response("other"), undefined, "other"))).toBe("upstream unavailable; retry later");
  for (const status of [429, 503] as const) {
    const original = autoCompactionAbortResponse({ autoCompactionAbort: { status, code: "auto_compaction_manual_required", reason: "unconfigured", message: "private" } })!;
    expect(await drainedInnerErrorMessage(carryProxyError(original, new Response(original.body, { status })))).toContain("/compact");
  }
});

test.each(["gemini", "ollama"] as const)("%s native response gives manual-compaction guidance", async format => {
  const model = "antigravity-acp/gemini-4-neon";
  const config = baseConfig({ defaultProvider: "antigravity-acp", providers: {
    "antigravity-acp": { adapter: "agy-acp", baseUrl: "https://antigravity.google/docs/cli/acp", models: ["gemini-4-neon"] },
  } });
  const body = format === "gemini" ? { contents: [{ role: "user", parts: [{ text: "summarize" }] }] }
    : { model, messages: [{ role: "user", content: "summarize" }], stream: false };
  const req = new Request("http://localhost/native", { method: "POST", headers: autoHeaders(), body: JSON.stringify(body) });
  const log = { model: "", provider: "" };
  const ids = { requestId: `native-${format}`, start: Date.now() };
  const response = format === "gemini" ? await handleGeminiGeneration("generateContent", model, false, req, config, log, ids)
    : await handleOllamaGeneration("chat", req, config, log, ids);
  expect(response.status).toBe(503);
  const payload = await response.json() as { error: string | { message: string } };
  expect(typeof payload.error === "string" ? payload.error : payload.error.message).toContain("/compact");
});

test("native Chat bridge carries the manual-compaction reason through its error conversion", async () => {
  const model = "antigravity-acp/gemini-4-neon";
  const headers = autoHeaders();
  const req = new Request("http://localhost/api/chat", { method: "POST", headers });
  const originalBody = { model, messages: [{ role: "user", content: "summarize" }] };
  const config = baseConfig({ defaultProvider: "antigravity-acp", providers: {
    "antigravity-acp": { adapter: "agy-acp", baseUrl: "https://antigravity.google/docs/cli/acp", models: ["gemini-4-neon"] },
  } });
  const response = await handleNativeChat(req, originalBody, JSON.stringify(originalBody), config, { model: "", provider: "" }, { requestId: "native-test", start: Date.now() });
  expect(response.status).toBe(503);
  expect({ body: await response.clone().json(), code: proxyErrorCode(response) }).toMatchObject({ code: "auto_compaction_manual_required" });
  expect(await drainedInnerErrorMessage(response)).toContain("/compact");
});
