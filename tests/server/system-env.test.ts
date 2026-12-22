import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import { repoPath } from "../helpers/repo-root";
import type { OcxConfig } from "../../src/types";
import {
  cleanStaleSystemEnv,
  getShellEnvFilePath,
  injectSystemEnv,
  installShellHook,
  revertSystemEnv,
} from "../../src/server/system-env";
import {
  getShellEnvFilePath as shellEnvFilePath,
  installShellHook as shellInstallHook,
} from "../../src/server/system-env-shell";
import { claudeKeychainReader } from "../../src/oauth/claude-keychain-read";
import { buildClaudeEnv } from "../../src/cli/claude";
import * as catalog from "../../src/codex/catalog";
import * as claudeVersion from "../../src/claude/subagent-force-status";

const originalFetch = globalThis.fetch;
const originalPlatform = process.platform;

const baseConfig = {
  port: 4096,
  providers: {},
  defaultProvider: "test",
  claudeCode: { systemEnv: true },
} satisfies OcxConfig;

let execSpy: ReturnType<typeof spyOn>;
// The darwin-simulating cases must never reach the real Keychain: on a Mac they would spawn
// `security` and could raise an unlock prompt. "unknown" is what a host without the item reports.
let probeSpy: ReturnType<typeof spyOn>;
let execFileSpy: ReturnType<typeof spyOn>;
let readSpy: ReturnType<typeof spyOn>;
let writeSpy: ReturnType<typeof spyOn>;
let unlinkSpy: ReturnType<typeof spyOn>;
let mkdirSpy: ReturnType<typeof spyOn>;
let trackingFile: string | undefined;
let launchctlBaseUrl: string | undefined;
let launchctlEnvValues: Record<string, string | undefined>;

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, "platform", { configurable: true, value: platform });
}

function tracking(port = 4567): string {
  return JSON.stringify({ pid: 123, port, injectedAt: "2026-07-11T00:00:00.000Z" });
}

function launchctlCommands(): string[] {
  return execFileSpy.mock.calls
    .filter(call => call[0] === "/bin/launchctl")
    .map(call => `launchctl ${(call[1] as string[]).join(" ")}`);
}

beforeEach(() => {
  setPlatform("darwin");
  probeSpy = spyOn(claudeKeychainReader, "probe").mockResolvedValue("unknown");
  trackingFile = undefined;
  launchctlBaseUrl = undefined;
  launchctlEnvValues = {};
  globalThis.fetch = mock(async () => new Response("ok")) as unknown as typeof fetch;

  execSpy = spyOn(childProcess, "execSync").mockImplementation((() => Buffer.alloc(0)) as typeof childProcess.execSync);
  execFileSpy = spyOn(childProcess, "execFileSync").mockImplementation(((file: string, args?: readonly string[]) => {
    if (file === "/bin/launchctl" && args?.[0] === "getenv") {
      const name = args[1];
      if (name === "ANTHROPIC_BASE_URL") return launchctlBaseUrl ?? "";
      return launchctlEnvValues[name] ?? "";
    }
    return Buffer.alloc(0);
  }) as typeof childProcess.execFileSync);
  readSpy = spyOn(fs, "readFileSync").mockImplementation((() => {
    if (trackingFile === undefined) throw new Error("ENOENT");
    return trackingFile;
  }) as typeof fs.readFileSync);
  writeSpy = spyOn(fs, "writeFileSync").mockImplementation(((...args: unknown[]) => {
    trackingFile = String(args[1]);
  }) as typeof fs.writeFileSync);
  unlinkSpy = spyOn(fs, "unlinkSync").mockImplementation((() => {
    trackingFile = undefined;
  }) as typeof fs.unlinkSync);
  mkdirSpy = spyOn(fs, "mkdirSync").mockImplementation((() => undefined) as typeof fs.mkdirSync);
});

afterEach(() => {
  probeSpy.mockRestore();
  execSpy.mockRestore();
  execFileSpy.mockRestore();
  readSpy.mockRestore();
  writeSpy.mockRestore();
  unlinkSpy.mockRestore();
  mkdirSpy.mockRestore();
  globalThis.fetch = originalFetch;
  setPlatform(originalPlatform);
});

