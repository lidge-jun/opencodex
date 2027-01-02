import { describe, expect, test } from "bun:test";
import {
  compareManagementGoldens,
  runManagementGoldenCase,
  runManagementTamperControls,
} from "../../native/ocx-e2e/verifier/management-golden";

const RUN_TIMEOUT_MS = 60_000;

describe.skipIf(process.platform === "win32")("management golden harness", () => {
  test("passive management reads are TS-vs-TS deterministic with zero outbound requests and zero FS diff", async () => {
    const run1 = await runManagementGoldenCase("cases/management/management.passive_reads", { allowOpenEgress: true });
    const run2 = await runManagementGoldenCase("cases/management/management.passive_reads", { allowOpenEgress: true });

    expect(run1.steps.length).toBe(10);
    expect(run1.totalOutboundRequests).toBe(0);
    expect(run2.totalOutboundRequests).toBe(0);
    expect(run1.tempHomeFsDiff).toEqual({ added: [], modified: [], removed: [] });
    expect(run1.externalCatalogFsDiff).toEqual({ added: [], modified: [], removed: [] });

    const comparison = compareManagementGoldens(run1, run2);
    expect(comparison.mismatches).toEqual([]);
    expect(comparison.ok).toBe(true);

    const tamperResults = runManagementTamperControls(run1);
    expect(tamperResults).toHaveLength(5);
    for (const control of tamperResults) {
      expect(control.rejectedAsExpected, control.id).toBe(true);
      expect(control.mismatches.length, control.id).toBeGreaterThan(0);
    }

    const nonVolatileStepIndex = run1.steps.findIndex(step => !step.hasVolatileNormalization);
    expect(nonVolatileStepIndex).toBeGreaterThanOrEqual(0);
    const rawByteTampered = structuredClone(run1);
    const targetStep = rawByteTampered.steps[nonVolatileStepIndex]!;
    const paddedBytes = Buffer.concat([Buffer.from(targetStep.bodyBytesBase64, "base64"), Buffer.from("\n")]);
    targetStep.bodyBytesBase64 = paddedBytes.toString("base64");
    targetStep.bodySha256 = "0".repeat(64);
    const rawByteComparison = compareManagementGoldens(run1, rawByteTampered);
    expect(rawByteComparison.ok).toBe(false);
    expect(rawByteComparison.mismatches.some(m => m.scope.endsWith(".bodyBytes"))).toBe(true);
  }, RUN_TIMEOUT_MS);

  test("auth denial and fallback mutation are TS-vs-TS deterministic without touching external catalogs", async () => {
    const run1 = await runManagementGoldenCase("cases/management/management.auth_and_mutation", { allowOpenEgress: true });
    const run2 = await runManagementGoldenCase("cases/management/management.auth_and_mutation", { allowOpenEgress: true });

    expect(run1.steps.map(s => [s.stepId, s.status])).toEqual([
      ["unauth_config", 401],
      ["unauth_fallback", 401],
      ["fallback_before", 200],
      ["fallback_put", 200],
      ["fallback_after", 200],
    ]);
    expect(run1.totalOutboundRequests).toBe(0);
    expect(run1.tempHomeFsDiff.modified.map(e => e.path)).toContain("config.json");
    expect(run1.externalCatalogFsDiff).toEqual({ added: [], modified: [], removed: [] });

    const comparison = compareManagementGoldens(run1, run2);
    expect(comparison.mismatches).toEqual([]);
    expect(comparison.ok).toBe(true);

    const tamperResults = runManagementTamperControls(run1);
    expect(tamperResults.every(control => control.rejectedAsExpected)).toBe(true);
  }, RUN_TIMEOUT_MS);
});
