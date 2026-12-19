/**
 * PUT /api/link/{id}/overrides and the ephemeral issue's overrides and lease cap (structure/remote-link.md,
 * "Per-link Codex routing"). The Home's own Codex routing is the invariant: the Codex injection is spied to answer
 * the history-provider lock a Home that keeps its OpenAI login is in, and must never be called; the Home config is
 * compared byte for byte; no SSH may run.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as desktopSwitches from "../../src/codex/desktop-switches";
import { HISTORY_PAGINATED_OPENAI_PROVIDER_LOCKED } from "../../src/codex/history-provider";
import { handleManagementAPI } from "../../src/server/management-api";
import type { ManagementApiDeps } from "../../src/server/management/context";
import type { OcxConfig } from "../../src/types";
import type { LinkRecord, LinkStore } from "../../src/link/store";
import type { LinkSupervisor } from "../../src/link/supervisor";
import type { SshRunner } from "../../src/link/ssh-runner";
import { claimLinkRetirement, clearLinkRetirement } from "../../src/link/retirement";
import { leaseKeyFingerprint, MAX_EPHEMERAL_LEASES } from "../../src/link/ephemeral-lease";
import { sharedChildOpsEngine } from "../../src/link/child-ops-engine";
import { codexSettingsDigest, projectHomeCodexSettings } from "../../src/link/codex-settings";
import { createTempHome, type TempHome } from "../helpers/temp-home";

const NOW = Date.parse("2026-12-17T00:00:00.000Z");
const AUTHLESS_DIGEST = "f218c3aa8219b089cd37ecdf2f9bea9c8cc67244bdc561dbfc1e4a1526c738d6";
const DEFAULT_DIGEST = "a2e1df2b0b9d56a93451ced069b94febaf10d07bd038b1b5ebacda849cea8378";
let home: TempHome;
let injection: ReturnType<typeof spyOn>;

beforeEach(() => {
  home = createTempHome("ocx-link-override-");
  // What a Home that keeps its OpenAI login answers when asked to switch its own Codex to authless.
  injection = spyOn(desktopSwitches, "applyCodexConfigInjection").mockImplementation(async () => ({
    applied: false, reason: "external_provider", retryable: false, detail: HISTORY_PAGINATED_OPENAI_PROVIDER_LOCKED,
  }) as never);
});
afterEach(() => { injection.mockRestore(); home.remove(); });

function ocxChild(id: string, alias: string, extra: Partial<LinkRecord> = {}): LinkRecord {
  return { id, alias, direction: "client-initiated", hostKeyFingerprint: null, tunnelPort: 19200, apiKeyId: id + "-key",
    createdAt: "2026-12-16T00:00:00.000Z", childKind: "ephemeral", ...extra };
}
const lease = (instanceId: string, expiresAt = new Date(NOW + 600_000).toISOString()) =>
  ({ instanceId, generation: 1, expiresAt, keyFingerprint: leaseKeyFingerprint("ocx_data_" + instanceId) });

function harness(links: LinkRecord[]) {
  const cfg = {
    port: 10100, hostname: "127.0.0.1", runtimeRole: "hub", defaultProvider: "mock", providers: {}, apiKeys: [],
    codexDesktopAuthless: false, syncResumeHistory: true,
  } as unknown as OcxConfig;
  let current: LinkStore = { version: 1, listenerPort: 18181, links };
  const events: string[] = [];
  const ssh: string[] = [];
  const runner: SshRunner = {
    run: async argv => { ssh.push(argv.join(" ")); throw new Error("ssh must not run"); },
    spawnTunnel: argv => { ssh.push(argv.join(" ")); throw new Error("ssh must not run"); },
  };
  const supervisor: LinkSupervisor = {
    running: () => true, start() {}, ensureStarted: async () => { events.push("supervisor"); }, reload: async () => { events.push("reload"); },
    stopLink: async id => { events.push("stop:" + id); }, status: () => [], stop: async () => {},
  };
  const listener = {
    ensureStarted: async () => { events.push("listener"); },
    status: () => ({ state: "listening" as const, port: current.listenerPort, reason: null }),
    close: async () => { events.push("close"); }, onAuthenticatedCatalog: () => () => {},
    closeLinkSockets: (id: string) => { events.push("sockets:" + id); return 0; },
  };
  const deps: ManagementApiDeps = {
    readLinkStore: () => current, writeLinkStore: next => { current = next; events.push("store"); },
    linkSupervisor: () => supervisor, linkListener: () => listener, sshRunner: runner, now: () => NOW, liveListenPort: () => 10100,
  };
  const call = async (path: string, body: unknown, method = "PUT") => {
    const url = new URL("http://127.0.0.1" + path);
    const req = new Request(url, { method, headers: { host: "127.0.0.1", "content-type": "application/json" }, body: JSON.stringify(body) });
    const response = await handleManagementAPI(req, url, cfg, deps, "admin-token", { isPaired: () => true, isCurrent: () => true, revokeCurrent: () => true }, { trustedLoopback: true, guiSessionIssuance: null });
    return { status: response!.status, body: await response!.json().catch(() => null) as Record<string, any> | null };
  };
  const override = (id: string, body: unknown) => call("/api/link/" + id + "/overrides", body);
  return { cfg, events, ssh, call, override, get store() { return current; } };
}

describe("PUT /api/link/{id}/overrides", () => {
  test("sets and clears authless on an ocx-child link; the Home's Codex routing and config are untouched", async () => {
    const original = ocxChild("lnk_00000000000000a1", "cc-01");
    const h = harness([original, ocxChild("lnk_00000000000000a2", "cc-02")]);
    const homeConfig = JSON.stringify(h.cfg);
    const homeDigest = codexSettingsDigest(projectHomeCodexSettings(h.cfg, "0.0.0").settings);

    const on = await h.override(original.id, { codexDesktopAuthless: true });
    expect(on).toEqual({ status: 200, body: { linkId: original.id, overrides: { codexDesktopAuthless: true }, codexRouting: { mode: "authless", digest: AUTHLESS_DIGEST } } });
    expect(h.store.links[0]).toEqual({ ...original, overrides: { codexDesktopAuthless: true } });
    expect(h.store.links[1]).toEqual(ocxChild("lnk_00000000000000a2", "cc-02"));

    const off = await h.override(original.id, { codexDesktopAuthless: false });
    expect(off.body).toEqual({ linkId: original.id, overrides: { codexDesktopAuthless: false }, codexRouting: { mode: "default", digest: DEFAULT_DIGEST } });
    // Clearing leaves the record exactly as it was before the override.
    expect(h.store.links[0]).toEqual(original);

    expect(injection).toHaveBeenCalledTimes(0);
    expect(JSON.stringify(h.cfg)).toBe(homeConfig);
    expect(codexSettingsDigest(projectHomeCodexSettings(h.cfg, "0.0.0").settings)).toBe(homeDigest);
    // Only links.json was written: no supervisor reload, listener change or socket close, and no SSH.
    expect(h.events).toEqual(["store", "store"]);
    expect(h.ssh).toEqual([]);
  });

  test("an override that changes nothing writes nothing", async () => {
    const h = harness([ocxChild("lnk_00000000000000a1", "cc-01")]);
    expect((await h.override("lnk_00000000000000a1", { codexDesktopAuthless: false })).status).toBe(200);
    expect(h.events).toEqual([]);
  });

  test("a full Child, an unknown link and malformed bodies are refused without a write", async () => {
    const full: LinkRecord = { id: "lnk_00000000000000b1", alias: "mac", direction: "hub-initiated", hostKeyFingerprint: "SHA256:abcdefghijklmnop",
      tunnelPort: 19300, apiKeyId: "full-key", createdAt: "2026-12-16T00:00:00.000Z" };
    const h = harness([full, ocxChild("lnk_00000000000000a1", "cc-01")]);
    const before = JSON.stringify(h.store);
    expect((await h.override(full.id, { codexDesktopAuthless: true })).body!.error.code).toBe("override_unsupported");
    expect((await h.override("lnk_00000000000000ff", { codexDesktopAuthless: true })).body!.error.code).toBe("link_not_found");
    expect((await h.override("not-a-link", { codexDesktopAuthless: true })).body!.error.code).toBe("invalid_link_id");
    for (const body of [{}, { codexDesktopAuthless: "on" }, { codexDesktopAuthless: true, linkId: "lnk_00000000000000b1" }, [true], null]) {
      expect((await h.override("lnk_00000000000000a1", body)).body!.error.code).toBe("invalid_body");
    }
    expect(JSON.stringify(h.store)).toBe(before);
    expect(injection).toHaveBeenCalledTimes(0);
  });

  test("an expired lease, an unfinished revoke and a running Child operation are refused", async () => {
    const expired = ocxChild("lnk_00000000000000c1", "vm-expired", { lease: lease("vm-expired", new Date(NOW).toISOString()) });
    const live = ocxChild("lnk_00000000000000c2", "vm-live", { lease: lease("vm-live") });
    const h = harness([expired, live]);
    const before = JSON.stringify(h.store);
    expect((await h.override(expired.id, { codexDesktopAuthless: true })).body!.error.code).toBe("lease_expired");
    const receipt = claimLinkRetirement(live, home.configDir, () => h.store, "disconnect");
    try {
      expect((await h.override(live.id, { codexDesktopAuthless: true })).body!.error.code).toBe("link_removal_in_progress");
    } finally { clearLinkRetirement(receipt, home.configDir); }
    const release = sharedChildOpsEngine().reserve(live.id);
    expect(release).not.toBeNull();
    try {
      const held = await h.override(live.id, { codexDesktopAuthless: true });
      expect(held.status).toBe(409);
      expect(held.body!.error.code).toBe("link_operation_in_progress");
    } finally { release?.(); }
    expect(JSON.stringify(h.store)).toBe(before);
    // Once nothing holds it, the live lease takes the override and keeps its lease.
    expect((await h.override(live.id, { codexDesktopAuthless: true })).status).toBe(200);
    expect(h.store.links[1]).toEqual({ ...live, overrides: { codexDesktopAuthless: true } });
  });
});

describe("POST /api/link/ephemeral overrides and lease cap", () => {
  const issue = (h: ReturnType<typeof harness>, instanceId: string, generation: number, extra: Record<string, unknown> = {}) =>
    h.call("/api/link/ephemeral", { instanceId, generation, leaseTtlSeconds: 600, tunnelPort: 19200, ...extra }, "POST");

  test("a generation issued with authless carries it; a replacement without it does not inherit it", async () => {
    const h = harness([]);
    expect((await issue(h, "cc-01", 1, { overrides: { codexDesktopAuthless: true } })).status).toBe(200);
    expect(h.store.links[0]!.overrides).toEqual({ codexDesktopAuthless: true });
    expect((await issue(h, "cc-01", 2)).status).toBe(200);
    expect(h.store.links).toHaveLength(1);
    expect("overrides" in h.store.links[0]!).toBe(false);
    for (const overrides of [{ codexDesktopAuthless: "yes" }, { other: true }, []]) {
      expect((await issue(h, "cc-01", 3, { overrides })).body!.error.code).toBe("invalid_body");
    }
    expect(injection).toHaveBeenCalledTimes(0);
    expect(h.ssh).toEqual([]);
  });

  test("a new instance beyond the live-lease cap is refused; a live replacement is not", async () => {
    const ids = (n: number) => "lnk_" + n.toString(16).padStart(16, "0");
    const full = Array.from({ length: MAX_EPHEMERAL_LEASES }, (_, index) => ocxChild(ids(index + 1), "vm-" + index, { lease: lease("vm-" + index) }));
    const h = harness(full);
    const refused = await issue(h, "vm-new", 1);
    expect(refused.status).toBe(409);
    expect(refused.body!.error.code).toBe("lease_limit");
    expect(h.store.links).toHaveLength(MAX_EPHEMERAL_LEASES);
    const replaced = await issue(h, "vm-0", 2);
    expect(replaced.status).toBe(200);
    expect(h.store.links).toHaveLength(MAX_EPHEMERAL_LEASES);
  });
});

