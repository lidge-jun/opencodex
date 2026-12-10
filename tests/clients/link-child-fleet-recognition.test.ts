import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { observeChild, type ObserveDeps, type ObserveOutcome } from "../../src/link/child-observe";
import { parseChildObservations, type ChildObservation } from "../../src/link/child-observations";
import { forgetObservationRefreshes, OBSERVATION_REFRESH_RETRY_MS, runSyncItem, runUpdateItem } from "../../src/link/child-ops-runners";
import type { ChildOpsEnv, ChildTrigger } from "../../src/link/child-ops-types";
import { POSIX_REPLANT_PROBE_SCRIPT, POSIX_REPLANT_SCRIPT, parseReplantProbe } from "../../src/link/child-replant";
import type { ChildBinaryResolution, ChildTargetTriple } from "../../src/link/child-binary-source";
import { attachLinkChildOps, type LinkStatusDto } from "../../src/link/status-projection";
import { SshRunnerError, type SshRunResult } from "../../src/link/ssh-runner";
import type { LinkRecord } from "../../src/link/store";

// Fleet observations from 2026-12-10: stale Child facts after the Home or the Child moved, ephemeral rows without
// recognition, Debian-package Desktop Children never offered a Home update, and replant advertised but refused.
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

// ---- replant ----
const ARTIFACT = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
const ARTIFACT_SHA = createHash("sha256").update(ARTIFACT).digest("hex");
const OLD_SHA = "cd".repeat(32);
const resolved = (triple: ChildTargetTriple): ChildBinaryResolution => triple === "linux-x64"
  ? { ok: true, artifact: { targetTriple: triple, bytes: ARTIFACT, sizeBytes: ARTIFACT.length, sha256: ARTIFACT_SHA, source: "sidecar" } }
  : { ok: false, reason: "artifact_not_found" };
const probeAnswer = (lines: string): SshRunResult => ({ code: 0, stdout: lines, stderr: "" });
const present = (sha: string, relay: "serving" | "down" = "serving") => probeAnswer("ocx-replant:uname:Linux:x86_64\nocx-replant:sha256:" + sha + "\nocx-replant:relay:" + relay + "\n");
const PRESENT = present(OLD_SHA);
const replantJob = (ssh: ReturnType<typeof fakeSsh>, overrides: Partial<ChildOpsEnv> = {}) =>
  runUpdateItem(record({ childKind: "ephemeral" }), job("update"), makeEnv(ssh, { resolveChildBinary: resolved, ...overrides }).env);

