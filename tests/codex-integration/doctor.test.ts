import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as proxyLiveness from "../../src/server/proxy-liveness";
import * as startupHealth from "../../src/codex/autostart-health";
import * as cliStatus from "../../src/cli/status";
import * as desktopSupervision from "../../src/service/desktop-supervision.mjs";
import * as cliHelp from "../../src/cli/help";
import { getDefaultConfig } from "../../src/config";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import {
  collectPaths,
  detectFsType,
  collectConfiguredProxy,
  collectDefaultModelExposure,
  collectProxyEnv,
  collectRunningProxyEnv,
  chatgptPublicEndpointHint,
  collectWslDualInstall,
  fetchServiceMemory,
  formatResponseSpillLines,
  formatResponseTempLines,
  formatServiceMemoryLines,
  parseProcessEnvBlock,
  probeWham,
  proxyDownRestartHint,
  resolveCodexHomeDir,
  type ServiceMemoryData,
} from "../../src/cli/doctor";
import { runDoctor } from "../../src/cli/doctor-command";
import { collectOrcaCodexHomeDiagnostic } from "../../src/codex/home";
import { NativeProfileError } from "../../src/codex/native-profile-types";
import {
  LOCAL_MANAGEMENT_CAPABILITY_HEADER,
  LOCAL_MANAGEMENT_CAPABILITY_EXPIRES_AT_HEADER,
  LOCAL_MANAGEMENT_EXPECTED_PID_HEADER,
  LOCAL_MANAGEMENT_NONCE_HEADER,
  LOCAL_MANAGEMENT_READ_PATHS,
  verifyLocalManagementReadCapability,
} from "../../src/lib/local-management-capability";
import { createLocalAttestationProof, LOCAL_ATTESTATION_PROOF_HEADER } from "../../src/lib/local-management-attestation";
import { readRuntimePort, removeRuntimePort, writeRuntimePort } from "../../src/config/process-state";
import { fetchNativeMainAdmission, formatNativeMainAdmissionLines, isOwnershipFence, localOwnershipRecheck } from "../../src/cli/doctor";
import { findDeadPid } from "../helpers/dead-pid";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { STORE_BUDGET_MS } from "../helpers/test-budget";

const TEST_DIR = join(import.meta.dir, ".tmp-doctor-test");
const TEST_CODEX_HOME = join(TEST_DIR, "codex");
const TEST_OPENCODEX_HOME = join(TEST_DIR, "opencodex");
let prevOpencodexHome: string | undefined;
let prevCodexHome: string | undefined;
let prevHttpsProxy: string | undefined;
let prevLowerHttpsProxy: string | undefined;
let prevProxyRef: string | undefined;
let prevAdminToken: string | undefined;

