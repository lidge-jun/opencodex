// Run with bun native/ocx-e2e/model-id-reference.ts. No provider calls.
import assert from "node:assert/strict";
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readRecentUsageEntries } from "../../src/usage/log";
import { previewRouteModel } from "../../src/router";
import { getRequestLogEntries, hydrateRequestLogsFromDisk } from "../../src/server/request-log";
import { summarizeUsage } from "../../src/usage/summary";
import type { OcxConfig } from "../../src/types";
import cases from "../ocx-host/tests/model-id-cases.json";
import retention from "../ocx-host/tests/usage-retention-case.json";

// The TS resolver accepts these routes. The evaluation host additionally bounds
// raw UTF-8 identifier bytes before trim, prefix handling and combo expansion.
for (const c of cases) {
  const model = c.prefix + c.unit.repeat(c.repeat);
  const config: OcxConfig = {
    port: 0,
    defaultProvider: "p1",
    providers: {
      p1: { adapter: "openai-responses", baseUrl: "http://127.0.0.1:1/v1", allowPrivateNetwork: true },
    },
    combos: { ov: { strategy: "failover", targets: [{ provider: "p1", model }] } },
  };
  const route = previewRouteModel(config, c.combo ? "combo/ov" : model);
  assert.equal(route.providerName, "p1", c.name);
  assert.equal(Buffer.byteLength(route.modelId), c.tsBytes, c.name);
}
console.log(`Verified ${cases.length} model ID cases against the TS resolver.`);

// The same history fits the TS ring. The Rust replay test scales its byte
// budget to one serialized row. Both summaries must count every request.
const now = Date.now();
const directory = mkdtempSync(join(tmpdir(), "ocx-ledger-reference-"));
const file = join(directory, "usage.jsonl");
const entries = (() => {
  try {
    writeFileSync(file, retention.ledger.map((row) => JSON.stringify(row)).join("\n") + "\n", { flag: "wx" });
    try {
      return readRecentUsageEntries(retention.ledger.length, directory);
    } finally {
      unlinkSync(file);
    }
  } finally {
    rmdirSync(directory);
  }
})();
assert.deepEqual(entries.map((entry) => entry.requestId), retention.ids);
assert.equal(hydrateRequestLogsFromDisk(() => entries), entries.length);
assert.deepEqual(getRequestLogEntries().map((entry) => entry.requestId), retention.tsRetained);
const { summary } = summarizeUsage(entries, "all", now);
assert.equal(summary.requests, retention.ids.length);
assert.equal(summary.totalTokens, retention.totalTokens);
console.log("Verified retained rows and aggregate usage against the TS implementation.");
