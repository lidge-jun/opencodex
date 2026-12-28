import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  OCX_CORE_WASM_PATH_ENV,
  OCX_WASM_BRAIN_ENV,
  OCX_WASM_BRAIN_REQUIRE_ENV,
  deriveAccountCircuitStateWithBrain,
  getOcxCoreBrain,
  getOcxCoreBrainDiagnostics,
  inspectBodyReplayVetoWithBrain,
  resetOcxCoreBrainForTests,
  warmOcxCoreBrain,
} from "../../src/lib/ocx-core-brain";
import { OCX_CORE_ABI_VERSION } from "../../src/lib/ocx-wasm-bridge";
import { createReplayVetoScanner } from "../../src/lib/turn-replay-receipt";
import { deriveAccountCircuitState } from "../../src/providers/account-pool/unified-pool-contract";
import type { ManagementContext } from "../../src/server/management/context";
import { handleSystemRoutes } from "../../src/server/management/system-routes";
import type { OcxConfig } from "../../src/types";
import { repoPath } from "../helpers/repo-root";

const savedEnv = {
  brain: process.env[OCX_WASM_BRAIN_ENV],
  path: process.env[OCX_CORE_WASM_PATH_ENV],
  require: process.env[OCX_WASM_BRAIN_REQUIRE_ENV],
};

function restoreEnv(): void {
  if (savedEnv.brain === undefined) delete process.env[OCX_WASM_BRAIN_ENV];
  else process.env[OCX_WASM_BRAIN_ENV] = savedEnv.brain;
  if (savedEnv.path === undefined) delete process.env[OCX_CORE_WASM_PATH_ENV];
  else process.env[OCX_CORE_WASM_PATH_ENV] = savedEnv.path;
  if (savedEnv.require === undefined) delete process.env[OCX_WASM_BRAIN_REQUIRE_ENV];
  else process.env[OCX_WASM_BRAIN_REQUIRE_ENV] = savedEnv.require;
  resetOcxCoreBrainForTests();
}

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...listTsFiles(full));
    else if (entry.endsWith(".ts") && !entry.endsWith(".d.ts")) out.push(resolve(full));
  }
  return out;
}

const SPECIFIER_RE = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["'](\.[^"']+)["']|import\(\s*["'](\.[^"']+)["']\s*\)/g;

function collectReachableModules(entrypoints: string[]): Set<string> {
  const visited = new Set<string>();
  const queue = entrypoints.map(p => resolve(p));
  while (queue.length > 0) {
    const current = queue.pop()!;
    if (visited.has(current) || !existsSync(current)) continue;
    visited.add(current);
    const source = readFileSync(current, "utf8");
    for (const match of source.matchAll(SPECIFIER_RE)) {
      const spec = match[1] ?? match[2];
      if (!spec) continue;
      const base = resolve(dirname(current), spec);
      const candidates = [base, `${base}.ts`, join(base, "index.ts")];
      const resolved = candidates.find(candidate => existsSync(candidate) && statSync(candidate).isFile());
      if (resolved && !visited.has(resolved)) queue.push(resolved);
    }
  }
  return visited;
}

