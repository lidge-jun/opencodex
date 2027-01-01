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

test("Linux shards isolate the storage API runtime family into its own process in a gated job", async () => {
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
  // Basename-anchored so the exclusion follows the files into tests/storage/.
  expect(batchHelper).toContain("*/api-storage-policy*.test.ts");
  expect(batchHelper).toContain("*/api-storage.test.ts");

  const storageJob = workflow.jobs?.gates;

  // One step is one fresh Bun process, bounded on its own. A failure elsewhere does not hide it.
  const dedicated = storageJob?.steps?.find(step => step.name === "Test storage policy API");
  expect(dedicated?.["timeout-minutes"]).toBe(5);
  expect(dedicated?.if).toBe("${{ !cancelled() && steps.gui_build.outcome == 'success' }}");
  const storageRun = dedicated?.run ?? "";
  expect(storageRun.match(/\bbun\s+test\b/g)).toHaveLength(1);
  const dedicatedFiles = [
    "tests/storage/api-storage-policy-already-running.test.ts",
    "tests/storage/api-storage-policy-mutation-busy.test.ts",
    "tests/storage/api-storage-policy-put-race.test.ts",
    "tests/storage/api-storage-policy-run.test.ts",
    "tests/storage/api-storage-policy.test.ts",
    "tests/storage/api-storage.test.ts",
  ];

  // Extract all test file paths from the run command
  const testPathPattern = /\.\/tests\/[a-z0-9/-]+\.test\.ts/g;
  const actualFiles = (storageRun.match(testPathPattern) || [])
    .map(path => path.slice(2)) // Remove leading "./"
    .sort();

  const expectedFiles = [...dedicatedFiles].sort();
  expect(actualFiles).toEqual(expectedFiles);

  expect(storageRun).not.toContain("--shard");

  expect(workflow.jobs?.ci?.needs).toContain("gates");
});
