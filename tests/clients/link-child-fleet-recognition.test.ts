import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { observeChild, type ObserveDeps, type ObserveOutcome } from "../../src/link/child-observe";
import { parseChildObservations, type ChildObservation } from "../../src/link/child-observations";
import { forgetObservationRefreshes, OBSERVATION_REFRESH_RETRY_MS, runSyncItem, runUpdateItem, SYNC_TIMEOUT_MS } from "../../src/link/child-ops-runners";
import type { ChildOpsEnv, ChildTrigger } from "../../src/link/child-ops-types";
import { attachLinkChildOps, type LinkStatusDto } from "../../src/link/status-projection";
import { LINK_USAGE } from "../../src/cli/link";
import { CHILD_ITEM_WAIT_MS } from "../../src/cli/link-child-ops";
import { OBSERVE_TIMEOUT_MS } from "../../src/link/child-observe";
import { DESKTOP_CHECK_TIMEOUT_MS } from "../../src/link/child-desktop-update";
import { SshRunnerError, type SshRunResult } from "../../src/link/ssh-runner";
import type { LinkRecord } from "../../src/link/store";

// Fleet observations from 2026-12-10: stale Child facts after the Home or the Child moved, ephemeral rows without
// recognition, Debian-package Desktop Children never offered a Home update, and replant advertised but refused unexplained.
const LINK = "lnk_0123456789abcdef";
const HOME = "2.100.18";
const NOW = Date.parse("2026-12-10T01:00:00.000Z");
const TOKEN = "AbCdEfGhIjKlMnOpQrStUvWxYz012345_-";
const posix = test.skipIf(process.platform === "win32");

type Kind = "uname" | "sync" | "plan" | "desktop-check" | "desktop-apply" | "replant-probe" | "replant";
type Answer = SshRunResult | Error;
interface Call { kind: Kind; remote: string; stdin: unknown }
function classify(remote: string): Kind {
  if (remote.includes("'ocx-platform'")) return "uname";
  if (remote.includes("'ocx-replant-probe'")) return "replant-probe";
  if (remote.includes("'ocx-replant'")) return "replant";
  if (remote.includes("'--desktop' '--check'")) return "desktop-check";
  if (remote.includes("'--desktop'")) return "desktop-apply";
  if (remote.includes("'--plan'")) return "plan";
  if (remote.includes("'sync'")) return "sync";
  throw new Error("unclassified remote command");
}
function fakeSsh(script: Partial<Record<Kind, Answer[]>>) {
  const calls: Call[] = [];
  const queues = new Map(Object.entries(script).map(([kind, answers]) => [kind, [...answers!]]));
  return {
    calls, kinds: () => calls.map(call => call.kind),
    runner: { async run(argv: string[], options?: { timeoutMs?: number; stdin?: unknown }) {
      const remote = argv.at(-1)!;
      const kind = classify(remote);
      calls.push({ kind, remote, stdin: options?.stdin });
      const queue = queues.get(kind);
      if (!queue || queue.length === 0) throw new Error("no scripted answer for " + kind);
      const answer = queue.length > 1 ? queue.shift()! : queue[0]!;
      if (answer instanceof Error) throw answer;
      return answer;
    } },
  };
}
const synced = (selected: string): SshRunResult => ({ code: 0, stdout: "ocx-fanout:stdout-begin\nRemote Link Home catalog synchronized.\n", stderr: "ocx-fanout:selected:" + selected + "\n" });
const record = (overrides: Partial<LinkRecord> = {}): LinkRecord => ({ id: LINK, alias: "pen-child", direction: "hub-initiated",
  hostKeyFingerprint: "SHA256:abcdefghijklmnopqrstuvwxyz012345", tunnelPort: 41000, apiKeyId: "key-a", createdAt: "2026-11-01T00:00:00.000Z",
  remotePlatform: "posix", ...overrides });