describe("ocx-core-brain live WASM bridge wiring (D14)", () => {
  afterEach(restoreEnv);

  test("defaults to zero-I/O ts-fallback when OCX_WASM_BRAIN is unset", () => {
    delete process.env[OCX_WASM_BRAIN_ENV];
    delete process.env[OCX_CORE_WASM_PATH_ENV];
    resetOcxCoreBrainForTests();

    const diag = getOcxCoreBrainDiagnostics();
    expect(diag).toEqual({
      backend: "ts-fallback",
      abiVersion: OCX_CORE_ABI_VERSION,
      wasmEnabled: false,
      fallbackReason: "wasm_disabled",
    });

    const warmed = warmOcxCoreBrain();
    expect(warmed).toEqual(diag);
    expect(getOcxCoreBrain().backend).toBe("ts-fallback");
  });

  test("falls back deterministically when OCX_WASM_BRAIN=1 and .wasm artifact is absent", () => {
    process.env[OCX_WASM_BRAIN_ENV] = "1";
    process.env[OCX_CORE_WASM_PATH_ENV] = "/nonexistent/path/ocx-core-wasm-wasi.wasm";
    delete process.env[OCX_WASM_BRAIN_REQUIRE_ENV];
    resetOcxCoreBrainForTests();

    const diag = warmOcxCoreBrain();
    expect(diag.backend).toBe("ts-fallback");
    expect(diag.abiVersion).toBe(OCX_CORE_ABI_VERSION);
    expect(diag.wasmEnabled).toBe(true);
    expect(diag.fallbackReason).toBe("wasm_artifact_missing");
    // Scalar diagnostics must never leak configured filesystem paths
    expect(JSON.stringify(diag)).not.toContain("/nonexistent/path");
  });

  test("the wasm-core kill switch keeps the TypeScript core, also when WASM is required, until the next start", () => {
    const savedFeatures = process.env.OCX_DISABLE_FEATURES;
    try {
      process.env[OCX_WASM_BRAIN_ENV] = "1";
      process.env[OCX_WASM_BRAIN_REQUIRE_ENV] = "1";
      process.env[OCX_CORE_WASM_PATH_ENV] = "/nonexistent/path/ocx-core-wasm-wasi.wasm";
      resetOcxCoreBrainForTests();
      // Control: without the switch this start does reach for the artifact, and requiring it fails.
      expect(() => getOcxCoreBrain()).toThrow();
      // The answer was fixed at that start, so a later edit waits for the next one.
      process.env.OCX_DISABLE_FEATURES = "wasm-core";
      expect(() => getOcxCoreBrain()).toThrow();
      resetOcxCoreBrainForTests();
      expect(warmOcxCoreBrain()).toEqual({ backend: "ts-fallback", abiVersion: OCX_CORE_ABI_VERSION, wasmEnabled: false, fallbackReason: "feature_disabled" });
      // The TypeScript copy still decides, so the switch does not open the replay veto.
      expect(inspectBodyReplayVetoWithBrain(JSON.stringify({ error: { message: "failed", retryable: false } }))).toBe(true);
      expect(inspectBodyReplayVetoWithBrain(JSON.stringify({ id: "resp_1", status: "completed" }))).toBe(false);
      delete process.env.OCX_DISABLE_FEATURES;
      expect(getOcxCoreBrain().backend).toBe("ts-fallback");
    } finally {
      if (savedFeatures === undefined) delete process.env.OCX_DISABLE_FEATURES; else process.env.OCX_DISABLE_FEATURES = savedFeatures;
    }
  });

  test("GET /api/system/health exposes scalar-only coreBrain status", async () => {
    process.env[OCX_WASM_BRAIN_ENV] = "1";
    process.env[OCX_CORE_WASM_PATH_ENV] = "/secret/local/path/missing.wasm";
    resetOcxCoreBrainForTests();

    const req = new Request("http://127.0.0.1:10100/api/system/health");
    const ctx: ManagementContext = {
      req,
      url: new URL(req.url),
      config: { port: 10100, providers: {} } as unknown as OcxConfig,
      deps: {},
      version: "test",
      principal: "admin-token",
      trustedLoopbackIngress: true,
      guiSessionIssuance: null,
      convergeCodexCatalog: async () => ({ status: "skipped", reason: "not-requested", retryable: false }),
      syncClaudeAgentDefsBestEffort: async () => {},
    };
    const res = await handleSystemRoutes(ctx);
    expect(res?.status).toBe(200);
    const body = await res!.json() as { coreBrain: Record<string, unknown> };
    expect(body.coreBrain).toEqual({
      backend: "ts-fallback",
      abiVersion: OCX_CORE_ABI_VERSION,
      wasmEnabled: true,
      fallbackReason: "wasm_artifact_missing",
    });
    expect(JSON.stringify(body)).not.toContain("/secret/local/path");
  });

  test("preserves 100% parity for circuit-breaker and replay-veto decisions when OCX_WASM_BRAIN=1", () => {
    const now = 1_800_000_000_000;
    const cases = [
      { cooldownUntilMs: now + 30_000, softAvoidUntilMs: null, now, expected: "open" as const },
      { cooldownUntilMs: now - 1_000, softAvoidUntilMs: now + 10_000, now, expected: "half-open" as const },
      { cooldownUntilMs: now - 1_000, softAvoidUntilMs: null, now, expected: "closed" as const },
      { cooldownUntilMs: null, softAvoidUntilMs: now + 5_000, now, expected: "half-open" as const },
      { cooldownUntilMs: null, softAvoidUntilMs: null, now, expected: "closed" as const },
    ];

    for (const c of cases) {
      delete process.env[OCX_WASM_BRAIN_ENV];
      resetOcxCoreBrainForTests();
      const baseline = deriveAccountCircuitState(c);

      process.env[OCX_WASM_BRAIN_ENV] = "1";
      resetOcxCoreBrainForTests();
      const withBrain = deriveAccountCircuitState(c);
      const direct = deriveAccountCircuitStateWithBrain(c);

      expect(baseline).toBe(c.expected);
      expect(withBrain).toBe(baseline);
      expect(direct).toBe(baseline);
    }

    // Replay veto parity
    process.env[OCX_WASM_BRAIN_ENV] = "1";
    resetOcxCoreBrainForTests();
    const vetoPayload = JSON.stringify({ error: { message: "failed", retryable: false } });
    const normalPayload = JSON.stringify({ id: "resp_1", status: "completed" });
    expect(inspectBodyReplayVetoWithBrain(vetoPayload)).toBe(true);
    expect(inspectBodyReplayVetoWithBrain(normalPayload)).toBe(false);

    let vetoed = false;
    const scanner = createReplayVetoScanner(() => { vetoed = true; });
    scanner.push(new TextEncoder().encode(`data: ${vetoPayload}\n\n`));
    scanner.end();
    expect(vetoed).toBe(true);

    // P1-2: OCX_WASM_BRAIN_REQUIRE=1 without .wasm must fail loud in warmOcxCoreBrain,
    // while replay-veto scanning and circuit derivation still fail safe to native parity
    // (never failing open on retryable:false) and health returns scalar diagnostics.
    process.env[OCX_WASM_BRAIN_ENV] = "1";
    process.env[OCX_WASM_BRAIN_REQUIRE_ENV] = "1";
    process.env[OCX_CORE_WASM_PATH_ENV] = "/nonexistent/required.wasm";
    resetOcxCoreBrainForTests();

    expect(() => warmOcxCoreBrain()).toThrow(/required/);
    expect(getOcxCoreBrainDiagnostics()).toEqual({
      backend: "ts-fallback",
      abiVersion: OCX_CORE_ABI_VERSION,
      wasmEnabled: true,
      fallbackReason: "wasm_required_unavailable",
    });
    expect(deriveAccountCircuitState({ cooldownUntilMs: now + 0.4, now })).toBe("open");
    expect(deriveAccountCircuitState({ cooldownUntilMs: Number.MAX_SAFE_INTEGER + 10_000, now })).toBe("open");

    let requiredModeVetoed = false;
    const requiredScanner = createReplayVetoScanner(() => { requiredModeVetoed = true; });
    requiredScanner.push(new TextEncoder().encode(`data: ${vetoPayload}\n\n`));
    requiredScanner.end();
    expect(requiredModeVetoed).toBe(true);
  });

  test("every Phase 2 & 3 foundation module is reachable from production entrypoints", () => {
    const reachable = collectReachableModules([
      repoPath("src/cli/index.ts"),
      repoPath("src/server/index.ts"),
    ]);

    const requiredFiles = [
      ...listTsFiles(repoPath("src/adapters/codex-app-server")),
      ...listTsFiles(repoPath("src/adapters/grok-acp")),
      ...listTsFiles(repoPath("src/adapters/acp-core")),
      resolve(repoPath("src/providers/grok-legacy-oauth.ts")),
      resolve(repoPath("src/lib/ocx-wasm-bridge.ts")),
      resolve(repoPath("src/lib/ocx-core-brain.ts")),
    ];

    const unreachable = requiredFiles.filter(file => !reachable.has(file));
    expect(unreachable).toEqual([]);
  });
});