describe("update: an ephemeral ocx-child is replanted from this Home's own build", () => {
  test("a different planted build is replaced over the pinned channel, bound to the link and the probed digest, then synced", async () => {
    const ssh = fakeSsh({ sync: [synced("2.98.0")], "replant-probe": [PRESENT], replant: [{ code: 0, stdout: "", stderr: "" }] });
    expect(await replantJob(ssh)).toMatchObject({ state: "succeeded", reason: null, sync: { state: "synced" } });
    expect(ssh.kinds()).toEqual(["sync", "replant-probe", "replant", "sync"]);
    expect(ssh.calls[1]!.remote).toContain("'ocx-replant-probe' '" + LINK + "'");
    const replant = ssh.calls[2]!;
    expect(replant.stdin).toBe(ARTIFACT);
    expect(replant.remote).toContain("'" + String(ARTIFACT.length) + "' '" + ARTIFACT_SHA + "' '" + LINK + "' '" + OLD_SHA + "'");
  });
  test("the same build is up to date only while its relay serves; a stopped relay gets the same bytes again", async () => {
    const serving = fakeSsh({ sync: [synced("2.98.0")], "replant-probe": [present(ARTIFACT_SHA)] });
    expect(await replantJob(serving)).toMatchObject({ state: "up-to-date", reason: null });
    expect(serving.kinds()).toEqual(["sync", "replant-probe"]);
    const down = fakeSsh({ sync: [synced("2.98.0")], "replant-probe": [present(ARTIFACT_SHA, "down")], replant: [{ code: 0, stdout: "", stderr: "" }] });
    expect(await replantJob(down)).toMatchObject({ state: "succeeded" });
    expect(down.kinds()).toEqual(["sync", "replant-probe", "replant", "sync"]);
  });
  test("no build for the Child's platform, a hand-placed or missing binary, or no hash tool are owner actions with a hint", async () => {
    const cases: Array<[SshRunResult, Partial<ChildOpsEnv>, string]> = [
      [probeAnswer("ocx-replant:uname:Linux:aarch64\nocx-replant:sha256:" + OLD_SHA + "\nocx-replant:relay:serving\n"), {}, "plant-artifact-unavailable"],
      [PRESENT, { resolveChildBinary: undefined }, "plant-artifact-unavailable"],
      [probeAnswer("ocx-replant:uname:Linux:x86_64\nocx-replant:unmanaged\n"), {}, "replant-unmanaged"],
      [probeAnswer("ocx-replant:uname:Linux:x86_64\nocx-replant:missing\n"), {}, "replant-unmanaged"],
      [probeAnswer("ocx-replant:uname:Linux:x86_64\nocx-replant:no-hash\n"), {}, "hash_tool_unavailable"],
    ];
    for (const [probe, overrides, reason] of cases) {
      const ssh = fakeSsh({ sync: [synced("2.98.0")], "replant-probe": [probe] });
      const outcome = await replantJob(ssh, overrides);
      expect(outcome).toMatchObject({ state: "owner-action", reason });
      expect(outcome.hint?.length ?? 0).toBeGreaterThan(0);
      expect(outcome.hint!.length).toBeLessThanOrEqual(256);
      expect(ssh.kinds()).toEqual(["sync", "replant-probe"]);
    }
  });
  test("an automatic job, a Windows Child, a busy link and a Child linked elsewhere send no replant", async () => {
    const auto = fakeSsh({});
    expect(await runUpdateItem(record({ childKind: "ephemeral" }), job("update", "auto"), makeEnv(auto, { resolveChildBinary: resolved }).env))
      .toEqual({ state: "unsupported", reason: "ephemeral" });
    expect(auto.kinds()).toEqual([]);
    const windows = fakeSsh({});
    expect(await runUpdateItem(record({ childKind: "ephemeral", remotePlatform: "windows" }), job("update"), makeEnv(windows, { resolveChildBinary: resolved }).env))
      .toMatchObject({ state: "unsupported", reason: "windows-replant" });
    expect(windows.kinds()).toEqual([]);
    const busy = fakeSsh({ sync: [synced("2.98.0")], "replant-probe": [PRESENT] });
    expect(await replantJob(busy, { activity: () => ({ idle: false, inFlight: 1 }) })).toMatchObject({ state: "busy", reason: "link-active" });
    expect(busy.kinds()).toEqual(["sync", "replant-probe"]);
    const mismatch = fakeSsh({ sync: [{ code: 5, stdout: "ocx-fanout:stdout-begin\n", stderr: "ocx-fanout:selected:2.98.0\n{\"phase\":\"child_link_mismatch\",\"reason\":\"other_link\"}\n" }] });
    expect(await replantJob(mismatch)).toMatchObject({ state: "refused", reason: "child-link-mismatch:other_link" });
    expect(mismatch.kinds()).toEqual(["sync"]);
  });
  test("each script exit maps to one closed verdict; a dropped channel is uncertain", async () => {
    const cases: Array<[number, Record<string, unknown>, string[]]> = [
      [4, { state: "failed", reason: "replant-rolled-back" }, ["sync", "replant-probe", "replant", "sync"]],
      [6, { state: "failed", reason: "replant-relay-down" }, ["sync", "replant-probe", "replant"]],
      [5, { state: "refused", reason: "child-link-mismatch" }, ["sync", "replant-probe", "replant"]],
      [7, { state: "refused", reason: "replant-changed" }, ["sync", "replant-probe", "replant"]],
      [3, { state: "owner-action", reason: "hash_tool_unavailable" }, ["sync", "replant-probe", "replant"]],
      [1, { state: "failed", reason: "replant-failed" }, ["sync", "replant-probe", "replant"]],
    ];
    for (const [code, expected, kinds] of cases) {
      const ssh = fakeSsh({ sync: [synced("2.98.0")], "replant-probe": [PRESENT], replant: [{ code, stdout: "", stderr: "" }] });
      const outcome = await replantJob(ssh);
      expect(outcome).toMatchObject(expected);
      if (code === 4 || code === 6) expect(outcome.hint).toContain(code === 4 ? "previous build" : "ocx-child restart");
      expect(ssh.kinds()).toEqual(kinds);
    }
    const dropped = fakeSsh({ sync: [synced("2.98.0")], "replant-probe": [PRESENT], replant: [new SshRunnerError("timeout", "t")] });
    expect(await replantJob(dropped)).toMatchObject({ state: "uncertain", reason: "deadline-exceeded" });
  });
  test("the probe parser reads closed markers only", () => {
    expect(parseReplantProbe("motd\nocx-replant:uname:Linux:x86_64\nocx-replant:sha256:" + OLD_SHA + "\nocx-replant:relay:down\n"))
      .toEqual({ state: "present", rawArch: "Linux:x86_64", sha256: OLD_SHA, serving: false });
    expect(parseReplantProbe("ocx-replant:sha256:" + OLD_SHA + "\nocx-replant:relay:down\n")).toBeNull();
    expect(parseReplantProbe("ocx-replant:uname:Linux:x86_64\nocx-replant:sha256:" + OLD_SHA + "\n")).toBeNull();
    expect(parseReplantProbe("ocx-replant:uname:Linux:x86_64\nocx-replant:sha256:XYZ\nocx-replant:relay:down\n")).toBeNull();
    expect(parseReplantProbe("ocx-replant:uname:Linux:x86_64\nocx-replant:sha256:" + OLD_SHA + "\nocx-replant:sha256:" + OLD_SHA + "\nocx-replant:relay:down\n")).toBeNull();
  });
});

