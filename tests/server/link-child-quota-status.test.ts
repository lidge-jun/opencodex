import { afterEach, describe, expect, test } from "bun:test";
import type { Server } from "bun";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { childAcpQuotaProof, LINK_RELAY_ACP_QUOTA_HEADER, LINK_RELAY_ACP_QUOTA_PROOF_HEADER } from "../../src/link/child-quota-advert";
import { linkStorePath } from "../../src/link/paths";
import { LINK_RELAY_AUTH_PATH, LINK_RELAY_AUTH_VERSION, LINK_RELAY_PROBE_HEADER, linkRelayChallenge } from "../../src/link/relay-auth";
import { readLinkStore, writeLinkStore, type LinkRecord, type LinkStore } from "../../src/link/store";
import { serviceApiTokenFingerprint } from "../../src/lib/service-secrets";
import { createOptionalListenerSet } from "../../src/server/index/optional-listeners";
import type { ManagementContext } from "../../src/server/management/context";
import { issueEphemeralLink } from "../../src/server/management/link-ephemeral-routes";
import { compensateNewLink, type LinkRouteState } from "../../src/server/management/link-route-state";
import type { OcxConfig } from "../../src/types";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { fixturePath } from "../helpers/repo-root";

// P16-01 through a real Home: the advert a Child signs onto its challenge, the status document, and the link's removal.

const SECRET = "quota-home-secret-0123456789", FINGERPRINT = serviceApiTokenFingerprint(SECRET);
const LINK = "lnk_1616161616161616", OTHER = "lnk_2626262626262626";
const VECTOR = (JSON.parse(readFileSync(fixturePath("link", "link-acp-quota-advert.json"), "utf8")) as { cases: Array<{ header: string; payload: { groups: unknown } }> }).cases[0]!;
const record = (id: string): LinkRecord => ({ id, alias: "child-" + id.slice(-2), direction: "client-initiated", hostKeyFingerprint: null, tunnelPort: 2222,
  apiKeyId: "key-" + id.slice(-2), createdAt: "2026-12-01T00:00:00.000Z", childKind: "ephemeral" });

const previousHome = process.env.OPENCODEX_HOME;
let dir = "", codexHome: IsolatedCodexHome | null = null, server: Server<unknown> | null = null;
afterEach(async () => {
  if (server) await server.stop(true);
  server = null;
  codexHome?.restore(); codexHome = null;
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = previousHome;
  if (dir) removeTreeWithRetry(dir);
  dir = "";
});

function isolate(): void {
  dir = mkdtempSync(join(tmpdir(), "ocx-link-child-quota-"));
  process.env.OPENCODEX_HOME = dir;
  codexHome = installIsolatedCodexHome("ocx-link-child-quota-codex-");
  writeFileSync(join(codexHome.path, "opencodex-catalog.json"), JSON.stringify({ models: [] }));
}

/** The challenge a Child sends before each relayed request, with or without its signed quota. */
async function sendChallenge(port: number, link: LinkRecord, fingerprint: string, withQuota: boolean): Promise<number> {
  const { nonce, caller } = linkRelayChallenge(fingerprint, link.apiKeyId, link.id);
  const query = new URLSearchParams({ version: LINK_RELAY_AUTH_VERSION, key: link.apiKeyId, link: link.id, nonce, proof: caller });
  return (await fetch(`http://127.0.0.1:${port}${LINK_RELAY_AUTH_PATH}?${query}`, { headers: { [LINK_RELAY_PROBE_HEADER]: "1", ...(withQuota ? {
    [LINK_RELAY_ACP_QUOTA_HEADER]: VECTOR.header, [LINK_RELAY_ACP_QUOTA_PROOF_HEADER]: childAcpQuotaProof(fingerprint, link.apiKeyId, link.id, nonce, VECTOR.header)! } : {}) } })).status;
}

const stored = (): LinkStore => readLinkStore(linkStorePath());
/** A removed link's record put back by hand: a report that was only hidden with its row would show again. */
const putBack = (link: LinkRecord): void => { const store = stored(); writeLinkStore(linkStorePath(), { ...store, links: [...store.links.filter(kept => kept.id !== link.id), link] }); };

