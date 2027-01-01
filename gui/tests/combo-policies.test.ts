import { expect, test } from "bun:test";
import { comboConfigIssues, normalizeComboConfig } from "../../src/combos/types";
import { draftEquals, parseComboList, toPutBody, validateComboDraft } from "../src/combo-workspace-data";
import { mergeComboDraft } from "../src/components/combo-workspace-merge";

const providers = { local: { adapter: "openai-chat" as const, baseUrl: "https://local.example/v1" } };
const options = { providers, isCreate: true, existingIds: [] };
const base = { id: "coding", strategy: "jev", targets: [{ provider: "local", model: "small" }] };
const policies = {
  capabilityPolicy: "union", contextWindowPolicy: "max",
  cooldownReprobe: { enabled: true, intervalMs: 1000 },
  decisionQuotaSignals: true, jevSubscriptionFallback: true, jevEffortMode: "client",
  decisionQuotaTiers: { moderate: 0, limited: 70.5, nearlyExhausted: 100 },
} as const;
const parse = (extra = {}) => parseComboList({ combos: [{ ...base, ...extra }] })[0]!;

test("each advanced policy survives create and reload, marks edits dirty and stays sparse on rename", () => {
  const saved = parse(policies);
  expect(saved).toMatchObject(policies);
  const { combo } = toPutBody(saved, { stored: null });
  expect(combo).toMatchObject(policies);
  expect(comboConfigIssues(base.id, combo, providers)).toEqual([]);
  expect(parse(normalizeComboConfig(combo))).toMatchObject(policies);
  const rename = toPutBody({ ...saved, id: "other" }, { stored: saved, renameFrom: base.id });
  for (const [key, value] of Object.entries(policies)) {
    expect(draftEquals(parse(), parse({ [key]: value }))).toBe(false);
    expect(rename.combo).not.toHaveProperty(key);
  }
});

test("stored policies reset explicitly and JEV overrides stay out of non-JEV requests", () => {
  const saved = parse(policies);
  const cleared = { ...parse(), decisionQuotaSignals: false, jevSubscriptionFallback: null };
  const reset = toPutBody(cleared, { stored: saved }).combo;
  expect(reset).toMatchObject({
    contextWindowPolicy: "min", capabilityPolicy: "intersection", cooldownReprobe: { enabled: false },
    decisionQuotaSignals: false, decisionQuotaTiers: null, jevSubscriptionFallback: null, jevEffortMode: "decide",
  });
  expect(comboConfigIssues(base.id, reset, providers)).toEqual([]);
  expect(draftEquals(parse(normalizeComboConfig(reset)), parse())).toBe(true);
  const next = { ...saved, strategy: "random" as const, decisionQuotaTiers: { moderate: 95 } };
  expect(validateComboDraft(next, options)).toBeNull();
  const body = toPutBody(next, { stored: null }).combo;
  expect(body.cooldownReprobe).toEqual(policies.cooldownReprobe);
  for (const key of ["decisionQuotaSignals", "decisionQuotaTiers", "jevSubscriptionFallback", "jevEffortMode"]) {
    expect(body).not.toHaveProperty(key);
  }
});

test("reprobe milliseconds and partial thresholds agree with the live backend validator", () => {
  for (const intervalMs of [undefined, 999, 1000, 1234.5, 86400000, 86400001, NaN]) {
    const draft = { ...parse(), cooldownReprobe: { enabled: true, intervalMs } };
    const valid = !comboConfigIssues(base.id, toPutBody(draft, { stored: null }).combo, providers).length;
    expect(validateComboDraft(draft, options)).toBe(valid ? null : "invalidReprobe");
  }
  for (const decisionQuotaTiers of [{ moderate: 70 }, { limited: 90 }, { limited: 0 }, { moderate: -1 },
    { moderate: 69.5 }, { nearlyExhausted: Infinity }, { nearlyExhausted: 101 }, { nearlyExhausted: 70 }]) {
    const draft = { ...parse(), decisionQuotaTiers };
    const valid = !comboConfigIssues(base.id, toPutBody(draft, { stored: null }).combo, providers).length;
    expect(validateComboDraft(draft, options)).toBe(valid ? null : "invalidQuotaTiers");
  }
});

