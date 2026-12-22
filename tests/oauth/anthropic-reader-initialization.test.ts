import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "../..");

// A fresh process is necessary: a prior test or startup import may have published the owner.
function coldProcess(source: string): void {
  const result = Bun.spawnSync([process.execPath, "-e", source], {
    cwd: root,
    env: process.env,
    timeout: 15_000,
  });
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
}

describe("Anthropic reader initialization", () => {
  test("uninitialized health reader cannot silently report an empty snapshot", () => {
    coldProcess(`
      import assert from "node:assert/strict";
      import { readAnthropicAccountHealth, publishAnthropicAccountHealthRead } from "./src/oauth/anthropic-health-read.ts";
      assert.throws(() => readAnthropicAccountHealth("anthropic", "fixture", 123), /not initialized/);
      publishAnthropicAccountHealthRead(() => null);
      assert.equal(readAnthropicAccountHealth("anthropic", "fixture", 123), null);
      const expected = { cooldownUntil: 456, cooldownSource: "retry-after" };
      publishAnthropicAccountHealthRead((instance, account, now) => {
        assert.deepEqual([instance, account, now], ["anthropic", "fixture", 123]);
        return expected;
      });
      assert.equal(readAnthropicAccountHealth("anthropic", "fixture", 123), expected);
    `);
  });

  test("normal startup registers both owners before reading", () => {
    coldProcess(`
      import "./src/lib/state-store-registrations.ts";
      import { readAnthropicAccountHealth } from "./src/oauth/anthropic-health-read.ts";
      import { anthropicModelExhausted } from "./src/oauth/anthropic-model-quota.ts";
      readAnthropicAccountHealth("anthropic", "isolated-fixture-only", 0);
      anthropicModelExhausted("isolated-fixture-only");
    `);
  });

  test("uninitialized cached quota reader cannot silently report empty evidence", () => {
    coldProcess(`
      import assert from "node:assert/strict";
      import { anthropicModelExhausted, publishAnthropicCachedQuotaRead } from "./src/oauth/anthropic-model-quota.ts";
      assert.throws(() => anthropicModelExhausted("fixture"), /not initialized/);
      const sentinel = new Error("fixture owner error");
      publishAnthropicCachedQuotaRead((instance, account) => {
        assert.deepEqual([instance, account], ["anthropic", "fixture"]);
        throw sentinel;
      });
      assert.throws(() => anthropicModelExhausted("fixture"), error => error === sentinel);
    `);
  });
});
