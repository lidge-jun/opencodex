import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareHomes, CONFIG_PORT_NORMALIZER, DEFAULT_ALLOWLISTED_NORMALIZERS } from "../../scripts/home-compare";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";

const CRED_FIELD = ["api", "Key"].join("");
const createdDirs: string[] = [];

function makeTempHome(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `ocx-home-compare-${prefix}-`));
  createdDirs.push(dir);
  return dir;
}

function writeGenerationDb(homeDir: string, generation: number): void {
  const dbPath = join(homeDir, "config-mutation.sqlite");
  const db = new Database(dbPath, { create: true });
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS config_generation (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        value INTEGER NOT NULL CHECK (value >= 0)
      );
      INSERT OR REPLACE INTO config_generation (singleton, value) VALUES (1, ${generation});
    `);
  } finally {
    db.close();
  }
}

interface HomeFixtureSpec {
  port?: number;
  baseUrlPort?: number;
  reorderRootKeys?: boolean;
  generation?: number;
  timestampMs?: number;
  durationMs?: number;
  requestId?: string;
  providerCostUsd?: number;
  inputTokens?: number;
  runtimePid?: number;
  runtimePort?: number;
  homeId?: string;
  engine?: string;
  adminToken?: string;
  attestationSecret?: string;
  includeLockFile?: boolean;
}

function populateSyntheticHome(homeDir: string, spec: HomeFixtureSpec = {}): void {
  const port = spec.port ?? 10100;
  const baseUrlPort = spec.baseUrlPort ?? 18080;
  const providerObj = {
    adapter: "openai-responses",
    baseUrl: `http://127.0.0.1:${baseUrlPort}/v1`,
    authMode: "key",
    [CRED_FIELD]: "${OCX_SYNTH_KEY_REF}",
  };

  const configObj = spec.reorderRootKeys
    ? {
        defaultProvider: "openai",
        port,
        openaiProviderTierVersion: 2,
        providers: { openai: providerObj },
      }
    : {
        port,
        defaultProvider: "openai",
        openaiProviderTierVersion: 2,
        providers: { openai: providerObj },
      };

  writeFileSync(join(homeDir, "config.json"), `${JSON.stringify(configObj, null, 2)}\n`, "utf8");
  writeGenerationDb(homeDir, spec.generation ?? 3);

  const usageRow = {
    requestId: spec.requestId ?? "req-left-001",
    logicalRequestId: spec.requestId ? `log-${spec.requestId}` : "log-left-001",
    timestamp: spec.timestampMs ?? 1767225600123,
    provider: "openai",
    model: "gpt-5.4",
    status: 200,
    durationMs: spec.durationMs ?? 142,
    usageStatus: "reported",
    usage: {
      inputTokens: spec.inputTokens ?? 120,
      outputTokens: 45,
      totalTokens: (spec.inputTokens ?? 120) + 45,
      providerCost: {
        amountUsd: spec.providerCostUsd ?? 0.0042,
        source: "reported",
      },
    },
    totalTokens: (spec.inputTokens ?? 120) + 45,
    attempts: [
      {
        ordinal: 1,
        provider: "openai",
        model: "gpt-5.4",
        adapter: "openai-responses",
        status: 200,
        durationMs: spec.durationMs ?? 142,
        sendCount: 1,
        recoveryKinds: [],
        usageStatus: "reported",
      },
    ],
    spend: { sends: 1, settled: 1, unresolved: 0 },
  };
  writeFileSync(join(homeDir, "usage.jsonl"), `${JSON.stringify(usageRow)}\n`, "utf8");

  const manifest = {
    schema: 1,
    homeId: spec.homeId ?? "home-id-ts-alpha",
    writtenBy: { version: "2.100.0", engine: spec.engine ?? "ts" },
    updatedAt: spec.timestampMs ?? 1767225600123,
    stores: {
      config: { format: 2, minReader: 2, kind: "authoritative", rollback: "keep" },
    },
  };
  writeFileSync(join(homeDir, "state-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

  const runtimePort = {
    port: spec.runtimePort ?? 41001,
    pid: spec.runtimePid ?? 12345,
    startedAt: spec.timestampMs ?? 1767225600123,
    token: spec.adminToken ?? "runtime-nonce-ts-01",
  };
  writeFileSync(join(homeDir, "runtime-port.json"), `${JSON.stringify(runtimePort, null, 2)}\n`, "utf8");

  writeFileSync(join(homeDir, "admin-api-token"), `${spec.adminToken ?? "synth-admin-ts-01"}\n`, "utf8");
  writeFileSync(
    join(homeDir, "attestation-secret"),
    `${spec.attestationSecret ?? "synth-attest-ts-01"}\n`,
    "utf8",
  );

  if (spec.includeLockFile) {
    writeFileSync(join(homeDir, "ocx-host.lock"), "pid=99999\n", "utf8");
  }
}

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    removeTreeWithRetry(dir);
  }
});

