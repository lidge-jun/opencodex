import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoPath } from "../helpers/repo-root";
import { analyzeUsageLedgerFields } from "../../src/usage/ledger-field-report";
import { compactUsageLedger } from "../../src/usage/ledger-compaction";

describe("usage ledger field-by-byte report", () => {
  let home: string;
  let ledgerPath: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "ocx-ledger-field-report-"));
    ledgerPath = join(home, "usage.jsonl");
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  test("accounts for every exact byte across normal, nested, blank, CRLF, malformed, truncated, and oversized lines", () => {
    const row1 = JSON.stringify({
      requestId: "req_1",
      timestamp: 1700000000000,
      provider: "openai",
      model: "gpt-5",
      status: 200,
      durationMs: 420,
      usageStatus: "reported",
      usage: { inputTokens: 120, outputTokens: 45, cachedInputTokens: 30 },
      attempts: [
        { ordinal: 1, provider: "openai", model: "gpt-5", adapter: "openai-responses", status: 200, durationMs: 420, sendCount: 1, recoveryKinds: [], usageStatus: "reported" },
      ],
    });
    const row2 = '  { "requestId" : "req_2" , "provider" : "anthropic" , "model" : "claude-sonnet" , "usage" : { "inputTokens" : 10 , "outputTokens" : 20 } }';
    const blankLine = "   ";
    const malformedJson = '{"requestId":"broken", "usage": {bad}';
    const nonObjectJson = '[1, 2, 3, "not-an-object"]';
    const oversizedLine = JSON.stringify({ requestId: "req_big", provider: "openai", model: "x".repeat(4096) });
    const truncatedEof = '{"requestId":"req_eof","provider":"openai","model":"gpt-5"';

    const content = [
      `${row1}\n`,
      `${row2}\r\n`,
      `${blankLine}\n`,
      `${malformedJson}\n`,
      `${nonObjectJson}\n`,
      `${oversizedLine}\n`,
      truncatedEof,
    ].join("");
    const totalInputBytes = Buffer.byteLength(content, "utf-8");
    writeFileSync(ledgerPath, content, "utf-8");

    const report = analyzeUsageLedgerFields({ ledgerPath, maxLineBytes: 1024 });

    expect(report.totalBytes).toBe(totalInputBytes);
    expect(report.lines).toBe(7);
    expect(report.parsedLines).toBe(2);
    expect(report.blankLines).toBe(1);
    expect(report.malformedLines).toBe(3);
    expect(report.oversizedLines).toBe(1);

    const sumFields = report.fields.reduce((sum, item) => sum + item.bytes, 0);
    expect(report.attributedBytes).toBe(sumFields);
    expect(report.attributedBytes + report.framingBytes + report.unparsedBytes).toBe(totalInputBytes);

    const expectedUnparsed = Buffer.byteLength(`${malformedJson}\n${nonObjectJson}\n${oversizedLine}\n${truncatedEof}`, "utf-8");
    expect(report.unparsedBytes).toBe(expectedUnparsed);

    const attemptsStat = report.fields.find(item => item.field === "attempts");
    expect(attemptsStat).toBeDefined();
    expect(attemptsStat!.lines).toBe(1);
    expect(attemptsStat!.bytes).toBeGreaterThan(0);

    const usageStat = report.fields.find(item => item.field === "usage");
    expect(usageStat).toBeDefined();
    expect(usageStat!.lines).toBe(2);

    const nestedInput = report.nestedFields.find(item => item.field === "usage.inputTokens");
    expect(nestedInput).toBeDefined();
    expect(nestedInput!.lines).toBe(2);

    const nestedAttemptModel = report.nestedFields.find(item => item.field === "attempts[].model");
    expect(nestedAttemptModel).toBeDefined();
    expect(nestedAttemptModel!.lines).toBe(1);
  });

  test("never leaks sensitive values, dynamic keys, paths, emails, or prompts in JSON or CLI output", () => {
    const secrets = [
      ["sk", "live", "SUPERSECRETKEY987654321"].join("-"),
      "req_sensitive_trace_id_424242",
      "alice.private@example.com",
      ["", "Users", "example-user", "Documents", "secret-project", "id_rsa"].join("/"),
      "CONFIDENTIAL_USER_PROMPT_PAYLOAD_XYZ",
      "dynamic_secret_top_key_999",
      "dynamic_secret_nested_key_888",
    ];
    const row = JSON.stringify({
      requestId: secrets[1],
      timestamp: 1700000000001,
      provider: "openai",
      model: "gpt-5",
      accountLogLabel: "main",
      conversationId: secrets[4],
      apiKeyId: secrets[0],
      usage: {
        inputTokens: 10,
        outputTokens: 5,
        [secrets[6]!]: secrets[3],
      },
      persistentVerification: {
        state: "reviewed", completed: 0, total: 0, calls: 6, reviews: 2, continuations: 1,
        [secrets[6]!]: secrets[3],
      },
      [secrets[5]!]: secrets[2],
    });
    const malformed = `{"broken":"${secrets[0]}","email":"${secrets[2]}","path":"${secrets[3]}"`;
    writeFileSync(ledgerPath, `${row}\n${malformed}\n`, "utf-8");

    const report = analyzeUsageLedgerFields({ ledgerPath });
    const serialized = JSON.stringify(report);
    for (const secret of secrets) {
      expect(serialized).not.toContain(secret);
    }
    expect(report.fields.some(item => item.field === "<unknown>")).toBe(true);
    expect(report.nestedFields.some(item => item.field === "usage.<unknown>")).toBe(true);
    expect(report.fields.map(item => item.field)).toContain("persistentVerification");
    const fields = report.nestedFields.map(item => item.field);
    for (const key of ["state", "completed", "total", "calls", "reviews", "continuations", "<unknown>"]) {
      expect(fields).toContain("persistentVerification." + key);
    }

    const cliText = Bun.spawnSync([process.execPath, repoPath("src/cli/index.ts"), "storage", "ledger", "fields"], {
      env: { ...process.env, OPENCODEX_HOME: home, HOME: home },
      stderr: "pipe",
    });
    expect(cliText.exitCode).toBe(0);
    const cliJson = Bun.spawnSync([process.execPath, repoPath("src/cli/index.ts"), "storage", "ledger", "fields", "--json"], {
      env: { ...process.env, OPENCODEX_HOME: home, HOME: home },
      stderr: "pipe",
    });
    expect(cliJson.exitCode).toBe(0);
    const combinedOutput = cliText.stdout.toString() + cliText.stderr.toString() + cliJson.stdout.toString() + cliJson.stderr.toString();
    for (const secret of secrets) {
      expect(combinedOutput).not.toContain(secret);
    }
    const parsedCli = JSON.parse(cliJson.stdout.toString());
    expect(parsedCli.attributedBytes + parsedCli.framingBytes + parsedCli.unparsedBytes).toBe(parsedCli.totalBytes);
  });

  test("streams across small chunk boundaries with multi-byte UTF-8 and compressed usage-segments", async () => {
    const lines: string[] = [];
    for (let index = 0; index < 300; index += 1) {
      lines.push(JSON.stringify({
        requestId: `req_${index}`,
        timestamp: 1700000000000 + index,
        provider: "openai",
        model: `gpt-5-한글-${index}`,
        status: 200,
        durationMs: 100 + index,
        usageStatus: "reported",
        usage: { inputTokens: 100 + index, outputTokens: 50 },
      }));
    }
    const payload = `${lines.join("\n")}\n`;
    const payloadBytes = Buffer.byteLength(payload, "utf-8");
    writeFileSync(ledgerPath, payload, "utf-8");

    const tinyChunkReport = analyzeUsageLedgerFields({ ledgerPath, chunkBytes: 29 });
    expect(tinyChunkReport.totalBytes).toBe(payloadBytes);
    expect(tinyChunkReport.parsedLines).toBe(300);
    expect(tinyChunkReport.attributedBytes + tinyChunkReport.framingBytes + tinyChunkReport.unparsedBytes).toBe(payloadBytes);

    await compactUsageLedger({ ledgerPath, rotate: true, rotateBytes: 4096, graceMs: 0 });
    const compressedReport = analyzeUsageLedgerFields({ ledgerPath, chunkBytes: 256 });
    expect(compressedReport.parsedLines).toBe(300);
    expect(compressedReport.totalBytes).toBe(payloadBytes);
    expect(compressedReport.attributedBytes + compressedReport.framingBytes + compressedReport.unparsedBytes).toBe(payloadBytes);
    expect(compressedReport.fields).toEqual(tinyChunkReport.fields);
  });

  test("returns an empty zeroed report when usage.jsonl does not exist", () => {
    const report = analyzeUsageLedgerFields({ ledgerPath });
    expect(report).toEqual({
      totalBytes: 0,
      lines: 0,
      parsedLines: 0,
      blankLines: 0,
      malformedLines: 0,
      oversizedLines: 0,
      attributedBytes: 0,
      framingBytes: 0,
      unparsedBytes: 0,
      fields: [],
      nestedFields: [],
    });
  });

  test("excludes synthetic gap LF after rotating a piece without a trailing newline", async () => {
    const rowNoLf = JSON.stringify({
      requestId: "req_no_lf",
      timestamp: 1700000000000,
      provider: "openai",
      model: "gpt-5",
      status: 200,
      durationMs: 100,
      usageStatus: "reported",
      routeDecision: { version: 1, truncated: true },
      jevDecision: { version: 1, pinned: true, pinReason: "manual" },
      tierOutcome: { fastOutcome: "applied", confirmation: "confirmed", responseTierAuthoritative: true },
    });
    const fillerRows = Array.from({ length: 40 }, () => `${rowNoLf}\n`).join("");
    const content = fillerRows + rowNoLf;
    const exactTotalBytes = Buffer.byteLength(content, "utf-8");
    const maxLineBytes = Buffer.byteLength(rowNoLf, "utf-8") + 1;
    writeFileSync(ledgerPath, content, "utf-8");

    const beforeRotation = analyzeUsageLedgerFields({ ledgerPath, maxLineBytes });
    expect(beforeRotation.totalBytes).toBe(exactTotalBytes);
    expect(beforeRotation.parsedLines).toBe(41);
    expect(beforeRotation.oversizedLines).toBe(0);
    expect(beforeRotation.nestedFields.find(item => item.field === "routeDecision.truncated")?.lines).toBe(41);
    expect(beforeRotation.nestedFields.find(item => item.field === "jevDecision.pinned")?.lines).toBe(41);
    expect(beforeRotation.nestedFields.find(item => item.field === "jevDecision.pinReason")?.lines).toBe(41);
    expect(beforeRotation.nestedFields.find(item => item.field === "tierOutcome.responseTierAuthoritative")?.lines).toBe(41);

    await compactUsageLedger({ ledgerPath, rotate: true, rotateBytes: 1024, graceMs: 0 });
    const afterRotation = analyzeUsageLedgerFields({ ledgerPath, maxLineBytes });
    expect(afterRotation.totalBytes).toBe(exactTotalBytes);
    expect(afterRotation.framingBytes).toBe(beforeRotation.framingBytes);
    expect(afterRotation.oversizedLines).toBe(0);
    expect(afterRotation.parsedLines).toBe(41);
    expect(afterRotation.fields).toEqual(beforeRotation.fields);
  });

  test("rejects invalid UTF-8 bytes inside JSON strings as malformed and unparsed", () => {
    const valid = Buffer.from(`${JSON.stringify({ requestId: "req_ok", provider: "openai", model: "gpt-5-✓" })}\n`, "utf-8");
    const badByte = Buffer.concat([Buffer.from('{"model":"', "utf-8"), Buffer.from([0xff]), Buffer.from('"}\n', "utf-8")]);
    const badOverlong = Buffer.concat([Buffer.from('{"model":"', "utf-8"), Buffer.from([0xc0, 0xaf]), Buffer.from('"}\n', "utf-8")]);
    const badSurrogate = Buffer.concat([Buffer.from('{"model":"', "utf-8"), Buffer.from([0xed, 0xa0, 0x80]), Buffer.from('"}\n', "utf-8")]);
    const payload = Buffer.concat([valid, badByte, badOverlong, badSurrogate]);
    writeFileSync(ledgerPath, payload);

    const report = analyzeUsageLedgerFields({ ledgerPath });
    expect(report.totalBytes).toBe(payload.byteLength);
    expect(report.parsedLines).toBe(1);
    expect(report.malformedLines).toBe(3);
    expect(report.unparsedBytes).toBe(badByte.byteLength + badOverlong.byteLength + badSurrogate.byteLength);
    expect(report.attributedBytes + report.framingBytes + report.unparsedBytes).toBe(payload.byteLength);
  });
});
