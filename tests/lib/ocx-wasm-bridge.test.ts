import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import {
  MAX_SAFE_JS_INTEGER,
  OCX_CORE_ABI_VERSION,
  admitCircuitRequest,
  classifyAntigravityUsageFailure,
  createDefaultCircuitConfig,
  createDefaultCircuitSnapshot,
  createOcxCoreFallbackBridge,
  loadOcxCoreBridge,
  parseStrictUtcMs,
  recordCircuitOutcome,
  restoreCircuitSnapshot,
  toPersistedCircuitSnapshot,
  type CircuitBreakerConfig,
  type CircuitBreakerSnapshot,
  type PoolAccount,
  type PoolSelectionRequest,
} from "../../src/lib/ocx-wasm-bridge";
import { nativeSetForBytes, nativeSetFixture } from "../helpers/native-set-fixture";
import { repoPath } from "../helpers/repo-root";
import { buildWasiTestModule } from "../helpers/wasi-test-module";

const NOW = 1_796_000_000_000;

function readFixture(name: string): string {
  return readFileSync(repoPath("native", "ocx-acp", "tests", "fixtures", name), "utf8");
}

function makeAccount(id: string, fiveHour: number, weekly: number): PoolAccount {
  return {
    id,
    quota: {
      provider: "antigravity",
      status: "ok",
      checkedAtMs: NOW - 1_000,
      groups: [
        {
          family: "gemini",
          name: "Gemini Models",
          buckets: [
            { id: "gemini-5h", window: "five_hour", remainingFraction: fiveHour, resetAtMs: NOW + 5_000 },
            { id: "gemini-weekly", window: "weekly", remainingFraction: weekly, resetAtMs: NOW + 70_000 },
          ],
        },
        {
          family: "claude_gpt",
          name: "Claude and GPT models",
          buckets: [{ id: "3p-5h", window: "five_hour", remainingFraction: 1.0 }],
        },
      ],
    },
  };
}

/** Load bytes that this build's manifest describes, so that only the module itself is under test. */
function loadListed(wasmBytes: Uint8Array, requireWasm = false) {
  return loadOcxCoreBridge({ wasmBytes, requireWasm, nativeSet: nativeSetForBytes(wasmBytes) });
}

