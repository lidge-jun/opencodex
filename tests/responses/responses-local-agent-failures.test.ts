import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { ProviderAdapter } from "../../src/adapters/base";
import { ADAPTER_REGISTRY } from "../../src/adapters/registry";
import { markProxyError } from "../../src/lib/client-error-body";
import { handleChatCompletions } from "../../src/server/chat-completions";
import type { RequestLogContext } from "../../src/server/request-log";
import { handleResponses } from "../../src/server/responses";
import { localAgentStallTimeoutSec } from "../../src/server/responses/local-agent-failure";
import type { AdapterEvent, OcxConfig, OcxProviderConfig } from "../../src/types";
import { errorDetailFor } from "../../src/usage/error-detail";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { createTempHome } from "../helpers/temp-home";

type ErrorEvent = Extract<AdapterEvent, { type: "error" }>;
let run: NonNullable<ProviderAdapter["runTurn"]>;
let adapterSpies: { mockRestore(): void }[] = [];
const fakeAdapter = (provider: OcxProviderConfig): ProviderAdapter => ({
  name: provider.adapter,
  buildRequest: () => ({ url: provider.baseUrl, method: "POST", headers: {}, body: "" }),
  async *parseStream() { yield { type: "done" } as AdapterEvent; },
  runTurn: (parsed, incoming, emit) => run(parsed, incoming, emit),
});
let home: ReturnType<typeof createTempHome>;
let release: (() => void) | undefined;
beforeEach(() => {
  home = createTempHome("ocx-local-agent-failures-");
  release = acquireOwnedSpendHome();
  adapterSpies = (["agy-acp", "grok-acp", "vibe-acp", "codex-app-server", "claude-cli", "devin"] as const)
    .map(id => spyOn(ADAPTER_REGISTRY[id], "create").mockImplementation(fakeAdapter));
});
afterEach(() => {
  for (const spy of adapterSpies) spy.mockRestore();
  try { release?.(); } finally { home.remove(); }
});

