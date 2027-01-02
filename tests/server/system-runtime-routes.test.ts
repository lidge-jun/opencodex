import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDefaultConfig } from "../../src/config";
import {
  createLocalAttestationProof,
  LOCAL_ATTESTATION_CHALLENGE_HEADER,
  LOCAL_ATTESTATION_PROOF_HEADER,
} from "../../src/lib/local-management-attestation";
import {
  createLocalManagementReadCapability,
  LOCAL_MANAGEMENT_CAPABILITY_EXPIRES_AT_HEADER,
  LOCAL_MANAGEMENT_CAPABILITY_HEADER,
  LOCAL_MANAGEMENT_EXPECTED_PID_HEADER,
  LOCAL_MANAGEMENT_NONCE_HEADER,
  LOCAL_MANAGEMENT_READ_PATHS,
  verifyLocalManagementReadCapability,
} from "../../src/lib/local-management-capability";
import { OCX_WASM_BRAIN_ENV, resetOcxCoreBrainForTests } from "../../src/lib/ocx-core-brain";
import { handleManagementAPI, type ManagementApiDeps } from "../../src/server/management-api";
import { SYSTEM_RUNTIME_SCHEMA } from "../../src/server/management/runtime-routes";
import type { OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath, repoRoot } from "../helpers/repo-root";
import { spawnTestChild } from "../helpers/spawn-test-child";

const RUNTIME_URL = "http://127.0.0.1:10100/api/system/runtime";
const CLI_PATH = repoPath("src/cli/index.ts");
const tempHomes: string[] = [];

function makeTempHome(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempHomes.push(dir);
  return dir;
}

const PLANTED_PREFIX = ["sk", "plantedProvider", "999999"].join("-");

function syntheticPath(user: string, ...parts: string[]): string {
  return ["", "Users", user, ...parts].join("/");
}

function syntheticHomePath(user: string, ...parts: string[]): string {
  return ["", "home", user, ...parts].join("/");
}

function syntheticWinPath(user: string, ...parts: string[]): string {
  return ["C:", "Users", user, ...parts].join("\\");
}

function makeConfig(overrides: Partial<OcxConfig> = {}): OcxConfig {
  return {
    ...getDefaultConfig(),
    port: 10100,
    hostname: "127.0.0.1",
    providers: {
      openai: {
        adapter: "openai-chat",
        baseUrl: "https://api.example.test/v1",
        apiKey: PLANTED_PREFIX,
        defaultModel: "gpt-test",
      },
    },
    ...overrides,
  } as OcxConfig;
}

function makeRequest(headers: Record<string, string> = {}, method = "GET"): Request {
  return new Request(RUNTIME_URL, {
    method,
    headers: { Host: "127.0.0.1:10100", ...headers },
  });
}