describe("ocx-wasm-bridge: loader and WASI sandbox", () => {
  test("falls back deterministically to TypeScript parity when .wasm is omitted or missing", () => {
    const nativeSet = nativeSetFixture({ manifest: null }).source;
    const omitted = loadOcxCoreBridge({ nativeSet });
    expect(omitted.backend).toBe("ts-fallback");
    expect(omitted.abiVersion).toBe(OCX_CORE_ABI_VERSION);
    expect(omitted.fallbackReason).toBe("wasm_path_not_configured");

    const missing = loadOcxCoreBridge({ wasmPath: repoPath("native", "ocx-core-wasm", "nonexistent.wasm"), nativeSet });
    expect(missing.backend).toBe("ts-fallback");
    expect(missing.fallbackReason).toBe("wasm_artifact_missing");

    const corrupt = loadListed(new Uint8Array([1, 2, 3, 4]));
    expect(corrupt.backend).toBe("ts-fallback");
    expect(corrupt.fallbackReason).toBe("wasm_compile_failed");
  });

  test("requireWasm fails closed instead of silently falling back", () => {
    expect(() => loadOcxCoreBridge({ requireWasm: true, nativeSet: nativeSetFixture({ manifest: null }).source })).toThrow(/ocx-core-wasm required/);
    expect(() => loadListed(new Uint8Array([0, 0, 0, 0]), true)).toThrow(
      /wasm_compile_failed/,
    );
  });

  test("loads and invokes a real WASI _start .wasm module calling fd_read, random_get, and fd_write", () => {
    const okJson = JSON.stringify({
      ok: true,
      abiVersion: OCX_CORE_ABI_VERSION,
      data: { available: true, effectiveState: "closed" },
    });
    const wasmBytes = buildWasiTestModule({ responseJson: okJson });
    const bridge = loadListed(wasmBytes, true);
    expect(bridge.backend).toBe("wasm-wasi");
    expect(bridge.fallbackReason).toBeUndefined();
    expect(bridge.circuitPeek(undefined, undefined, NOW)).toEqual({
      ok: true,
      abiVersion: OCX_CORE_ABI_VERSION,
      data: { available: true, effectiveState: "closed" },
    });
  });

  test("WASI sandbox rejects OOB pointers, nonzero exit with ok:true, and contains post-load traps", () => {
    const okJson = JSON.stringify({ ok: true, abiVersion: OCX_CORE_ABI_VERSION, data: {} });

    // OOB fd_write returns EFAULT (guest traps on nonzero errno -> probe fails closed).
    const oobWrite = loadListed(buildWasiTestModule({ responseJson: okJson, oobWrite: true }));
    expect(oobWrite.backend).toBe("ts-fallback");
    expect(oobWrite.fallbackReason).toBe("wasm_abi_probe_failed");

    // OOB random_get returns EFAULT (guest traps -> probe fails closed).
    const oobRand = loadListed(buildWasiTestModule({ responseJson: okJson, oobRandom: true }));
    expect(oobRand.backend).toBe("ts-fallback");
    expect(oobRand.fallbackReason).toBe("wasm_abi_probe_failed");

    // Nonzero exit code 3 with ok:true stdout fails load probe AND returns wasm_nonzero_exit directly post-load.
    const badExit = loadListed(buildWasiTestModule({ responseJson: okJson, exitCode: 3 }));
    expect(badExit.backend).toBe("ts-fallback");
    expect(badExit.fallbackReason).toBe("wasm_abi_probe_failed");

    const exitLater = loadListed(buildWasiTestModule({ responseJson: okJson, exitCode: 3, nonzeroExitAfterReadByte: 0x5b }), true);
    const exited = JSON.parse(exitLater.dispatchRawJson("[]")) as { ok: boolean; error?: { code: string } };
    expect(exited.ok).toBe(false);
    expect(exited.error?.code).toBe("wasm_nonzero_exit");

    // Post-load guest trap returns structured wasm_trap envelope instead of throwing raw RuntimeError.
    // Probe payloads begin with '{' (0x7b); trap when input begins with '[' (0x5b).
    const trapLater = loadListed(buildWasiTestModule({ responseJson: okJson, trapAfterReadByte: 0x5b }), true);
    expect(trapLater.backend).toBe("wasm-wasi");
    const trapped = JSON.parse(trapLater.dispatchRawJson("[]")) as { ok: boolean; error?: { code: string } };
    expect(trapped.ok).toBe(false);
    expect(trapped.error?.code).toBe("wasm_trap");
  });
});