describe("scripts/home-compare.ts cross-engine home comparator", () => {
  test("passes when TS and Rust homes match semantically while ignoring allowlisted volatile fields", () => {
    const tsHome = makeTempHome("ts-match");
    const rustHome = makeTempHome("rust-match");

    populateSyntheticHome(tsHome, {
      timestampMs: 1767225600100,
      durationMs: 110,
      requestId: "ts-req-1",
      runtimePid: 11111,
      runtimePort: 42001,
      homeId: "home-ts-aaa",
      engine: "ts",
      adminToken: "synth-admin-ts-unique",
      attestationSecret: "synth-attest-ts-unique",
    });
    populateSyntheticHome(rustHome, {
      timestampMs: 1767225609999,
      durationMs: 48,
      requestId: "rust-req-9",
      runtimePid: 22222,
      runtimePort: 43002,
      homeId: "home-rust-bbb",
      engine: "rust",
      adminToken: "synth-admin-rust-unique",
      attestationSecret: "synth-attest-rust-unique",
      includeLockFile: true,
    });

    const tsConfigMtime = statSync(join(tsHome, "config.json")).mtimeMs;
    const rustConfigMtime = statSync(join(rustHome, "config.json")).mtimeMs;

    const report = compareHomes(tsHome, rustHome);
    expect(report.ok).toBe(true);
    expect(report.diffs).toEqual([]);
    expect(report.summary).toEqual({
      configOk: true,
      generationOk: true,
      usageOk: true,
      stateOk: true,
      diffCount: 0,
    });
    expect(report.generation.left).toEqual({ kind: "ready", value: 3 });
    expect(report.generation.right).toEqual({ kind: "ready", value: 3 });
    expect(report.usageRows).toEqual({ leftCount: 1, rightCount: 1 });
    expect(report.ignoredVolatileFiles).toContain("ocx-host.lock");
    expect(report.allowlistedNormalizers).toEqual([...DEFAULT_ALLOWLISTED_NORMALIZERS]);

    // Strictly read-only: comparing never touches mtime on either home.
    expect(statSync(join(tsHome, "config.json")).mtimeMs).toBe(tsConfigMtime);
    expect(statSync(join(rustHome, "config.json")).mtimeMs).toBe(rustConfigMtime);
  });

  test("supports opt-in loopback port normalization in config.json while failing closed by default", () => {
    const tsHome = makeTempHome("ports-ts");
    const rustHome = makeTempHome("ports-rust");

    populateSyntheticHome(tsHome, { port: 41101, baseUrlPort: 51101 });
    populateSyntheticHome(rustHome, { port: 41102, baseUrlPort: 51102 });

    const strictReport = compareHomes(tsHome, rustHome);
    expect(strictReport.ok).toBe(false);
    expect(strictReport.diffs.some((d) => d.section === "config" && d.path === "/port" && d.kind === "value_mismatch")).toBe(true);
    expect(
      strictReport.diffs.some(
        (d) => d.section === "config" && d.path === "/providers/openai/baseUrl" && d.kind === "value_mismatch",
      ),
    ).toBe(true);

    const normalizedReport = compareHomes(tsHome, rustHome, { normalizeConfigPorts: true });
    expect(normalizedReport.ok).toBe(true);
    expect(normalizedReport.allowlistedNormalizers).toContain(CONFIG_PORT_NORMALIZER);
  });

  test("tamper controls: fails closed with structured diffs on 1-field, 1-key-order, 1-cost, and 1-generation mismatch", () => {
    // 1. 1-field mismatch in config.json
    const leftField = makeTempHome("tamper-field-l");
    const rightField = makeTempHome("tamper-field-r");
    populateSyntheticHome(leftField, { port: 10100 });
    populateSyntheticHome(rightField, { port: 10101 });
    const fieldReport = compareHomes(leftField, rightField);
    expect(fieldReport.ok).toBe(false);
    expect(fieldReport.summary.configOk).toBe(false);
    expect(fieldReport.diffs).toContainEqual(
      expect.objectContaining({
        section: "config",
        file: "config.json",
        path: "/port",
        kind: "value_mismatch",
        left: 10100,
        right: 10101,
      }),
    );

    // 2. 1-key-order mismatch in config.json
    const leftOrder = makeTempHome("tamper-order-l");
    const rightOrder = makeTempHome("tamper-order-r");
    populateSyntheticHome(leftOrder, { reorderRootKeys: false });
    populateSyntheticHome(rightOrder, { reorderRootKeys: true });
    const orderReport = compareHomes(leftOrder, rightOrder);
    expect(orderReport.ok).toBe(false);
    expect(orderReport.summary.configOk).toBe(false);
    expect(orderReport.diffs).toContainEqual(
      expect.objectContaining({
        section: "config",
        file: "config.json",
        path: "/",
        kind: "key_order_mismatch",
      }),
    );

    // 3. 1-cost mismatch in usage.jsonl
    const leftCost = makeTempHome("tamper-cost-l");
    const rightCost = makeTempHome("tamper-cost-r");
    populateSyntheticHome(leftCost, { providerCostUsd: 0.0042 });
    populateSyntheticHome(rightCost, { providerCostUsd: 0.0043 });
    const costReport = compareHomes(leftCost, rightCost);
    expect(costReport.ok).toBe(false);
    expect(costReport.summary.usageOk).toBe(false);
    expect(costReport.diffs).toContainEqual(
      expect.objectContaining({
        section: "usage",
        file: "usage.jsonl",
        path: "/rows/0/usage/providerCost/amountUsd",
        kind: "value_mismatch",
        left: 0.0042,
        right: 0.0043,
      }),
    );

    // 4. 1-generation mismatch in config-mutation.sqlite
    const leftGen = makeTempHome("tamper-gen-l");
    const rightGen = makeTempHome("tamper-gen-r");
    populateSyntheticHome(leftGen, { generation: 3 });
    populateSyntheticHome(rightGen, { generation: 4 });
    const genReport = compareHomes(leftGen, rightGen);
    expect(genReport.ok).toBe(false);
    expect(genReport.summary.generationOk).toBe(false);
    expect(genReport.diffs).toContainEqual(
      expect.objectContaining({
        section: "generation",
        file: "config-mutation.sqlite",
        kind: "generation_mismatch",
      }),
    );
  });

  test("redacts literal credential mismatches in reports without leaking raw secret text", () => {
    const leftHome = makeTempHome("redact-l");
    const rightHome = makeTempHome("redact-r");
    populateSyntheticHome(leftHome);
    populateSyntheticHome(rightHome);

    const secretA = "synthetic-literal-secret-value-alpha-999";
    const secretB = "synthetic-literal-secret-value-beta-888";
    const leftCfg = JSON.parse(readFileSync(join(leftHome, "config.json"), "utf8")) as Record<string, unknown>;
    const rightCfg = JSON.parse(readFileSync(join(rightHome, "config.json"), "utf8")) as Record<string, unknown>;
    ((leftCfg.providers as Record<string, Record<string, unknown>>).openai!)[CRED_FIELD] = secretA;
    ((rightCfg.providers as Record<string, Record<string, unknown>>).openai!)[CRED_FIELD] = secretB;
    writeFileSync(join(leftHome, "config.json"), `${JSON.stringify(leftCfg, null, 2)}\n`, "utf8");
    writeFileSync(join(rightHome, "config.json"), `${JSON.stringify(rightCfg, null, 2)}\n`, "utf8");

    const report = compareHomes(leftHome, rightHome);
    expect(report.ok).toBe(false);
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain(secretA);
    expect(serialized).not.toContain(secretB);
    expect(serialized).toContain("<redacted:sha256:");
  });

  test("CLI exits 0 on matching homes and 1 with JSON diff payload on tampered homes", () => {
    const leftHome = makeTempHome("cli-l");
    const rightHome = makeTempHome("cli-r");
    populateSyntheticHome(leftHome, { inputTokens: 200 });
    populateSyntheticHome(rightHome, { inputTokens: 200 });

    const scriptPath = repoPath("scripts", "home-compare.ts");
    const okRun = Bun.spawnSync([process.execPath, scriptPath, leftHome, rightHome, "--json"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(okRun.exitCode, okRun.stderr.toString()).toBe(0);
    const okJson = JSON.parse(okRun.stdout.toString()) as { ok: boolean; diffs: unknown[] };
    expect(okJson.ok).toBe(true);
    expect(okJson.diffs).toEqual([]);

    mkdirSync(join(rightHome, "nested"), { recursive: true });
    writeFileSync(join(rightHome, "nested", "extra-state.json"), '{"flag":true}\n', "utf8");
    const failRun = Bun.spawnSync([process.execPath, scriptPath, leftHome, rightHome, "--json"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(failRun.exitCode).toBe(1);
    const failJson = JSON.parse(failRun.stdout.toString()) as {
      ok: boolean;
      diffs: Array<{ section: string; file: string; kind: string }>;
    };
    expect(failJson.ok).toBe(false);
    expect(failJson.diffs).toContainEqual(
      expect.objectContaining({
        section: "state",
        file: "nested/extra-state.json",
        kind: "extra_file",
      }),
    );
  });

  test("redacts nested secret objects/arrays, normalizes full RuntimePortState, and detects numeric key order and duplicates", () => {
    const leftHome = makeTempHome("cgate-l");
    const rightHome = makeTempHome("cgate-r");
    populateSyntheticHome(leftHome);
    populateSyntheticHome(rightHome);

    // Real RuntimePortState fields + binary salt pass cleanly.
    writeFileSync(
      join(leftHome, "runtime-port.json"),
      JSON.stringify({
        engine: "ts",
        pid: 1001,
        port: 41001,
        hostname: "127.0.0.1",
        startTime: "2027-01-01T00:00:00.000Z",
        command: ["bun", "run", "src/cli/index.ts"],
        attestationSecret: "synth-attest-left-secret-value",
        servingGeneration: "gen-ts-01",
      }),
      "utf8",
    );
    writeFileSync(
      join(rightHome, "runtime-port.json"),
      JSON.stringify({
        engine: "rust",
        pid: 2002,
        port: 42002,
        hostname: "127.0.0.1",
        startTime: "2027-01-02T00:00:00.000Z",
        command: ["/opt/bin/ocx-host"],
        attestationSecret: "synth-attest-right-secret-value",
        servingGeneration: "gen-rust-02",
      }),
      "utf8",
    );
    writeFileSync(join(leftHome, "spend-ledger.salt"), Buffer.from([0xff, 0x00, 0xfe, 0xab]));
    writeFileSync(join(rightHome, "spend-ledger.salt"), Buffer.from([0x01, 0x80, 0x99, 0xcc]));
    expect(compareHomes(leftHome, rightHome).ok).toBe(true);

    // Nested provider object missing on right side must redact nested api_key, apiKey, and apiKeys array.
    const nestedSecret = "synth-nested-secret-never-leak-777";
    const arrSecret = "synth-array-secret-never-leak-888";
    writeFileSync(
      join(leftHome, "auth.json"),
      JSON.stringify({ extraAccount: { [CRED_FIELD]: nestedSecret, api_key: nestedSecret, apiKeys: [arrSecret] } }),
      "utf8",
    );
    writeFileSync(join(rightHome, "auth.json"), JSON.stringify({}), "utf8");
    const redactReport = compareHomes(leftHome, rightHome);
    expect(redactReport.ok).toBe(false);
    const redactText = JSON.stringify(redactReport);
    expect(redactText).not.toContain(nestedSecret);
    expect(redactText).not.toContain(arrSecret);
    expect(redactText).toContain("<redacted:sha256:");

    // Numeric key order mismatch ("429" vs "200") and duplicate key detection in config.json.
    const numLeft = makeTempHome("num-order-l");
    const numRight = makeTempHome("num-order-r");
    writeFileSync(join(numLeft, "config.json"), '{"codes":{"429":"retry","200":"ok"}}\n', "utf8");
    writeFileSync(join(numRight, "config.json"), '{"codes":{"200":"ok","429":"retry"}}\n', "utf8");
    const numOrderReport = compareHomes(numLeft, numRight);
    expect(numOrderReport.ok).toBe(false);
    expect(numOrderReport.diffs).toContainEqual(
      expect.objectContaining({ section: "config", path: "/codes", kind: "key_order_mismatch" }),
    );

    writeFileSync(join(numRight, "config.json"), '{"port":10100,"port":10101}\n', "utf8");
    const dupReport = compareHomes(numLeft, numRight);
    expect(dupReport.ok).toBe(false);
    expect(dupReport.diffs).toContainEqual(
      expect.objectContaining({ section: "config", kind: "parse_error" }),
    );

    // Directory at dedicated usage.jsonl and corrupt usage.* types fail closed cleanly without throwing.
    const dirLeft = makeTempHome("dir-usage-l");
    const dirRight = makeTempHome("dir-usage-r");
    populateSyntheticHome(dirLeft);
    mkdirSync(join(dirRight, "usage.jsonl"), { recursive: true });
    writeFileSync(join(dirRight, "config.json"), readFileSync(join(dirLeft, "config.json")));
    writeGenerationDb(dirRight, 3);
    const dirReport = compareHomes(dirLeft, dirRight);
    expect(dirReport.ok).toBe(false);
    expect(dirReport.diffs).toContainEqual(
      expect.objectContaining({ section: "usage", file: "usage.jsonl", kind: "file_type_mismatch" }),
    );

    const badUsageLeft = makeTempHome("bad-usage-l");
    const badUsageRight = makeTempHome("bad-usage-r");
    const badRow = JSON.stringify({
      timestamp: 1767225600123,
      provider: "openai",
      model: "gpt-5.4",
      status: 200,
      usage: { inputTokens: "not-a-number", outputTokens: 10 },
    });
    const goodRow = JSON.stringify({
      timestamp: 1767225600200,
      provider: "openai",
      model: "gpt-5.4",
      status: 200,
      usage: { inputTokens: 10, outputTokens: 5 },
    });
    writeFileSync(join(badUsageLeft, "usage.jsonl"), `${badRow}\n${goodRow}\n`, "utf8");
    writeFileSync(join(badUsageRight, "usage.jsonl"), `${badRow}\n${goodRow}\n`, "utf8");
    const badUsageReport = compareHomes(badUsageLeft, badUsageRight);
    expect(badUsageReport.ok).toBe(false);
    expect(badUsageReport.diffs.every((d) => d.kind === "usage_schema_error")).toBe(true);
    expect(badUsageReport.diffs.some((d) => d.kind === "usage_row_count_mismatch")).toBe(false);
  });
});
