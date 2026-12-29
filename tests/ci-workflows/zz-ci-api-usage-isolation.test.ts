import { expect, test } from "bun:test";

type Step = {
  name?: string;
  if?: string;
  "timeout-minutes"?: number;
  run?: string;
};

type Job = {
  needs?: string[];
  steps?: Step[];
};

test("Linux shards isolate api-usage into its own process in a gated job", async () => {
  const text = await Bun.file(
    new URL("../../.github/workflows/ci.yml", import.meta.url),
  ).text();
  const workflow = Bun.YAML.parse(text) as {
    jobs?: Record<string, Job>;
  };

  const shardRun = workflow.jobs?.test?.steps?.find(
    step => step.name === "Test in fresh-process batches",
  )?.run ?? "";
  expect(shardRun).toContain("scripts/ci/run-bun-test-batches.sh");

  const batchHelper = await Bun.file(
    new URL("../../scripts/ci/run-bun-test-batches.sh", import.meta.url),
  ).text();
  // Basename-anchored so the exclusion follows the file into tests/usage/.
  expect(batchHelper).toContain("*/api-usage.test.ts)");

  const apiUsageJob = workflow.jobs?.gates;

  // One step is one fresh Bun process, bounded on its own. A failure elsewhere does not hide it.
  const dedicated = apiUsageJob?.steps?.find(step => step.name === "Test api usage API");
  expect(dedicated?.["timeout-minutes"]).toBe(5);
  expect(dedicated?.if).toBe("${{ !cancelled() && steps.gui_build.outcome == 'success' }}");
  const apiUsageRun = dedicated?.run ?? "";
  expect(apiUsageRun.match(/\bbun\s+test\b/g)).toHaveLength(1);
  expect(apiUsageRun).toBe("bun test --isolate ./tests/server/api-usage.test.ts");
  expect(apiUsageRun).not.toContain("--shard");

  expect(workflow.jobs?.ci?.needs).toContain("gates");
});