const observation = (overrides: Partial<ChildObservation> = {}): ChildObservation => ({ observedAt: "2026-12-03T22:50:52.817Z", source: "plan",
  installedVersion: "2.100.2", installKind: "unknown", runtimeOwner: "unmanaged", updateRoute: "owner-action", updateReason: "installer-unknown",
  targetVersion: null, catalogPulledAt: null, lastOperation: null, suppressedTarget: null, catalogPulledEtag: null, catalogSyncedEtag: null,
  autoUpdateAttempts: null, updateInFlight: false, pendingUpdateRecovery: null, platform: "posix", ...overrides });

function makeEnv(ssh: ReturnType<typeof fakeSsh>, overrides: Partial<ChildOpsEnv> = {}) {
  const writes: Array<Partial<ChildObservation>> = [];
  const observes: LinkRecord[] = [];
  const env: ChildOpsEnv = {
    readStore: () => ({ version: 1, listenerPort: 18181, links: [record()] }), runner: ssh.runner, knownHostsFile: "/tmp/ocx-test-known-hosts",
    wireState: () => "connected", activity: () => ({ idle: true, inFlight: 0 }), homeVersion: HOME, now: () => NOW, sleep: async () => {},
    observe: async () => { throw new Error("observe not scripted"); }, readObservation: () => null,
    writeObservation: (_linkId, patch) => { writes.push(patch); }, catalogEtag: () => null, ...overrides,
  };
  const observe = overrides.observe;
  if (observe) env.observe = async target => { observes.push(target); return observe(target); };
  return { env, writes, observes };
}
const job = (op: "sync" | "update", trigger: ChildTrigger = "manual") => ({ op, restart: "none" as const, trigger });
const freshObserve = (fields: Partial<ChildObservation> = {}): ObserveOutcome => ({ state: "succeeded", reason: null, probe: null,
  observation: observation({ observedAt: new Date(NOW).toISOString(), installedVersion: HOME, updateRoute: "owner-action", updateReason: "deb-managed",
    installKind: "standalone", homeVersion: HOME, ...fields }) });

function statusRow(childKind: LinkRecord["childKind"], cached: ChildObservation | null) {
  const dto = { role: "home", listener: { state: "listening", port: 18181 }, links: [{ id: LINK, childKind }] } as unknown as LinkStatusDto;
  attachLinkChildOps(dto, { homeVersion: HOME, now: NOW, idleAfterMs: 600_000, peerVersion: () => null, observation: () => cached,
    activity: () => null, catalogPull: () => null, revision: null, activeJob: () => null });
  return (dto.links[0] as unknown as { child: { installKind: string | null; installedVersion: string | null; update: { route: string | null; reason: string | null } } }).child;
}

describe("status: a cached route is only as current as the Home version it was planned against", () => {
  test("a refusal planned against an older Home version reads as a recheck, not as downgrade-refused", () => {
    const row = statusRow("full", observation({ installedVersion: "2.100.17", installKind: "npm", updateRoute: "none",
      updateReason: "refused:downgrade-refused", platform: "windows", homeVersion: "2.100.12" }));
    expect(row.update).toMatchObject({ route: "owner-action", reason: "recheck-required" });
    expect(row.installedVersion).toBe("2.100.17");
  });
  test("an orchestrated route cached before the Home recorded its version is withheld; one planned against this version stands", () => {
    expect(statusRow("full", observation({ installKind: "bun", updateRoute: "orchestrated", updateReason: null })).update)
      .toMatchObject({ route: "owner-action", reason: "recheck-required" });
    expect(statusRow("full", observation({ installKind: "bun", updateRoute: "orchestrated", updateReason: null, homeVersion: HOME })).update)
      .toMatchObject({ route: "orchestrated", reason: null });
  });
  test("an owner action that no Home version decides keeps its reason", () => {
    expect(statusRow("full", observation({ homeVersion: "2.100.2" })).update).toMatchObject({ route: "owner-action", reason: "installer-unknown" });
  });
  test("the observation file keeps a valid homeVersion and drops an invalid one without dropping the entry", () => {
    const file = parseChildObservations(JSON.stringify({ schema: "ocx.link.child-observations/1", homeCatalog: null, children: {
      [LINK]: observation({ homeVersion: HOME }), lnk_fedcba9876543210: { ...observation(), homeVersion: "not a version" } } }));
    expect(file.children[LINK]?.homeVersion).toBe(HOME);
    expect(file.children.lnk_fedcba9876543210).toBeDefined();
    expect(file.children.lnk_fedcba9876543210?.homeVersion).toBeUndefined();
  });
});

