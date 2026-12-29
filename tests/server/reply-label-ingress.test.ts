import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearComboSelectionState, clearComboTargetCooldowns } from "../../src/combos";
import { replyLabel, replyLabelLocales } from "../../src/combos/reply-label";
import { loadConfig, saveConfig } from "../../src/config";
import { armClaudeCodeBaseline, saveConfigPreservingClaudeCode } from "../../src/config/live-reconcile";
import { clearKeyCooldowns } from "../../src/providers/key-failover";
import { createAdmittedHttpTurn } from "../../src/server/admitted-http-turn";
import { requestPolicyView } from "../../src/server/auth-cors";
import { createServeOptions, type ServeOptionsContext } from "../../src/server/index/serve-options";
import { handleManagementAPI } from "../../src/server/management-api";
import { recordAdapterReasoning, recordAttemptRequestedEffort } from "../../src/server/request-log";
import { finalReplyLabel, fixedSelection, publicId } from "../../src/server/responses/reply-label-evidence";
import { strip, cleanClientHistory } from "../../src/server/responses/reply-label-history";
import * as replyOutput from "../../src/server/responses/reply-label-output";
import type { WsData } from "../../src/server/ws-bridge";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { normalizeLogConversationId } from "../../src/usage/log-conversation-id";
import { installIsolatedCodexHome } from "../helpers/isolated-codex-home";
import { ManagementRequest } from "../helpers/management-auth";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";

