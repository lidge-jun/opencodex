/**
 * Per-link Codex routing (structure/remote-link.md, "Per-link Codex routing"): the routing document and its digest,
 * the links.json override, the parity report field and the route admission tables. The digests are a published
 * contract shared with ocx-child, so the two golden values were computed outside the code with sha256sum.
 */
import { describe, expect, test } from "bun:test";
import {
  codexRoutingDigest, codexRoutingDigestPayload, codexRoutingDocument, parseCodexRoutingDocument, parseLinkOverrides, projectLinkCodexRouting,
} from "../../src/link/codex-routing";
import { createLinkChildParityStore, parseLinkChildParityReport } from "../../src/link/child-parity";
import { LINK_CODEX_ROUTING_PATH, linkManagementReadAllowed, linkManagementRouteAllowed } from "../../src/link/management-routes";
import { parseLinkStore, type LinkRecord } from "../../src/link/store";
import { relayLinkManagementRead } from "../../src/client/link-management-relay";

const DEFAULT_DIGEST = "a2e1df2b0b9d56a93451ced069b94febaf10d07bd038b1b5ebacda849cea8378";
const AUTHLESS_DIGEST = "f218c3aa8219b089cd37ecdf2f9bea9c8cc67244bdc561dbfc1e4a1526c738d6";
const SETTINGS_DIGEST = "b".repeat(64);

function child(overrides?: unknown, childKind: "ephemeral" | "full" | null = "ephemeral"): Record<string, unknown> {
  return {
    id: "lnk_0123456789abcdef", alias: "cc-01", direction: "client-initiated", hostKeyFingerprint: null, tunnelPort: 19002,
    apiKeyId: "key-cc-01", createdAt: "2026-12-17T00:00:00.000Z", ...(childKind ? { childKind } : {}),
    ...(overrides === undefined ? {} : { overrides }),
  };
}
const storeText = (...links: unknown[]) => JSON.stringify({ version: 1, listenerPort: 19001, links });

describe("codex routing document", () => {
  test("digests are the fixed-order payloads ocx-child hashes", () => {
    expect(codexRoutingDigestPayload(codexRoutingDocument("default"))).toBe('{"version":1,"mode":"default","provider":"opencodex"}');
    expect(codexRoutingDigestPayload(codexRoutingDocument("authless"))).toBe('{"version":1,"mode":"authless","provider":"opencodex"}');
    expect(codexRoutingDigest(codexRoutingDocument("default"))).toBe(DEFAULT_DIGEST);
    expect(codexRoutingDigest(codexRoutingDocument("authless"))).toBe(AUTHLESS_DIGEST);
  });

  test("the parse is strict", () => {
    expect(parseCodexRoutingDocument({ version: 1, mode: "authless", provider: "opencodex" })).toEqual(codexRoutingDocument("authless"));
    expect(parseCodexRoutingDocument({ provider: "opencodex", mode: "default", version: 1 })).toEqual(codexRoutingDocument("default"));
    for (const bad of [
      null, [], { version: 2, mode: "authless", provider: "opencodex" }, { version: 1, mode: "login", provider: "opencodex" },
      { version: 1, mode: "authless", provider: "openai" }, { version: 1, mode: "authless" },
      { version: 1, mode: "authless", provider: "opencodex", linkId: "lnk_0123456789abcdef" },
    ]) expect(parseCodexRoutingDocument(bad)).toBeNull();
  });

  test("a record projects its own override and nothing else", () => {
    expect(projectLinkCodexRouting({})).toEqual(codexRoutingDocument("default"));
    expect(projectLinkCodexRouting({ overrides: { codexDesktopAuthless: true } })).toEqual(codexRoutingDocument("authless"));
  });
});

describe("links.json overrides", () => {
  test("an authless override is kept on an ocx-child record; false and {} are the absence of one", () => {
    expect(parseLinkStore(storeText(child({ codexDesktopAuthless: true }))).links[0]!.overrides).toEqual({ codexDesktopAuthless: true });
    for (const none of [{ codexDesktopAuthless: false }, {}]) {
      const record = parseLinkStore(storeText(child(none))).links[0]! as LinkRecord;
      expect("overrides" in record).toBe(false);
    }
    // Without an override the record is exactly today's.
    expect(Object.keys(parseLinkStore(storeText(child())).links[0]!)).not.toContain("overrides");
  });

  test("an unknown key, a non-boolean or a full Child's override fails the store", () => {
    expect(() => parseLinkStore(storeText(child({ codexDesktopAuthless: "yes" })))).toThrow("links[0].overrides is invalid");
    expect(() => parseLinkStore(storeText(child({ codexDesktopAuthless: true, provider: "x" })))).toThrow("links[0].overrides is invalid");
    expect(() => parseLinkStore(storeText(child([])))).toThrow("links[0].overrides is invalid");
    expect(() => parseLinkStore(storeText(child({ codexDesktopAuthless: true }, "full")))).toThrow("links[0].overrides is invalid");
    expect(() => parseLinkStore(storeText(child({ codexDesktopAuthless: true }, null)))).toThrow("links[0].overrides is invalid");
    expect(parseLinkOverrides({ codexDesktopAuthless: 1 })).toBeNull();
  });
});

