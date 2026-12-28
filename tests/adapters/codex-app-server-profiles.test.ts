import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CODEX_APP_SERVER_PROFILES_DIR,
  buildCodexAppServerEnv,
  ensureCodexAppServerProfile,
  getCodexAppServerProfile,
  getSelectedCodexAppServerProfile,
  isDeniedCodexAppServerEnvKey,
  listCodexAppServerProfiles,
  readProfileAuthKind,
  removeCodexAppServerProfile,
  resolveProfilesRoot,
  selectCodexAppServerProfile,
  validCodexAppServerProfileName,
} from "../../src/adapters/codex-app-server/profiles";
import {
  CODEX_APP_SERVER_SIWC_ROTATION_BLOCKED,
  assertManualProfileSelection,
  codexAppServerTurnPolicyRefusal,
  evaluateSiwcRotationPolicy,
} from "../../src/adapters/codex-app-server/policy";

describe("codex-app-server multi-CODEX_HOME profiles", () => {
  let rootTmp: string;
  let configDir: string;
  let fakeDefaultCodexHome: string;

  beforeEach(() => {
    rootTmp = mkdtempSync(join(tmpdir(), "ocx-cas-profiles-"));
    configDir = join(rootTmp, "ocx-config");
    fakeDefaultCodexHome = join(rootTmp, "user-home", ".codex");
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    mkdirSync(fakeDefaultCodexHome, { recursive: true, mode: 0o700 });
    writeFileSync(join(fakeDefaultCodexHome, "auth.json"), JSON.stringify({ tokens: { access_token: "default-home-token" } }), { mode: 0o600 });
  });

  afterEach(() => {
    rmSync(rootTmp, { recursive: true, force: true });
  });

  test("validates strict profile slugs and reserves default", () => {
    expect(validCodexAppServerProfileName("work")).toBe(true);
    expect(validCodexAppServerProfileName("team-alpha-2")).toBe(true);
    expect(validCodexAppServerProfileName("default")).toBe(false);
    expect(validCodexAppServerProfileName("../escape")).toBe(false);
    expect(validCodexAppServerProfileName("Upper")).toBe(false);
    expect(validCodexAppServerProfileName("a_b")).toBe(false);
    expect(validCodexAppServerProfileName("")).toBe(false);
  });

  test("isolates named profiles cleanly from default ~/.codex without touching default auth.json", async () => {
    const profile = await ensureCodexAppServerProfile("work", {
      configDir,
      defaultCodexHome: fakeDefaultCodexHome,
    });
    expect(profile.name).toBe("work");
    expect(profile.codexHome).toBe(join(resolveProfilesRoot(configDir), "work"));
    expect(profile.codexHome).not.toBe(fakeDefaultCodexHome);
    expect(profile.codexHome.startsWith(join(configDir, CODEX_APP_SERVER_PROFILES_DIR))).toBe(true);

    if (process.platform !== "win32") {
      expect(lstatSync(profile.codexHome).mode & 0o077).toBe(0);
    }

    // Default ~/.codex/auth.json stays completely untouched
    const untouched = JSON.parse(readFileSync(join(fakeDefaultCodexHome, "auth.json"), "utf8"));
    expect(untouched.tokens.access_token).toBe("default-home-token");

    // Named profile starts with no auth.json written by opencodex
    expect(readProfileAuthKind(profile.codexHome)).toBe("none");
  });

  test("rejects any profile root that overlaps default ~/.codex or custom host CODEX_HOME", async () => {
    await expect(
      ensureCodexAppServerProfile("work", {
        configDir,
        profilesRoot: fakeDefaultCodexHome,
        defaultCodexHome: fakeDefaultCodexHome,
      }),
    ).rejects.toThrow(/isolated from default/i);

    const customHostCodex = join(rootTmp, "custom-codex-home");
    mkdirSync(customHostCodex, { recursive: true, mode: 0o700 });
    await expect(
      ensureCodexAppServerProfile("work", {
        configDir,
        profilesRoot: customHostCodex,
        defaultCodexHome: fakeDefaultCodexHome,
        hostCodexHome: customHostCodex,
      }),
    ).rejects.toThrow(/isolated from default/i);
  });

  test("rejects symlinked profile directories and overly permissive POSIX modes", async () => {
    const profilesRoot = resolveProfilesRoot(configDir);
    mkdirSync(profilesRoot, { recursive: true, mode: 0o700 });
    const symlinkTarget = join(rootTmp, "outside-target");
    mkdirSync(symlinkTarget, { recursive: true, mode: 0o700 });
    const link = join(profilesRoot, "linked");
    // A Windows junction still exercises the directory-link guard on standard user accounts.
    try {
      symlinkSync(symlinkTarget, link, "dir");
    } catch (error) {
      if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
      symlinkSync(symlinkTarget, link, "junction");
    }
    expect(lstatSync(link).isSymbolicLink()).toBe(true);

    expect(() =>
      getCodexAppServerProfile("linked", { configDir, defaultCodexHome: fakeDefaultCodexHome }),
    ).toThrow(/symlink|private/i);

    if (process.platform !== "win32") {
      const looseDir = join(profilesRoot, "loose");
      mkdirSync(looseDir, { mode: 0o755 });
      chmodSync(looseDir, 0o755);
      expect(() =>
        getCodexAppServerProfile("loose", { configDir, defaultCodexHome: fakeDefaultCodexHome }),
      ).toThrow(/private/i);
    }
  });

  test("classifies profile auth.json read-only as siwc, api_key, or none", async () => {
    const siwcProfile = await ensureCodexAppServerProfile("siwc-acct", {
      configDir,
      defaultCodexHome: fakeDefaultCodexHome,
    });
    writeFileSync(
      join(siwcProfile.codexHome, "auth.json"),
      JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: "tok", refresh_token: "ref" } }),
      { mode: 0o600 },
    );
    expect(readProfileAuthKind(siwcProfile.codexHome)).toBe("siwc");

    const keyProfile = await ensureCodexAppServerProfile("key-acct", {
      configDir,
      defaultCodexHome: fakeDefaultCodexHome,
    });
    writeFileSync(
      join(keyProfile.codexHome, "auth.json"),
      JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "sk-test-placeholder" }),
      { mode: 0o600 },
    );
    expect(readProfileAuthKind(keyProfile.codexHome)).toBe("api_key");

    const list = listCodexAppServerProfiles({ configDir, defaultCodexHome: fakeDefaultCodexHome });
    expect(list.map(p => `${p.name}:${p.authKind}`)).toEqual(["key-acct:api_key", "siwc-acct:siwc"]);
  });

  test("persists explicit manual profile selection and clears selection on profile removal", async () => {
    await ensureCodexAppServerProfile("alpha", { configDir, defaultCodexHome: fakeDefaultCodexHome });
    await ensureCodexAppServerProfile("beta", { configDir, defaultCodexHome: fakeDefaultCodexHome });

    expect(getSelectedCodexAppServerProfile({ configDir })).toBeUndefined();
    selectCodexAppServerProfile("alpha", { configDir, defaultCodexHome: fakeDefaultCodexHome });
    expect(getSelectedCodexAppServerProfile({ configDir })).toBe("alpha");

    expect(() =>
      selectCodexAppServerProfile("missing", { configDir, defaultCodexHome: fakeDefaultCodexHome }),
    ).toThrow(/unknown/i);

    removeCodexAppServerProfile("alpha", { configDir, defaultCodexHome: fakeDefaultCodexHome });
    expect(getSelectedCodexAppServerProfile({ configDir })).toBeUndefined();
    expect(listCodexAppServerProfiles({ configDir, defaultCodexHome: fakeDefaultCodexHome }).map(p => p.name)).toEqual(["beta"]);
  });

  test("scrubs host credentials and pins isolated CODEX_HOME and CODEX_SQLITE_HOME last", async () => {
    const profile = await ensureCodexAppServerProfile("isolated", {
      configDir,
      defaultCodexHome: fakeDefaultCodexHome,
    });
    const env = buildCodexAppServerEnv(
      profile,
      { tmp: join(rootTmp, "ws-tmp") },
      undefined,
      {
        PATH: "/usr/bin:/bin",
        HOME: "/Users/example",
        OPENAI_API_KEY: "sk-must-not-leak",
        OPENAI_BASE_URL: "http://127.0.0.1:19999/v1",
        CODEX_API_KEY: "sk-codex-must-not-leak",
        CODEX_HOME: fakeDefaultCodexHome,
        CODEX_SQLITE_HOME: fakeDefaultCodexHome,
        OPENCODEX_ADMIN_TOKEN: "secret-admin",
        OCX_API_KEY: "secret-ocx",
        ANTHROPIC_API_KEY: "sk-ant-leak",
        CUSTOM_TOKEN: "secret-token",
      },
    );

    expect(env.CODEX_HOME).toBe(profile.codexHome);
    expect(env.CODEX_SQLITE_HOME).toBe(profile.codexHome);
    expect(env.OCX_SHIM_BYPASS).toBe("1");
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.OPENAI_BASE_URL).toBeUndefined();
    expect(env.CODEX_API_KEY).toBeUndefined();
    expect(env.OPENCODEX_ADMIN_TOKEN).toBeUndefined();
    expect(env.OCX_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.CUSTOM_TOKEN).toBeUndefined();
    expect(env.NO_COLOR).toBe("1");
    expect(isDeniedCodexAppServerEnvKey("OPENAI_API_KEY")).toBe(true);
    expect(isDeniedCodexAppServerEnvKey("CODEX_HOME")).toBe(true);
    expect(isDeniedCodexAppServerEnvKey("PATH")).toBe(false);
  });
});