describe("reply label evidence", () => {
  const id = "ocx-" + "0".repeat(32),
    thread = crypto.randomUUID();
  const model = "Qwen3-Coder-480B-A35B-Instruct",
    alt = "gpt-6.2-sol";
  function row(input = "personal-pool", kind = "combo", actual = model) {
    return {
      requestId: id,
      conversationId: normalizeLogConversationId(thread),
      inboundProtocol: "responses",
      status: 200,
      provider: kind === "combo" ? "combo" : "hidden-provider",
      model: kind === "combo" ? input : actual,
      requestedModel: input,
      servedModel: actual,
      wireModel: actual,
      resolvedModel: actual,
      accountLogLabel: "internal-team",
      apiKeyId: "fake-id",
      routeDecision: {
        version: 1,
        routeKind: kind,
        requestedModel: input,
        selected: { model: alt, tieBreak: "failover" },
      },
      attempts: [
        { provider: "private-one", model: alt, status: 403, errorCode: "denied" },
        { provider: "private-two", model: actual, status: 200, sendCount: 1, requestedEffort: "none->low" },
      ],
    } as any;
  }
  const read = (r: any, header?: string, input = r.requestedModel) => finalReplyLabel(r, id, new Headers({ "thread-id": thread }), input, header ?? null, "zh");
  const mark = (prefix = "组合", name = model) =>
    "\n\n---\n\n\x60" + prefix + " · " + name + " · 路由档位 Low\x60";

  test("combo, JEV and policy labels name the successful send and keep the original selector without leaking names", () => {
    {
      for (const strategy of [
        "failover",
        "round-robin",
        "least-used",
        "reset-window",
        "random",
        "jev",
        "new-strategy",
      ]) {
        for (const input of ["combo/a-private-name", "company-pool", "部署组", "combo/jev-auto", "jev-auto"]) {
          const r = row(input);
          r.routeDecision.selected.tieBreak = strategy;
          r.jevDecision = { model: alt, effort: "high" };
          const tag = read(r);
          expect(tag).toEqual(
            mark(strategy === "jev" && ["combo/jev-auto", "jev-auto"].includes(input) ? "JEV Auto" : "组合"),
          );
          expect(strip("answer" + tag)).toBe("answer");
        }
      }
    }
    {
      const r = row("jev-auto");
      r.routeDecision.selected.tieBreak = "jev";
      expect(read(r, undefined, "jev-auto--fast")).toBe(mark("JEV Auto"));
    }
    {
      const r = row("my-alias", "policy");
      r.routeDecision.profile = { id: "staff-only" };
      r.routeDecision.requestedModel = "policy/staff-only";
      expect(read(r)).toBe(mark("路由"));
      expect(read(r, undefined, "my-alias--fast")).toBe(mark("路由"));
      expect(read(r, undefined, "my-alias--high")).toBe(mark("路由"));
      expect(read(r, undefined, "my-alias--bogus")).toBeUndefined();
      expect(read(r, undefined, "other-alias")).toBeUndefined();
      r.routeDecision.profile.id = "different";
      expect(read(r)).toBeUndefined();
      for (const kind of ["explicit-account", "explicit-provider", "default-provider", "native"]) {
        expect(read(row("personal-alias", kind))).toBe(mark("路由"));
        expect(read(row("provider/" + model, kind))).toBeUndefined();
        expect(read(row(model, kind))).toBeUndefined();
        expect(read(row(model, kind), undefined, model + "--fast")).toBeUndefined();
        expect(read(row("provider/org-" + model, kind, "org/" + model))).toBeUndefined();
      }
      const shadow = row("second/" + model, "explicit-provider");
      shadow.shadowCallRewrittenFrom = "previous-id";
      expect(read(shadow, undefined, "previous-id")).toBe(mark("路由"));
    }
  });
  test("attribution needs a valid router trace, the same request and its final successful send", () => {
    {
      const r = row();
      const echo = {
        ...row("daily--fast"),
        wireModel: undefined,
        servedModel: "daily--fast",
        resolvedModel: "daily--fast",
      };
      expect(read(echo, model)).toBe(mark());
      expect(read(echo)).toBeUndefined();
      expect(read(echo, alt)).toBeUndefined();
      expect(read({ ...echo, wireModel: alt }, model)).toBeUndefined();
      expect(read({ ...echo, resolvedModel: alt }, model)).toBeUndefined();
      for (const patch of [
        { provider: "other" },
        { model: "wrong" },
        { routeDecision: undefined },
        { requestedModel: "different" },
        { wireModel: alt },
        { servedModel: alt },
        { servedModel: null, resolvedModel: alt },
        { wireModel: alt, servedModel: alt, resolvedModel: alt },
      ])
        expect(read({ ...r, ...patch })).toBeUndefined();
      for (const patch of [{ version: 2 }, { routeKind: "unexpected" }, { requestedModel: "different" }])
        expect(read({ ...r, routeDecision: { ...r.routeDecision, ...patch } })).toBeUndefined();
      expect(read(r, alt)).toBeUndefined();
      expect(read({ ...r, servedModel: undefined, wireModel: undefined, resolvedModel: undefined })).toBe(mark());
      expect(
        read({ ...r, wireModel: "custom-v3", servedModel: "custom-v3", resolvedModel: "custom-v3" }, "custom-v3"),
      ).toBe(mark("组合", "custom-v3"));
      for (const kind of ["explicit-provider", "combo", "policy"]) {
        const a = row("vendor/auto", kind, "auto");
        expect(read(a)).toBeUndefined();
        a.servedModel = model;
        expect(read(a, model)).toBeUndefined();
        a.resolvedModel = model;
        expect(read(a)).toBeUndefined();
        expect(read(a, alt)).toBeUndefined();
        expect(read(a, model)).toBe(mark(kind === "combo" ? "组合" : "路由"));
      }
      expect(read({ ...row(model), servedModel: null })).toBeUndefined();
    }
    {
      const r = row();
      for (const patch of [
        { requestId: "other" }, { conversationId: "other" }, { status: 499 }, { terminalSource: "synthetic" },
        { closeReason: "client_cancel" }, { terminalStatus: "incomplete" }, { attemptNormalizationDropped: true },
        { failureStage: "decode" }, { failureCause: "invalid" }, { errorCode: "error" }, { attempts: [] },
        { attempts: [r.attempts[1], r.attempts[1]] }, { attempts: [r.attempts[0]] },
      ]) expect(read({ ...r, ...patch })).toBeUndefined();
      for (const patch of [{ sendCount: 0 }, { locallyAnswered: true }, { streamAborted: true }, { errorCode: "aborted" }]) {
        expect(read({ ...r, attempts: [{ ...r.attempts[1], ...patch }] })).toBeUndefined();
      }
    }
  });
  test("model display rejects sensitive and untrusted identifiers, including attempted suffix injection", () => {
    for (const bad of [
      "unknown",
      "auto",
      "vendor/router",
      "combo/daily",
      "POLICY/alias",
      "https://host/model",
      "key-run",
      "user-key",
      "sk-example",
      "team@alias",
      "account-one",
      "bearer-test",
      "authorization",
      "foo?token=value",
      "bad model",
      "abc\nmore",
      "m\x60raw",
      "../foo",
      "test/../foo",
      "bad:token",
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "123456789012",
      "d34db33f".repeat(6),
      "x-".repeat(63),
      "sample/ghp_fixture",
      "x/secret",
      "dummy-a",
      "redacted",
      "model-123456789012345",
    ]) {
      expect(publicId(bad)).toBeUndefined();
      expect(read(row("hidden", "combo", bad))).toBeUndefined();
    }
    for (const sensitive of ["internal-team", "fake-id", "mock-account", "private-two", "private-one"])
      expect(read(row("hidden", "combo", sensitive))).toBeUndefined();
    for (const name of ["deepseek-v4.1-pro", "org/" + model, "org/llama-3.2:13b", "glm-5.2", "custom-v2"]) {
      expect(publicId(name)).toBe(name.split("/").at(-1));
      const tag = read(row("secret-pool", "combo", name))!;
      expect(tag).toBe(mark("组合", publicId(name)));
      expect(strip("ok" + tag)).toBe("ok");
    }
  });
  test("history strips only the reserved terminal assistant suffix, never user, tool, or commentary", () => {
    for (const prefix of ["组合", "路由", "JEV Auto"]) {
      const end = mark(prefix),
        text = "example" + end;
      const b = {
        input: [
          { role: "assistant", content: [{ type: "output_text", text }] },
          { role: "assistant", content: text, phase: "final_answer" },
          { role: "assistant", content: text, phase: "commentary" },
          { role: "assistant", content: text + " extra" },
          { role: "user", content: text },
          { role: "tool", content: text },
          { type: "function_call_output", output: text },
        ],
      };
      const untouched = JSON.stringify(b.input.slice(2));
      const headers = new Headers({ "thread-id": thread });
      const config = { routedReplyLabels: { enabled: false, locale: "zh" } } as OcxConfig;
      const loopback = { kind: "loopback", source: "loopback" } as const;
      const before = JSON.stringify(b);
      expect(cleanClientHistory(b, headers, config, { kind: "environment", source: "bearer" })).toBe(false);
      expect(cleanClientHistory(b, headers, config, loopback, { inboundWire: "responses", concreteSelection: true })).toBe(false);
      expect(cleanClientHistory(b, headers, config, loopback, { inboundWire: "chat", concreteSelection: false })).toBe(false);
      expect(cleanClientHistory(b, headers, {} as OcxConfig, loopback)).toBe(false);
      expect(JSON.stringify(b)).toBe(before);
      expect(cleanClientHistory(b, headers, config, loopback, { inboundWire: "responses", concreteSelection: false })).toBe(true);
      expect(b.input[0]!.content).toEqual([{ type: "output_text", text: "example" }]);
      expect(b.input[1]!.content).toBe("example");
      expect(JSON.stringify(b.input.slice(2))).toBe(untouched);
      expect(cleanClientHistory(b, headers, config, loopback)).toBe(false);
      expect(strip(text.replace(" Low", " Invalid"))).toBe(text.replace(" Low", " Invalid"));
    }
  });
  test("effort text distinguishes sent, routed and missing effort, and an omission describes only the send that dropped it", () => {
    {
      for (const locale of replyLabelLocales) {
        for (const kind of ["combo", "JEV Auto", "route"] as const) {
          const make = (a: Parameters<typeof replyLabel>[3]) => replyLabel(locale, kind, "GPT-6.2 Sol", a);
          const routed = make({ requestedEffort: "none->low" });
          const wire = { requestedEffort: "none->low", sendCount: 1, effectiveEffort: "high",
            reasoningWireField: "reasoning.effort", reasoningWireValue: "high" };
          const sent = make(wire);
          const missing = make({});
          expect(routed).toContain("Low");
          expect(sent).toContain("High");
          expect(sent).not.toContain("Low");
          expect(make({ ...wire, sendCount: 2 })).toBe(routed);
          expect(make({ ...wire, reasoningWireValue: "medium" })).toBe(routed);
          expect(make({ requestedEffort: "low->medium", sendCount: 1, reasoningOmitted: true })).toBe(missing);
          expect(make({ requestedEffort: "unknown->high" })).toBe(missing);
          expect(new Set([routed, sent, missing]).size).toBe(3);
          for (const suffix of [routed, sent, missing]) {
            expect(strip("reply" + suffix)).toBe("reply");
            expect(suffix).toContain("GPT-6.2 Sol");
          }
        }
      }
      const r = row("daily", "combo", alt);
      expect(finalReplyLabel(r, id, new Headers({ "thread-id": thread }), "daily", null, "en")).toEndWith("Combo · GPT-6.2 Sol · Routed effort Low\x60");
      expect(strip("reply" + mark().replace("路由档位", "Routed effort"))).toContain("Routed effort");
    }
    {
      const attempt: any = {}, log: any = { requestedEffort: "low", activeAttempt: attempt };
      recordAdapterReasoning(log, { reasoningOmitted: true } as any);
      // A combo restores the caller's effort on the same attempt after its child settles.
      recordAttemptRequestedEffort(log);
      expect(attempt).toEqual({ requestedEffort: "low", reasoningOmitted: true });
      recordAdapterReasoning(log, {} as any);
      expect(attempt).toEqual({ requestedEffort: "low" });
      // Normalization removed the effort for every send of this target, unless one inherits another.
      log.reasoningOmitted = true;
      recordAdapterReasoning(log, {} as any);
      expect(attempt.reasoningOmitted).toBe(true);
      recordAdapterReasoning(log, { reasoningLog: { effectiveEffort: "high", wireField: "configuration_update", wireValue: "high" } } as any);
      recordAttemptRequestedEffort(log);
      expect(attempt.reasoningOmitted).toBeUndefined();
      // An account-change rebuild can drop the inherited effort while the target still has no control.
      recordAdapterReasoning(log, {} as any);
      expect(attempt).toEqual({ requestedEffort: "low", reasoningOmitted: true });
      expect(replyLabel("en", "combo", "GPT-6.2 Sol", { ...attempt, sendCount: 1 })).toEndWith("Effort not reported\x60");
      // A target that kept its control still reports the routed effort after the same rebuild.
      const kept: any = {}, other: any = { requestedEffort: "low", activeAttempt: kept };
      recordAdapterReasoning(other, { reasoningLog: { effectiveEffort: "high", wireField: "configuration_update", wireValue: "high" } } as any);
      recordAdapterReasoning(other, {} as any);
      expect(kept).toEqual({ requestedEffort: "low" });
      expect(replyLabel("en", "combo", "GPT-6.2 Sol", { ...kept, sendCount: 1 })).toEndWith("Routed effort Low\x60");
    }
  });
  test("only a selection whose routed model is already named skips decoration", () => {
    const context = (input: string, kind: string, wire?: string, extra: object = {}) => ({
      requestedModel: input, provider: kind === "combo" ? "combo" : "p", model: input,
      routeDecision: { version: 1, routeKind: kind, requestedModel: input }, activeAttempt: wire ? { model: wire } : undefined, ...extra,
    }) as any;
    for (const kind of ["explicit-account", "explicit-provider", "default-provider", "native"]) {
      expect(fixedSelection(context(alt, kind, alt), alt)).toBe(true);
      expect(fixedSelection(context("p/" + alt, kind, alt), "p/" + alt)).toBe(true);
      expect(fixedSelection(context(alt, kind, alt), alt + "--fast")).toBe(true);
      // An alias, a redirect or a rewritten call can still need a label, and so can missing evidence.
      expect(fixedSelection(context("my-alias", kind, alt), "my-alias")).toBe(false);
      expect(fixedSelection(context(alt, kind, alt, { wireModel: model }), alt)).toBe(false);
      expect(fixedSelection(context(alt, kind), alt)).toBe(false);
      expect(fixedSelection(context("p/auto", kind, "auto"), "p/auto")).toBe(false);
    }
    for (const kind of ["combo", "policy", "future-kind"]) expect(fixedSelection(context(alt, kind, alt), alt)).toBe(false);
    expect(fixedSelection({ requestedModel: alt, provider: "p", model: alt, activeAttempt: { model: alt } } as any, alt)).toBe(false);
  });
});

