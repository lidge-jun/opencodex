import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareTraces } from "./comparator";
import { REPO_ROOT } from "./engine-runner";
import { runNegativeControls } from "./negative-controls";
import { createSseSpecParser, parseSseBytes, parseSseText } from "./sse-spec-parser";
import { M1_SCENARIOS, type RunsJsonlRow, type ScenarioTrace } from "./types";

function assertSseSpecParser(): void {
  // 1. Mixed CR, LF, CRLF, split CRLF, UTF-8 multibyte + non-BMP split across 1-2 byte chunks,
  //    leading BOM, colonless fields, max-1 leading space removal, spaceless data:{...}, comments.
  const rawWire =
    "\uFEFF" +
    ": comment line ignored\r\n" +
    "event: custom_ev\r" +
    "data:  two-leading-spaces\r\n" +
    "\r\n" +
    "data\n" +
    "\n" +
    'data:{"type":"response.output_text.delta","delta":"한글테스트𐐀🚀"}\r\n\r\n' +
    'data: {"type":"response.completed","response":{"id":"r1","status":"completed","output":[],"usage":{"input_tokens":3,"output_tokens":4,"total_tokens":7}}}\r\r' +
    'data:{"type":"response.output_text.delta","delta":"trun';

  const encoded = new TextEncoder().encode(rawWire);
  const parser = createSseSpecParser();
  for (let i = 0; i < encoded.length; i += 2) {
    parser.push(encoded.subarray(i, Math.min(i + 2, encoded.length)));
  }
  const parsed = parser.finish();

  assert.equal(parsed.hadReplacementChar, false, "UTF-8 split chunks must not produce U+FFFD");
  assert.equal(parsed.events.length, 4, `expected 4 events, got ${parsed.events.length}`);
  assert.equal(parsed.events[0]!.event, "custom_ev");
  assert.equal(parsed.events[0]!.data, " two-leading-spaces", "must strip at most ONE leading space");
  assert.equal(parsed.events[1]!.event, "message");
  assert.equal(parsed.events[1]!.data, "", "colonless `data` must dispatch empty string");
  assert.equal(parsed.events[2]!.effectiveType, "response.output_text.delta");
  assert.equal(parsed.textConcat, "한글테스트𐐀🚀");
  assert.equal(parsed.terminalCount, 1);
  assert.deepEqual(parsed.terminalTuple, {
    type: "response.completed",
    responseStatus: "completed",
    errorCode: null,
    incompleteReason: null,
  });
  assert.deepEqual(parsed.usage, { input_tokens: 3, output_tokens: 4, total_tokens: 7 });
  assert.equal(parsed.hasTrailingTruncatedFrame, true, "unterminated trailing frame must be detected");

  // 2. Split CRLF specifically on exact boundary (`\r` at end of chunk 1, `\n` at start of chunk 2).
  const splitParser = createSseSpecParser();
  const enc = new TextEncoder();
  splitParser.push(enc.encode('data:{"type":"response.output_text.delta","delta":"A"}\r'));
  splitParser.push(enc.encode("\n\r"));
  splitParser.push(enc.encode('\ndata:{"type":"response.completed","response":{"status":"completed"}}\r'));
  splitParser.push(enc.encode("\n\r\n"));
  const splitRes = splitParser.finish();
  assert.equal(splitRes.events.length, 2);
  assert.equal(splitRes.textConcat, "A");
  assert.equal(splitRes.terminalCount, 1);

  // 3. Double terminal event must read through EOF and report terminalCount === 2.
  const dbl = parseSseBytes(
    enc.encode(
      'data: {"type":"response.failed","response":{"status":"failed","error":{"code":"server_is_overloaded"}}}\n\n' +
        'data:{"type":"response.completed","response":{"status":"completed"}}\n\n',
    ),
  );
  assert.equal(dbl.terminalCount, 2, "parser MUST read through EOF and collect all terminal events");

  // 4. Both-HTTP-500 must NEVER pass comparison even if identical.
  const make500 = (engine: "ts" | "rust"): ScenarioTrace => ({
    engine,
    scenario: "R01",
    turns: [
      {
        turnIndex: 0,
        model: "p1/m1",
        status: 500,
        contentType: "application/json",
        headers: { "content-type": "application/json" },
        sse: null,
        jsonBody: { error: { message: "boom" } },
        rawBodyText: '{"error":{"message":"boom"}}',
        firstDeltaBeforeRelease: false,
        abortedByClient: false,
        networkError: null,
        elapsedMs: 1,
      },
    ],
    upstream: {
      scenario: "R01",
      dispatches: [],
      dispatchesByTarget: { p1: 0, p2: 0 },
      gates: { r01_completion: { waiting: false, released: false } },
    },
    management: { activeTurnCount: 0, isDraining: false, logsTotal: 0, logs: [], usageTotals: null },
  });
  const cmp500 = compareTraces(make500("ts"), make500("rust"));
  assert.equal(cmp500.ok, false, "identical HTTP 500 traces must NEVER pass");

  // 5. Exact tuple mismatch must fail (no substring matching).
  const t1 = parseSseText(
    'data: {"type":"response.failed","response":{"status":"failed","error":{"code":"server_is_overloaded_extra"}}}\n\n',
  );
  assert.notEqual(t1.terminalTuple?.errorCode, "server_is_overloaded");

  console.log("[PASS] WHATWG SSE spec parser & both-500 rejection checks");
}