describe("status: an ephemeral link is an ocx-child whatever the cache holds", () => {
  test("no observation, or only the default record an operation summary created, still reads ocx-child/replant", () => {
    for (const cached of [null, observation({ source: "inspect", installedVersion: null, installKind: "unknown", updateRoute: "none", updateReason: null })]) {
      const row = statusRow("ephemeral", cached);
      expect(row.installKind).toBe("ocx-child");
      expect(row.installedVersion).toBeNull();
      expect(row.update).toMatchObject({ route: "replant", reason: "ocx-child" });
    }
  });
});

describe("observe records the Home version a plan was made against", () => {
  posix("a plan observation and a legacy observation carry homeVersion", async () => {
    const plan = { schema: "ocx.update.plan/1", currentVersion: "2.98.0", targetVersion: HOME, installer: "bun", runtimeOwner: "service",
      servingPath: "/opt/ocx", cliPath: "/opt/ocx", canApply: true, restartRequired: true, planToken: TOKEN, updateInFlight: false, mutationBoundMs: 900_000 };
    const ssh = fakeSsh({ plan: [{ code: 0, stdout: "ocx-fanout:stdout-begin\n" + JSON.stringify(plan) + "\n", stderr: "ocx-fanout:selected:2.98.0\nocx-fanout:entry:binary\n" }] });
    expect((await observeChild(record(), observeDeps(ssh))).observation?.homeVersion).toBe(HOME);
    const legacy = fakeSsh({ plan: [{ code: 121, stdout: "", stderr: "ocx-fanout:child-ocx-lacks-orchestrated-update\n" }] });
    expect((await observeChild(record(), observeDeps(legacy))).observation?.homeVersion).toBe(HOME);
  });
});

