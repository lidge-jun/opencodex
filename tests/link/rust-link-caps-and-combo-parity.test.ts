import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { createLinkAuthNegotiation } from "../../src/client/link-auth-negotiation";
import {
  clearComboTargetCooldowns,
  coolComboTarget,
  isComboTargetInCooldown,
} from "../../src/combos/failover";
import {
  advanceComboAfterFailure,
  clearComboSelectionState,
  noteComboSuccess,
  pickComboTarget,
} from "../../src/combos/resolve";
import { getCombo } from "../../src/combos/types";
import {
  linkCapabilityProof,
  linkConnectionProof,
  linkRelayProof,
  linkWebsocketStateProof,
} from "../../src/link/relay-auth";
import {
  signedLinkCapabilities,
  UNSUPPORTED_REQUIRED,
  validLinkOffer,
  verifiedLinkCapabilities,
} from "../../src/link/relay-capabilities";
import { admissionMayUseMeteredComboTargets } from "../../src/server/admission-model-scope";
import type { DataPlaneAdmission } from "../../src/server/auth-cors";
import type { OcxConfig } from "../../src/types";
import { repoPath } from "../helpers/repo-root";
import { rustToolchainEnv } from "../helpers/rust-toolchain-env";

const cargo = rustToolchainEnv("cargo");
const skipped = !process.env.CI && cargo.bin === null;

