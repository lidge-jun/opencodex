import { test } from "bun:test";
import { assertInvalidTaskInput } from "../helpers/task-combo-request-validation";
import { assertNamespaceOptions, assertJevEnvironment, assertNamespaceTargets, assertExactProviderPatch, assertScopedQuota } from "../helpers/task-combo-review-regressions";
import { assertJevWorkspaceSelectors } from "../helpers/jev-workspace-selectors";
import { assertJevDecisionModels } from "../helpers/jev-decision-models";
import { assertTaskComboAdmission } from "../helpers/task-combo-admission";
import { assertTaskComboLifecycle } from "../helpers/task-combo-lifecycle";
import { assertTaskComboFallback } from "../helpers/task-combo-fallback";
import { assertTaskComboSelectors } from "../helpers/task-combo-selectors";
import { assertTaskDelegationGates } from "../helpers/task-delegation-gates";
import { assertGptAccountRouting } from "../helpers/gpt-account-routing";
import { assertGptQuotaSources } from "../helpers/gpt-quota-sources";
import { assertLocalCodexLaunch } from "../helpers/local-codex-launch";
import { assertGptExecutionBoundaries } from "../helpers/gpt-execution-boundaries";
import { assertWindowsCodexJob } from "../helpers/windows-codex-job";
import { assertPosixCodexProcess } from "../helpers/posix-codex-process";

test("JEV selector validation agrees across management and the GUI", async () => {
  await assertJevWorkspaceSelectors();
  await assertJevDecisionModels();
  assertNamespaceOptions();
  assertJevEnvironment();
  assertExactProviderPatch();
}, 15_000);

test("task delegation enforces admission and safe fallback across targets", async () => {
  await assertTaskComboAdmission();
  assertNamespaceTargets();
  await assertInvalidTaskInput();
  await assertTaskComboLifecycle();
  await assertTaskComboFallback();
  await assertTaskComboSelectors();
  await assertTaskDelegationGates();
}, 15_000);

test("GPT routing uses eligible accounts and current quota evidence", async () => {
  await assertGptAccountRouting();
  await assertGptQuotaSources();
  await assertScopedQuota();
}, 15_000);

test("Codex execution holds the workspace through terminal process evidence", async () => {
  await assertLocalCodexLaunch();
  await assertGptExecutionBoundaries();
  await assertWindowsCodexJob();
}, 45_000); // Serial process-tree checks include timeout and cancellation on Windows.

test.skipIf(process.platform === "win32")("POSIX cleanup includes detached tools and host termination", async () => {
  await assertPosixCodexProcess();
}, 45_000); // Detached groups must exit for each signal before the next child runs.