describe("D8 SIWC no-account-rotation guard", () => {
  test("allows explicit manual selection of a single SIWC profile", () => {
    const verdict = evaluateSiwcRotationPolicy({
      authKind: "siwc",
      selectionMode: "manual",
      profileName: "work",
      candidateProfiles: ["work"],
    });
    expect(verdict.allowed).toBe(true);
    expect(() =>
      assertManualProfileSelection({
        authKind: "siwc",
        selectionMode: "manual",
        profileName: "work",
      }),
    ).not.toThrow();
  });

  test("blocks automatic cycling modes on SIWC accounts", () => {
    for (const selectionMode of ["auto_rotate", "pool_failover", "round_robin", "least_used"] as const) {
      const verdict = evaluateSiwcRotationPolicy({
        authKind: "siwc",
        selectionMode,
        profileName: "work",
        candidateProfiles: ["work", "personal"],
      });
      expect(verdict.allowed).toBe(false);
      if (!verdict.allowed) {
        expect(verdict.status).toBe(403);
        expect(verdict.errorType).toBe("permission_error");
        expect(verdict.code).toBe(CODEX_APP_SERVER_SIWC_ROTATION_BLOCKED);
        expect(verdict.retryable).toBe(false);
      }
    }
  });

  test("fails closed on unknown auth kind and blocks quota/rate-limit triggered failover", () => {
    const unknownAuto = evaluateSiwcRotationPolicy({
      authKind: "unknown",
      selectionMode: "auto_rotate",
      profileName: "work",
    });
    expect(unknownAuto.allowed).toBe(false);

    const quotaTriggered = evaluateSiwcRotationPolicy({
      authKind: "siwc",
      selectionMode: "manual",
      profileName: "backup",
      triggeredBy: "quota_exhausted",
    });
    expect(quotaTriggered.allowed).toBe(false);

    const multiCandidate = evaluateSiwcRotationPolicy({
      authKind: "siwc",
      selectionMode: "manual",
      profileName: "work",
      candidateProfiles: ["work", "backup"],
    });
    expect(multiCandidate.allowed).toBe(false);
  });

  test("blocks automatic failover in turn policy and refuses fallback into openai-codex OAuth pool", () => {
    const refusal = codexAppServerTurnPolicyRefusal({
      authKind: "siwc",
      selectionMode: "pool_failover",
      profileName: "work",
    });
    expect(refusal?.code).toBe(CODEX_APP_SERVER_SIWC_ROTATION_BLOCKED);
    expect(refusal?.status).toBe(403);

    const poolFallback = codexAppServerTurnPolicyRefusal({
      authKind: "siwc",
      selectionMode: "manual",
      profileName: "work",
      allowOpenAiCodexPoolFallback: true,
    });
    expect(poolFallback?.code).toBe(CODEX_APP_SERVER_SIWC_ROTATION_BLOCKED);
  });
});