describe("reply label settings", () => {
  const previousHome = process.env.OPENCODEX_HOME;
  let home: string;
  let live: OcxConfig;
  const homes: string[] = [];
  const url = new URL("http://localhost:10100/api/combo-reply-labels");
  const file = () => join(home, "config.json");

  // Each scenario starts from its own saved config, as a separate test would.
  function fresh() {
    home = mkdtempSync(join(tmpdir(), "ocx-reply-labels-"));
    homes.push(home);
    process.env.OPENCODEX_HOME = home;
    saveConfig({ port: 10100, hostname: "127.0.0.1", defaultProvider: "mock", providers: {
      mock: { adapter: "openai-chat", baseUrl: "https://example.invalid/v1", models: ["m"] },
    } } as OcxConfig);
    live = loadConfig();
  }
  beforeEach(fresh);
  afterEach(() => {
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousHome;
    for (const dir of homes.splice(0)) removeTreeWithRetry(dir);
  });

  async function call(body?: unknown, principal: "gui-session" | "admin-token" = "gui-session", remembered = false) {
    const req = new ManagementRequest(url, {
      method: body === undefined ? "GET" : "PUT",
      headers: { Origin: url.origin, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return (await handleManagementAPI(req, url, live, {}, principal, undefined, {
      trustedLoopback: true, ...(remembered ? { guiSessionIssuance: "remembered-admin" } : {}),
    }))!;
  }
  const enable = { enabled: true, expectedEnabled: false, locale: "zh" };

  test("only a dashboard session can opt in, locale selections alone never enable labels", async () => {
    const before = readFileSync(file());
    expect((await call(enable, "admin-token")).status).toBe(403);
    expect((await call(enable, "gui-session", true)).status).toBe(403);
    const initial = await call();
    expect(initial.headers.get("cache-control")).toBe("no-store");
    expect(await initial.json()).toEqual({ enabled: false, locale: null });
    expect(await (await call({ locale: "en" })).json()).toEqual({ enabled: false, locale: null });
    for (const bad of [null, {}, { locale: "toString" }, { locale: "zh-CN" }, { locale: "pt-BR" },
      { enabled: true, locale: "en" }, { ...enable, expectedEnabled: true }, { ...enable, template: "free text" }]) {
      expect((await call(bad)).status).toBe(400);
    }
    expect(readFileSync(file())).toEqual(before);
    expect(live.routedReplyLabels).toBeUndefined();
  });
  test("a localized preference survives reload, bookkeeping failure and unrelated saves without replaying over a newer opt-out", async () => {
    {
      const before = loadConfig();
      before.comboSuggestionExcludedProviders = ["other"];
      saveConfig(before);
      expect(await (await call(enable)).json()).toEqual({ enabled: true, locale: "zh" });
      expect((await call(enable)).status).toBe(409);
      for (const locale of ["zh-TW", "pt", "ja", "en"]) {
        expect(await (await call({ locale })).json()).toEqual({ enabled: true, locale });
        expect(live.routedReplyLabels).toEqual({ enabled: true, locale });
        expect(loadConfig().routedReplyLabels).toEqual(live.routedReplyLabels);
      }
      expect(loadConfig().comboSuggestionExcludedProviders).toEqual(["other"]);
      expect((await call({ ...enable, enabled: false, expectedEnabled: true })).status).toBe(200);
      expect(await (await call({ locale: "fr" })).json()).toEqual({ enabled: false, locale: "zh" });
      expect(loadConfig().routedReplyLabels?.enabled).toBe(false);
      writeFileSync(file(), "{");
      expect((await call(enable)).status).toBe(409);
      expect(readFileSync(file(), "utf8")).toBe("{");
      expect(live.routedReplyLabels?.enabled).toBe(false);
    }
    fresh();
    {
      const registries = await import("../../src/config/derived-registries");
      const fail = spyOn(registries, "refreshConfigDerivedRegistries").mockImplementation(() => {
        throw new Error("synthetic bookkeeping failure");
      });
      try {
        await call(enable).catch(() => undefined);
      } finally {
        fail.mockRestore();
      }
      expect(loadConfig().routedReplyLabels).toEqual({ enabled: true, locale: "zh" });
      expect(await (await call()).json()).toEqual({ enabled: true, locale: "zh" });
    }
    fresh();
    {
      armClaudeCodeBaseline(live);
      expect((await call(enable)).status).toBe(200);
      const disk = JSON.parse(readFileSync(file(), "utf8"));
      disk.routedReplyLabels = { enabled: false, locale: "zh" };
      writeFileSync(file(), JSON.stringify(disk));
      live.comboSuggestionExcludedProviders = ["other"];
      saveConfigPreservingClaudeCode(live);
      const saved = loadConfig();
      expect(saved.comboSuggestionExcludedProviders).toEqual(["other"]);
      expect(saved.routedReplyLabels).toEqual({ enabled: false, locale: "zh" });
    }
  });
});

describe("reply label ingress", () => {
  test("Codex HTTP ingress labels only the successful fallback, follows the hub language and cleans replay", async () => {
    const previousHome = process.env.OPENCODEX_HOME;
    const home = mkdtempSync(join(tmpdir(), "ocx-reply-label-ingress-"));
    const codex = installIsolatedCodexHome("ocx-label-client-");
    process.env.OPENCODEX_HOME = home;
    const release = acquireOwnedSpendHome();
    const sends: { model: string; input: unknown; reasoning?: unknown }[] = [];
    // Upstream stream milestones and the client's receipt of headers, in order.
    const upstream: string[] = [];
    let routed = Promise.withResolvers<void>();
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
        // A real stream is still open when its headers have been routed: the completion frame
        // waits until the client has them, so the order never depends on timing.
        const live = new ReadableStream<Uint8Array>({ async pull(c) {
          if (bytes.length === 1) await routed.promise;
          const next = bytes.shift();
          upstream.push(next ? "frame" : "close");
          if (next) c.enqueue(next); else c.close();
        } }, { highWaterMark: 0 });
        upstream.push("headers");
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
      routed = Promise.withResolvers<void>();
      const response = await fetch(new URL("/v1/responses", server.url), {
        method: "POST", headers: { "Content-Type": "application/json", "thread-id": thread,
          "session-id": session, "x-codex-turn-metadata": JSON.stringify(metadata) },
        body: JSON.stringify({ model, input, stream, reasoning: { effort: "low" } }),
      });
      expect(response.status).toBe(200);
      if (stream) upstream.push("client");
      routed.resolve();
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
      // The client received the headers of every upstream stream before that stream completed.
      const streams = upstream.join(" ").split(/ (?=headers)/);
      expect(streams.length).toBeGreaterThan(5);
      for (const order of streams) expect(order).toMatch(/^headers(?: frame){1,4} client(?: frame)* frame close(?: client)*$/);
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
});
