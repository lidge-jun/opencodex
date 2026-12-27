import { memoryPickerCaStore } from "../helpers/picker-ca-store";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyDesktopPickerProfile, inspectDesktopPickerProfile } from "../../src/claude/desktop-picker-profile";
import { writeDesktop3pConfig } from "../../src/claude/desktop-3p";
import { startConnectProxy } from "../../src/claude/intercept/connect-proxy";
import { createCertificateAuthority } from "../../src/claude/intercept/local-ca";
import { PICKER_CA_COMMON_NAME, PICKER_HOST } from "../../src/claude/intercept/picker-ca";
import { pickerCaCertPath, pickerCaFingerprints } from "../../src/claude/intercept/picker-ca";
import type { PickerListenerOptions } from "../../src/claude/intercept/picker-listener";
import { createPickerRuntime } from "../../src/claude/intercept/picker-runtime";
import type { SecurityRunner } from "../../src/claude/intercept/picker-trust";
import { getClaudePickerRuntime, startClaudeIntercept, type ClaudeInterceptHandle } from "../../src/claude/intercept/runtime";
import { handleManagementAPI } from "../../src/server/management-api";
import * as desktopConfigWriters from "../../src/server/management/claude-desktop-config-writers";
import type { OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { isolateClientLifecycleLock } from "../helpers/client-lifecycle-lock";

// End to end over the management routes: a real picker runtime and controller behind the
// dedicated egress proxy, with the keychain, the claude.ai listener and discovery faked.

let root = "";
let lifecycleLock: ReturnType<typeof isolateClientLifecycleLock>;
let handle: ClaudeInterceptHandle | null = null;
const previous: Record<string, string | undefined> = {};
const ENV_KEYS = ["OPENCODEX_HOME", "OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR", "CLAUDE_CONFIG_DIR"] as const;
const LISTENER_PORT = 45_679;
const REQUESTED_PROXY_PORT = 45_600;
const INTERCEPT = { kind: "intercept", port: LISTENER_PORT };
const BLIND = { kind: "blind" };

function config(extra: Partial<OcxConfig> = {}): OcxConfig {
  return { port: 10100, providers: {}, defaultProvider: "openai", ...extra } as OcxConfig;
}

function persisted(): OcxConfig {
  return JSON.parse(readFileSync(join(root, "config.json"), "utf8")) as OcxConfig;
}

const keychain = { trusted: false, keepTrust: false, calls: [] as string[] };
const security: SecurityRunner = async args => {
  keychain.calls.push(args[0]!);
  switch (args[0]) {
    case "find-certificate": {
      if (!keychain.trusted) return { code: 1, stdout: "", stderr: "" };
      const { sha1 } = pickerCaFingerprints(readFileSync(pickerCaCertPath(root), "utf8"));
      return { code: 0, stdout: `SHA-1 hash: ${sha1}\n`, stderr: "" };
    }
    case "verify-cert": return { code: keychain.trusted ? 0 : 1, stdout: "", stderr: "" };
    case "trust-settings-export": writeFileSync(args[1]!, "<plist><dict></dict></plist>"); return { code: 0, stdout: "", stderr: "" };
    case "add-trusted-cert": keychain.trusted = true; return { code: 0, stdout: "", stderr: "" };
    case "remove-trusted-cert": if (keychain.keepTrust) return { code: 1, stdout: "", stderr: "denied" }; keychain.trusted = false; return { code: 0, stdout: "", stderr: "" };
    default: return { code: 0, stdout: "", stderr: "" };
  }
};

/** Start the intercept pair with picker mode wired, as the server lifecycle does. */
async function startPicker(saved: OcxConfig, onDispatch?: (req: Request) => Response, store = memoryPickerCaStore().store): Promise<number> {
  writeFileSync(join(root, "config.json"), JSON.stringify(saved));
  const requestedProxyPorts: number[] = [];
  handle = await startClaudeIntercept({
    config: config({ claudeCode: { intercept: { port: REQUESTED_PROXY_PORT } } }),
    publicPort: 10100,
    configDir: root,
    dispatch: async req => onDispatch?.(req) ?? new Response("unused"),
    ...(onDispatch ? { desiredClients: () => ({ desktop: true, cli: false }) } : {}),
    loadPickerRoutes: async () => ({ nativeSlugs: [], routedModels: [{ provider: "xai", id: "grok-4.7", contextWindow: 256_000 }] }),
    pickerSecurity: security,
    pickerCaStore: store, pickerPlatform: "darwin",
    // A probe that closes before startup does not reserve anything: the lifecycle's own
    // ephemeral TLS listener or another process can take the observed pair. Bind the real proxy
    // handlers directly on port 0 so the kernel owns both allocations until teardown.
    startProxy: async (requestedPort, proxyOptions) => {
      requestedProxyPorts.push(requestedPort);
      return startConnectProxy(0, proxyOptions);
    },
    createPicker: options => createPickerRuntime({
      ...options,
      startListener: (async (_: PickerListenerOptions) => ({ port: LISTENER_PORT, close: async () => {} })) as never,
      trustTtlMs: 0,
      refreshIntervalMs: 3_600_000,
    }),
  });
  if (!handle || handle.pickerProxyPort === null || !getClaudePickerRuntime()) {
    throw new Error("picker fixture did not start every runtime component");
  }
  expect(requestedProxyPorts).toEqual([REQUESTED_PROXY_PORT, REQUESTED_PROXY_PORT + 1]);
  const boundPorts = [handle.listener.port, handle.proxyPort, handle.pickerProxyPort];
  expect(boundPorts.every(port => typeof port === "number" && Number.isInteger(port) && port > 0)).toBe(true);
  expect(new Set(boundPorts).size).toBe(boundPorts.length);
  const committed = persisted();
  committed.claudeCode = { ...committed.claudeCode, intercept: { ...committed.claudeCode?.intercept, port: handle.proxyPort } };
  writeFileSync(join(root, "config.json"), JSON.stringify(committed));
  return handle.pickerProxyPort;
}

async function dispatch(path: string, init: RequestInit = {}, deps: Parameters<typeof handleManagementAPI>[3] = {}) {
  const url = new URL(`http://127.0.0.1:10100${path}`);
  const response = await handleManagementAPI(new Request(url, {
    ...init,
    headers: { Host: url.host, "Content-Type": "application/json", ...(init.headers ?? {}) },
  }), url, persisted(), { ensureClaudeIntercept: async () => ({ ok: true, state: handle ?? { proxyPort: 10200, caCertPath: join(root, "claude-intercept", "ca.pem"), pickerProxyPort: null } }), ...deps }, "admin-token", undefined, { trustedLoopback: true });
  return { status: response!.status, body: await response!.json() as Record<string, any> };
}

const put = (body: unknown) => dispatch("/api/claude-desktop/picker", { method: "PUT", body: JSON.stringify(body) });
const decision = () => getClaudePickerRuntime()!.selectTunnel("claude.ai", 443);

test("picker egress uses HTTPS Desktop entrypoint after a UA-less CONNECT", async () => {
  const seen: string[] = [];
  await startPicker(config(), req => {
    seen.push(req.headers.get("user-agent") ?? "");
    return Response.json({ via: "router" });
  });
  const result = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    proxy: `http://127.0.0.1:${handle!.pickerProxyPort}`,
    tls: { ca: readFileSync(handle!.caCertPath, "utf8") },
    headers: { "user-agent": "claude-cli/2.1.282 (external, claude-desktop)", "anthropic-version": "2023-06-01" },
    body: "{}",
  });
  expect(await result.json()).toEqual({ via: "router" });
  expect(seen).toEqual(["claude-cli/2.1.282 (external, claude-desktop)"]);
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ocx-picker-routes-"));
  lifecycleLock = isolateClientLifecycleLock(root);
  for (const key of ENV_KEYS) previous[key] = process.env[key];
  process.env.OPENCODEX_HOME = root;
  process.env.OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR = join(root, "desktop-library");
  process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
  keychain.trusted = false;
  keychain.keepTrust = false;
  keychain.calls = [];
});