describe("doctor", () => {
  beforeEach(() => {
    prevOpencodexHome = process.env.OPENCODEX_HOME;
    prevCodexHome = process.env.CODEX_HOME;
    prevHttpsProxy = process.env.HTTPS_PROXY;
    prevLowerHttpsProxy = process.env.https_proxy;
    prevProxyRef = process.env.OCX_TEST_PROXY_REF;
    prevAdminToken = process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_CODEX_HOME, { recursive: true });
    mkdirSync(TEST_OPENCODEX_HOME, { recursive: true });
    process.env.OPENCODEX_HOME = TEST_OPENCODEX_HOME;
    process.env.CODEX_HOME = TEST_CODEX_HOME;
    delete process.env.HTTPS_PROXY;
    delete process.env.https_proxy;
    delete process.env.OCX_TEST_PROXY_REF;
  });

  afterEach(() => {
    if (prevOpencodexHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = prevOpencodexHome;
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    if (prevHttpsProxy === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = prevHttpsProxy;
    if (prevLowerHttpsProxy === undefined) delete process.env.https_proxy;
    else process.env.https_proxy = prevLowerHttpsProxy;
    if (prevProxyRef === undefined) delete process.env.OCX_TEST_PROXY_REF;
    else process.env.OCX_TEST_PROXY_REF = prevProxyRef;
    if (prevAdminToken === undefined) delete process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
    else process.env.OPENCODEX_ADMIN_AUTH_TOKEN = prevAdminToken;
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
  });

  test("offline doctor explains a hashless routed journal without exposing or changing either state", async () => {
    const configPath = join(TEST_CODEX_HOME, "config.toml");
    const journalPath = join(TEST_CODEX_HOME, "opencodex-journal.json");
    const original = "# private original comment\n";
    const current = '# Auto-injected by opencodex\nopenai_base_url = "http://127.0.0.1:10100/v1"\n# private later edit\n';
    const journal = JSON.stringify({ version: 1, originalConfig: Buffer.from(original).toString("base64"),
      originalProfile: null, pid: 99, owner: { kind: "process", pid: 99 } });
    writeFileSync(configPath, current);
    writeFileSync(journalPath, journal);
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((...args) => { lines.push(args.join(" ")); });
    const fetch = spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 503 }));
    const live = spyOn(proxyLiveness, "findLiveProxy").mockResolvedValue(null);
    const previousExitCode = process.exitCode;
    try {
      await runDoctor([]);
      const output = lines.join("\n");
      expect(output).toContain("config.toml: differs from original. Injected state not recorded.");
      expect(output).toContain("opencodex.config.toml: absent in both states. Injected state not recorded.");
      expect(output).not.toContain("private original comment");
      expect(output).not.toContain("private later edit");
      expect(readFileSync(configPath, "utf8")).toBe(current);
      expect(readFileSync(journalPath, "utf8")).toBe(journal);
      expect(existsSync(join(TEST_CODEX_HOME, "opencodex.config.toml"))).toBe(false);
    } finally {
      process.exitCode = previousExitCode;
      live.mockRestore();
      fetch.mockRestore();
      log.mockRestore();
    }
  }, STORE_BUDGET_MS);

  test("path report flips auth.json/config.json from absent to present", () => {
    let rows = collectPaths();
    const auth = () => rows.find(r => r.label === "CODEX_HOME/auth.json")!;
    const cfg = () => rows.find(r => r.label === "OPENCODEX_HOME/config.json")!;
    expect(auth().exists).toBe(false);
    expect(cfg().exists).toBe(false);

    writeFileSync(join(TEST_CODEX_HOME, "auth.json"), "{}");
    writeFileSync(join(TEST_OPENCODEX_HOME, "config.json"), "{}");
    rows = collectPaths();
    expect(auth().exists).toBe(true);
    expect(cfg().exists).toBe(true);
  });

  test("resolveCodexHomeDir expands ~ like the hardened runtime paths", () => {
    process.env.CODEX_HOME = "~/custom-codex";
    expect(resolveCodexHomeDir()).toBe(join(homedir(), "custom-codex"));
  });

  test("Orca home diagnostic warns only for the Windows Orca runtime mismatch", () => {
    const appHome = "C:\\Users\\alice\\.codex";
    const orcaHome = "C:\\Users\\alice\\AppData\\Roaming\\orca\\codex-runtime-home\\home";
    const mismatch = collectOrcaCodexHomeDiagnostic({
      platform: "win32",
      env: { CODEX_HOME: orcaHome, ORCA_CODEX_HOME: orcaHome },
      effectiveCodexHome: orcaHome,
      appCodexHome: appHome,
    });
    expect(mismatch.mismatch).toBe(true);
    expect(mismatch.warning).toContain("OpenCodex injection will not reach that app");
    expect(mismatch.effectiveCodexHome).toContain("C:\\Users\\[USER]\\");
    expect(mismatch.effectiveCodexHome).not.toContain("alice");
    expect(mismatch.action).toContain("ocx service uninstall");
    expect(mismatch.action).toContain("ocx service install");
    expect(mismatch.action).toContain("%USERPROFILE%\\.codex");
    expect(mismatch.action).toContain("Remove-Item Env:ORCA_CODEX_HOME");
    expect(mismatch.action).toContain("SilentlyContinue; $env:CODEX_HOME");
    expect(mismatch.action).not.toContain("C:\\Users\\[USER]");

    const matching = collectOrcaCodexHomeDiagnostic({
      platform: "win32",
      env: { CODEX_HOME: appHome, ORCA_CODEX_HOME: orcaHome },
      effectiveCodexHome: appHome,
      appCodexHome: appHome,
    });
    expect(matching.mismatch).toBe(false);

    const intentionalCustom = collectOrcaCodexHomeDiagnostic({
      platform: "win32",
      env: { CODEX_HOME: "D:\\codex-work" },
      effectiveCodexHome: "D:\\codex-work",
      appCodexHome: appHome,
    });
    expect(intentionalCustom.mismatch).toBe(false);
  });

  test("resolveCodexHomeDir discovers a single Windows Codex Desktop home from WSL", () => {
    delete process.env.CODEX_HOME;
    const wslHome = join(TEST_DIR, "wsl-home");
    const usersRoot = join(TEST_DIR, "mnt-c", "Users");
    const windowsCodexHome = join(usersRoot, "example", ".codex");
    mkdirSync(windowsCodexHome, { recursive: true });
    writeFileSync(join(windowsCodexHome, "config.toml"), "model_provider = \"opencodex\"\n");

    expect(resolveCodexHomeDir({
      env: { WSL_DISTRO_NAME: "Ubuntu" },
      platform: "linux",
      homedir: () => wslHome,
      usersRoot,
    })).toBe(windowsCodexHome);
  });

  test("resolveCodexHomeDir keeps Linux CODEX_HOME default when it already has config.toml", () => {
    delete process.env.CODEX_HOME;
    const wslHome = join(TEST_DIR, "wsl-home");
    const linuxCodexHome = join(wslHome, ".codex");
    const usersRoot = join(TEST_DIR, "mnt-c", "Users");
    const windowsCodexHome = join(usersRoot, "example", ".codex");
    mkdirSync(linuxCodexHome, { recursive: true });
    mkdirSync(windowsCodexHome, { recursive: true });
    writeFileSync(join(linuxCodexHome, "config.toml"), "model_provider = \"linux\"\n");
    writeFileSync(join(windowsCodexHome, "config.toml"), "model_provider = \"windows\"\n");

    expect(resolveCodexHomeDir({
      env: { WSL_DISTRO_NAME: "Ubuntu" },
      platform: "linux",
      homedir: () => wslHome,
      usersRoot,
    })).toBe(linuxCodexHome);
  });

  test("collectWslDualInstall reports both sides plus interop codex on PATH", () => {
    delete process.env.CODEX_HOME;
    const wslHome = join(TEST_DIR, "wsl-home");
    const linuxCodexHome = join(wslHome, ".codex");
    const usersRoot = join(TEST_DIR, "mnt-c", "Users");
    const windowsCodexHome = join(usersRoot, "example", ".codex");
    mkdirSync(linuxCodexHome, { recursive: true });
    mkdirSync(windowsCodexHome, { recursive: true });
    writeFileSync(join(linuxCodexHome, "config.toml"), "model_provider = \"linux\"\n");
    writeFileSync(join(windowsCodexHome, "config.toml"), "model_provider = \"windows\"\n");

    const interopBin = "/mnt/c/Users/example/AppData/Roaming/npm";
    const diag = collectWslDualInstall({
      env: { WSL_DISTRO_NAME: "Ubuntu" },
      platform: "linux",
      homedir: () => wslHome,
      usersRoot,
      effectiveCodexHome: linuxCodexHome,
      pathValue: interopBin,
      existsSync: (p: string) => p.startsWith(interopBin) ? p === `${interopBin}/codex.exe` : existsSync(p),
    });

    expect(diag.wsl).toBe(true);
    expect(diag.dualInstall).toBe(true);
    expect(diag.linuxCodexConfigured).toBe(true);
    expect(diag.windowsCodexHomes).toEqual([windowsCodexHome]);
    expect(diag.effectiveIsWindowsMount).toBe(false);
    expect(diag.interopCodexOnPath).toBe(`${interopBin}/codex.exe`);
  });

  test("collectWslDualInstall is inert off WSL", () => {
    const diag = collectWslDualInstall({ platform: "darwin", effectiveCodexHome: TEST_CODEX_HOME });
    expect(diag.wsl).toBe(false);
    expect(diag.dualInstall).toBe(false);
    expect(diag.interopCodexOnPath).toBeNull();
  });

  test("collectWslDualInstall honors a custom wsl.conf automount root", () => {
    delete process.env.CODEX_HOME;
    const wslHome = join(TEST_DIR, "wsl-home-root");
    const linuxCodexHome = join(wslHome, ".codex");
    mkdirSync(linuxCodexHome, { recursive: true });
    writeFileSync(join(linuxCodexHome, "config.toml"), "model_provider = \"linux\"\n");

    const interopBin = "/win/c/Users/example/AppData/Roaming/npm";
    const diag = collectWslDualInstall({
      env: { WSL_DISTRO_NAME: "Ubuntu" },
      platform: "linux",
      homedir: () => wslHome,
      wslConf: "[automount]\nroot = /win/\n",
      effectiveCodexHome: linuxCodexHome,
      pathValue: interopBin,
      existsSync: (p: string) => p.startsWith("/win/") ? p === `${interopBin}/codex` : existsSync(p),
      readdirSync: (p: string) => p === "/win/c/Users" ? [] : [],
    });

    expect(diag.automountRoot).toBe("/win");
    expect(diag.interopCodexOnPath).toBe(`${interopBin}/codex`);
  });

  test("detectFsType flags /mnt drvfs mounts and leaves ext4 home alone", () => {
    const mounts = [
      "rootfs / wslroot rw 0 0",
      "/dev/sdc /home ext4 rw,relatime 0 0",
      "drivers /mnt/c drvfs rw,noatime 0 0",
    ].join("\n");

    const c = detectFsType("/mnt/c/Users/test/.opencodex", mounts);
    expect(c.isDrvfs).toBe(true);
    expect(c.isMntDrive).toBe(true);
    expect(c.fstype).toBe("drvfs");

    const home = detectFsType("/home/test/.opencodex", mounts);
    expect(home.isDrvfs).toBe(false);
    expect(home.isMntDrive).toBe(false);
    expect(home.fstype).toBe("ext4");
  });

  test("detectFsType returns n/a when mounts content is unavailable", () => {
    const info = detectFsType("/home/test/.codex", null);
    expect(info.fstype).toBe("n/a");
    expect(info.isDrvfs).toBe(false);
  });

  test("collectProxyEnv reports presence without leaking the value", () => {
    let rows = collectProxyEnv();
    expect(rows.find(r => r.key === "HTTPS_PROXY")!.present).toBe(false);

    process.env.HTTPS_PROXY = "http://user:secret@proxy.example.test:8080";
    rows = collectProxyEnv();
    const https = rows.find(r => r.key === "HTTPS_PROXY")!;
    expect(https.present).toBe(true);
    // The row exposes only a boolean; the secret value is never carried.
    expect(JSON.stringify(rows)).not.toContain("secret");
  });

  test("parseProcessEnvBlock supports proxy presence without carrying secret values", () => {
    const env = parseProcessEnvBlock([
      "HTTP_PROXY=http://user:secret@proxy.example.test:8080",
      "NO_PROXY=localhost,127.0.0.1",
      "",
    ].join("\0"));

    const rows = collectProxyEnv(env);
    expect(rows.find(r => r.key === "HTTP_PROXY")!.present).toBe(true);
    expect(rows.find(r => r.key === "NO_PROXY")!.present).toBe(true);
    expect(JSON.stringify(rows)).not.toContain("secret");
  });

  test("parseProcessEnvBlock stores prototype-like names as own keys", () => {
    const names = [
      "toString",
      "valueOf",
      "constructor",
      "hasOwnProperty",
      "__proto__",
      "isPrototypeOf",
      "propertyIsEnumerable",
      "toLocaleString",
    ];
    const env = parseProcessEnvBlock(names.map(name => `${name}=set-${name}`).join("\0"));

    expect(Object.getPrototypeOf(env)).toBeNull();
    for (const name of names) {
      expect(Object.hasOwn(env, name)).toBe(true);
      expect(env[name]).toBe(`set-${name}`);
    }
  });

  test("collectRunningProxyEnv separates no pid, unreadable pid env, and pid env presence", () => {
    const none = collectRunningProxyEnv({ readPidFn: () => null });
    expect(none.status).toBe("not_running");
    expect(none.rows.every(row => !row.present)).toBe(true);

    const unreadable = collectRunningProxyEnv({
      readPidFn: () => 4242,
      readEnvironFn: () => null,
      platform: "linux",
    });
    expect(unreadable.status).toBe("unavailable");
    expect(unreadable.rows.every(row => !row.present)).toBe(true);

    const running = collectRunningProxyEnv({
      readPidFn: () => 4242,
      readEnvironFn: () => "HTTPS_PROXY=http://user:secret@proxy.example.test:8080\0NO_PROXY=localhost\0",
      platform: "linux",
    });
    expect(running.status).toBe("ok");
    expect(running.rows.find(row => row.key === "HTTPS_PROXY")!.present).toBe(true);
    expect(running.rows.find(row => row.key === "NO_PROXY")!.present).toBe(true);
    expect(JSON.stringify(running)).not.toContain("secret");
  });

  test("collectConfiguredProxy reports effective config proxy without leaking values", () => {
    writeFileSync(join(TEST_OPENCODEX_HOME, "config.json"), JSON.stringify({ proxy: "${OCX_TEST_PROXY_REF}" }));

    let diagnostic = collectConfiguredProxy();
    expect(diagnostic.configured).toBe(true);
    expect(diagnostic.present).toBe(false);
    expect(diagnostic.detail).toContain("OCX_TEST_PROXY_REF");

    process.env.OCX_TEST_PROXY_REF = "http://user:secret@proxy.example.test:8080";
    diagnostic = collectConfiguredProxy();
    expect(diagnostic.configured).toBe(true);
    expect(diagnostic.present).toBe(true);
    expect(JSON.stringify(diagnostic)).not.toContain("secret");
  });

  test("collectConfiguredProxy diagnoses an inherited env reference instead of throwing", () => {
    writeFileSync(join(TEST_OPENCODEX_HOME, "config.json"), JSON.stringify({ proxy: "$toString" }));

    expect(collectConfiguredProxy()).toEqual({
      key: "config.proxy",
      present: false,
      configured: true,
      source: "file",
      detail: "env reference toString is unset",
    });
  });

  test("probeWham classifies ok, http error, timeout, and connect failures", async () => {
    const ok = await probeWham((async () => new Response("{}", { status: 200 })) as typeof fetch);
    expect(ok.ok).toBe(true);
    expect(ok.classification).toBe("ok");
    expect(typeof ok.durationMs).toBe("number");

    const unauth = await probeWham((async () => new Response("", { status: 401 })) as typeof fetch);
    expect(unauth.ok).toBe(false);
    expect(unauth.classification).toBe("http_401");

    const timeout = await probeWham((async () => {
      const e = new Error("timed out");
      e.name = "TimeoutError";
      throw e;
    }) as typeof fetch);
    expect(timeout.classification).toBe("timeout");

    const connect = await probeWham((async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch);
    expect(connect.classification).toBe("connect_error");
  });

  test("probeWham suppresses credential and network reads when the cross-process claim is unavailable", async () => {
    let fetchCalls = 0;
    const result = await probeWham((async () => {
      fetchCalls += 1;
      return new Response("{}", { status: 200 });
    }) as typeof fetch, {
      withNativeMainClaim: async () => {
        throw new NativeProfileError(
          "NATIVE_MAIN_CLAIM_BUSY",
          "Native-main credentials are in use.",
          503,
          true,
        );
      },
    });

    expect(fetchCalls).toBe(0);
    expect(result).toMatchObject({
      ok: false,
      status: null,
      classification: "native_main_claim_busy",
      authenticated: false,
    });
  });

  test("probeWham suppresses credential and network reads during retained recovery", async () => {
    let fetchCalls = 0;
    const result = await probeWham((async () => {
      fetchCalls += 1;
      return new Response("{}", { status: 200 });
    }) as typeof fetch, {
      withNativeMainClaim: operation => operation(),
      probeNativeMainRecoveryState: () => "manual",
    });

    expect(fetchCalls).toBe(0);
    expect(result).toMatchObject({
      ok: false,
      status: null,
      classification: "native_main_recovery_manual",
      authenticated: false,
    });
  });
});

