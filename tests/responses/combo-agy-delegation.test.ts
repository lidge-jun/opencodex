import { expect, test } from "bun:test";
import { assertTrustedCompactionGuidance, assertNativeCompactionGuidance, assertChatCompactionGuidance } from "../helpers/native-compaction-error";
import { baseConfig, autoHeaders } from "../helpers/compaction-fixture";
import { validateConfigCandidate } from "../../src/config/diagnostics";
import { gptCompactionRoutingConfigError } from "../../src/config/schema/gpt-compaction-config";
import { resolveCompactionComboId, resolveExactBareModelRoute } from "../../src/server/responses/compaction-selector";
import { selectorTargetsAgy } from "../../src/server/responses/compaction-agy-selector";
import { applyCompactionRoutingOverride } from "../../src/server/responses/compaction-routing";
import { routeCompactionModel } from "../../src/router";
import { canCreateLink } from "../helpers/combo-acp-fixture";
import { assertAgyHandoffEnvelope } from "../helpers/agy-handoff-envelope";
import { assertAcpClientTools } from "../helpers/acp-client-tools";
import { assertAcpBatchReplay } from "../helpers/acp-batch-replay";
import { assertAgyStreamPersistence } from "../helpers/agy-stream-persistence";
import { assertAcpComboRouting } from "../helpers/acp-combo-routing";
import { assertAcpComboPolicies } from "../helpers/acp-combo-policies";
import { assertAcpBindingRaces } from "../helpers/acp-binding-races";
import { assertAcpWorkspaceLink } from "../helpers/acp-workspace-link";
import { assertSubagentAcpRouting } from "../helpers/subagent-acp-routing";
import { assertSubagentWorkspaceLink } from "../helpers/subagent-workspace-link";
import { assertCompactionFamilies } from "../helpers/compaction-families";
import { assertCompactionSelectors } from "../helpers/compaction-selectors";
import { assertLunaAdmission } from "../helpers/luna-admission";
import { assertCompactionFailures } from "../helpers/compaction-failures";

function assertInvalidProviderAlias() {
  const config = baseConfig({ compactionRouting: { model: "compact", triggers: ["manual"] },
    combos: { compact: { targets: [{ provider: "openai", model: "gpt-4.1" }] } },
    providers: { openai: { ...baseConfig().providers.openai!, alias: 42 as never, aliasTemplate: "sum-{modelBasename}", models: ["gpt-4.1"] } } });
  expect(validateConfigCandidate(config).ok).toBe(false);
}

function assertEncodedModel() {
  const config = baseConfig({ compactionRouting: { model: "compact", triggers: ["manual"] },
    combos: { compact: { targets: [{ provider: "openai", model: "openai-gpt-4.1" }] } },
    providers: { openai: { ...baseConfig().providers.openai!, models: ["openai/gpt-4.1"] } } });
  expect(gptCompactionRoutingConfigError(config)).toBeNull();
  config.providers.openai!.models!.push("openai-gpt-4.1");
  expect(gptCompactionRoutingConfigError(config)).toContain("only GPT-family");
}

function assertPolicyAlias() {
  const config = baseConfig({ routingProfiles: { primary: { alias: "work", candidates: [{ provider: "antigravity-acp", model: "gemini-4-neon" }] } },
    combos: { work: { targets: [{ provider: "openai", model: "gpt-6-luna" }] } } });
  expect(routeCompactionModel(config, "work").providerName).toBe("antigravity-acp");
  expect(resolveCompactionComboId(config, "work")).toBeNull();
  expect(resolveCompactionComboId(config, "combo/work")).toBe("work");
  expect(selectorTargetsAgy(config, "work")).toBe(true);
}

function assertNativeModel() {
  const config = baseConfig({ compactionRouting: { model: "gpt-6-luna", triggers: ["manual"] },
    providers: { ...baseConfig().providers, gw: { adapter: "openai-responses", baseUrl: "https://example.invalid" } },
    customModels: [{ id: "gw-luna", provider: "gw", modelId: "gpt-6-luna" }] });
  expect(resolveExactBareModelRoute(config, "gpt-6-luna")?.providerName).toBe("openai");
  const body = { model: "openai/gpt-6.1-sol", input: [{ type: "compaction_trigger" }] };
  applyCompactionRoutingOverride(body, autoHeaders("manual"), config, { endpoint: "responses" });
  expect(routeCompactionModel(config, body.model).providerName).toBe("openai");
}

function assertDeniedCustom() {
  const config = baseConfig({ customModels: [{ id: "agy-neon", provider: "antigravity-acp", modelId: "gemini-4-neon" }],
    deniedModels: ["antigravity-acp/gemini-4-neon"] });
  const body = { model: "gemini-4-neon", input: [{ type: "compaction_trigger" }] };
  expect(applyCompactionRoutingOverride(body, autoHeaders(), config, { endpoint: "responses" })?.autoGptFallback).toBe(true);
  expect(body.model).toBe("openai/gpt-6-luna");
}

test("ACP handoff preserves completed work, tools and response streams", async () => {
  await assertAgyHandoffEnvelope();
  await assertAcpClientTools();
  await assertAcpBatchReplay();
  await assertAgyStreamPersistence();
}, 15_000);

test("Responses authorizes Combo transitions against the current principal and generation", async () => {
  await assertAcpComboRouting();
  await assertAcpComboPolicies();
  await assertAcpBindingRaces();
}, 15_000);

test.skipIf(!canCreateLink)("rejects a workspace link escaping the authorized root", async () => {
  await assertAcpWorkspaceLink();
}, 15_000);

test("subagent routes recheck the destination before using ACP", async () => {
  await assertSubagentAcpRouting();
}, 15_000);

test.extend({})("direct ACP rejects a workspace symlink escaping the allowed root", async ({ skip }) => {
  await assertSubagentWorkspaceLink({ skip });
}, 15_000);

test("automatic compaction resolves public aliases and restricts AGY fallback to Luna", async () => {
  await assertCompactionFamilies();
  assertInvalidProviderAlias();
  assertEncodedModel();
  assertPolicyAlias();
  assertNativeModel();
  assertDeniedCustom();
  await assertTrustedCompactionGuidance();
  await assertNativeCompactionGuidance();
  await assertChatCompactionGuidance();
  await assertCompactionSelectors();
  await assertLunaAdmission();
  await assertCompactionFailures();
}, 15_000);
