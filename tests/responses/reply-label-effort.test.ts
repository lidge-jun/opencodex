import { describe, expect, test } from "bun:test";
import { replyLabel, replyLabelLocales } from "../../src/combos/reply-label";
import { recordAdapterReasoning, recordAttemptRequestedEffort } from "../../src/server/request-log";
import { strip } from "../../src/server/responses/reply-label-history";

describe("reply label effort", () => {
  test("effort text distinguishes sent, routed and missing effort, and an omission describes only the send that dropped it", () => {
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
        expect(make({ requestedEffort: "none->high", sendCount: 1, effectiveEffort: "default" })).toBe(missing);
        expect(make({ requestedEffort: "none->high", sendCount: 1 })).toBe(make({ requestedEffort: "none->high" }));
        expect(make({ requestedEffort: "none->high", sendCount: 1 })).not.toBe(missing);
        expect(new Set([routed, sent, missing]).size).toBe(3);
        for (const suffix of [routed, sent, missing]) {
          expect(strip("reply" + suffix)).toBe("reply");
          expect(suffix).toContain("GPT-6.2 Sol");
        }
      }
    }
    const attempt: any = {}, log: any = { requestedEffort: "low", activeAttempt: attempt };
    recordAdapterReasoning(log, { reasoningOmitted: true } as any);
    recordAttemptRequestedEffort(log);
    expect(attempt).toEqual({ requestedEffort: "low", reasoningOmitted: true });
    recordAdapterReasoning(log, {} as any);
    expect(attempt).toEqual({ requestedEffort: "low" });
    log.reasoningOmitted = true;
    recordAdapterReasoning(log, {} as any);
    expect(attempt.reasoningOmitted).toBe(true);
    recordAdapterReasoning(log, { reasoningLog: { effectiveEffort: "high", wireField: "configuration_update", wireValue: "high" } } as any);
    recordAttemptRequestedEffort(log);
    expect(attempt.reasoningOmitted).toBeUndefined();
    recordAdapterReasoning(log, {} as any);
    expect(attempt).toEqual({ requestedEffort: "low", reasoningOmitted: true });
    expect(replyLabel("en", "combo", "GPT-6.2 Sol", { ...attempt, sendCount: 1 })).toEndWith("Effort not reported\x60");
    const kept: any = {}, other: any = { requestedEffort: "low", activeAttempt: kept };
    recordAdapterReasoning(other, { reasoningLog: { effectiveEffort: "high", wireField: "configuration_update", wireValue: "high" } } as any);
    recordAdapterReasoning(other, {} as any);
    expect(kept).toEqual({ requestedEffort: "low" });
    expect(replyLabel("en", "combo", "GPT-6.2 Sol", { ...kept, sendCount: 1 })).toEndWith("Routed effort Low\x60");
    const defaulted: any = {}, provider: any = { requestedEffort: "high", activeAttempt: defaulted };
    recordAdapterReasoning(provider, { reasoningLog: { effectiveEffort: "default" } });
    expect(defaulted).toEqual({ requestedEffort: "high", effectiveEffort: "default" });
    expect(replyLabel("en", "JEV Auto", "GPT-6.2 Sol", { ...defaulted, sendCount: 1 })).toEndWith("Effort not reported\x60");
    recordAdapterReasoning(provider, { reasoningLog: { effectiveEffort: "high", wireField: "model", wireValue: "secret-wire-model-id" } });
    const viaModel = replyLabel("en", "JEV Auto", "GPT-6.2 Sol", { ...defaulted, sendCount: 1 });
    expect(viaModel).toEndWith("Routed effort High\x60");
    expect(viaModel).not.toContain("secret-wire-model-id");
    recordAdapterReasoning(provider, { reasoningLog: { effectiveEffort: "default" } });
    recordAdapterReasoning(provider, { reasoningLog: { effectiveEffort: "high", wireField: "reasoning.effort", wireValue: "high" } });
    expect(replyLabel("en", "JEV Auto", "GPT-6.2 Sol", { ...defaulted, sendCount: 1 })).toEndWith("High (sent, unconfirmed)`");
    recordAdapterReasoning(provider, { reasoningLog: { effectiveEffort: "default" } });
    expect(defaulted.reasoningWireField).toBeUndefined();
    expect(replyLabel("en", "JEV Auto", "GPT-6.2 Sol", { ...defaulted, sendCount: 1 })).toEndWith("Effort not reported`");
  });
});