describe("live native-main admission in doctor", () => {
  test("reports the fenced proxy's result through its attested admission response", async () => {
    // The doctor caller's own startup gate is normally ready. The fenced verdict must come
    // from the distinct service process identified by this live target, never that local gate.
    const target = { hostname: "127.0.0.1", port: 10100, pid: 4242, source: "runtime" } as const;
    const secret = "A".repeat(43);
    const nonce = "B".repeat(43);
    const now = 1_800_000_000_000;
    const report = await fetchNativeMainAdmission(target, {
      readRuntime: () => ({ pid: 4242, port: 10100, attestationSecret: secret }),
      createNonce: () => nonce,
      now: () => now,
      fetchImpl: (async (_input, init) => {
        const requestHeaders = new Headers(init?.headers);
        expect(requestHeaders.get(LOCAL_MANAGEMENT_EXPECTED_PID_HEADER)).toBe("4242");
        expect(verifyLocalManagementReadCapability(
          secret,
          requestHeaders.get(LOCAL_MANAGEMENT_NONCE_HEADER),
          "GET",
          LOCAL_MANAGEMENT_READ_PATHS.nativeMainAdmission,
          4242,
          10100,
          Number(requestHeaders.get(LOCAL_MANAGEMENT_CAPABILITY_EXPIRES_AT_HEADER)),
          requestHeaders.get(LOCAL_MANAGEMENT_CAPABILITY_HEADER),
          now,
        )).toBe(true);
        return Response.json({
          admissionStatus: "blocked",
          admissionBlockReason: "foreign-ownership",
        }, {
          status: 200,
          headers: {
            [LOCAL_ATTESTATION_PROOF_HEADER]: createLocalAttestationProof(secret, nonce, 4242, 10100)!,
          },
        });
      }) as typeof fetch,
    });

    expect(report).toEqual({ status: "blocked", reason: "foreign-ownership" });
    expect(formatNativeMainAdmissionLines(report).join("\n")).toContain("reason: foreign-ownership");
  });

  test("reports an error status as unavailable, including an older proxy without the route", async () => {
    // The admission route always answers 200 from the gate snapshot. Any other status, such
    // as 404 from a proxy that predates the route, is not a verdict about admission.
    const target = { hostname: "127.0.0.1", port: 10100, pid: 4242, source: "runtime" } as const;
    const secret = "A".repeat(43);
    const nonce = "B".repeat(43);
    const read = (status: number, body: Record<string, unknown>) => fetchNativeMainAdmission(target, {
      readRuntime: () => ({ pid: 4242, port: 10100, attestationSecret: secret }),
      createNonce: () => nonce,
      now: () => 1_800_000_000_000,
      fetchImpl: (async () => Response.json(body, {
        status,
        headers: { [LOCAL_ATTESTATION_PROOF_HEADER]: createLocalAttestationProof(secret, nonce, 4242, 10100)! },
      })) as unknown as typeof fetch,
    });
    expect(await read(404, { error: "Not found" })).toEqual({ status: "unavailable", reason: "http 404" });
    const fenced = await read(503, { admissionStatus: "blocked", admissionBlockReason: "foreign-ownership" });
    expect(fenced).toEqual({ status: "unavailable", reason: "http 503" });
    expect(formatNativeMainAdmissionLines(fenced)).toEqual(["  --  native-main admission unavailable from the running proxy"]);
  });

  test("reports a healthy ready proxy as no admission warning", async () => {
    const target = { hostname: "127.0.0.1", port: 10100, pid: 4242, source: "runtime" } as const;
    const secret = "A".repeat(43);
    const nonce = "B".repeat(43);
    const report = await fetchNativeMainAdmission(target, {
      readRuntime: () => ({ pid: 4242, port: 10100, attestationSecret: secret }),
      createNonce: () => nonce,
      now: () => 1_800_000_000_000,
      fetchImpl: (async () => Response.json({ admissionStatus: "ready" }, {
        status: 200,
        headers: { [LOCAL_ATTESTATION_PROOF_HEADER]: createLocalAttestationProof(secret, nonce, 4242, 10100)! },
      })) as typeof fetch,
    });

    expect(report).toEqual({ status: "ready" });
    expect(formatNativeMainAdmissionLines(report)).toEqual([]);
  });

  test("names the local ownership re-check under an ownership fence", () => {
    const report = { status: "blocked", reason: "ownership-unknown" } as const;
    const recheck = {
      ownership: "unknown",
      reason: "the launcher wrapper does not look like a generated opencodex service wrapper: C:\ocx\opencodex-service.cmd",
    } as const;
    expect(isOwnershipFence(report)).toBe(true);
    expect(isOwnershipFence({ status: "blocked", reason: "foreign-ownership" })).toBe(true);
    expect(isOwnershipFence({ status: "blocked", reason: "recovery-pending" })).toBe(false);
    expect(isOwnershipFence({ status: "ready" })).toBe(false);
    expect(formatNativeMainAdmissionLines(report, recheck)).toContain(`       Local re-check (unknown): ${recheck.reason}`);
    expect(formatNativeMainAdmissionLines(report)).toHaveLength(2);
  });

  test("reports a re-check that throws instead of failing doctor", () => {
    expect(localOwnershipRecheck(() => { throw new Error("schtasks timed out"); }))
      .toEqual({ ownership: "unknown", reason: "inspection failed: schtasks timed out" });
  });

  test("runDoctor reports a separate fenced service process, not its local gate", async () => {
    const secret = "A".repeat(43);
    const home = mkdtempSync(join(tmpdir(), "ocx-doctor-admission-"));
    const opencodexHome = join(home, "opencodex");
    const codexHome = join(home, "codex");
    mkdirSync(opencodexHome, { recursive: true });
    mkdirSync(codexHome, { recursive: true });
    const previousOpenCodexHome = process.env.OPENCODEX_HOME;
    const previousCodexHome = process.env.CODEX_HOME;
    const previousRuntime = readRuntimePort();
    const serverUrl = new URL("../../src/server/direct-local-http.ts", import.meta.url).href;
    const authUrl = new URL("../../src/lib/local-management-attestation.ts", import.meta.url).href;
    const capabilityUrl = new URL("../../src/lib/local-management-capability.ts", import.meta.url).href;
    const source = [
      `const { directLocalHttpFetch } = await import(${JSON.stringify(serverUrl)});`,
      `const { createLocalAttestationProof, LOCAL_ATTESTATION_PROOF_HEADER } = await import(${JSON.stringify(authUrl)});`,
      `const { LOCAL_MANAGEMENT_NONCE_HEADER, LOCAL_MANAGEMENT_READ_PATHS } = await import(${JSON.stringify(capabilityUrl)});`,
      `const secret = process.env.OCX_TEST_NATIVE_DOCTOR_PROXY_SECRET;`,
      `const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {`,
      `  const url = new URL(request.url);`,
      `  const nonce = request.headers.get(LOCAL_MANAGEMENT_NONCE_HEADER);`,
      `  const proof = nonce ? createLocalAttestationProof(secret, nonce, process.pid, server.port) : null;`,
      `  const headers = proof ? { [LOCAL_ATTESTATION_PROOF_HEADER]: proof } : undefined;`,
      `  if (url.pathname === LOCAL_MANAGEMENT_READ_PATHS.nativeMainAdmission) return Response.json({ admissionStatus: "blocked", admissionBlockReason: "foreign-ownership" }, { status: 200, headers });`,
      `  if (url.pathname === LOCAL_MANAGEMENT_READ_PATHS.systemMemory) return Response.json({}, { status: 401, headers });`,
      `  return Response.json({}, { status: 404, headers });`,
      `} });`,
      `console.log(JSON.stringify({ pid: process.pid, port: server.port }));`,
    ].join("\n");
    const proxy = spawn(process.execPath, ["-e", source], {
      cwd: process.cwd(),
      env: { ...process.env, OCX_TEST_NATIVE_DOCTOR_PROXY_SECRET: secret },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let childStderr = "";
    proxy.stderr.setEncoding("utf8").on("data", (chunk: string) => { childStderr += chunk; });
    const { pid, port } = await new Promise<{ pid: number; port: number }>((resolve, reject) => {
      let stdout = "";
      const timer = setTimeout(() => {
        proxy.kill("SIGTERM");
        reject(new Error(`native doctor test proxy did not start: ${childStderr}`));
      }, 8_000);
      proxy.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        stdout += chunk;
        for (const line of stdout.split("\n")) {
          try {
            const ready = JSON.parse(line) as { pid?: unknown; port?: unknown };
            if (typeof ready.pid === "number" && typeof ready.port === "number") {
              clearTimeout(timer);
              resolve({ pid: ready.pid, port: ready.port });
              return;
            }
          } catch { /* Bun preloads may print a diagnostic before the readiness record. */ }
        }
      });
      proxy.once("error", error => { clearTimeout(timer); reject(error); });
      proxy.once("exit", code => { clearTimeout(timer); reject(new Error(`native doctor test proxy exited (${code}): ${childStderr}`)); });
    });
    const target = { hostname: "127.0.0.1", port, pid, source: "runtime" as const };
    const restore: Array<() => void> = [];
    const logs: string[] = [];
    try {
      process.env.OPENCODEX_HOME = opencodexHome;
      process.env.CODEX_HOME = codexHome;
      writeRuntimePort({ pid, port, hostname: "127.0.0.1", attestationSecret: secret });
      writeFileSync(join(opencodexHome, "config.json"), JSON.stringify({ ...getDefaultConfig(), port, hostname: "127.0.0.1", codexAutoStart: false }));
      const live = spyOn(proxyLiveness, "findLiveProxy").mockResolvedValue(target);
      restore.push(() => live.mockRestore());
      const startup = spyOn(cliStatus, "fetchLiveStartupHealth").mockResolvedValue(null);
      restore.push(() => startup.mockRestore());
      const inspect = spyOn(desktopSupervision, "inspectDesktopSupervision").mockReturnValue({ kind: "unsupported" });
      restore.push(() => inspect.mockRestore());
      const fetch = spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 503 }));
      restore.push(() => fetch.mockRestore());
      const log = spyOn(console, "log").mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(" ")); });
      restore.push(() => log.mockRestore());

      await runDoctor([]);
      const report = logs.join("\n");
      expect(report).toContain("native-main admission is fenced (reason: foreign-ownership)");
      expect(report).toContain("Native model requests return 503 until this clears.");
      expect(report).toContain("Local re-check (");
    } finally {
      for (const cleanup of restore.reverse()) cleanup();
      if (proxy.exitCode === null) {
        await new Promise<void>(resolve => {
          proxy.once("exit", () => resolve());
          proxy.kill("SIGTERM");
        });
      }
      if (previousOpenCodexHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousOpenCodexHome;
      if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousCodexHome;
      if (previousRuntime) writeRuntimePort(previousRuntime);
      else removeRuntimePort(pid);
      removeTreeWithRetry(home);
    }
  }, 20_000);

  test("reports an unavailable result when no live proxy can be queried", () => {
    expect(formatNativeMainAdmissionLines({ status: "unavailable", reason: "proxy-not-found" }))
      .toContain("  --  native-main admission unavailable from the running proxy");
  });
});