test("polling merges independent policies and detects competing threshold edits", () => {
  const local = parse({ decisionQuotaTiers: { moderate: 30 } });
  const remote = parse({ jevEffortMode: "client" });
  const { merged, conflicts } = mergeComboDraft(parse(), local, remote);
  expect(conflicts).toEqual([]);
  expect(merged.jevEffortMode).toBe("client");
  expect(merged.decisionQuotaTiers?.moderate).toBe(30);
  expect(toPutBody(merged, { stored: remote }).combo).not.toHaveProperty("jevEffortMode");
  expect(mergeComboDraft(parse(), local, parse(policies)).conflicts).toEqual(["decisionQuotaTiers"]);
});

test("returning switches and selectors to default does not overwrite a later CLI change", () => {
  const undo = { ...parse(), contextWindowPolicy: "min" as const, decisionQuotaSignals: false,
    cooldownReprobe: { enabled: false }, jevEffortMode: "decide" as const, decisionQuotaTiers: null };
  expect(draftEquals(undo, parse())).toBe(true);
  const result = mergeComboDraft(parse(), undo, parse(policies));
  expect(result.conflicts).toEqual([]);
  expect(result.merged).toMatchObject(policies);
});

test("an unsaved quota opt-in stays with its decision recipient until the conflict is resolved", () => {
  for (const [before, after] of [
    [{ decisionModel: "a/small" }, { decisionModel: "b/large" }],
    [{ decisionProvider: "private" }, {}],
    [{}, { decisionProvider: "private" }],
    [{ decisionProvider: "private" }, { decisionModel: "b/large" }],
  ]) {
    const saved = parse(before);
    const draft = { ...saved, decisionQuotaSignals: true };
    const remote = parse({ ...after, revision: "next", displayName: "updated" });
    const { merged, conflicts } = mergeComboDraft(saved, draft, remote);
    expect(conflicts).toContain("decisionQuotaSignals");
    expect(merged.decisionModel).toBe(draft.decisionModel);
    expect(merged.decisionProvider).toBe(draft.decisionProvider);
    expect(merged.displayName).toBe("updated");
    expect(merged.revision).toBe("next");
    expect(merged.decisionQuotaSignals).toBe(true);
    expect(draftEquals(merged, remote)).toBe(false);
    const useSaved = { ...merged };
    for (const key of conflicts) Object.assign(useSaved, { [key]: remote[key as keyof typeof remote] });
    expect(draftEquals(useSaved, remote)).toBe(true);
  }
});

test("a remote switch out of JEV keeps local policy edits visible and dirty until resolved", () => {
  const saved = parse({ decisionModel: "a/small", decisionTimeoutMs: 2500 });
  const remote = parse({ strategy: "failover", revision: "next" });
  for (const key of ["decisionQuotaSignals", "decisionQuotaTiers", "jevSubscriptionFallback", "jevEffortMode"] as const) {
    const draft = { ...saved, [key]: policies[key] };
    const { merged, conflicts } = mergeComboDraft(saved, draft, remote);
    expect(conflicts).toContain("strategy");
    expect(conflicts).toContain(key);
    expect(merged.strategy).toBe("jev");
    expect(merged.decisionModel).toBe(saved.decisionModel);
    expect(merged.decisionTimeoutMs).toBe(2500);
    expect(merged[key]).toEqual(draft[key]);
    expect(draftEquals(merged, remote)).toBe(false);
    expect(toPutBody(merged, { stored: remote }).combo[key]).toEqual(draft[key]);
    const useSaved = { ...merged };
    for (const field of conflicts) Object.assign(useSaved, { [field]: remote[field as keyof typeof remote] });
    expect(draftEquals(useSaved, remote)).toBe(true);
    expect(useSaved[key]).toBeUndefined();
  }
  expect(mergeComboDraft(saved, saved, remote).conflicts).toEqual([]);
  expect(mergeComboDraft(saved, { ...saved, strategy: "failover", decisionQuotaSignals: true }, remote).conflicts).toEqual([]);
});

