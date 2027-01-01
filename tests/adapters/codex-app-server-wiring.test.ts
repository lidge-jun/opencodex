import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CODEX_APP_SERVER_SIWC_ROTATION_BLOCKED,
  CODEX_APP_SERVER_IDENTITY_URL,
  createCodexAppServerAdapter,
  removeCodexAppServerProfile,
} from "../../src/adapters/codex-app-server/index";
import { ensureCodexAppServerProfile, selectCodexAppServerProfile } from "../../src/adapters/codex-app-server/profiles";
import { createCodexAppServerWorkspace } from "../../src/adapters/codex-app-server/workspace";
import { createRegisteredAdapter, getAdapterDefinition } from "../../src/adapters/registry";
import { buildInitProviders } from "../../src/cli/init";
import { sanitizeAgyAcpForLoad } from "../../src/config/load-degrade";
import { codexAppServerConfigIssues } from "../../src/config/schema/codex-app-server-references";
import { isNonReplayableResponse } from "../../src/lib/upstream-retry";
import { isApiKeyPoolProvider } from "../../src/providers/account-pool/unified-pool-contract";
import { deriveKeyLoginMap } from "../../src/providers/derive";
import { getProviderRegistryEntry } from "../../src/providers/registry";
import { handleCodexAppServerRoutes } from "../../src/server/management/codex-app-server-routes";
import type { ManagementContext } from "../../src/server/management/context";
import { handleProviderKeyRoutes } from "../../src/server/management/provider-key-routes";
import { codexAppServerPreflightResponse } from "../../src/server/responses/vibe-acp-preflight";
import type { IncomingMeta } from "../../src/adapters/base";
import { createTranslatorBudget } from "../../src/lib/translator-budget";
import { parseRequest } from "../../src/responses/parser";
import type { AdapterEvent, OcxConfig } from "../../src/types";
import { repoPath, repoRoot } from "../helpers/repo-root";

function makeConfig(maskEmails = true): OcxConfig {
  return {
    port: 10100,
    hostname: "127.0.0.1",
    defaultProvider: "openai",
    providers: {
      "codex-app-server": {
        adapter: "codex-app-server",
        baseUrl: CODEX_APP_SERVER_IDENTITY_URL,
        authMode: "key",
        keyOptional: true,
        liveModels: false,
      },
    },
    privacy: { maskEmails },
  } as unknown as OcxConfig;
}

