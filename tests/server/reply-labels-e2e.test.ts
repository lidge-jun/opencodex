import { expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearComboSelectionState, clearComboTargetCooldowns } from "../../src/combos";
import { clearKeyCooldowns } from "../../src/providers/key-failover";
import { createAdmittedHttpTurn } from "../../src/server/admitted-http-turn";
import { requestPolicyView } from "../../src/server/auth-cors";
import { createServeOptions, type ServeOptionsContext } from "../../src/server/index/serve-options";
import * as replyOutput from "../../src/server/responses/reply-label-output";
import type { WsData } from "../../src/server/ws-bridge";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { installIsolatedCodexHome } from "../helpers/isolated-codex-home";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";

test("Codex HTTP ingress labels only the successful fallback, follows the hub language and cleans replay", async () => {
  const previousHome = process.env.OPENCODEX_HOME;
  const home = mkdtempSync(join(tmpdir(), "ocx-reply-label-ingress-"));
  const codex = installIsolatedCodexHome("ocx-label-client-");
  process.env.OPENCODEX_HOME = home;
  const release = acquireOwnedSpendHome();
  const sends: { model: string; input: unknown; reasoning?: unknown }[] = [];
  const decorated = spyOn(replyOutput, "decorateReply");
  const provider = (model: string, fail = false): OcxProviderConfig => ({
    adapter: "openai-responses", baseUrl: "https://fixture.invalid/v1", authMode: "key", apiKey: "fixture-key",
    liveModels: false, models: [model], modelReasoningEfforts: { [model]: ["low", "high"] },
    fetch: (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      sends.push({ model: body.model, input: body.input, reasoning: body.reasoning });
      if (fail) return Response.json({ error: { type: "permission_denied", message: "fixture" } }, { status: 403 });
      const item = { type: "message", id: "msg_1", role: "assistant", status: "completed",
        phase: "final_answer", content: [{ type: "output_text", text: "A reply", annotations: [] }] };
      const response = { object: "response", id: "resp_1", model, status: "completed", output: [item],
        usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 } };
      const headers = { "openai-model": model };
      if (!body.stream) return Response.json(response, { headers });
      const events = [
        { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
        { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
        { type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: "A reply" },
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response },
      ];
      const bytes = events.map(e => new TextEncoder().encode("event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n"));
      // A real stream is still open when its headers have been routed.
      const live = new ReadableStream<Uint8Array>({ async pull(c) {
        await Bun.sleep(2);
        const next = bytes.shift();
        if (next) c.enqueue(next); else c.close();
      } }, { highWaterMark: 0 });
      return new Response(live, { headers: { ...headers, "content-type": "text/event-stream" } });
    }) as typeof fetch,
  });
  const chatWire: Record<string, unknown>[] = [];
  const chat = (model: string, extra: Partial<OcxProviderConfig>): OcxProviderConfig => ({
    adapter: "openai-chat", baseUrl: "https://chat.invalid/v1", authMode: "key", apiKey: "fixture-key",
    liveModels: false, models: [model], ...extra,
    fetch: (async (_url: string, init: RequestInit) => {
      chatWire.push(JSON.parse(String(init.body)));
      const chunk = (delta: unknown, finish_reason: string | null = null) => "data: " + JSON.stringify({
        id: "chat_1", object: "chat.completion.chunk", model, choices: [{ index: 0, delta, finish_reason }] }) + "\n\n";
      return new Response(chunk({ role: "assistant", content: "A reply" }) + chunk({}, "stop") + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch,
  });
  const first = "gemini-3.8-flash", last = "gpt-6.2-sol", plain = "deepseek-v3";
  const effortless = {
    "chat-disabled": chat(plain, { noReasoningModels: [plain] }),
    "chat-empty": chat(plain, { modelReasoningEfforts: { [plain]: [] } }),
    "responses-disabled": { ...provider(last), noReasoningModels: [last] },
    "responses-empty": { ...provider(last), modelReasoningEfforts: { [last]: [] } },
  };
  const targets = [{ provider: "first", model: first }, { provider: "second", model: last }];
  const config: OcxConfig = {
    port: 0, defaultProvider: "second", websockets: false,
    providers: { first: provider(first, true), second: provider(last), chatty: chat(plain, {}), ...effortless },
    combos: {
      demo: { strategy: "failover", alias: "daily", targets },
      ...Object.fromEntries(["chatty", ...Object.keys(effortless)].map(name => [name, { strategy: "failover" as const,
        alias: "pool-" + name, targets: [{ provider: name, model: name.startsWith("chat") ? plain : last }] }])),
    },
    routingProfiles: { dynamic: { alias: "choose", candidates: [targets[1]!] }, ordered: { alias: "chain", candidates: targets } },
    routedReplyLabels: { enabled: true, locale: "en" },
  };
  const busy = () => new Response(null, { status: 503 });
  const options = createServeOptions({
    config, deps: {}, managementApiDeps: {}, listenPort: 0, inboundBodyLimitBytes: 1024 * 1024,
    ingressForServer: () => "unauthenticated-loopback", loopbackPolicy: () => requestPolicyView(config, "127.0.0.1"),
    loopbackRouteAllowed: (url: URL) => url.pathname === "/v1/responses",
    packageTreeIntegrity: { status: () => ({ ok: true }) }, serverBusyResponse: busy,
    runAdmittedHttpTurn: createAdmittedHttpTurn(() => config.maxInboundBodyBytes, busy),
  } as unknown as ServeOptionsContext);
  const server = Bun.serve<WsData>({ ...options, hostname: "127.0.0.1", port: 0 });
  const thread = crypto.randomUUID();
  const send = async (model: string, stream: boolean, input: unknown = "Hello", session = thread) => {
    const metadata = { thread_id: thread, turn_id: crypto.randomUUID(), request_kind: "turn", model };
    const response = await fetch(new URL("/v1/responses", server.url), {
      method: "POST", headers: { "Content-Type": "application/json", "thread-id": thread,
        "session-id": session, "x-codex-turn-metadata": JSON.stringify(metadata) },
      body: JSON.stringify({ model, input, stream, reasoning: { effort: "low" } }),
    });
    expect(response.status).toBe(200);
    const raw = await response.text();
    if (!stream) return JSON.parse(raw).output[0].content[0].text;
    const events = raw.split(/\r?\n/).filter(s => s.startsWith("data: {")).map(s => JSON.parse(s.slice(6)));
    const text = events.filter(e => e.type === "response.output_text.delta").map(e => e.delta).join("");
    expect(events.find(e => e.type === "response.completed").response.output[0].content[0].text).toBe(text);
    return text;
  };
  try {
    // After a failed candidate the stream names the caller's selection. Only the header names the winner.
    expect(await send("chain", true)).toEndWith("Route · GPT-6.2 Sol · Routed effort Low\x60");
    expect(sends.map(s => s.model)).toEqual([first, last]);
    const reply = await send("daily", true);
    expect(sends.slice(2).map(s => s.model)).toEqual([first, last]);
    expect(reply).toBe("A reply\n\n---\n\n\x60Combo · GPT-6.2 Sol · Routed effort Low\x60");
    config.routedReplyLabels = { enabled: true, locale: "zh" };
    expect(await send("choose", false)).toEndWith("路由 · GPT-6.2 Sol · 路由档位 Low\x60");
    expect(await send("choose", true)).toEndWith("路由 · GPT-6.2 Sol · 路由档位 Low\x60");
    // Routing already names the model of a fixed selection, so its closing frames are never held.
    const wrapped = decorated.mock.calls.length;
    expect(wrapped).toBe(4);
    expect(await send("second/" + last, true)).toBe("A reply");
    expect(await send("second/" + last, false)).toBe("A reply");
    expect(decorated.mock.calls.length).toBe(wrapped);
    // A forked thread keeps the session, and so the log identity, of its original.
    expect(await send("daily", true, "Hello", crypto.randomUUID())).toEndWith("组合 · GPT-6.2 Sol · 路由档位 Low`");
    config.routedReplyLabels.locale = "en";
    expect(await send("pool-chatty", true)).toEndWith("Combo · deepseek-v3 · Low (sent, unconfirmed)`");
    expect(chatWire.at(-1)!.reasoning_effort).toBe("low");
    // The upstream never received an effort, so the routed one is not reported as if it had.
    for (const name of Object.keys(effortless)) {
      expect(await send("pool-" + name, true)).toEndWith("Effort not reported`");
      if (name.startsWith("chat")) for (const field of ["reasoning_effort", "reasoning", "thinking"]) expect(chatWire.at(-1)![field]).toBeUndefined();
      else expect(sends.at(-1)!.reasoning).toBeUndefined();
    }
    config.routedReplyLabels.enabled = false;
    expect(await send("daily", false, [{ role: "assistant", content: reply }, { role: "user", content: "Next" }])).toBe("A reply");
    const replay = JSON.stringify(sends.at(-1)!.input);
    expect(replay).toContain("A reply");
    expect(replay).not.toContain("Routed effort");
  } finally {
    decorated.mockRestore();
    await server.stop(true);
    release();
    clearKeyCooldowns();
    clearComboSelectionState();
    clearComboTargetCooldowns();
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousHome;
    codex.restore();
    removeTreeWithRetry(home);
  }
});
