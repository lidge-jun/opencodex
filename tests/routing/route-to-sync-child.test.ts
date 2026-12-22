import { describe, expect, test } from "bun:test";
import { syncRouteToChild } from "../../src/routing/route-to-sync-child";
import { remotePinnedSyncArgv } from "../../src/link/ssh-argv";
import { parseSyncFanoutFlags } from "../../src/cli/sync-flags";
import type { LinkRecord } from "../../src/link/store";
import type { ManagementContext } from "../../src/server/management/context";
import { homeLinkChildParity } from "../../src/link/child-parity";
import { projectHomeRouteIntent } from "../../src/link/route-intent";
import { routeToDeviceStatus } from "../../src/routing/route-to-status";
import { createTempHome } from "../helpers/temp-home";
import { readHomeRouteIntentStateAsideTolerant } from "../../src/routing/home-route-intent";

const link: LinkRecord = { id: "lnk_0123456789abcdef", alias: "test-device", direction: "hub-initiated",
  hostKeyFingerprint: "SHA256:abcdefghijklmnop", tunnelPort: 41000, apiKeyId: "test-key", createdAt: new Date().toISOString(), remotePlatform: "posix" };
describe("Route-to immediate sync", () => {
  test("generic sync needs route proof and old selected versions are unsupported", async () => {
    const home = createTempHome("route-sync-proof-");
    const config = { port: 12345, providers: {} } as ManagementContext["config"];
    let version = "2.100.3";
    const ctx = { config, version: "2.100.12", deps: { sshRunner: { run: async () => ({ code: 0,
      stdout: "ocx-fanout:stdout-begin\nRemote Link Home catalog synchronized.", stderr: `ocx-fanout:selected:${version}\n` }) },
      linkKnownHostsPath: () => "/test/known_hosts" } } as unknown as ManagementContext;
    try {
      homeLinkChildParity.clear();
      expect((await syncRouteToChild(link, ctx)).state).toBe("pending");
      const doc = projectHomeRouteIntent(config, ctx.version, link.id, readHomeRouteIntentStateAsideTolerant(config).state);
      const digest = routeToDeviceStatus(link.id, link.alias, doc, [], null).desiredDigest;
      const record = (value: string, sequence: number) => homeLinkChildParity.record({ linkId: link.id, lastApplyAt: null,
        runtimeStartedAt: 1_761_008_405_000, appliedCodexSettingsDigest: null, sequence,
        appliedRouteIntentDigest: value, routeClientOutcomes: [] }, new Set([link.id]));
      record("0".repeat(64), 1);
      expect((await syncRouteToChild(link, ctx)).state).toBe("pending");
      record(digest, 2);
      expect((await syncRouteToChild(link, ctx)).state).toBe("synced");
      version = "2.100.2";
      expect(await syncRouteToChild(link, ctx)).toMatchObject({ state: "unsupported", reason: expect.stringContaining("2.100.3") });
    } finally { homeLinkChildParity.clear(); home.remove(); }
  });
  test("the explicit overwrite flag is per request and retains pinned link identity on both platforms", () => {
    const normal = remotePinnedSyncArgv(link.id);
    const forced = remotePinnedSyncArgv(link.id, "posix", true);
    expect(normal.slice(3)).toEqual(["ocx", "sync", "--expect-link", link.id, "--json"]);
    expect(forced.slice(3)).toEqual(["ocx", "sync", "--expect-link", link.id, "--json", "--overwrite-conflict"]);
    expect(remotePinnedSyncArgv(link.id, "posix", true, "aside").slice(3)).toEqual(["ocx", "sync", "--expect-link", link.id, "--json", "--overwrite-conflict", "--overwrite-client", "aside"]);
    const windows = remotePinnedSyncArgv(link.id, "windows", true);
    expect(windows).not.toEqual(remotePinnedSyncArgv(link.id, "windows"));
    expect(parseSyncFanoutFlags(["--overwrite-conflict", "--overwrite-conflict"]).ok).toBe(false);
    expect(parseSyncFanoutFlags(["--overwrite-client", "aside"]).ok).toBe(false);
    expect(parseSyncFanoutFlags(["--overwrite-conflict", "--overwrite-client", "aside"])).toMatchObject({ ok: true, overwriteClient: "aside" });
  });
  test("failed or invalid remote output is a failed apply, never success by exit code alone", async () => {
    const calls: readonly string[][] = [];
    const ctx = { deps: { sshRunner: { run: async (argv: string[]) => {
      (calls as string[][]).push(argv); return { code: 0, stdout: "unverified", stderr: "" };
    } }, linkKnownHostsPath: () => "/test/known_hosts" } } as unknown as ManagementContext;
    expect(await syncRouteToChild(link, ctx)).toEqual({ state: "failed", reason: "child-output-invalid" });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.join(" ")).toContain(link.id);
  });
  test("Child-initiated links disclose pending and perform no Home SSH", async () => {
    const ctx = { deps: { sshRunner: { run: () => { throw new Error("must not run"); } } } } as unknown as ManagementContext;
    expect(await syncRouteToChild({ ...link, direction: "client-initiated" }, ctx)).toMatchObject({ state: "pending" });
  });
});
