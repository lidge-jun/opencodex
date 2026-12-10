import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyReplant, parseReplantReport, POSIX_REPLANT_SCRIPT, remoteReplantArgv, runReplantItem } from "../../src/link/child-replant";
import { remotePlantChildArgv, PLANT_INSTALL_REFUSED_MARKER } from "../../src/link/remote-plant";
import { fetchChildBuildForTarget } from "../../src/link/child-binary-cache-fill.mjs";
import type { ChildBinaryResolution } from "../../src/link/child-binary-source";
import type { ChildOpsEnv } from "../../src/link/child-ops-types";
import type { ChildObservation } from "../../src/link/child-observations";
import type { SshRunResult } from "../../src/link/ssh-runner";
import type { LinkRecord } from "../../src/link/store";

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
    [3, { outcome: "refused", reason: "<script>remote text" }, { state: "refused", reason: "replant:refused" }],
    [7, { outcome: "rolled-back", reason: "new relay did not prove" }, { state: "failed", reason: "replant:rolled-back" }],
    [1, { outcome: "failed", reason: "x" }, { state: "failed", reason: "replant:failed" }],
  ] as const)("exit %d %o", (code, fields, expected) => {
    expect(classifyReplant(res(code, "noise\n" + line(fields) + "\n"), S, "2.100.19")).toMatchObject(expected);
  });
  test("no report, two reports, an older build and a missing hash tool", () => {
    expect(classifyReplant(res(1, "Planted binary SHA-256 mismatch\n"), S, "2.100.19")).toEqual({ state: "failed", reason: "replant:staging-failed" });
    expect(classifyReplant(res(2, "Unknown ocx-child subcommand: replant\n"), S, "2.100.19")).toEqual({ state: "failed", reason: "replant:unsupported-build" });
    expect(parseReplantReport(line({ outcome: "replanted" }) + "\n" + line({ outcome: "replanted" }))).toBeNull();
    expect(classifyReplant(res(3, "", "ocx-plant-error:hash_tool_unavailable\n"), S, "2.100.19").state).toBe("owner-action");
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