describe("the replant scripts on a real shell", () => {
  /** A stand-in ocx-child: --version, sync --expect-link (only LINK), restart (marks the relay up), status --json. */
  const fakeChild = (name: string, opts: { version?: boolean; restart?: boolean } = {}) => [
    "#!/bin/sh",
    "case \"$1\" in",
    "  --version) " + (opts.version === false ? "exit 1" : "echo 'opencodex 2.98.0'; exit 0") + ";;",
    "  sync) [ \"$3\" = '" + LINK + "' ] && exit 0; exit 5;;",
    "  restart) " + (opts.restart === false ? "rm -f \"$HOME/relay-up\"; exit 1" : "echo " + name + " > \"$HOME/relay-up\"; exit 0") + ";;",
    "  status) if [ -f \"$HOME/relay-up\" ]; then printf '{\\n  \"proxy\": {\\n    \"running\": true,\\n    \"pid\": 999999999\\n  },\\n  \"connection\": { \"link\": { \"linkId\": \"" + LINK + "\" } }\\n}\\n';"
      + " else printf '{\"proxy\":{\"running\":false,\"pid\":null}}\\n'; fi; exit 0;;",
    "esac",
    "exit 0",
    "",
  ].join("\n");
  function sandbox() {
    const home = mkdtempSync(join(tmpdir(), "ocx-replant-test-"));
    const bin = join(home, ".cache", "opencodex", "bin");
    mkdirSync(bin, { recursive: true });
    return { home, dest: join(bin, "ocx-child"), prev: join(bin, ".ocx-child.prev"), up: join(home, "relay-up") };
  }
  const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
  const sh = (script: string, home: string, args: string[], input?: Buffer) =>
    spawnSync("sh", ["-c", script, "ocx-replant", ...args], { env: { HOME: home, PATH: process.env.PATH }, input, encoding: "utf8" });
  const replant = (box: ReturnType<typeof sandbox>, next: Buffer, overrides: { sha?: string; link?: string; previous?: string } = {}) =>
    sh(POSIX_REPLANT_SCRIPT, box.home, [String(next.length), overrides.sha ?? sha(next), overrides.link ?? LINK, overrides.previous ?? sha(readFileSync(box.dest))], next);

  posix("the probe reports the managed binary's SHA-256, the machine and its relay; a hand-placed copy is unmanaged", () => {
    const box = sandbox();
    try {
      const old = fakeChild("old");
      writeFileSync(box.dest, old, { mode: 0o700 });
      expect(parseReplantProbe(sh(POSIX_REPLANT_PROBE_SCRIPT, box.home, [LINK]).stdout)).toMatchObject({ state: "present", sha256: sha(old), serving: false });
      writeFileSync(box.up, "old");
      expect(parseReplantProbe(sh(POSIX_REPLANT_PROBE_SCRIPT, box.home, [LINK]).stdout)).toMatchObject({ state: "present", serving: true });
      expect(parseReplantProbe(sh(POSIX_REPLANT_PROBE_SCRIPT, box.home, ["lnk_fedcba9876543210"]).stdout)).toMatchObject({ state: "present", serving: false });
      mkdirSync(join(box.home, ".local", "bin"), { recursive: true });
      writeFileSync(join(box.home, ".local", "bin", "ocx-child"), "x", { mode: 0o700 });
      expect(parseReplantProbe(sh(POSIX_REPLANT_PROBE_SCRIPT, box.home, [LINK]).stdout)).toMatchObject({ state: "unmanaged" });
    } finally { rmSync(box.home, { recursive: true, force: true }); }
  });
  posix("a verified build replaces the binary, restarts the relay through it and leaves no backup", () => {
    const box = sandbox();
    try {
      writeFileSync(box.dest, fakeChild("old"), { mode: 0o700 });
      const next = Buffer.from(fakeChild("new"));
      expect(replant(box, next).status).toBe(0);
      expect(readFileSync(box.dest).equals(next)).toBe(true);
      expect(readFileSync(box.up, "utf8").trim()).toBe("new");
      expect(existsSync(box.prev)).toBe(false);
    } finally { rmSync(box.home, { recursive: true, force: true }); }
  });
  posix("a failing --version, a digest mismatch, another link or a binary changed since the probe change nothing", () => {
    const box = sandbox();
    try {
      const old = fakeChild("old");
      writeFileSync(box.dest, old, { mode: 0o700 });
      const good = Buffer.from(fakeChild("new"));
      const broken = Buffer.from(fakeChild("new", { version: false }));
      expect(replant(box, broken).status).toBe(1);
      expect(replant(box, good, { sha: OLD_SHA }).status).toBe(1);
      expect(replant(box, good, { link: "lnk_fedcba9876543210" }).status).toBe(5);
      expect(replant(box, good, { previous: OLD_SHA }).status).toBe(7);
      expect(readFileSync(box.dest, "utf8")).toBe(old);
      expect(existsSync(box.up)).toBe(false);
      expect(existsSync(box.prev)).toBe(false);
    } finally { rmSync(box.home, { recursive: true, force: true }); }
  });
  posix("a build that cannot start a relay is rolled back and the previous build serves again (exit 4)", () => {
    const box = sandbox();
    try {
      const old = fakeChild("old");
      writeFileSync(box.dest, old, { mode: 0o700 });
      expect(replant(box, Buffer.from(fakeChild("new", { restart: false }))).status).toBe(4);
      expect(readFileSync(box.dest, "utf8")).toBe(old);
      expect(readFileSync(box.up, "utf8").trim()).toBe("old");
    } finally { rmSync(box.home, { recursive: true, force: true }); }
  });
  posix("when neither build starts a relay the previous binary is back and the script says so (exit 6)", () => {
    const box = sandbox();
    try {
      const old = fakeChild("old", { restart: false });
      writeFileSync(box.dest, old, { mode: 0o700 });
      expect(replant(box, Buffer.from(fakeChild("new", { restart: false }))).status).toBe(6);
      expect(readFileSync(box.dest, "utf8")).toBe(old);
    } finally { rmSync(box.home, { recursive: true, force: true }); }
  });
});