describe("sync refreshes a Child's install facts once they are stale", () => {
  beforeEach(() => forgetObservationRefreshes());
  test("pen-lidge: a sync that selects another version than the cached one re-observes and writes the fresh facts", async () => {
    const ssh = fakeSsh({ sync: [synced(HOME)] });
    const { env, writes, observes } = makeEnv(ssh, { readObservation: () => observation({ homeVersion: HOME }), observe: async () => freshObserve() });
    expect(await runSyncItem(record(), job("sync"), env)).toMatchObject({ state: "succeeded", reason: null });
    expect(observes).toHaveLength(1);
    expect(writes.find(patch => patch.installedVersion !== undefined)).toMatchObject({ installedVersion: HOME, updateReason: "deb-managed", homeVersion: HOME });
  });
  test("an observation planned against another Home version, or none at all, is refreshed too", async () => {
    for (const cached of [observation({ installedVersion: HOME, homeVersion: "2.100.12" }), observation({ installedVersion: HOME }), null,
      observation({ source: "inspect", installedVersion: null, updateRoute: "none", updateReason: null })]) {
      const { env, observes } = makeEnv(fakeSsh({ sync: [synced(HOME)] }), { readObservation: () => cached, observe: async () => freshObserve() });
      await runSyncItem(record(), job("sync"), env);
      expect(observes).toHaveLength(1);
      forgetObservationRefreshes();
    }
  });
  test("a Child whose facts cannot settle is observed again only after the retry window or a new Home version", async () => {
    const unsettled = () => observation({ installedVersion: null, homeVersion: HOME });
    const attempt = async (now: number, homeVersion = HOME) => {
      const harness = makeEnv(fakeSsh({ sync: [synced(HOME)] }), { readObservation: unsettled, homeVersion, now: () => now,
        observe: async () => ({ state: "failed", reason: "child-plan-failed", observation: null, probe: null }) });
      await runSyncItem(record(), job("sync"), harness.env);
      return harness.observes.length;
    };
    expect(await attempt(NOW)).toBe(1);
    expect(await attempt(NOW + 60_000)).toBe(0);
    expect(await attempt(NOW + OBSERVATION_REFRESH_RETRY_MS)).toBe(1);
    expect(await attempt(NOW + OBSERVATION_REFRESH_RETRY_MS + 1, "2.100.19")).toBe(1);
  });
  test("the CLI waits long enough for a sync that also refreshes the facts", () => {
    // platform probe (30 s), the pinned sync and its restart sync, then the plan probe and the Desktop check
    expect(CHILD_ITEM_WAIT_MS.sync).toBeGreaterThanOrEqual(30_000 + 2 * SYNC_TIMEOUT_MS + OBSERVE_TIMEOUT_MS + DESKTOP_CHECK_TIMEOUT_MS);
  });
  test("a refresh that settled the facts does not hold back the next one when they go stale again", async () => {
    let cached: ChildObservation | null = observation({ homeVersion: HOME });
    const settle = async () => {
      const harness = makeEnv(fakeSsh({ sync: [synced(HOME)] }), { readObservation: () => cached, observe: async () => freshObserve() });
      await runSyncItem(record(), job("sync"), harness.env);
      return harness.observes.length;
    };
    expect(await settle()).toBe(1);
    cached = observation({ homeVersion: HOME });         // stale again with the same Home and selected versions
    expect(await settle()).toBe(1);
  });
  test("current facts, an ephemeral link and an unsynced Child cost no extra probe; a failing observe never changes the sync", async () => {
    const current = makeEnv(fakeSsh({ sync: [synced(HOME)] }), { readObservation: () => observation({ installedVersion: HOME, homeVersion: HOME }), observe: async () => freshObserve() });
    await runSyncItem(record(), job("sync"), current.env);
    expect(current.observes).toHaveLength(0);
    const ephemeral = makeEnv(fakeSsh({ sync: [synced("2.98.0")] }), { observe: async () => freshObserve() });
    await runSyncItem(record({ childKind: "ephemeral" }), job("sync"), ephemeral.env);
    expect(ephemeral.observes).toHaveLength(0);
    const skipped = makeEnv(fakeSsh({ sync: [{ code: 7, stdout: "ocx-fanout:stdout-begin\n", stderr: "ocx-fanout:selected:2.98.0\n" }] }), { observe: async () => freshObserve() });
    await runSyncItem(record(), job("sync"), skipped.env);
    expect(skipped.observes).toHaveLength(0);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const failing = makeEnv(fakeSsh({ sync: [synced(HOME)] }), { observe: async () => { throw new TypeError("x"); } });
      expect(await runSyncItem(record(), job("sync"), failing.env)).toMatchObject({ state: "succeeded", reason: null });
    } finally { warn.mockRestore(); }
  });
});

const debPlan = (overrides: Record<string, unknown> = {}) => ({ schema: "ocx.update.plan/1", currentVersion: "2.100.17", targetVersion: null,
  installer: "unknown", runtimeOwner: "unmanaged", servingPath: "/usr/bin/ocx", cliPath: "/usr/bin/ocx", canApply: false, reason: "installer-unknown",
  restartRequired: true, planToken: TOKEN, updateInFlight: false, mutationBoundMs: 900_000, ...overrides });
const planRun = (payload: unknown, selected = "2.100.17"): SshRunResult => ({ code: 0, stdout: "ocx-fanout:stdout-begin\n" + JSON.stringify(payload) + "\n",
  stderr: "ocx-fanout:selected:" + selected + "\nocx-fanout:entry:binary\nocx-fanout:child-now:1796000000000\n" });
