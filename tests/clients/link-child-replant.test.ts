import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyReplant, DOWNGRADE_CHECK_MAX_AGE_MS, forgetRecordedBuild, guardHomeDowngrade, homeDowngradeNotice, parseReplantReport, POSIX_REPLANT_SCRIPT, readHomeDowngradeGuard, remoteReplantArgv, REPLANT_RECORD_HINT, REPLANT_RECORDS_HINT, REPLANT_RELAY_DOWN_HINT, REPLANT_NO_IDLE_RECHECK_HINT, REPLANT_SWAP_RECORD_HINT,
  runReplantItem } from "../../src/link/child-replant";
import { remotePlantChildArgv, PLANT_INSTALL_REFUSED_MARKER } from "../../src/link/remote-plant";
import { fetchChildBuildForTarget } from "../../src/link/child-binary-cache-fill.mjs";
import { childArtifactFilename, childPlainExecutableName, hostChildTargetTriple, resolveChildBinarySource, type ChildBinaryResolution } from "../../src/link/child-binary-source";
import type { ChildOpsEnv } from "../../src/link/child-ops-types";
import type { ChildObservation } from "../../src/link/child-observations";
import { withConfigMutationLockSync } from "../../src/config/mutation-lock";
import { damagedChildObservations, emptyChildObservations, patchChildObservation, markChildUnsettled, readChildObservations, settleChild, unsettledChildren, updateChildObservations } from "../../src/link/child-observations";
import { observeChild } from "../../src/link/child-observe";
import { runObserveItem } from "../../src/link/child-ops-runners";
import { repoPath } from "../helpers/repo-root";
import { SshRunnerError, type SshRunResult } from "../../src/link/ssh-runner";
import { writeLinkStore, type LinkRecord } from "../../src/link/store";

