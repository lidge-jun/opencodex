import { expect, test } from "bun:test";
import { DICTS } from "../src/i18n/catalogs";
import { interpolate, type TFn, type TKey } from "../src/i18n/shared";
import { modelTitle, quotaPacingLabel, type ModelTitleEntry } from "../src/pages/logs-model-title";

const labels: Partial<Record<TKey, string>> = {
  "logs.modelTooltip.model": "模型",
  "logs.modelTooltip.resolvedModel": "解析后模型",
  "logs.modelTooltip.servedModel": "实际服务模型",
  "logs.modelTooltip.wireModel": "线上模型",
  "logs.modelRerouteTitle": "上游提供的模型与发送的模型不同",
  "logs.modelTooltip.requestedTier": "请求层级",
  "logs.modelTooltip.configuredTier": "配置层级",
  "logs.modelTooltip.responseTier": "响应层级",
  "logs.modelTooltip.supportsTier": "支持层级",
};

const t: TFn = key => labels[key] ?? key;

function entry(fields: Partial<ModelTitleEntry> = {}): ModelTitleEntry {
  return {
    model: "gpt-5.6-sol",
    ...fields,
  };
}

test("model diagnostics localize every label and use one Unicode middle dot between fields", () => {
  expect(modelTitle(entry({
    resolvedModel: "gpt-5.6-sol",
    requestedServiceTier: "priority",
    configuredServiceTier: "fast",
    responseServiceTier: "default",
    modelSupportsServiceTier: true,
  }), t)).toBe(
    "模型=gpt-5.6-sol · 解析后模型=gpt-5.6-sol · 请求层级=priority · 配置层级=fast · 响应层级=default · 支持层级=true",
  );
});

test("Auto translates the request and sent speed while the upstream echo stays verbatim", () => {
  const t: TFn = (key, vars) => interpolate(DICTS.ja[key], vars);
  for (const [sentTier, label] of [["standard", "標準"], ["fast", "高速"], ["ultrafast", "超高速"]]) {
    const pacing = { requestedTier: "auto", plannedTier: "ultrafast", sentTier, reason: "sustainable" };
    const text = quotaPacingLabel(pacing, t)!;
    expect(text).toContain(`要求 自動、送信 ${label}`);
    const title = modelTitle(entry({ responseServiceTier: "priority", tierOutcome: { jevQuotaPacing: pacing } }), t);
    expect(title).toContain(text);
    expect(title).toContain("=priority");
  }
});

for (const [reason, key] of [
  ["native_wire_standard", "models.autoSpeed.nativeStandard"],
  ["accelerated_tier_not_serialized", "models.autoSpeed.notSent"],
] as const) test(`Auto localizes ${reason} in request details and the model tooltip`, () => {
  const pacing = { requestedTier: "auto", sentTier: "standard", reason };
  for (const dict of Object.values(DICTS)) {
    const translate: TFn = (id, vars) => interpolate(dict[id], vars);
    const label = quotaPacingLabel(pacing, translate)!;
    expect(label).not.toContain(reason);
    expect(label).toContain(dict[key]);
    expect(modelTitle(entry({ tierOutcome: { jevQuotaPacing: pacing } }), translate)).toContain(label);
  }
});

test("model diagnostics do not include an extra Latin capital A with circumflex", () => {
  expect(modelTitle(entry({ resolvedModel: "gpt-5.6-sol" }), t)).not.toContain("\u00C2");
});

test("model diagnostics surface the upstream-served model when it differs from the wire model", () => {
  expect(modelTitle(entry({ model: "client-model", resolvedModel: "resolved-model", wireModel: "wire-model", servedModel: "served-model" }), t)).toBe(
    "上游提供的模型与发送的模型不同 · 模型=client-model · 解析后模型=resolved-model · 实际服务模型=served-model · 线上模型=wire-model",
  );
  expect(modelTitle(entry({ model: "client-model", servedModel: "served-model" }), t)).toBe(
    "上游提供的模型与发送的模型不同 · 模型=client-model · 实际服务模型=served-model",
  );
});

test("model diagnostics omit the reroute notice when served and wire models match", () => {
  expect(modelTitle(entry({ model: "client-model", wireModel: "wire-model", servedModel: "wire-model" }), t)).toBe(
    "模型=client-model · 实际服务模型=wire-model · 线上模型=wire-model",
  );
});
