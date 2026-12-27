import { afterEach, describe, expect, test } from "bun:test";
import type { Server } from "bun";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { childAcpQuotaProof, LINK_RELAY_ACP_QUOTA_HEADER, LINK_RELAY_ACP_QUOTA_PROOF_HEADER } from "../../src/link/child-quota-advert";
import { linkStorePath } from "../../src/link/paths";
import { LINK_RELAY_AUTH_PATH, LINK_RELAY_AUTH_VERSION, LINK_RELAY_PROBE_HEADER, linkRelayChallenge } from "../../src/link/relay-auth";
import { writeLinkStore, type LinkRecord, type LinkStore } from "../../src/link/store";
import { serviceApiTokenFingerprint } from "../../src/lib/service-secrets";
import type { ManagementContext } from "../../src/server/management/context";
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
  const challenge = async (withQuota: boolean): Promise<number> => {
    const keyId = record(LINK).apiKeyId, { nonce, caller } = linkRelayChallenge(FINGERPRINT, keyId, LINK);
    const query = new URLSearchParams({ version: LINK_RELAY_AUTH_VERSION, key: keyId, link: LINK, nonce, proof: caller });
    return (await fetch(`http://127.0.0.1:${port}${LINK_RELAY_AUTH_PATH}?${query}`, { headers: { [LINK_RELAY_PROBE_HEADER]: "1", ...(withQuota ? {
      [LINK_RELAY_ACP_QUOTA_HEADER]: VECTOR.header, [LINK_RELAY_ACP_QUOTA_PROOF_HEADER]: childAcpQuotaProof(FINGERPRINT, keyId, LINK, nonce, VECTOR.header)! } : {}) } })).status;
  };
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
    const store = JSON.parse(readFileSync(linkStorePath(), "utf8")) as LinkStore;
    writeLinkStore(linkStorePath(), { ...store, links: [...store.links, record(LINK)] });
    expect(await h.child()).toBeDefined();
    expect(await h.child()).not.toHaveProperty("acpQuota");
  });
});

test("undoing a failed enrollment drops the quota its Child may already have sent", async () => {
  isolate();
  let store: LinkStore = { version: 1, listenerPort: 18181, links: [record(LINK), record(OTHER)] };
  const forgotten: Array<{ id: string; stillStored: boolean }> = [];
  const ctx = { config: { apiKeys: [] } as unknown as OcxConfig, deps: { readLinkStore: () => store, writeLinkStore: (next: LinkStore) => { store = next; }, revokeApiKey: () => true } } as unknown as ManagementContext;
  const state = { pendingHosts: new Map(), supervisor: { stopLink: async () => {} },
    listener: { forgetChildAcpQuota: (id: string) => { forgotten.push({ id, stillStored: store.links.some(link => link.id === id) }); } } } as unknown as LinkRouteState;
  expect(await compensateNewLink(ctx, state, record(LINK))).toBeNull();
  expect(store.links.map(link => link.id)).toEqual([OTHER]);
  expect(forgotten).toEqual([{ id: LINK, stillStored: false }]);
});
