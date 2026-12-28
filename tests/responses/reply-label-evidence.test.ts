import { expect, test } from "bun:test";
import { recordAdapterReasoning, recordAttemptRequestedEffort } from "../../src/server/request-log";
import { normalizeLogConversationId } from "../../src/usage/log-conversation-id";
import { finalReplyLabel, fixedSelection, publicId } from "../../src/server/responses/reply-label-evidence";
import { strip, cleanReplyLabels } from "../../src/server/responses/reply-label-history";
import { replyLabel, replyLabelLocales } from "../../src/combos/reply-label";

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

test("all combo strategies and new names qualify by the successful send, never the first choice", () => {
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
});
test("normalized JEV picker suffixes keep the JEV Auto label", () => {
  const r = row("jev-auto");
  r.routeDecision.selected.tieBreak = "jev";
  expect(read(r, undefined, "jev-auto--fast")).toBe(mark("JEV Auto"));
});
test("policy and custom aliases keep the exact original selector without leaking names", () => {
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
});
test("require a valid router trace, same request, non-conflicting winner and verifiable upstream auto", () => {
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
    expect(cleanReplyLabels(b, new Headers({ "thread-id": thread }))).toBe(true);
    expect(b.input[0]!.content).toEqual([{ type: "output_text", text: "example" }]);
    expect(b.input[1]!.content).toBe("example");
    expect(JSON.stringify(b.input.slice(2))).toBe(untouched);
    expect(cleanReplyLabels(b, new Headers({ "thread-id": thread }))).toBe(false);
    expect(strip(text.replace(" Low", " Invalid"))).toBe(text.replace(" Low", " Invalid"));
  }
});


test("only the final successful send can establish attribution for this request", () => {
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
});

test("language changes preserve identifiers and distinguish sent, routed and missing effort", () => {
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

test("an omitted effort describes only the send that dropped it", () => {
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
});