function assertNegativeControls(): void {
  const results = runNegativeControls();
  assert.equal(results.length, 4, "expected 4 negative controls NC01~NC04");
  for (const r of results) {
    assert.equal(
      r.rejectedAsExpected,
      true,
      `${r.id} (${r.description}) FAILED to reject mutated trace! reasons=${JSON.stringify(r.reasons)}`,
    );
    console.log(`[PASS] ${r.id} rejected as expected: ${r.description} -> ${r.reasons[0]}`);
  }
}

async function assertRustMissingBinaryBlocked(tmpDir: string): Promise<void> {
  const outJsonl = join(tmpDir, "rust-blocked.jsonl");
  const proc = Bun.spawn(
    [
      process.execPath,
      "native/ocx-e2e/verifier/run-m1.ts",
      "--engine-a",
      "ts",
      "--engine-b",
      "rust",
      "--cases",
      "R01",
      "--out-jsonl",
      outJsonl,
      "--run-id",
      "self-check-rust-blocked",
    ],
    {
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const exitCode = await proc.exited;
  assert.notEqual(exitCode, 0, "rust run without binary MUST exit nonzero (BLOCKED, never SKIP)");
  const lines = readFileSync(outJsonl, "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  const row = JSON.parse(lines[0]!) as RunsJsonlRow;
  assert.equal(row.scope, "M1-v1");
  assert.equal(row.id, "R01");
  assert.equal(row.rust, "BLOCKED");
  assert.equal(row.diff, "BLOCKED");
  assert.equal(row.verdict, "BLOCKED");
  console.log(`[PASS] Rust missing-binary gate exited ${exitCode} with verdict=BLOCKED (never SKIP)`);
}

async function assertTsVsTsDeterminism(tmpDir: string): Promise<void> {
  const outJsonl = join(tmpDir, "ts-vs-ts.jsonl");
  const proc = Bun.spawn(
    [
      process.execPath,
      "native/ocx-e2e/verifier/run-m1.ts",
      "--engine-a",
      "ts",
      "--engine-b",
      "ts",
      "--upstream-script",
      "native/ocx-e2e/verifier/test-stub-upstream.ts",
      "--out-jsonl",
      outJsonl,
      "--run-id",
      "self-check-ts-vs-ts",
    ],
    {
      cwd: REPO_ROOT,
      stdout: "inherit",
      stderr: "inherit",
    },
  );
  const exitCode = await proc.exited;
  assert.equal(exitCode, 0, `TS-vs-TS M1 run exited with ${exitCode}`);

  const lines = readFileSync(outJsonl, "utf8").trim().split("\n");
  assert.equal(lines.length, M1_SCENARIOS.length, `expected ${M1_SCENARIOS.length} JSONL rows`);
  const rows = lines.map((l) => JSON.parse(l) as RunsJsonlRow);
  for (const expectedId of M1_SCENARIOS) {
    const row = rows.find((r) => r.id === expectedId);
    assert.ok(row, `missing JSONL row for ${expectedId}`);
    assert.equal(row.scope, "M1-v1");
    assert.equal(row.ts, "PASS", `${expectedId} ts=${row.ts} evidence=${row.evidence}`);
    assert.equal(row.diff, "PASS", `${expectedId} diff=${row.diff} evidence=${row.evidence}`);
    assert.equal(row.verdict, "PASS", `${expectedId} verdict=${row.verdict} evidence=${row.evidence}`);
  }
  console.log(`[PASS] TS-vs-TS black-box determinism passed across all ${M1_SCENARIOS.length} M1-v1 scenarios`);
}

async function main(): Promise<void> {
  const tmpDir = mkdtempSync(join(tmpdir(), "ocx-e2e-self-check-"));
  try {
    assertSseSpecParser();
    assertNegativeControls();
    await assertRustMissingBinaryBlocked(tmpDir);
    await assertTsVsTsDeterminism(tmpDir);
    console.log("\nALL SELF-CHECKS PASSED (SSE spec + NC01~NC04 + Rust BLOCKED + TS-vs-TS R01~R08)");
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

await main();
