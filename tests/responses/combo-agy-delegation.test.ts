import { test } from "bun:test";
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
  await assertCompactionSelectors();
  await assertLunaAdmission();
  await assertCompactionFailures();
}, 15_000);