afterEach(async () => {
  await handle?.stop();
  handle = null;
  lifecycleLock.restore();
  for (const key of ENV_KEYS) {
    if (previous[key] === undefined) delete process.env[key];
    else process.env[key] = previous[key];
  }
  removeTreeWithRetry(root);
});

describe("first-party turns picker mode on by default", () => {
  test("management first-party apply from an explicit gateway marker arms claude.ai, and gateway apply disarms it", async () => {
    const port = await startPicker(config({ claudeCode: { desktopMode: "gateway" } }));
    expect(decision()).toEqual(BLIND);

    const applied = await dispatch("/api/claude-desktop/apply", { method: "POST", body: JSON.stringify({ mode: "first-party" }) });
    expect(applied.status).toBe(200);
    expect(applied.body.picker).toMatchObject({ effective: true, reason: "restart_required", trust: "trusted", profile: "applied" });
    expect(decision()).toEqual(INTERCEPT);
    expect(inspectDesktopPickerProfile()).toMatchObject({ kind: "applied", proxyUrl: `http://127.0.0.1:${port}` });
    expect(keychain.trusted).toBe(true);
    expect(persisted().claudeCode?.intercept?.picker).toBeUndefined();

    const status = await dispatch("/api/claude-desktop/status");
    expect(status.body.firstParty.picker).toMatchObject({ effective: true, profile: "applied" });

    const gateway = await dispatch("/api/claude-desktop/apply", { method: "POST", body: JSON.stringify({ mode: "gateway" }) }, { fetchAllModels: async () => [] });
    expect(gateway.status).toBe(200);
    expect(decision()).toEqual(BLIND);
    await getClaudePickerRuntime()!.refresh();
    expect(decision()).toEqual(BLIND);
    expect(inspectDesktopPickerProfile().kind).toBe("absent");
    expect(keychain.trusted).toBe(false);
    // Mode-transition cleanup never writes the preference: returning to first-party re-enables.
    expect(persisted().claudeCode?.intercept?.picker).toBeUndefined();
  });

  test.each([
    ["apply", "while models load"], ["apply", "after the picker is gone"],
    ["toggle", "while models load"], ["toggle", "after the picker is gone"],
    ["apply", "after a failed picker cleanup"], ["toggle", "after a failed picker cleanup"],
  ] as const)("client-writers turned on during %s to gateway, %s: first-party stays whole or the answer says the picker went", async (surface, when) => {
    await startPicker(config({ claudeCode: { desktopMode: "gateway" } }));
    expect((await dispatch("/api/claude-desktop/apply", { method: "POST", body: JSON.stringify({ mode: "first-party" }) })).status).toBe(200);
    expect(decision()).toEqual(INTERCEPT);
    // The toggle has no mode in its body: it follows the saved one.
    if (surface === "toggle") {
      const saved = persisted();
      writeFileSync(join(root, "config.json"), JSON.stringify({ ...saved, claudeCode: { ...saved.claudeCode, desktopMode: "gateway" } }));
    }
    const library = join(root, "desktop-library");
    const files = () => readdirSync(library).sort().map(name => [name, readFileSync(join(library, name), "utf8")]);
    const before = files();
    const settings = readFileSync(join(root, "claude", "settings.json"), "utf8");
    const turnOff = () => writeFileSync(join(root, "feature-safety.json"), JSON.stringify({ version: 1, disabled: ["client-writers"] }));
    const early = when === "while models load";
    keychain.keepTrust = when === "after a failed picker cleanup";
    const deps: Parameters<typeof dispatch>[2] = {
      fetchAllModels: async () => { if (early) turnOff(); return []; },
      writeDesktop3pConfig: (...args) => { turnOff(); return writeDesktop3pConfig(...args); },
    };
    // The apply route has no discovery hook. It saves the profile after the models load and before the picker lock.
    const saveProfile = desktopConfigWriters.persistDesktopProfileField;
    const saving = spyOn(desktopConfigWriters, "persistDesktopProfileField").mockImplementation((...args) => { if (early) turnOff(); return saveProfile(...args); });
    const refused = await (surface === "apply"
      ? dispatch("/api/claude-desktop/apply", { method: "POST", body: JSON.stringify({ mode: "gateway" }) }, deps)
      : dispatch("/api/native-integrations/claude-desktop", { method: "PUT", body: JSON.stringify({ enabled: true }) }, deps)
    ).finally(() => saving.mockRestore());
    expect(refused.status).toBe(409);
    const message = String(surface === "apply" ? refused.body.error : refused.body.message);
    expect(message).toContain("the requested Claude Desktop change was not made");
    expect(readFileSync(join(root, "claude", "settings.json"), "utf8")).toBe(settings);
    if (early) {
      expect(files()).toEqual(before);
      expect(decision()).toEqual(INTERCEPT);
      expect(inspectDesktopPickerProfile().kind).toBe("applied");
      expect(keychain.trusted).toBe(true);
      expect(message).not.toContain("picker");
    } else {
      expect(decision()).toEqual(BLIND);
      expect(inspectDesktopPickerProfile().kind).toBe("absent");
      expect(keychain.trusted).toBe(keychain.keepTrust);
      if (keychain.keepTrust) {
        expect(message).toContain("cleanup is incomplete (trust)");
        expect(message).toContain("ocx claude desktop picker off");
        expect(message).not.toContain("it is off now");
      } else expect(message).toContain("ocx claude desktop picker on");
      if (surface === "apply") expect(refused.body.picker.residual).toEqual(keychain.keepTrust ? ["trust"] : undefined);
    }
  });

  test("native OFF to ON on a server that started with the integration off arms claude.ai; native OFF disarms", async () => {
    await startPicker(config({ clientIntegrations: { "claude-desktop": false }, claudeCode: { desktopMode: "first-party" } }));
    expect(decision()).toEqual(BLIND);
    const on = await dispatch("/api/native-integrations/claude-desktop", { method: "PUT", body: JSON.stringify({ enabled: true }) });
    expect(on.status).toBe(200);
    expect(on.body.message).toContain("Picker mode is on");
    expect(decision()).toEqual(INTERCEPT);
    const off = await dispatch("/api/native-integrations/claude-desktop", { method: "PUT", body: JSON.stringify({ enabled: false }) });
    expect(off.status).toBe(200);
    expect(decision()).toEqual(BLIND);
    expect(inspectDesktopPickerProfile().kind).toBe("absent");
  });

  test("an explicit picker off is remembered, and picker on from it re-arms", async () => {
    await startPicker(config({ claudeCode: { desktopMode: "first-party" } }));
    expect((await dispatch("/api/claude-desktop/apply", { method: "POST", body: JSON.stringify({ mode: "first-party" }) })).status).toBe(200);
    expect(decision()).toEqual(INTERCEPT);

    const off = await put({ enabled: false, persist: true });
    expect(off.status).toBe(200);
    expect(off.body.picker.effective).toBe(false);
    expect(decision()).toEqual(BLIND);
    expect(persisted().claudeCode?.intercept?.picker).toBe(false);
    await getClaudePickerRuntime()!.refresh();
    expect(decision()).toEqual(BLIND);
    // A later first-party apply respects the remembered off.
    const again = await dispatch("/api/claude-desktop/apply", { method: "POST", body: JSON.stringify({ mode: "first-party" }) });
    expect(again.body.picker.effective).toBe(false);
    expect(decision()).toEqual(BLIND);

    const on = await put({ enabled: true, persist: true });
    expect(on.status).toBe(200);
    expect(on.body.picker.effective).toBe(true);
    expect(persisted().claudeCode?.intercept?.picker).toBe(true);
    expect(decision()).toEqual(INTERCEPT);
    expect((await dispatch("/api/claude-desktop/picker")).body.picker).toMatchObject({ effective: true });
  });

  test("callerAddedTrust reaches the controller: a refused CLI enable has its trust removed under the lock", async () => {
    const fake = memoryPickerCaStore();
    await startPicker(config({ claudeCode: { desktopMode: "gateway" } }), undefined, fake.store);
    const legacy = createCertificateAuthority({ commonName: PICKER_CA_COMMON_NAME, permittedDnsNames: [PICKER_HOST] });
    mkdirSync(join(root, "claude-picker")); writeFileSync(pickerCaCertPath(root), legacy.certPem);
    // The CLI's trust step already ran; the server refuses because Desktop is not first-party.
    await dispatch("/api/claude-desktop/picker");
    keychain.trusted = true;
    const refused = await put({ enabled: true, persist: false, trustedLocally: true, callerAddedTrust: true });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ ok: false, code: "picker_enable_refused", reason: "mode_not_committed" });
    expect(refused.body.picker.effective).toBe(false);
    expect(keychain.calls).toContain("remove-trusted-cert");
    expect(keychain.trusted).toBe(false);
    expect(fake.writes).toBe(0);
    expect(existsSync(join(root, "claude-picker", "authority.json"))).toBe(false);
    expect(readFileSync(pickerCaCertPath(root), "utf8")).toBe(legacy.certPem);
  });
});