describe("service memory section (#314 WP4)", () => {
  const baseData: ServiceMemoryData = {
    pid: 4242,
    bunVersion: "1.3.14",
    platform: "win32",
    rss: 5 * 1024 ** 3,
    heapUsed: 200 * 1024 ** 2,
    external: 300 * 1024 ** 2,
    arrayBuffers: 200 * 1024 ** 2,
    jscHeap: { heapSize: 180 * 1024 ** 2 },
    streamMode: "auto",
    eagerRelay: { useEagerRelay: false, reason: "auto-known-bad" },
    watchdog: { warnThresholdBytes: 4 * 1024 ** 3, lastWarnAt: null },
  };

  test("fetchServiceMemory: ok / unauthorized / unreachable / malformed", async () => {
    process.env.OPENCODEX_ADMIN_AUTH_TOKEN = "admin-token-must-not-leave-doctor";
    const target = { hostname: "127.0.0.1", port: 10100, pid: 4242, source: "runtime" } as const;
    const attestationSecret = "A".repeat(43);
    const nonce = "B".repeat(43);
    const now = 1_800_000_000_000;
    const deps = {
      readRuntime: () => ({ pid: 4242, port: 10100, attestationSecret }),
      createNonce: () => nonce,
      now: () => now,
    };
    const ok = await fetchServiceMemory(target, {
      ...deps,
      fetchImpl: (async (_input, init) => {
        const headers = new Headers(init?.headers);
        expect(headers.get("authorization")).toBeNull();
        expect(headers.get("x-opencodex-api-key")).toBeNull();
        expect(headers.get(LOCAL_MANAGEMENT_EXPECTED_PID_HEADER)).toBe("4242");
        expect(verifyLocalManagementReadCapability(
          attestationSecret,
          headers.get(LOCAL_MANAGEMENT_NONCE_HEADER),
          "GET",
          LOCAL_MANAGEMENT_READ_PATHS.systemMemory,
          4242,
          10100,
          Number(headers.get(LOCAL_MANAGEMENT_CAPABILITY_EXPIRES_AT_HEADER)),
          headers.get(LOCAL_MANAGEMENT_CAPABILITY_HEADER),
          now,
        )).toBe(true);
        return Response.json(baseData);
      }) as typeof fetch,
    });
    expect(ok.status).toBe("ok");
    if (ok.status === "ok") expect(ok.data.pid).toBe(4242);

    const unauthorized = await fetchServiceMemory(target, {
      ...deps,
      fetchImpl: (async () => new Response("{}", { status: 401 })) as typeof fetch,
    });
    expect(unauthorized.status).toBe("unauthorized");

    const unreachable = await fetchServiceMemory(target, {
      ...deps,
      fetchImpl: (async () => { throw new TypeError("fetch failed"); }) as typeof fetch,
    });
    expect(unreachable.status).toBe("unreachable");

    const malformed = await fetchServiceMemory(target, {
      ...deps,
      fetchImpl: (async () => Response.json({ ...baseData, pid: 9999 })) as typeof fetch,
    });
    expect(malformed.status).toBe("unreachable");
    if (malformed.status === "unreachable") expect(malformed.error).toBe("malformed response");
  });

  test("does not contact configured-port or stale runtime targets", async () => {
    let fetchCalls = 0;
    const fetchImpl = (async () => {
      fetchCalls += 1;
      return Response.json(baseData);
    }) as typeof fetch;
    const configured = await fetchServiceMemory(
      { hostname: "127.0.0.1", port: 10100, pid: null, source: "config" },
      { fetchImpl },
    );
    const staleRuntime = await fetchServiceMemory(
      { hostname: "127.0.0.1", port: 10100, pid: 4242, source: "runtime" },
      {
        fetchImpl,
        readRuntime: () => ({ pid: 4242, port: 10101, attestationSecret: "A".repeat(43) }),
      },
    );
    const legacyRuntime = await fetchServiceMemory(
      { hostname: "127.0.0.1", port: 10100, pid: 4242, source: "runtime" },
      {
        fetchImpl,
        readRuntime: () => ({ pid: 4242, port: 10100 }),
      },
    );
    expect(configured.status).toBe("unauthorized");
    expect(staleRuntime.status).toBe("unauthorized");
    expect(legacyRuntime.status).toBe("unauthorized");
    expect(fetchCalls).toBe(0);
  });

  test("identity labels: doctor process is never presented as the service", () => {
    const lines = formatServiceMemoryLines({ status: "ok", data: baseData });
    expect(lines[0]).toContain("NOT the service process");
    expect(lines.some(l => l.includes(`service pid ${baseData.pid}`))).toBe(true);
  });

  test("interpretation: high RSS + small JS heap → native-side line", () => {
    const lines = formatServiceMemoryLines({ status: "ok", data: baseData });
    expect(lines.some(l => l.includes("native-side growth"))).toBe(true);
  });

  test("interpretation: high RSS with large JS counters asks for corroboration", () => {
    const lines = formatServiceMemoryLines({
      status: "ok",
      data: { ...baseData, heapUsed: 4 * 1024 ** 3, jscHeap: { heapSize: 4 * 1024 ** 3 } },
    });
    expect(lines.some(l => l.includes("possible JS-side retention"))).toBe(true);
    expect(lines.some(l => l.includes("likely an opencodex bug"))).toBe(false);
  });

  test("interpretation: all observed counters below threshold → normal line", () => {
    const lines = formatServiceMemoryLines({
      status: "ok",
      data: { ...baseData, rss: 300 * 1024 ** 2 },
    });
    expect(lines.some(l => l.includes("looks normal"))).toBe(true);
    expect(lines.some(l => l.includes("native-side growth"))).toBe(false);
  });

  test("interpretation: high external memory is not hidden by low RSS (#509)", () => {
    const lines = formatServiceMemoryLines({
      status: "ok",
      data: {
        ...baseData,
        rss: 300 * 1024 ** 2,
        external: 5 * 1024 ** 3,
        arrayBuffers: 2 * 1024 ** 3,
      },
    });
    expect(lines.some(l => l.includes("observed=5120MB (external)"))).toBe(true);
    expect(lines.some(l => l.includes("high observed memory via external"))).toBe(true);
    expect(lines.some(l => l.includes("looks normal"))).toBe(false);
  });

  test("guidance gating: win32 + auto-known-bad prints version-claiming guidance", () => {
    // A bundled runtime is the case where "set OPENCODEX_BUN_PATH" is still the right advice.
    const lines = formatServiceMemoryLines({ status: "ok", data: { ...baseData, bunRuntimeSource: "bundled" } });
    expect(lines.some(l => l.includes("OPENCODEX_BUN_PATH"))).toBe(true);
    // Version-claiming, never binary-claiming.
    expect(lines.join("\n")).not.toContain("bundled binary");
  });

  test("guidance gating: an active override is never told to set OPENCODEX_BUN_PATH again (#848)", () => {
    const lines = formatServiceMemoryLines({
      status: "ok",
      data: { ...baseData, bunRuntimeSource: "override" },
    });
    const text = lines.join("\n");
    expect(text).toContain("OPENCODEX_BUN_PATH is already active");
    expect(text).not.toContain("set OPENCODEX_BUN_PATH to a runtime you trust");
    // The affected-version warning itself must survive; only the remedy changes.
    expect(text).toContain("affected by the upstream Bun memory issue");
  });

  test("guidance gating: a legacy payload without provenance says unknown instead of guessing", () => {
    const { bunRuntimeSource: _omitted, ...legacy } = { ...baseData, bunRuntimeSource: undefined };
    const text = formatServiceMemoryLines({ status: "ok", data: legacy as ServiceMemoryData }).join("\n");
    expect(text).toContain("records no runtime origin");
    expect(text).not.toContain("set OPENCODEX_BUN_PATH to a runtime you trust");
  });

  test("guidance gating: a process-provenance runtime is not described as bundled", () => {
    const text = formatServiceMemoryLines({
      status: "ok",
      data: { ...baseData, bunRuntimeSource: "process" },
    }).join("\n");
    expect(text).toContain("the runtime that launched it");
    expect(text).toContain("set OPENCODEX_BUN_PATH to a runtime you trust");
  });

  test("guidance gating: darwin auto-off or fixed Windows runtime prints no override guidance", () => {
    const darwin = formatServiceMemoryLines({
      status: "ok",
      data: {
        ...baseData,
        platform: "darwin",
        eagerRelay: { useEagerRelay: false, reason: "auto-known-bad" },
      },
    });
    expect(darwin.some(l => l.includes("OPENCODEX_BUN_PATH"))).toBe(false);

    const fixedRuntime = formatServiceMemoryLines({
      status: "ok",
      data: { ...baseData, eagerRelay: { useEagerRelay: true, reason: "auto-fixed-runtime" } },
    });
    expect(fixedRuntime.some(l => l.includes("OPENCODEX_BUN_PATH"))).toBe(false);
  });

  test("unauthorized and unreachable render honest lines without fake data", () => {
    const unauthorized = formatServiceMemoryLines({ status: "unauthorized" });
    expect(unauthorized.some(l => l.includes("local diagnostic capability unavailable"))).toBe(true);
    expect(unauthorized.some(l => l.includes("service pid"))).toBe(false);

    const unreachable = formatServiceMemoryLines({ status: "unreachable", error: "ECONNREFUSED" });
    expect(unreachable.some(l => l.includes("not reachable"))).toBe(true);
    expect(unreachable.some(l => l.includes("service pid"))).toBe(false);
  });

  test("proxyDownRestartHint is null while a live proxy exists", () => {
    expect(proxyDownRestartHint({ proxyRunning: true, port: 10100, serviceViable: false })).toBeNull();
    expect(proxyDownRestartHint({ proxyRunning: true, port: 10100, serviceViable: true })).toBeNull();
  });

  test("proxyDownRestartHint names the symptom and both restart paths", () => {
    const hint = proxyDownRestartHint({ proxyRunning: false, port: 10100, serviceViable: false });
    expect(hint).toContain("error sending request for url");
    expect(hint).toContain("127.0.0.1:10100");
    expect(hint).toContain("ocx start");
    expect(hint).toContain("ocx service install");
  });

  test("ChatGPT public endpoint hint explains channel latency without claiming a fixed delay", () => {
    const canonical = { adapter: "openai-responses", authMode: "forward", baseUrl: "https://chatgpt.com/backend-api/codex" };
    const hint = chatgptPublicEndpointHint({ openai: canonical });
    expect(hint).toContain("public ChatGPT endpoint");
    expect(hint).toContain("assumed");
    expect(hint).toContain("websocket");
    expect(hint).toContain("both Pool and Direct modes");
    expect(hint).not.toContain("11s");
    // The helper classifies configuration; it measures no latency. The copy has
    // to stay hedged because eligible turns can still fall back to SSE and
    // local pacing can delay dispatch before any upstream work starts.
    expect(hint).toContain("fall back");
    expect(hint).toContain("one possible contributor");
    expect(chatgptPublicEndpointHint({})).toBeNull();
    // Resolution, not raw text. The registry entry for the built-in `openai` id has
    // authKind "forward", so a row that omits `authMode` still forwards to ChatGPT and still
    // needs the hint. Reading the raw row suppressed it.
    expect(chatgptPublicEndpointHint({ openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex" } })).not.toBeNull();
    // Same reason the other way round: the entry is not key-auth-overridable, so writing
    // `authMode: "key"` on this id does not change where requests go.
    expect(chatgptPublicEndpointHint({ openai: { adapter: "openai-responses", authMode: "key", baseUrl: "https://chatgpt.com/backend-api/codex" } })).not.toBeNull();
    // The entry sets no baseUrl override, so a differing URL is discarded and the request
    // still goes to the canonical endpoint. Describing that route is correct, and a lookalike
    // host never becomes the destination.
    expect(chatgptPublicEndpointHint({ openai: { adapter: "openai-responses", authMode: "forward", baseUrl: "https://chatgpt.com.example/v1" } })).not.toBeNull();
    // Trailing slashes still normalize to the canonical URL.
    expect(chatgptPublicEndpointHint({ openai: { adapter: "openai-responses", authMode: "forward", baseUrl: "https://chatgpt.com/backend-api/codex/" } })).not.toBeNull();
    // A disabled row never routes, so it is not the route in use.
    expect(chatgptPublicEndpointHint({ openai: { adapter: "openai-responses", authMode: "forward", baseUrl: "https://chatgpt.com/backend-api/codex", disabled: true } })).toBeNull();
    // A blank baseUrl is discarded like any other override on this id, so it resolves to the
    // canonical endpoint and still gets the hint. Resolution has no reachable throw here:
    // src/router.ts only rejects an unresolved URL when the registry entry allows a baseUrl
    // override, and the `openai` entry does not.
    expect(chatgptPublicEndpointHint({ openai: { adapter: "openai-responses", authMode: "forward", baseUrl: "   " } })).not.toBeNull();
  });

  test("proxyDownRestartHint prefers 'ocx service start' when a service is installed", () => {
    const hint = proxyDownRestartHint({ proxyRunning: false, port: 12000, serviceViable: true });
    expect(hint).toContain("ocx service start");
    expect(hint).toContain("127.0.0.1:12000");
    expect(hint).not.toContain("ocx service install");
  });

  // 260804 #970 follow-up: serviceViable=false conflates "no service" with "registered
  // but stale/stopped". Only the first wants install; re-registering an existing service
  // costs a UAC prompt on Windows and can switch a WinSW backend to Task Scheduler.
  test("an installed but unhealthy service is pointed at repair, not install", () => {
    const broken = proxyDownRestartHint({ proxyRunning: false, port: 10100, serviceViable: false, serviceInstalled: true });
    expect(broken).toContain("ocx service repair");
    expect(broken).not.toContain("ocx service install");

    const absent = proxyDownRestartHint({ proxyRunning: false, port: 10100, serviceViable: false, serviceInstalled: false });
    expect(absent).toContain("ocx service install");

    // A two-manager conflict must be uninstalled first; repairService() refuses it.
    const conflict = proxyDownRestartHint({ proxyRunning: false, port: 10100, serviceViable: false, serviceInstalled: true, serviceConflict: true });
    expect(conflict).toContain("ocx service install");
  });

  // #1419: the records outliving the process is the only signal the user gets that a
  // proxy died rather than never started. Cause-neutral by design — SIGKILL, power
  // loss and a native trap leave identical evidence.
  test("an unclean prior exit is named before the restart path", () => {
    const crashed = proxyDownRestartHint({
      proxyRunning: false,
      port: 10100,
      serviceViable: false,
      serviceInstalled: false,
      staleProcessState: true,
    });
    expect(crashed).toContain("may have exited unexpectedly");
    expect(crashed).toContain("ocx service install");

    // Absent or false must not invent a crash for a proxy that was never started.
    const neverStarted = proxyDownRestartHint({
      proxyRunning: false,
      port: 10100,
      serviceViable: false,
      serviceInstalled: false,
      staleProcessState: false,
    });
    expect(neverStarted).not.toContain("may have exited unexpectedly");
  });

  test("the unclean-exit wording never asserts a cause", () => {
    const hint = proxyDownRestartHint({
      proxyRunning: false,
      port: 10100,
      serviceViable: false,
      staleProcessState: true,
    }) ?? "";
    for (const forbidden of ["SIGTRAP", "SIGKILL", "Bun", "crash", "detached"]) {
      expect(hint).not.toContain(forbidden);
    }
  });
});

describe("doctor abandoned response-state temps", () => {
  const result = (over: Partial<Parameters<typeof formatResponseTempLines>[0]> = {}) => ({
    matched: 0, removed: 0, failed: 0, bytesRemoved: 0, eligible: 0, eligibleBytes: 0, truncated: false, ...over,
  });

  test("reports reclaimable files without removing them, and names the opt-in flag", () => {
    // Report is the default: doctor is a diagnostic, so it must not delete as a side effect
    // of being asked a question.
    const lines = formatResponseTempLines(result({ matched: 9, eligible: 3, eligibleBytes: 72 * 1024 * 1024 }), false);
    expect(lines[0]).toContain("3 abandoned response-state temp file(s)");
    expect(lines[0]).toContain("72MB");
    expect(lines.join("\n")).toContain("ocx doctor --reclaim-response-temps");
  });

  test("reports eligible, never matched", () => {
    // matched counts name-matching entries BEFORE the age/liveness/file-type gates, so
    // reporting it would call live-pid and young temps abandoned.
    const lines = formatResponseTempLines(result({ matched: 12, eligible: 0 }), false);
    expect(lines).toEqual(["  ok  No abandoned response-state temp files."]);
    expect(lines.join("\n")).not.toContain("12");
  });

  test("reclaim mode reports what was freed", () => {
    const lines = formatResponseTempLines(result({ matched: 4, removed: 2, bytesRemoved: 48 * 1024 * 1024 }), true);
    expect(lines[0]).toContain("Reclaimed 2");
    expect(lines[0]).toContain("48MB");
    expect(lines.join("\n")).not.toContain("--reclaim-response-temps");
  });

  test("locked files are surfaced honestly", () => {
    const lines = formatResponseTempLines(result({ matched: 3, removed: 1, failed: 2, bytesRemoved: 24 * 1024 * 1024 }), true);
    expect(lines.join("\n")).toContain("2 file(s) could not be removed");
    expect(lines.join("\n")).toContain("in use or locked");
  });

  test("a clean machine says so in both modes", () => {
    expect(formatResponseTempLines(result(), false)).toEqual(["  ok  No abandoned response-state temp files."]);
    expect(formatResponseTempLines(result(), true)).toEqual(["  ok  No abandoned response-state temp files."]);
  });

  test("a partial reclaim tells the operator to run again instead of silently stopping", () => {
    // The shape here is one the scanner can actually produce. It cannot produce
    // eligible > removed + failed outside a dry run: an entry is counted eligible and then
    // unlinked or failed on the same iteration, so those are always equal, and the earlier
    // version of this warning keyed on a comparison between them and therefore never fired.
    const lines = formatResponseTempLines(
      result({ eligible: 512, removed: 512, bytesRemoved: 512 * 24 * 1024 * 1024, truncated: true }),
      true,
    );
    expect(lines.join("\n")).toContain("Cleanup budget reached");
    expect(lines.join("\n")).toContain("Run the command again");
  });

  test("a reclaim that finished does NOT claim files remain", () => {
    // Ablation guard for the test above: same counts, truncated false. If the warning ever
    // stops depending on `truncated`, this fails.
    const lines = formatResponseTempLines(
      result({ eligible: 512, removed: 512, bytesRemoved: 512 * 24 * 1024 * 1024 }),
      true,
    ).join("\n");
    expect(lines).not.toContain("Cleanup budget reached");
    expect(lines).not.toContain("Run the command again");
  });

  test("a truncated report says the total is a floor, not the backlog", () => {
    const lines = formatResponseTempLines(
      result({ matched: 4096, eligible: 4096, eligibleBytes: 96 * 1024 * 1024, truncated: true }),
      false,
    ).join("\n");
    expect(lines).toContain("4096 abandoned response-state temp file(s)");
    expect(lines).toContain("the real total is higher");
  });

  test("locked files are never described as retried automatically", () => {
    // This command exists for the operator whose proxy will not start; in that state nothing
    // retries anything, so promising automatic retry would be a lie to its target reader.
    const lines = formatResponseTempLines(result({ removed: 1, failed: 2 }), true).join("\n");
    expect(lines).not.toContain("retried automatically");
    expect(lines).toContain("re-run this command");
  });
});

describe("doctor response-state spill report", () => {
  const result = (over: Partial<Parameters<typeof formatResponseSpillLines>[0]> = {}) => ({
    scanned: 0, truncated: false, files: 0, bytes: 0,
    ownedFiles: 0, ownedBytes: 0, orphanFiles: 0, orphanBytes: 0, ...over,
  });

  test("a clean directory says so", () => {
    expect(formatResponseSpillLines(result({ files: 5, bytes: 48 * 1024 * 1024 })))
      .toEqual(["  ok  No orphaned response-state spill files (5 file(s), 48MB on disk)."]);
  });

  test("orphan candidates are reported as reclaimable, never deleted", () => {
    const lines = formatResponseSpillLines(result({
      files: 10, bytes: 96 * 1024 * 1024,
      ownedFiles: 6, ownedBytes: 72 * 1024 * 1024,
      orphanFiles: 4, orphanBytes: 24 * 1024 * 1024,
    }));
    expect(lines[0]).toContain("4 unreferenced response-state spill file(s)");
    expect(lines[0]).toContain("24MB");
    const body = lines.join("\n");
    expect(body).toContain("6 file(s), 72MB still owned");
    expect(body).toContain("do not delete spill files manually");
  });

  test("a truncated scan says the total is a floor", () => {
    const lines = formatResponseSpillLines(result({
      scanned: 4096, truncated: true, files: 4096, bytes: 512 * 1024 * 1024,
      orphanFiles: 4000, orphanBytes: 500 * 1024 * 1024,
    })).join("\n");
    expect(lines).toContain("the real total is higher");
  });

  test("a truncated scan with no orphans in the prefix is not reported clean", () => {
    const lines = formatResponseSpillLines(result({
      scanned: 4096, truncated: true, files: 4096, bytes: 512 * 1024 * 1024,
    }));
    expect(lines[0]).toStartWith("  !!");
    expect(lines[0]).toContain("in the first 4096 entries");
    expect(lines.join("\n")).toContain("the rest of the directory was not checked");
  });
});

describe("doctor spill report wiring (end to end)", () => {
  // The formatter tests above cannot observe the directory. This covers the call site:
  // runDoctor must report a seeded orphan and must never delete it.
  let tempHome: string;
  let previousHome: string | undefined;
  let logged: string[];
  const realLog = console.log;
  let restoreFetch: () => void;

  beforeEach(() => {
    const fetch = spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 503 }));
    restoreFetch = () => fetch.mockRestore();
    previousHome = process.env.OPENCODEX_HOME;
    tempHome = join(tmpdir(), `ocx-doctor-spill-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    mkdirSync(join(tempHome, "responses-state-spill"), { recursive: true });
    process.env.OPENCODEX_HOME = tempHome;
    writeFileSync(join(tempHome, "config.json"), JSON.stringify({ port: 9, codexAutoStart: false }));
    logged = [];
    console.log = (...parts: unknown[]) => { logged.push(parts.join(" ")); };
  });
  afterEach(() => {
    restoreFetch();
    console.log = realLog;
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousHome;
    removeTreeWithRetry(tempHome);
  });

  test("reports an unreferenced spill file and leaves it on disk", async () => {
    const name = `resp-dead.${"a".repeat(12)}.${"b".repeat(24)}.1.1.spill.json`;
    const path = join(tempHome, "responses-state-spill", name);
    writeFileSync(path, "stale spill payload");
    const old = new Date(Date.now() - 2 * 60 * 60 * 1_000);
    utimesSync(path, old, old);

    await runDoctor([]);
    expect(existsSync(path)).toBe(true);
    const out = logged.join("\n");
    expect(out).toContain("Response-state spill files");
    expect(out).toContain("1 unreferenced response-state spill file(s)");
  });
});

describe("doctor version skew projection", () => {
  test.each([
    ["2.42.0", "2.10.1-preview.20260805", "the running proxy is older"],
    ["2.35.0", "2.36.1", "this ocx on PATH is older"],
    ["2.43.0", "2.43.0", "ok ocx 2.43.0 matches the running proxy"],
    ["2.43.0+a", "2.43.0+b", "neither can be identified as older"],
    ["v2.43.0", "2.43.0", "neither can be identified as older"],
    ["2.43.0", "unknown", null],
    ["unknown", "2.43.0", null],
    ["2.43.0", "0.0.0", null],
    ["0.0.0", "0.0.0", null],
    ["unknown", "unknown", null],
    ["2.43.0", undefined, null],
  ] as const)("projects CLI %s / proxy %s without false matches", async (cli, proxy, expected) => {
    const home = mkdtempSync(join(tmpdir(), "ocx-doctor-skew-"));
    const codexHome = join(home, "codex");
    const previousHome = process.env.OPENCODEX_HOME;
    const previousCodexHome = process.env.CODEX_HOME;
    const previousExitCode = process.exitCode;
    const restore: Array<() => void> = [];
    try {
      // Runtime history diagnostics resolve and stat an explicit CODEX_HOME.
      mkdirSync(codexHome, { recursive: true });
      process.env.OPENCODEX_HOME = home;
      process.env.CODEX_HOME = codexHome;
      writeFileSync(join(home, "config.json"), JSON.stringify({ ...getDefaultConfig(), port: 9, codexAutoStart: false }));
      const logged: string[] = [];
      const log = spyOn(console, "log").mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(" ")); });
      restore.push(() => log.mockRestore());
      const version = spyOn(cliHelp, "packageVersion").mockReturnValue(cli);
      restore.push(() => version.mockRestore());
      // Other doctor sections probe upstream health; this diagnostic fixture must stay offline.
      const fetch = spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 503 }));
      restore.push(() => fetch.mockRestore());
      const proxyInfo: proxyLiveness.LiveProxy = {
        pid: null, port: 9, hostname: "127.0.0.1", source: "config", ...(proxy === undefined ? {} : { version: proxy }),
      };
      const live = spyOn(proxyLiveness, "findLiveProxy").mockResolvedValue(proxyInfo);
      restore.push(() => live.mockRestore());
      await runDoctor([]);
      const output = logged.join("\n");
      if (expected !== null) expect(output).toContain(expected);
      else expect(output).not.toContain("does not match the running proxy");
      if (cli !== "2.43.0" || proxy !== "2.43.0") expect(output).not.toContain("matches the running proxy");
      // A version skew leaves the service definition byte-identical, so `repair` would no-op over the
      // old process; the advice names `restart`, which kickstarts an unchanged job.
      if (expected === "the running proxy is older") expect(output).toContain("ocx service restart");
    } finally {
      for (const cleanup of restore.reverse()) cleanup();
      process.exitCode = previousExitCode;
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousHome;
      if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousCodexHome;
      removeTreeWithRetry(home);
    }
  }, STORE_BUDGET_MS);

  test("a malformed CODEX_HOME/agents path warns instead of aborting the report", async () => {
    const home = mkdtempSync(join(tmpdir(), "ocx-doctor-agents-"));
    const codexHome = join(home, "codex");
    const previousHome = process.env.OPENCODEX_HOME;
    const previousCodexHome = process.env.CODEX_HOME;
    const previousExitCode = process.exitCode;
    const restore: Array<() => void> = [];
    try {
      mkdirSync(codexHome, { recursive: true });
      process.env.OPENCODEX_HOME = home;
      process.env.CODEX_HOME = codexHome;
      writeFileSync(join(home, "config.json"), JSON.stringify({ ...getDefaultConfig(), port: 9, codexAutoStart: false }));
      // A regular file where the role scan expects a readable directory.
      writeFileSync(join(codexHome, "agents"), "not a directory");
      const logged: string[] = [];
      const log = spyOn(console, "log").mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(" ")); });
      restore.push(() => log.mockRestore());
      // Other doctor sections probe upstream health; this diagnostic fixture must stay offline.
      const fetch = spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 503 }));
      restore.push(() => fetch.mockRestore());
      const live = spyOn(proxyLiveness, "findLiveProxy").mockResolvedValue({
        pid: null, port: 9, hostname: "127.0.0.1", source: "config",
      });
      restore.push(() => live.mockRestore());
      await runDoctor([]);
      const output = logged.join("\n");
      expect(output).toContain("[WARN] unable to scan $CODEX_HOME/agents/*.toml:");
      expect(output).not.toContain("no per-role model_fallback fields");
      // The dependent derived-role scan shares the listing; a missing guard would warn twice.
      expect(output.match(/\[WARN\] unable to scan \$CODEX_HOME\/agents\/\*\.toml:/g) ?? []).toHaveLength(1);
    } finally {
      for (const cleanup of restore.reverse()) cleanup();
      process.exitCode = previousExitCode;
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousHome;
      if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousCodexHome;
      removeTreeWithRetry(home);
    }
  }, STORE_BUDGET_MS);
});

describe("doctor reclaim wiring (end to end)", () => {
  // The formatter tests above cannot observe deletion. This covers the call site itself:
  // inverting the report/reclaim ternary in runDoctor must fail a test.
  let tempHome: string;
  let previousHome: string | undefined;
  let logged: string[];
  const realLog = console.log;
  let restoreFetch: () => void;

  beforeEach(() => {
    const fetch = spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 503 }));
    restoreFetch = () => fetch.mockRestore();
    previousHome = process.env.OPENCODEX_HOME;
    tempHome = join(tmpdir(), `ocx-doctor-temps-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    mkdirSync(tempHome, { recursive: true });
    process.env.OPENCODEX_HOME = tempHome;
    writeFileSync(join(tempHome, "config.json"), JSON.stringify({ port: 9, codexAutoStart: false }));
    logged = [];
    console.log = (...parts: unknown[]) => { logged.push(parts.join(" ")); };
  });
  afterEach(() => {
    restoreFetch();
    console.log = realLog;
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousHome;
    removeTreeWithRetry(tempHome);
  });

  const seedStaleTemp = (): string => {
    const deadPid = findDeadPid();
    const path = join(tempHome, `responses-state.json.ocx.${deadPid}.1.tmp`);
    writeFileSync(path, "abandoned snapshot");
    const old = new Date(Date.now() - 48 * 60 * 60 * 1_000);
    utimesSync(path, old, old);
    return path;
  };

  test("the default run reports the file and leaves it on disk", async () => {
    const path = seedStaleTemp();
    await runDoctor([]);
    expect(existsSync(path)).toBe(true);
    expect(logged.join("\n")).toContain("reclaimable");
  });

  test("the opt-in flag removes it", async () => {
    const path = seedStaleTemp();
    await runDoctor(["--reclaim-response-temps"]);
    expect(existsSync(path)).toBe(false);
    expect(logged.join("\n")).toContain("Reclaimed 1");
  });

  test("a mistyped flag warns instead of silently reporting", async () => {
    const path = seedStaleTemp();
    await runDoctor(["--reclaim-response-temp"]);
    expect(existsSync(path)).toBe(true);
    expect(logged.join("\n")).toContain("Unrecognized flag");
  });
});

/**
 * The wiring test, and the reason a helper-only assertion was rejected during plan
 * review: `proxyDownRestartHint` can accept `staleProcessState` and stay green while
 * `runDoctor` never passes it, leaving real `ocx doctor` output unchanged. This drives
 * the actual command against a home holding a dead owner record.
 */
describe("doctor reports an unclean prior proxy exit", () => {
  let tempHome: string;
  let previousHome: string | undefined;
  let logged: string[];
  const realLog = console.log;
  let restoreFetch: () => void;

  beforeEach(() => {
    const fetch = spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 503 }));
    restoreFetch = () => fetch.mockRestore();
    tempHome = mkdtempSync(join(tmpdir(), "ocx-doctor-unclean-"));
    previousHome = process.env.OPENCODEX_HOME;
    process.env.OPENCODEX_HOME = tempHome;
    writeFileSync(join(tempHome, "config.json"), JSON.stringify({ port: 9, codexAutoStart: false }));
    logged = [];
    console.log = (...args: unknown[]) => { logged.push(args.map(String).join(" ")); };
  });

  afterEach(() => {
    restoreFetch();
    console.log = realLog;
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousHome;
    removeTreeWithRetry(tempHome);
  });

  /**
   * A pid that is certainly dead: spawn a process, wait for it to exit, then reuse its
   * number. A hardcoded constant can belong to an unrelated live process on a busy
   * machine, which would silently invert this fixture.
   */
  const deadPid = (): number => {
    const spawned = spawnSync(process.execPath, ["-e", ""], { encoding: "utf8" });
    const pid = spawned.pid;
    return typeof pid === "number" && pid > 0 ? pid : findDeadPid();
  };

  // Port 9 is the discard port: nothing listens, so the health probe is refused rather
  // than timing out, which is what the predicate requires.
  const seedConfig = (): void => {
    writeFileSync(join(tempHome, "config.json"), JSON.stringify({ port: 9, codexAutoStart: false }), "utf8");
  };

  test("a dead owner record surfaces the unclean-exit diagnosis", async () => {
    seedConfig();
    const pid = deadPid();
    writeFileSync(join(tempHome, "ocx.pid"), String(pid), "utf8");
    writeFileSync(join(tempHome, "runtime-port.json"), JSON.stringify({ pid, port: 9, hostname: "127.0.0.1" }), "utf8");

    await runDoctor([]);

    expect(logged.join("\n")).toContain("may have exited unexpectedly");
  });

  test("a clean home never claims a prior crash", async () => {
    seedConfig();

    await runDoctor([]);

    expect(logged.join("\n")).not.toContain("may have exited unexpectedly");
  });

  test("runDoctor outputs ChatGPT public endpoint hint when the canonical openai provider is configured", async () => {
    const { writeFileSync } = await import("fs");
    const { join } = await import("path");
    writeFileSync(
      join(tempHome, "config.json"),
      JSON.stringify({ port: 9, codexAutoStart: false, providers: { openai: { adapter: "openai-responses", authMode: "forward", baseUrl: "https://chatgpt.com/backend-api/codex" } } }),
      "utf8",
    );

    await runDoctor([]);

    const output = logged.join("\n");
    expect(output).toContain("public ChatGPT endpoint");
    expect(output).toContain("assumed");
  });
});