describe.skipIf(skipped)("Rust ocx-host link_caps & combo_engine parity against TypeScript", () => {
  let driverBin = "";

  const runBatch = (requests: readonly Record<string, unknown>[]): Array<Record<string, unknown>> => {
    const input = requests.map(item => JSON.stringify(item)).join("\n") + "\n";
    const result = Bun.spawnSync([driverBin], {
      stdin: Buffer.from(input, "utf8"),
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    const lines = result.stdout.toString().replace(/\r\n/g, "\n").split("\n");
    expect(lines.pop()).toBe("");
    return lines.map(line => JSON.parse(line) as Record<string, unknown>);
  };

  beforeAll(() => {
    expect(cargo.bin, cargo.describe()).not.toBeNull();
    const manifest = repoPath("native", "Cargo.toml");
    const build = Bun.spawnSync(
      [cargo.bin!, "build", "--locked", "--manifest-path", manifest, "-p", "ocx-host", "--example", "p16_parity_driver"],
      {
        env: { ...cargo.env, CARGO_INCREMENTAL: "0" },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 180_000,
      },
    );
    expect(build.exitCode, `${build.stderr.toString()}\n${cargo.describe()}`).toBe(0);
    const targetDir = process.env.CARGO_TARGET_DIR?.trim();
    const root = targetDir ? resolve(targetDir) : repoPath("native", "target");
    const suffix = process.platform === "win32" ? ".exe" : "";
    driverBin = join(root, "debug", "examples", `p16_parity_driver${suffix}`);
  }, 180_000);

  afterEach(() => {
    clearComboTargetCooldowns();
    clearComboSelectionState();
  });

  test("matches TS HMAC-SHA256 vectors, offer validation, capability signing, and duplicate header fallback", () => {
    const fingerprint = "aa".repeat(32);
    const nonce = "bb".repeat(32);
    const keyId = "key:22";
    const linkId = "lnk_cafecafecafecafe";
    const capsVector = "future/1;req,relay-auth/2";
    const identity = { fingerprint, keyId, linkId, nonce };
    const signedOk = signedLinkCapabilities(identity, ["link-request-zstd/1", "alpha;req"]);
    const capsRaw = signedOk["x-opencodex-link-caps"]!;
    const capsProof = signedOk["x-opencodex-link-caps-proof"]!;
    const okLines = ["x-opencodex-link-caps", capsRaw, "x-opencodex-link-caps-proof", capsProof];
    const supported = ["relay-auth/2", "link-request-zstd/1"];

    const offerCases = [
      null,
      "",
      "relay-auth/2",
      "relay-auth/3,relay-auth/2",
      Array.from({ length: 8 }, (_, i) => `relay-auth/${i + 1}`).join(","),
      Array.from({ length: 9 }, (_, i) => `relay-auth/${i + 1}`).join(","),
      "relay-auth/2,relay-auth/2",
      "relay-auth/0",
      "other/2",
    ];

    const outputs = runBatch([
      { op: "relay_proof", fingerprint, direction: "caller", keyId, linkId, nonce },
      { op: "relay_proof", fingerprint, direction: "listener", keyId, linkId, nonce },
      { op: "caps_proof", fingerprint, keyId, linkId, nonce, raw: capsVector },
      { op: "conn_proof", fingerprint, keyId, linkId, nonce, generation: "home:1" },
      { op: "ws_proof", fingerprint, keyId, linkId, nonce, state: "on" },
      { op: "sign_caps", fingerprint, keyId, linkId, nonce, features: ["link-request-zstd/1", "alpha;req"] },
      ...offerCases.map(raw => ({ op: "valid_offer", raw })),
      {
        op: "verify_caps",
        fingerprint,
        keyId,
        linkId,
        nonce,
        supported,
        headers: [["x-opencodex-link-caps", capsRaw], ["x-opencodex-link-caps-proof", capsProof]],
      },
      {
        op: "verify_caps",
        fingerprint,
        keyId,
        linkId,
        nonce,
        supported: [...supported, "alpha"],
        headers: [["x-opencodex-link-caps", capsRaw], ["x-opencodex-link-caps-proof", capsProof]],
      },
      {
        op: "verify_caps",
        fingerprint,
        keyId,
        linkId,
        nonce,
        supported: [...supported, "alpha"],
        headers: [
          ["x-opencodex-link-caps", capsRaw],
          ["X-OPENCODEX-LINK-CAPS", capsRaw],
          ["x-opencodex-link-caps-proof", capsProof],
        ],
      },
      { op: "verify_caps", fingerprint, keyId, linkId, nonce, supported, headers: [] },
    ]);

    expect(outputs[0]!.proof).toBe(linkRelayProof(fingerprint, "caller", keyId, linkId, nonce));
    expect(outputs[1]!.proof).toBe(linkRelayProof(fingerprint, "listener", keyId, linkId, nonce));
    expect(outputs[2]!.proof).toBe(linkCapabilityProof(fingerprint, keyId, linkId, nonce, capsVector));
    expect(outputs[2]!.proof).toBe("7fd6aeacee03891a314ba10278fb5fb726a3913c4599c69c16f00dbeeae7cd2b");
    expect(outputs[3]!.proof).toBe(linkConnectionProof(fingerprint, keyId, linkId, nonce, "home:1"));
    expect(outputs[4]!.proof).toBe(linkWebsocketStateProof(fingerprint, keyId, linkId, nonce, "on"));
    expect(outputs[5]).toEqual({ caps: capsRaw, proof: capsProof });

    for (let i = 0; i < offerCases.length; i += 1) {
      expect(outputs[6 + i]!.valid, `offer ${String(offerCases[i])}`).toBe(validLinkOffer(offerCases[i]!));
    }

    const verifyStart = 6 + offerCases.length;
    expect(verifiedLinkCapabilities(identity, okLines, supported)).toBe(UNSUPPORTED_REQUIRED);
    expect(outputs[verifyStart]).toEqual({ kind: "unsupported_required", capability: "alpha" });

    expect(verifiedLinkCapabilities(identity, okLines, [...supported, "alpha"])).toEqual([
      "alpha",
      "link-request-zstd/1",
      "relay-auth/2",
    ]);
    expect(outputs[verifyStart + 1]).toEqual({
      kind: "verified",
      caps: ["alpha", "link-request-zstd/1", "relay-auth/2"],
    });

    expect(
      verifiedLinkCapabilities(identity, [...okLines, "X-OPENCODEX-LINK-CAPS", capsRaw], [...supported, "alpha"]),
    ).toBeNull();
    expect(outputs[verifyStart + 2]).toEqual({ kind: "fallback", caps: null });

    expect(verifiedLinkCapabilities(identity, [], supported)).toEqual([]);
    expect(outputs[verifyStart + 3]).toEqual({ kind: "baseline_empty", caps: [] });
  });

  test("matches TS home v2 challenge reservation, probe exemption, and negotiation cache rules", () => {
    const fingerprint = "11".repeat(32);
    const keyId = "key:home";
    const linkId = "lnk_0123456789abcdef";
    const n1 = "22".repeat(32);
    const n2 = "33".repeat(32);
    const c1 = linkRelayProof(fingerprint, "caller", keyId, linkId, n1)!;
    const c2 = linkRelayProof(fingerprint, "caller", keyId, linkId, n2)!;
    const l1 = linkRelayProof(fingerprint, "listener", keyId, linkId, n1)!;
    const l2 = linkRelayProof(fingerprint, "listener", keyId, linkId, n2)!;
    const conn1 = linkConnectionProof(fingerprint, keyId, linkId, n1, "gen:1")!;
    const conn2 = linkConnectionProof(fingerprint, keyId, linkId, n2, "gen:1")!;
    const connSwap = linkConnectionProof(fingerprint, keyId, linkId, n2, "gen:2")!;
    const capsBoth = "relay-auth/2,relay-auth/3";
    const capsBoth1 = linkCapabilityProof(fingerprint, keyId, linkId, n1, capsBoth)!;
    const capsBoth2 = linkCapabilityProof(fingerprint, keyId, linkId, n2, capsBoth)!;
    const capsReq = "future/1;req,relay-auth/2";
    const capsReq2 = linkCapabilityProof(fingerprint, keyId, linkId, n2, capsReq)!;

    const [homeRes, negRes] = runBatch([
      {
        op: "home_challenge",
        ttlMs: 5000,
        maxReservations: 256,
        knownFingerprint: fingerprint,
        steps: [
          {
            kind: "challenge",
            params: [["version", "2"], ["key", keyId], ["link", linkId], ["nonce", n1], ["proof", c1]],
            headers: [["x-opencodex-link-probe", "1"], ["x-opencodex-link-offer", "relay-auth/2"]],
            peer: "127.0.0.1:50001",
            nowMs: 1000,
            homeFeatures: ["link-request-zstd/1"],
            generation: "gen:1",
          },
          {
            kind: "challenge",
            params: [["version", "2"], ["key", keyId], ["link", linkId], ["nonce", n2], ["proof", c2]],
            headers: [["x-opencodex-link-offer", "relay-auth/2"]],
            peer: "127.0.0.1:50002",
            nowMs: 1000,
            homeFeatures: ["link-request-zstd/1"],
            generation: "gen:1",
          },
          { kind: "consume", nonce: n1, peer: "127.0.0.1:50001", nowMs: 1500 },
          { kind: "consume", nonce: n2, peer: "127.0.0.1:50002", nowMs: 1500 },
          { kind: "consume", nonce: n2, peer: "127.0.0.1:50002", nowMs: 1600 },
        ],
      },
      {
        op: "negotiation_seq",
        supportedAuth: ["relay-auth/3", "relay-auth/2"],
        supportedFeatures: ["relay-auth/3", "relay-auth/2"],
        steps: [
          {
            linkId,
            keyId,
            fingerprint,
            nonce: n1,
            expectedListenerProof: l1,
            headers: [
              ["x-opencodex-link-proof", l1],
              ["x-opencodex-link-caps", capsBoth],
              ["x-opencodex-link-caps-proof", capsBoth1],
              ["x-opencodex-link-connection", "gen:1"],
              ["x-opencodex-link-connection-proof", conn1],
            ],
          },
          {
            linkId,
            keyId,
            fingerprint,
            nonce: n2,
            expectedListenerProof: l2,
            headers: [
              ["x-opencodex-link-proof", l2],
              ["x-opencodex-link-caps", capsBoth],
              ["x-opencodex-link-caps-proof", capsBoth2],
              ["x-opencodex-link-connection", "gen:1"],
              ["x-opencodex-link-connection-proof", conn2],
            ],
          },
          {
            linkId,
            keyId,
            fingerprint,
            nonce: n2,
            expectedListenerProof: l2,
            headers: [
              ["x-opencodex-link-proof", l2],
              ["x-opencodex-link-caps", capsBoth],
              ["x-opencodex-link-caps-proof", capsBoth2],
              ["x-opencodex-link-connection", "gen:2"],
              ["x-opencodex-link-connection-proof", connSwap],
            ],
          },
          {
            op: "begin",
            ticketId: "older",
            linkId,
            keyId,
          },
          {
            linkId,
            keyId,
            fingerprint,
            nonce: n2,
            expectedListenerProof: l2,
            headers: [
              ["x-opencodex-link-proof", l2],
              ["x-opencodex-link-caps", capsReq],
              ["x-opencodex-link-caps-proof", capsReq2],
            ],
          },
          {
            ticketId: "older",
            linkId,
            keyId,
            fingerprint,
            nonce: n2,
            expectedListenerProof: l2,
            headers: [
              ["x-opencodex-link-proof", l2],
              ["x-opencodex-link-caps", capsBoth],
              ["x-opencodex-link-caps-proof", capsBoth2],
              ["x-opencodex-link-connection", "gen:2"],
              ["x-opencodex-link-connection-proof", connSwap],
            ],
          },
        ],
      },
    ]);

    const homeSteps = homeRes!.results as Array<Record<string, unknown>>;
    expect(homeSteps[0]).toMatchObject({ status: 204, reserved: false, active: 0 });
    expect(homeSteps[1]).toMatchObject({ status: 204, reserved: true, active: 1 });
    expect(homeSteps[2]).toEqual({ consumed: false, active: 1 });
    expect(homeSteps[3]).toEqual({ consumed: true, active: 0 });
    expect(homeSteps[4]).toEqual({ consumed: false, active: 0 });

    const tsBook = createLinkAuthNegotiation(["relay-auth/3", "relay-auth/2"]);
    const tsStep1 = tsBook.begin(linkId, keyId)("gen:1", ["relay-auth/2", "relay-auth/3"]);
    const tsStep2 = tsBook.begin(linkId, keyId)("gen:1", ["relay-auth/2", "relay-auth/3"]);
    const tsStep3 = tsBook.begin(linkId, keyId)("gen:2", ["relay-auth/2", "relay-auth/3"]);
    const tsOlder = tsBook.begin(linkId, keyId);
    tsBook.begin(linkId, keyId)(undefined, UNSUPPORTED_REQUIRED);
    tsOlder("gen:2", ["relay-auth/2", "relay-auth/3"]);

    const negSteps = negRes!.results as Array<Record<string, unknown>>;
    expect([negSteps[0]!.selectedAuth, negSteps[1]!.selectedAuth, negSteps[2]!.selectedAuth]).toEqual([
      tsStep1,
      tsStep2,
      tsStep3,
    ]);
    expect(negSteps[4]).toMatchObject({
      ok: false,
      status: 503,
      code: "link_relay_auth_failed",
      unsupportedRequired: true,
      readinessReason: UNSUPPORTED_REQUIRED,
      refused: tsBook.refused(linkId, keyId),
    });
    expect(negSteps[5]).toMatchObject({
      ok: false,
      status: 503,
      unsupportedRequired: true,
      refused: tsBook.refused(linkId, keyId),
    });
  });

  test("matches TS metered-target policy, round-robin/failover selection, cooldowns, and sealed-turn protection", () => {
    const policyMatrix: Array<{
      config: Pick<OcxConfig, "apiKeys" | "hostname">;
      admission: DataPlaneAdmission | undefined;
      comboOptIn: boolean;
      rustReq: Record<string, unknown>;
    }> = [
      {
        config: { hostname: "127.0.0.1", apiKeys: [] },
        admission: { kind: "loopback" },
        comboOptIn: false,
        rustReq: { op: "metered_policy", admissionKind: "loopback", apiAuthRequired: false, comboAllowMetered: false },
      },
      {
        config: { hostname: "127.0.0.1", apiKeys: [] },
        admission: { kind: "loopback" },
        comboOptIn: true,
        rustReq: { op: "metered_policy", admissionKind: "loopback", apiAuthRequired: false, comboAllowMetered: true },
      },
      {
        config: {
          hostname: "127.0.0.1",
          apiKeys: [{ id: "k1", name: "k1", key: "ocx_data_1", createdAt: "2026-01-01", allowMeteredComboTargets: true }],
        },
        admission: { kind: "configured", keyId: "k1" },
        comboOptIn: false,
        rustReq: {
          op: "metered_policy",
          admissionKind: "configured",
          keyAllowMetered: true,
          apiAuthRequired: true,
          comboAllowMetered: false,
        },
      },
      {
        config: {
          hostname: "127.0.0.1",
          apiKeys: [{ id: "k1", name: "k1", key: "ocx_data_1", createdAt: "2026-01-01", allowMeteredComboTargets: false }],
        },
        admission: { kind: "configured", keyId: "k1" },
        comboOptIn: true,
        rustReq: {
          op: "metered_policy",
          admissionKind: "configured",
          keyAllowMetered: false,
          apiAuthRequired: true,
          comboAllowMetered: true,
        },
      },
    ];

    const config: OcxConfig = {
      hostname: "127.0.0.1",
      providers: {
        p1: { adapter: "openai-responses", baseUrl: "http://127.0.0.1:9001/v1", authMode: "key", apiKey: "k1" },
        p2: { adapter: "openai-responses", baseUrl: "http://127.0.0.1:9002/v1", authMode: "key", apiKey: "k2" },
      },
      combos: {
        rr: {
          strategy: "round-robin",
          stickyLimit: 2,
          targets: [
            { provider: "p1", model: "m1", weight: 2 },
            { provider: "p2", model: "m2", weight: 1 },
          ],
        },
        fo: {
          strategy: "failover",
          targets: [
            { provider: "p1", model: "m1" },
            { provider: "p2", model: "m2" },
          ],
        },
        lu: {
          strategy: "least-used",
          targets: [
            { provider: "p1", model: "m1" },
            { provider: "p2", model: "m2" },
          ],
        },
        pscope: {
          strategy: "failover",
          targets: [
            { provider: "p1", model: "m1" },
            { provider: "p1", model: "m2" },
            { provider: "p2", model: "m3" },
          ],
        },
      },
    } as unknown as OcxConfig;

    const rrCombo = getCombo(config, "rr")!;
    const tsRrPicks: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      const pick = pickComboTarget(config, "rr", { now: 1_000 })!;
      tsRrPicks.push(`${pick.target.provider}/${pick.target.model}`);
      noteComboSuccess("rr", rrCombo, pick.target);
    }

    const luCombo = getCombo(config, "lu")!;
    const tsLuFirst = pickComboTarget(config, "lu", { now: 1_000 })!;
    noteComboSuccess("lu", luCombo, tsLuFirst.target);
    const tsLuSecond = pickComboTarget(config, "lu", { now: 1_000 })!;

    const firstPs = pickComboTarget(config, "pscope", { now: 2_000 })!;
    const nextPs = advanceComboAfterFailure(config, firstPs, {
      now: 2_000,
      cooldownScope: "provider",
      retryAfter: "10",
      status: 402,
    })!;

    const firstFo = pickComboTarget(config, "fo", { now: 2_000 })!;
    const secondFo = advanceComboAfterFailure(config, firstFo, {
      now: 2_000,
      retryAfter: "10",
      status: 429,
    })!;
    expect(isComboTargetInCooldown("fo", firstFo.target, 11_999)).toBe(true);
    expect(isComboTargetInCooldown("fo", firstFo.target, 12_000)).toBe(false);
    coolComboTarget("fo", secondFo.target, { now: 2_000, status: 503 });

    const outputs = runBatch([
      ...policyMatrix.map(row => row.rustReq),
      {
        op: "combo_scenario",
        combo: {
          id: "rr",
          strategy: "round-robin",
          stickyLimit: 2,
          targets: [
            { provider: "p1", model: "m1", weight: 2 },
            { provider: "p2", model: "m2", weight: 1 },
          ],
        },
        metered: {},
        steps: [
          { kind: "pick", nowMs: 1000 }, { kind: "success" },
          { kind: "pick", nowMs: 1000 }, { kind: "success" },
          { kind: "pick", nowMs: 1000 }, { kind: "success" },
          { kind: "pick", nowMs: 1000 }, { kind: "success" },
          { kind: "pick", nowMs: 1000 }, { kind: "success" },
          { kind: "pick", nowMs: 1000 }, { kind: "success" },
        ],
      },
      {
        op: "combo_scenario",
        combo: {
          id: "fo",
          strategy: "failover",
          targets: [
            { provider: "p1", model: "m1" },
            { provider: "p2", model: "m2" },
          ],
        },
        metered: {},
        steps: [
          { kind: "pick", nowMs: 2000 },
          { kind: "failover", nowMs: 2000, seal: "committed_output", status: 503 },
          { kind: "failover", nowMs: 2000, retryAfter: "10", status: 429 },
          { kind: "pick", nowMs: 11999 },
          { kind: "pick", nowMs: 12000 },
        ],
      },
      {
        op: "combo_scenario",
        combo: {
          id: "lu",
          strategy: "least-used",
          targets: [
            { provider: "p1", model: "m1" },
            { provider: "p2", model: "m2" },
          ],
        },
        metered: {},
        steps: [
          { kind: "pick", nowMs: 1000 },
          { kind: "success" },
          { kind: "pick", nowMs: 1000 },
        ],
      },
      {
        op: "combo_scenario",
        combo: {
          id: "pscope",
          strategy: "failover",
          targets: [
            { provider: "p1", model: "m1" },
            { provider: "p1", model: "m2" },
            { provider: "p2", model: "m3" },
          ],
        },
        metered: {},
        steps: [
          { kind: "pick", nowMs: 2000 },
          { kind: "failover", nowMs: 2000, scope: "provider", retryAfter: "10", status: 402 },
        ],
      },
      {
        op: "combo_scenario",
        combo: {
          id: "lr-fallthrough",
          strategy: "failover",
          cooldownWaitPolicy: "before-last-resort",
          targets: [
            { provider: "p1", model: "m1" },
            { provider: "p2", model: "m2", lastResort: true },
          ],
        },
        metered: {},
        steps: [
          { kind: "pick", nowMs: 2000 },
          { kind: "failover", nowMs: 2000, retryAfter: "5", status: 503 },
        ],
      },
    ]);

    for (let i = 0; i < policyMatrix.length; i += 1) {
      const row = policyMatrix[i]!;
      expect(outputs[i]!.allowed).toBe(
        admissionMayUseMeteredComboTargets(row.config, row.admission, { allowMeteredTargets: row.comboOptIn }),
      );
    }

    const rrSteps = (outputs[policyMatrix.length]!.results as Array<Record<string, unknown>>)
      .filter(step => "picked" in step)
      .map(step => step.picked);
    expect(rrSteps).toEqual(tsRrPicks);

    const foSteps = outputs[policyMatrix.length + 1]!.results as Array<Record<string, unknown>>;
    expect(foSteps[0]!.picked).toBe(`${firstFo.target.provider}/${firstFo.target.model}`);
    expect(foSteps[1]).toEqual({ decision: "blocked_by_seal", reason: "CommittedOutput" });
    expect(foSteps[2]).toEqual({
      decision: "next",
      picked: `${secondFo.target.provider}/${secondFo.target.model}`,
      index: 1,
    });
    expect(foSteps[3]!.picked).toBe("p2/m2");
    expect(foSteps[4]!.picked).toBe("p1/m1");

    const luSteps = outputs[policyMatrix.length + 2]!.results as Array<Record<string, unknown>>;
    expect(luSteps[0]!.picked).toBe(`${tsLuFirst.target.provider}/${tsLuFirst.target.model}`);
    expect(luSteps[2]!.picked).toBe(`${tsLuSecond.target.provider}/${tsLuSecond.target.model}`);

    const psSteps = outputs[policyMatrix.length + 3]!.results as Array<Record<string, unknown>>;
    expect(psSteps[1]).toEqual({
      decision: "next",
      picked: `${nextPs.target.provider}/${nextPs.target.model}`,
      index: 2,
    });

    const lrSteps = outputs[policyMatrix.length + 4]!.results as Array<Record<string, unknown>>;
    expect(lrSteps[1]).toEqual({ decision: "next", picked: "p2/m2", index: 1 });
  });
});
