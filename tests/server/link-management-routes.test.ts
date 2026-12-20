import { isApiAuthRequired } from "../../src/server/auth-cors";
import { remoteChildHttpArgv, REMOTE_CURL_PREFLIGHT } from "../../src/link/remote-probe";
import { createHmac } from "node:crypto";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleManagementAPI } from "../../src/server/management-api";
import {
  createManagementSessionControl,
  issueGuiSession,
  managementPrincipal,
  managementSessionIssuance,
  type ManagementAuthState,
} from "../../src/server/management-auth";
import type { ManagementApiDeps } from "../../src/server/management/context";
import type { OcxConfig } from "../../src/types";
import type { LinkStore } from "../../src/link/store";
import { readLinkRetirement } from "../../src/link/retirement";
import { createLinkSupervisor, type LinkSupervisor } from "../../src/link/supervisor";
import { createLinkListenerLifecycle } from "../../src/server/index/link-listener";
import type { SshRunner, SshChild, SshRunResult } from "../../src/link/ssh-runner";
import { quoteRemote, remoteOcxArgv } from "../../src/link/ssh-argv";
import { trustedLoopbackForIngress, type ServerIngress } from "../../src/server/index/serve-options";
import * as usageLedgerScanner from "../../src/usage/ledger-scanner";
import { resetUsageAggregateCacheForTests } from "../../src/server/management/usage-aggregate-cache";

let temp = "";

/** The remote command a call site must send: ocx wrapped in the PATH prelude, quoted once. */
function remoteOcx(args: readonly string[]): string {
  return quoteRemote(remoteOcxArgv(args));
}

/** A bare `ocx` exec (a call site that skipped `remoteOcxArgv`) behaves like a remote without it. */
const BARE_OCX: SshRunResult = { code: 127, stdout: "", stderr: "bare ocx call: not wrapped by remoteOcxArgv" };

function isBareOcx(argv: readonly string[]): boolean {
  return /^'ocx'( |$)/.test(argv.at(-1) ?? "");
}

/** The line OpenSSH records for a probe: under the HostKeyAlias it ran with, as the real client does. */
function hostKeyLine(argv: readonly string[]): string {
  const alias = argv.find(value => value.startsWith("HostKeyAlias="))?.slice("HostKeyAlias=".length) ?? "client";
  return alias + " ssh-ed25519 AAAA\n";
}

function config(): OcxConfig {
  return { port: 10100, hostname: "127.0.0.1", runtimeRole: "hub", defaultProvider: "mock", providers: {}, apiKeys: [] } as OcxConfig;
}

function store(): LinkStore {
  return { version: 1, listenerPort: 18181, links: [] };
}

function supervisor(events: string[]): LinkSupervisor {
  return {
    start() {},
    ensureStarted: async () => { events.push("supervisor"); },
    reload: async () => { events.push("reload"); },
    stopLink: async () => {},
    status: () => [],
    stop: async () => {},
  };
}

function harness() {
  const cfg = config();
  let current = store();
  const callbacks = new Set<(id: string) => void>();
  const events: string[] = [];
  let listenerState: "off" | "listening" | "failed" = "listening";
  const listener = {
    ensureStarted: async () => { events.push("listener"); },
    status: () => ({ state: listenerState, port: listenerState === "listening" ? current.listenerPort : null, reason: listenerState === "failed" ? "bind" : null }),
    close: async () => { events.push("close"); },
    onAuthenticatedCatalog: (callback: (id: string) => void) => { callbacks.add(callback); return () => callbacks.delete(callback); },
  };
  const deps: ManagementApiDeps = {
    readLinkStore: () => current,
    writeLinkStore: next => { current = next; events.push("store"); },
    linkSupervisor: () => supervisor(events),
    linkListener: () => listener,
    linkKnownHostsPath: () => join(temp, "known_hosts"),
    liveListenPort: () => 10100,
    issueApiKey: (cfg, name) => {
      const value = { id: `key-${cfg.apiKeys?.length ?? 0}`, name, key: "ocx_data_" + "a".repeat(40), createdAt: "2026-09-25T00:00:00.000Z" };
      cfg.apiKeys = [...(cfg.apiKeys ?? []), value];
      events.push("issue");
      return value;
    },
    revokeApiKey: (cfg, id) => {
      const before = cfg.apiKeys?.length ?? 0;
      cfg.apiKeys = (cfg.apiKeys ?? []).filter(key => key.id !== id);
      events.push("revoke");
      return before !== cfg.apiKeys.length;
    },
  };
  return { deps, config: cfg, events, listener, callbacks, setListenerState: (state: typeof listenerState) => { listenerState = state; }, get store() { return current; } };
}

function childProbe(remote: string, h: ReturnType<typeof harness>): SshRunResult | null {
  if (remote === "echo ocx-link-probe") return { code: 0, stdout: "ocx-link-probe\n", stderr: "" };
  if (remote === "cmd.exe /c echo %OS%") return { code: 127, stdout: "", stderr: "cmd absent" };
  if (remote.includes("ocx-platform")) return { code: 0, stdout: "Linux\n", stderr: "" };
  if (remote === remoteOcx(["config", "show", "--json"])) return { code: 0, stdout: '{"port":10100}', stderr: "" };
  if (remote === quoteRemote(REMOTE_CURL_PREFLIGHT)) return { code: 0, stdout: "", stderr: "" };
  if (remote === remoteOcx(["restart"])) { h.events.push("child-restart"); return { code: 0, stdout: "", stderr: "" }; }
  if (remote === quoteRemote(remoteChildHttpArgv(10100, "healthz"))) return { code: 0, stdout: JSON.stringify({ service: "opencodex", pid: 123, port: 10100, ...(h.events.includes("child-restart") ? { role: "client" } : { restartCapability: "v1" }) }) + "\n200", stderr: "" };
  if (remote === quoteRemote(remoteChildHttpArgv(10100, "v1/catalog"))) {
    for (const callback of h.callbacks) callback(h.store.links.find(link => link.direction === "hub-initiated")!.apiKeyId);
    return { code: 0, stdout: '{"models":[]}\n200', stderr: "" };
  }
  return null;
}