function makeCtx(
  url: string,
  options: {
    method?: string;
    body?: unknown;
    config?: OcxConfig;
    trustedLoopbackIngress?: boolean;
    principal?: ManagementContext["principal"];
    headers?: Record<string, string>;
  } = {},
): ManagementContext {
  const req = new Request(url, {
    method: options.method ?? "GET",
    headers: {
      ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(options.headers ?? {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  return {
    req,
    url: new URL(url),
    config: options.config ?? makeConfig(),
    deps: {},
    version: "test",
    principal: options.principal ?? "admin-token",
    trustedLoopbackIngress: options.trustedLoopbackIngress ?? true,
    guiSessionIssuance: null,
    convergeCodexCatalog: async () => ({ status: "skipped", reason: "not-requested", retryable: false }),
    syncClaudeAgentDefsBestEffort: async () => {},
  };
}

describe("codex-app-server live wiring", () => {
  let rootDir: string;
  let configDir: string;
  let profilesRoot: string;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), "ocx-codex-app-wire-"));
    chmodSync(rootDir, 0o700);
    configDir = join(rootDir, "config");
    profilesRoot = join(rootDir, "profiles");
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  test("registers codex-app-server as a separate preset & live adapter outside API-key pools", () => {
    const entry = getProviderRegistryEntry("codex-app-server");
    expect(entry).toBeDefined();
    expect(entry?.id).toBe("codex-app-server");
    expect(entry?.adapter).toBe("codex-app-server");
    expect(entry?.baseUrl).toBe(CODEX_APP_SERVER_IDENTITY_URL);
    expect(entry?.liveModels).toBe(false);
    expect(entry?.keyOptional).toBe(true);
    expect(entry?.models).toContain(entry?.defaultModel);

    // Distinct from openai (Codex OAuth)
    const openai = getProviderRegistryEntry("openai");
    expect(openai?.adapter).toBe("openai-responses");
    expect(openai?.id).not.toBe(entry?.id);

    expect(getAdapterDefinition("codex-app-server")).toBeDefined();
    const adapter = createRegisteredAdapter({
      adapter: "codex-app-server",
      baseUrl: CODEX_APP_SERVER_IDENTITY_URL,
      authMode: "key",
      keyOptional: true,
    });
    expect(adapter.name).toBe("codex-app-server");
    expect(typeof adapter.runTurn).toBe("function");

    expect(isApiKeyPoolProvider("codex-app-server", {
      adapter: "codex-app-server",
      baseUrl: CODEX_APP_SERVER_IDENTITY_URL,
      authMode: "key",
      keyOptional: true,
    })).toBe(false);
  });

  test("rejects non-local callers on /api/codex-app-server/accounts and /quota", async () => {
    const remoteRes = await handleCodexAppServerRoutes(
      makeCtx("http://127.0.0.1:10100/api/codex-app-server/accounts", { trustedLoopbackIngress: false }),
      { configDir, profilesRoot },
    );
    expect(remoteRes?.status).toBe(403);

    const forwardedRes = await handleCodexAppServerRoutes(
      makeCtx("http://127.0.0.1:10100/api/codex-app-server/quota", {
        headers: { "x-forwarded-for": "203.0.113.10" },
      }),
      { configDir, profilesRoot },
    );
    expect(forwardedRes?.status).toBe(403);
  });

  test("manages isolated profiles with D18 optional labels, real account/read email, and D8 SIWC guard", async () => {
    const deps = {
      configDir,
      profilesRoot,
      resolveBinary: () => undefined,
      probeUsage: async (options: { profile: { name: string } }) => ({
        status: "ok" as const,
        profileName: options.profile.name,
        authKind: "siwc" as const,
        email: "alice.dev@example.com",
        planType: "pro",
        fiveHour: { percent: 22, remainingPercent: 78, windowMinutes: 300, resetAt: 1_900_000_000_000 },
        quota: null,
        updatedAt: 1_800_000_000_000,
      }),
    };

    // 1. Add profile with optional D18 label
    const addRes = await handleCodexAppServerRoutes(
      makeCtx("http://127.0.0.1:10100/api/codex-app-server/accounts", {
        method: "POST",
        body: { action: "add", name: "work-main", label: "Work Pro" },
      }),
      deps,
    );
    expect(addRes?.status).toBe(201);
    const added = await addRes!.json() as {
      profiles: Array<{ name: string; label: string | null; authKind: string; email: string | null }>;
      siwcRotationBlocked: boolean;
      selectionMode: string;
    };
    expect(added.siwcRotationBlocked).toBe(true);
    expect(added.selectionMode).toBe("manual");
    expect(added.profiles).toHaveLength(1);
    expect(added.profiles[0]).toMatchObject({ name: "work-main", label: "Work Pro", authKind: "none", email: null });

    // Seed read-only SIWC auth.json inside isolated profile
    writeFileSync(
      join(profilesRoot, "work-main", "auth.json"),
      JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: "test-token" } }),
      { mode: 0o600 },
    );

    // 2. Duplicate rejected with 409, reserved "default" rejected with 400
    const dupRes = await handleCodexAppServerRoutes(
      makeCtx("http://127.0.0.1:10100/api/codex-app-server/accounts", {
        method: "POST",
        body: { action: "add", name: "work-main" },
      }),
      deps,
    );
    expect(dupRes?.status).toBe(409);

    const reservedRes = await handleCodexAppServerRoutes(
      makeCtx("http://127.0.0.1:10100/api/codex-app-server/accounts", {
        method: "POST",
        body: { action: "add", name: "default" },
      }),
      deps,
    );
    expect(reservedRes?.status).toBe(400);

    // 3. D8 SIWC no-rotation guard refuses auto_rotate, pool_failover, multi-candidate, and OpenAI pool fallback
    for (const forbiddenBody of [
      { action: "use", name: "work-main", selectionMode: "auto_rotate" },
      { action: "use", name: "work-main", selectionMode: "round_robin" },
      { action: "use", name: "work-main", triggeredBy: "quota_exhausted" },
      { action: "use", name: "work-main", candidateProfiles: ["work-main", "backup"] },
      { action: "use", name: "work-main", allowOpenAiCodexPoolFallback: true },
      { action: "rotate", name: "work-main" },
    ]) {
      const blocked = await handleCodexAppServerRoutes(
        makeCtx("http://127.0.0.1:10100/api/codex-app-server/accounts", {
          method: "POST",
          body: forbiddenBody,
        }),
        deps,
      );
      expect(blocked?.status).toBe(403);
      const body = await blocked!.json() as { code: string; retryable: boolean };
      expect(body.code).toBe(CODEX_APP_SERVER_SIWC_ROTATION_BLOCKED);
      expect(body.retryable).toBe(false);
    }

    // 4. Manual single-profile selection succeeds
    const useRes = await handleCodexAppServerRoutes(
      makeCtx("http://127.0.0.1:10100/api/codex-app-server/accounts", {
        method: "POST",
        body: { action: "use", name: "work-main" },
      }),
      deps,
    );
    expect(useRes?.status).toBe(200);
    const used = await useRes!.json() as { selected: string; profiles: Array<{ authKind: string }> };
    expect(used.selected).toBe("work-main");
    expect(used.profiles[0]?.authKind).toBe("siwc");

    // 5. Quota endpoint enforces D8 against ?selectionMode=auto_rotate / ?rotate=1
    const rotatedQuota = await handleCodexAppServerRoutes(
      makeCtx("http://127.0.0.1:10100/api/codex-app-server/quota?rotate=1"),
      deps,
    );
    expect(rotatedQuota?.status).toBe(403);
    expect((await rotatedQuota!.json() as { code: string }).code).toBe(CODEX_APP_SERVER_SIWC_ROTATION_BLOCKED);

    // 6. Quota endpoint returns real account/read email (unmasked when explicitly configured) + D18 label
    const quotaRes = await handleCodexAppServerRoutes(
      makeCtx("http://127.0.0.1:10100/api/codex-app-server/quota", { config: makeConfig(false) }),
      deps,
    );
    expect(quotaRes?.status).toBe(200);
    const quotaBody = await quotaRes!.json() as {
      profile: string;
      label: string | null;
      email: string | null;
      planType: string | null;
      status: string;
    };
    expect(quotaBody).toMatchObject({
      profile: "work-main",
      label: "Work Pro",
      email: "alice.dev@example.com",
      planType: "pro",
      status: "ok",
    });

    // GET /accounts projects cached email (masked by default under fail-closed privacy settings)
    const maskedList = await handleCodexAppServerRoutes(
      makeCtx("http://127.0.0.1:10100/api/codex-app-server/accounts", { config: makeConfig(true) }),
      deps,
    );
    const maskedJson = await maskedList!.json() as { profiles: Array<{ email: string | null; planType: string | null }> };
    expect(maskedJson.profiles[0]?.email).toBe("a***v@example.com");
    expect(maskedJson.profiles[0]?.planType).toBe("pro");

    // 7. Update & clear D18 label
    const relabelRes = await handleCodexAppServerRoutes(
      makeCtx("http://127.0.0.1:10100/api/codex-app-server/accounts", {
        method: "POST",
        body: { action: "label", name: "work-main", label: "Team Seat" },
      }),
      deps,
    );
    expect(relabelRes?.status).toBe(200);
    expect((await relabelRes!.json() as { profiles: Array<{ label: string | null }> }).profiles[0]?.label).toBe("Team Seat");

    // 8. Removing profile purges label + cached email so recreating slug never inherits stale identity
    const rmRes = await handleCodexAppServerRoutes(
      makeCtx("http://127.0.0.1:10100/api/codex-app-server/accounts", {
        method: "POST",
        body: { action: "remove", name: "work-main" },
      }),
      deps,
    );
    expect(rmRes?.status).toBe(200);
    expect((await rmRes!.json() as { profiles: unknown[]; selected: string | null })).toMatchObject({
      profiles: [],
      selected: null,
    });

    const reAddRes = await handleCodexAppServerRoutes(
      makeCtx("http://127.0.0.1:10100/api/codex-app-server/accounts", {
        method: "POST",
        body: { action: "add", name: "work-main" },
      }),
      deps,
    );
    expect(reAddRes?.status).toBe(201);
    expect((await reAddRes!.json() as { profiles: Array<{ label: string | null; email: string | null }> }).profiles[0])
      .toMatchObject({ label: null, email: null });
  });

  test("enforces D8 structurally in config combos and non-replayable preflight (P1-3)", async () => {
    const comboIssues = codexAppServerConfigIssues({
      providers: {
        "codex-app-server": { adapter: "codex-app-server", baseUrl: CODEX_APP_SERVER_IDENTITY_URL, authMode: "key", keyOptional: true },
        openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward" },
      },
      combos: {
        bad: {
          targets: [
            { provider: "codex-app-server", model: "gpt-5.4" },
            { provider: "openai", model: "gpt-5.4" },
          ],
        },
      },
    });
    expect(comboIssues.length).toBeGreaterThan(0);

    const preflight = codexAppServerPreflightResponse({
      adapterName: "codex-app-server",
      requestHeaders: new Headers(),
      forwardHeaders: new Headers(),
      body: {},
      comboAttempt: true,
      logCtx: {},
    } as Parameters<typeof codexAppServerPreflightResponse>[0]);
    expect(preflight?.status).toBe(403);
    expect(isNonReplayableResponse(preflight!)).toBe(true);
    const previous = process.env.OPENCODEX_HOME;
    try {
      process.env.OPENCODEX_HOME = configDir;
      const profile = await ensureCodexAppServerProfile("local");
      selectCodexAppServerProfile("local");
      const check = () => codexAppServerPreflightResponse({
        adapterName: "codex-app-server", provider: undefined, requestHeaders: new Headers(), forwardHeaders: new Headers(),
        body: {}, comboAttempt: false, internalDecisionCall: true, subagentFallback: false, logCtx: { provider: "", model: "" },
      });
      expect(check()?.status).toBe(403);
      writeFileSync(join(profile.codexHome, "auth.json"), JSON.stringify({ auth_mode: "apikey" }));
      expect(check()).toBeUndefined();
      const other = await ensureCodexAppServerProfile("protected");
      writeFileSync(join(other.codexHome, "auth.json"), JSON.stringify({ auth_mode: "chatgpt" }));
      let launches = 0;
      const adapter = createCodexAppServerAdapter(makeConfig().providers["codex-app-server"]!, {
        resolveBinary: () => { launches++; return undefined; },
      });
      const dispatch = async (flags: Partial<IncomingMeta>, target = adapter) => {
        const events: AdapterEvent[] = [];
        await target.runTurn!(parseRequest({ model: "gpt-5.4", input: "hello" }), {
          headers: new Headers(), translatorBudget: createTranslatorBudget(), ...flags,
        }, event => events.push(event));
        return events;
      };
      const blocked = [{ type: "error", status: 403, code: CODEX_APP_SERVER_SIWC_ROTATION_BLOCKED, retryable: false }];
      selectCodexAppServerProfile("protected");
      for (const flags of [{ internalDecisionCall: true }, { subagentFallback: true }, { policyRoute: true }]) {
        expect(await dispatch(flags)).toMatchObject(blocked);
      }
      expect(check()?.status).toBe(403);
      expect(launches).toBe(0);
      selectCodexAppServerProfile("local");
      expect(await dispatch({ comboAttempt: true })).toMatchObject(blocked);
      expect(await dispatch({ internalDecisionCall: true })).toMatchObject([{ code: "codex_app_server_unavailable" }]);
      expect(launches).toBe(1);
      const alternate = await ensureCodexAppServerProfile("alternate");
      writeFileSync(join(alternate.codexHome, "auth.json"), JSON.stringify({ auth_mode: "apikey" }));
      let workspacePath: string | undefined;
      let spawns = 0;
      const racing = createCodexAppServerAdapter(makeConfig().providers["codex-app-server"]!, {
        resolveBinary: () => process.execPath,
        createWorkspace: async () => {
          const workspace = await createCodexAppServerWorkspace(configDir, rootDir);
          workspacePath = workspace.dir;
          writeFileSync(join(profile.codexHome, "auth.json"), JSON.stringify({ auth_mode: "chatgpt" }));
          selectCodexAppServerProfile("alternate");
          return workspace;
        },
        spawn: () => { spawns++; throw new Error("unexpected spawn"); },
      });
      expect(await dispatch({ internalDecisionCall: true }, racing)).toMatchObject(blocked);
      expect(spawns).toBe(0);
      expect(workspacePath).toBeDefined();
      expect(existsSync(workspacePath!)).toBe(false);
      selectCodexAppServerProfile("local");
      expect(check()?.status).toBe(403);
      expect(await dispatch({ internalDecisionCall: true })).toMatchObject(blocked);
      expect(launches).toBe(1);
    } finally {
      if (previous === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previous;
    }
  });

  test("prevents stale email revival on concurrent probe removal, manual deletion, and hides raw paths (P1-4, P1-5)", async () => {
    const addRes = await handleCodexAppServerRoutes(
      makeCtx("http://127.0.0.1:10100/api/codex-app-server/accounts", {
        method: "POST",
        body: { action: "add", name: "race-prof", label: "Race" },
      }),
      { configDir, profilesRoot, resolveBinary: () => undefined },
    );
    expect(addRes?.status).toBe(201);
    writeFileSync(
      join(profilesRoot, "race-prof", "auth.json"),
      JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: "t" } }),
      { mode: 0o600 },
    );
    await handleCodexAppServerRoutes(
      makeCtx("http://127.0.0.1:10100/api/codex-app-server/accounts", {
        method: "POST",
        body: { action: "use", name: "race-prof" },
      }),
      { configDir, profilesRoot, resolveBinary: () => undefined },
    );

    // Simulate removal while quota probe is in flight: probe completes AFTER remove
    await handleCodexAppServerRoutes(
      makeCtx("http://127.0.0.1:10100/api/codex-app-server/quota"),
      {
        configDir,
        profilesRoot,
        probeUsage: async options => {
          removeCodexAppServerProfile("race-prof", { configDir, profilesRoot });
          return {
            status: "ok",
            profileName: options.profile.name,
            authKind: "siwc",
            email: "stale@example.com",
            planType: "pro",
            quota: null,
            updatedAt: Date.now(),
          };
        },
      },
    );

    // Re-adding the same slug must NOT inherit stale@example.com
    const reAdded = await handleCodexAppServerRoutes(
      makeCtx("http://127.0.0.1:10100/api/codex-app-server/accounts", {
        method: "POST",
        body: { action: "add", name: "race-prof" },
      }),
      { configDir, profilesRoot, resolveBinary: () => undefined },
    );
    expect(reAdded?.status).toBe(201);
    const reAddedBody = await reAdded!.json() as { profiles: Array<{ name: string; email: string | null; label: string | null }> };
    expect(reAddedBody.profiles.find(p => p.name === "race-prof")).toMatchObject({ email: null, label: null });

    // Unwritable root must never leak filesystem paths in HTTP error
    const readOnlyRoot = join(rootDir, "ro-root");
    writeFileSync(readOnlyRoot, "not-a-dir", { mode: 0o600 });
    const errRes = await handleCodexAppServerRoutes(
      makeCtx("http://127.0.0.1:10100/api/codex-app-server/accounts", {
        method: "POST",
        body: { action: "add", name: "cannot-create" },
      }),
      { configDir, profilesRoot: readOnlyRoot, resolveBinary: () => undefined },
    );
    expect(errRes?.status).toBe(400);
    const errText = await errRes!.text();
    expect(errText).toContain("profile_create_failed");
    expect(errText).not.toContain(readOnlyRoot);
  });

  test("repairs forbidden codex-app-server fields on load, refuses /api/providers/keys, excludes key-login, and keeps invalid add atomic", async () => {
    // Load-degrade repairs forbidden apiKey / subagentModelFallback leaves without discarding sibling providers
    const warnings: string[] = [];
    const candidate: Record<string, unknown> = {
      providers: {
        "codex-app-server": {
          adapter: "codex-app-server",
          baseUrl: CODEX_APP_SERVER_IDENTITY_URL,
          authMode: "key",
          apiKey: "sk-forbidden-key",
          apiKeyPool: [{ id: "k1", key: "sk-pool" }],
        },
        openrouter: {
          adapter: "openai-chat",
          baseUrl: "https://openrouter.ai/api/v1",
          authMode: "key",
          apiKey: "sk-keep-me",
        },
      },
      subagentModelFallback: ["codex-app-server/gpt-5.4", "openrouter/gpt-5.4"],
    };
    sanitizeAgyAcpForLoad(candidate, msg => warnings.push(msg));
    expect(warnings.length).toBeGreaterThan(0);
    const providers = candidate.providers as Record<string, Record<string, unknown>>;
    expect(providers["codex-app-server"]?.apiKey).toBeUndefined();
    expect(providers["codex-app-server"]?.apiKeyPool).toBeUndefined();
    expect(providers.openrouter?.apiKey).toBe("sk-keep-me");
    expect(candidate.subagentModelFallback).toEqual(["openrouter/gpt-5.4"]);

    // POST /api/providers/keys refuses codex-app-server with 400
    const keyRes = await handleProviderKeyRoutes(
      makeCtx("http://127.0.0.1:10100/api/providers/keys", {
        method: "POST",
        body: { name: "codex-app-server", key: "sk-should-reject" },
      }),
    );
    expect(keyRes?.status).toBe(400);

    // Excluded from key-login map (CLI owns isolated profile sign-in)
    expect(Object.hasOwn(deriveKeyLoginMap(), "codex-app-server")).toBe(false);

    // Invalid label on add fails BEFORE creating the directory, so retry succeeds cleanly
    const badLabel = await handleCodexAppServerRoutes(
      makeCtx("http://127.0.0.1:10100/api/codex-app-server/accounts", {
        method: "POST",
        body: { action: "add", name: "atomic-prof", label: "x".repeat(120) },
      }),
      { configDir, profilesRoot, resolveBinary: () => undefined },
    );
    expect(badLabel?.status).toBe(400);
    const retryGood = await handleCodexAppServerRoutes(
      makeCtx("http://127.0.0.1:10100/api/codex-app-server/accounts", {
        method: "POST",
        body: { action: "add", name: "atomic-prof", label: "Valid" },
      }),
      { configDir, profilesRoot, resolveBinary: () => undefined },
    );
    expect(retryGood?.status).toBe(201);
  });

  test("ocx init completes cleanly for codex-app-server without prompting for or saving an API key", async () => {
    const providers = buildInitProviders();
    const index = providers.findIndex(p => p.id === "codex-app-server");
    expect(index).toBeGreaterThanOrEqual(0);
    const home = mkdtempSync(join(tmpdir(), "ocx-init-codex-app-"));
    mkdirSync(join(home, "native"));
    const steps: Array<[string, string]> = [
      ["Select default provider (number):", String(index + 1)],
      ["Default model", ""],
      ["Proxy port [10100]:", ""],
      ["Inject into Codex config.toml? [Y/n]:", "n"],
      ["Install Codex autostart shim? [Y/n]:", "n"],
    ];
    const proc = Bun.spawn(
      [process.execPath, "--eval", `import {runInit} from ${JSON.stringify(repoPath("src", "cli", "init.ts"))}; await runInit();`],
      {
        cwd: repoRoot(),
        env: {
          ...process.env,
          OPENCODEX_HOME: home,
          CODEX_HOME: join(home, "native"),
          HOME: home,
          USERPROFILE: home,
          APPDATA: join(home, "appdata"),
          LOCALAPPDATA: join(home, "localappdata"),
          XDG_CONFIG_HOME: join(home, "xdg"),
        },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const stderr = new Response(proc.stderr).text();
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let output = "", cursor = 0, answered = 0;
    const timer = setTimeout(() => proc.kill(), 20_000);
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        output += decoder.decode(value, { stream: true });
        for (let next = steps[answered]; next; next = steps[answered]) {
          const at = output.indexOf(next[0], cursor);
          if (at < 0) break;
          cursor = at + next[0].length;
          answered++;
          proc.stdin.write(`${next[1]}\n`);
          await proc.stdin.flush();
        }
      }
      const exitCode = await proc.exited;
      expect(exitCode, await stderr).toBe(0);
      expect(answered).toBe(steps.length);
      const selectedSection = output.slice(output.indexOf("📡 Codex (App Server)"));
      expect(selectedSection).toContain("ocx account codex-app-server add <name>");
      expect(selectedSection).not.toContain("API key (paste");
      const configPath = join(home, "config.json");
      expect(existsSync(configPath)).toBe(true);
      const saved = JSON.parse(readFileSync(configPath, "utf8")) as {
        defaultProvider?: string;
        providers?: Record<string, { adapter?: string; apiKey?: string }>;
      };
      expect(saved.defaultProvider).toBe("codex-app-server");
      expect(saved.providers?.["codex-app-server"]?.adapter).toBe("codex-app-server");
      expect(saved.providers?.["codex-app-server"]?.apiKey).toBeUndefined();
    } finally {
      clearTimeout(timer);
      if (proc.exitCode === null) proc.kill();
      await proc.exited;
      reader.releaseLock();
      rmSync(home, { recursive: true, force: true });
    }
  }, 15_000);
});