async function withEnv<T>(patch: Record<string, string | undefined>, work: () => Promise<T>): Promise<T> {
  const prior = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(patch)) {
    prior.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await work();
  } finally {
    for (const [key, value] of prior) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

afterEach(() => {
  resetOcxCoreBrainForTests();
  while (tempHomes.length > 0) {
    removeTreeWithRetry(tempHomes.pop()!);
  }
});

describe("GET /api/system/runtime", () => {
  test("is strictly read-only, triggers no WASM probes, and reports unknown values honestly", async () => {
    const home = makeTempHome("ocx-sys-runtime-ro-");
    const brokenConfig = `{ invalid json ${["sk", "brokenConfig", "123456"].join("-")}`;
    writeFileSync(join(home, "config.json"), brokenConfig, "utf8");
    const beforeFiles = readdirSync(home).sort();

    await withEnv({ OPENCODEX_HOME: home, [OCX_WASM_BRAIN_ENV]: "1" }, async () => {
      const response = await handleManagementAPI(
        makeRequest(),
        new URL(RUNTIME_URL),
        makeConfig(),
        {},
        "admin-token",
        undefined,
        { trustedLoopback: true },
      );
      expect(response?.status).toBe(200);
      expect(response?.headers.get("cache-control")).toBe("no-store");
      const body = await response!.json() as Record<string, unknown>;
      expect(body.schema).toBe(SYSTEM_RUNTIME_SCHEMA);
      expect(body.schemaVersion).toBe(1);
      expect(body.scope).toBe("local");
      expect(body.source).toBe("proxy");
      expect(body.partial).toBe(false);
      expect(body.engine).toMatchObject({
        status: "ok",
        active: { engine: "ts" },
        selection: { status: "unavailable", requested: null, engine: null, blockers: [] },
      });
      expect(body.wasm).toMatchObject({
        status: "ok",
        enabled: true,
        loaded: false,
        backend: "unknown",
        fallbackReason: "not_loaded",
      });
      expect(body.helpers).toMatchObject({
        status: "ok",
        ownedProcesses: { status: "untracked", blocked: null, total: null, acpCount: null },
        remoteLink: { status: "ok", listenerState: "unknown", connectedCount: null },
      });
      expect(body.storage).toMatchObject({
        status: "ok",
        manifestStatus: "missing",
        recordedStoreCount: null,
      });
      expect(body.update).toMatchObject({
        status: "ok",
        job: { status: "idle", targetVersion: null, updatedAt: null },
        rollback: { journalStatus: "absent", phase: null, eligible: false },
      });
    });

    expect(readdirSync(home).sort()).toEqual(beforeFiles);
    expect(readFileSync(join(home, "config.json"), "utf8")).toBe(brokenConfig);

    for (const method of ["POST", "PUT", "DELETE"]) {
      const response = await handleManagementAPI(
        makeRequest({}, method),
        new URL(RUNTIME_URL),
        makeConfig(),
        {},
        "admin-token",
        undefined,
        { trustedLoopback: true },
      );
      expect(response).toBeNull();
    }
  });

  test("aggregates engine blockers, WASM manifest, helpers, storage formats, and rollback state", async () => {
    const home = makeTempHome("ocx-sys-runtime-full-");
    writeFileSync(join(home, "config.json"), JSON.stringify({ engine: "rust", port: 10100, providers: {} }), "utf8");
    const deps: ManagementApiDeps = {
      now: () => Date.parse("2027-01-02T12:00:00.000Z"),
      runtimeStatusCollectors: {
        readNativeManifest: () => ({
          ok: true,
          manifest: {
            schemaVersion: 1,
            version: "2.100.0",
            commit: "a".repeat(40),
            artifacts: [{ id: "core-wasm", path: "native/ocx_core.wasm", size: 1024, sha256: "b".repeat(64), abi: 1, need: "required" }],
          },
        }),
        readOwnedProcesses: () => ({
          tracked: true,
          blocked: false,
          total: 3,
          acpCount: 2,
          sshCount: 1,
          cliCount: 0,
          unconfirmedCount: 0,
        }),
        readLinkStore: () => ({
          version: 1,
          listenerPort: 10101,
          links: [
            { id: "lnk_1111111111111111", alias: "alpha-host", direction: "hub-initiated", hostKeyFingerprint: "SHA256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", tunnelPort: 11001, apiKeyId: "k1", createdAt: "2027-01-02T00:00:00.000Z", childKind: "ephemeral" },
            { id: "lnk_2222222222222222", alias: "beta-host", direction: "hub-initiated", hostKeyFingerprint: "SHA256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", tunnelPort: 11002, apiKeyId: "k2", createdAt: "2027-01-02T00:00:00.000Z", childKind: "full" },
          ],
        }),
        readLinkListenerState: () => "listening",
        readLinkSupervisorStates: () => [
          { linkId: "lnk_1111111111111111", direction: "hub-initiated", state: { kind: "connected", since: 1000 }, pid: 1234 },
          { linkId: "lnk_2222222222222222", direction: "hub-initiated", state: { kind: "reconnecting", since: 1000, retryAt: 2000 }, pid: null },
        ],
        readStateManifest: () => ({
          kind: "ready",
          text: "{}",
          manifest: {
            schema: 1,
            homeId: "11111111-2222-4333-8444-555555555555",
            writtenBy: { version: "2.100.0", engine: "ts" },
            stores: { config: { format: 2 }, auth: { format: 1 } },
          },
        }),
        readUpdateJob: () => ({
          id: "job-1",
          status: "succeeded",
          startedAt: "2027-01-02T11:00:00.000Z",
          updatedAt: "2027-01-02T11:05:00.000Z",
          currentVersion: "2.99.0",
          latestVersion: "2.100.0",
          channel: "latest",
          installer: "npm",
          restart: true,
          command: "npm install -g @bitkyc08/opencodex",
          releaseNotesUrl: "https://example.invalid/notes",
          log: [syntheticPath("alice", "secret")],
        }),
        readActivationJournal: () => ({
          status: "known",
          raw: new Uint8Array(),
          value: {
            schema: 1,
            kind: "update",
            attempt: "11111111-2222-4333-8444-555555555555",
            revision: 3,
            phase: "probation",
            from: { root: syntheticPath("alice", "old"), version: "2.99.0", identity: "1:2:3" },
            to: { root: syntheticPath("alice", "new"), version: "2.100.0", identity: "1:4:5" },
          },
        }),
      },
    };

    await withEnv({ OPENCODEX_HOME: home }, async () => {
      const response = await handleManagementAPI(
        makeRequest(),
        new URL(RUNTIME_URL),
        makeConfig(),
        deps,
        "admin-token",
        undefined,
        { trustedLoopback: true },
      );
      expect(response?.status).toBe(200);
      const body = await response!.json() as Record<string, unknown>;
      expect(body.observedAt).toBe("2027-01-02T12:00:00.000Z");
      expect(body.partial).toBe(false);
      expect(body.engine).toMatchObject({
        status: "ok",
        selection: {
          status: "ok",
          requested: "rust",
          engine: "ts",
          blockers: [{ kind: "version", id: "rust-engine" }],
        },
      });
      expect(body.wasm).toMatchObject({
        status: "ok",
        manifest: { status: "present", buildVersion: "2.100.0", buildCommit: "a".repeat(40), sha256: "b".repeat(64), artifactAbi: 1 },
      });
      expect(body.helpers).toMatchObject({
        status: "ok",
        ownedProcesses: { status: "tracked", blocked: false, total: 3, acpCount: 2, sshCount: 1, cliCount: 0, unconfirmedCount: 0 },
        remoteLink: { status: "ok", role: "home", listenerState: "listening", totalLinks: 2, ocxChildCount: 1, fullChildCount: 1, connectedCount: 1, reconnectingCount: 1, failedCount: 0 },
      });
      expect(body.storage).toMatchObject({
        status: "ok",
        manifestStatus: "ready",
        writtenBy: { version: "2.100.0", engine: "ts" },
        recordedStoreCount: 2,
      });
      expect((body.storage as { formatVersions: Record<string, number> }).formatVersions.config).toBe(2);
      expect(body.update).toMatchObject({
        status: "ok",
        job: { status: "succeeded", targetVersion: "2.100.0", updatedAt: "2027-01-02T11:05:00.000Z" },
        rollback: { journalStatus: "known", phase: "probation", eligible: true, reason: "journal-phase" },
      });
    });
  });

  test("isolates partial subsystem failures and returns HTTP 200 without leaking error messages", async () => {
    const home = makeTempHome("ocx-sys-runtime-partial-");
    const thrownPosixPath = syntheticPath("alice", ".opencodex", "wasm.bin");
    const thrownHomePath = syntheticHomePath("alice", "state-manifest.json");
    const thrownSecret = ["sk", "wasmThrow", "123456"].join("-");
    const thrownEmail = ["alice", "example.com"].join("@");
    const deps: ManagementApiDeps = {
      runtimeStatusCollectors: {
        readWasmBrain: () => {
          throw new Error(`EACCES ${thrownPosixPath} ${thrownEmail} ${thrownSecret}`);
        },
        readStateManifest: () => {
          throw new Error(`EIO ${thrownHomePath} ${"ocx_admin_" + "A".repeat(43)}`);
        },
      },
    };

    await withEnv({ OPENCODEX_HOME: home }, async () => {
      const response = await handleManagementAPI(
        makeRequest(),
        new URL(RUNTIME_URL),
        makeConfig(),
        deps,
        "admin-token",
        undefined,
        { trustedLoopback: true },
      );
      expect(response?.status).toBe(200);
      const raw = await response!.text();
      const body = JSON.parse(raw) as Record<string, unknown>;
      expect(body.partial).toBe(true);
      expect(body.sections).toEqual({
        engine: "ok",
        wasm: "error",
        helpers: "ok",
        storage: "error",
        update: "ok",
      });
      expect(body.wasm).toMatchObject({ status: "error", enabled: null, loaded: null, backend: "unknown", responsibilities: null });
      expect(body.storage).toMatchObject({ status: "error", stateManifestSchema: null, manifestStatus: "unknown", formatVersions: null });
      expect(raw).not.toContain(thrownPosixPath);
      expect(raw).not.toContain(thrownHomePath);
      expect(raw).not.toContain(thrownEmail);
      expect(raw).not.toContain(thrownSecret);
      expect(raw).not.toContain("ocx_admin_");
    });
  });

  test("projects a strictly reduced summary for non-loopback, forwarded, tailscale, and trusted-proxy callers", async () => {
    const home = makeTempHome("ocx-sys-runtime-remote-");
    writeFileSync(join(home, "config.json"), JSON.stringify({ engine: "rust", port: 10100, providers: {} }), "utf8");

    await withEnv({ OPENCODEX_HOME: home }, async () => {
      const remoteCases: Array<{
        headers: Record<string, string>;
        trustedLoopback: boolean;
        guiSessionIssuance?: "loopback" | "tailscale-identity" | null;
        config?: OcxConfig;
      }> = [
        { headers: {}, trustedLoopback: false },
        { headers: { "X-Forwarded-For": "203.0.113.10" }, trustedLoopback: true },
        { headers: { "CF-Connecting-IP": "198.51.100.7" }, trustedLoopback: true },
        { headers: { Via: "1.1 edge-proxy" }, trustedLoopback: true },
        { headers: { "True-Client-IP": "198.51.100.8" }, trustedLoopback: true },
        { headers: {}, trustedLoopback: true, guiSessionIssuance: "tailscale-identity" },
        { headers: {}, trustedLoopback: true, config: makeConfig({ dashboardTrustedProxy: { origin: "https://dash.example.test", proxyAddresses: ["127.0.0.1"] } }) },
      ];
      for (const item of remoteCases) {
        const response = await handleManagementAPI(
          makeRequest(item.headers),
          new URL(RUNTIME_URL),
          item.config ?? makeConfig(),
          {},
          "gui-session",
          undefined,
          { trustedLoopback: item.trustedLoopback, guiSessionIssuance: item.guiSessionIssuance ?? null },
        );
        expect(response?.status).toBe(200);
        const body = await response!.json() as Record<string, Record<string, unknown>>;
        expect(body.scope).toBe("remote" as unknown);
        expect(body.engine).not.toHaveProperty("homeLease");
        expect(body.engine?.selection).toEqual({ status: "ok", engine: "ts", blockerCount: 1 });
        expect(body.wasm).not.toHaveProperty("manifest");
        expect(body.wasm).not.toHaveProperty("responsibilities");
        expect(body.helpers).not.toHaveProperty("ownedProcesses");
        expect(body.helpers).not.toHaveProperty("remoteLink");
        expect(body.storage).not.toHaveProperty("formatVersions");
        expect(body.storage).not.toHaveProperty("writtenBy");
        expect(body.update).not.toHaveProperty("installer");
        expect(body.update).not.toHaveProperty("rollback");
        expect(body.update?.rollbackEligible).toBe(false);
      }

      const localCap = await handleManagementAPI(
        makeRequest(),
        new URL(RUNTIME_URL),
        makeConfig({ hostname: "0.0.0.0" }),
        {},
        "local-read-capability",
        undefined,
        { trustedLoopback: false },
      );
      expect(localCap?.status).toBe(200);
      expect((await localCap!.json() as { scope: string }).scope).toBe("local");
    });
  });

  test("leaks zero planted filesystem paths, emails, tokens, or link identifiers in local and remote scopes", async () => {
    const home = makeTempHome("ocx-sys-runtime-privacy-");
    const plantedAdminToken = ["ocx", "admin", "Z".repeat(43)].join("_");
    const plantedApiKey = ["sk", "plantedRuntime", "1234567890"].join("-");
    const plantedGhToken = ["ghp", "PlantedGitHubToken1234567890123456"].join("_");
    const plantedEmail = ["planted.owner", "example.com"].join("@");
    const plantedPosixPath = syntheticPath("planted-user", ".opencodex", "secret-store");
    const plantedWinPath = syntheticWinPath("planted-user", "AppData", "opencodex");
    const plantedAlias = "planted-secret-laptop.internal";
    const plantedFingerprint = "SHA256:PlantedFingerprintValue12345678901234567890";

    writeFileSync(join(home, "config.json"), JSON.stringify({
      engine: `${plantedPosixPath}/${plantedEmail}/${plantedApiKey}`,
      port: 10100,
      providers: {
        openai: {
          adapter: "openai-chat",
          baseUrl: `https://${plantedEmail}:${plantedApiKey}@secret.invalid/v1`,
          apiKey: plantedApiKey,
          defaultModel: "gpt-test",
        },
      },
    }), "utf8");
    writeFileSync(join(home, "auth.json"), JSON.stringify({
      openai: { email: plantedEmail, accessToken: plantedAdminToken },
    }), "utf8");
    writeFileSync(join(home, "state-manifest.json"), JSON.stringify({
      schema: 1,
      homeId: "11111111-2222-4333-8444-555555555555",
      writtenBy: { version: plantedEmail, engine: plantedWinPath },
      stores: { [plantedPosixPath]: { format: 1 } },
    }), "utf8");
    writeFileSync(join(home, "update-job.json"), JSON.stringify({
      id: "job-planted",
      status: "failed",
      startedAt: "2027-01-02T10:00:00.000Z",
      updatedAt: "2027-01-02T10:01:00.000Z",
      currentVersion: "2.100.0",
      latestVersion: plantedEmail,
      channel: "latest",
      installer: "npm",
      restart: true,
      command: `npm install ${plantedPosixPath} --token=${plantedGhToken}`,
      releaseNotesUrl: `https://example.invalid/${plantedEmail}`,
      error: `${plantedWinPath} ${plantedApiKey}`,
      log: [plantedAdminToken, plantedEmail, plantedPosixPath],
    }), "utf8");
    mkdirSync(join(home, "link"), { recursive: true });
    writeFileSync(join(home, "link", "links.json"), JSON.stringify({
      version: 1,
      listenerPort: 10109,
      links: [{
        id: "lnk_abcdef0123456789",
        alias: plantedAlias,
        direction: "hub-initiated",
        hostKeyFingerprint: plantedFingerprint,
        tunnelPort: 11111,
        apiKeyId: "planted-key-id-999",
        createdAt: "2027-01-02T00:00:00.000Z",
        childKind: "ephemeral",
      }],
    }), "utf8");

    const forbidden = [
      plantedAdminToken,
      plantedApiKey,
      plantedGhToken,
      plantedEmail,
      plantedPosixPath,
      plantedWinPath,
      plantedAlias,
      plantedFingerprint,
      "planted-key-id-999",
      "lnk_abcdef0123456789",
      PLANTED_PREFIX,
      home,
    ];

    await withEnv({ OPENCODEX_HOME: home }, async () => {
      for (const trustedLoopback of [true, false]) {
        const response = await handleManagementAPI(
          makeRequest(),
          new URL(RUNTIME_URL),
          makeConfig(),
          {},
          "admin-token",
          undefined,
          { trustedLoopback },
        );
        expect(response?.status).toBe(200);
        const text = await response!.text();
        for (const secret of forbidden) {
          expect(text, `leaked ${secret} in trustedLoopback=${trustedLoopback}`).not.toContain(secret);
        }
      }
    });
  });

  test("authorizes GET /api/system/runtime via bound local read capability and rejects mutations", () => {
    const secret = randomBytes(32).toString("base64url");
    const nonce = randomBytes(32).toString("base64url");
    const now = 1_700_000_000_000;
    const expiresAt = now + 5_000;
    const capability = createLocalManagementReadCapability(
      secret, nonce, "GET", LOCAL_MANAGEMENT_READ_PATHS.systemRuntime, process.pid, 10100, expiresAt,
    );
    expect(capability).not.toBeNull();
    expect(verifyLocalManagementReadCapability(
      secret, nonce, "GET", LOCAL_MANAGEMENT_READ_PATHS.systemRuntime, process.pid, 10100, expiresAt, capability, now,
    )).toBe(true);
    expect(verifyLocalManagementReadCapability(
      secret, nonce, "POST", LOCAL_MANAGEMENT_READ_PATHS.systemRuntime, process.pid, 10100, expiresAt, capability, now,
    )).toBe(false);
    expect(verifyLocalManagementReadCapability(
      secret, nonce, "GET", LOCAL_MANAGEMENT_READ_PATHS.systemRuntime, process.pid + 1, 10100, expiresAt, capability, now,
    )).toBe(false);
  });
});

describe("ocx status --runtime --json", () => {
  test("falls back cleanly to offline local runtime summary when no proxy is running", async () => {
    const home = makeTempHome("ocx-cli-runtime-offline-");
    const codexHome = join(home, "codex");
    mkdirSync(codexHome, { recursive: true });
    const plantedSecret = ["sk", "cliOfflinePlanted", "123456"].join("-");
    writeFileSync(join(home, "config.json"), JSON.stringify({
      port: 9,
      engine: "rust",
      providers: {
        openai: { adapter: "openai-chat", baseUrl: "https://api.example.test/v1", apiKey: plantedSecret, defaultModel: "gpt-test" },
      },
    }), "utf8");
    const beforeFiles = readdirSync(home).sort();

    const result = await spawnTestChild([process.execPath, CLI_PATH, "status", "--runtime", "--json"], {
      cwd: repoRoot(),
      env: { ...process.env, OPENCODEX_HOME: home, CODEX_HOME: codexHome },
      deadlineMs: 12_000,
    });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).not.toContain(plantedSecret);
    expect(result.stdout).not.toContain(home);
    const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(parsed.schema).toBe(SYSTEM_RUNTIME_SCHEMA);
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.scope).toBe("local");
    expect(parsed.source).toBe("local");
    expect(parsed.engine).toMatchObject({
      status: "ok",
      active: { engine: "ts", startedAt: null },
      selection: { status: "ok", requested: "rust", engine: "ts", blockers: [{ kind: "version", id: "rust-engine" }] },
    });
    expect(readdirSync(home).sort()).toEqual(beforeFiles);
  });

  test("fetches live GET /api/system/runtime over bound local attestation when a proxy is running", async () => {
    const home = makeTempHome("ocx-cli-runtime-live-");
    const codexHome = join(home, "codex");
    mkdirSync(codexHome, { recursive: true });
    const secret = randomBytes(32).toString("base64url");
    let sawCapability = false;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/healthz") {
          const nonce = req.headers.get(LOCAL_ATTESTATION_CHALLENGE_HEADER);
          const headers: Record<string, string> = {};
          if (nonce) {
            const proof = createLocalAttestationProof(secret, nonce, process.pid, server.port!);
            if (proof) headers[LOCAL_ATTESTATION_PROOF_HEADER] = proof;
          }
          return Response.json({ service: "opencodex", status: "ok", pid: process.pid, version: "2.100.0", uptime: 1 }, { headers });
        }
        if (url.pathname === LOCAL_MANAGEMENT_READ_PATHS.systemRuntime) {
          const nonce = req.headers.get(LOCAL_MANAGEMENT_NONCE_HEADER);
          const expiresAt = Number(req.headers.get(LOCAL_MANAGEMENT_CAPABILITY_EXPIRES_AT_HEADER));
          const cap = req.headers.get(LOCAL_MANAGEMENT_CAPABILITY_HEADER);
          const expectedPid = Number(req.headers.get(LOCAL_MANAGEMENT_EXPECTED_PID_HEADER));
          const valid = expectedPid === process.pid && verifyLocalManagementReadCapability(
            secret, nonce, "GET", url.pathname, process.pid, server.port!, expiresAt, cap,
          );
          if (!valid) return Response.json({ error: "unauthorized" }, { status: 401 });
          sawCapability = true;
          const res = await handleManagementAPI(req, url, makeConfig({ port: server.port! }), {}, "local-read-capability", undefined, { trustedLoopback: true });
          const proof = createLocalAttestationProof(secret, nonce!, process.pid, server.port!);
          const headers = new Headers(res!.headers);
          if (proof) headers.set(LOCAL_ATTESTATION_PROOF_HEADER, proof);
          return new Response(res!.body, { status: res!.status, headers });
        }
        return new Response("not found", { status: 404 });
      },
    });
    try {
      writeFileSync(join(home, "config.json"), JSON.stringify({ port: server.port, hostname: "127.0.0.1", providers: {} }), "utf8");
      writeFileSync(join(home, "ocx.pid"), String(process.pid), "utf8");
      writeFileSync(join(home, "runtime-port.json"), JSON.stringify({
        pid: process.pid,
        port: server.port,
        hostname: "127.0.0.1",
        attestationSecret: secret,
      }, null, 2) + "\n", "utf8");

      const result = await spawnTestChild([process.execPath, CLI_PATH, "status", "--runtime", "--json"], {
        cwd: repoRoot(),
        env: { ...process.env, OPENCODEX_HOME: home, CODEX_HOME: codexHome },
        deadlineMs: 12_000,
      });
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stderr).toBe("");
      expect(sawCapability).toBe(true);
      const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
      expect(parsed.schema).toBe(SYSTEM_RUNTIME_SCHEMA);
      expect(parsed.source).toBe("proxy");
      expect(parsed.scope).toBe("local");
      const startedAt = (parsed.engine as { active: { startedAt: string | null } }).active.startedAt;
      expect(startedAt).not.toBeNull();
      expect(Date.parse(startedAt!)).toBeLessThanOrEqual(Date.now());
    } finally {
      await server.stop(true);
    }
  });

  test("stays strictly read-only and stderr-clean on malformed and newer-schema configs", async () => {
    for (const content of [
      "{ invalid json",
      JSON.stringify({ openaiProviderTierVersion: 999, port: 10100, providers: {} }),
    ]) {
      const home = makeTempHome("ocx-cli-runtime-badcfg-");
      const codexHome = join(home, "codex");
      mkdirSync(codexHome, { recursive: true });
      writeFileSync(join(home, "config.json"), content, "utf8");
      const beforeFiles = readdirSync(home).sort();

      const result = await spawnTestChild([process.execPath, CLI_PATH, "status", "--runtime", "--json"], {
        cwd: repoRoot(),
        env: { ...process.env, OPENCODEX_HOME: home, CODEX_HOME: codexHome },
        deadlineMs: 12_000,
      });
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stderr).toBe("");
      expect(readdirSync(home).sort()).toEqual(beforeFiles);
      expect(readFileSync(join(home, "config.json"), "utf8")).toBe(content);
      const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
      expect(parsed.schema).toBe(SYSTEM_RUNTIME_SCHEMA);
      expect(parsed.source).toBe("local");
      expect((parsed.engine as { selection: { status: string } }).selection.status).toBe("unavailable");
    }
  });

  test("renders human output safely when live proxy returns a remote-scoped payload", async () => {
    const home = makeTempHome("ocx-cli-runtime-remote-human-");
    const codexHome = join(home, "codex");
    mkdirSync(codexHome, { recursive: true });
    const secret = randomBytes(32).toString("base64url");
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/healthz") {
          const nonce = req.headers.get(LOCAL_ATTESTATION_CHALLENGE_HEADER);
          const headers: Record<string, string> = {};
          if (nonce) {
            const proof = createLocalAttestationProof(secret, nonce, process.pid, server.port!);
            if (proof) headers[LOCAL_ATTESTATION_PROOF_HEADER] = proof;
          }
          return Response.json({ service: "opencodex", status: "ok", pid: process.pid, version: "2.100.0", uptime: 1 }, { headers });
        }
        if (url.pathname === LOCAL_MANAGEMENT_READ_PATHS.systemRuntime) {
          const nonce = req.headers.get(LOCAL_MANAGEMENT_NONCE_HEADER)!;
          const res = await handleManagementAPI(req, url, makeConfig({ port: server.port! }), {}, "gui-session", undefined, { trustedLoopback: false });
          const proof = createLocalAttestationProof(secret, nonce, process.pid, server.port!);
          const headers = new Headers(res!.headers);
          if (proof) headers.set(LOCAL_ATTESTATION_PROOF_HEADER, proof);
          return new Response(res!.body, { status: res!.status, headers });
        }
        return new Response("not found", { status: 404 });
      },
    });
    try {
      writeFileSync(join(home, "config.json"), JSON.stringify({ port: server.port, hostname: "127.0.0.1", providers: {} }), "utf8");
      writeFileSync(join(home, "ocx.pid"), String(process.pid), "utf8");
      writeFileSync(join(home, "runtime-port.json"), JSON.stringify({
        pid: process.pid,
        port: server.port,
        hostname: "127.0.0.1",
        attestationSecret: secret,
      }, null, 2) + "\n", "utf8");

      const result = await spawnTestChild([process.execPath, CLI_PATH, "status", "--runtime"], {
        cwd: repoRoot(),
        env: { ...process.env, OPENCODEX_HOME: home, CODEX_HOME: codexHome },
        deadlineMs: 12_000,
      });
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toContain("Runtime (proxy, scope: remote):");
      expect(result.stdout).toContain("rollbackEligible=");
    } finally {
      await server.stop(true);
    }
  });
});