async function home() {
  isolate();
  const store: LinkStore = { version: 1, listenerPort: null, links: [record(LINK), record(OTHER)] };
  writeLinkStore(linkStorePath(), store);
  const { saveConfig } = await import("../../src/config");
  saveConfig({ port: 0, hostname: "127.0.0.1", defaultProvider: "fixture", codexAutoStart: false, clientIntegrations: { codex: false },
    providers: { fixture: { adapter: "openai-responses", baseUrl: "http://127.0.0.1:9/v1", authMode: "key", apiKey: "fixture-upstream-key", allowPrivateNetwork: true, models: ["fixture"] } },
    apiKeys: store.links.map(link => ({ id: link.apiKeyId, name: link.apiKeyId, key: link.id === LINK ? SECRET : SECRET + "-other", createdAt: "2026-12-01T00:00:00.000Z" })) } as OcxConfig);
  const { startServer } = await import("../../src/server");
  server = startServer(0) as unknown as Server<unknown>;
  const admin = readFileSync(join(dir, "admin-api-token"), "utf8").trim();
  const api = (path: string, init: RequestInit = {}) => fetch(new URL(path, server!.url), { ...init, headers: { "content-type": "application/json", "x-opencodex-api-key": admin } });
  const port = (JSON.parse(readFileSync(linkStorePath(), "utf8")) as { listenerPort: number }).listenerPort;
  const challenge = (withQuota: boolean, link = record(LINK), fingerprint = FINGERPRINT) => sendChallenge(port, link, fingerprint, withQuota);
  const status = async (query = ""): Promise<string> => (await api("/api/link/status" + query)).text();
  const child = async (id = LINK) => (JSON.parse(await status("?children=1")) as { links: Array<{ id: string; child: Record<string, unknown> }> }).links.find(link => link.id === id)?.child;
  return { api, challenge, status, child };
}

describe("GET /api/link/status", () => {
  test("only ?children=1 carries the quota; every other document stays the same byte for byte", async () => {
    const h = await home();
    expect(await h.challenge(false)).toBe(204);
    const others = ["", "?children=0", "?diagnostics=1&transport=1&traffic=1&routes=1&relayHealth=1&lease=1&routing=1"];
    const before = await Promise.all(others.map(query => h.status(query)));
    const childBefore = await h.child();
    expect(childBefore).not.toHaveProperty("acpQuota");

    const sent = Date.now();
    expect(await h.challenge(true)).toBe(204);
    expect(await Promise.all(others.map(query => h.status(query)))).toEqual(before);
    // The compatibility block stamps each challenge, so its document moves; the quota still stays out of it.
    expect(await h.status("?compatibility=1")).not.toMatch(/acpQuota|antigravity/);
    expect(Object.keys((JSON.parse(before[0]!) as { links: object[] }).links[0]!)).toEqual(["id", "alias", "direction", "state", "since", "reason", "tunnelPort", "childKind",
      "lastApplyAt", "runtimeStartedAt", "appliedCodexSettingsDigest", "reportedAt"]);

    const { acpQuota, ...rest } = (await h.child())!;
    expect(rest).toEqual(childBefore!);
    expect(acpQuota).toEqual({ provider: "antigravity", status: "ok", source: "agy_usage_json", detail: null, groups: VECTOR.payload.groups,
      receivedAt: expect.any(Number), ageMs: expect.any(Number), fresh: true });
    // The Child's checkedAtMs is far from now; the Home stamped its own receipt.
    const { receivedAt } = acpQuota as { receivedAt: number };
    expect(receivedAt).toBeGreaterThanOrEqual(sent);
    expect(receivedAt).toBeLessThanOrEqual(Date.now());
    expect(await h.child(OTHER)).not.toHaveProperty("acpQuota");
  });

  test("revoking the link deletes its quota at once: the same id linked again starts with none", async () => {
    const h = await home();
    expect(await h.challenge(true)).toBe(204);
    expect(await h.child()).toHaveProperty("acpQuota");
    expect((await h.api("/api/link/" + LINK, { method: "DELETE" })).status).toBe(200);
    expect(await h.challenge(true)).toBe(404);
    putBack(record(LINK));
    expect(await h.child()).toBeDefined();
    expect(await h.child()).not.toHaveProperty("acpQuota");
  }, 30_000);

  test("a replaced generation and an expired lease lose theirs the same way", async () => {
    const h = await home();
    const issue = async (generation: number) => {
      const response = await h.api("/api/link/ephemeral", { method: "POST", body: JSON.stringify({ instanceId: "vm-quota", generation, leaseTtlSeconds: 600, tunnelPort: 19200 }) });
      expect(response.status).toBe(200);
      const { linkId, key } = await response.json() as { linkId: string; key: string };
      const link = stored().links.find(kept => kept.id === linkId)!;
      expect(await h.challenge(true, link, serviceApiTokenFingerprint(key))).toBe(204);
      expect(await h.child(linkId)).toHaveProperty("acpQuota");
      return link;
    };
    const first = await issue(1);
    const second = await issue(2);
    // links.json holds one link per instance, so the old id comes back under another instance name.
    putBack({ ...first, alias: "vm-old", lease: { ...first.lease!, instanceId: "vm-old" } });
    expect(await h.child(first.id)).toBeDefined();
    expect(await h.child(first.id)).not.toHaveProperty("acpQuota");
    expect(await h.child(second.id)).toHaveProperty("acpQuota");

    putBack({ ...second, lease: { ...second.lease!, expiresAt: new Date(Date.now() - 1).toISOString() } });
    for (const deadline = Date.now() + 20_000; Date.now() < deadline && stored().links.some(link => link.id === second.id);) await Bun.sleep(100);
    expect(stored().links.some(link => link.id === second.id)).toBe(false);
    putBack(second);
    expect(await h.child(second.id)).toBeDefined();
    expect(await h.child(second.id)).not.toHaveProperty("acpQuota");
  }, 60_000);
});