describe("ocx-wasm-bridge: circuit breaker state machine", () => {
  test("transitions Closed -> Open -> HalfOpen -> Closed with probe cap, generation fencing, and double-settlement guard", () => {
    const config: CircuitBreakerConfig = {
      failureThreshold: 2,
      successThreshold: 2,
      openTimeoutMs: 10_000,
      halfOpenMaxProbes: 1,
    };
    let snap: CircuitBreakerSnapshot = createDefaultCircuitSnapshot();

    const f1 = recordCircuitOutcome(snap, config, "failure", NOW, 1);
    expect(f1.data?.currentState).toBe("closed");
    expect(f1.data?.snapshot.consecutiveFailures).toBe(1);

    const sReset = recordCircuitOutcome(f1.data!.snapshot, config, "success", NOW + 1, 1);
    expect(sReset.data?.snapshot.consecutiveFailures).toBe(0);

    snap = recordCircuitOutcome(sReset.data!.snapshot, config, "failure", NOW + 10, 1).data!.snapshot;
    const tripped = recordCircuitOutcome(snap, config, "failure", NOW + 20, 1);
    expect(tripped.data?.transitioned).toBe(true);
    expect(tripped.data?.currentState).toBe("open");
    expect(tripped.data?.snapshot.generation).toBe(2);
    expect(tripped.data?.snapshot.openUntilMs).toBe(NOW + 10_020);
    snap = tripped.data!.snapshot;

    const backward = admitCircuitRequest(snap, config, NOW - 5_000);
    expect(backward.data?.allowed).toBe(false);
    expect(backward.data?.reason).toBe("open_cooldown");
    expect(backward.data?.retryAtMs).toBe(NOW + 10_020);

    const stale = recordCircuitOutcome(snap, config, "success", NOW + 50, 1);
    expect(stale.data?.stale).toBe(true);
    expect(stale.data?.snapshot).toEqual(snap);

    const p1 = admitCircuitRequest(snap, config, NOW + 10_020);
    expect(p1.data?.allowed).toBe(true);
    expect(p1.data?.probe).toBe(true);
    expect(p1.data?.generation).toBe(3);

    const blocked = admitCircuitRequest(p1.data!.snapshot, config, NOW + 10_021);
    expect(blocked.data?.allowed).toBe(false);
    expect(blocked.data?.reason).toBe("half_open_probe_limit");

    const cancelled = recordCircuitOutcome(p1.data!.snapshot, config, "probe_cancelled", NOW + 10_022, 3);
    expect(cancelled.data?.snapshot.halfOpenInFlight).toBe(0);

    const p2 = admitCircuitRequest(cancelled.data!.snapshot, config, NOW + 10_030);
    const h1 = recordCircuitOutcome(p2.data!.snapshot, config, "success", NOW + 10_040, 3);
    expect(h1.data?.currentState).toBe("half_open");
    // Double settlement when halfOpenInFlight === 0 is ignored as stale.
    const dup = recordCircuitOutcome(h1.data!.snapshot, config, "success", NOW + 10_045, 3);
    expect(dup.data?.stale).toBe(true);
    expect(dup.data?.snapshot).toEqual(h1.data!.snapshot);

    const p3 = admitCircuitRequest(h1.data!.snapshot, config, NOW + 10_050);
    const closed = recordCircuitOutcome(p3.data!.snapshot, config, "success", NOW + 10_060, 3);
    expect(closed.data?.transitioned).toBe(true);
    expect(closed.data?.currentState).toBe("closed");
    expect(closed.data?.snapshot.generation).toBe(4);
    expect(closed.data?.snapshot.openUntilMs).toBeUndefined();
  });

  test("single HalfOpen failure immediately re-opens and invalid configs are rejected", () => {
    const config: CircuitBreakerConfig = {
      ...createDefaultCircuitConfig(),
      failureThreshold: 1,
      openTimeoutMs: 5_000,
    };
    const opened = recordCircuitOutcome(undefined, config, "failure", NOW).data!.snapshot;
    const probe = admitCircuitRequest(opened, config, NOW + 5_000).data!;
    const reopened = recordCircuitOutcome(probe.snapshot, config, "failure", NOW + 5_010, probe.generation);
    expect(reopened.data?.transitioned).toBe(true);
    expect(reopened.data?.currentState).toBe("open");
    expect(reopened.data?.snapshot.openUntilMs).toBe(NOW + 10_010);

    expect(admitCircuitRequest(undefined, { failureThreshold: 0 }, NOW).error?.code).toBe("invalid_failure_threshold");
    expect(admitCircuitRequest(undefined, { successThreshold: 0 }, NOW).error?.code).toBe("invalid_success_threshold");
    expect(admitCircuitRequest(undefined, { openTimeoutMs: 0 }, NOW).error?.code).toBe("invalid_open_timeout_ms");
    expect(admitCircuitRequest(undefined, { halfOpenMaxProbes: 0 }, NOW).error?.code).toBe(
      "invalid_half_open_max_probes",
    );
    expect(admitCircuitRequest(undefined, undefined, MAX_SAFE_JS_INTEGER + 1).error?.code).toBe("unsafe_integer");
  });

  test("a stored snapshot never carries the probe count, and restoring frees the slot", () => {
    const config: CircuitBreakerConfig = {
      failureThreshold: 1, successThreshold: 2, openTimeoutMs: 5_000, halfOpenMaxProbes: 1,
    };
    const opened = recordCircuitOutcome(undefined, config, "failure", NOW).data!.snapshot;
    const probing = admitCircuitRequest(opened, config, NOW + 5_000).data!.snapshot;
    expect(probing.halfOpenInFlight).toBe(1);
    // Written verbatim, a probe that died with its process keeps the only slot forever.
    const verbatim = JSON.parse(JSON.stringify(probing)) as CircuitBreakerSnapshot;
    expect(admitCircuitRequest(verbatim, config, NOW + 86_400_000).data?.reason).toBe("half_open_probe_limit");

    const stored = JSON.parse(JSON.stringify(toPersistedCircuitSnapshot(probing))) as Record<string, unknown>;
    expect(stored).not.toHaveProperty("halfOpenInFlight");
    const expected = { ...probing, halfOpenInFlight: 0 };
    // A file an earlier build wrote with the count, or a newer build extended, restores the same.
    for (const file of [stored, { ...stored, halfOpenInFlight: 1 }, { ...stored, halfOpenInFlight: "x", fromTheFuture: [1] }]) {
      expect(restoreCircuitSnapshot(file)).toEqual({ ok: true, abiVersion: 1, data: expected });
    }
    expect(admitCircuitRequest(expected, config, NOW + 5_001).data?.reason).toBe("half_open_probe");

    for (const file of [undefined, null, [], "open", { state: "quarter_open" }, { generation: "2" }, { openUntilMs: -1 }]) {
      expect(restoreCircuitSnapshot(file).error?.code).toBe("invalid_json");
    }
    expect(restoreCircuitSnapshot({ generation: 0 }).error?.code).toBe("unsafe_integer");
  });
});