describe("system environment injection", () => {
  test("injectSystemEnv sets the Claude launchctl variables on macOS", async () => {
    expect(await injectSystemEnv(4567, baseConfig)).toEqual({ injected: true });

    const commands = launchctlCommands();
    expect(commands).toContain("launchctl setenv ANTHROPIC_BASE_URL http://127.0.0.1:4567");
    expect(commands).toContain("launchctl setenv CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY 1");
    // Writes include the shell env file and the tracking file (agent-def syncing
    // may add owned ocx-*.md writes — devlog 070; count is no longer fixed).
    const writePaths = writeSpy.mock.calls.map(call => String(call[0]));
    expect(writePaths.some(p => p.includes("claude-env.sh"))).toBe(true);
    expect(writePaths.some(p => p.includes("system-env-port"))).toBe(true);
    expect(JSON.parse(trackingFile!)).toMatchObject({ pid: process.pid, port: 4567 });
  });

  // System env reaches every Claude client on the machine, including an `ocx claude` launch that
  // goes through a hub, where the router decides. Unset tier slots stay empty here (#5755).
  test("injectSystemEnv leaves unset tier slots empty on a subscription machine", async () => {
    const config = { ...baseConfig, claudeCode: { systemEnv: true, authMode: "subscription" } } satisfies OcxConfig;
    expect(await injectSystemEnv(4567, config)).toEqual({ injected: true });
    expect(launchctlCommands().filter(command => command.includes("ANTHROPIC_DEFAULT_"))).toEqual([]);
  });

  test("injectSystemEnv invokes launchctl without a command shell", async () => {
    expect(await injectSystemEnv(4567, baseConfig)).toEqual({ injected: true });

    expect(execFileSpy).toHaveBeenCalledWith(
      "/bin/launchctl",
      ["getenv", "ANTHROPIC_BASE_URL"],
      { encoding: "utf8" },
    );
    expect(execFileSpy).toHaveBeenCalledWith(
      "/bin/launchctl",
      ["setenv", "ANTHROPIC_BASE_URL", "http://127.0.0.1:4567"],
    );
    expect(execSpy).not.toHaveBeenCalled();
  });

  test("injectSystemEnv is a no-op outside macOS", async () => {
    setPlatform("linux");

    expect(await injectSystemEnv(4567, baseConfig)).toEqual({ injected: false, reason: "not macOS" });
    expect(execFileSpy).not.toHaveBeenCalled();
  });

  test("injectSystemEnv skips disabled Claude and system environment integration", async () => {
    expect(await injectSystemEnv(4567, { ...baseConfig, claudeCode: { enabled: false } })).toEqual({
      injected: false,
      reason: "claude disabled",
    });
    expect(await injectSystemEnv(4567, {
      ...baseConfig,
      claudeCode: { systemEnv: false },
    })).toEqual({ injected: false, reason: "systemEnv disabled" });
  });

  test("injectSystemEnv preserves a custom ANTHROPIC_BASE_URL", async () => {
    launchctlBaseUrl = "https://anthropic.example.com";

    expect(await injectSystemEnv(4567, baseConfig)).toEqual({
      injected: false,
      reason: "user has custom ANTHROPIC_BASE_URL",
    });
    expect(launchctlCommands().some(command => command.includes("setenv"))).toBe(false);
  });

  test("injectSystemEnv removes the legacy owned first-party override on upgrade", async () => {
    trackingFile = JSON.stringify({
      pid: 123,
      port: 4567,
      injectedAt: "2026-07-11T00:00:00.000Z",
      injectedKeys: [
        "ANTHROPIC_BASE_URL",
        "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY",
        "_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL",
      ],
    });
    launchctlBaseUrl = "http://127.0.0.1:4567";
    launchctlEnvValues["_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL"] = "1";

    expect(await injectSystemEnv(4567, baseConfig)).toEqual({ injected: true });
    expect(launchctlCommands()).toContain(
      "launchctl unsetenv _CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL",
    );
    expect(JSON.parse(trackingFile!).injectedKeys).not.toContain(
      "_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL",
    );
  });

  test("injectSystemEnv clears the legacy first-party override absent from the record", async () => {
    // Records written after the key left the tracking list no longer name it, so
    // record membership cannot find the surviving launchctl value (#5792 review).
    trackingFile = JSON.stringify({
      pid: 123,
      port: 4567,
      injectedAt: "2026-07-11T00:00:00.000Z",
      injectedKeys: ["ANTHROPIC_BASE_URL", "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY"],
    });
    launchctlBaseUrl = "http://127.0.0.1:4567";
    launchctlEnvValues["_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL"] = "1";

    expect(await injectSystemEnv(4567, baseConfig)).toEqual({ injected: true });
    expect(launchctlCommands()).toContain(
      "launchctl unsetenv _CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL",
    );
  });

  test("injectSystemEnv preserves a legacy first-party override that is not 1", async () => {
    launchctlBaseUrl = "http://127.0.0.1:4567";
    launchctlEnvValues["_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL"] = "custom";

    expect(await injectSystemEnv(4567, baseConfig)).toEqual({ injected: true });
    expect(launchctlCommands()).not.toContain(
      "launchctl unsetenv _CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL",
    );
  });

  test("injectSystemEnv includes the first configured API key", async () => {
    const config: OcxConfig = {
      ...baseConfig,
      claudeCode: { systemEnv: true, authMode: "proxy" },
      apiKeys: [{ id: "key-1", name: "Primary", key: "secret-token", createdAt: "2026-07-11T00:00:00.000Z" }],
    };

    expect(await injectSystemEnv(4567, config)).toEqual({ injected: true });
    expect(launchctlCommands()).toContain("launchctl setenv ANTHROPIC_AUTH_TOKEN secret-token");
  });

  test("injectSystemEnv passes API keys with special characters as one argument", async () => {
    const config: OcxConfig = {
      ...baseConfig,
      claudeCode: { systemEnv: true, authMode: "proxy" },
      apiKeys: [{ id: "key-1", name: "Primary", key: "secret token'quoted", createdAt: "2026-07-11T00:00:00.000Z" }],
    };

    expect(await injectSystemEnv(4567, config)).toEqual({ injected: true });
    expect(execFileSpy).toHaveBeenCalledWith(
      "/bin/launchctl",
      ["setenv", "ANTHROPIC_AUTH_TOKEN", "secret token'quoted"],
    );
  });

  test("subscription mode leaves configured proxy keys out of launch environments", async () => {
    const config: OcxConfig = {
      ...baseConfig,
      claudeCode: { systemEnv: true, authMode: "subscription" },
      apiKeys: [{ id: "key-1", name: "Primary", key: "secret-token", createdAt: "2026-07-11T00:00:00.000Z" }],
    };

    expect(await injectSystemEnv(4567, config)).toEqual({ injected: true });
    expect(launchctlCommands()).not.toContain("launchctl setenv ANTHROPIC_AUTH_TOKEN secret-token");
    const shellWrite = writeSpy.mock.calls.find(call => String(call[0]).includes("claude-env.sh"));
    expect(String(shellWrite?.[1] ?? "")).not.toContain("ANTHROPIC_AUTH_TOKEN");
  });

  test("dotenv-only Anthropic slots do not suppress the configured proxy key", async () => {
    const previousApiKey = process.env.ANTHROPIC_API_KEY;
    const previousAuthToken = process.env.ANTHROPIC_AUTH_TOKEN;
    process.env.ANTHROPIC_API_KEY = "sk-ant-dotenv-test";
    process.env.ANTHROPIC_AUTH_TOKEN = "dotenv-token-test";
    const config: OcxConfig = {
      ...baseConfig,
      apiKeys: [{ id: "key-1", name: "Primary", key: "secret-token", createdAt: "2026-07-11T00:00:00.000Z" }],
    };
    const authAbsent = {
      readClaudeJson: () => undefined,
      credentialsFileExists: () => false,
      keychainProbe: () => "absent" as const,
    };

    try {
      expect(await injectSystemEnv(4567, config, {
        // Simulates Bun values that came only from a project dotenv file.
        preBunAnthropicSlots: [],
        authDetect: authAbsent,
      })).toEqual({ injected: true });
      expect(launchctlCommands()).toContain("launchctl setenv ANTHROPIC_AUTH_TOKEN secret-token");
      const shellWrite = writeSpy.mock.calls.find(call => String(call[0]).includes("claude-env.sh"));
      expect(String(shellWrite?.[1] ?? "")).toContain("export ANTHROPIC_AUTH_TOKEN='secret-token'");
    } finally {
      if (previousApiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = previousApiKey;
      if (previousAuthToken === undefined) delete process.env.ANTHROPIC_AUTH_TOKEN;
      else process.env.ANTHROPIC_AUTH_TOKEN = previousAuthToken;
    }
  });

  test("proof-bound parent Anthropic key selects subscription and remains untouched", async () => {
    const previousApiKey = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = "sk-ant-parent-test";
    const config: OcxConfig = {
      ...baseConfig,
      apiKeys: [{ id: "key-1", name: "Primary", key: "secret-token", createdAt: "2026-07-11T00:00:00.000Z" }],
    };
    const authAbsent = {
      readClaudeJson: () => undefined,
      credentialsFileExists: () => false,
      keychainProbe: () => "absent" as const,
    };

    try {
      expect(await injectSystemEnv(4567, config, {
        // Simulates a genuine parent export captured by bin/ocx.mjs before Bun starts.
        preBunAnthropicSlots: ["ANTHROPIC_API_KEY"],
        authDetect: authAbsent,
      })).toEqual({ injected: true });
      expect(launchctlCommands()).not.toContain("launchctl setenv ANTHROPIC_AUTH_TOKEN secret-token");
      expect(launchctlCommands()).not.toContain("launchctl unsetenv ANTHROPIC_AUTH_TOKEN");
      const shellWrite = writeSpy.mock.calls.find(call => String(call[0]).includes("claude-env.sh"));
      expect(String(shellWrite?.[1] ?? "")).not.toContain("ANTHROPIC_AUTH_TOKEN");
      expect(process.env.ANTHROPIC_API_KEY).toBe("sk-ant-parent-test");
    } finally {
      if (previousApiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = previousApiKey;
    }
  });

  // Subscription switch-back cleanup (devlog 260720_claude_authmode_persist, audit R1 #1):
  // re-injecting without proxy mode must unset an opencodex-owned auth token.
  function trackingWithToken(port = 4567, keys: string[] = ["ANTHROPIC_BASE_URL", "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY", "ANTHROPIC_AUTH_TOKEN"]): string {
    return JSON.stringify({ pid: 123, port, injectedAt: "2026-07-11T00:00:00.000Z", injectedKeys: keys });
  }

  function mockAuthTokenGetenv(value: string | undefined): void {
    launchctlEnvValues.ANTHROPIC_AUTH_TOKEN = value;
  }

  test("re-inject after switching back to subscription unsets the owned dummy token", async () => {
    trackingFile = trackingWithToken();
    launchctlBaseUrl = "http://127.0.0.1:4567";
    mockAuthTokenGetenv("opencodex-proxy");

    // EXPLICIT subscription, not auto: this asserts the switch-back strip, and under
    // auto the resolver would read the real machine's Claude auth and could legitimately
    // decide proxy (devlog 260726_claude_auth_auto/040).
    const subscription = {
      ...baseConfig,
      claudeCode: { systemEnv: true, authMode: "subscription" },
    } as unknown as OcxConfig;
    expect(await injectSystemEnv(4567, subscription)).toEqual({ injected: true });
    expect(execFileSpy).toHaveBeenCalledWith("/bin/launchctl", ["unsetenv", "ANTHROPIC_AUTH_TOKEN"]);
    expect(JSON.parse(trackingFile!).injectedKeys).not.toContain("ANTHROPIC_AUTH_TOKEN");
  });

  test("re-inject removes a tracked configured admission token in subscription mode", async () => {
    trackingFile = trackingWithToken();
    launchctlBaseUrl = "http://127.0.0.1:4567";
    mockAuthTokenGetenv("secret-token");
    const subscription = {
      ...baseConfig,
      claudeCode: { systemEnv: true, authMode: "subscription" },
      apiKeys: [{ id: "key-1", name: "Primary", key: "secret-token", createdAt: "2026-07-11T00:00:00.000Z" }],
    } as unknown as OcxConfig;

    expect(await injectSystemEnv(4567, subscription)).toEqual({ injected: true });
    expect(execFileSpy).toHaveBeenCalledWith("/bin/launchctl", ["unsetenv", "ANTHROPIC_AUTH_TOKEN"]);
    expect(JSON.parse(trackingFile!).injectedKeys).not.toContain("ANTHROPIC_AUTH_TOKEN");
  });

  test("re-inject preserves a tracked token whose value is not the opencodex dummy", async () => {
    trackingFile = trackingWithToken();
    launchctlBaseUrl = "http://127.0.0.1:4567";
    mockAuthTokenGetenv("sk-user-real-token");

    expect(await injectSystemEnv(4567, baseConfig)).toEqual({ injected: true });
    expect(launchctlCommands()).not.toContain("launchctl unsetenv ANTHROPIC_AUTH_TOKEN");
  });

  test("re-inject preserves an untracked dummy-valued token it does not own", async () => {
    // Ownership guard independent of the value guard (audit R2 #1): the launchd domain
    // carries "opencodex-proxy" but WE never injected it (not in injectedKeys).
    trackingFile = trackingWithToken(4567, ["ANTHROPIC_BASE_URL", "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY"]);
    launchctlBaseUrl = "http://127.0.0.1:4567";
    mockAuthTokenGetenv("opencodex-proxy");

    expect(await injectSystemEnv(4567, baseConfig)).toEqual({ injected: true });
    expect(launchctlCommands()).not.toContain("launchctl unsetenv ANTHROPIC_AUTH_TOKEN");
  });
});

/**
 * A launchd-started `claude` is a local client (#4236): on a hub bound to a tailnet address the
 * only credential-free socket is the unauthenticated loopback listener, so that is the port the
 * injected ANTHROPIC_BASE_URL must name — in the launchd domain AND in the shell env file.
 *
 * The tracking record keeps three separate facts because they genuinely separate here: `port` is
 * the owning proxy's identity, `bindHost` is where its `/healthz` answers, and `clientBaseUrl` is
 * what was injected. The first round of this change recorded only a `clientPort` and probed
 * `127.0.0.1:<public port>` for liveness — an address that does not exist on this hub, so every
 * probe failed, the record was reverted on every start, and the "another instance owns env" guard
 * could never fire.
 */
describe("system environment local destination", () => {
  const hubConfig = (listener?: { enabled: boolean; port?: number }): OcxConfig => ({
    ...baseConfig,
    // Pinned rather than detected: the bind-address branch only injects when opencodex owns
    // authentication, so an ambient subscription on the test host would hide the case.
    claudeCode: { systemEnv: true, authMode: "proxy" },
    hostname: "100.76.170.81",
    runtimeRole: "hub",
    apiKeys: [{ id: "k1", name: "local", key: "ocx_data_this_proxy_key", createdAt: "2026-01-01T00:00:00Z" }],
    ...(listener ? { unauthenticatedLoopbackListener: listener } : {}),
  } as OcxConfig);

  function shellEnvBody(): string {
    const write = writeSpy.mock.calls.find(call => String(call[0]).includes("claude-env.sh"));
    return String(write?.[1] ?? "");
  }

  test("a ported listener moves both injected destinations, not the tracked identity", async () => {
    expect(await injectSystemEnv(4567, hubConfig({ enabled: true, port: 10104 }))).toEqual({ injected: true });
    expect(launchctlCommands()).toContain("launchctl setenv ANTHROPIC_BASE_URL http://127.0.0.1:10104");
    expect(shellEnvBody()).toContain("export ANTHROPIC_BASE_URL='http://127.0.0.1:10104'");
    // port stays the proxy's identity; bindHost is its /healthz host; clientBaseUrl is what
    // was injected. All three differ on this hub, which is why all three are recorded.
    expect(JSON.parse(trackingFile!)).toMatchObject({
      port: 4567,
      bindHost: "100.76.170.81",
      clientBaseUrl: "http://127.0.0.1:10104",
    });
  });

  test("with the listener OFF the bind address is injected, with the credential it demands", async () => {
    // The #4236 topology. `127.0.0.1:4567` does not exist here, so the first round's answer was
    // a dead socket in the machine-wide launchd domain.
    expect(await injectSystemEnv(4567, hubConfig())).toEqual({ injected: true });
    const commands = launchctlCommands();
    expect(commands).toContain("launchctl setenv ANTHROPIC_BASE_URL http://100.76.170.81:4567");
    expect(commands).toContain("launchctl setenv ANTHROPIC_AUTH_TOKEN ocx_data_this_proxy_key");
    expect(shellEnvBody()).toContain("export ANTHROPIC_BASE_URL='http://100.76.170.81:4567'");
    expect(shellEnvBody()).toContain("export ANTHROPIC_AUTH_TOKEN='ocx_data_this_proxy_key'");
    expect(JSON.parse(trackingFile!)).toMatchObject({
      port: 4567,
      bindHost: "100.76.170.81",
      clientBaseUrl: "http://100.76.170.81:4567",
    });
  });

  test("a destination that demands a credential nobody can supply is not injected at all", async () => {
    // The launchd domain is machine-wide: a base URL that 401s every plain `claude` on the box
    // is worse than no injection, so this degrades with a reason instead.
    const noCredential = { ...hubConfig(), apiKeys: [] } as OcxConfig;
    expect(await injectSystemEnv(4567, noCredential))
      .toEqual({ injected: false, reason: "local inference requires a data-plane credential" });
    expect(launchctlCommands().some(command => command.includes("setenv ANTHROPIC_BASE_URL"))).toBe(false);
  });

  test("the companion form and a plain install are unchanged", async () => {
    expect(await injectSystemEnv(4567, hubConfig({ enabled: true }))).toEqual({ injected: true });
    expect(launchctlCommands()).toContain("launchctl setenv ANTHROPIC_BASE_URL http://127.0.0.1:4567");
    // clientBaseUrl is omitted when it carries nothing beyond `port`; bindHost is still recorded,
    // because /healthz does NOT answer on loopback here.
    expect(JSON.parse(trackingFile!).clientBaseUrl).toBeUndefined();
    expect(JSON.parse(trackingFile!).bindHost).toBe("100.76.170.81");

    execFileSpy.mockClear();
    trackingFile = undefined;
    expect(await injectSystemEnv(4567, baseConfig)).toEqual({ injected: true });
    expect(launchctlCommands()).toContain("launchctl setenv ANTHROPIC_BASE_URL http://127.0.0.1:4567");
    // A plain loopback install writes the byte-identical record it always did: no new fields.
    const plain = JSON.parse(trackingFile!);
    expect(plain.clientBaseUrl).toBeUndefined();
    expect(plain.bindHost).toBeUndefined();
  });

  test("revert proves ownership against the injected base URL, not the tracked port", () => {
    trackingFile = JSON.stringify({
      pid: 123, port: 4567, bindHost: "100.76.170.81",
      clientBaseUrl: "http://127.0.0.1:10104", injectedAt: "2026-07-11T00:00:00.000Z",
    });
    // What launchd actually holds is the listener's port: that IS ours.
    launchctlBaseUrl = "http://127.0.0.1:10104";
    expect(revertSystemEnv()).toEqual({ reverted: true });
  });

  test("revert recognizes a bind-address injection as ours too", () => {
    trackingFile = JSON.stringify({
      pid: 123, port: 4567, bindHost: "100.76.170.81",
      clientBaseUrl: "http://100.76.170.81:4567", injectedAt: "2026-07-11T00:00:00.000Z",
    });
    launchctlBaseUrl = "http://100.76.170.81:4567";
    expect(revertSystemEnv()).toEqual({ reverted: true });
  });

  test("liveness is probed on the BIND host and the public port, never on the listener", async () => {
    // Two separate errors the first round made: the listener serves no /healthz (so probing its
    // port 404s and reverts a LIVE proxy's env), and 127.0.0.1 is not where this proxy listens
    // (so probing it failed every time and reverted on every start).
    trackingFile = JSON.stringify({
      pid: 123, port: 4567, bindHost: "100.76.170.81",
      clientBaseUrl: "http://127.0.0.1:10104", injectedAt: "2026-07-11T00:00:00.000Z",
    });
    launchctlBaseUrl = "http://127.0.0.1:10104";
    const probed: string[] = [];
    globalThis.fetch = mock(async (input: unknown) => {
      probed.push(String(input));
      return new Response("ok");
    }) as unknown as typeof fetch;

    expect(await cleanStaleSystemEnv()).toEqual({ cleaned: false, reason: "proxy still alive" });
    expect(probed).toEqual(["http://100.76.170.81:4567/healthz"]);
    expect(unlinkSpy).not.toHaveBeenCalled();
  });

  test("a record with no bindHost still probes loopback, so old records are read unchanged", async () => {
    trackingFile = JSON.stringify({ pid: 123, port: 4567, injectedAt: "2026-07-11T00:00:00.000Z" });
    launchctlBaseUrl = "http://127.0.0.1:4567";
    const probed: string[] = [];
    globalThis.fetch = mock(async (input: unknown) => {
      probed.push(String(input));
      return new Response("ok");
    }) as unknown as typeof fetch;

    expect(await cleanStaleSystemEnv()).toEqual({ cleaned: false, reason: "proxy still alive" });
    expect(probed).toEqual(["http://127.0.0.1:4567/healthz"]);
  });

  test("a tampered bindHost cannot become a probe URL", async () => {
    // This field is interpolated into a fetch URL, so the shape is validated on read. A record
    // carrying a path, a scheme, or whitespace falls back to loopback instead of being dialed.
    for (const bindHost of ["evil.example.com/../x", "http://evil.example.com", "a b", ""]) {
      trackingFile = JSON.stringify({ pid: 123, port: 4567, bindHost, injectedAt: "2026-07-11T00:00:00.000Z" });
      launchctlBaseUrl = "http://127.0.0.1:4567";
      const probed: string[] = [];
      globalThis.fetch = mock(async (input: unknown) => {
        probed.push(String(input));
        return new Response("ok");
      }) as unknown as typeof fetch;
      expect(await cleanStaleSystemEnv()).toEqual({ cleaned: false, reason: "proxy still alive" });
      expect({ bindHost, probed }).toEqual({ bindHost, probed: ["http://127.0.0.1:4567/healthz"] });
    }
  });
});

describe("system environment cleanup", () => {
  test("revertSystemEnv unsets owned variables and deletes the tracking file", () => {
    trackingFile = tracking();
    launchctlBaseUrl = "http://127.0.0.1:4567";

    expect(revertSystemEnv()).toEqual({ reverted: true });
    for (const name of [
      "ANTHROPIC_BASE_URL",
      "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY",
      "ANTHROPIC_AUTH_TOKEN",
    ]) {
      expect(execFileSpy).toHaveBeenCalledWith("/bin/launchctl", ["unsetenv", name]);
    }
    // Two deletes: shell env file + tracking file
    expect(unlinkSpy).toHaveBeenCalledTimes(2);
  });

  test("revertSystemEnv skips variables it does not own", () => {
    trackingFile = tracking();
    launchctlBaseUrl = "http://127.0.0.1:9999";

    expect(revertSystemEnv()).toEqual({ reverted: false, reason: "ownership mismatch" });
    expect(unlinkSpy).not.toHaveBeenCalled();
  });

  test("revertSystemEnv ignores unrecognized names from a tampered tracking file", () => {
    trackingFile = JSON.stringify({
      pid: 123,
      port: 4567,
      injectedAt: "2026-07-11T00:00:00.000Z",
      injectedKeys: [
        "ANTHROPIC_BASE_URL",
        "CLAUDE_CODE_MAX_CONTEXT_TOKENS",
        "UNRELATED_USER_SETTING",
      ],
    });
    launchctlBaseUrl = "http://127.0.0.1:4567";

    expect(revertSystemEnv()).toEqual({ reverted: true });
    const unsetNames = execFileSpy.mock.calls
      .filter(call => call[0] === "/bin/launchctl" && (call[1] as string[])[0] === "unsetenv")
      .map(call => (call[1] as string[])[1]);
    expect(unsetNames).toContain("ANTHROPIC_BASE_URL");
    expect(unsetNames).toContain("CLAUDE_CODE_MAX_CONTEXT_TOKENS");
    expect(unsetNames).not.toContain("UNRELATED_USER_SETTING");
  });

  test("revertSystemEnv invokes launchctl without a command shell", () => {
    trackingFile = tracking();
    launchctlBaseUrl = "http://127.0.0.1:4567";

    expect(revertSystemEnv()).toEqual({ reverted: true });
    expect(execFileSpy).toHaveBeenCalledWith(
      "/bin/launchctl",
      ["unsetenv", "ANTHROPIC_BASE_URL"],
    );
  });

  test("cleanStaleSystemEnv reverts a dead tracked proxy", async () => {
    trackingFile = tracking();
    launchctlBaseUrl = "http://127.0.0.1:4567";
    globalThis.fetch = mock(async () => { throw new Error("connection refused"); }) as unknown as typeof fetch;

    expect(await cleanStaleSystemEnv()).toEqual({ cleaned: true });
    // Two deletes: shell env file + tracking file
    expect(unlinkSpy).toHaveBeenCalledTimes(2);
  });
});

describe("systemEnv lever keys (devlog 136 B6)", () => {
  const leverConfig = {
    ...baseConfig,
    claudeCode: { systemEnv: true, maxContextTokens: 1_000_000, alwaysEnableEffort: true },
  } satisfies OcxConfig;

  function capturedWrites(): Array<{ path: string; data: string }> {
    const writes: Array<{ path: string; data: string }> = [];
    writeSpy.mockImplementation(((...args: unknown[]) => {
      writes.push({ path: String(args[0]), data: String(args[1]) });
      trackingFile = String(args[1]);
    }) as typeof fs.writeFileSync);
    return writes;
  }

  test("injects lever keys, tracks them, and shell file uses conditional exports", async () => {
    const writes = capturedWrites();
    expect(await injectSystemEnv(4096, leverConfig)).toEqual({ injected: true });
    const setCalls = launchctlCommands();
    expect(setCalls).toContain("launchctl setenv CLAUDE_CODE_MAX_CONTEXT_TOKENS 1000000");
    expect(setCalls.some(c => c.includes("DISABLE_COMPACT"))).toBe(false);
    expect(setCalls).toContain("launchctl setenv CLAUDE_CODE_ALWAYS_ENABLE_EFFORT 1");
    const trackingWrite = writes.filter(w => w.path.includes("system-env-port")).at(-1);
    expect(JSON.parse(trackingWrite!.data).injectedKeys).toEqual(expect.arrayContaining([
      "CLAUDE_CODE_MAX_CONTEXT_TOKENS", "CLAUDE_CODE_ALWAYS_ENABLE_EFFORT",
    ]));
    // Shell env file: lever keys are CONDITIONAL exports so a shell-only user value wins.
    const shellWrite = writes.find(w => w.path.includes("claude-env.sh"));
    expect(shellWrite!.data).toContain(`[ -z "\${CLAUDE_CODE_MAX_CONTEXT_TOKENS+x}" ] && export CLAUDE_CODE_MAX_CONTEXT_TOKENS='1000000'`);
    expect(shellWrite!.data).not.toContain("DISABLE_COMPACT");
    expect(shellWrite!.data).toContain(`[ -z "\${CLAUDE_CODE_ALWAYS_ENABLE_EFFORT+x}" ] && export CLAUDE_CODE_ALWAYS_ENABLE_EFFORT='1'`);
  });

  test("user-preset launchctl values are skipped and never tracked (revert cannot delete them)", async () => {
    const writes = capturedWrites();
    launchctlEnvValues.CLAUDE_CODE_MAX_CONTEXT_TOKENS = "777000";
    expect(await injectSystemEnv(4096, leverConfig)).toEqual({ injected: true });
    const setCalls = launchctlCommands();
    expect(setCalls).not.toContain("launchctl setenv CLAUDE_CODE_MAX_CONTEXT_TOKENS 1000000");
    expect(setCalls.some(c => c.includes("DISABLE_COMPACT"))).toBe(false);
    const trackingWrite = writes.filter(w => w.path.includes("system-env-port")).at(-1);
    const keys = JSON.parse(trackingWrite!.data).injectedKeys as string[];
    expect(keys).not.toContain("CLAUDE_CODE_MAX_CONTEXT_TOKENS");
    expect(keys).not.toContain("DISABLE_COMPACT");
  });

  // An older release injected DISABLE_COMPACT=1 next to CLAUDE_CODE_MAX_CONTEXT_TOKENS and
  // tracked it. A same-port restart keeps that record (this proxy already answers the stale
  // probe), so without an explicit unset launchd would keep disabling compact after upgrade.
  test("an upgrade unsets the DISABLE_COMPACT an older release injected and tracked", async () => {
    const writes = capturedWrites();
    trackingFile = JSON.stringify({
      pid: 123,
      port: 4096,
      injectedAt: "2026-07-11T00:00:00.000Z",
      injectedKeys: [
        "ANTHROPIC_BASE_URL", "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY",
        "CLAUDE_CODE_MAX_CONTEXT_TOKENS", "DISABLE_COMPACT",
      ],
    });
    launchctlBaseUrl = "http://127.0.0.1:4096";
    launchctlEnvValues.DISABLE_COMPACT = "1";
    expect(await injectSystemEnv(4096, leverConfig)).toEqual({ injected: true });
    expect(launchctlCommands()).toContain("launchctl unsetenv DISABLE_COMPACT");
    const trackingWrite = writes.filter(w => w.path.includes("system-env-port")).at(-1);
    expect(JSON.parse(trackingWrite!.data).injectedKeys).not.toContain("DISABLE_COMPACT");
  });

  test("a tracked DISABLE_COMPACT the user changed by hand is released, not deleted", async () => {
    const writes = capturedWrites();
    trackingFile = JSON.stringify({
      pid: 123,
      port: 4096,
      injectedAt: "2026-07-11T00:00:00.000Z",
      injectedKeys: [
        "ANTHROPIC_BASE_URL", "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY",
        "CLAUDE_CODE_MAX_CONTEXT_TOKENS", "DISABLE_COMPACT",
      ],
    });
    launchctlBaseUrl = "http://127.0.0.1:4096";
    launchctlEnvValues.DISABLE_COMPACT = "0";
    expect(await injectSystemEnv(4096, leverConfig)).toEqual({ injected: true });
    expect(launchctlCommands()).not.toContain("launchctl unsetenv DISABLE_COMPACT");
    const trackingWrite = writes.filter(w => w.path.includes("system-env-port")).at(-1);
    expect(JSON.parse(trackingWrite!.data).injectedKeys).not.toContain("DISABLE_COMPACT");
  });

  test("a DISABLE_COMPACT the user set in launchd is left alone", async () => {
    capturedWrites();
    launchctlEnvValues.DISABLE_COMPACT = "1";
    expect(await injectSystemEnv(4096, leverConfig)).toEqual({ injected: true });
    expect(launchctlCommands()).not.toContain("launchctl unsetenv DISABLE_COMPACT");
  });

  test("levers disabled: no lever keys injected or exported", async () => {
    const writes = capturedWrites();
    expect(await injectSystemEnv(4096, baseConfig)).toEqual({ injected: true });
    const setCalls = launchctlCommands();
    expect(setCalls.some(c => c.includes("CLAUDE_CODE_MAX_CONTEXT_TOKENS"))).toBe(false);
    expect(setCalls.some(c => c.includes("CLAUDE_CODE_ALWAYS_ENABLE_EFFORT"))).toBe(false);
    const shellWrite = writes.find(w => w.path.includes("claude-env.sh"));
    expect(shellWrite!.data).not.toContain("DISABLE_COMPACT");
  });

  test("auto-context default lever: AUTO_COMPACT_WINDOW 829800 injected, tracked, conditionally exported (devlog 020)", async () => {
    const writes = capturedWrites();
    expect(await injectSystemEnv(4096, baseConfig)).toEqual({ injected: true });
    const setCalls = launchctlCommands();
    expect(setCalls).toContain("launchctl setenv CLAUDE_CODE_AUTO_COMPACT_WINDOW 829800");
    const trackingWrite = writes.filter(w => w.path.includes("system-env-port")).at(-1);
    expect(JSON.parse(trackingWrite!.data).injectedKeys).toContain("CLAUDE_CODE_AUTO_COMPACT_WINDOW");
    const shellWrite = writes.find(w => w.path.includes("claude-env.sh"));
    expect(shellWrite!.data).toContain(`[ -z "\${CLAUDE_CODE_AUTO_COMPACT_WINDOW+x}" ] && export CLAUDE_CODE_AUTO_COMPACT_WINDOW='829800'`);
  });

  test("auto-context: user-preset launchctl value is respected and untracked (audit 021 #2)", async () => {
    const writes = capturedWrites();
    launchctlEnvValues.CLAUDE_CODE_AUTO_COMPACT_WINDOW = "500000";
    expect(await injectSystemEnv(4096, baseConfig)).toEqual({ injected: true });
    const setCalls = launchctlCommands();
    expect(setCalls.some(c => c.startsWith("launchctl setenv CLAUDE_CODE_AUTO_COMPACT_WINDOW"))).toBe(false);
    const trackingWrite = writes.filter(w => w.path.includes("system-env-port")).at(-1);
    expect(JSON.parse(trackingWrite!.data).injectedKeys).not.toContain("CLAUDE_CODE_AUTO_COMPACT_WINDOW");
  });

  test("auto-context stays inert while the maxContextTokens lever is set", async () => {
    capturedWrites();
    expect(await injectSystemEnv(4096, leverConfig)).toEqual({ injected: true });
    const setCalls = launchctlCommands();
    expect(setCalls.some(c => c.startsWith("launchctl setenv CLAUDE_CODE_AUTO_COMPACT_WINDOW"))).toBe(false);
  });

  test("tier slots inject ANTHROPIC_DEFAULT_*_MODEL via launchctl and conditional shell exports", async () => {
    const writes = capturedWrites();
    const tierConfig = {
      ...baseConfig,
      claudeCode: { systemEnv: true, tierModels: { opus: "cursor/gpt-5.6-luna", sonnet: "mock/small" } },
    } satisfies OcxConfig;
    expect(await injectSystemEnv(4096, tierConfig)).toEqual({ injected: true });
    const setCalls = launchctlCommands();
    expect(setCalls.some(c => c.startsWith("launchctl setenv ANTHROPIC_DEFAULT_OPUS_MODEL"))).toBe(true);
    expect(setCalls.some(c => c.startsWith("launchctl setenv ANTHROPIC_DEFAULT_SONNET_MODEL"))).toBe(true);
    const trackingWrite = writes.filter(w => w.path.includes("system-env-port")).at(-1);
    expect(JSON.parse(trackingWrite!.data).injectedKeys).toEqual(expect.arrayContaining([
      "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL",
    ]));
    const shellWrite = writes.find(w => w.path.includes("claude-env.sh"));
    expect(shellWrite!.data).toContain('[ -z "${ANTHROPIC_DEFAULT_OPUS_MODEL+x}" ] && export ANTHROPIC_DEFAULT_OPUS_MODEL=');
  });

  // A slot opencodex injected earlier is opencodex-owned (revertSystemEnv already unsets every
  // tracked key regardless of its value). Re-injection must therefore refresh it and drop it once
  // the config stops producing it; before this, the user-wins guard froze the old value in launchd
  // until the proxy restarted.
  function trackingWithLevers(keys: string[]): string {
    return JSON.stringify({
      pid: 123, port: 4096, injectedAt: "2026-07-11T00:00:00.000Z",
      injectedKeys: ["ANTHROPIC_BASE_URL", "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY", ...keys],
    });
  }

  test("system-env defers automatic Fable to the launching CLI and sweeps a previously generated slot", async () => {
    const fableSlot = "ANTHROPIC_DEFAULT_FABLE_MODEL";
    const fable52 = "claude-fable-5-2[1m]";
    const fable51 = "claude-fable-5-1[1m]";
    const rows = ["claude-fable-5-1", "claude-fable-5-2", "claude-opus-5-5"]
      .map(id => ({ id, provider: "anthropic", contextWindow: 1_000_000 }));
    const gather = spyOn(catalog, "gatherRoutedModels").mockResolvedValue(rows);
    const probe = spyOn(claudeVersion, "probeInstalledClaudeCodeVersion").mockResolvedValue("2.1.290");
    const writes = capturedWrites();
    trackingFile = trackingWithLevers([fableSlot]);
    launchctlBaseUrl = "http://127.0.0.1:4096";
    launchctlEnvValues[fableSlot] = fable52;
    const config = { ...baseConfig, claudeCode: { systemEnv: true, authMode: "subscription" } } satisfies OcxConfig;
    const windows = Object.fromEntries(rows.map(row => [row.id, row.contextWindow]));
    const deps = { claudeCodeVersion: "2.1.280" };
    try {
      expect(await injectSystemEnv(4096, config)).toEqual({ injected: true });
      const commands = launchctlCommands();
      const inherited = commands.includes(`launchctl unsetenv ${fableSlot}`) ? {} : { [fableSlot]: fable52 };
      expect(buildClaudeEnv(config, 4096, inherited, windows, deps)[fableSlot]).toBe(fable51);
      const shell = writes.find(w => w.path.includes("claude-env.sh"))!.data;
      expect(shell).not.toContain(fableSlot);
      expect(commands).not.toContain(`launchctl setenv ${fableSlot} ${fable52}`);
      expect(commands).toContain("launchctl setenv ANTHROPIC_DEFAULT_OPUS_MODEL claude-opus-5-5[1m]");
      expect(buildClaudeEnv(config, 4096, { [fableSlot]: fable52 }, windows, deps)[fableSlot]).toBe(fable52);
    } finally {
      probe.mockRestore();
      gather.mockRestore();
    }
  });

  test.each([
    ["2.1.353", "claude-opus-5-5[1m]"],
    ["2.1.354", "claude-opus-5-6[1m]"],
  ])("system-env fills Opus for the installed Claude Code %s and never the versioned Fable slot", async (version, expected) => {
    const rows = ["claude-fable-5-2", "claude-opus-5-5", "claude-opus-5-6"].map(id => ({ id, provider: "anthropic", contextWindow: 1_000_000 }));
    const gather = spyOn(catalog, "gatherRoutedModels").mockResolvedValue(rows);
    const probe = spyOn(claudeVersion, "probeInstalledClaudeCodeVersion").mockResolvedValue(version);
    capturedWrites();
    try {
      expect(await injectSystemEnv(4096, { ...baseConfig, claudeCode: { systemEnv: true, authMode: "subscription" } } satisfies OcxConfig)).toEqual({ injected: true });
      const commands = launchctlCommands();
      expect(commands).toContain("launchctl setenv ANTHROPIC_DEFAULT_OPUS_MODEL " + expected);
      expect(commands.some(command => command.includes("setenv ANTHROPIC_DEFAULT_FABLE_MODEL"))).toBe(false);
    } finally {
      probe.mockRestore();
      gather.mockRestore();
    }
  });

  test("the shell file can lower only the automatic tiers for an older Claude Code (#10025)", async () => {
    const rows = ["claude-opus-5-5", "claude-opus-5-6", "claude-sonnet-5-5", "claude-sonnet-5-6"].map(id => ({ id, provider: "anthropic", contextWindow: 1_000_000 }));
    const gather = spyOn(catalog, "gatherRoutedModels").mockResolvedValue(rows);
    const probe = spyOn(claudeVersion, "probeInstalledClaudeCodeVersion").mockResolvedValue("2.1.354");
    const writes = capturedWrites();
    const shellFile = async (tierModels?: { opus: string }) => {
      const claudeCode = { systemEnv: true, authMode: "subscription" as const, ...(tierModels ? { tierModels } : {}) };
      expect(await injectSystemEnv(4096, { ...baseConfig, claudeCode } satisfies OcxConfig)).toEqual({ injected: true });
      return writes.filter(w => w.path.includes("claude-env.sh")).at(-1)!.data;
    };
    try {
      const automatic = await shellFile();
      expect(launchctlCommands()).toContain("launchctl setenv ANTHROPIC_DEFAULT_OPUS_MODEL claude-opus-5-6[1m]");
      expect(automatic).toContain("export ANTHROPIC_DEFAULT_OPUS_MODEL='claude-opus-5-5[1m]'");
      expect(automatic).toContain("export ANTHROPIC_DEFAULT_SONNET_MODEL='claude-sonnet-5-5[1m]'");
      expect(automatic.indexOf("export ANTHROPIC_DEFAULT_OPUS_MODEL='claude-opus-5-6[1m]'")).toBeLessThan(automatic.indexOf("claude-opus-5-5"));
      const chosen = await shellFile({ opus: "claude-opus-5-6" });
      expect(chosen).toContain("export ANTHROPIC_DEFAULT_OPUS_MODEL='claude-opus-5-6[1m]'");
      expect(chosen).not.toContain("claude-opus-5-5");
      expect(chosen).toContain("export ANTHROPIC_DEFAULT_SONNET_MODEL='claude-sonnet-5-5[1m]'");
    } finally {
      probe.mockRestore();
      gather.mockRestore();
    }
  });

  test("system-env exports an explicitly configured Fable 5.2 slot", async () => {
    const writes = capturedWrites();
    const config = {
      ...baseConfig,
      claudeCode: { systemEnv: true, tierModels: { fable: "claude-fable-5-2[1m]" } },
    } satisfies OcxConfig;
    expect(await injectSystemEnv(4096, config)).toEqual({ injected: true });
    expect(launchctlCommands()).toContain("launchctl setenv ANTHROPIC_DEFAULT_FABLE_MODEL claude-fable-5-2[1m]");
    expect(writes.find(w => w.path.includes("claude-env.sh"))!.data)
      .toContain('export ANTHROPIC_DEFAULT_FABLE_MODEL=\'claude-fable-5-2[1m]\'');
  });

  test("re-inject refreshes a tracked slot whose configured value changed", async () => {
    const writes = capturedWrites();
    trackingFile = trackingWithLevers(["ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_SMALL_FAST_MODEL"]);
    launchctlBaseUrl = "http://127.0.0.1:4096";
    launchctlEnvValues.ANTHROPIC_DEFAULT_HAIKU_MODEL = "mock/old-small";
    launchctlEnvValues.ANTHROPIC_SMALL_FAST_MODEL = "mock/old-small";
    const config = { ...baseConfig, claudeCode: { systemEnv: true, smallFastModel: "mock/new-small" } } satisfies OcxConfig;
    expect(await injectSystemEnv(4096, config)).toEqual({ injected: true });
    const setCalls = launchctlCommands();
    expect(setCalls).toContain("launchctl setenv ANTHROPIC_DEFAULT_HAIKU_MODEL mock/new-small");
    expect(setCalls).toContain("launchctl setenv ANTHROPIC_SMALL_FAST_MODEL mock/new-small");
    const keys = JSON.parse(writes.filter(w => w.path.includes("system-env-port")).at(-1)!.data).injectedKeys as string[];
    expect(keys).toEqual(expect.arrayContaining(["ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_SMALL_FAST_MODEL"]));
  });

  test("re-inject unsets a tracked slot the config no longer produces", async () => {
    const writes = capturedWrites();
    trackingFile = trackingWithLevers(["ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_SMALL_FAST_MODEL"]);
    launchctlBaseUrl = "http://127.0.0.1:4096";
    launchctlEnvValues.ANTHROPIC_DEFAULT_HAIKU_MODEL = "mock/old-small";
    launchctlEnvValues.ANTHROPIC_SMALL_FAST_MODEL = "mock/old-small";
    expect(await injectSystemEnv(4096, baseConfig)).toEqual({ injected: true });
    const setCalls = launchctlCommands();
    expect(setCalls).toContain("launchctl unsetenv ANTHROPIC_DEFAULT_HAIKU_MODEL");
    expect(setCalls).toContain("launchctl unsetenv ANTHROPIC_SMALL_FAST_MODEL");
    const keys = JSON.parse(writes.filter(w => w.path.includes("system-env-port")).at(-1)!.data).injectedKeys as string[];
    expect(keys).not.toContain("ANTHROPIC_DEFAULT_HAIKU_MODEL");
    expect(keys).not.toContain("ANTHROPIC_SMALL_FAST_MODEL");
    expect(keys).toEqual(expect.arrayContaining(["ANTHROPIC_BASE_URL", "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY"]));
  });

  test("a tracked auto-compact value is refreshed, not read back as a user override", async () => {
    capturedWrites();
    trackingFile = trackingWithLevers(["CLAUDE_CODE_AUTO_COMPACT_WINDOW"]);
    launchctlBaseUrl = "http://127.0.0.1:4096";
    launchctlEnvValues.CLAUDE_CODE_AUTO_COMPACT_WINDOW = "500000";
    expect(await injectSystemEnv(4096, baseConfig)).toEqual({ injected: true });
    expect(launchctlCommands()).toContain("launchctl setenv CLAUDE_CODE_AUTO_COMPACT_WINDOW 829800");
  });

  test("an untracked (user-owned) slot is neither overwritten nor unset on re-inject", async () => {
    capturedWrites();
    trackingFile = trackingWithLevers([]);
    launchctlBaseUrl = "http://127.0.0.1:4096";
    launchctlEnvValues.ANTHROPIC_DEFAULT_HAIKU_MODEL = "user/own-haiku";
    const config = { ...baseConfig, claudeCode: { systemEnv: true, smallFastModel: "mock/new-small" } } satisfies OcxConfig;
    expect(await injectSystemEnv(4096, config)).toEqual({ injected: true });
    const haikuCalls = launchctlCommands().filter(c => c.includes("ANTHROPIC_DEFAULT_HAIKU_MODEL") && !c.includes("getenv"));
    expect(haikuCalls).toEqual([]);
  });

  test("an alias tier slot gets its /model label in launchd and in the slot's own shell branch (#6926)", async () => {
    const writes = capturedWrites();
    const config = {
      ...baseConfig,
      claudeCode: { systemEnv: true, tierModels: { opus: "ocx-claude-native--gpt-6.1-sol", sonnet: "ocx-claude-p--it's" } },
    } satisfies OcxConfig;
    expect(await injectSystemEnv(4096, config)).toEqual({ injected: true });
    const setCalls = launchctlCommands();
    expect(setCalls).toContain("launchctl setenv ANTHROPIC_DEFAULT_OPUS_MODEL ocx-claude-native--gpt-6.1-sol");
    expect(setCalls).toContain("launchctl setenv ANTHROPIC_DEFAULT_OPUS_MODEL_NAME gpt-6.1-sol (native)");
    expect(setCalls).toContain("launchctl setenv ANTHROPIC_DEFAULT_SONNET_MODEL_NAME it's (p)");
    const keys = JSON.parse(writes.filter(w => w.path.includes("system-env-port")).at(-1)!.data).injectedKeys as string[];
    expect(keys).toEqual(expect.arrayContaining(["ANTHROPIC_DEFAULT_OPUS_MODEL_NAME", "ANTHROPIC_DEFAULT_SONNET_MODEL_NAME"]));
    const shell = writes.find(w => w.path.includes("claude-env.sh"))!.data;
    expect(shell).toContain(`[ -z "\${ANTHROPIC_DEFAULT_OPUS_MODEL+x}" ] && export ANTHROPIC_DEFAULT_OPUS_MODEL='ocx-claude-native--gpt-6.1-sol' && [ -z "\${ANTHROPIC_DEFAULT_OPUS_MODEL_NAME+x}" ] && export ANTHROPIC_DEFAULT_OPUS_MODEL_NAME='gpt-6.1-sol (native)'`);
    expect(shell).toContain(`export ANTHROPIC_DEFAULT_SONNET_MODEL='ocx-claude-p--it'\\''s' && [ -z "\${ANTHROPIC_DEFAULT_SONNET_MODEL_NAME+x}" ] && export ANTHROPIC_DEFAULT_SONNET_MODEL_NAME='it'\\''s (p)'`);
    // A slot that is not an alias keeps its plain conditional line.
    expect(shell).not.toContain("ANTHROPIC_SMALL_FAST_MODEL_NAME");
  });

  test("a user-owned launchd slot gets no generated label, and a label nothing produces is unset (#6926)", async () => {
    const writes = capturedWrites();
    trackingFile = trackingWithLevers(["ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME"]);
    launchctlBaseUrl = "http://127.0.0.1:4096";
    launchctlEnvValues.ANTHROPIC_DEFAULT_OPUS_MODEL = "ocx-claude-cursor--user-own";
    launchctlEnvValues.ANTHROPIC_DEFAULT_HAIKU_MODEL = "ocx-claude-native--gpt-6-luna";
    launchctlEnvValues.ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME = "gpt-6-luna (native)";
    const config = {
      ...baseConfig,
      claudeCode: { systemEnv: true, tierModels: { opus: "ocx-claude-native--gpt-6.1-sol", haiku: "claude-haiku-5-5" } },
    } satisfies OcxConfig;
    expect(await injectSystemEnv(4096, config)).toEqual({ injected: true });
    const setCalls = launchctlCommands();
    expect(setCalls.filter(c => c.includes("ANTHROPIC_DEFAULT_OPUS_MODEL") && !c.includes("getenv"))).toEqual([]);
    // The tracked haiku slot now holds a first-party id, so its tracked label is withdrawn.
    expect(setCalls).toContain("launchctl setenv ANTHROPIC_DEFAULT_HAIKU_MODEL claude-haiku-5-5");
    expect(setCalls).toContain("launchctl unsetenv ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME");
    const keys = JSON.parse(writes.filter(w => w.path.includes("system-env-port")).at(-1)!.data).injectedKeys as string[];
    expect(keys).not.toContain("ANTHROPIC_DEFAULT_OPUS_MODEL_NAME");
    expect(keys).not.toContain("ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME");
    expect(keys).toContain("ANTHROPIC_DEFAULT_HAIKU_MODEL");
  });
});

test("system-env preserves the shell seam without a back-import", () => {
  readSpy.mockRestore();
  expect(installShellHook).toBe(shellInstallHook);
  expect(getShellEnvFilePath).toBe(shellEnvFilePath);
  const shellSource = fs.readFileSync(repoPath("src/server/system-env-shell.ts"), "utf8");
  expect(shellSource.split("\n").some(line => /from\s+["']\.\/system-env["']/.test(line))).toBe(false);
  expect(fs.readFileSync(repoPath("src/server/system-env.ts"), "utf8")).toContain("catalog_busy");
});
