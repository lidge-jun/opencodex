/**
 * link.ephemeral/1 management routes: POST /api/link/ephemeral and /api/link/ephemeral/renew. Every case runs with an
 * SSH runner that records and fails any call, so "no SSH" is asserted, not assumed.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { handleManagementAPI } from "../../src/server/management-api";
import type { ManagementApiDeps } from "../../src/server/management/context";
import { getConfigPath, getDefaultConfig } from "../../src/config";
import type { OcxConfig } from "../../src/types";
import type { LinkStore } from "../../src/link/store";
import type { LinkSupervisor } from "../../src/link/supervisor";
import type { SshRunner } from "../../src/link/ssh-runner";
import { claimLinkRetirement, clearLinkRetirement } from "../../src/link/retirement";
import { tombstonesPath } from "../../src/link/tombstones";
import { createTempHome, type TempHome } from "../helpers/temp-home";
import { findOperation, readOperationsJournal } from "../../src/link/operations-journal";
import { homeHasLinks } from "../../src/routing/home-route-capture";
import { linkStorePath } from "../../src/link/paths";
import { writeLinkStore } from "../../src/link/store";
import { admissibleLinkStore, leaseAdmissionKeys, leaseKeyFingerprint } from "../../src/link/ephemeral-lease";
import { requestPolicyView, resolveApiAuth } from "../../src/server/auth-cors";

const NOW = Date.parse("2026-12-17T00:00:00.000Z");
let home: TempHome;
beforeEach(() => { home = createTempHome("ocx-link-ephemeral-"); });
afterEach(() => { home.remove(); });

function harness(initial: LinkStore = { version: 1, listenerPort: 18181, links: [] }) {
  const cfg = { port: 10100, hostname: "127.0.0.1", runtimeRole: "hub", defaultProvider: "mock", providers: {}, apiKeys: [] } as unknown as OcxConfig;
  let current = initial;
  const events: string[] = [];
  const ssh: string[] = [];
  const clock = { now: NOW };
  let counter = 0;
  const runner: SshRunner = {
    run: async argv => { ssh.push(argv.join(" ")); throw new Error("ssh must not run"); },
    spawnTunnel: argv => { ssh.push(argv.join(" ")); throw new Error("ssh must not run"); },
  };
  const supervisorState = { running: true };
  const supervisor: LinkSupervisor = {
    running: () => supervisorState.running,
    start() {}, ensureStarted: async () => { events.push("supervisor"); }, reload: async () => { events.push("reload"); },
    stopLink: async id => { events.push("stop:" + id); }, status: () => [], stop: async () => {},
  };
  const hooks: { onEnsureStarted?: () => Promise<void> } = {};
  const listener = {
    ensureStarted: async () => { events.push("listener"); const hook = hooks.onEnsureStarted; hooks.onEnsureStarted = undefined; await hook?.(); },
    status: () => ({ state: "listening" as const, port: current.listenerPort, reason: null }),
    close: async () => { events.push("close"); },
    onAuthenticatedCatalog: () => () => {},
    closeLinkSockets: (id: string) => { events.push("sockets:" + id); return 0; },
  };
  const deps: ManagementApiDeps = {
    readLinkStore: () => current,
    writeLinkStore: next => { current = next; events.push("store"); },
    linkSupervisor: () => supervisor,
    linkListener: () => listener,
    sshRunner: runner,
    now: () => clock.now,
    liveListenPort: () => 10100,
    issueApiKey: (config, name) => {
      counter += 1;
      const value = { id: "key-" + counter, name, key: "ocx_data_" + String(counter).padStart(40, "0"), createdAt: "2026-12-17T00:00:00.000Z" };
      config.apiKeys = [...(config.apiKeys ?? []), value];
      events.push("issue");
      return value;
    },
    revokeApiKey: (config, id) => {
      const before = config.apiKeys?.length ?? 0;
      config.apiKeys = (config.apiKeys ?? []).filter(key => key.id !== id);
      events.push("revoke:" + id);
      return before !== config.apiKeys.length;
    },
  };
  const call = async (path: string, body: unknown, principal: "admin-token" | "gui-session" = "admin-token", method = "POST") => {
    const url = new URL("http://127.0.0.1" + path);
    const req = new Request(url, { method, headers: { host: "127.0.0.1", "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const response = await handleManagementAPI(req, url, cfg, deps, principal, { isPaired: () => true, isCurrent: () => true, revokeCurrent: () => true }, { trustedLoopback: true, guiSessionIssuance: null });
    return { status: response!.status, body: await response!.json().catch(() => null) as Record<string, any> | null };
  };
  const issue = (instanceId: string, generation: number, leaseTtlSeconds = 600, tunnelPort = 19200) =>
    call("/api/link/ephemeral", { instanceId, generation, leaseTtlSeconds, tunnelPort });
  return { cfg, deps, events, ssh, clock, call, issue, hooks, supervisorState, get store() { return current; } };
}

const keyIds = (cfg: OcxConfig) => (cfg.apiKeys ?? []).map(key => key.id);

describe("POST /api/link/ephemeral", () => {
  test("issues a client-initiated leased link without SSH, a route list, a host key or a config key", async () => {
    const h = harness();
    const answer = await h.issue("vm-a", 1, 600, 19200);
    expect(answer.status).toBe(200);
    const record = h.store.links[0]!;
    expect(answer.body).toEqual({
      linkId: record.id, apiKeyId: expect.stringMatching(/^[0-9a-f-]{36}$/), key: expect.stringMatching(/^ocx_data_[0-9a-f]{40}$/), listenerPort: 18181,
      lease: { instanceId: "vm-a", generation: 1, expiresAt: new Date(NOW + 600_000).toISOString() }, replacedLinkId: null,
    });
    expect(record).toEqual({
      id: record.id, alias: "vm-a", direction: "client-initiated", hostKeyFingerprint: null, tunnelPort: 19200,
      apiKeyId: answer.body!.apiKeyId, createdAt: new Date(NOW).toISOString(), childKind: "ephemeral",
      lease: { instanceId: "vm-a", generation: 1, expiresAt: new Date(NOW + 600_000).toISOString(), keyFingerprint: leaseKeyFingerprint(answer.body!.key) },
    });
    // The key is stored nowhere on the Home: not a config key, not in links.json.
    expect(keyIds(h.cfg)).toEqual([]);
    expect(JSON.stringify(h.store)).not.toContain(answer.body!.key);
    expect(h.events).not.toContain("issue");
    expect(h.ssh).toEqual([]);
  });

  test("a new generation shuts the previous generation out in the same store write, with no tombstone", async () => {
    const h = harness();
    const first = await h.issue("vm-a", 1);
    const second = await h.issue("vm-a", 2);
    expect(second.status).toBe(200);
    expect(second.body!.replacedLinkId).toBe(first.body!.linkId);
    expect(h.store.links).toHaveLength(1);
    expect(h.store.links[0]!.lease).toEqual({ instanceId: "vm-a", generation: 2, expiresAt: new Date(NOW + 600_000).toISOString(), keyFingerprint: leaseKeyFingerprint(second.body!.key) });
    expect(leaseAdmissionKeys(admissibleLinkStore(h.store, NOW))).toEqual([{ keyId: second.body!.apiKeyId, fingerprint: leaseKeyFingerprint(second.body!.key) }]);
    expect(h.events).toContain("sockets:" + first.body!.linkId);
    expect(keyIds(h.cfg)).toEqual([]);
    expect(existsSync(tombstonesPath()) ? JSON.parse(readFileSync(tombstonesPath(), "utf8")).tombstones : []).toEqual([]);
    expect(h.ssh).toEqual([]);
  });

  test("the same or an older generation is refused before any key is issued", async () => {
    const h = harness();
    await h.issue("vm-a", 5);
    const before = JSON.stringify(h.store);
    expect((await h.issue("vm-a", 5)).body).toEqual({ error: { code: "generation_exists", message: expect.any(String) } });
    expect((await h.issue("vm-a", 4)).body).toEqual({ error: { code: "generation_stale", message: expect.any(String) } });
    expect(JSON.stringify(h.store)).toBe(before);
  });

  test("an alias a plain client-initiated link already uses is refused without a key", async () => {
    const h = harness({ version: 1, listenerPort: 18181, links: [{
      id: "lnk_00000000000000aa", alias: "vm-a", direction: "client-initiated", hostKeyFingerprint: null,
      tunnelPort: 19300, apiKeyId: "plain-key", createdAt: "2026-12-16T00:00:00.000Z",
    }] });
    const answer = await h.issue("vm-a", 1);
    expect(answer.status).toBe(409);
    expect(answer.body!.error.code).toBe("link_exists");
    expect(h.store.links.map(link => link.id)).toEqual(["lnk_00000000000000aa"]);
  });

  test("a previous generation an unfinished removal holds is left to it", async () => {
    const h = harness();
    const first = await h.issue("vm-a", 1);
    const receipt = claimLinkRetirement(h.store.links[0]!, home.configDir, () => h.store, "disconnect");
    try {
      const answer = await h.issue("vm-a", 2);
      expect(answer.status).toBe(409);
      expect(answer.body!.error.code).toBe("link_removal_in_progress");
      expect(h.store.links.map(link => link.id)).toEqual([first.body!.linkId]);
    } finally { clearLinkRetirement(receipt, home.configDir); }
  });

  test("malformed bodies are refused before anything is written", async () => {
    const h = harness();
    const bodies: unknown[] = [
      {}, { instanceId: "vm-a", generation: 1, leaseTtlSeconds: 600 },
      { instanceId: "vm-a", generation: 1, leaseTtlSeconds: 29, tunnelPort: 19200 },
      { instanceId: "vm-a", generation: 1, leaseTtlSeconds: 2_592_001, tunnelPort: 19200 },
      { instanceId: "vm-a", generation: 0, leaseTtlSeconds: 600, tunnelPort: 19200 },
      { instanceId: "vm-a", generation: "1", leaseTtlSeconds: 600, tunnelPort: 19200 },
      { instanceId: "-vm", generation: 1, leaseTtlSeconds: 600, tunnelPort: 19200 },
      { instanceId: "vm a", generation: 1, leaseTtlSeconds: 600, tunnelPort: 19200 },
      { instanceId: "vm-a", generation: 1, leaseTtlSeconds: 600, tunnelPort: 80 },
      { instanceId: "vm-a", generation: 1, leaseTtlSeconds: 600, tunnelPort: 19200, alias: "x" },
    ];
    for (const body of bodies) {
      const answer = await h.call("/api/link/ephemeral", body);
      expect(answer.status).toBe(400);
      expect(answer.body!.error.code).toBe("invalid_body");
    }
    expect(h.store.links).toEqual([]);
  });

  test("only the admin token may issue", async () => {
    const h = harness();
    const answer = await h.call("/api/link/ephemeral", { instanceId: "vm-a", generation: 1, leaseTtlSeconds: 600, tunnelPort: 19200 }, "gui-session");
    expect(answer.status).toBe(403);
    expect(h.store.links).toEqual([]);
  });

  test("a key is never handed out once a newer generation replaced it or its lease ran out during the wait", async () => {
    const h = harness();
    let second: Awaited<ReturnType<typeof h.issue>> | undefined;
    h.hooks.onEnsureStarted = async () => { second = await h.issue("vm-a", 2); };
    const first = await h.issue("vm-a", 1);
    expect(first.status).toBe(409);
    expect(first.body).toEqual({ error: { code: "link_superseded", message: expect.any(String) } });
    expect(second!.status).toBe(200);
    expect(h.store.links.map(link => link.lease!.generation)).toEqual([2]);
    h.hooks.onEnsureStarted = async () => { h.clock.now = NOW + 30_000; };
    const late = await h.issue("vm-b", 1, 30);
    expect(late.status).toBe(409);
    expect(late.body!.error.code).toBe("lease_expired");
    expect(JSON.stringify(late.body)).not.toContain("ocx_data_");
  });

  test("a purge of a lease is refused before anything changes: there is no machine to clean", async () => {
    const h = harness();
    const first = await h.issue("vm-a", 1);
    const answer = await h.call("/api/link/" + first.body!.linkId, { purge: true }, "admin-token", "DELETE");
    expect(answer.status).toBe(409);
    expect(answer.body!.error.code).toBe("purge_unsupported");
    expect(h.store.links.map(link => link.id)).toEqual([first.body!.linkId]);
    expect(h.ssh).toEqual([]);
  });

  test("renewing or removing a lease never starts a stopped supervisor (a Home whose listener could not bind)", async () => {
    const h = harness();
    const first = await h.issue("vm-a", 1);
    h.supervisorState.running = false;
    const before = h.events.filter(event => event === "reload").length;
    expect((await h.call("/api/link/ephemeral/renew", { instanceId: "vm-a", generation: 1, leaseTtlSeconds: 900 })).status).toBe(200);
    expect((await h.call("/api/link/" + first.body!.linkId, undefined, "admin-token", "DELETE")).status).toBe(200);
    expect(h.events.filter(event => event === "reload").length).toBe(before);
    expect(h.store.links).toEqual([]);
    h.supervisorState.running = true;
    await h.issue("vm-b", 1);
    const afterIssue = h.events.filter(event => event === "reload").length;
    expect((await h.call("/api/link/ephemeral/renew", { instanceId: "vm-b", generation: 1, leaseTtlSeconds: 900 })).status).toBe(200);
    expect(h.events.filter(event => event === "reload").length).toBe(afterIssue + 1);
  });

  test("a bodyless revoke removes an ephemeral link without SSH or a tombstone", async () => {
    const h = harness();
    const first = await h.issue("vm-a", 1);
    const answer = await h.call("/api/link/" + first.body!.linkId, undefined, "admin-token", "DELETE");
    expect(answer.status).toBe(200);
    expect(h.store.links).toEqual([]);
    expect(existsSync(tombstonesPath()) ? JSON.parse(readFileSync(tombstonesPath(), "utf8")).tombstones : []).toEqual([]);
    expect(h.ssh).toEqual([]);
  });

  test("a journalled revoke records the lease key revoked only once its record is gone", async () => {
    const h = harness();
    const first = await h.issue("vm-a", 1);
    h.deps.linkOperationMarkHook = (effect, phase) => { if (effect === "record_removed" && phase === "intent") throw new Error("journal write failed"); };
    const failed = await h.call("/api/link/" + first.body!.linkId, { operationId: "op-lease-1" }, "admin-token", "DELETE");
    expect(failed.status).not.toBe(200);
    // The lease (and so its key) is still listed: the journal must not claim the key was revoked.
    expect(h.store.links.map(link => link.id)).toEqual([first.body!.linkId]);
    const op = findOperation(readOperationsJournal(), "op-lease-1");
    expect(op?.effects.some(effect => effect.effect === "key_revoked" && effect.phase === "done")).toBe(false);
    h.deps.linkOperationMarkHook = undefined;
    const second = await h.issue("vm-b", 1);
    const ok = await h.call("/api/link/" + second.body!.linkId, { operationId: "op-lease-2" }, "admin-token", "DELETE");
    expect(ok.status).toBe(200);
    const effects = findOperation(readOperationsJournal(), "op-lease-2")!.effects.map(effect => effect.effect + ":" + effect.phase);
    expect(effects.indexOf("key_revoked:done")).toBeGreaterThan(effects.indexOf("record_removed:intent"));
  });

  test("a Home whose only links are leases protects no route defaults (the ocx-child reads no route intent)", () => {
    writeLinkStore(linkStorePath(), { version: 1, listenerPort: null, links: [{
      id: "lnk_00000000000000bb", alias: "vm-a", direction: "client-initiated", hostKeyFingerprint: null, tunnelPort: 19200,
      apiKeyId: "lease-key", createdAt: "2026-12-16T00:00:00.000Z", childKind: "ephemeral",
      lease: { instanceId: "vm-a", generation: 1, expiresAt: new Date(NOW + 60_000).toISOString(), keyFingerprint: "a".repeat(64) },
    }] });
    expect(homeHasLinks()).toBe(false);
  });

  test("the plain revoke removes an ephemeral link without SSH or a tombstone", async () => {
    const h = harness();
    const first = await h.issue("vm-a", 1);
    const answer = await h.call("/api/link/" + first.body!.linkId, { force: true }, "admin-token", "DELETE");
    expect(answer.status).toBe(200);
    expect(h.store.links).toEqual([]);
    expect(keyIds(h.cfg)).toEqual([]);
    expect(existsSync(tombstonesPath()) ? JSON.parse(readFileSync(tombstonesPath(), "utf8")).tombstones : []).toEqual([]);
    expect(h.ssh).toEqual([]);
  });
});

describe("POST /api/link/ephemeral/renew", () => {
  const renew = (h: ReturnType<typeof harness>, instanceId: string, generation: number, leaseTtlSeconds = 900) =>
    h.call("/api/link/ephemeral/renew", { instanceId, generation, leaseTtlSeconds });

  test("extends the current generation's lease and returns no key", async () => {
    const h = harness();
    const first = await h.issue("vm-a", 1, 60);
    h.clock.now = NOW + 30_000;
    const answer = await renew(h, "vm-a", 1, 900);
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({ linkId: first.body!.linkId, lease: { instanceId: "vm-a", generation: 1, expiresAt: new Date(NOW + 30_000 + 900_000).toISOString() } });
    expect(h.store.links[0]!.lease!.expiresAt).toBe(new Date(NOW + 930_000).toISOString());
    expect(h.ssh).toEqual([]);
  });

  test("refuses another generation, an unknown instance and an expired lease", async () => {
    const h = harness();
    await h.issue("vm-a", 2, 60);
    expect((await renew(h, "vm-a", 1)).body!.error.code).toBe("lease_generation_mismatch");
    expect((await renew(h, "vm-b", 1)).status).toBe(404);
    h.clock.now = NOW + 60_000;
    const expired = await renew(h, "vm-a", 2);
    expect(expired.status).toBe(409);
    expect(expired.body!.error.code).toBe("lease_expired");
    expect(h.store.links[0]!.lease!.expiresAt).toBe(new Date(NOW + 60_000).toISOString());
  });
});

describe("lease key admission", () => {
  test("status reports a row's lease only on request, and never its key fingerprint", async () => {
    const h = harness();
    const issued = (await h.issue("vm-a", 3, 600)).body!;
    const plain = await h.call("/api/link/status", undefined, "admin-token", "GET");
    expect(plain.body!.links[0]).not.toHaveProperty("lease");
    // No planted Child to purge or restore: the dashboard must not offer either for a lease row.
    expect(plain.body!.links[0]).not.toHaveProperty("childKind");
    const leased = await h.call("/api/link/status?lease=1", undefined, "admin-token", "GET");
    expect(leased.body!.links[0]).toMatchObject({ id: issued.linkId, direction: "client-initiated", lease: { instanceId: "vm-a", generation: 3, expiresAt: new Date(NOW + 600_000).toISOString() } });
    expect(JSON.stringify(leased.body)).not.toContain(leaseKeyFingerprint(issued.key));
    expect(JSON.stringify(leased.body)).not.toContain(issued.key);
  });

  test("only the link ingress admits a lease key, only while its lease is admissible", async () => {
    const h = harness();
    const issued = (await h.issue("vm-a", 1, 60)).body!;
    const cfg = { ...h.cfg, hostname: "0.0.0.0", apiKeys: [{ id: "other", name: "other", key: "ocx_data_" + "f".repeat(40), createdAt: "2026-12-17T00:00:00.000Z" }] } as OcxConfig;
    const req = () => new Request("http://127.0.0.1/v1/models", { headers: { authorization: "Bearer " + issued.key } });
    const linkPolicy = (now: number) => {
      const store = admissibleLinkStore(h.store, now);
      return requestPolicyView(cfg, "opencodex-link.invalid", { allowedKeyIds: new Set(store.links.map(link => link.apiKeyId)), leaseKeys: leaseAdmissionKeys(store) });
    };
    expect(resolveApiAuth(req(), linkPolicy(NOW))).toEqual({ kind: "configured", keyId: issued.apiKeyId, source: "bearer", contextPrincipalId: expect.any(String) });
    // The public ingress on a non-loopback bind: a lease key is no config key there.
    expect(resolveApiAuth(req(), requestPolicyView(cfg, "0.0.0.0"))).toBeNull();
    // The lease's expiry instant: the link ingress refuses it before any sweep.
    expect(resolveApiAuth(req(), linkPolicy(NOW + 60_000))).toBeNull();
  });
});

test("beside a config file from a later build a lease is issued and revoked, and a link with a config key is refused before its tunnel stops", async () => {
  const link = { id: "lnk_0123456789abcdef", alias: "child", direction: "client-initiated" as const, hostKeyFingerprint: null, tunnelPort: 19300, apiKeyId: "key-config", createdAt: new Date(NOW).toISOString() };
  const h = harness({ version: 1, listenerPort: 18181, links: [link] });
  h.cfg.apiKeys = [{ id: "key-config", name: "link:child", key: "ocx_data_" + "1".repeat(40), createdAt: link.createdAt }];
  writeFileSync(getConfigPath(), JSON.stringify({ ...getDefaultConfig(), openaiProviderTierVersion: 3 }));
  const lease = await h.issue("vm-a", 1);
  expect(lease.status).toBe(200);
  expect((await h.call("/api/link/" + lease.body!.linkId, undefined, "admin-token", "DELETE")).status).toBe(200);
  h.events.length = 0;
  const refused = await h.call("/api/link/" + link.id, undefined, "admin-token", "DELETE");
  expect([refused.status, refused.body!.code]).toEqual([409, "CONFIG_NEWER_VERSION"]);
  expect(h.events).toEqual([]);
  expect(h.store.links.map(row => row.id)).toEqual([link.id]);
  // Once the config no longer holds the key, removing the link does not need the file.
  h.cfg.apiKeys = [];
  expect((await h.call("/api/link/" + link.id, undefined, "admin-token", "DELETE")).status).toBe(200);
  expect(h.store.links).toEqual([]);
});