describe("parity report routing digest", () => {
  const base = { linkId: "lnk_0123456789abcdef", lastApplyAt: 1_765_000_000_000, runtimeStartedAt: 1_765_000_000_001, appliedCodexSettingsDigest: SETTINGS_DIGEST, sequence: 3 };

  test("the five-key report is unchanged; a sixth routing key is accepted on its own or beside route intent", () => {
    expect(parseLinkChildParityReport(base)).toEqual(base);
    expect(parseLinkChildParityReport({ ...base, appliedCodexRoutingDigest: AUTHLESS_DIGEST })).toEqual({ ...base, appliedCodexRoutingDigest: AUTHLESS_DIGEST });
    const extended = { ...base, appliedRouteIntentDigest: null, routeClientOutcomes: [] };
    expect(parseLinkChildParityReport({ ...extended, appliedCodexRoutingDigest: DEFAULT_DIGEST })?.appliedCodexRoutingDigest).toBe(DEFAULT_DIGEST);
    for (const bad of [null, "AB".repeat(32), "f".repeat(63), 7]) {
      expect(parseLinkChildParityReport({ ...base, appliedCodexRoutingDigest: bad })).toBeNull();
    }
  });

  test("the kept digest is read only through appliedRouting; get() keeps today's shape", () => {
    const store = createLinkChildParityStore(() => 1_765_000_000_500);
    const ids = new Set([base.linkId]);
    expect(store.record({ ...base, appliedCodexRoutingDigest: AUTHLESS_DIGEST }, ids)).toBe(true);
    expect(Object.keys(store.get(base.linkId)).sort()).toEqual(["appliedCodexSettingsDigest", "lastApplyAt", "reportedAt", "runtimeStartedAt"]);
    expect(store.appliedRouting(base.linkId)).toBe(AUTHLESS_DIGEST);
    // A newer report from a Child that no longer applies routing clears it.
    expect(store.record({ ...base, sequence: 4 }, ids)).toBe(true);
    expect(store.appliedRouting(base.linkId)).toBeNull();
    expect(store.appliedRouting("lnk_ffffffffffffffff")).toBeNull();
  });
});

describe("route admission", () => {
  const request = (method: string, headers: Record<string, string> = {}) => new Request("http://127.0.0.1/", { method, headers });

  test("the Home link listener admits only a plain GET without a query", () => {
    const url = (suffix = "") => new URL("http://127.0.0.1" + LINK_CODEX_ROUTING_PATH + suffix);
    expect(linkManagementRouteAllowed(url(), request("GET"))).toBe(true);
    expect(linkManagementRouteAllowed(url("?linkId=lnk_0123456789abcdef"), request("GET"))).toBe(false);
    expect(linkManagementRouteAllowed(url("?"), request("GET"))).toBe(true);
    expect(linkManagementRouteAllowed(url(), request("HEAD"))).toBe(false);
    expect(linkManagementRouteAllowed(url(), request("POST"))).toBe(false);
    expect(linkManagementRouteAllowed(url(), request("GET", { upgrade: "websocket" }))).toBe(false);
  });

  test("a Child's dashboard relay refuses the routing read before it touches the link key", async () => {
    expect(linkManagementReadAllowed("GET", LINK_CODEX_ROUTING_PATH)).toBe(false);
    expect(linkManagementReadAllowed("GET", "/codex-routing")).toBe(false);
    let keyRead = false;
    const ingress = { linkId: "lnk_0123456789abcdef", apiKeyId: "key-cc-01", tunnelPort: 19002, linkKey: () => { keyRead = true; return "ocx_data_" + "0".repeat(40); } };
    for (const suffix of [LINK_CODEX_ROUTING_PATH, "/codex-routing"]) {
      const response = await relayLinkManagementRead(new Request("http://127.0.0.1/x"), suffix, ingress as never, "Home test");
      expect(response.status).toBe(403);
    }
    expect(keyRead).toBe(false);
  });
});