describe("ocx-wasm-bridge: quota, pool, protocol, and shared golden vectors", () => {
  const bridge = createOcxCoreFallbackBridge();

  test("parses official agy usage fixtures and enforces strict UTC parsing", () => {
    const usageJson = readFixture("agy_usage.json");
    const printUsage = readFixture("agy_print_usage.json");
    const modelTurn = readFixture("agy_print_model_turn.json");
    const signedOut = readFixture("agy_usage_signed_out.json");
    const notEligible = readFixture("agy_usage_not_eligible.json");

    const parsed1 = bridge.parseQuota(usageJson, "agy_usage_json");
    const parsed2 = bridge.parseQuota(printUsage, "agy_print_usage");
    expect(parsed1.ok).toBe(true);
    expect(parsed1.data).toEqual(parsed2.data);
    expect(parsed1.data?.groups).toHaveLength(2);
    expect(bridge.parseQuota(modelTurn, "agy_print_usage").error?.code).toBe("model_turn");

    expect(classifyAntigravityUsageFailure(signedOut, "")).toBe("needs_login");
    expect(classifyAntigravityUsageFailure(notEligible, "")).toBe("not_eligible");
    expect(classifyAntigravityUsageFailure("", "407 Proxy Authentication Required")).toBe("error");

    expect(parseStrictUtcMs("2000-02-29T00:00:00Z")).toBe(951_782_400_000);
    expect(parseStrictUtcMs("2026-12-31T23:59:59.9999Z")).toBe(1_798_761_599_999);
    expect(parseStrictUtcMs("1970-01-01T00:00:00Z")).toBeUndefined();
    expect(parseStrictUtcMs("2026-02-29T00:00:00Z")).toBeUndefined();
    expect(parseStrictUtcMs("2026-12-01T00:00:00+09:00")).toBeUndefined();
  });

  test("pool selector respects stored order, circuit_open skips, and 429 failover limits", () => {
    const openCircuit: CircuitBreakerSnapshot = {
      state: "open",
      consecutiveFailures: 5,
      halfOpenSuccesses: 0,
      halfOpenInFlight: 0,
      generation: 2,
      openedAtMs: NOW - 1_000,
      openUntilMs: NOW + 15_000,
      lastTransitionAtMs: NOW - 1_000,
    };

    const req: PoolSelectionRequest = {
      strategy: "least_used",
      nowMs: NOW,
      target: { family: "gemini" },
      accounts: [
        { ...makeAccount("\u{1F600}", 0.5, 0.5) },
        { ...makeAccount("\u{FF00}", 0.5, 0.5) },
        { ...makeAccount("a-open", 1.0, 1.0), circuit: openCircuit },
      ],
      maxFailovers: 1,
    };

    const sel = bridge.selectAccount(req);
    expect(sel.ok).toBe(true);
    expect(sel.data?.accountId).toBe("\u{1F600}");
    expect(sel.data?.skipped).toEqual([{ accountId: "a-open", reason: "circuit_open", retryAtMs: NOW + 15_000 }]);

    const fo1 = bridge.failOverAfter429(req, "\u{1F600}", NOW + 8_000);
    expect(fo1.data?.decision.accountId).toBe("\u{FF00}");

    const fo2 = bridge.failOverAfter429(fo1.data!.request, "\u{FF00}", NOW + 9_000);
    expect(fo2.data?.decision.accountId).toBeNull();
    expect(fo2.data?.decision.reason).toBe("failover_limit");
    expect(fo2.data?.decision.retryAtMs).toBe(NOW + 8_000);
  });

  test("TS fallback matches ocx-core-wasm on account refusals, informational groups, and expanded provider enums", () => {
    const exeName = process.platform === "win32" ? "ocx-core-wasm-wasi.exe" : "ocx-core-wasm-wasi";
    const rustBin = repoPath("native", "target", "debug", exeName);
    const hasRustBin = existsSync(rustBin);

    const assertMatches = (request: Record<string, unknown>, expected: Record<string, unknown>) => {
      const raw = JSON.stringify(request);
      const tsResp = JSON.parse(bridge.dispatchRawJson(raw)) as Record<string, unknown>;
      expect(tsResp).toEqual(expected);
      if (hasRustBin) {
        const proc = Bun.spawnSync([rustBin], {
          stdin: new TextEncoder().encode(raw),
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(proc.exitCode).toBe(0);
        const rustResp = JSON.parse(new TextDecoder().decode(proc.stdout)) as Record<string, unknown>;
        expect(rustResp).toEqual(tsResp);
      }
    };

    const refusedAndInfoAccounts: PoolAccount[] = [
      {
        id: "acct-refused",
        quota: {
          provider: "codex",
          status: "ok",
          source: "codex_rate_limits",
          checkedAtMs: NOW - 1_000,
          refused: { untilMs: NOW + 25_000 },
          groups: [
            {
              family: "claude_gpt",
              name: "Codex plan",
              buckets: [{ id: "primary", window: "five_hour", remainingFraction: 0.8, resetAtMs: NOW + 5_000 }],
            },
          ],
        },
      },
      {
        id: "acct-info",
        quota: {
          provider: "claude",
          status: "ok",
          source: "claude_get_usage",
          checkedAtMs: NOW - 1_000,
          groups: [
            {
              family: "claude_gpt",
              name: "Claude extra usage",
              informational: true,
              buckets: [{ id: "monthly_spend", window: "five_hour", remainingFraction: 0.0, resetAtMs: NOW + 90_000 }],
            },
            {
              family: "claude_gpt",
              name: "Claude plan",
              buckets: [{ id: "five_hour", window: "five_hour", remainingFraction: 0.6, resetAtMs: NOW + 5_000 }],
            },
          ],
        },
      },
    ];

    // 1. Active timed refusal skips acct-refused; informational 0.0 group does not block or shadow acct-info.
    assertMatches(
      {
        op: "select_account",
        payload: {
          strategy: "sticky_cache",
          nowMs: NOW,
          target: { family: "claude_gpt" },
          stickyAccountId: "acct-refused",
          accounts: refusedAndInfoAccounts,
        },
      },
      {
        ok: true,
        abiVersion: OCX_CORE_ABI_VERSION,
        data: {
          accountId: "acct-info",
          reason: "next_in_order",
          skipped: [{ accountId: "acct-refused", reason: "quota_exhausted", retryAtMs: NOW + 25_000 }],
        },
      },
    );

    // 2. Expired refusal becomes selectable again at its exact deadline.
    assertMatches(
      {
        op: "select_account",
        payload: {
          strategy: "sticky_cache",
          nowMs: NOW + 25_000,
          target: { family: "claude_gpt" },
          stickyAccountId: "acct-refused",
          accounts: refusedAndInfoAccounts,
        },
      },
      {
        ok: true,
        abiVersion: OCX_CORE_ABI_VERSION,
        data: {
          accountId: "acct-refused",
          reason: "sticky",
          skipped: [],
        },
      },
    );

    // 3. Indefinite refusal (no untilMs) omits retryAtMs; unsafe refusal timestamp is rejected.
    assertMatches(
      {
        op: "select_account",
        payload: {
          strategy: "least_used",
          nowMs: NOW,
          target: { family: "grok" },
          accounts: [
            {
              id: "grok-refused",
              quota: {
                provider: "grok",
                status: "ok",
                source: "grok_billing_credits",
                checkedAtMs: NOW,
                refused: {},
                groups: [{ family: "grok", name: "Grok credits", buckets: [{ id: "w", window: "weekly", remainingFraction: 0.9 }] }],
              },
            },
            {
              id: "grok-open",
              quota: {
                provider: "grok",
                status: "ok",
                source: "grok_billing_credits",
                checkedAtMs: NOW,
                groups: [{ family: "grok", name: "Grok credits", buckets: [{ id: "w", window: "weekly", remainingFraction: 0.4 }] }],
              },
            },
          ],
        },
      },
      {
        ok: true,
        abiVersion: OCX_CORE_ABI_VERSION,
        data: {
          accountId: "grok-open",
          reason: "least_used",
          skipped: [{ accountId: "grok-refused", reason: "quota_exhausted" }],
        },
      },
    );

    // 4. Expanded muse family + muse_usage_read source + unsafe refusal deadline error.
    assertMatches(
      {
        op: "select_account",
        payload: {
          strategy: "least_used",
          nowMs: NOW,
          target: { family: "muse" },
          accounts: [
            {
              id: "muse-a",
              quota: {
                provider: "muse",
                status: "ok",
                source: "muse_usage_read",
                checkedAtMs: NOW,
                groups: [{ family: "muse", name: "Muse subscription", buckets: [{ id: "w", window: "five_hour", remainingFraction: 0.2 }] }],
              },
            },
            {
              id: "muse-b",
              quota: {
                provider: "muse",
                status: "ok",
                source: "muse_usage_read",
                checkedAtMs: NOW,
                groups: [{ family: "muse", name: "Muse subscription", buckets: [{ id: "w", window: "five_hour", remainingFraction: 0.7 }] }],
              },
            },
          ],
        },
      },
      {
        ok: true,
        abiVersion: OCX_CORE_ABI_VERSION,
        data: {
          accountId: "muse-b",
          reason: "least_used",
          skipped: [],
        },
      },
    );

    assertMatches(
      {
        op: "select_account",
        payload: {
          nowMs: NOW,
          target: { family: "claude_gpt" },
          accounts: [
            {
              id: "bad-refusal",
              quota: {
                provider: "codex",
                status: "ok",
                checkedAtMs: NOW,
                refused: { untilMs: MAX_SAFE_JS_INTEGER + 1 },
                groups: [],
              },
            },
          ],
        },
      },
      {
        ok: false,
        abiVersion: OCX_CORE_ABI_VERSION,
        error: { code: "unsafe_integer", message: "timestamp exceeds JavaScript MAX_SAFE_INTEGER" },
      },
    );

    // 5. Non-Agy QuotaSource is rejected as not_usage by parse_quota in both TS and Rust.
    for (const source of ["claude_get_usage", "codex_rate_limits", "grok_billing_credits", "muse_usage_read"] as const) {
      assertMatches(
        { op: "parse_quota", payload: { stdout: readFixture("agy_usage.json"), source } },
        {
          ok: false,
          abiVersion: OCX_CORE_ABI_VERSION,
          error: { code: "not_usage", message: "output is not a valid usage JSON response" },
        },
      );
    }
  });

  test("default chunk cap stays independent of maxBufferedBytes (300 control events hold)", () => {
    const events = Array.from({ length: 300 }, () => ({
      event: "response.heartbeat",
      data: "{\"type\":\"response.heartbeat\"}",
      rawBytes: 10,
    }));
    const res = bridge.evaluateTurn({ maxBufferedBytes: 100_000, events });
    expect(res.ok).toBe(true);
    expect(res.data?.outputCommitted).toBe(false);
    expect(res.data?.canReplay).toBe(true);
    expect(res.data?.decisions).toHaveLength(300);
    expect(res.data?.decisions.every(d => d.kind === "hold")).toBe(true);
  });

  test("raw requests the Rust parser refuses are refused here too", () => {
    const lines = readFileSync(repoPath("native", "ocx-core-wasm", "tests", "fixtures", "raw_abi_requests.tsv"), "utf8").trimEnd().split("\n");
    expect(lines.length).toBeGreaterThanOrEqual(15);
    for (const line of lines) {
      const [expected, request] = line.split("\t") as [string, string];
      const response = JSON.parse(bridge.dispatchRawJson(request)) as { ok: boolean; error?: { code: string } };
      expect(response.ok ? "ok" : response.error?.code, request).toBe(expected);
    }
  });

  test("shared golden parity vectors pass unconditionally in TS and match compiled Rust binary when present", () => {
    const vectorsPath = repoPath("native", "ocx-e2e", "vectors", "wasm", "golden_parity_vectors.json");
    const vectors = JSON.parse(readFileSync(vectorsPath, "utf8")) as Array<{
      name: string;
      request: Record<string, unknown>;
      expected?: Record<string, unknown>;
      expectedErrorCode?: string;
    }>;
    expect(vectors.length).toBeGreaterThanOrEqual(20);

    const exeName = process.platform === "win32" ? "ocx-core-wasm-wasi.exe" : "ocx-core-wasm-wasi";
    const rustBin = repoPath("native", "target", "debug", exeName);
    const hasRustBin = existsSync(rustBin);

    for (const vec of vectors) {
      const inputJson = JSON.stringify(vec.request);
      const tsParsed = JSON.parse(bridge.dispatchRawJson(inputJson)) as {
        ok: boolean;
        abiVersion: number;
        error?: { code: string };
      };
      if (vec.expected !== undefined) {
        expect(tsParsed).toEqual(vec.expected as typeof tsParsed);
      } else {
        expect(tsParsed.ok).toBe(false);
        expect(tsParsed.abiVersion).toBe(OCX_CORE_ABI_VERSION);
        expect(tsParsed.error?.code).toBe(vec.expectedErrorCode);
      }

      if (hasRustBin) {
        const proc = Bun.spawnSync([rustBin], {
          stdin: new TextEncoder().encode(inputJson),
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(proc.exitCode).toBe(0);
        const rustParsed = JSON.parse(new TextDecoder().decode(proc.stdout)) as {
          ok: boolean;
          abiVersion: number;
          error?: { code: string };
        };
        if (vec.expected !== undefined) {
          expect(tsParsed).toEqual(rustParsed);
        } else {
          expect(tsParsed.ok).toBe(rustParsed.ok);
          expect(tsParsed.abiVersion).toBe(rustParsed.abiVersion);
          expect(tsParsed.error?.code).toBe(rustParsed.error?.code);
        }
      }
    }
  });
});