function applyRunner(h: ReturnType<typeof harness>, connectCode = 0): SshRunner {
  return {
    async run(argv, options) {
      const text = argv.join(" ");
      if (text.includes("ssh-keygen")) return { code: 0, stdout: "256 SHA256:abcdefghijklmnop host (ED25519)", stderr: "" };
      const knownHostOption = argv.find(value => value.startsWith("UserKnownHostsFile="));
      if (knownHostOption) writeFileSync(knownHostOption.slice("UserKnownHostsFile=".length), hostKeyLine(argv));
      if (isBareOcx(argv)) return BARE_OCX;
      const remote = argv.at(-1) ?? "";
      const child = childProbe(remote, h); if (child) return child;
      if (remote === remoteOcx(["--version"])) return { code: 0, stdout: "opencodex 2.66.0\n", stderr: "" };
      if (remote === remoteOcx(["link", "port"])) return { code: 0, stdout: JSON.stringify({ port: 2200 }), stderr: "" };
      if (remote.startsWith(`${remoteOcx(["connect", "--link", "--key-stdin", "--tunnel-port", "2200", "--link-id"])} `)) {
        const raw = new TextDecoder().decode(options?.stdin as Uint8Array);
        const id = JSON.parse(raw).apiKeyId as string;
        for (const callback of h.callbacks) callback(id);
        return { code: connectCode, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
    spawnTunnel: () => ({ pid: 1, argv: [], exited: Promise.resolve(0), kill() {} }),
  };
}

async function call(path: string, method: string, body: unknown, deps: ManagementApiDeps, principal: "admin-token" | "gui-session" = "admin-token", trustedLoopback = true, issuance: import("../../src/server/gui-session").GuiSessionIssuance | null = null, paired = true, cfg?: OcxConfig) {
  const url = new URL(`http://127.0.0.1${path}`);
  const req = new Request(url, { method, headers: { host: "127.0.0.1", "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const response = await handleManagementAPI(req, url, cfg ?? config(), deps, principal, { isPaired: () => paired, isCurrent: () => true, revokeCurrent: () => true }, { trustedLoopback, guiSessionIssuance: issuance });
  return response;
}

/** No isPaired stub: the principal, issuance and session control come from the real auth code. */
async function sessionCall(url: string, headers: Record<string, string>, state: ManagementAuthState, cfg: OcxConfig, deps: ManagementApiDeps, trustedLoopback: boolean, method = "GET", body?: unknown) {
  const req = new Request(url, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return handleManagementAPI(req, new URL(url), cfg, deps, managementPrincipal(req, state, cfg) ?? undefined, createManagementSessionControl(state), {
    trustedLoopback,
    guiSessionIssuance: managementSessionIssuance(req, state),
  });
}

function authState(): ManagementAuthState {
  return { available: true, token: `ocx_admin_${"a".repeat(43)}`, source: "environment", sessions: new Map(), pairingGrants: new Map() };
}

function versionRunner(remote: { probeCode: number; probeStderr: string; code: number; stdout: string; stderr: string }): SshRunner {
  return {
    async run(argv) {
      const text = argv.join(" ");
      if (text.includes("ssh-keygen")) return { code: 0, stdout: "256 SHA256:abcdefghijklmnop host (ED25519)", stderr: "" };
      if (isBareOcx(argv)) return BARE_OCX;
      if (argv.at(-1) === "cmd.exe /c echo %OS%") return { code: 127, stdout: "", stderr: "cmd absent" };
      if (argv.at(-1)?.includes("ocx-platform")) return { code: 0, stdout: "Linux\n", stderr: "" };
      if (argv.at(-1) === remoteOcx(["--version"])) return { code: remote.code, stdout: remote.stdout, stderr: remote.stderr };
      const knownHostOption = argv.find(value => value.startsWith("UserKnownHostsFile="));
      if (knownHostOption) writeFileSync(knownHostOption.slice("UserKnownHostsFile=".length), hostKeyLine(argv));
      return argv.at(-1) === "echo ocx-link-probe" ? { code: remote.probeCode, stdout: remote.probeCode === 0 ? "ocx-link-probe\n" : "", stderr: remote.probeStderr } : { code: 0, stdout: "", stderr: "" };
    },
    spawnTunnel: () => ({ pid: 1, argv: [], exited: Promise.resolve(0), kill() {} }),
  };
}

afterEach(() => {
  if (temp) removeTreeWithRetry(temp);
  temp = "";
});

describe("link management routes", () => {
  test("DELETE rejects malformed JSON before touching a link", async () => {
    const h = harness();
    const id = "lnk_0123456789abcdef";
    const record = { id, alias: "child", direction: "client-initiated" as const, hostKeyFingerprint: null, tunnelPort: 2200, apiKeyId: "key-old", createdAt: "2026-09-25T00:00:00.000Z" };
    h.deps.writeLinkStore!({ ...h.store, links: [record] });
    h.events.length = 0;
    const url = new URL(`http://127.0.0.1/api/link/${id}`);
    const req = new Request(url, { method: "DELETE", headers: { host: "127.0.0.1", "content-type": "application/json" }, body: "{" });
    const response = await handleManagementAPI(req, url, h.config, h.deps, "admin-token", { isPaired: () => true, isCurrent: () => true, revokeCurrent: () => true }, { trustedLoopback: true, guiSessionIssuance: null });
    expect(response?.status).toBe(400);
    expect(h.store.links).toEqual([record]);
    expect(h.events).toEqual([]);
  });
  test("DELETE refuses a link replaced while SSH disconnect is in flight", async () => {
    temp = mkdtempSync(join(tmpdir(), "ocx-link-replaced-"));
    const h = harness();
    const id = "lnk_0123456789abcdef";
    const original = { id, alias: "child", direction: "hub-initiated" as const, remotePlatform: "posix" as const, hostKeyFingerprint: "SHA256:abcdefghijklmnop", tunnelPort: 2200, apiKeyId: "key-old", createdAt: "2026-09-25T00:00:00.000Z" };
    const replacement = { ...original, apiKeyId: "key-new" };
    h.deps.writeLinkStore!({ ...h.store, links: [original] });
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    let release!: (result: SshRunResult) => void;
    const pending = new Promise<SshRunResult>(resolve => { release = resolve; });
    const runner: SshRunner = { async run() { entered(); return pending; }, spawnTunnel() { throw new Error("unexpected tunnel"); } };
    const removal = call(`/api/link/${id}`, "DELETE", {}, { ...h.deps, sshRunner: runner }, "admin-token", true, null, true, h.config);
    await started;
    h.deps.writeLinkStore!({ ...h.store, links: [replacement] });
    release({ code: 0, stdout: "", stderr: "" });
    const response = await removal;
    expect(response?.status).toBe(409);
    expect(h.events).not.toContain("revoke");
    expect(h.store.links).toEqual([replacement]);
    expect(h.events).toContain("reload");
  });
  test("retirement retains the claim across a store write failure and does not revoke twice", async () => {
    temp = mkdtempSync(join(tmpdir(), "ocx-retirement-write-"));
    const previous = process.env.OPENCODEX_HOME;
    process.env.OPENCODEX_HOME = temp;
    try {
      const h = harness();
      const initial = await call("/api/link/issue", "POST", { alias: "old", tunnelPort: 2200 }, h.deps, "admin-token", true, null, true, h.config);
      const { linkId } = await initial!.json() as { linkId: string };
      const write = h.deps.writeLinkStore!;
      h.deps.writeLinkStore = () => { throw new Error("write failed"); };
      expect((await call(`/api/link/${linkId}`, "DELETE", { force: true }, h.deps, "admin-token", true, null, true, h.config))?.status).toBe(503);
      expect(readLinkRetirement(linkId)).not.toBeNull();
      expect(h.store.links).toHaveLength(1);
      h.deps.writeLinkStore = write;
      expect((await call(`/api/link/${linkId}`, "DELETE", { force: true }, h.deps, "admin-token", true, null, true, h.config))?.status).toBe(200);
      expect(h.events.filter(event => event === "revoke")).toHaveLength(1);
      expect(readLinkRetirement(linkId)).toBeNull();
    } finally { if (previous === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = previous; }
  });
  test("lifecycle failure keeps the journal and refuses a same-id replacement", async () => {
    temp = mkdtempSync(join(tmpdir(), "ocx-retirement-lifecycle-"));
    const previous = process.env.OPENCODEX_HOME;
    process.env.OPENCODEX_HOME = temp;
    try {
      const h = harness();
      const sup = supervisor(h.events);
      let failing = true;
      sup.reload = async () => { if (failing) throw new Error("reload failed"); };
      h.deps.linkSupervisor = () => sup;
      const initial = await call("/api/link/issue", "POST", { alias: "old", tunnelPort: 2200 }, h.deps, "admin-token", true, null, true, h.config);
      const { linkId } = await initial!.json() as { linkId: string };
      const original = h.store.links[0]!;
      expect((await call(`/api/link/${linkId}`, "DELETE", { force: true }, h.deps, "admin-token", true, null, true, h.config))?.status).toBe(503);
      expect(readLinkRetirement(linkId)?.link).toEqual(original);
      const replacement = { ...original, apiKeyId: "new-key" };
      h.deps.writeLinkStore!({ ...h.store, links: [replacement] });
      failing = false;
      expect((await call(`/api/link/${linkId}`, "DELETE", { force: true }, h.deps, "admin-token", true, null, true, h.config))?.status).toBe(409);
      expect(h.store.links).toEqual([replacement]);
      expect(readLinkRetirement(linkId)?.link).toEqual(original);
    } finally { if (previous === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = previous; }
  });
  test("malformed retirement journal fails closed for an unknown link", async () => {
    temp = mkdtempSync(join(tmpdir(), "ocx-retirement-corrupt-"));
    const previous = process.env.OPENCODEX_HOME;
    process.env.OPENCODEX_HOME = temp;
    try {
      const h = harness();
      const id = "lnk_0123456789abcdef";
      mkdirSync(join(temp, "link"), { recursive: true });
      writeFileSync(join(temp, "link", `retirement-${id}.json`), "{");
      expect((await call(`/api/link/${id}`, "DELETE", { force: true }, h.deps, "admin-token", true, null, true, h.config))?.status).toBe(503);
      expect(h.events).toEqual([]);
      expect((await call("/api/link/lnk_aaaaaaaaaaaaaaaa", "DELETE", { force: true }, h.deps, "admin-token", true, null, true, h.config))?.status).toBe(404);
    } finally { if (previous === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = previous; }
  });
  test("creation during listener close leaves the new link listening", async () => {
    const h = harness();
    let listening = true;
    let entered!: () => void;
    const closing = new Promise<void>(resolve => { entered = resolve; });
    let finish!: () => void;
    const allowClose = new Promise<void>(resolve => { finish = resolve; });
    h.listener.ensureStarted = async () => { listening = true; };
    h.listener.status = () => ({ state: listening ? "listening" : "off", port: listening ? h.store.listenerPort : null, reason: null });
    h.listener.close = async () => { entered(); await allowClose; listening = false; };
    const initial = await call("/api/link/issue", "POST", { alias: "old", tunnelPort: 2200 }, h.deps, "admin-token", true, null, true, h.config);
    expect(initial?.status).toBe(200);
    const { linkId } = await initial!.json() as { linkId: string };
    const removal = call(`/api/link/${linkId}`, "DELETE", { force: true }, h.deps, "admin-token", true, null, true, h.config);
    await closing;
    const creation = await call("/api/link/issue", "POST", { alias: "new", tunnelPort: 2201 }, h.deps, "admin-token", true, null, true, h.config);
    expect(creation?.status).toBe(200);
    finish();
    expect((await removal)?.status).toBe(200);
    expect(h.store.links.map(link => link.alias)).toEqual(["new"]);
    expect(h.listener.status().state).toBe("listening");
  });
  test("failed listener restart retains retirement until a successful retry", async () => {
    const h = harness();
    let listening = true;
    let release!: () => void, entered!: () => void;
    const closing = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    let failRestart = false;
    h.listener.status = () => ({ state: listening ? "listening" : "off", port: listening ? h.store.listenerPort : null, reason: null });
    h.listener.ensureStarted = async () => { if (!failRestart) listening = true; };
    h.listener.close = async () => { entered(); await gate; listening = false; };
    const initial = await call("/api/link/issue", "POST", { alias: "old", tunnelPort: 2200 }, h.deps, "admin-token", true, null, true, h.config);
    const { linkId } = await initial!.json() as { linkId: string };
    const removal = call(`/api/link/${linkId}`, "DELETE", { force: true }, h.deps, "admin-token", true, null, true, h.config);
    await closing;
    expect((await call("/api/link/issue", "POST", { alias: "new", tunnelPort: 2201 }, h.deps, "admin-token", true, null, true, h.config))?.status).toBe(200);
    failRestart = true; release();
    expect((await removal)?.status).toBe(503);
    expect(readLinkRetirement(linkId)).not.toBeNull();
    failRestart = false;
    expect((await call(`/api/link/${linkId}`, "DELETE", { force: true }, h.deps, "admin-token", true, null, true, h.config))?.status).toBe(200);
    expect(h.listener.status().state).toBe("listening");
    expect(readLinkRetirement(linkId)).toBeNull();
  });
  test("real listener waits for close before a concurrent creation binds", async () => {
    const h = harness();
    h.deps.writeLinkStore!({ ...h.store, listenerPort: null });
    let created!: () => void;
    const newLinkStored = new Promise<void>(resolve => { created = resolve; });
    const write = h.deps.writeLinkStore!;
    h.deps.writeLinkStore = next => { write(next); if (next.links.some(link => link.alias === "new")) created(); };
    let entered!: () => void, release!: () => void;
    const closing = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const real = createLinkListenerLifecycle({
      readStore: () => h.store, writeStore: (_path, next) => h.deps.writeLinkStore!(next), captureRouteDefaults: () => {},
      serve: options => {
        const server = Bun.serve(options);
        return new Proxy(server, { get(target, key) {
          if (key === "stop") return async (force: boolean) => { entered(); await gate; await target.stop(force); };
          const value = Reflect.get(target, key, target); return typeof value === "function" ? value.bind(target) : value;
        } });
      },
    });
    real.start({ dispatch: async () => new Response("ok"), maxRequestBodySize: 1024 });
    h.deps.linkListener = () => real;
    try {
      const initial = await call("/api/link/issue", "POST", { alias: "old", tunnelPort: 2200 }, h.deps, "admin-token", true, null, true, h.config);
      const { linkId } = await initial!.json() as { linkId: string };
      const removal = call(`/api/link/${linkId}`, "DELETE", { force: true }, h.deps, "admin-token", true, null, true, h.config);
      await closing;
      const creation = call("/api/link/issue", "POST", { alias: "new", tunnelPort: 2201 }, h.deps, "admin-token", true, null, true, h.config);
      await newLinkStored;
      release();
      expect((await creation)?.status).toBe(200);
      expect((await removal)?.status).toBe(200);
      expect(real.status().state).toBe("listening");
      expect((await fetch(`http://127.0.0.1:${real.status().port}/healthz`)).status).toBeDefined();
    } finally { release(); await real.stop(); }
  });
  test("close failure retains the journal and a concurrent retry is refused until the first finishes", async () => {
    const h = harness();
    let attempts = 0, entered!: () => void, release!: () => void;
    const closing = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    h.listener.close = async () => {
      attempts++;
      if (attempts === 1) throw new Error("close failed");
      if (attempts === 2) { entered(); await gate; }
    };
    const initial = await call("/api/link/issue", "POST", { alias: "old", tunnelPort: 2200 }, h.deps, "admin-token", true, null, true, h.config);
    const { linkId } = await initial!.json() as { linkId: string };
    const remove = () => call(`/api/link/${linkId}`, "DELETE", { force: true }, h.deps, "admin-token", true, null, true, h.config);
    expect((await remove())?.status).toBe(503);
    expect(readLinkRetirement(linkId)).not.toBeNull();
    const first = remove();
    await closing;
    // The resumed removal holds the link's job admission until it ends, so a second removal of the
    // same link is refused before it can stop, revoke or close anything.
    const second = await remove();
    expect(second?.status).toBe(409);
    expect(((await second!.json()) as { error: { code: string } }).error.code).toBe("link_operation_in_progress");
    expect(readLinkRetirement(linkId)).not.toBeNull();
    release();
    expect((await first)?.status).toBe(200);
    expect(attempts).toBe(2);
    expect(readLinkRetirement(linkId)).toBeNull();
  });
  test("recreation with the retired id during close retains the journal", async () => {
    const h = harness();
    let entered!: () => void, release!: () => void;
    const closing = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    h.listener.close = async () => { entered(); await gate; };
    const initial = await call("/api/link/issue", "POST", { alias: "old", tunnelPort: 2200 }, h.deps, "admin-token", true, null, true, h.config);
    const { linkId } = await initial!.json() as { linkId: string };
    const replacement = { ...h.store.links[0]!, apiKeyId: "replacement" };
    const removal = call(`/api/link/${linkId}`, "DELETE", { force: true }, h.deps, "admin-token", true, null, true, h.config);
    await closing;
    h.deps.writeLinkStore!({ ...h.store, links: [replacement] });
    release();
    expect((await removal)?.status).toBe(503);
    expect(h.store.links).toEqual([replacement]);
    expect(readLinkRetirement(linkId)?.link.apiKeyId).not.toBe("replacement");
    expect((await call(`/api/link/${linkId}`, "DELETE", { force: true }, h.deps, "admin-token", true, null, true, h.config))?.status).toBe(409);
  });
  test("retries retirement after route intent is repaired", async () => {
    temp = mkdtempSync(join(tmpdir(), "ocx-link-retirement-retry-"));
    const previous = process.env.OPENCODEX_HOME;
    process.env.OPENCODEX_HOME = temp;
    const h = harness();
    const id = "lnk_0123456789abcdef";
    const survivor = "lnk_abcdef0123456789";
    const issued = h.deps.issueApiKey!(h.config, "link:child");
    const record = { id, alias: "child", direction: "client-initiated" as const, hostKeyFingerprint: null, tunnelPort: 2200, apiKeyId: issued.id, createdAt: "2026-09-25T00:00:00.000Z" };
    h.deps.writeLinkStore!({ ...h.store, links: [record, { ...record, id: survivor, apiKeyId: "key-2" }] });
    const path = join(temp, "route-intent.json");
    const intent = { version: 1, defaults: {}, devices: { home: { codex: { enabled: true } }, [id]: { codex: { enabled: true } }, [survivor]: { codex: { enabled: false } } }, revisions: { [id]: { codex: 1 }, [survivor]: { codex: 2 } } };
    const closedSockets: string[] = [];
    h.listener.closeLinkSockets = linkId => { closedSockets.push(linkId); };
    try {
      writeFileSync(path, "invalid");
      const first = await call(`/api/link/${id}`, "DELETE", { force: true }, h.deps, "admin-token", true, null, true, h.config);
      expect(first?.status).toBe(503);
      expect(h.config.apiKeys).toEqual([]);
      expect(h.store.links.map(link => link.id)).toEqual([survivor]);
      // The record is gone although reconciliation failed: its sockets close in this request.
      expect(closedSockets).toEqual([id]);
      writeFileSync(path, JSON.stringify(intent));
      const retry = await call(`/api/link/${id}`, "DELETE", { force: true }, h.deps, "admin-token", true, null, true, h.config);
      expect(retry?.status).toBe(200);
      expect(h.store.links.map(link => link.id)).toEqual([survivor]);
      const remaining = JSON.parse(await Bun.file(path).text());
      expect(remaining.devices).toEqual({ home: intent.devices.home, [survivor]: intent.devices[survivor] });
      expect(remaining.revisions).toEqual({ [survivor]: intent.revisions[survivor] });
    } finally {
      if (previous === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = previous;
    }
  });
  test.each([["facets", true], ["facets", false], ["report", true], ["report", false]] as const)("a %s scan failure rechecks the session (revoked=%s)", async (kind, revoked) => {
    temp = mkdtempSync(join(tmpdir(), "ocx-revoked-failed-scan-"));
    const previousHome = process.env.OPENCODEX_HOME;
    process.env.OPENCODEX_HOME = temp;
    resetUsageAggregateCacheForTests();
    const h = harness();
    let paired = true;
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const scanning = new Promise<void>(resolve => { started = resolve; });
    const spy = spyOn(usageLedgerScanner, "scanUsageLedgerCooperatively").mockImplementation(async () => {
      started(); await gate; throw new Error("fixture scan failed");
    });
    try {
      // The candidate index ingests a non-empty ledger, which is the scan this case fails;
      // facets read their counts from the same index.
      writeFileSync(join(temp, "usage.jsonl"), `${JSON.stringify({
        requestId: "fixture",
        timestamp: Date.now(),
        provider: "openai",
        model: "gpt-5.5",
        status: 200,
        durationMs: 1,
        usageStatus: "reported",
      })}\n`);
      const path = kind === "facets" ? "/api/usage/source-facets?client=all&device=all" : "/api/usage?client=all&device=unconfigured";
      const url = new URL(`http://127.0.0.1${path}`);
      const pending = handleManagementAPI(new Request(url, { headers: { host: "127.0.0.1" } }), url, h.config, h.deps, "gui-session",
        { isPaired: () => paired, isCurrent: () => paired, revokeCurrent: () => true },
        { trustedLoopback: true, guiSessionIssuance: "pairing" });
      expect(await Promise.race([scanning.then(() => "scanning"), pending.then(response => `early:${response?.status}`)])).toBe("scanning");
      paired = !revoked; release();
      const response = await pending;
      expect(response?.status).toBe(revoked ? 401 : kind === "facets" ? 503 : 500);
      if (revoked || kind === "facets") expect(response?.headers.get("cache-control")).toBe("no-store");
    } finally {
      release(); spy.mockRestore(); resetUsageAggregateCacheForTests();
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousHome;
    }
  });

  test("a revoked session cannot receive an in-flight unconfigured-key report", async () => {
    temp = mkdtempSync(join(tmpdir(), "ocx-usage-revocation-"));
    const previousHome = process.env.OPENCODEX_HOME;
    process.env.OPENCODEX_HOME = temp;
    resetUsageAggregateCacheForTests();
    const h = harness();
    let paired = true;
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const scanning = new Promise<void>(resolve => { started = resolve; });
    const original = usageLedgerScanner.scanUsageLedgerCooperatively;
    const spy = spyOn(usageLedgerScanner, "scanUsageLedgerCooperatively").mockImplementation(async options => {
      started(); await gate; return original(options);
    });
    try {
      // A non-empty ledger makes the candidate index ingest, which is the in-flight read.
      writeFileSync(join(temp, "usage.jsonl"), `${JSON.stringify({
        requestId: "fixture",
        timestamp: Date.now(),
        provider: "openai",
        model: "gpt-5.5",
        status: 200,
        durationMs: 1,
        usageStatus: "reported",
        apiKeyId: "former",
        admissionKind: "configured",
      })}\n`);
      const url = new URL("http://127.0.0.1/api/usage?client=all&device=unconfigured");
      const pending = handleManagementAPI(new Request(url, { headers: { host: "127.0.0.1" } }), url, h.config, h.deps, "gui-session",
        { isPaired: () => paired, isCurrent: () => paired, revokeCurrent: () => true },
        { trustedLoopback: true, guiSessionIssuance: "pairing" });
      expect(await Promise.race([scanning.then(() => "scanning"), pending.then(response => `early:${response?.status}`)])).toBe("scanning");
      paired = false; release();
      const response = await pending;
      expect(response?.status).toBe(401);
      expect(response?.headers.get("cache-control")).toBe("no-store");
    } finally {
      release(); spy.mockRestore(); resetUsageAggregateCacheForTests();
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousHome;
    }
  });

  test.each(["revoked", "inventory"] as const)("a facet scan fails closed when %s changes mid-read", async change => {
    temp = mkdtempSync(join(tmpdir(), "ocx-facet-revocation-"));
    const previousHome = process.env.OPENCODEX_HOME;
    process.env.OPENCODEX_HOME = temp;
    const h = harness();
    let paired = true;
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const scanning = new Promise<void>(resolve => { started = resolve; });
    const original = usageLedgerScanner.scanUsageLedgerCooperatively;
    const spy = spyOn(usageLedgerScanner, "scanUsageLedgerCooperatively").mockImplementation(async options => {
      started();
      await gate;
      return original(options);
    });
    // Facets come from the candidate index, whose ingest of a non-empty ledger is the gated scan.
    writeFileSync(join(temp, "usage.jsonl"), `${JSON.stringify({ requestId: "fixture", timestamp: Date.now(), provider: "openai",
      model: "gpt-5.5", status: 200, durationMs: 1, usageStatus: "reported" })}\n`);
    try {
      const url = new URL("http://127.0.0.1/api/usage/source-facets?client=all&device=all");
      const pending = handleManagementAPI(new Request(url, { headers: { host: "127.0.0.1", "content-type": "application/json" } }), url, h.config, h.deps, "gui-session",
        { isPaired: () => paired, isCurrent: () => paired, revokeCurrent: () => true },
        { trustedLoopback: true, guiSessionIssuance: "pairing" });
      const outcome = await Promise.race([scanning.then(() => "scanning"), pending.then(response => `early:${response?.status}`)]);
      expect(outcome).toBe("scanning");
      if (change === "revoked") paired = false;
      else h.config.apiKeys = [{ id: "new-key", name: "new", key: "fixture", createdAt: "2026-01-01T00:00:00Z" }];
      release();
      expect((await pending)?.status).toBe(change === "revoked" ? 401 : 503);
    } finally {
      release();
      spy.mockRestore();
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousHome;
    }
  });

  test("usage source facets require a session and return bounded filtered counts", async () => {
    temp = mkdtempSync(join(tmpdir(), "ocx-facets-route-"));
    const previousHome = process.env.OPENCODEX_HOME;
    process.env.OPENCODEX_HOME = temp;
    const h = harness();
    h.config.apiKeys = [{ id: "active", name: "active", key: "fixture-key", createdAt: "2026-01-01T00:00:00Z" }];
    const row = { timestamp: Date.now(), provider: "openai", model: "test", status: 200, durationMs: 1, usageStatus: "unreported", client: "codex_cli", admissionKind: "configured" };
    writeFileSync(join(temp, "usage.jsonl"), [
      { ...row, requestId: "fixture", apiKeyId: "active" },
      { ...row, requestId: "former", apiKeyId: "former" },
    ].map(value => JSON.stringify(value)).join("\n") + "\n");
    const path = "/api/usage/source-facets?client=codex&device=key&apiKeyId=active";
    try {
      expect((await call(path, "GET", undefined, h.deps, "admin-token", true, null, true, h.config))?.status).toBe(403);
      expect((await call(path, "GET", undefined, h.deps, "gui-session", true, "tailscale-identity", true, h.config))?.status).toBe(403);
      const response = await call(path, "GET", undefined, h.deps, "gui-session", true, "pairing", true, h.config);
      expect(response?.status).toBe(200);
      expect(response?.headers.get("cache-control")).toBe("no-store");
      const body = await response!.json() as { apps: Record<string, number>; sourceFilter: unknown };
      expect(body.apps.codex).toBe(1);
      expect(body.sourceFilter).toEqual({ client: "codex", device: { kind: "key", id: "active" } });
      const group = await call("/api/usage?client=codex&device=unconfigured", "GET", undefined, h.deps, "gui-session", true, "pairing", true, h.config);
      expect(group?.status).toBe(200);
      expect(group?.headers.get("cache-control")).toBe("no-store");
      expect((await group!.json() as { summary: { requests: number } }).summary.requests).toBe(1);
      appendFileSync(join(temp, "usage.jsonl"), "{invalid}\n");
      const partial = await call("/api/usage?client=codex&device=unconfigured", "GET", undefined, h.deps, "gui-session", true, "pairing", true, h.config);
      const partialBody = await partial!.json() as { usageIncomplete?: boolean; usageIncompleteReason?: string };
      expect(partialBody.usageIncomplete).toBe(true);
      expect(partialBody.usageIncompleteReason).toBeUndefined();
      expect((await call(`${path}&client=all`, "GET", undefined, h.deps, "gui-session", true, "pairing", true, h.config))?.status).toBe(400);
      expect((await call("/api/usage/source-facets?client=codex&device=key&apiKeyId=foreign", "GET", undefined, h.deps, "gui-session", true, "pairing", true, h.config))?.status).toBe(400);
      h.config.apiKeys = [{ id: "x".repeat(257), name: "long", key: "fixture-key", createdAt: "2026-01-01T00:00:00Z" }];
      expect((await call("/api/usage/source-facets?client=all&device=all", "GET", undefined, h.deps, "gui-session", true, "pairing", true, h.config))?.status).toBe(503);
      expect((await call("/api/usage?client=all&device=unconfigured", "GET", undefined, h.deps, "gui-session", true, "pairing", true, h.config))?.status).toBe(503);
    } finally {
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousHome;
    }
  });

  test("usage device inventory requires a dashboard session and exposes no key material", async () => {
    const h = harness();
    const record = { id: "lnk_0123456789abcdef", alias: "fixture-device", direction: "client-initiated" as const,
      hostKeyFingerprint: "SHA256:fixture", tunnelPort: 2222, apiKeyId: "key-one", createdAt: "2026-01-01T00:00:00Z" };
    h.deps.readLinkStore = () => ({ version: 1, listenerPort: null, links: [record] });
    expect((await call("/api/usage/devices", "GET", undefined, h.deps, "admin-token", true, null, true, h.config))?.status).toBe(403);
    expect((await call("/api/usage/devices", "GET", undefined, h.deps, "gui-session", true, "tailscale-identity", true, h.config))?.status).toBe(403);
    expect((await call("/api/usage/devices", "GET", undefined, h.deps, "gui-session", true, "pairing", false, h.config))?.status).toBe(403);
    expect((await call("/api/usage/devices", "GET", undefined, h.deps, "gui-session", true, "pairing", true, { ...h.config, runtimeRole: "client" }))?.status).toBe(403);
    const unauthUrl = new URL("http://127.0.0.1/api/usage/devices");
    expect((await handleManagementAPI(new Request(unauthUrl), unauthUrl, h.config, h.deps))?.status).toBe(403);
    const allowed = await call("/api/usage/devices", "GET", undefined, h.deps, "gui-session", true, "pairing", true, h.config);
    expect(allowed?.status).toBe(200);
    // A link whose key is not configured cannot be selected, so it is not listed.
    expect(await allowed?.json()).toEqual({ devices: [] });
    h.config.apiKeys = [{ id: "key-one", name: "", key: "fixture-key", createdAt: "2026-01-01T00:00:00Z" }];
    const linked = await call("/api/usage/devices", "GET", undefined, h.deps, "gui-session", true, "pairing", true, h.config);
    expect(await linked?.json()).toEqual({ devices: [{ apiKeyId: "key-one", alias: "fixture-device", linked: true, configured: true }] });
    h.deps.readLinkStore = () => ({ version: 1, listenerPort: null, links: [record, { ...record, id: "lnk_fedcba9876543210", alias: "other" }] });
    const duplicate = await call("/api/usage/devices", "GET", undefined, h.deps, "gui-session", true, "pairing", true, h.config);
    expect(await duplicate?.json()).toEqual({ devices: [{ apiKeyId: "key-one", alias: null, linked: true, configured: true }] });
    h.config.apiKeys = [
      { id: "key-one", name: "configured-name", key: "fixture-key", createdAt: "2026-01-01T00:00:00Z" },
      { id: "key-two", name: " hub-client ", key: "fixture-key", createdAt: "2026-01-01T00:00:00Z" },
      { id: "key-three", name: " ", key: "fixture-key", createdAt: "2026-01-01T00:00:00Z" },
    ];
    h.deps.readLinkStore = () => ({ version: 1, listenerPort: null, links: [record] });
    h.deps.readLinkStore = () => ({ version: 1, listenerPort: null, links: [record, { ...record, id: "lnk_fedcba9876543210", apiKeyId: "revoked-key", alias: "old laptop" }] });
    // Every configured key is listed and selectable, named or not; a key without a Remote Link is
    // labelled by its configured name, a link alias still wins, and a link whose key is no longer
    // configured is not selectable.
    const named = await call("/api/usage/devices", "GET", undefined, h.deps, "gui-session", true, "pairing", true, h.config);
    expect(await named?.json()).toEqual({ devices: [
      { apiKeyId: "key-one", alias: "fixture-device", linked: true, configured: true },
      { apiKeyId: "key-three", alias: null, linked: false, configured: true },
      { apiKeyId: "key-two", alias: "hub-client", linked: false, configured: true },
    ] });
    // A full configured roster stays within the picker's bound however many stale links remain.
    h.config.apiKeys = Array.from({ length: 1024 }, (_, index) => ({ id: `key-${index}`, name: "", key: "fixture-key", createdAt: "2026-01-01T00:00:00Z" }));
    const full = await call("/api/usage/devices", "GET", undefined, h.deps, "gui-session", true, "pairing", true, h.config);
    expect(((await full?.json()) as { devices: unknown[] }).devices).toHaveLength(1024);
    h.deps.readLinkStore = () => { throw new Error("damaged store"); };
    expect((await call("/api/usage/devices", "GET", undefined, h.deps, "gui-session", true, "pairing", true, h.config))?.status).toBe(503);
  });

  test("enforces dashboard, loopback admin, and Tailscale route principals", async () => {
    temp = mkdtempSync(join(tmpdir(), "ocx-link-routes-"));
    const h = harness();
    expect((await call("/api/link/issue", "POST", { alias: "a", tunnelPort: 2200 }, h.deps, "admin-token", false, null, true, h.config))?.status).toBe(403);
    expect((await call("/api/link/issue", "POST", { alias: "a", tunnelPort: 2200 }, h.deps, "admin-token", true, "tailscale-identity", true, h.config))?.status).toBe(403);
    expect((await call("/api/link/candidates", "GET", undefined, h.deps, "admin-token", true, null, true, h.config))?.status).toBe(403);
    expect((await call("/api/link/candidates", "GET", undefined, h.deps, "gui-session", true, "pairing", false, h.config))?.status).toBe(403);
    expect((await call("/api/link/status", "GET", undefined, h.deps, "admin-token", true, null, true, h.config))?.status).toBe(200);
  });

  test("admits loopback-alias admin management without exempting proxy API keys", async () => {
    temp = mkdtempSync(join(tmpdir(), "ocx-link-alias-"));
    const h = harness();
    const cfg = { ...h.config, hostname: "127.0.0.2" };
    const admin = (peer: string) => ({ peer, headers: new Headers() });
    for (const hostname of ["127.0.0.2", "127.1.2.3", "127.255.255.254"]) {
      expect(trustedLoopbackForIngress("public", hostname, admin("127.0.0.1"))).toBe(true);
      expect(trustedLoopbackForIngress("public", hostname)).toBe(false);
      expect(trustedLoopbackForIngress("public", hostname, admin("10.0.0.1"))).toBe(false);
      expect(isApiAuthRequired({ hostname })).toBe(true);
      for (const ingress of ["hub-link", "hub-management", "claude-intercept"] as const) {
        expect(trustedLoopbackForIngress(ingress, hostname, admin("127.0.0.1"))).toBe(false);
      }
    }
    for (const hostname of ["0.0.0.0", "10.0.0.1", "126.0.0.2", "128.0.0.2", "127.0.0.256", "127.0.0.2.example", "127.1"]) {
      expect(trustedLoopbackForIngress("public", hostname, admin("127.0.0.1"))).toBe(false);
    }
    for (const address of ["127.0.0.0", "127.0.0.2", "127.0.2.55", "127.255.255.255", "::ffff:127.0.2.55"]) {
      expect(trustedLoopbackForIngress("public", cfg.hostname, admin(address))).toBe(true);
    }
    expect(trustedLoopbackForIngress("public", cfg.hostname, {
      ...admin("127.0.2.55"), headers: new Headers({ via: "proxy" }),
    })).toBe(false);
    expect(trustedLoopbackForIngress("public", cfg.hostname, {
      ...admin("127.0.2.55"), declaredProxy: { origin: "https://dash.example.test", proxyAddresses: ["127.0.2.55"] },
    })).toBe(false);
    const trusted = trustedLoopbackForIngress("public", cfg.hostname, admin("127.0.2.55"));
    expect((await call("/api/link/status", "GET", undefined, h.deps, "admin-token", trusted, null, true, cfg))?.status).toBe(200);
    expect((await call("/api/link/status", "GET", undefined, h.deps, "gui-session", trusted, null, false, cfg))?.status).toBe(403);
  });

  test("uses the serve-options trusted-loopback derivation for every ingress", () => {
    const ingresses: ServerIngress[] = ["public", "unauthenticated-loopback", "hub-management", "claude-intercept", "hub-link", "local-control"];
    expect(ingresses.map(ingress => trustedLoopbackForIngress(ingress, "0.0.0.0"))).toEqual([false, true, false, false, false, true]);
    expect(trustedLoopbackForIngress("public", "127.0.0.1")).toBe(true);
    expect(trustedLoopbackForIngress("public", "::1")).toBe(true);
    // A loopback hostname never makes the hub-link, hub-management or intercept ingress trusted.
    for (const ingress of ["hub-link", "hub-management", "claude-intercept"] as const) {
      expect(trustedLoopbackForIngress(ingress, "127.0.0.1")).toBe(false);
    }
  });

  test("admits the current loopback dashboard session of a standalone runtime on trusted loopback ingress", async () => {
    temp = mkdtempSync(join(tmpdir(), "ocx-link-loopback-session-"));
    const h = harness();
    const state = authState();
    const cfg = { ...h.config, runtimeRole: "standalone" } as OcxConfig;
    const session = issueGuiSession(new Request("http://127.0.0.1:10100/", { headers: { host: "127.0.0.1:10100" } }), cfg, state);
    expect(session?.issuance).toBe("loopback");
    const headers = { host: "127.0.0.1:10100", authorization: `Bearer ${session!.token}`, "x-opencodex-gui-origin": session!.browserOrigin };
    const deps: ManagementApiDeps = { ...h.deps, sshRunner: applyRunner(h), loadLinkCandidates: () => [{ alias: "home", source: "ssh_config" }] } as ManagementApiDeps;
    const base = "http://127.0.0.1:10100";

    const status = await sessionCall(`${base}/api/link/status`, headers, state, cfg, deps, true);
    expect(status?.status).toBe(200);
    expect(await status!.json()).toMatchObject({ role: "standalone", joinAvailable: false, joinDenied: "pairing_required" });
    const listed = await sessionCall(`${base}/api/link/candidates`, headers, state, cfg, deps, true);
    expect(listed?.status).toBe(200);
    expect(await listed!.json()).toEqual({ candidates: [{ alias: "home", source: "ssh_config" }] });
    const mutation = { ...headers, origin: session!.browserOrigin, "x-opencodex-csrf-token": session!.csrfToken };
    expect((await sessionCall(`${base}/api/link/probe`, mutation, state, cfg, deps, true, "POST", { alias: "home" }))?.status).toBe(200);
    expect((await sessionCall(`${base}/api/link/probe`, headers, state, cfg, deps, true, "POST", { alias: "home" }))?.status).toBe(403);
    expect((await sessionCall(`${base}/api/link/confirm-host`, mutation, state, cfg, deps, true, "POST", { alias: "home", fingerprint: "SHA256:abcdefghijklmnop" }))?.status).toBe(200);

    // Credentialless loopback sessions may inspect and confirm a host, but cannot commit the
    // durable routing change that turns this computer into a Child.
    let joins = 0;
    const joinDeps = { ...deps, joinHome: async () => { joins += 1; return { linkId: "lnk_0123456789abcdef", apiKeyId: "key-join" }; } } as ManagementApiDeps;
    const joined = await sessionCall(`${base}/api/link/join`, mutation, state, cfg, joinDeps, true, "POST", { alias: "home" });
    expect(joined?.status).toBe(403);
    expect(joins).toBe(0);
    expect((await sessionCall(`${base}/api/link/join`, headers, state, cfg, joinDeps, true, "POST", { alias: "home" }))?.status).toBe(403);
    expect(joins).toBe(0);

    // The Home side runs end to end for this session: apply issues and connects, removal disconnects.
    const applied = await sessionCall(`${base}/api/link/apply`, mutation, state, cfg, deps, true, "POST", { alias: "home" });
    expect(applied?.status).toBe(202);
    const { linkId } = await applied!.json() as { linkId: string };
    expect(h.store.links.map(link => link.id)).toEqual([linkId]);
    for (const runtimeRole of ["hub", "client"] as const) {
      const refusedApply = await sessionCall(`${base}/api/link/apply`, mutation, state, { ...cfg, runtimeRole } as OcxConfig, deps, true, "POST", { alias: "home" });
      expect(refusedApply?.status).toBe(403);
      expect(await refusedApply!.json()).toMatchObject({ error: { code: "forbidden" } });
    }
    const removed = await sessionCall(`${base}/api/link/${linkId}`, mutation, state, cfg, deps, true, "DELETE", {});
    expect(removed?.status).toBe(200);
    expect(await removed!.json()).toEqual({ linkId });
    expect(h.store.links).toEqual([]);
    expect(cfg.apiKeys).toEqual([]);

    const untrusted = await sessionCall(`${base}/api/link/candidates`, headers, state, cfg, deps, false);
    expect(untrusted?.status).toBe(403);
    expect(await untrusted!.json()).toMatchObject({ error: { code: "forbidden" } });
    for (const runtimeRole of ["hub", "client"] as const) {
      const other = await sessionCall(`${base}/api/link/candidates`, headers, state, { ...cfg, runtimeRole } as OcxConfig, deps, true);
      expect(other?.status).toBe(403);
      expect(await other!.json()).toMatchObject({ error: { code: "forbidden" } });
    }

    const tailscaleConfig = {
      ...cfg, hostname: "0.0.0.0", runtimeRole: "hub", hub: { managementPublicOrigin: "https://hub.example.test" },
      remoteGui: { allowedTailscaleUsers: ["alice@example.test"] }, corsAllowOrigins: ["https://dashboard.example.test"],
    } as OcxConfig;
    const tailscale = issueGuiSession(new Request("https://hub.example.test/", {
      headers: { host: "hub.example.test", origin: "https://dashboard.example.test", "Tailscale-User-Login": "alice@example.test" },
    }), tailscaleConfig, state, { trustedTailscaleIngress: true });
    expect(tailscale?.issuance).toBe("tailscale-identity");
    const refused = await sessionCall("https://hub.example.test/api/link/candidates", {
      host: "hub.example.test", authorization: `Bearer ${tailscale!.token}`, "x-opencodex-gui-origin": tailscale!.browserOrigin,
    }, state, tailscaleConfig, deps, true);
    expect(refused?.status).toBe(403);
    expect(await refused!.json()).toMatchObject({ error: { code: "tailscale_session_refused" } });
  });

  test("status explains join gates without mutations and keeps the admin-token DTO exact", async () => {
    temp = mkdtempSync(join(tmpdir(), "ocx-link-join-available-"));
    const h = harness();
    const standalone = { ...h.config, runtimeRole: "standalone" } as OcxConfig;
    const paired = await call("/api/link/status", "GET", undefined, h.deps, "gui-session", true, "pairing", true, standalone);
    expect(paired?.status).toBe(200);
    expect(await paired!.json()).toMatchObject({ role: "standalone", joinAvailable: true, joinDenied: null });
    expect(paired!.headers.get("cache-control")).toBe("no-store");
    const hub = await call("/api/link/status", "GET", undefined, h.deps, "gui-session", true, "pairing", true, { ...standalone, runtimeRole: "hub" } as OcxConfig);
    expect(await hub!.json()).toMatchObject({ joinAvailable: false, joinDenied: "standalone_required" });
    const client = await call("/api/link/status", "GET", undefined, h.deps, "gui-session", true, "pairing", true, { ...standalone, runtimeRole: "client" } as OcxConfig);
    expect(await client!.json()).toMatchObject({ joinAvailable: false, joinDenied: "standalone_required" });
    // A credentialless local session cannot join even on the configured port.
    const loopback = await call("/api/link/status", "GET", undefined, h.deps, "gui-session", true, "loopback", false, standalone);
    expect(await loopback!.json()).toMatchObject({ role: "standalone", joinAvailable: false, joinDenied: "pairing_required" });
    const moved = await call("/api/link/status", "GET", undefined, { ...h.deps, liveListenPort: () => 10200 }, "gui-session", true, "loopback", false, standalone);
    expect(await moved!.json()).toMatchObject({ joinAvailable: false, joinDenied: "pairing_required" });
    const unknownPort = await call("/api/link/status", "GET", undefined, { ...h.deps, liveListenPort: () => undefined }, "gui-session", true, "loopback", false, standalone);
    expect(await unknownPort!.json()).toMatchObject({ joinAvailable: false, joinDenied: "pairing_required" });
    // Pairing takes precedence; only a paired standalone is told to fix the listening port.
    for (const liveListenPort of [() => 10200, () => undefined]) {
      const portDenied = await call("/api/link/status", "GET", undefined, { ...h.deps, liveListenPort }, "gui-session", true, "pairing", true, standalone);
      expect(await portDenied!.json()).toMatchObject({ joinAvailable: false, joinDenied: "join_port_mismatch" });
    }
    // `ocx link status` validates the admin-token answer key by key, so it gains neither field.
    const admin = await call("/api/link/status", "GET", undefined, h.deps, "admin-token", true, null, true, standalone);
    expect(Object.keys(await admin!.json()).sort()).toEqual(["child", "links", "listener", "role"]);
    const compat = await call("/api/link/status?compatibility=1", "GET", undefined, h.deps, "admin-token", true, null, true, standalone);
    expect(Object.keys(await compat!.json()).sort()).toEqual(["child", "links", "listener", "local", "role"]);
    expect(h.events).toEqual([]);
    expect(standalone.apiKeys).toEqual([]);
    expect(h.store.links).toEqual([]);
  });

  test("status with compatibility=1 maps each Home link to its observed peer verdict", async () => {
    temp = mkdtempSync(join(tmpdir(), "ocx-link-peer-status-"));
    const h = harness();
    const linked: LinkStore = { version: 1, listenerPort: 18181, links: [{ id: "lnk_0123456789abcdef", alias: "child", direction: "client-initiated",
      hostKeyFingerprint: null, tunnelPort: 2200, apiKeyId: "key-link", createdAt: "2026-10-22T00:00:00.000Z" }] };
    const asked: string[] = [];
    const deps = { ...h.deps, readLinkStore: () => linked, linkListener: () => ({ ...h.listener, peerObservation: (id: string) => {
      asked.push(id);
      return { observed: { relayAuth: "2", reported: false, version: null, features: null, observedAt: "2026-10-22T00:00:01.000Z" }, refused: null };
    } }) } as ManagementApiDeps;
    const response = await call("/api/link/status?compatibility=1", "GET", undefined, deps, "admin-token", true, null, true, h.config);
    const body = await response!.json() as { role: string; links: Array<{ peer?: { compatibility: string; relayAuth: string | null } }> };
    expect(body.role).toBe("home");
    expect(asked).toEqual(["lnk_0123456789abcdef"]);
    expect(body.links[0]!.peer).toMatchObject({ compatibility: "compatible", relayAuth: "2" });
    const plain = await call("/api/link/status", "GET", undefined, deps, "admin-token", true, null, true, { ...h.config } as OcxConfig);
    expect((await plain!.json() as { links: Array<Record<string, unknown>> }).links[0]).not.toHaveProperty("peer");
  });

  test("confirm-host keeps the parsed remote version to a bounded semver shape", async () => {
    temp = mkdtempSync(join(tmpdir(), "ocx-link-version-shape-"));
    const h = harness();
    const remote = { probeCode: 0, probeStderr: "", code: 0, stdout: "", stderr: "" };
    const deps = { ...h.deps, sshRunner: versionRunner(remote) };
    const post = (path: string, body: unknown) => call(path, "POST", body, deps, "gui-session", true, "pairing", true, h.config);
    expect((await post("/api/link/probe", { alias: "home" }))?.status).toBe(200);
    const confirm = () => post("/api/link/confirm-host", { alias: "home", fingerprint: "SHA256:abcdefghijklmnop" });
    const unrecognized = { error: { code: "remote_ocx_unrecognized", message: "The remote ocx did not report an OpenCodex version." } };

    for (const stdout of [
      `opencodex 2.66.0-${"a".repeat(65)}\n`,
      `opencodex 2.66.0+${"b".repeat(200)}\n`,
      `opencodex 2.66.0${String.fromCharCode(0x202e)}evil\n`,
      `opencodex 2.66.0-rc.1${String.fromCharCode(0x7)}\n`,
      `opencodex 2.66.0/../../x\n`,
      `opencodex 1${"0".repeat(12)}.0.0\n`,
    ]) {
      Object.assign(remote, { stdout });
      const refused = await confirm();
      expect(refused?.status).toBe(502);
      expect(await refused!.json()).toEqual(unrecognized);
    }

    // The outdated hint goes through the stderr hint bounding, so even the longest accepted
    // version cannot grow it past 160 characters.
    Object.assign(remote, { stdout: `opencodex 000000001.000000002.000000003-${"a".repeat(64)}+${"b".repeat(64)}\n` });
    const outdated = await confirm();
    expect(outdated?.status).toBe(409);
    const hint = ((await outdated!.json()) as { error: { hint: string } }).error.hint;
    expect(hint.startsWith("opencodex 000000001.000000002.000000003-aaaa")).toBe(true);
    expect(hint).toHaveLength(160);
    expect(hint.endsWith("…")).toBe(true);

    Object.assign(remote, { stdout: "opencodex 2.70.0-rc.1+build.7 (darwin arm64)\n" });
    const confirmed = await confirm();
    expect(confirmed?.status).toBe(200);
    expect(await confirmed!.json()).toEqual({ alias: "home", fingerprint: "SHA256:abcdefghijklmnop", ocxVersion: "2.70.0-rc.1+build.7" });
  });

  test("confirm-host enforces the remote ocx floor, maps failures, and keeps the probe for a retry", async () => {
    temp = mkdtempSync(join(tmpdir(), "ocx-link-version-floor-"));
    const h = harness();
    const remote = { probeCode: 255, probeStderr: "\u001b[1mhome: Permission denied (publickey).\u001b[0m\n", code: 0, stdout: "opencodex 2.32.1\n", stderr: "" };
    const deps = { ...h.deps, sshRunner: versionRunner(remote) };
    const knownHosts = join(temp, "known_hosts");
    const post = (path: string, body: unknown) => call(path, "POST", body, deps, "gui-session", true, "pairing", true, h.config);
    const confirm = () => post("/api/link/confirm-host", { alias: "home", fingerprint: "SHA256:abcdefghijklmnop" });

    const probeFailed = await post("/api/link/probe", { alias: "home" });
    expect(probeFailed?.status).toBe(502);
    expect(await probeFailed!.json()).toEqual({ error: { code: "probe_failed", message: "SSH host probing failed.", hint: "home: Permission denied (publickey)." } });
    remote.probeCode = 0;
    expect((await post("/api/link/probe", { alias: "home" }))?.status).toBe(200);

    const outdated = await confirm();
    expect(outdated?.status).toBe(409);
    expect(await outdated!.json()).toEqual({ error: { code: "remote_ocx_outdated", message: "The remote OpenCodex is older than 2.66.0.", hint: "opencodex 2.32.1" } });
    expect(existsSync(knownHosts)).toBe(false);

    for (const [code, stdout, stderr, status, body] of [
      [0, "opencodex (ocx) — Universal provider proxy for Codex\nUsage: ocx <command>\n", "", 502, { code: "remote_ocx_unrecognized", message: "The remote ocx did not report an OpenCodex version." }],
      [127, "", "sh: 1: exec: ocx: not found\n", 502, { code: "remote_ocx_missing", message: "ocx was not found on the remote host.", hint: "sh: 1: exec: ocx: not found" }],
      [255, "", "ssh: connect to host home port 22: Connection refused\r\n", 502, { code: "version_probe_failed", message: "The remote ocx version could not be confirmed.", hint: "ssh: connect to host home port 22: Connection refused" }],
    ] as const) {
      Object.assign(remote, { code, stdout, stderr });
      const refused = await confirm();
      expect(refused?.status).toBe(status);
      expect(await refused!.json()).toEqual({ error: body });
      expect(existsSync(knownHosts)).toBe(false);
    }

    Object.assign(remote, { code: 0, stdout: "opencodex 2.66.0-preview.20260925\n", stderr: "" });
    const confirmed = await confirm();
    expect(confirmed?.status).toBe(200);
    expect(await confirmed!.json()).toEqual({ alias: "home", fingerprint: "SHA256:abcdefghijklmnop", ocxVersion: "2.66.0-preview.20260925" });
    expect(existsSync(knownHosts)).toBe(true);
  });

  test("a probe hint of astral stderr is cut by code point, never before a lone surrogate", async () => {
    temp = mkdtempSync(join(tmpdir(), "ocx-link-astral-hint-"));
    const h = harness();
    const astral = String.fromCodePoint(0x1f511);
    const deps = { ...h.deps, sshRunner: versionRunner({ probeCode: 255, probeStderr: `${astral.repeat(200)}\n`, code: 0, stdout: "", stderr: "" }) };
    const probed = await call("/api/link/probe", "POST", { alias: "home" }, deps, "gui-session", true, "pairing", true, h.config);
    expect(probed?.status).toBe(502);
    const points = Array.from(((await probed!.json()) as { error: { hint: string } }).error.hint);
    expect(points).toHaveLength(160);
    expect(points.slice(0, -1).every(point => point === astral)).toBe(true);
    expect(points.at(-1)).toBe(String.fromCodePoint(0x2026));
  });

  test("apply maps a missing remote ocx to remote_ocx_missing before issuing a key", async () => {
    temp = mkdtempSync(join(tmpdir(), "ocx-link-apply-ocx-missing-"));
    const h = harness();
    const base = applyRunner(h);
    const runner: SshRunner = {
      ...base,
      async run(argv, options) {
        if (argv.at(-1) === remoteOcx(["link", "port"])) return { code: 127, stdout: "", stderr: "zsh:1: command not found: ocx\n" };
        return base.run(argv, options);
      },
    };
    const deps = { ...h.deps, sshRunner: runner };
    expect((await call("/api/link/probe", "POST", { alias: "no-ocx" }, deps, "gui-session", true, "pairing", true, h.config))?.status).toBe(200);
    expect((await call("/api/link/confirm-host", "POST", { alias: "no-ocx", fingerprint: "SHA256:abcdefghijklmnop" }, deps, "gui-session", true, "pairing", true, h.config))?.status).toBe(200);
    const response = await call("/api/link/apply", "POST", { alias: "no-ocx" }, deps, "gui-session", true, "pairing", true, h.config);
    expect(response?.status).toBe(502);
    expect(await response!.json()).toEqual({ error: { code: "remote_ocx_missing", message: "ocx was not found on the remote host.", hint: "zsh:1: command not found: ocx" } });
    expect(h.events).not.toContain("issue");
    expect(h.config.apiKeys).toEqual([]);
  });

  test("issues and force-revokes a client-initiated link with the K2/K16 DTOs", async () => {
    temp = mkdtempSync(join(tmpdir(), "ocx-link-issue-"));
    const h = harness();
    const issued = await call("/api/link/issue", "POST", { alias: "home", tunnelPort: 2200 }, h.deps, "admin-token", true, null, true, h.config);
    expect(issued?.status).toBe(200);
    const issueBody = await issued!.json() as Record<string, unknown>;
    expect(Object.keys(issueBody).sort()).toEqual(["apiKeyId", "key", "linkId", "listenerPort"]);
    expect((await call(`/api/link/${issueBody.linkId}`, "DELETE", { force: true }, h.deps, "admin-token", true, null, true, h.config))?.status).toBe(200);
    expect(h.events).toContain("close");
  });

  test("rejects a duplicate live client-initiated alias", async () => {
    temp = mkdtempSync(join(tmpdir(), "ocx-link-duplicate-client-"));
    const h = harness();
    expect((await call("/api/link/issue", "POST", { alias: "home", tunnelPort: 2200 }, h.deps, "admin-token", true, null, true, h.config))?.status).toBe(200);
    const duplicate = await call("/api/link/issue", "POST", { alias: "home", tunnelPort: 2201 }, h.deps, "admin-token", true, null, true, h.config);
    expect(duplicate?.status).toBe(409);
    expect(await duplicate!.json()).toMatchObject({ error: { code: "link_exists" } });
    expect(h.store.links).toHaveLength(1);
    expect(h.config.apiKeys).toHaveLength(1);
  });

  test("issue preserves a record written while the key is being issued", async () => {
    temp = mkdtempSync(join(tmpdir(), "ocx-link-issue-race-"));
    const h = harness();
    const other = { id: "lnk_fedcba9876543210", alias: "other", direction: "client-initiated" as const, hostKeyFingerprint: null, tunnelPort: 2201, apiKeyId: "other-key", createdAt: "2026-09-25T00:00:00.000Z" };
    const issueApiKey = h.deps.issueApiKey!;
    const deps = {
      ...h.deps,
      issueApiKey: (cfg: OcxConfig, name: string) => {
        h.deps.writeLinkStore!({ ...h.store, links: [other] });
        return issueApiKey(cfg, name);
      },
    };
    expect((await call("/api/link/issue", "POST", { alias: "home", tunnelPort: 2200 }, deps, "admin-token", true, null, true, h.config))?.status).toBe(200);
    expect(h.store.links.map(link => link.alias)).toEqual(["other", "home"]);
  });

  test("apply preserves a record written while remote SSH connect waits", async () => {
    temp = mkdtempSync(join(tmpdir(), "ocx-link-apply-race-"));
    const h = harness();
    const other = { id: "lnk_fedcba9876543210", alias: "other", direction: "client-initiated" as const, hostKeyFingerprint: null, tunnelPort: 2201, apiKeyId: "other-key", createdAt: "2026-09-25T00:00:00.000Z" };
    const baseRunner = applyRunner(h);
    const deps = {
      ...h.deps,
      sshRunner: {
        ...baseRunner,
        async run(argv: readonly string[], options?: { stdin?: string | Uint8Array }) {
          if ((argv.at(-1) ?? "").startsWith(`${remoteOcx(["connect", "--link"])} `)) h.deps.writeLinkStore!({ ...h.store, links: [other, ...h.store.links] });
          return baseRunner.run(argv, options);
        },
      },
    };
    expect((await call("/api/link/probe", "POST", { alias: "home" }, deps, "gui-session", true, "pairing", true, h.config))?.status).toBe(200);
    expect((await call("/api/link/confirm-host", "POST", { alias: "home", fingerprint: "SHA256:abcdefghijklmnop" }, deps, "gui-session", true, "pairing", true, h.config))?.status).toBe(200);
    expect((await call("/api/link/apply", "POST", { alias: "home" }, deps, "gui-session", true, "pairing", true, h.config))?.status).toBe(202);
    expect(h.store.links.map(link => link.alias)).toEqual(["other", "home"]);
  });

  test("remove preserves a record written while remote disconnect waits", async () => {
    temp = mkdtempSync(join(tmpdir(), "ocx-link-remove-race-"));
    const h = harness();
    const existing = { id: "lnk_0123456789abcdef", alias: "home", direction: "hub-initiated" as const, remotePlatform: "posix" as const, hostKeyFingerprint: "SHA256:abcdefghijklmnop", tunnelPort: 2200, apiKeyId: "key-1", createdAt: "2026-09-25T00:00:00.000Z" };
    const other = { id: "lnk_fedcba9876543210", alias: "other", direction: "client-initiated" as const, hostKeyFingerprint: null, tunnelPort: 2201, apiKeyId: "other-key", createdAt: "2026-09-25T00:00:00.000Z" };
    h.deps.writeLinkStore!({ ...h.store, links: [existing] });
    const runner: SshRunner = {
      async run(argv) {
        if (argv.at(-1) !== remoteOcx(["disconnect", "--expect-link", "lnk_0123456789abcdef"])) return BARE_OCX;
        h.deps.writeLinkStore!({ ...h.store, links: [existing, other] });
        return { code: 0, stdout: "", stderr: "" };
      },
      spawnTunnel: () => ({ pid: 1, argv: [], exited: Promise.resolve(0), kill() {} }),
    };
    expect((await call("/api/link/lnk_0123456789abcdef", "DELETE", {}, { ...h.deps, sshRunner: runner }, "admin-token", true, null, true, h.config))?.status).toBe(200);
    expect(h.store.links.map(link => link.alias)).toEqual(["other"]);
  });

  test("R1c: force DELETE and POST reconnect cannot recreate a removed tunnel", async () => {
    temp = mkdtempSync(join(tmpdir(), "ocx-link-force-remove-drain-"));
    const h = harness();
    const id = "lnk_0123456789abcdef";
    h.deps.writeLinkStore!({ ...h.store, links: [{ id, alias: "child", direction: "hub-initiated", remotePlatform: "posix" as const, hostKeyFingerprint: "SHA256:abcdefghijklmnop", tunnelPort: 2200, apiKeyId: "key-1", createdAt: "2026-09-25T00:00:00.000Z" }] });
    let exitOld!: (code: number) => void;
    const oldExit = new Promise<number>(resolve => { exitOld = resolve; });
    let killed!: () => void;
    const draining = new Promise<void>(resolve => { killed = resolve; });
    const live = new Set<SshChild>();
    let spawned = 0;
    let tick!: () => void;
    const runner: SshRunner = {
      async run() { throw new Error("force removal must skip remote disconnect"); },
      spawnTunnel(argv) {
        const first = spawned === 0;
        let finish!: (code: number) => void;
        const exited = first ? oldExit : new Promise<number>(resolve => { finish = resolve; });
        const child: SshChild = { pid: 400 + spawned++, argv: [...argv], exited,
          kill: () => { if (first) killed(); else finish(143); },
        };
        live.add(child);
        void exited.then(() => live.delete(child));
        return child;
      },
    };
    const real = createLinkSupervisor({ readStore: () => h.store, runner,
      readPidfile: () => null, writePidfile: () => {}, removePidfile: () => {},
      setTimer: callback => { tick = callback; return 1 as unknown as ReturnType<typeof setInterval>; }, clearTimer: () => {},
    });
    real.start();
    let closed = false;
    let removalEntered!: () => void;
    const removalStopping = new Promise<void>(resolve => { removalEntered = resolve; });
    const stopLink = real.stopLink;
    real.stopLink = linkId => {
      const stopped = stopLink(linkId);
      removalEntered();
      return stopped;
    };
    const deps: ManagementApiDeps = { ...h.deps, sshRunner: runner, linkSupervisor: () => real,
      revokeApiKey: () => true,
      linkListener: () => ({ ...h.listener, close: async () => { closed = true; h.setListenerState("off"); } }),
    };
    const reconnect = call(`/api/link/${id}/reconnect`, "POST", undefined, deps, "admin-token", true, null, true, h.config);
    await draining;
    let removed = false;
    const removal = call(`/api/link/${id}`, "DELETE", { force: true }, deps, "admin-token", true, null, true, h.config)
      .then(response => { removed = true; return response; });
    await removalStopping;
    for (let turn = 0; turn < 12; turn += 1) await Promise.resolve();
    const removedBeforeExit = removed;
    const closedBeforeExit = closed;
    const liveBeforeExit = live.size;
    const spawnedBeforeExit = spawned;
    exitOld(143);
    try {
      const [reconnected, deleted] = await Promise.all([reconnect, removal]);
      expect(deleted?.status).toBe(200);
      expect(reconnected?.status).toBe(503);
      expect(await reconnected!.json()).toMatchObject({ error: { code: "link_unavailable" } });
      expect(removedBeforeExit).toBe(false);
      expect(closedBeforeExit).toBe(false);
      expect(liveBeforeExit).toBe(1);
      expect(spawnedBeforeExit).toBe(1);
      expect(h.store.links).toHaveLength(0);
      expect(closed).toBe(true);
      tick();
      expect(spawned).toBe(1);
      expect(live.size).toBe(0);
      expect(real.status()).toEqual([]);
    } finally { await Promise.all([reconnect, removal]); await real.stop(); }
  });

  test.each([0, 1])("DELETE holds the real supervisor through remote cleanup (exit %s)", async code => {
    temp = mkdtempSync(join(tmpdir(), "ocx-link-remove-hold-"));
    const h = harness();
    const id = "lnk_0123456789abcdef";
    h.deps.writeLinkStore!({ ...h.store, links: [{ id, alias: "child", direction: "hub-initiated", remotePlatform: "posix" as const, hostKeyFingerprint: "SHA256:abcdefghijklmnop", tunnelPort: 2200, apiKeyId: "key-1", createdAt: "2026-09-25T00:00:00.000Z" }] });
    let release!: (value: SshRunResult) => void;
    const remote = new Promise<SshRunResult>(resolve => { release = resolve; });
    let entered!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const live = new Set<SshChild>();
    let spawned = 0;
    let tick!: () => void;
    const runner: SshRunner = {
      async run() { entered(); return remote; },
      spawnTunnel(argv) {
        let exit!: (code: number) => void;
        const exited = new Promise<number>(resolve => { exit = resolve; });
        const child: SshChild = { pid: 400 + spawned++, argv: [...argv], exited, kill: () => exit(143) };
        live.add(child);
        void exited.then(() => live.delete(child));
        return child;
      },
    };
    const real = createLinkSupervisor({ readStore: () => h.store, runner,
      readPidfile: () => null, writePidfile: () => {}, removePidfile: () => {},
      setTimer: callback => { tick = callback; return 1 as unknown as ReturnType<typeof setInterval>; }, clearTimer: () => {},
    });
    real.start();
    const deps = { ...h.deps, sshRunner: runner, linkSupervisor: () => real };
    const removal = call(`/api/link/${id}`, "DELETE", {}, deps, "admin-token", true, null, true, h.config);
    await waiting;
    try {
      expect(await real.reconnect(id)).toBe(false);
      await real.reload();
      tick();
      expect(spawned).toBe(1);
      expect(live.size).toBe(0);
      release({ code, stdout: "", stderr: code ? "disconnect failed" : "" });
      expect((await removal)?.status).toBe(code ? 502 : 200);
      tick();
      expect(spawned).toBe(code ? 2 : 1);
      expect(live.size).toBe(code ? 1 : 0);
      if (!code) expect(await real.reconnect(id)).toBe(false);
    } finally {
      release({ code, stdout: "", stderr: code ? "disconnect failed" : "" });
      await removal;
      await real.stop();
    }
  });

  test("restarts a hub tunnel before reporting a failed remote disconnect", async () => {
    temp = mkdtempSync(join(tmpdir(), "ocx-link-disconnect-failed-"));
    const h = harness();
    h.deps.writeLinkStore!({ ...h.store, links: [{
      id: "lnk_0123456789abcdef",
      alias: "home",
      direction: "hub-initiated", remotePlatform: "posix" as const,
      hostKeyFingerprint: "SHA256:abcdefghijklmnop",
      tunnelPort: 2200,
      apiKeyId: "key-1",
      createdAt: "2026-09-25T00:00:00.000Z",
    }] });
    const runner: SshRunner = {
      async run() { return { code: 1, stdout: "", stderr: "disconnect failed" }; },
      spawnTunnel: () => ({ pid: 1, argv: [], exited: Promise.resolve(0), kill() {} }),
    };
    const response = await call("/api/link/lnk_0123456789abcdef", "DELETE", {}, { ...h.deps, sshRunner: runner }, "admin-token", true, null, true, h.config);
    expect(response?.status).toBe(502);
    expect(await response!.json()).toMatchObject({ error: { code: "remote_disconnect_failed" } });
    expect(h.events).toContain("reload");
    expect(h.store.links).toHaveLength(1);
  });

  test("reconnect restarts a Home-initiated tunnel for either principal and refuses everything else", async () => {
    temp = mkdtempSync(join(tmpdir(), "ocx-link-reconnect-"));
    const h = harness();
    const reconnected: string[] = [];
    let restartable = true;
    const deps: ManagementApiDeps = {
      ...h.deps,
      linkSupervisor: () => ({ ...supervisor(h.events), reconnect: async (id: string) => { reconnected.push(id); return restartable; } }),
    };
    h.deps.writeLinkStore!({ ...h.store, links: [{
      id: "lnk_0123456789abcdef",
      alias: "child",
      direction: "hub-initiated", remotePlatform: "posix" as const,
      hostKeyFingerprint: "SHA256:abcdefghijklmnop",
      tunnelPort: 2200,
      apiKeyId: "key-1",
      createdAt: "2026-09-25T00:00:00.000Z",
    }, {
      id: "lnk_fedcba9876543210",
      alias: "home",
      direction: "client-initiated",
      hostKeyFingerprint: null,
      tunnelPort: 2201,
      apiKeyId: "key-2",
      createdAt: "2026-09-25T00:00:00.000Z",
    }] });
    const path = "/api/link/lnk_0123456789abcdef/reconnect";
    const ok = await call(path, "POST", undefined, deps, "admin-token", true, null, true, h.config);
    expect(ok?.status).toBe(200);
    expect(await ok!.json()).toEqual({ linkId: "lnk_0123456789abcdef" });
    expect(h.events).toContain("supervisor");
    expect((await call(path, "POST", undefined, deps, "gui-session", true, "pairing", true, h.config))?.status).toBe(200);
    expect(reconnected).toEqual(["lnk_0123456789abcdef", "lnk_0123456789abcdef"]);
    expect((await call(path, "POST", undefined, deps, "admin-token", false, null, true, h.config))?.status).toBe(403);
    expect((await call(path, "POST", undefined, deps, "admin-token", true, "tailscale-identity", true, h.config))?.status).toBe(403);
    const childOwned = await call("/api/link/lnk_fedcba9876543210/reconnect", "POST", undefined, deps, "admin-token", true, null, true, h.config);
    expect(childOwned?.status).toBe(409);
    expect(await childOwned!.json()).toMatchObject({ error: { code: "link_not_home_initiated" } });
    const missing = await call("/api/link/lnk_0000000000000000/reconnect", "POST", undefined, deps, "admin-token", true, null, true, h.config);
    expect(missing?.status).toBe(404);
    expect(await missing!.json()).toMatchObject({ error: { code: "link_not_found" } });
    expect((await call("/api/link/not-a-link/reconnect", "POST", undefined, deps, "admin-token", true, null, true, h.config))?.status).toBe(400);
    h.setListenerState("failed");
    const unbound = await call(path, "POST", undefined, deps, "admin-token", true, null, true, h.config);
    expect(unbound?.status).toBe(503);
    expect(await unbound!.json()).toMatchObject({ error: { code: "listener_unavailable" } });
    expect(reconnected).toHaveLength(2);
    h.setListenerState("listening");
    restartable = false;
    const refused = await call(path, "POST", undefined, deps, "admin-token", true, null, true, h.config);
    expect(refused?.status).toBe(503);
    expect(await refused!.json()).toMatchObject({ error: { code: "link_unavailable" } });
    expect(reconnected).toHaveLength(3);
    expect(h.store.links).toHaveLength(2);
  });

  test("issue starts the supervisor once a recovered listener binds", async () => {
    temp = mkdtempSync(join(tmpdir(), "ocx-link-issue-recover-"));
    const h = harness();
    h.setListenerState("failed");
    const deps = {
      ...h.deps,
      linkListener: () => ({
        ...h.listener,
        ensureStarted: async () => { h.events.push("listener"); h.setListenerState("listening"); },
      }),
    };
    const response = await call("/api/link/issue", "POST", { alias: "home", tunnelPort: 2200 }, deps, "admin-token", true, null, true, h.config);
    expect(response?.status).toBe(200);
    expect(h.events.indexOf("listener")).toBeLessThan(h.events.indexOf("supervisor"));
  });

  test("rejects issue when ensureStarted leaves the listener failed and compensates", async () => {
    temp = mkdtempSync(join(tmpdir(), "ocx-link-listener-failed-"));
    const h = harness();
    h.setListenerState("failed");
    const response = await call("/api/link/issue", "POST", { alias: "failed-listener", tunnelPort: 2200 }, h.deps, "admin-token", true, null, true, h.config);
    expect(response?.status).toBe(503);
    expect(await response!.json()).toMatchObject({ error: { code: "listener_unavailable" } });
    expect(h.store.links).toHaveLength(0);
    expect(h.config.apiKeys).toEqual([]);
    expect(h.events).toContain("close");
  });

  test("returns listener_unavailable from apply and closes after successful compensation", async () => {
    temp = mkdtempSync(join(tmpdir(), "ocx-link-apply-listener-failed-"));
    const h = harness();
    const deps = { ...h.deps, sshRunner: applyRunner(h) };
    expect((await call("/api/link/probe", "POST", { alias: "failed-apply" }, deps, "gui-session", true, "pairing", true, h.config))?.status).toBe(200);
    expect((await call("/api/link/confirm-host", "POST", { alias: "failed-apply", fingerprint: "SHA256:abcdefghijklmnop" }, deps, "gui-session", true, "pairing", true, h.config))?.status).toBe(200);
    h.setListenerState("failed");
    const response = await call("/api/link/apply", "POST", { alias: "failed-apply" }, deps, "gui-session", true, "pairing", true, h.config);
    expect(response?.status).toBe(503);
    expect(await response!.json()).toMatchObject({ error: { code: "listener_unavailable" } });
    expect(h.store.links).toHaveLength(0);
    expect(h.config.apiKeys).toEqual([]);
    expect(h.events).toContain("close");
  });

  test("retains an apply record when remote failure revocation fails", async () => {
    temp = mkdtempSync(join(tmpdir(), "ocx-link-apply-revoke-failed-"));
    const h = harness();
    const deps = { ...h.deps, sshRunner: applyRunner(h, 1), revokeApiKey: () => false };
    expect((await call("/api/link/probe", "POST", { alias: "remote-failed" }, deps, "gui-session", true, "pairing", true, h.config))?.status).toBe(200);
    expect((await call("/api/link/confirm-host", "POST", { alias: "remote-failed", fingerprint: "SHA256:abcdefghijklmnop" }, deps, "gui-session", true, "pairing", true, h.config))?.status).toBe(200);
    const response = await call("/api/link/apply", "POST", { alias: "remote-failed" }, deps, "gui-session", true, "pairing", true, h.config);
    expect(response?.status).toBe(500);
    expect(await response!.json()).toMatchObject({ error: { code: "compensation_failed" } });
    expect(h.store.links).toHaveLength(1);
    const status = await call("/api/link/status", "GET", undefined, deps, "gui-session", true, "pairing", true, h.config);
    expect((await status!.json()).links[0]).toMatchObject({ state: "failed", reason: "compensation_failed" });
  });

  test("revokes an issued key when the initial link store write fails", async () => {
    temp = mkdtempSync(join(tmpdir(), "ocx-link-store-write-failed-"));
    const h = harness();
    const deps = { ...h.deps, writeLinkStore: () => { throw new Error("store write failed"); } };
    const response = await call("/api/link/issue", "POST", { alias: "write-failed", tunnelPort: 2200 }, deps, "admin-token", true, null, true, h.config);
    expect(response?.status).toBe(503);
    expect(await response!.json()).toMatchObject({ error: { code: "link_issue_failed" } });
    expect(h.config.apiKeys).toEqual([]);
    expect(h.store.links).toHaveLength(0);
  });

  test("retains and marks a link when cleanup store write fails after revocation", async () => {
    temp = mkdtempSync(join(tmpdir(), "ocx-link-cleanup-write-failed-"));
    const h = harness();
    let writes = 0;
    const deps = {
      ...h.deps,
      writeLinkStore: (next: LinkStore) => {
        writes += 1;
        if (writes === 2) throw new Error("cleanup write failed");
        h.deps.writeLinkStore!(next);
      },
    };
    h.setListenerState("failed");
    const response = await call("/api/link/issue", "POST", { alias: "cleanup-failed", tunnelPort: 2200 }, deps, "admin-token", true, null, true, h.config);
    expect(response?.status).toBe(500);
    expect(await response!.json()).toMatchObject({ error: { code: "compensation_failed" } });
    expect(h.store.links).toHaveLength(1);
    expect(h.config.apiKeys).toEqual([]);
    const status = await call("/api/link/status", "GET", undefined, deps, "admin-token", true, null, true, h.config);
    expect((await status!.json()).links[0]).toMatchObject({ state: "failed", reason: "compensation_failed" });
    // The key is already gone, so a retried removal must finish instead of failing on it forever.
    const linkId = h.store.links[0]!.id;
    const retry = await call(`/api/link/${linkId}`, "DELETE", { force: true }, h.deps, "admin-token", true, null, true, h.config);
    expect(retry?.status).toBe(200);
    expect(h.store.links).toEqual([]);
    const after = await call("/api/link/status", "GET", undefined, h.deps, "admin-token", true, null, true, h.config);
    expect((await after!.json()).links).toEqual([]);
  });

  test("duplicate apply is refused before issuing a key, without touching the existing link", async () => {
    temp = mkdtempSync(join(tmpdir(), "ocx-link-duplicate-compensation-"));
    const h = harness();
    const existing = { id: "lnk_0123456789abcdef", alias: "duplicate", direction: "hub-initiated" as const, remotePlatform: "posix" as const, hostKeyFingerprint: "SHA256:abcdefghijklmnop", tunnelPort: 2200, apiKeyId: "existing-key", createdAt: "2026-09-25T00:00:00.000Z" };
    h.deps.writeLinkStore!({ ...h.store, links: [existing] });
    const deps = { ...h.deps, revokeApiKey: () => false };
    const runner: SshRunner = {
      async run(argv) {
        const text = argv.join(" ");
        if (text.includes("ssh-keygen")) return { code: 0, stdout: "256 SHA256:abcdefghijklmnop host (ED25519)", stderr: "" };
        const knownHostOption = argv.find(value => value.startsWith("UserKnownHostsFile="));
        if (knownHostOption) writeFileSync(knownHostOption.slice("UserKnownHostsFile=".length), hostKeyLine(argv));
        if (isBareOcx(argv)) return BARE_OCX;
        const child = childProbe(argv.at(-1) ?? "", h); if (child) return child;
        if (argv.at(-1) === remoteOcx(["--version"])) return { code: 0, stdout: "opencodex 2.66.0\n", stderr: "" };
        if (argv.at(-1) === remoteOcx(["link", "port"])) return { code: 0, stdout: JSON.stringify({ port: 2200 }), stderr: "" };
        return { code: 0, stdout: "", stderr: "" };
      },
      spawnTunnel: () => ({ pid: 1, argv: [], exited: Promise.resolve(0), kill() {} }),
    };
    const routed = { ...deps, sshRunner: runner };
    expect((await call("/api/link/probe", "POST", { alias: "duplicate" }, routed, "gui-session", true, "pairing", true, h.config))?.status).toBe(200);
    expect((await call("/api/link/confirm-host", "POST", { alias: "duplicate", fingerprint: "SHA256:abcdefghijklmnop" }, routed, "gui-session", true, "pairing", true, h.config))?.status).toBe(200);
    const response = await call("/api/link/apply", "POST", { alias: "duplicate" }, routed, "gui-session", true, "pairing", true, h.config);
    expect(response?.status).toBe(409);
    expect(await response!.json()).toMatchObject({ error: { code: "link_exists" } });
    expect(h.store.links).toEqual([existing]);
    expect(h.events).not.toContain("issue");
    expect(h.events).not.toContain("revoke");
  });

  test("apply observes restart and a fresh Child relay catalog after enrollment", async () => {
    temp = mkdtempSync(join(tmpdir(), "ocx-link-apply-"));
    const h = harness();
    const runner: SshRunner = {
      async run(argv: readonly string[], options?: { stdin?: string | Uint8Array }): Promise<SshRunResult> {
        const text = argv.join(" ");
        if (text.includes("ssh-keygen")) return { code: 0, stdout: "256 SHA256:abcdefghijklmnop host (ED25519)", stderr: "" };
        const knownHostOption = argv.find(value => value.startsWith("UserKnownHostsFile="));
        if (knownHostOption) writeFileSync(knownHostOption.slice("UserKnownHostsFile=".length), hostKeyLine(argv));
        if (isBareOcx(argv)) return BARE_OCX;
        const remote = argv.at(-1) ?? "";
      const child = childProbe(remote, h); if (child) return child;
        if (remote === remoteOcx(["--version"])) return { code: 0, stdout: "opencodex 2.66.0\n", stderr: "" };
        if (remote.startsWith(`${remoteOcx(["connect", "--link", "--key-stdin", "--tunnel-port", "2200", "--link-id"])} `)) {
          h.events.push("connect");
          const raw = typeof options?.stdin === "string" ? options.stdin : new TextDecoder().decode(options?.stdin);
          const id = JSON.parse(raw ?? "{}").apiKeyId as string;
          for (const callback of h.callbacks) callback(id);
        }
        if (remote === remoteOcx(["link", "port"])) return { code: 0, stdout: JSON.stringify({ port: 2200 }), stderr: "" };
        return { code: 0, stdout: "", stderr: "" };
      },
      spawnTunnel: (_argv: readonly string[]): SshChild => ({ pid: 1, argv: [], exited: Promise.resolve(0), kill() {} }),
    };
    const deps = { ...h.deps, sshRunner: runner };
    const probed = await call("/api/link/probe", "POST", { alias: "client" }, deps, "gui-session", true, "pairing", true, h.config);
    expect(probed?.status).toBe(200);
    expect((await call("/api/link/confirm-host", "POST", { alias: "client", fingerprint: "SHA256:abcdefghijklmnop" }, deps, "gui-session", true, "pairing", true, h.config))?.status).toBe(200);
    expect((await call("/api/link/apply", "POST", { alias: "client" }, deps, "gui-session", true, "pairing", true, h.config))?.status).toBe(202);
    expect(h.events.indexOf("reload")).toBeGreaterThan(-1);
    expect(h.events.indexOf("reload")).toBeLessThan(h.events.findIndex(event => event === "connect"));
  });
});

/**
 * The link store's read-modify-write runs under the shared config mutation lock:
 * while another process holds it the DELETE must fail fast and keep the record.
 */
test("remove refuses while a cross-process holder owns the config mutation lock", async () => {
  temp = mkdtempSync(join(tmpdir(), "ocx-link-lock-"));
  const previousHome = process.env.OPENCODEX_HOME;
  process.env.OPENCODEX_HOME = temp;
  const { pathToFileURL } = await import("node:url");
  const { repoPath, repoRoot } = await import("../helpers/repo-root");
  const { watchdogMs } = await import("../helpers/ci-watchdog");
  const readyPath = join(temp, "holder-ready");
  const releasePath = join(temp, "holder-release");
  const configModuleUrl = pathToFileURL(repoPath("src/config.ts")).href;
  const childSource = `
    import { existsSync, writeFileSync } from "node:fs";
    import { withConfigMutationLockSync } from ${JSON.stringify(configModuleUrl)};
    withConfigMutationLockSync(() => {
      writeFileSync(${JSON.stringify(readyPath)}, "ready");
      while (!existsSync(${JSON.stringify(releasePath)})) Bun.sleepSync(10);
    });
  `;
  const child = Bun.spawn([process.execPath, "-e", childSource], {
    cwd: repoRoot(),
    env: { ...process.env, OPENCODEX_HOME: temp },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    const deadline = performance.now() + watchdogMs(5_000);
    while (!existsSync(readyPath) && performance.now() < deadline) await Bun.sleep(10);
    expect(existsSync(readyPath)).toBe(true);
    const h = harness();
    const existing = { id: "lnk_0123456789abcdef", alias: "home", direction: "hub-initiated" as const, remotePlatform: "posix" as const, hostKeyFingerprint: "SHA256:abcdefghijklmnop", tunnelPort: 2200, apiKeyId: "key-1", createdAt: "2026-09-25T00:00:00.000Z" };
    h.deps.writeLinkStore!({ ...h.store, links: [existing] });
    const runner: SshRunner = {
      async run() { return { code: 0, stdout: "", stderr: "" }; },
      spawnTunnel: () => ({ pid: 1, argv: [], exited: Promise.resolve(0), kill() {} }),
    };
    const response = await call("/api/link/lnk_0123456789abcdef", "DELETE", {}, { ...h.deps, sshRunner: runner }, "admin-token", true, null, true, h.config);
    expect(response?.status).toBe(503);
    expect(await response!.json()).toMatchObject({ error: { code: "link_remove_failed" } });
    expect(h.store.links).toHaveLength(1);
  } finally {
    writeFileSync(releasePath, "release");
    await child.exited.catch(() => {});
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousHome;
  }
});

for (const remotePlatform of [undefined, "windows", "posix"] as const) {
  test(`ordinary revoke disconnects ${remotePlatform ?? "legacy platformless"} records under the pinned key`, async () => {
    temp = mkdtempSync(join(tmpdir(), "ocx-platform-remove-"));
    const h = harness();
    const id = "lnk_0123456789abcdef";
    h.deps.writeLinkStore!({ ...h.store, links: [{
      id, alias: "fixture-child", direction: "hub-initiated", hostKeyFingerprint: "SHA256:abcdefghijklmnop",
      tunnelPort: 2200, apiKeyId: "fixture-key", createdAt: "2026-10-27T00:00:00.000Z",
      ...(remotePlatform === undefined ? {} : { remotePlatform }),
    }] });
    const selected = remotePlatform ?? "windows";
    const runner: SshRunner = {
      async run(argv) {
        expect(argv).toContain("StrictHostKeyChecking=yes");
        if (argv.at(-1) === "cmd.exe /c echo %OS%") return { code: 0, stdout: "Windows_NT\r\n", stderr: "" };
        expect(argv.at(-1)).toBe(quoteRemote(remoteOcxArgv(["disconnect", "--expect-link", id], selected)));
        return { code: 0, stdout: "", stderr: "" };
      },
      spawnTunnel() { throw new Error("ordinary remove must not spawn a tunnel"); },
    };
    const response = await call(`/api/link/${id}`, "DELETE", {}, { ...h.deps, sshRunner: runner }, "admin-token", true, null, true, h.config);
    expect(response?.status).toBe(200);
    expect(h.store.links).toEqual([]);
  });
}

test("apply refuses when the confirmed key is no longer the one trusted for its alias", async () => {
  temp = mkdtempSync(join(tmpdir(), "ocx-link-apply-pin-"));
  const knownHosts = join(temp, "known_hosts");
  const scenario = async (mutate?: (h: ReturnType<typeof harness>) => void, overrides: Partial<ManagementApiDeps> = {}) => {
    const h = harness();
    const base = applyRunner(h);
    const deps = {
      ...h.deps,
      ...overrides,
      sshRunner: {
        ...base,
        async run(argv: readonly string[], options?: { stdin?: string | Uint8Array }) {
          if ((argv.at(-1) ?? "") === "echo ocx-link-probe") {
            const destination = argv[argv.indexOf("--") + 1]!;
            const file = argv.find(value => value.startsWith("UserKnownHostsFile="))!.slice("UserKnownHostsFile=".length);
            // Each spelling answers with its own key, as two machines would.
            writeFileSync(file, destination + " ssh-ed25519 KEY" + destination + "\n");
            return { code: 0, stdout: "ocx-link-probe\n", stderr: "" };
          }
          if ((argv.at(-1) ?? "") === remoteOcx(["link", "port"])) mutate?.(h);
          return base.run(argv, options);
        },
      },
    };
    const confirm = async (alias: string) => {
      expect((await call("/api/link/probe", "POST", { alias }, deps, "gui-session", true, "pairing", true, h.config))?.status).toBe(200);
      expect((await call("/api/link/confirm-host", "POST", { alias, fingerprint: "SHA256:abcdefghijklmnop" }, deps, "gui-session", true, "pairing", true, h.config))?.status).toBe(200);
    };
    return { h, confirm, apply: (alias: string) => call("/api/link/apply", "POST", { alias }, deps, "gui-session", true, "pairing", true, h.config) };
  };
  // Two confirmations under case variants with different keys, before either is applied.
  const variants = await scenario();
  await variants.confirm("Home");
  await variants.confirm("home");
  const refused = await variants.apply("Home");
  expect(refused?.status).toBe(409);
  expect((await refused!.json() as { error: { code: string } }).error.code).toBe("host_key_changed");
  expect(variants.h.store.links).toEqual([]);
  expect(variants.h.events).toContain("revoke");
  // The trusted line changes while apply runs its SSH work.
  const during = await scenario(() => writeFileSync(knownHosts, "HOME ssh-ed25519 KEYother\n"));
  await during.confirm("home");
  const changed = await during.apply("home");
  expect(changed?.status).toBe(409);
  expect((await changed!.json() as { error: { code: string } }).error.code).toBe("host_key_changed");
  expect(during.h.store.links).toEqual([]);
  // Another line OpenSSH could match for the alias (a wildcard, a host list, a hashed entry) beside the
  // confirmed one, or such a line naming an unrelated host: OpenCodex never writes these shapes and the
  // check cannot rule them out, so apply refuses with its own actionable code.
  for (const extra of ["* ssh-ed25519 KEYother", "home,elsewhere ssh-ed25519 KEYother", "|1|c2FsdA==|aGFzaA== ssh-ed25519 KEYother", "beta,gamma ssh-ed25519 KEYother"]) {
    const shaped = await scenario(() => writeFileSync(knownHosts, readFileSync(knownHosts, "utf8") + extra + "\n"));
    await shaped.confirm("home");
    const response = await shaped.apply("home");
    expect(response?.status).toBe(409);
    const body = await response!.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe("trust_file_unexpected");
    expect(body.error.message).toContain("remove that line");
    expect(shaped.h.store.links).toEqual([]);
    expect(shaped.h.config.apiKeys).toEqual([]);
  }
  // Another link's line recorded hashed by an older release is another host's line: apply passes.
  const salt = Buffer.alloc(20, 5);
  const otherHashed = "|1|" + salt.toString("base64") + "|" + createHmac("sha1", salt).update("beta").digest("base64") + " ssh-ed25519 KEYbeta";
  const older = await scenario(() => writeFileSync(knownHosts, "home ssh-ed25519 KEYhome\n" + otherHashed + "\n"));
  await older.confirm("home");
  expect((await older.apply("home"))?.status).toBe(202);
  expect(older.h.store.links.map(link => link.alias)).toEqual(["home"]);
  // The same key confirmed again under another spelling still trusts exactly that key.
  const respelled = await scenario(() => writeFileSync(knownHosts, "HOME ssh-ed25519 KEYhome\n"));
  await respelled.confirm("home");
  expect((await respelled.apply("home"))?.status).toBe(202);
  expect(respelled.h.store.links.map(link => link.alias)).toEqual(["home"]);
});

test("a refused apply whose key will not revoke stores no link and starts nothing", async () => {
  temp = mkdtempSync(join(tmpdir(), "ocx-link-apply-refused-revoke-"));
  const knownHosts = join(temp, "known_hosts");
  let throwOnRead = false;
  const cases: Array<[string, (h: ReturnType<typeof harness>) => void]> = [
    ["host_key_changed", () => writeFileSync(knownHosts, "home ssh-ed25519 KEYother\n")],
    // A Home-initiated link for another spelling of the alias appears while apply runs.
    ["link_exists", h => h.deps.writeLinkStore!({ ...h.store, links: [{ id: "lnk_00000000000000aa", alias: "HOME", direction: "hub-initiated", hostKeyFingerprint: "SHA256:abcdefghijklmnop", tunnelPort: 2200, apiKeyId: "key-other", createdAt: "2026-09-25T00:00:00.000Z" }] })],
    // The locked section throws before validating (its store read fails once; cleanup can read again).
    ["exception", () => { throwOnRead = true; }],
  ];
  for (const [refusal, mutate] of cases) {
    const h = harness();
    const base = applyRunner(h);
    const deps = {
      ...h.deps,
      revokeApiKey: () => false,
      readLinkStore: () => {
        if (throwOnRead) { throwOnRead = false; throw new Error("store read failed"); }
        return h.deps.readLinkStore!();
      },
      sshRunner: {
        ...base,
        async run(argv: readonly string[], options?: { stdin?: string | Uint8Array }) {
          if ((argv.at(-1) ?? "") === "echo ocx-link-probe") {
            const file = argv.find(value => value.startsWith("UserKnownHostsFile="))!.slice("UserKnownHostsFile=".length);
            writeFileSync(file, "home ssh-ed25519 KEYhome\n");
            return { code: 0, stdout: "ocx-link-probe\n", stderr: "" };
          }
          if ((argv.at(-1) ?? "") === remoteOcx(["link", "port"])) mutate(h);
          return base.run(argv, options);
        },
      },
    };
    expect((await call("/api/link/probe", "POST", { alias: "home" }, deps, "gui-session", true, "pairing", true, h.config))?.status).toBe(200);
    expect((await call("/api/link/confirm-host", "POST", { alias: "home", fingerprint: "SHA256:abcdefghijklmnop" }, deps, "gui-session", true, "pairing", true, h.config))?.status).toBe(200);
    const response = await call("/api/link/apply", "POST", { alias: "home" }, deps, "gui-session", true, "pairing", true, h.config);
    expect(response?.status).toBe(500);
    expect((await response!.json() as { error: { code: string } }).error.code).toBe("key_cleanup_failed");
    // The refused record is never written, by apply or by its cleanup.
    expect(h.store.links.map(link => link.id)).toEqual(refusal === "link_exists" ? ["lnk_00000000000000aa"] : []);
    expect(h.events).not.toContain("reload");
    expect(h.events).not.toContain("supervisor");
    expect(h.config.apiKeys?.map(key => key.name)).toEqual(["link:home"]);
  }
});

test("a link whose first store write failed is stored again by cleanup only if it still passes the locked checks", async () => {
  temp = mkdtempSync(join(tmpdir(), "ocx-link-apply-write-failed-"));
  const knownHosts = join(temp, "known_hosts");
  const conflict = { id: "lnk_00000000000000bb", alias: "HOME", direction: "hub-initiated" as const, hostKeyFingerprint: "SHA256:abcdefghijklmnop", tunnelPort: 2201, apiKeyId: "key-other", createdAt: "2026-09-25T00:00:00.000Z" };
  const cases: Array<[string, (h: ReturnType<typeof harness>, breakStore: () => void) => void, string, string[]]> = [
    // Nothing changed while cleanup waited: the validated record is kept so its key stays visible.
    ["unchanged", () => {}, "compensation_failed", ["home"]],
    ["pin changed", () => writeFileSync(knownHosts, "home ssh-ed25519 KEYother\n"), "key_cleanup_failed", []],
    ["alias taken", h => h.deps.writeLinkStore!({ ...h.store, links: [conflict] }), "key_cleanup_failed", ["HOME"]],
    // The cleanup transaction fails too: nobody knows whether the link is stored, so the answer says so.
    ["store unavailable", (_h, breakStore) => breakStore(), "link_cleanup_uncertain", []],
  ];
  for (const [label, duringStop, code, aliases] of cases) {
    const h = harness();
    const base = applyRunner(h);
    let failWrite = false, failRead = false;
    const deps = {
      ...h.deps,
      revokeApiKey: () => false,
      readLinkStore: () => {
        if (failRead) { failRead = false; throw new Error("store read failed"); }
        return h.deps.readLinkStore!();
      },
      // The write throws before it stores anything, so its outcome is unknown to apply.
      writeLinkStore: (next: LinkStore) => {
        if (failWrite) { failWrite = false; throw new Error("store write failed"); }
        h.deps.writeLinkStore!(next);
      },
      linkSupervisor: () => ({ ...h.deps.linkSupervisor!(), stopLink: async () => { duringStop(h, () => { failRead = true; }); } }),
      sshRunner: {
        ...base,
        async run(argv: readonly string[], options?: { stdin?: string | Uint8Array }) {
          if ((argv.at(-1) ?? "") === "echo ocx-link-probe") {
            const file = argv.find(value => value.startsWith("UserKnownHostsFile="))!.slice("UserKnownHostsFile=".length);
            writeFileSync(file, "home ssh-ed25519 KEYhome\n");
            return { code: 0, stdout: "ocx-link-probe\n", stderr: "" };
          }
          if ((argv.at(-1) ?? "") === remoteOcx(["link", "port"])) failWrite = true;
          return base.run(argv, options);
        },
      },
    };
    expect((await call("/api/link/probe", "POST", { alias: "home" }, deps, "gui-session", true, "pairing", true, h.config))?.status).toBe(200);
    expect((await call("/api/link/confirm-host", "POST", { alias: "home", fingerprint: "SHA256:abcdefghijklmnop" }, deps, "gui-session", true, "pairing", true, h.config))?.status).toBe(200);
    const response = await call("/api/link/apply", "POST", { alias: "home" }, deps, "gui-session", true, "pairing", true, h.config);
    expect({ label, status: response?.status, code: (await response!.json() as { error: { code: string } }).error.code }).toEqual({ label, status: 500, code });
    expect({ label, aliases: h.store.links.map(link => link.alias) }).toEqual({ label, aliases });
    expect(h.events).not.toContain("reload");
  }
});