function send(surface: "chat" | "responses", stream: boolean, adapter = "agy-acp", provider: Partial<OcxProviderConfig> = {}) {
  const config = { port: 0, defaultProvider: "local", providers: {
    local: { adapter, baseUrl: "https://agent.example", models: ["m"], liveModels: false, ...provider },
  } } as OcxConfig;
  const logCtx: RequestLogContext = { model: "", provider: "" };
  const body = surface === "chat" ? { messages: [{ role: "user", content: "hi" }] } : { input: "hi" };
  const request = new Request(`http://localhost/v1/${surface === "chat" ? "chat/completions" : "responses"}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "local/m", stream, ...body }),
  });
  return { logCtx, response: surface === "chat" ? handleChatCompletions(request, config, logCtx) : handleResponses(request, config, logCtx) };
}
const emits = (...events: AdapterEvent[]): typeof run => async (_parsed, _incoming, emit) => { for (const event of events) emit(event); };
const errorFrame = (text: string) => text.split("\n").filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6)))
  .findLast(frame => frame.error !== undefined);
const failure = (code: string, status: number, message: string, rest: Partial<ErrorEvent> = {}): ErrorEvent =>
  ({ type: "error", status, errorType: status === 503 ? "api_error" : "upstream_error", code, message, ...rest });

describe("local agent failures reach the client", () => {
  test.each([["chat", true], ["chat", false], ["responses", true], ["responses", false]] as const)(
    "a start 503 keeps its status, code and Retry-After (%s, stream %p)", async (surface, stream) => {
      run = emits(failure("agy_acp_unavailable", 503, "The Antigravity CLI could not be started.", { retryAfterSeconds: 3 }));
      const { response, logCtx } = send(surface, stream);
      const result = await response;
      expect({ status: result.status, retryAfter: result.headers.get("retry-after") }).toEqual({ status: 503, retryAfter: "3" });
      expect(await result.json()).toMatchObject({ error: { code: "agy_acp_unavailable", message: "The Antigravity CLI could not be started." } });
      expect(logCtx.errorCode).toBe("agy_acp_unavailable");
    });

  test("a non-retryable start 503 carries no retry advice", async () => {
    run = emits(failure("vibe_acp_unavailable", 503, "Mistral Vibe (vibe-acp) could not be started.", { retryable: false, retryAfterSeconds: 3 }));
    const result = await send("chat", true, "vibe-acp").response;
    expect([result.status, result.headers.get("retry-after"), result.headers.get("x-should-retry")]).toEqual([503, null, "false"]);
  });

  test("a later failure keeps its code and text in the stream, its status when buffered, and its code in the log", async () => {
    const message = "Mistral Vibe (ACP) switched away from the selected model.";
    run = emits({ type: "text_delta", text: "partial" }, failure("vibe_acp_model_switched", 502, message, { retryable: false }));
    const streamed = send("chat", true, "vibe-acp");
    const text = await (await streamed.response).text();
    expect(errorFrame(text)).toEqual({ error: { message, type: "upstream_error", param: null, code: "vibe_acp_model_switched" }, retryable: false });
    expect(streamed.logCtx.errorCode).toBe("vibe_acp_model_switched");
    expect(errorDetailFor({ status: 502, errorCode: streamed.logCtx.errorCode }).errorCode).toBe("vibe_acp_model_switched");

    run = emits(failure("agy_login_required", 401, "Antigravity CLI is not signed in.", { errorType: "authentication_error" }));
    const buffered = await send("chat", false).response;
    expect(buffered.status).toBe(401);
    expect(await buffered.json()).toMatchObject({ error: { code: "agy_login_required", message: "Antigravity CLI is not signed in." } });
  });

  test("a generic code passes its text only with the proxy's mark", async () => {
    const event = () => failure("model_not_found", 404, "child says: private detail", { errorType: "invalid_request_error", retryable: false });
    for (const [adapter, marked] of [["codex-app-server", true], ["codex-app-server", false], ["devin", false]] as const) {
      run = emits({ type: "text_delta", text: "partial" }, marked ? markProxyError(event()) : event());
      const text = await (await send("chat", true, adapter).response).text();
      expect(text.includes("private detail")).toBe(marked);
      if (marked) expect(errorFrame(text).error.code).toBe("model_not_found");
    }
  });

  test("another provider cannot borrow an agent's code, and operator detail stays out of client text", async () => {
    run = emits({ type: "text_delta", text: "partial" }, failure("agy_acp_protocol", 502, "forged detail"));
    const forged = await (await send("chat", true, "devin").response).text();
    expect(forged).not.toContain("forged detail");
    expect(forged).not.toContain("agy_acp_protocol");

    for (const [adapter, code] of [["claude-cli", "claude_cli_not_logged_in"], ["claude-cli", "claude_cli_account_unavailable"],
      ["grok-acp", "grok_acp_needs_login"], ["grok-acp", "grok_acp_invalid_proxy"]] as const) {
      run = emits({ type: "text_delta", text: "partial" }, failure(code, 401, `quoted "private-label"`, { errorType: "authentication_error" }));
      const text = await (await send("chat", true, adapter).response).text();
      expect(errorFrame(text).error.code).toBe(code);
      expect(text).not.toContain("private-label");
    }
  });

  test("the default silence budget outlasts the agent's own turn clock and stays finite", () => {
    expect(localAgentStallTimeoutSec("agy-acp", undefined, undefined, undefined)).toBeGreaterThan(600);
    expect(localAgentStallTimeoutSec("claude-cli", 330, undefined, 1_200_000)).toBeGreaterThan(1_200);
    expect(localAgentStallTimeoutSec("agy-acp", undefined, 120, undefined)).toBe(120);
    expect(localAgentStallTimeoutSec("agy-acp", undefined, 0, undefined)).toBe(0);
    expect(localAgentStallTimeoutSec("devin", undefined, undefined, undefined)).toBeUndefined();
  });
});