const LINK = "lnk_0123456789abcdef";
const posix = test.skipIf(process.platform === "win32");
const scratch = mkdtempSync(join(tmpdir(), "ocx-replant-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
let n = 0;
const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");
function home(): string {
  const dir = join(scratch, "home-" + n++);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}
const binDir = (h: string) => join(h, ".cache", "opencodex", "bin");
const run = (argv: string[], h: string, stdin: Uint8Array) =>
  Bun.spawnSync(["/bin/sh", ...argv.slice(1)], { env: { HOME: h, PATH: "/usr/bin:/bin" }, stdin });

describe("the replant staging script verifies before it executes", () => {
  posix("a staged build runs only with the expected digest, with exactly the replant arguments, and never stays behind", () => {
    const h = home();
    const marker = join(scratch, "ran-" + n);
    const fake = Buffer.from("#!/bin/sh\nprintf '%s ' \"$@\" > '" + marker + "'\nprintf '{\"schema\":\"ocx-child-replant/1\",\"outcome\":\"replanted\"}\\n'\n");
    const wrong = run(remoteReplantArgv(fake.byteLength, sha("other"), LINK, false), h, fake);
    expect(wrong.exitCode).not.toBe(0);
    expect(existsSync(marker)).toBe(false);
    expect(readdirSync(binDir(h))).toEqual([]);

    const ok = run(remoteReplantArgv(fake.byteLength, sha(fake), LINK, true), h, fake);
    expect(ok.exitCode).toBe(0);
    expect(readFileSync(marker, "utf8").trim()).toBe("replant --sha256 " + sha(fake) + " --expect-link " + LINK + " --json --ignore-activity");
    expect(readdirSync(binDir(h))).toEqual([]);
  });

  posix("the plant does the swap only for a staged build that cannot ask again at the swap", () => {
    // A build says whether it knows --supports-staged by its exit status, and logs how it was run.
    const build = (name: string, supports: boolean, log: string) => Buffer.from("#!/bin/sh\nif [ \"$2\" = --supports-staged ]; then exit " + (supports ? 0 : 2) + "; fi\nprintf '" + name + " %s\\n' \"$*\" >> '" + log + "'\nexit 5\n");
    for (const [staged, plant, by] of [[false, true, "plant"], [true, true, "staged"], [false, false, null], [false, null, null], [true, false, "staged"], [true, null, "staged"]] as const) {
      const h = home(), log = join(scratch, "swap-" + n++);
      if (plant !== null) {
        mkdirSync(binDir(h), { recursive: true, mode: 0o700 });
        writeFileSync(join(binDir(h), "ocx-child"), build("plant", plant, log), { mode: 0o700 });
      }
      const bytes = build("staged", staged, log);
      const res = run(remoteReplantArgv(bytes.byteLength, sha(bytes), LINK, true), h, bytes);
      expect(readdirSync(binDir(h))).toEqual(plant === null ? [] : ["ocx-child"]);
      if (by === null) {
        // Neither asks again: nothing runs, also when the operator ignores activity.
        expect(existsSync(log)).toBe(false);
        expect(classifyReplant({ code: res.exitCode, stdout: res.stdout.toString(), stderr: res.stderr.toString() }, sha(bytes)))
          .toEqual({ state: "refused", reason: "replant:no-idle-recheck", hint: REPLANT_NO_IDLE_RECHECK_HINT });
        continue;
      }
      expect(res.exitCode).toBe(5);
      const ran = readFileSync(log, "utf8");
      const args = "replant --sha256 " + sha(bytes) + " --expect-link " + LINK + " --json --ignore-activity";
      if (by === "plant") expect(ran).toMatch(new RegExp("^plant " + args + " --staged \\.ocx-child\\.staged-[0-9]+\\n$"));
      else expect(ran).toBe("staged " + args + "\n");
    }
  });

  posix("a ~/.cache another user could write is refused before anything is written", () => {
    const h = home();
    mkdirSync(join(h, ".cache"), { mode: 0o775 });
    chmodSync(join(h, ".cache"), 0o775);
    const fake = Buffer.from("#!/bin/sh\nexit 0\n");
    const res = run(remoteReplantArgv(fake.byteLength, sha(fake), LINK, false), h, fake);
    expect(res.exitCode).not.toBe(0);
    expect(res.stderr.toString()).toContain("not private to this user");
    expect(existsSync(join(h, ".cache", "opencodex"))).toBe(false);
    chmodSync(join(h, ".cache"), 0o1777);
    expect(run(remoteReplantArgv(fake.byteLength, sha(fake), LINK, false), h, fake).stderr.toString()).not.toContain("not private to this user");
  });

  posix("a home under a directory another user can write, or a symlinked home, is refused", () => {
    const shared = join(scratch, "shared-" + n++);
    mkdirSync(shared, { mode: 0o777 });
    chmodSync(shared, 0o777);
    const h = join(shared, "user");
    mkdirSync(h, { mode: 0o700 });
    const fake = Buffer.from("#!/bin/sh\nexit 0\n");
    const res = run(remoteReplantArgv(fake.byteLength, sha(fake), LINK, false), h, fake);
    expect(res.exitCode).not.toBe(0);
    expect(res.stderr.toString()).toContain("not private to this user");
    expect(existsSync(join(h, ".cache"))).toBe(false);
    const linked = join(scratch, "linked-home-" + n++);
    symlinkSync(home(), linked);
    expect(run(remoteReplantArgv(fake.byteLength, sha(fake), LINK, false), linked, fake).stderr.toString()).toContain("not private to this user");
  });

  posix("a symlinked managed directory or an existing staged name is refused before anything runs", () => {
    const h = home();
    const real = join(scratch, "real-" + n);
    mkdirSync(real, { recursive: true, mode: 0o700 });
    mkdirSync(join(h, ".cache", "opencodex"), { recursive: true, mode: 0o700 });
    symlinkSync(real, binDir(h));
    const fake = Buffer.from("#!/bin/sh\nexit 0\n");
    expect(run(remoteReplantArgv(fake.byteLength, sha(fake), LINK, false), h, fake).exitCode).not.toBe(0);
    expect(readdirSync(real)).toEqual([]);
  });

  test("arguments are validated before any command is built", () => {
    expect(() => remoteReplantArgv(0, sha("x"), LINK, false)).toThrow();
    expect(() => remoteReplantArgv(10, "A".repeat(64), LINK, false)).toThrow();
    expect(() => remoteReplantArgv(10, sha("x"), "lnk_nothex", false)).toThrow();
    expect(POSIX_REPLANT_SCRIPT).toContain("set -C");
  });
});

describe("an existing plant is replaced only under its transaction lock", () => {
  // A fake build that implements install-plant the way ocx-child does: it moves itself over the plant.
  const installing = (tag: string) => Buffer.from("#!/bin/sh\nif [ \"$1\" = install-plant ]; then mv \"$0\" \"$HOME/.cache/opencodex/bin/ocx-child\"; echo '{}'; exit 0; fi\necho \"opencodex 2.98.0 " + tag + "\"\n");
  posix("a fresh plant and a later one both go through install-plant", () => {
    const h = home();
    const first = installing("a");
    expect(run(remotePlantChildArgv("posix", first.byteLength, sha(first)), h, first).exitCode).toBe(0);
    expect(readFileSync(join(binDir(h), "ocx-child"))).toEqual(first);
    const second = installing("b");
    const res = run(remotePlantChildArgv("posix", second.byteLength, sha(second)), h, second);
    expect(res.exitCode).toBe(0);
    expect(readFileSync(join(binDir(h), "ocx-child"))).toEqual(second);
    expect(readdirSync(binDir(h)).filter(f => f.startsWith(".ocx-child.staged-"))).toEqual([]);
  });

  posix("a build without install-plant cannot replace an existing plant (fail closed)", () => {
    const h = home();
    const first = installing("a");
    expect(run(remotePlantChildArgv("posix", first.byteLength, sha(first)), h, first).exitCode).toBe(0);
    const legacy = Buffer.from("#!/bin/sh\necho \"opencodex 2.98.0\"\n");
    const res = run(remotePlantChildArgv("posix", legacy.byteLength, sha(legacy)), h, legacy);
    expect(res.exitCode).not.toBe(0);
    expect(res.stderr.toString()).toContain(PLANT_INSTALL_REFUSED_MARKER);
    expect(readFileSync(join(binDir(h), "ocx-child"))).toEqual(first);
    expect(readdirSync(binDir(h)).filter(f => f.startsWith(".ocx-child.staged-"))).toEqual([]);
    // Nor can it make a fresh plant.
    const bare = home();
    expect(run(remotePlantChildArgv("posix", legacy.byteLength, sha(legacy)), bare, legacy).exitCode).not.toBe(0);
    expect(existsSync(join(binDir(bare), "ocx-child"))).toBe(false);
  });
});

describe("replant outcomes are closed tokens", () => {
  const S = sha("build");
  const line = (fields: Record<string, unknown>) => JSON.stringify({ schema: "ocx-child-replant/1", ...fields });
  const res = (code: number, stdout: string, stderr = ""): SshRunResult => ({ code, stdout, stderr });
  test.each([
    [0, { outcome: "replanted", toSha256: S, buildVersion: "2.100.19" }, { state: "succeeded", reason: null, toVersion: "2.100.19" }],
    [0, { outcome: "restarted", toSha256: S, buildVersion: "2.100.19" }, { state: "succeeded", reason: null }],
    [0, { outcome: "replanted", toSha256: sha("other") }, { state: "failed", reason: "replant:unverified" }],
    [0, { outcome: "up-to-date", buildVersion: "2.100.19" }, { state: "up-to-date", reason: null }],
    [5, { outcome: "refused", reason: "child-link-mismatch" }, { state: "refused", reason: "child-link-mismatch" }],
    [6, { outcome: "refused", reason: "relay-busy" }, { state: "busy", reason: "replant:relay-busy" }],
    [6, { outcome: "refused", reason: "activity-unknown" }, { state: "busy", reason: "replant:activity-unknown" }],
    [6, { outcome: "refused", reason: "plant-in-use" }, { state: "busy", reason: "replant:plant-in-use" }],
    [4, { outcome: "refused", reason: "staged-digest-mismatch" }, { state: "refused", reason: "replant:staged-digest-mismatch" }],
    [8, { outcome: "refused", reason: "child-state-unreadable" }, { state: "refused", reason: "replant:child-state-unreadable", hint: REPLANT_RECORDS_HINT }],
    [8, { outcome: "refused", reason: "child-journal-unreadable" }, { state: "refused", reason: "replant:child-journal-unreadable", hint: REPLANT_RECORDS_HINT }],
    [8, { outcome: "refused", reason: "replant-record-unreadable" }, { state: "refused", reason: "replant:replant-record-unreadable", hint: REPLANT_SWAP_RECORD_HINT }],
    [3, { outcome: "refused", reason: "<script>remote text" }, { state: "refused", reason: "replant:refused" }],
    [7, { outcome: "rolled-back", reason: "new relay did not prove" }, { state: "failed", reason: "replant:rolled-back" }],
    [1, { outcome: "failed", reason: "x" }, { state: "failed", reason: "replant:failed" }],
    [1, { outcome: "failed", reason: "rollback-failed: locked" }, { state: "failed", reason: "replant:failed" }],
    [1, { outcome: "failed", reason: "rollback-relay-down: locked" }, { state: "failed", reason: "replant:relay-down", hint: REPLANT_RELAY_DOWN_HINT }],
    [1, { outcome: "failed", reason: "rollback-restart-failed: x" }, { state: "failed", reason: "replant:relay-down", hint: REPLANT_RELAY_DOWN_HINT }],
    [1, { outcome: "failed", reason: "relay-restart-failed: x" }, { state: "failed", reason: "replant:relay-down", hint: REPLANT_RELAY_DOWN_HINT }],
  ] as const)("exit %d %o", (code, fields, expected) => {
    expect(classifyReplant(res(code, "noise\n" + line(fields) + "\n"), S)).toMatchObject(expected);
  });
  test("no report, two reports, an older build and a missing hash tool", () => {
    expect(classifyReplant(res(1, "Planted binary SHA-256 mismatch\n"), S)).toEqual({ state: "failed", reason: "replant:staging-failed" });
    expect(classifyReplant(res(2, "Unknown ocx-child subcommand: replant\n"), S)).toEqual({ state: "failed", reason: "replant:unsupported-build" });
    expect(parseReplantReport(line({ outcome: "replanted" }) + "\n" + line({ outcome: "replanted" }))).toBeNull();
    expect(classifyReplant(res(3, "", "ocx-plant-error:hash_tool_unavailable\n"), S).state).toBe("owner-action");
    expect(parseReplantReport(line({ outcome: "replanted", buildVersion: "2.100.19; rm -rf" }))?.buildVersion).toBeNull();
  });
});

describe("runReplantItem", () => {
  const bytes = new Uint8Array([1, 2, 3, 4]);
  const artifact: ChildBinaryResolution = { ok: true, artifact: { targetTriple: "linux-x64", bytes, sizeBytes: 4, sha256: sha(bytes), source: "cache" } };
  const record = (o: Partial<LinkRecord> = {}): LinkRecord => ({ id: LINK, alias: "pen-child", direction: "hub-initiated",
    hostKeyFingerprint: "SHA256:abcdefghijklmnopqrstuvwxyz012345", tunnelPort: 41000, apiKeyId: "key-a", createdAt: "2026-11-01T00:00:00.000Z",
    remotePlatform: "posix", childKind: "ephemeral", ...o });
  function env(answers: Record<string, SshRunResult>, o: Partial<ChildOpsEnv> = {}) {
    const calls: Array<{ kind: string; stdin: unknown }> = [];
    const writes: Array<Partial<ChildObservation>> = [];
    const e: ChildOpsEnv = {
      readStore: () => ({ version: 1, listenerPort: 1, links: [] }), knownHostsFile: "/tmp/kh",
      runner: { async run(argv: string[], options?: { stdin?: unknown }) {
        const remote = argv.at(-1)!;
        const kind = remote.includes("'ocx-replant'") ? "replant" : remote.includes("'ocx-inspect'") ? "inspect" : "other";
        calls.push({ kind, stdin: options?.stdin });
        const a = answers[kind];
        if (!a) throw new Error("unscripted " + kind);
        return a;
      } },
      wireState: () => "connected", activity: () => ({ idle: true, inFlight: 0 }), homeVersion: "2.100.19", now: () => 0, sleep: async () => {},
      observe: async () => { throw new Error("no"); }, readObservation: () => null, writeObservation: (_id, p) => { writes.push(p); },
      catalogEtag: () => null, ...o,
    };
    return { e, calls, writes };
  }
  const inspect = { code: 0, stdout: "ocx-inspect:uname:Linux:x86_64\nocx-inspect:kind:ephemeral\nocx-inspect:version:opencodex 2.98.0\n", stderr: "" };
  const replanted = { code: 0, stdout: JSON.stringify({ schema: "ocx-child-replant/1", outcome: "replanted", toSha256: sha(bytes), buildVersion: "2.100.19" }) + "\n", stderr: "" };

  test("streams the verified build for the inspected target and records the running build", async () => {
    const { e, calls, writes } = env({ inspect, replant: replanted });
    const seen: string[] = [];
    const out = await runReplantItem(record(), { trigger: "manual" }, e, { resolveBuild: async t => { seen.push(t); return artifact; } });
    expect(out).toEqual({ state: "succeeded", reason: null, toVersion: "2.100.19" });
    expect(seen).toEqual(["linux-x64"]);
    expect(calls.map(c => c.kind)).toEqual(["inspect", "replant"]);
    expect(calls[1]!.stdin).toBe(bytes);
    expect(writes).toEqual([{ installedVersion: "2.100.19" }]);
  });

  test("a busy link sends nothing unless the operator ignores activity", async () => {
    const busy = env({ inspect, replant: replanted }, { activity: () => ({ idle: false, inFlight: 1 }) });
    expect(await runReplantItem(record(), { trigger: "manual" }, busy.e, { resolveBuild: async () => artifact })).toEqual({ state: "busy", reason: "link-active" });
    expect(busy.calls).toEqual([]);
    const ignored = env({ inspect, replant: replanted }, { activity: () => ({ idle: false, inFlight: 1 }) });
    expect((await runReplantItem(record(), { trigger: "manual", ignoreActivity: true }, ignored.e, { resolveBuild: async () => artifact })).state).toBe("succeeded");
  });

  test("activity and the tunnel are read again after the build is ready, right before it is sent", async () => {
    // Idle when the item starts; a turn begins while the build is inspected for and downloaded.
    let inFlight = 0;
    const turn = env({ inspect, replant: replanted }, { activity: () => ({ idle: inFlight === 0, inFlight }) });
    const building = { resolveBuild: async () => { inFlight = 1; return artifact; } };
    expect(await runReplantItem(record(), { trigger: "manual" }, turn.e, building)).toEqual({ state: "busy", reason: "link-active" });
    expect(turn.calls.map(c => c.kind)).toEqual(["inspect"]);
    expect(turn.writes).toEqual([]);
    expect((await runReplantItem(record(), { trigger: "manual", ignoreActivity: true }, turn.e, building)).state).toBe("succeeded");
    // Activity the listener can no longer report counts as a turn.
    let known = true;
    const lost = env({ inspect, replant: replanted }, { activity: () => known ? { idle: true, inFlight: 0 } : null });
    expect(await runReplantItem(record(), { trigger: "manual" }, lost.e, { resolveBuild: async () => { known = false; return artifact; } })).toEqual({ state: "busy", reason: "link-active" });
    let wire: "connected" | "reconnecting" = "connected";
    const gone = env({ inspect, replant: replanted }, { wireState: () => wire });
    expect(await runReplantItem(record(), { trigger: "manual", ignoreActivity: true }, gone.e, { resolveBuild: async () => { wire = "reconnecting"; return artifact; } }))
      .toEqual({ state: "offline", reason: "tunnel-reconnecting" });
    expect([...lost.calls, ...gone.calls].map(c => c.kind)).toEqual(["inspect", "inspect"]);
  });

  /** An env whose Child has `build` on record. forget stands in for the strict clear, drops for a cache write that is lost. */
  function recorded(build: string, answer: SshRunResult | Error, drops = false, forget: () => void = () => {}) {
    const seen = { build: build as string | null, sent: 0, atSend: undefined as string | null | undefined };
    const base = env({ inspect });
    const inspectRun = base.e.runner.run;
    base.e.writeObservation = (_id, patch) => { if ("installedVersion" in patch && !drops) seen.build = patch.installedVersion ?? null; };
    const forgetBuild = (): void => { forget(); seen.build = null; };
    base.e.runner = { run: async (argv, options) => {
      if (!argv.at(-1)!.includes("'ocx-replant'")) return inspectRun(argv, options);
      seen.sent++;
      seen.atSend = seen.build;
      if (answer instanceof Error) throw answer;
      return answer;
    } };
    return { seen, env: base.e, go: () => runReplantItem(record(), { trigger: "manual" }, base.e, { resolveBuild: async () => artifact, forgetBuild }) };
  }
  const answered = (outcome: string, reason: string | null = null, code = 7): SshRunResult =>
    ({ code, stdout: JSON.stringify({ schema: "ocx-child-replant/1", outcome, reason, toSha256: sha(bytes), buildVersion: "2.100.19" }) + "\n", stderr: "" });

  test("a lost SSH answer is uncertain, forgets the recorded build and is settled by the next run", async () => {
    for (const [error, reason] of [[new SshRunnerError("timeout", "x"), "deadline-exceeded"], [new SshRunnerError("output_limit", "x"), "ssh-runner-failed"]] as const) {
      const cut = recorded("2.100.18", error);
      expect(await cut.go()).toEqual({ state: "uncertain", reason });
      expect(cut.seen).toEqual({ build: null, sent: 1, atSend: null });
    }
    const settled = recorded("2.100.18", answered("up-to-date", null, 0));
    expect((await settled.go()).state).toBe("up-to-date");
    expect(settled.seen.build).toBe("2.100.19");
  });

  test("only an answer that proves the running build records one; a refusal or a rollback leaves it unknown", async () => {
    // A rollback can restore the build an earlier, interrupted swap kept, and another link can share the plant.
    for (const [outcome, reason] of [["rolled-back", "x"], ["refused", "child-link-mismatch"], ["refused", "child-state-unreadable"], ["refused", "replant-record-unreadable"],
      ["refused", "relay-busy"], ["refused", "activity-unknown"], ["failed", "x"], ["failed", "relay-restart-failed"]] as const) {
      const run = recorded("2.100.18", answered(outcome, reason));
      await run.go();
      expect([reason, run.seen.build]).toEqual([reason, null]);
    }
    const unsent = recorded("2.100.18", new SshRunnerError("spawn", "x"));
    expect(await unsent.go()).toEqual({ state: "failed", reason: "ssh-spawn-failed" });
    expect(unsent.seen.build).toBeNull();
  });

  test("a build whose version is not proven leaves the version unknown, and that blocks a downgrade", async () => {
    for (const buildVersion of [null, "latest", "0.1.0+source"]) for (const outcome of ["replanted", "up-to-date"]) {
      const run = recorded("2.100.18", { code: 0, stdout: JSON.stringify({ schema: "ocx-child-replant/1", outcome, toSha256: sha(bytes), buildVersion }) + "\n", stderr: "" });
      expect(await run.go()).toEqual({ state: outcome === "replanted" ? "succeeded" : "up-to-date", reason: null });
      expect(run.seen.build).toBeNull();
    }
    // The Home moved on since; the Child may run anything newer than the target.
    const file = emptyChildObservations();
    patchChildObservation(file, LINK, { installedVersion: null }, new Date(0));
    expect(guardHomeDowngrade("2.100.43", "2.100.41", [record()], id => file.children[id] ?? null, 0).unchecked).toHaveLength(1);
  });

  test("a record that cannot be cleared sends nothing, and a lost success write leaves the build unknown", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      let tries = 0;
      const locked = recorded("2.100.18", answered("replanted", null, 0), false, () => { tries++; throw new Error("busy"); });
      expect(await locked.go()).toEqual({ state: "busy", reason: "replant:record-not-cleared", hint: REPLANT_RECORD_HINT });
      expect(locked.seen).toEqual({ build: "2.100.18", sent: 0, atSend: undefined });
      expect(tries).toBe(3);
      // One write that met another is not a reason to give up.
      let met = false;
      const contended = recorded("2.100.18", answered("replanted", null, 0), false, () => { if (!met) { met = true; throw new Error("busy"); } });
      expect((await contended.go()).state).toBe("succeeded");
      expect(contended.seen).toEqual({ build: "2.100.19", sent: 1, atSend: null });
    } finally { warn.mockRestore(); }
    const late = recorded("2.100.18", answered("replanted", null, 0), true);
    expect((await late.go()).state).toBe("succeeded");
    expect(late.seen).toEqual({ build: null, sent: 1, atSend: null });
    // A turn that begins while the record is cleared still wins.
    const turn = recorded("2.100.18", answered("replanted", null, 0), false, () => { turn.env.activity = () => ({ idle: false, inFlight: 1 }); });
    expect(await turn.go()).toEqual({ state: "busy", reason: "link-active" });
    expect(turn.seen).toEqual({ build: null, sent: 0, atSend: undefined });
  });

  test("the clear is on disk or it throws, and it never replaces records it could not read", () => {
    const previous = process.env.OPENCODEX_HOME;
    const dir = home(), file = join(dir, "link", "child-observations.json");
    const sibling = "lnk_fedcba9876543210";
    process.env.OPENCODEX_HOME = dir;
    try {
      writeLinkStore(join(dir, "link", "links.json"), { version: 1, listenerPort: 18181, links: [record(), record({ id: sibling, direction: "client-initiated", alias: "other" })] });
      // Nothing recorded yet is not a failure.
      forgetRecordedBuild(LINK);
      const old = emptyChildObservations();
      patchChildObservation(old, LINK, { installedVersion: "2.100.18", installKind: "ocx-child" }, new Date(0));
      patchChildObservation(old, sibling, { installedVersion: "2.100.19", suppressedTarget: "2.100.20" }, new Date(0));
      const text = JSON.stringify(old);
      writeFileSync(file, text);
      const synced: string[] = [];
      forgetRecordedBuild(LINK, path => { synced.push(readChildObservations(path).children[LINK]!.installedVersion ?? "cleared"); });
      // Synced once, after the replacement, and before the caller may send anything.
      expect(synced).toEqual(["cleared"]);
      expect(readChildObservations(file).children[LINK]).toMatchObject({ installedVersion: null, installKind: "ocx-child" });
      expect(readChildObservations(file).children[sibling]).toEqual(old.children[sibling]!);
      expect(() => forgetRecordedBuild(LINK, () => { throw new Error("EIO"); })).toThrow("EIO");
      // The other facts keep their age.
      writeFileSync(file, text);
      forgetRecordedBuild(LINK);
      expect(readChildObservations(file).children[LINK]).toEqual({ ...old.children[LINK]!, installedVersion: null });
      expect(readChildObservations(file).children[sibling]).toEqual(old.children[sibling]!);
      // The sync is part of the locked step, and so is the look at a version that is gone already: a writer that holds
      // the lock may still put back what it read before.
      const elsewhere = (): string => Bun.spawnSync([process.execPath, "-e", `try { (await import(${JSON.stringify(repoPath("src", "link", "child-replant.ts"))})).forgetRecordedBuild(${JSON.stringify(LINK)}); console.log("cleared"); } catch (error) { console.log("threw " + error.name); }`],
        { env: { ...process.env, OPENCODEX_HOME: dir } }).stdout.toString().trim();
      const during: string[] = [];
      forgetRecordedBuild(LINK, () => { during.push(elsewhere()); });
      withConfigMutationLockSync(() => { during.push(elsewhere()); }, dir);
      expect([...during, elsewhere()]).toEqual(["threw ConfigMutationLockError", "threw ConfigMutationLockError", "cleared"]);
      // The file holds every Child's record: one that cannot be read whole is refused and kept byte for byte.
      const dropped = JSON.stringify({ ...old, children: { ...old.children, [sibling]: { ...old.children[sibling], installKind: "from-a-newer-home" } } });
      const withSibling = (patch: Record<string, unknown>) => JSON.stringify({ ...old, children: { ...old.children, [sibling]: { ...old.children[sibling], ...patch } } });
      for (const damaged of [text + "{", "", "null", text + " ".repeat(1024 * 1024), text.replace("observations/1", "observations/2"), dropped,
        JSON.stringify({ ...old, children: [] }), JSON.stringify({ ...old, children: null }), JSON.stringify({ ...old, children: "x" }), JSON.stringify([old]),
        JSON.stringify({ ...old, homeCatalog: { etag: 1 } }), withSibling({ platform: "beos" }), withSibling({ platform: null }), withSibling({ homeVersion: "latest" }),
        withSibling({ homeVersion: 2 }), text.replace('"children":{', '"children":{"__proto__":{},')]) {
        writeFileSync(file, damaged);
        expect(() => forgetRecordedBuild(LINK)).toThrow();
        expect(readFileSync(file, "utf8")).toBe(damaged);
        expect(readHomeDowngradeGuard("2.100.19", "2.100.18")).toMatchObject({ blocked: true, notice: expect.stringContaining("ocx link check --all") });
      }
      rmSync(file);
      mkdirSync(file);
      expect(() => forgetRecordedBuild(LINK)).toThrow();
      rmSync(file, { recursive: true });
      // While another process writes the config the clear cannot land, and it says so.
      writeFileSync(file, text);
      withConfigMutationLockSync(() => {
        const child = Bun.spawnSync([process.execPath, "-e", `try { (await import(${JSON.stringify(repoPath("src", "link", "child-replant.ts"))})).forgetRecordedBuild(${JSON.stringify(LINK)}); console.log("cleared"); } catch (error) { console.log("threw " + error.name); }`],
          { env: { ...process.env, OPENCODEX_HOME: dir } });
        expect(child.stdout.toString().trim()).toBe("threw ConfigMutationLockError");
      }, dir);
      expect(readFileSync(file, "utf8")).toBe(text);
    } finally { if (previous === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = previous; }
  });

  test("automatic jobs, Windows Children and a missing build never replant", async () => {
    const a = env({});
    expect(await runReplantItem(record(), { trigger: "auto" }, a.e)).toEqual({ state: "unsupported", reason: "ephemeral" });
    expect((await runReplantItem(record({ remotePlatform: "windows" }), { trigger: "manual" }, a.e)).state).toBe("owner-action");
    const missing = env({ inspect });
    expect(await runReplantItem(record(), { trigger: "manual" }, missing.e, { resolveBuild: async () => ({ ok: false, reason: "artifact_not_found" }) }))
      .toMatchObject({ state: "owner-action", reason: "replant:build-unavailable" });
    expect(missing.calls.map(c => c.kind)).toEqual(["inspect"]);
  });
});

describe("a Home downgrade never leaves a Child behind", () => {
  const HOME = "2.100.39", TARGET = "2.100.38";
  const link = (n: number, o: Partial<LinkRecord> = {}): LinkRecord => ({ id: "lnk_" + String(n).padStart(16, "0"), alias: "child-" + n, direction: "hub-initiated",
    hostKeyFingerprint: "SHA256:abcdefghijklmnopqrstuvwxyz012345", tunnelPort: 41000 + n, apiKeyId: "key-" + n, createdAt: "2026-11-01T00:00:00.000Z", ...o });
  const NOW = Date.parse("2026-12-27T12:00:00.000Z");
  const observed = (patch: Partial<ChildObservation>, checkedAt = NOW): ChildObservation => {
    const file = emptyChildObservations();
    patchChildObservation(file, "x", patch, new Date(checkedAt));
    return file.children.x!;
  };
  const guard = (record: LinkRecord, patch: Partial<ChildObservation> | null, target = TARGET, current = HOME, checkedAt = NOW) =>
    guardHomeDowngrade(current, target, [record], () => patch ? observed(patch, checkedAt) : null, NOW);
  const CLEAR = { blocking: [], unchecked: [], unknown: [] };
  const ocxChild = link(1, { childKind: "ephemeral" }), full = link(2, { childKind: "full" });
  const checked = (installedVersion: string) => ({ installedVersion });

  test("a Child that is newer than the target blocks; one that went first does not", () => {
    for (const record of [ocxChild, full]) {
      expect(guard(record, checked(HOME)).blocking).toMatchObject([{ linkId: record.id, version: HOME, ocxChild: record === ocxChild }]);
      expect(guard(record, checked(TARGET))).toEqual(CLEAR);
      expect(guard(record, checked("2.100.37"))).toEqual(CLEAR);
      // Between the target and the Home it is still newer than what the Home goes back to.
      expect(guard(record, checked("2.100.38"), "2.100.37").blocking).toHaveLength(1);
      // An update or the same version is not a downgrade.
      expect(guard(record, checked(HOME), HOME)).toEqual(CLEAR);
      expect(guard(record, checked("2.101.0"), "2.100.40")).toEqual(CLEAR);
    }
  });

  test("a Child that connects on its own blocks only when it is known to be newer", () => {
    // No check reaches it, so refusing would leave no way on.
    for (const record of [link(4, { childKind: "ephemeral", direction: "client-initiated" }), link(5, { direction: "client-initiated" })]) {
      expect(guard(record, null)).toEqual({ ...CLEAR, unknown: [record.id] });
      expect(guard(record, { installedVersion: HOME }).blocking).toHaveLength(1);
      expect(guard(record, checked(HOME), TARGET, HOME, 0).blocking).toHaveLength(1);
      // An older version it told long ago does not block, but it is named: it can have been updated since.
      expect(guard(record, checked(TARGET))).toEqual(CLEAR);
      expect(guard(record, checked(TARGET), TARGET, HOME, 0)).toEqual({ ...CLEAR, unknown: [record.id] });
    }
    expect(() => guard(full, null, "latest")).toThrow();
  });

  test("a Child this Home can check blocks until it answered in the last 15 minutes", () => {
    for (const record of [full, ocxChild, link(6)]) {
      const unchecked = { ...CLEAR, unchecked: [expect.objectContaining({ linkId: record.id, ocxChild: record === ocxChild })] };
      expect(guard(record, null)).toEqual(unchecked);
      expect(guard(record, { installedVersion: null })).toEqual(unchecked);
      // It can update itself, or share its plant with another link, so an old answer does not count; nor does one from
      // a clock that went back.
      const at = (age: number) => guard(record, checked(TARGET), TARGET, HOME, NOW - age);
      expect(at(DOWNGRADE_CHECK_MAX_AGE_MS)).toEqual(CLEAR);
      expect(at(DOWNGRADE_CHECK_MAX_AGE_MS + 1).unchecked).toHaveLength(1);
      expect(at(-1).unchecked).toHaveLength(1);
      // A newer version is reason enough to stop, however old the answer.
      expect(guard(record, checked(HOME), TARGET, HOME, 0).blocking).toHaveLength(1);
    }
    const notice = homeDowngradeNotice(guard(full, null), HOME, TARGET)!;
    expect(notice).toContain("ocx link check --link-id");
    expect(notice).toContain(full.id);
    expect(notice).not.toContain("Downgrade the Children first");
  });

  test("the notice names the Children and what to run for each kind", () => {
    const text = (...patches: Array<[LinkRecord, string | null]>) => homeDowngradeNotice(guardHomeDowngrade(HOME, TARGET, patches.map(([record]) => record),
      id => { const version = patches.find(([record]) => record.id === id)?.[1]; return version ? observed(checked(version)) : null; }, NOW), HOME, TARGET);
    const both = text([ocxChild, HOME], [full, HOME])!;
    for (const part of ["cannot go back to " + TARGET, ocxChild.id, full.id, "Downgrade the Children first", "cache/ocx-child/" + HOME + "/", "ocx link update --link-id",
      "ocx update --yes --json --version " + TARGET + " --allow-downgrade", "ocx link check --link-id"]) expect(both).toContain(part);
    expect(text([ocxChild, HOME])).not.toContain("--allow-downgrade");
    expect(text([full, HOME])).not.toContain("cache/ocx-child");
    // A Child that told no version lately is named, also beside one that blocks.
    const silent = link(7, { direction: "client-initiated" });
    for (const notice of [text([silent, null])!, text([silent, null], [ocxChild, HOME])!, text([silent, null], [full, null])!]) {
      expect(notice).toContain("does not know which version they run now");
      expect(notice).toContain(silent.id);
    }
    expect(both).not.toContain("does not know which version they run now");
    // Nothing reads the version of a Windows ocx-child, so it needs another way on.
    const windows = text([link(8, { childKind: "ephemeral", remotePlatform: "windows" }), null])!;
    expect(windows).toContain("ocx link revoke --link-id <id> --purge, downgrade this Home, then run ocx link add <alias> --plant");
    expect(windows).not.toContain("ocx link update");
    expect(text([ocxChild, null])).toContain("ocx link update --link-id <id> --yes to give it one");
    expect(text([full, TARGET])).toBeNull();
    const many = Array.from({ length: 7 }, (_, n): [LinkRecord, string] => [link(20 + n, { childKind: "full" }), HOME]);
    expect(text(...many)).toContain("and 2 more");
  });

  posix("the notice names every place a build is taken from before the cache", () => {
    const triple = hostChildTargetTriple(process.platform, process.arch)!;
    const file = childArtifactFilename(triple), plain = childPlainExecutableName(triple);
    const notice = homeDowngradeNotice(guard(ocxChild, checked(HOME)), HOME, TARGET)!;
    const place = (dir: string, name: string, bytes: string) => {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(join(dir, name), bytes, { mode: 0o600 });
      writeFileSync(join(dir, "SHA256SUMS"), sha(bytes) + "  " + name + "\n", { mode: 0o600 });
    };
    for (const [dir, name, words] of [["env", file, "OPENCODEX_CHILD_BIN_DIR"], ["repo/native-bin/" + triple, plain, "native-bin/ in the OpenCodex package"],
      ["repo/native-bin", file, "native-bin/ in the OpenCodex package"], ["exec", file, "the directory of the executable that runs OpenCodex"],
      ["exec/native-bin/" + triple, plain, "and native-bin/ in it"], ["repo/native/ocx-child/target/release", plain, "native/ocx-child/target/release/"]] as const) {
      const root = home();
      const found = () => resolveChildBinarySource(triple, { env: { OPENCODEX_CHILD_BIN_DIR: join(root, "env") }, repoRoot: join(root, "repo"), execPath: join(root, "exec", "bun"),
        opencodexHome: join(root, "ocx"), version: HOME });
      place(join(root, "ocx", "cache", "ocx-child", HOME), file, "older build");
      const cached = found();
      expect(cached.ok && Buffer.from(cached.artifact.bytes).toString()).toBe("older build");
      place(join(root, dir), name, "from " + dir);
      const first = found();
      expect(first.ok && Buffer.from(first.artifact.bytes).toString()).toBe("from " + dir);
      expect(notice).toContain(words);
    }
  });

  test("the guard reads this Home's own link records and fails when they are damaged", () => {
    const previous = process.env.OPENCODEX_HOME;
    const dir = home();
    process.env.OPENCODEX_HOME = dir;
    try {
      expect(readHomeDowngradeGuard(HOME, TARGET)).toEqual({ blocked: false, notice: null });
      const store = join(dir, "link", "links.json");
      writeLinkStore(store, { version: 1, listenerPort: 18181, links: [ocxChild] });
      expect(readHomeDowngradeGuard(HOME, TARGET)).toMatchObject({ blocked: true });
      const file = emptyChildObservations();
      patchChildObservation(file, ocxChild.id, { installedVersion: TARGET }, new Date());
      writeFileSync(join(dir, "link", "child-observations.json"), JSON.stringify(file));
      expect(readHomeDowngradeGuard(HOME, TARGET)).toEqual({ blocked: false, notice: null });
      // Without a file nothing is recorded, so each needs a check.
      rmSync(join(dir, "link", "child-observations.json"));
      expect(readHomeDowngradeGuard(HOME, TARGET).blocked).toBe(true);
      writeLinkStore(store, { version: 1, listenerPort: 18181, links: [full] });
      expect(readHomeDowngradeGuard(HOME, TARGET).blocked).toBe(true);
      // Damaged records prove nothing, also about a Child that could only have been known as newer.
      writeLinkStore(store, { version: 1, listenerPort: 18181, links: [link(9, { direction: "client-initiated" })] });
      writeFileSync(join(dir, "link", "child-observations.json"), "{not json");
      expect(readHomeDowngradeGuard(HOME, TARGET).blocked).toBe(true);
      rmSync(join(dir, "link", "child-observations.json"));
      mkdirSync(join(dir, "link", "child-observations.json"));
      expect(() => readHomeDowngradeGuard(HOME, TARGET)).toThrow();
      rmSync(join(dir, "link", "child-observations.json"), { recursive: true });
      writeFileSync(store, "{not json");
      expect(() => readHomeDowngradeGuard(HOME, TARGET)).toThrow();
    } finally { if (previous === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = previous; }
  });
});

describe("a Child known to be newer keeps blocking a Home downgrade", () => {
  const CLIENT = "lnk_00000000000000c1", SAFE = "lnk_00000000000000a1";
  const link = (id: string, o: Partial<LinkRecord>): LinkRecord => ({ id, alias: "child-" + id.slice(-2), direction: "hub-initiated", hostKeyFingerprint: "SHA256:abcdefghijklmnopqrstuvwxyz012345",
    tunnelPort: 41000, apiKeyId: "key-a", createdAt: "2026-11-01T00:00:00.000Z", remotePlatform: "posix", ...o });
  const guard = () => readHomeDowngradeGuard("2.100.40", "2.100.25");
  function withHome(run: (paths: { file: string; links: LinkRecord[] }) => void | Promise<void>): Promise<void> {
    const previous = process.env.OPENCODEX_HOME, dir = home();
    process.env.OPENCODEX_HOME = dir;
    const links = [link(CLIENT, { direction: "client-initiated", hostKeyFingerprint: null }), link(SAFE, { childKind: "full", tunnelPort: 41001, apiKeyId: "key-b" })];
    writeLinkStore(join(dir, "link", "links.json"), { version: 1, listenerPort: 18181, links });
    updateChildObservations(file => {
      patchChildObservation(file, CLIENT, { installedVersion: "2.100.30" }, new Date(0));
      patchChildObservation(file, SAFE, { installedVersion: "2.100.25" }, new Date());
    });
    return (async () => { try { await run({ file: join(dir, "link", "child-observations.json"), links }); } finally { if (previous === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = previous; } })();
  }
  /** The environment a check runs in, over the real file; the Child that connects on its own tells `peer`. */
  const checkEnv = (peer: string | null, toldAt = Date.now()) => ({ homeVersion: "2.100.40", now: Date.now, sleep: async () => {},
    observe: (record: LinkRecord) => observeChild(record, { runner: { run: async () => { throw new SshRunnerError("timeout", "x"); } }, knownHostsFile: "/tmp/kh", homeVersion: "2.100.40",
      peer: () => ({ observed: peer ? { reported: true, version: peer, features: null, relayAuth: "2", observedAt: new Date(toldAt).toISOString() } : null, refused: null }),
      platformOf: async () => "posix", inspect: async () => null, now: () => new Date() }),
    readObservation: (id: string) => readChildObservations().children[id] ?? null,
    writeObservation: (id: string, patch: Partial<ChildObservation>, at?: Date) => { updateChildObservations(file => patchChildObservation(file, id, patch, at ?? new Date())); return true; } }) as unknown as ChildOpsEnv;
  const check = (record: LinkRecord, env: ChildOpsEnv) => runObserveItem(record, { op: "observe", trigger: "manual", restart: "none" }, env);

  test("a check of a disconnected one keeps what is known; only a version it tells replaces that", () => withHome(async ({ file, links }) => {
    expect(guard()).toMatchObject({ blocked: true, notice: expect.stringContaining(CLIENT + " (child-c1) runs 2.100.30") });
    const before = readChildObservations(file).children[CLIENT]!;
    expect((await check(links[0]!, checkEnv(null))).reason).toBe("child-initiated");
    const after = readChildObservations(file).children[CLIENT]!;
    expect([after.installedVersion, after.observedAt, unsettledChildren().size]).toEqual([before.installedVersion, before.observedAt, 0]);
    expect(guard().blocked).toBe(true);
    // A newer version it tells whose save is lost: another process reads only the file, and that blocks as well.
    updateChildObservations(current => patchChildObservation(current, CLIENT, { installedVersion: "2.100.20" }, new Date()));
    expect(guard()).toEqual({ blocked: false, notice: null });
    const lost = { ...checkEnv("2.100.30"), writeObservation: () => false };
    expect(await check(links[0]!, lost)).toMatchObject({ state: "busy", reason: "record-not-cleared" });
    expect(readChildObservations().children[CLIENT]).toMatchObject({ installedVersion: "2.100.20" });
    expect(guard()).toMatchObject({ blocked: true, notice: expect.stringContaining(CLIENT + " (child-c1)") });
    // It tells nothing when it is asked again: what it told before is still lost.
    await check(links[0]!, checkEnv(null));
    expect(guard()).toMatchObject({ blocked: true, notice: expect.stringContaining("must be connected while it is checked") });
    // The mark goes only once the answer that settles it is stored.
    await check(links[0]!, checkEnv("2.100.24"));
    expect([guard(), unsettledChildren().size]).toEqual([{ blocked: false, notice: null }, 0]);
    // The same when it was never on record, and when the check itself died.
    updateChildObservations(current => { delete current.children[CLIENT]; });
    await check(links[0]!, lost);
    expect(guard().blocked).toBe(true);
    settleChild(CLIENT);
    await check(links[0]!, { ...lost, observe: async () => { throw new Error("x"); } });
    expect(guard().blocked).toBe(true);
    settleChild(CLIENT);
    // Nothing told and nothing lost: a check leaves no mark, also when its other facts cannot be stored.
    await check(links[0]!, { ...checkEnv(null), writeObservation: () => false });
    expect(guard()).toMatchObject({ blocked: false, notice: expect.stringContaining(CLIENT) });
    await check(links[0]!, checkEnv("2.100.30"));
    expect(guard()).toMatchObject({ blocked: true, notice: expect.stringContaining("runs 2.100.30") });
    // The record cannot be read for a moment while the Child tells nothing: what is known stays.
    await check(links[0]!, { ...checkEnv(null), readObservation: () => null });
    expect(guard()).toMatchObject({ blocked: true, notice: expect.stringContaining("runs 2.100.30") });
    await check(links[0]!, checkEnv("2.100.25"));
    expect(guard()).toEqual({ blocked: false, notice: null });
    // Checking an old report again does not make it recent, and one from the future is none.
    const old = Date.now() - 365 * 86_400_000;
    for (let again = 0; again < 2; again++) await check(links[0]!, checkEnv("2.100.24", old));
    expect(readChildObservations().children[CLIENT]).toMatchObject({ installedVersion: "2.100.24", observedAt: new Date(old).toISOString() });
    expect(guard()).toMatchObject({ blocked: false, notice: expect.stringContaining(CLIENT) });
    await check(links[0]!, checkEnv("2.100.20", Date.now() + 3_600_000));
    expect(readChildObservations().children[CLIENT]!.installedVersion).toBe("2.100.24");
    // An ocx-child tells a protocol constant, which is no version.
    updateChildObservations(current => patchChildObservation(current, CLIENT, { installedVersion: "2.100.30" }, new Date()));
    await check({ ...links[0]!, childKind: "ephemeral" }, checkEnv("2.98.0"));
    expect(guard().blocked).toBe(true);
  }));

  test("a full record does not hide what a Child told: the mark needs no room in it", () => withHome(async ({ file, links }) => {
    const many = Array.from({ length: 1900 }, (_, n) => link("lnk_" + (n + 4096).toString(16).padStart(16, "0"), { childKind: "full", direction: "client-initiated", hostKeyFingerprint: null }));
    writeLinkStore(join(file, "..", "links.json"), { version: 1, listenerPort: 18181, links: [...links, ...many] });
    const entries = emptyChildObservations();
    patchChildObservation(entries, SAFE, { installedVersion: "2.100.25" }, new Date());
    for (const { id } of many) {
      patchChildObservation(entries, id, { installedVersion: "2.100.20" }, new Date());
      if (Buffer.byteLength(JSON.stringify(entries, null, 2)) > 1024 * 1024 - 100) { delete entries.children[id]; break; }
    }
    writeFileSync(file, JSON.stringify(entries, null, 2) + "\n");
    expect(guard().blocked).toBe(false);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const env = checkEnv("2.100.30");
      const real = { ...env, writeObservation: (...args: Parameters<ChildOpsEnv["writeObservation"]>) => { try { return env.writeObservation(...args); } catch { return false; } } };
      expect((await check(links[0]!, real)).state).toBe("busy");
    } finally { warn.mockRestore(); }
    expect(readChildObservations().children[CLIENT]).toBeUndefined();
    expect(guard()).toMatchObject({ blocked: true, notice: expect.stringContaining(CLIENT) });
  }));

  test("a mark that could not be synced is taken away, and one from before stays", () => withHome(async ({ links }) => {
    const failing = () => { throw new Error("EIO"); };
    expect(() => markChildUnsettled(CLIENT, undefined, failing)).toThrow("EIO");
    expect(unsettledChildren().size).toBe(0);
    const closing = (descriptor: number) => { closeSync(descriptor); failing(); };
    expect(() => markChildUnsettled(CLIENT, undefined, undefined, closing)).toThrow("EIO");
    expect(unsettledChildren().size).toBe(0);
    expect(markChildUnsettled(CLIENT)).toBe(true);
    expect(() => markChildUnsettled(CLIENT, undefined, failing)).toThrow("EIO");
    expect(markChildUnsettled(CLIENT)).toBe(false);
    settleChild(CLIENT);
    // The mark of a link that was removed goes with the next write; that of a link that is still there stays.
    markChildUnsettled(CLIENT);
    markChildUnsettled("lnk_00000000000000d1");
    updateChildObservations(() => {});
    expect([...unsettledChildren()]).toEqual([CLIENT]);
    settleChild(CLIENT);
    // An ocx-child never tells a version, so a check of it that dies leaves nothing that only a version could remove.
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try { await check({ ...links[0]!, childKind: "ephemeral" }, { ...checkEnv(null), observe: async () => { throw new Error("x"); } }); } finally { warn.mockRestore(); }
    expect(unsettledChildren().size).toBe(0);
  }));

  posix("nothing is asked when the mark cannot be made", () => withHome(async ({ file, links }) => {
    let asked = 0;
    const warn = spyOn(console, "warn").mockImplementation(() => {}), dir = join(file, "..");
    const env = checkEnv("2.100.30");
    chmodSync(dir, 0o500);
    try {
      if (process.getuid?.() !== 0) expect((await check(links[0]!, { ...env, observe: record => { asked++; return env.observe(record); } })).state).toBe("busy");
    } finally { chmodSync(dir, 0o700); warn.mockRestore(); }
    expect(asked).toBe(0);
  }));

  test("a damaged record is set aside by the next write, and blocks until an operator has looked at it", () => withHome(({ file }) => {
    const damaged = readFileSync(file, "utf8").slice(0, -20);
    writeFileSync(file, damaged);
    expect(guard()).toMatchObject({ blocked: true, notice: expect.stringContaining("ocx link check --all") });
    // Any writer, here one that knows nothing of versions.
    updateChildObservations(current => { current.homeCatalog = { etag: "\"e\"", changedAt: 1 }; });
    updateChildObservations(current => patchChildObservation(current, SAFE, { installedVersion: "2.100.25" }, new Date()));
    const kept = damagedChildObservations();
    expect(kept.map(path => readFileSync(path, "utf8"))).toEqual([damaged]);
    expect(guard()).toMatchObject({ blocked: true, notice: expect.stringContaining(kept[0]!) });
    rmSync(kept[0]!);
    expect(guard()).toMatchObject({ blocked: false, notice: expect.stringContaining(CLIENT) });
  }));

  posix("a record that cannot be read is not replaced by any writer", () => withHome(({ file }) => {
    rmSync(file);
    mkdirSync(file);
    expect(() => updateChildObservations(() => {})).toThrow();
    expect(damagedChildObservations()).toEqual([]);
    expect(() => guard()).toThrow();
    rmSync(file, { recursive: true });
  }));
});

describe("fetchChildBuildForTarget fetches one verified build on demand", () => {
  const VERSION = "2.100.19";
  const FILE = "ocx-child-linux-x64";
  function pkg(digest: string): string {
    const root = join(scratch, "pkg-" + n++);
    mkdirSync(join(root, "native", "ocx-child"), { recursive: true });
    writeFileSync(join(root, "native", "ocx-child", "SHA256SUMS"), digest + "  " + FILE + "\n");
    return root;
  }
  const ocxHome = () => { const d = join(scratch, "ocx-" + n++); mkdirSync(d, { mode: 0o700 }); chmodSync(d, 0o700); return d; };
  const fetcher = (body: Uint8Array, urls: string[]) => (async (url: string) => { urls.push(String(url)); return new Response(body); }) as unknown as typeof fetch;

  posix("caches exactly the listed build when its digest matches, and lists it in the cache manifest", async () => {
    const bytes = Buffer.from("verified-build");
    const urls: string[] = [];
    const h = ocxHome();
    const out = await fetchChildBuildForTarget({ packageRoot: pkg(sha(bytes)), version: VERSION, opencodexHome: h, file: FILE, fetchImpl: fetcher(bytes, urls) });
    expect(out).toEqual({ kind: "filled", cached: [FILE], fetched: [FILE], failed: [] });
    expect(urls).toEqual(["https://github.com/lidge-jun/opencodex/releases/download/v" + VERSION + "/" + FILE]);
    const dir = join(h, "ocx-child-builds", VERSION);
    expect(readFileSync(join(dir, FILE))).toEqual(bytes);
    expect(readFileSync(join(dir, "SHA256SUMS"), "utf8")).toBe(sha(bytes) + "  " + FILE + "\n");
    // A second call finds it verified on disk and fetches nothing.
    const again: string[] = [];
    expect(await fetchChildBuildForTarget({ packageRoot: pkg(sha(bytes)), version: VERSION, opencodexHome: h, file: FILE, fetchImpl: fetcher(bytes, again) }))
      .toMatchObject({ kind: "filled", fetched: [] });
    expect(again).toEqual([]);
  });

  posix("a mismatched download, an unlisted target, a missing manifest and Windows cache nothing", async () => {
    const h = ocxHome();
    expect(await fetchChildBuildForTarget({ packageRoot: pkg(sha("expected")), version: VERSION, opencodexHome: h, file: FILE, fetchImpl: fetcher(Buffer.from("tampered"), []) }))
      .toEqual({ kind: "filled", cached: [], fetched: [], failed: [FILE] });
    expect(existsSync(join(h, "ocx-child-builds", VERSION, FILE))).toBe(false);
    expect(await fetchChildBuildForTarget({ packageRoot: pkg(sha("x")), version: VERSION, opencodexHome: h, file: "ocx-child-darwin-arm64", fetchImpl: fetcher(Buffer.from("x"), []) }))
      .toEqual({ kind: "skipped", reason: "not_listed" });
    expect(await fetchChildBuildForTarget({ packageRoot: join(scratch, "nowhere"), version: VERSION, opencodexHome: h, file: FILE }))
      .toEqual({ kind: "skipped", reason: "no_digests" });
    expect(await fetchChildBuildForTarget({ packageRoot: pkg(sha("x")), version: VERSION, opencodexHome: h, file: FILE, platform: "win32" }))
      .toEqual({ kind: "skipped", reason: "unsupported_platform" });
  });
});