// #4646: Codex pins a default model in its own config.toml, and nothing compared that pin
// against the models this install exposes. Every dependency is injected here, so these cases
// touch neither the real `CODEX_HOME` nor the network.
describe("doctor Codex default model exposure (#4646)", () => {
  const live = { pid: 4321, port: 10100, source: "config" as const };
  const respondWith = (body: unknown, status = 200) => (
    (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch
  );

  test("no root model pin is not a finding", async () => {
    const result = await collectDefaultModelExposure({
      readConfiguredModelFn: () => null,
      readCatalogModelsFn: () => [{ slug: "gpt-5.6-sol", visibility: "list" }],
    });

    expect(result.status).toBe("not_configured");
    expect(result.model).toBeNull();
    expect(result.action).toBeUndefined();
  });

  test("a pin the running proxy advertises is exposed, and names the proxy as the source", async () => {
    const result = await collectDefaultModelExposure({
      readConfiguredModelFn: () => "  gpt-5.6-sol  ",
      live,
      fetchFn: respondWith({ data: [{ id: "gpt-5.6-sol" }, { id: "kiro/claude-opus-4.6" }] }),
      readCatalogModelsFn: () => null,
    });

    expect(result.status).toBe("exposed");
    // Trimmed: a pin written with surrounding whitespace is the same pin.
    expect(result.model).toBe("gpt-5.6-sol");
    expect(result.source).toBe("proxy");
  });

  test("a pin missing from every readable surface is the warning, and says which surfaces it read", async () => {
    const result = await collectDefaultModelExposure({
      readConfiguredModelFn: () => "kiro/claude-opus-4.6",
      live,
      fetchFn: respondWith({ data: [{ id: "gpt-5.6-sol" }] }),
      readCatalogModelsFn: () => [{ slug: "gpt-5.6-sol", visibility: "list" }],
    });

    expect(result.status).toBe("not_exposed");
    expect(result.detail).toContain("kiro/claude-opus-4.6");
    expect(result.detail).toContain("/v1/models");
    expect(result.detail).toContain("on-disk Codex catalog");
    expect(result.action).toBeDefined();
  });

  test("an unreadable exposed set is undeterminable, never 'not exposed'", async () => {
    const result = await collectDefaultModelExposure({
      readConfiguredModelFn: () => "gpt-5.6-sol",
      live: null,
      readCatalogModelsFn: () => null,
    });

    expect(result.status).toBe("undeterminable");
    expect(result.source).toBeNull();
    expect(result.detail).not.toContain("NOT exposed");
    expect(result.action).toContain("ocx start");
  });

  test("a proxy that refuses the read falls back to the catalog instead of guessing", async () => {
    const result = await collectDefaultModelExposure({
      readConfiguredModelFn: () => "gpt-5.6-sol",
      live,
      // What a non-loopback bind returns to doctor, which holds no data-plane key.
      fetchFn: respondWith({ error: "opencodex API key required" }, 401),
      readCatalogModelsFn: () => [{ slug: "gpt-5.6-sol", visibility: "list" }],
    });

    expect(result.status).toBe("exposed");
    expect(result.source).toBe("catalog");
  });

  test("an implausibly large proxy model list falls back to the catalog", async () => {
    const result = await collectDefaultModelExposure({
      readConfiguredModelFn: () => "gpt-5.6-sol",
      live,
      fetchFn: respondWith({ data: Array.from({ length: 10_001 }, () => ({ id: "gpt-5.6-sol" })) }),
      readCatalogModelsFn: () => [{ slug: "gpt-5.6-sol", visibility: "list" }],
    });

    expect(result.status).toBe("exposed");
    expect(result.source).toBe("catalog");
  });

  test("an implausibly long proxy model id falls back to the catalog", async () => {
    const result = await collectDefaultModelExposure({
      readConfiguredModelFn: () => "gpt-5.6-sol",
      live,
      fetchFn: respondWith({ data: [{ id: "x".repeat(1_025) }] }),
      readCatalogModelsFn: () => [{ slug: "gpt-5.6-sol", visibility: "list" }],
    });

    expect(result.status).toBe("exposed");
    expect(result.source).toBe("catalog");
  });

  test("the row-count and model-id limits accept their exact boundaries", async () => {
    const boundaryId = "x".repeat(1_024);
    const result = await collectDefaultModelExposure({
      readConfiguredModelFn: () => boundaryId,
      live,
      fetchFn: respondWith({
        data: [{ id: boundaryId }, ...Array.from({ length: 9_999 }, () => ({ id: "" }))],
      }),
      readCatalogModelsFn: () => null,
    });

    expect(result.status).toBe("exposed");
    expect(result.source).toBe("proxy");
  });

  test("a proxy row with a missing or non-string id makes the response unreadable", async () => {
    for (const malformed of [{}, { id: 42 }]) {
      const result = await collectDefaultModelExposure({
        readConfiguredModelFn: () => "gpt-5.6-sol",
        live,
        fetchFn: respondWith({ data: [{ id: "gpt-5.6-sol" }, malformed] }),
        readCatalogModelsFn: () => [{ slug: "gpt-5.6-sol", visibility: "list" }],
      });

      expect(result.status).toBe("exposed");
      expect(result.source).toBe("catalog");
    }
  });

  test("a malformed proxy response with no catalog is undeterminable", async () => {
    const result = await collectDefaultModelExposure({
      readConfiguredModelFn: () => "gpt-5.6-sol",
      live,
      fetchFn: respondWith({ data: [{ id: "gpt-5.6-sol" }, {}] }),
      readCatalogModelsFn: () => null,
    });

    expect(result.status).toBe("undeterminable");
    expect(result.source).toBeNull();
  });

  test("a retained hide row is not exposure: the pin Desktop can still show is still reported", async () => {
    const result = await collectDefaultModelExposure({
      readConfiguredModelFn: () => "gpt-5.6-terra",
      live: null,
      // Exactly the shape a disabled bare native leaves behind (see native-model-toggle.test.ts).
      readCatalogModelsFn: () => [
        { slug: "gpt-5.6-terra", visibility: "hide" },
        { slug: "gpt-5.6-sol", visibility: "list" },
      ],
    });

    expect(result.status).toBe("not_exposed");
    expect(result.source).toBe("catalog");
    expect(result.detail).not.toContain("/v1/models");
  });

  test("the default live fetch reads locally and falls back when the response crosses its byte cap", async () => {
    let requestCount = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        requestCount += 1;
        if (requestCount === 1) return Response.json({ data: [{ id: "gpt-5.6-sol" }] });
        return Response.json({
          data: [{ id: "gpt-5.6-sol" }],
          padding: "x".repeat(8 * 1024 * 1024),
        });
      },
    });

    try {
      const liveServer = { pid: 4321, port: server.port, source: "config" as const };
      const fromProxy = await collectDefaultModelExposure({
        readConfiguredModelFn: () => "gpt-5.6-sol",
        live: liveServer,
        readCatalogModelsFn: () => null,
      });
      expect(fromProxy.status).toBe("exposed");
      expect(fromProxy.source).toBe("proxy");

      const fromCatalog = await collectDefaultModelExposure({
        readConfiguredModelFn: () => "gpt-5.6-sol",
        live: liveServer,
        readCatalogModelsFn: () => [{ slug: "gpt-5.6-sol", visibility: "list" }],
      });
      expect(fromCatalog.status).toBe("exposed");
      expect(fromCatalog.source).toBe("catalog");
      expect(requestCount).toBe(2);
    } finally {
      await server.stop(true);
    }
  });

  test("the default live fetch does not follow redirects", async () => {
    let redirectedRequests = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        if (new URL(request.url).pathname === "/redirected") {
          redirectedRequests += 1;
          return Response.json({ data: [{ id: "gpt-5.6-sol" }] });
        }
        return Response.redirect(new URL("/redirected", request.url), 302);
      },
    });

    try {
      const result = await collectDefaultModelExposure({
        readConfiguredModelFn: () => "gpt-5.6-sol",
        live: { pid: 4321, port: server.port, source: "config" },
        readCatalogModelsFn: () => [{ slug: "gpt-5.6-sol", visibility: "list" }],
      });

      expect(result.status).toBe("exposed");
      expect(result.source).toBe("catalog");
      expect(redirectedRequests).toBe(0);
    } finally {
      await server.stop(true);
    }
  });
});