describe("a removal that skips the revoke", () => {
  const listeners: Array<{ stop(): Promise<void> }> = [];
  afterEach(async () => { for (const listener of listeners.splice(0)) await listener.stop(); });

  /** The listeners a Home runs, on links.json, holding a report for each link. `failLate` makes their own store writes throw. */
  async function listening(links: LinkRecord[], fingerprints: ReadonlyMap<string, string>) {
    isolate();
    writeLinkStore(linkStorePath(), { version: 1, listenerPort: null, links });
    const own = { failLate: false };
    const listener = createOptionalListenerSet<unknown>({ captureRouteDefaults() {}, writeStore: (_path, next) => { if (own.failLate) lateFailure(next); else writeLinkStore(linkStorePath(), next); } });
    listeners.push(listener);
    listener.start({ dispatch: async () => new Response(null, { status: 500 }), maxRequestBodySize: 1_024, publicPort: 0, config: { port: 0, providers: {}, defaultProvider: "none",
      claudeCode: { enabled: false }, apiKeys: links.map(link => ({ id: link.apiKeyId, name: link.apiKeyId, key: SECRET, createdAt: "2026-12-01T00:00:00.000Z" })) } as unknown as OcxConfig });
    for (const link of links) {
      expect(await sendChallenge(listener.status().port!, link, fingerprints.get(link.id) ?? FINGERPRINT, true)).toBe(204);
      expect(listener.childAcpQuota(link.id, Date.now())).not.toBeNull();
    }
    const state = { pendingHosts: new Map(), supervisor: { stopLink: async () => {} }, listener } as unknown as LinkRouteState;
    return { listener, own, state, has: (id: string) => listener.childAcpQuota(id, Date.now()) !== null };
  }
  const lateFailure = (next: LinkStore): void => { writeLinkStore(linkStorePath(), next); throw new Error("chmod failed after the rename"); };
  const context = (writeLinkStoreDep: (next: LinkStore) => void, body?: unknown) => ({ config: { apiKeys: [] } as unknown as OcxConfig,
    ...(body === undefined ? {} : { req: new Request("http://127.0.0.1/api/link/ephemeral", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) }),
    deps: { readLinkStore: stored, writeLinkStore: writeLinkStoreDep, revokeApiKey: () => true } }) as unknown as ManagementContext;

  test.each([["completes", (next: LinkStore) => writeLinkStore(linkStorePath(), next)], ["fails after its rename", lateFailure]] as const)(
    "undoing a failed enrollment drops what its Child already sent when the store write %s", async (_name, write) => {
      const h = await listening([record(LINK), record(OTHER)], new Map());
      await compensateNewLink(context(write), h.state, record(LINK));
      expect(stored().links.map(link => link.id)).toEqual([OTHER]);
      expect([h.has(LINK), h.has(OTHER)]).toEqual([false, true]);
    });

  test("a replacement whose store write fails after its rename drops the previous generation's", async () => {
    const leased: LinkRecord = { ...record(LINK), alias: "vm-late", lease: { instanceId: "vm-late", generation: 1, expiresAt: new Date(Date.now() + 600_000).toISOString(), keyFingerprint: "a".repeat(64) } };
    const h = await listening([leased, record(OTHER)], new Map([[LINK, "a".repeat(64)]]));
    const answer = await issueEphemeralLink(context(lateFailure, { instanceId: "vm-late", generation: 2, leaseTtlSeconds: 600, tunnelPort: 19200 }), h.state);
    expect(answer.status).toBe(503);
    expect(stored().links.some(link => link.id === LINK)).toBe(false);
    expect([h.has(LINK), h.has(OTHER)]).toEqual([false, true]);
  });

  test("an expired lease whose sweep fails after its rename loses its report", async () => {
    const lease = { instanceId: "vm-swept", generation: 1, expiresAt: new Date(Date.now() + 600_000).toISOString(), keyFingerprint: "a".repeat(64) };
    const leased: LinkRecord = { ...record(LINK), alias: "vm-swept", lease };
    const h = await listening([leased, record(OTHER)], new Map([[LINK, "a".repeat(64)]]));
    h.own.failLate = true;
    putBack({ ...leased, lease: { ...lease, expiresAt: new Date(Date.now() - 1).toISOString() } });
    for (const deadline = Date.now() + 20_000; Date.now() < deadline && stored().links.some(link => link.id === LINK);) await Bun.sleep(50);
    expect(stored().links.map(link => link.id)).toEqual([OTHER]);
    expect([h.has(LINK), h.has(OTHER)]).toEqual([false, true]);
  }, 30_000);

  test("an unreadable links.json drops nothing", async () => {
    const h = await listening([record(LINK)], new Map());
    writeFileSync(linkStorePath(), "{");
    h.listener.pruneChildAcpQuotas();
    expect(h.has(LINK)).toBe(true);
  });
});