const debCheck = (overrides: Record<string, unknown> = {}): SshRunResult => {
  const doc = { schema: "ocx.desktop.headless-update/1", outcome: "available", exitCode: 0, platform: "linux", installKind: "deb", installedVersion: "2.100.17",
    targetVersion: HOME, artifact: null, capability: { supported: true, elevation: "available", reason: null }, pendingRecovery: [], runtime: null,
    installer: null, backup: null, reason: null, message: "available", ...overrides };
  return { code: doc.exitCode as number, stdout: "ocx-fanout:stdout-begin\n" + JSON.stringify(doc) + "\n", stderr: "ocx-fanout:selected:2.100.17\n" };
};
function observeDeps(ssh: ReturnType<typeof fakeSsh>): ObserveDeps {
  return { runner: ssh.runner, knownHostsFile: "/tmp/ocx-test-known-hosts", homeVersion: HOME, peer: () => ({ observed: null, refused: null }),
    platformOf: async () => "posix", inspect: async () => null, now: () => new Date(NOW) };
}

describe("observe: a Debian-package Desktop Child that can take the Home's version is routed desktop-request", () => {
  posix("deb-managed and desktop-app-owned plans both ask the Child's own Desktop check", async () => {
    for (const plan of [debPlan(), debPlan({ installer: "desktop-app", runtimeOwner: "desktop-app", reason: "desktop-app-owned" })]) {
      for (const elevation of ["available", "elevated"]) {
        const ssh = fakeSsh({ plan: [planRun(plan)], "desktop-check": [debCheck({ capability: { supported: true, elevation, reason: null } })] });
        const observed = await observeChild(record(), observeDeps(ssh));
        expect(observed.observation).toMatchObject({ updateRoute: "desktop-request", installedVersion: "2.100.17" });
        expect(ssh.kinds()).toEqual(["plan", "desktop-check"]);
      }
    }
  });
  posix("a deb install whose account has no non-interactive root, or an unreadable check, keeps deb-managed and its apt hint", async () => {
    for (const answer of [debCheck({ capability: { supported: true, elevation: "unavailable", reason: "needs root" } }),
      { code: 64, stdout: "ocx-fanout:stdout-begin\n{\"error\":\"usage\"}\n", stderr: "ocx-fanout:selected:2.100.17\n" }, new SshRunnerError("timeout", "t")]) {
      const ssh = fakeSsh({ plan: [planRun(debPlan())], "desktop-check": [answer] });
      expect((await observeChild(record(), observeDeps(ssh))).observation).toMatchObject({ updateRoute: "owner-action", updateReason: "deb-managed" });
    }
  });
});

// ---- ocx-child updates ----
describe("update: an ephemeral ocx-child is replanted by the Home (tests/clients/link-child-replant.test.ts)", () => {
  test("a Windows ocx-child names the replant steps and sends nothing; an automatic job stays unsupported", async () => {
    const manual = fakeSsh({});
    const outcome = await runUpdateItem(record({ childKind: "ephemeral", remotePlatform: "windows" }), job("update"), makeEnv(manual).env);
    expect(outcome).toMatchObject({ state: "owner-action", reason: "ocx-child" });
    expect(outcome.hint).toContain("ocx link revoke --purge");
    expect(outcome.hint).toContain("ocx link add <alias> --plant");
    expect(outcome.hint!.length).toBeLessThanOrEqual(256);
    // Both commands exist with those flags.
    expect(LINK_USAGE).toContain("ocx link revoke --link-id <id> [--purge]");
    expect(LINK_USAGE).toContain("ocx link add <alias> [--plant]");
    expect(manual.kinds()).toEqual([]);
    const auto = fakeSsh({});
    expect(await runUpdateItem(record({ childKind: "ephemeral" }), job("update", "auto"), makeEnv(auto).env)).toEqual({ state: "unsupported", reason: "ephemeral" });
    expect(auto.kinds()).toEqual([]);
  });
});