describe("doctor desktop supervision projection", () => {
  test.each(["live", "local-supervision-override", "stale"] as const)("%s uses Desktop recovery without service or restore hints", async source => {
    const home = mkdtempSync(join(tmpdir(), "ocx-doctor-supervision-"));
    const previousHome = process.env.OPENCODEX_HOME;
    const previousCodexHome = process.env.CODEX_HOME;
    const previousExitCode = process.exitCode;
    const restore: Array<() => void> = [];
    try {
      const codexHome = join(home, "codex");
      mkdirSync(codexHome);
      process.env.OPENCODEX_HOME = home;
      process.env.CODEX_HOME = codexHome;
      writeFileSync(join(home, "config.json"), JSON.stringify({ ...getDefaultConfig(), port: 9, codexAutoStart: false }));
      const health = startupHealth.deriveStartupHealth({ routingKind: "opencodex-local", platform: "darwin",
        autostartEnabled: true, serviceInstalled: false, serviceViable: false, serviceEnabled: false,
        serviceRunning: false, serviceStale: false, serviceConflict: false, serviceSupported: true,
        shimInstalled: false, shimHealthy: false, diagnosticStale: source === "stale",
        desktop: { owned: false, loginEnabled: false, running: true, viable: false,
          supervisor: { supervisorPid: 3131, runtimePid: 4242, app: "/fixture/opencodex-desktop" } } });
      const old = { ...health, desktop: undefined, recommendedAction: undefined, recommendedCommand: "ocx service install" };
      const logs: string[] = [];
      const log = spyOn(console, "log").mockImplementation((...args: unknown[]) => logs.push(args.map(String).join(" ")));
      restore.push(() => log.mockRestore());
      const fetch = spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 503 }));
      restore.push(() => fetch.mockRestore());
      const live = spyOn(proxyLiveness, "findLiveProxy").mockResolvedValue({ pid: 4242, port: 9, source: "runtime" });
      restore.push(() => live.mockRestore());
      const liveStartup = spyOn(cliStatus, "fetchLiveStartupHealth").mockResolvedValue(source === "local-supervision-override" ? old : health);
      restore.push(() => liveStartup.mockRestore());
      let localCalls = 0;
      const collect = spyOn(startupHealth, "collectStartupHealth").mockImplementation(() => { localCalls++; return health; });
      restore.push(() => collect.mockRestore());
      let probes = 0;
      const inspect = spyOn(desktopSupervision, "inspectDesktopSupervision").mockImplementation(deps => {
        expect(deps?.targetPid).toBe(4242);
        probes++;
        return { kind: "desktop", supervisorPid: 3131, runtimePid: 4242, app: "/fixture/opencodex-desktop", proxy: "/fixture/ocx" };
      });
      restore.push(() => inspect.mockRestore());
      await runDoctor([]);
      const hint = logs.find(line => line.includes("without persistent startup protection"));
      expect(hint).toContain(health.recommendedAction!);
      expect(hint).not.toContain("ocx service install");
      expect(hint).not.toContain("ocx restore");
      expect(probes).toBe(source === "local-supervision-override" ? 1 : 0);
      expect(localCalls).toBe(source === "local-supervision-override" ? 1 : 0);
    } finally {
      for (const cleanup of restore.reverse()) cleanup();
      process.exitCode = previousExitCode;
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousHome;
      if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousCodexHome;
      removeTreeWithRetry(home);
    }
  }, STORE_BUDGET_MS);
});
