import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { runTaskDelegationCombo } from "../../src/task-delegation-combo/runner";
import { makeConfig } from "../helpers/task-combo-fixture";

test("rejects invalid task input before quota lookup or GPT execution", async () => {
  let quotaCalls = 0;
  let gptCalls = 0;
  const workspace = resolve(import.meta.dir, "../..");
  for (const task of ["   ", "bad\u0000task", "x".repeat(65_537)]) {
    const result = await runTaskDelegationCombo(
      { task, workspace },
      { config: makeConfig(workspace) },
      {
        quotaDeps: { readQuotaSignal: () => { quotaCalls++; return { tier: "healthy", usedPercent: 1 }; } },
        runGptTask: async () => { gptCalls++; return { status: "completed", summary: "done", durationMs: 1 }; },
      },
    );
    expect(result.diagnostics.code).toBe("invalid_task_request");
  }
  expect(quotaCalls).toBe(0);
  expect(gptCalls).toBe(0);
});