test("a remote quota opt-in cannot silently move to a locally chosen decision model", () => {
  const local = parse({ decisionModel: "a/small" });
  const remote = parse({ decisionQuotaSignals: true });
  const { merged, conflicts } = mergeComboDraft(parse(), local, remote);
  expect(conflicts).toContain("decisionQuotaSignals");
  expect(merged.decisionQuotaSignals).toBeUndefined();
  expect(merged.decisionModel).toBe("a/small");
  expect(toPutBody(merged, { stored: remote }).combo.decisionQuotaSignals).toBeNull();
  expect(mergeComboDraft(parse(), local, { ...remote, decisionModel: "a/small" }).conflicts).toEqual([]);
});

test("a local switch to failover must resolve concurrent saved JEV policy edits", () => {
  const previous = parse();
  const draft = { ...previous, strategy: "failover" as const };
  const remote = parse({ revision: "next", decisionQuotaSignals: true, decisionQuotaTiers: { moderate: 30 } });
  const { merged, conflicts } = mergeComboDraft(previous, draft, remote);
  expect(conflicts).toEqual(["strategy", "decisionQuotaSignals", "decisionQuotaTiers"]);
  expect(merged.strategy).toBe("failover");
  expect(draftEquals(merged, remote)).toBe(false);
  expect(toPutBody(merged, { stored: remote }).combo).not.toHaveProperty("decisionQuotaSignals");
  const useSaved = { ...merged };
  for (const key of conflicts) Object.assign(useSaved, { [key]: remote[key as keyof typeof remote] });
  expect(draftEquals(useSaved, remote)).toBe(true);
  expect(useSaved.decisionQuotaTiers?.moderate).toBe(30);
  expect(mergeComboDraft(previous, draft, parse({ displayName: "Updated" })).conflicts).toEqual([]);
});

test("competing provider and model choices from TypeSafe stay atomic with or without quota sharing", () => {
  for (const decisionQuotaSignals of [false, true]) {
    const previous = parse({ decisionQuotaSignals });
    const provider = { ...previous, decisionProvider: "private", decisionModel: null };
    const model = { ...previous, decisionProvider: null, decisionModel: "local/large" };
    for (const [draft, remote] of [[provider, model], [model, provider]] as const) {
      const { merged, conflicts } = mergeComboDraft(previous, draft, remote);
      expect(conflicts).toEqual(["decisionProvider", "decisionModel"]);
      expect(merged.decisionProvider).toBe(draft.decisionProvider);
      expect(merged.decisionModel).toBe(draft.decisionModel);
      const useSaved = { ...merged };
      for (const key of conflicts) Object.assign(useSaved, { [key]: remote[key as keyof typeof remote] });
      expect(draftEquals(useSaved, remote)).toBe(true);
      expect(mergeComboDraft(previous, previous, remote)).toEqual({ merged: remote, conflicts: [] });
      expect(mergeComboDraft(previous, draft, draft).conflicts).toEqual([]);
    }
  }
});

test("a target keeps last-resort and cost-tier changes of both sides", () => {
  const target = (extra = {}) => parse({ targets: [{ provider: "local", model: "small", ...extra }] });
  const merged = (saved: object, local: object, remote: object) => {
    const result = mergeComboDraft(target(saved), target(local), target(remote));
    const { lastResort, costTier } = result.merged.targets[0]!;
    return [lastResort, costTier, result.conflicts];
  };
  expect(merged({}, { lastResort: true }, { costTier: "low" })).toEqual([true, "low", []]);
  expect(merged({ costTier: "low" }, { costTier: "high" }, { costTier: "low", lastResort: true })).toEqual([true, "high", []]);
  expect(merged({ lastResort: true }, {}, { lastResort: true, costTier: "low" })).toEqual([undefined, "low", []]);
  expect(merged({}, { costTier: "high" }, { costTier: "low" })).toEqual([undefined, "high", ["targets"]]);
  // Off and absent are the same setting.
  const saved = target();
  const draft = { ...saved, targets: [{ ...saved.targets[0]!, lastResort: false, costTier: null }] };
  expect(mergeComboDraft(saved, draft, target({ lastResort: true, costTier: "low" })).merged.targets[0]).toMatchObject({ lastResort: true, costTier: "low" });
  const added = (lastResort?: boolean) => ({ ...saved, targets: [...saved.targets, { provider: "local", model: "large", ...(lastResort === undefined ? {} : { lastResort }) }] });
  expect(mergeComboDraft(saved, added(false), added()).conflicts).toEqual([]);
});
