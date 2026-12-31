import { test } from "bun:test";
import { assertAcpStreamCancellation } from "../helpers/acp-stream-cancellation";
import { assertAcpPromptGuards } from "../helpers/acp-prompt-guards";
import { assertAcpSessionReclaim } from "../helpers/acp-session-reclaim";
import { assertAcpModelChanges } from "../helpers/acp-model-changes";
import { assertAcpShutdown } from "../helpers/acp-shutdown";
import { assertAcpResumeAdmission } from "../helpers/acp-resume-admission";
import { assertAgyManagedServer } from "../helpers/agy-managed-server";
import { assertAcpManagedSettings } from "../helpers/acp-managed-settings";

test("ACP cancellation and shutdown flush updates and protect retained bindings", async () => {
  await assertAcpStreamCancellation();
  await assertAcpShutdown();
  await assertAcpResumeAdmission();
}, 15_000);

test("ACP pool revalidates guards and workspace admission before sending", async () => {
  await assertAcpPromptGuards();
  await assertAcpSessionReclaim();
  await assertAcpModelChanges();
}, 15_000);

test("managed AGY tools and subagent settings honor ownership and opt-in", async () => {
  await assertAgyManagedServer();
  await assertAcpManagedSettings();
}, 15_000);