describe("without a running picker controller", () => {
  test("status is offline, enabling is refused, and off persists and cleans up locally", async () => {
    writeFileSync(join(root, "config.json"), JSON.stringify(config({ claudeCode: { desktopMode: "first-party" } })));
    const status = await dispatch("/api/claude-desktop/picker");
    // On an unsupported platform the offline status says why first.
    expect(status.body.picker).toMatchObject({
      effective: false,
      reason: ["darwin", "win32", "linux"].includes(process.platform) ? "proxy_unavailable" : "unsupported_platform",
    });
    const on = await put({ enabled: true, persist: true });
    expect(on.status).toBe(503);
    expect(on.body.code).toBe("picker_proxy_unavailable");
    expect(persisted().claudeCode?.intercept?.picker).toBeUndefined();
    expect(applyDesktopPickerProfile({ proxyPort: 45_001 }).ok).toBe(true);
    const off = await put({ enabled: false, persist: true });
    expect(off.status).toBe(200);
    expect(persisted().claudeCode?.intercept?.picker).toBe(false);
    expect(inspectDesktopPickerProfile().kind).toBe("absent");
  });

  test("first-party apply still succeeds and reports the picker as unavailable", async () => {
    writeFileSync(join(root, "config.json"), JSON.stringify(config()));
    const applied = await dispatch("/api/claude-desktop/apply", { method: "POST", body: JSON.stringify({ mode: "first-party" }) });
    expect(applied.status).toBe(200);
    expect(applied.body).toMatchObject({ mode: "first-party", applied: true, picker: { effective: false, reason: "proxy_unavailable" } });
  });

  test("gateway apply and native disable remove a leftover picker row", async () => {
    writeFileSync(join(root, "config.json"), JSON.stringify(config({ claudeCode: { intercept: { enabled: false } } })));
    expect(applyDesktopPickerProfile({ proxyPort: 45_001 }).ok).toBe(true);
    const off = await dispatch("/api/native-integrations/claude-desktop", { method: "PUT", body: JSON.stringify({ enabled: false }) });
    expect(off.status).toBe(200);
    expect(inspectDesktopPickerProfile().kind).toBe("absent");

    expect(applyDesktopPickerProfile({ proxyPort: 45_001 }).ok).toBe(true);
    const gateway = await dispatch("/api/claude-desktop/apply", { method: "POST", body: JSON.stringify({ mode: "gateway" }) }, { fetchAllModels: async () => [] });
    expect(gateway.status).toBe(200);
    expect(inspectDesktopPickerProfile().kind).toBe("absent");
  });

  test("the picker route rejects unknown fields and non-boolean values", async () => {
    writeFileSync(join(root, "config.json"), JSON.stringify(config()));
    expect((await put({ enabled: true, persist: true, extra: 1 })).status).toBe(400);
    expect((await put({ enabled: "yes", persist: true })).status).toBe(400);
    expect((await put({ enabled: true })).status).toBe(400);
    expect((await put({ enabled: false, persist: false, callerAddedTrust: "no" })).status).toBe(400);
  });
});
