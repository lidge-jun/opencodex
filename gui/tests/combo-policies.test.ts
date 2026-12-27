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
