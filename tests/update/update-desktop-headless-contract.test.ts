import { describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { DESKTOP_UPDATE_FEED_URL, desktopAssetUrl } from "../../src/desktop-update/trust";
import { HEADLESS_EXIT, runHeadlessDesktopUpdate, type HeadlessDeps } from "../../src/desktop-update/headless";
import { parseHeadlessArgs } from "../../src/desktop-update/cli";
import type { ApplyOutcome, Capability, PayloadApplier, PendingRecovery } from "../../src/desktop-update/apply";
import { macosTarget } from "../../src/desktop-update/targets";
import type { MacDesktopInstall } from "../../src/desktop-update/macos";
import type { RuntimeCapture } from "../../src/desktop-update/runtime";
import type { LiveProxy } from "../../src/server/proxy-liveness";

const APP = "/Applications/OpenCodex.app";
const INSTALL: MacDesktopInstall = { platform: "macos", kind: "app-bundle", appPath: APP, ocx: `${APP}/Contents/MacOS/ocx`, desktopExe: `${APP}/Contents/MacOS/opencodex-desktop` };
const TGZ = Buffer.concat([Buffer.from("1f8b0800", "hex"), Buffer.from("fixture app archive")]);
const TARGET = macosTarget("arm64");
const ASSET = TARGET.assetName("2.100.18");
const URL = desktopAssetUrl("2.100.18", ASSET);

function signer() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "der", type: "spki" })).subarray(-32);
  const id = Buffer.from("99aabbccddeeff00", "hex");
  const pubkey = Buffer.from(`untrusted comment: fixture\n${Buffer.concat([Buffer.from("Ed"), id, raw]).toString("base64")}\n`).toString("base64");
  const signBytes = (bytes: Uint8Array) => {
    const comment = "timestamp:1\tfile:OpenCodex.app.tar.gz\tversion:2.100.18";
    const signature = sign(null, createHash("blake2b512").update(bytes).digest(), privateKey);
    const global = sign(null, Buffer.concat([signature, Buffer.from(comment)]), privateKey);
    const packet = Buffer.concat([Buffer.from("ED"), id, signature]).toString("base64");
    return Buffer.from(`untrusted comment: s\n${packet}\ntrusted comment: ${comment}\n${global.toString("base64")}\n`).toString("base64");
  };
  return { pubkey, signBytes };
}

const live = (pid: number, version: string): LiveProxy => ({ pid, port: 10100, hostname: "127.0.0.1", source: "runtime", version });

interface Scenario {
  capability?: Capability;
  lease?: boolean;
  pending?: PendingRecovery[];
  recovered?: PendingRecovery[];
  restored?: string[];
  outcome?: ApplyOutcome["kind"] | Extract<ApplyOutcome, { kind: "stopped" }>;
  handoff?: "restart" | "report";
  sha256?: string;
  runtime?: Array<LiveProxy | null>;
  capture?: Partial<RuntimeCapture> | null;
  revalidate?: boolean;
  installed?: string;
}

function harness(s: Scenario = {}) {
  const key = signer();
  const events: string[] = [];
  const answers = [...(s.runtime ?? [live(7, "2.100.17"), live(7, "2.100.17"), live(8, "2.100.18")])];
  let clock = 0;
  const applier: PayloadApplier = {
    target: TARGET,
    runtimeHandoff: s.handoff ?? "restart",
    capability: async () => s.capability ?? { supported: true, elevation: "not-required", reason: null },
    pendingRecovery: () => s.pending ?? [],
    recover: async () => { events.push("recover"); return { unresolved: s.recovered ?? [], restored: s.restored ?? [] }; },
    lease: () => { events.push("lease"); return s.lease === false ? null : { release: () => events.push("release") }; },
    restartAdvice: () => "quit and reopen OpenCodex Desktop",
    apply: async input => {
      events.push(`apply ${input.sha256.slice(0, 8)}`);
      input.verify(TGZ);
      const outcome = s.outcome ?? "installed";
      if (typeof outcome === "object") return outcome;
      return { kind: "installed", installer: null, backup: "/Applications/.stage/new/OpenCodex.app", rebootRequired: false,
        finalize: keep => events.push(`finalize keep=${keep}`) };
    },
  };
  const deps: HeadlessDeps = {
    install: INSTALL,
    currentVersion: s.installed ?? "2.100.17",
    fixturePublicKey: key.pubkey,
    applier,
    fetch: async (url, maxBytes) => {
      events.push(`fetch ${url.split("/").pop()} ${maxBytes}`);
      if (url === DESKTOP_UPDATE_FEED_URL) return new TextEncoder().encode(JSON.stringify({ version: "2.100.18", platforms: { "darwin-aarch64": { url: URL, signature: key.signBytes(TGZ) } } }));
      if (url === URL) return TGZ;
      if (url === `${URL}.sha256`) return new TextEncoder().encode(`${s.sha256 ?? createHash("sha256").update(TGZ).digest("hex")}  ${ASSET}\n`);
      throw new Error(`unexpected ${url}`);
    },
    runtime: {
      findLive: async () => (answers.length > 1 ? answers.shift()! : answers[0] ?? null),
      runtimeImage: () => INSTALL.ocx,
      requestRestart: async (target, version) => { events.push(`restart ${target.pid} ${version}`); return { accepted: true }; },
      desktopSupervisor: () => null,
      drainRuntime: async () => ({ ok: true }),
      restartService: async () => ({ ok: true }),
      now: () => clock,
      wait: async ms => { clock += ms; },
      capture: async (target, installedExe) => {
        events.push(`capture ${target.pid} ${installedExe === INSTALL.ocx}`);
        return s.capture === null ? null : { pid: target.pid, port: target.port, imageMatches: true, image: INSTALL.ocx, supervisor: null, identity: "t", ...s.capture };
      },
      revalidate: () => { events.push("revalidate"); return s.revalidate ?? true; },
    },
    log: () => {},
  };
  return { deps, events };
}

describe("headless result contract", () => {
  test("an update reports platform, kind, the verified artifact and capability, and binds the runtime before installing", async () => {
    const h = harness();
    const result = await runHeadlessDesktopUpdate({ check: false }, h.deps);
    expect(result).toEqual({
      schema: "ocx.desktop.headless-update/1", outcome: "updated", exitCode: 0, platform: "macos", installKind: "app-bundle",
      installedVersion: "2.100.17", targetVersion: "2.100.18", artifact: { name: ASSET, sha256: createHash("sha256").update(TGZ).digest("hex") },
      capability: { supported: true, elevation: "not-required", reason: null }, pendingRecovery: [],
      runtime: { pid: 8, port: 10100, version: "2.100.18" }, installer: null, backup: null, reason: null,
      message: "OpenCodex Desktop 2.100.18 is installed and the proxy on port 10100 serves 2.100.18.",
    });
    const order = h.events.map(event => event.split(" ")[0]);
    expect(order).toEqual(["lease", "recover", "fetch", "capture", "fetch", "fetch", "apply", "revalidate", "restart", "finalize", "release"]);
    expect(h.events).toContain("finalize keep=false");
  });

  test("a payload that does not match its published SHA-256 is never applied", async () => {
    const h = harness({ sha256: "0".repeat(64) });
    expect(await runHeadlessDesktopUpdate({ check: false }, h.deps)).toMatchObject({ outcome: "refused", exitCode: 1, reason: "sha256_mismatch", artifact: null });
    expect(h.events.some(event => event.startsWith("apply"))).toBe(false);
  });

  test("missing rights refuse with 77 before downloading; --check only reports them", async () => {
    const capability: Capability = { supported: true, elevation: "unavailable", reason: "installing the Debian package needs root" };
    const apply = harness({ capability });
    expect(await runHeadlessDesktopUpdate({ check: false }, apply.deps)).toMatchObject({ outcome: "elevation-required", exitCode: HEADLESS_EXIT.elevationRequired, capability });
    expect(apply.events).toEqual(["lease", "recover", "fetch latest.json 262144", "release"]);
    const check = harness({ capability });
    const checked = await runHeadlessDesktopUpdate({ check: true }, check.deps);
    expect(checked).toMatchObject({ outcome: "available", exitCode: 0, capability });
    expect(checked.message).toContain("needs root");
  });

  test("--check never takes the lease or recovers; it reports what is pending", async () => {
    const pending = [{ stage: "/Applications/.ocx-desktop-update-x", state: "swapped", detail: "d" }];
    const h = harness({ pending });
    expect(await runHeadlessDesktopUpdate({ check: true }, h.deps)).toMatchObject({ outcome: "available", pendingRecovery: pending });
    expect(h.events.some(event => event === "lease" || event === "recover")).toBe(false);
  });

  test("another operation on the installation is busy; an unresolved interrupted update stops the run", async () => {
    const busy = harness({ lease: false });
    expect(await runHeadlessDesktopUpdate({ check: false }, busy.deps)).toMatchObject({ outcome: "busy", exitCode: 1 });
    expect(busy.events).not.toContain("recover");
    const stuck = harness({ recovered: [{ stage: "/Applications/.ocx-desktop-update-y", state: "swapped", detail: "neither bundle matches" }] });
    expect(await runHeadlessDesktopUpdate({ check: false }, stuck.deps)).toMatchObject({ outcome: "recovery-required", exitCode: 3 });
    expect(stuck.events.filter(event => event.startsWith("fetch"))).toHaveLength(0);
    expect(stuck.events.at(-1)).toBe("release");
    const blind = harness({ recovered: [{ stage: "/Applications", state: "uninspectable", detail: "EACCES" }] });
    expect(await runHeadlessDesktopUpdate({ check: false }, blind.deps)).toMatchObject({ outcome: "recovery-required", exitCode: 3 });
    expect(blind.events.some(event => event.startsWith("fetch"))).toBe(false);
    const unknown = harness({ recovered: [{ stage: "/Applications/.ocx-desktop-update-z", state: "unrecognized", detail: "left untouched" }] });
    expect(await runHeadlessDesktopUpdate({ check: false }, unknown.deps)).toMatchObject({ outcome: "updated" });
  });

  test("an interrupted swap is recovered even when the running CLI already matches the feed", async () => {
    const h = harness({ installed: "2.100.18", restored: [APP] });
    expect(await runHeadlessDesktopUpdate({ check: false }, h.deps)).toMatchObject({ outcome: "rolled-back", exitCode: 1, reason: "interrupted_update_undone" });
    expect(h.events).toEqual(["lease", "recover", "release"]);
  });

  test("an applier stop is reported with the backup it names", async () => {
    const stopped = { kind: "stopped", outcome: "recovery-required", exitCode: 3, reason: "rollback_failed", message: "m", installer: null, backup: "/b" } as const;
    expect(await runHeadlessDesktopUpdate({ check: false }, harness({ outcome: stopped }).deps)).toMatchObject({ outcome: "recovery-required", exitCode: 3, backup: "/b" });
  });
});

describe("runtime handoff after a POSIX install", () => {
  test("an image that was not the installed ocx before the swap is never restarted", async () => {
    const h = harness({ capture: { imageMatches: false, image: "/usr/local/bin/ocx" }, runtime: [live(7, "2.100.17")] });
    const result = await runHeadlessDesktopUpdate({ check: false }, h.deps);
    expect(result).toMatchObject({ outcome: "old-runtime-serving", exitCode: 2, reason: "foreign-image", backup: "/Applications/.stage/new/OpenCodex.app" });
    expect(h.events.some(event => event.startsWith("restart"))).toBe(false);
    expect(h.events).toContain("finalize keep=true");
  });

  test("a runtime that changed during the install, or could not be bound, is left alone", async () => {
    const changed = harness({ revalidate: false, runtime: [live(7, "2.100.17")] });
    expect(await runHeadlessDesktopUpdate({ check: false }, changed.deps)).toMatchObject({ outcome: "old-runtime-serving", reason: "runtime-changed" });
    expect(changed.events.some(event => event.startsWith("restart"))).toBe(false);
    const replaced = harness({ runtime: [live(7, "2.100.17"), live(9, "2.100.17")] });
    expect(await runHeadlessDesktopUpdate({ check: false }, replaced.deps)).toMatchObject({ outcome: "old-runtime-serving", reason: "runtime-changed" });
    const unbound = harness({ capture: null, runtime: [live(7, "2.100.17")] });
    const result = await runHeadlessDesktopUpdate({ check: false }, unbound.deps);
    expect(result.outcome).toBe("old-runtime-serving");
    expect(unbound.events.some(event => event.startsWith("restart"))).toBe(false);
  });

  test("where the handoff is not proven the runtime is reported with the owner's command, never restarted", async () => {
    const h = harness({ handoff: "report", runtime: [live(7, "2.100.17")] });
    const result = await runHeadlessDesktopUpdate({ check: false }, h.deps);
    expect(result).toMatchObject({ outcome: "installed-restart-required", exitCode: 2, runtime: { pid: 7, version: "2.100.17" } });
    expect(result.message).toContain("quit and reopen OpenCodex Desktop");
    expect(h.events.some(event => event.startsWith("restart") || event.startsWith("capture"))).toBe(false);
    const stale = harness({ handoff: "report", installed: "2.100.18", runtime: [live(7, "2.100.17")] });
    expect(await runHeadlessDesktopUpdate({ check: false }, stale.deps)).toMatchObject({ outcome: "old-runtime-serving", exitCode: 2 });
    expect(stale.events.some(event => event.startsWith("restart"))).toBe(false);
    const none = harness({ handoff: "report", runtime: [null] });
    expect(await runHeadlessDesktopUpdate({ check: false }, none.deps)).toMatchObject({ outcome: "installed-stopped", exitCode: 0 });
  });
});

// Fleet 2026-12-10: after the bundle was swapped, every later `ocx update --desktop` exited 2 while the old
// runtime (re-parented to launchd) kept port 10100. Nothing newer is published then, so the earlier install's
// runtime must be bound now and replaced through its owner, not reported forever.
describe("an earlier install's old runtime on POSIX", () => {
  test("is bound before the restart and replaced through its owner", async () => {
    const h = harness({ installed: "2.100.18", runtime: [live(7, "2.100.17"), live(7, "2.100.17"), live(8, "2.100.18")] });
    const result = await runHeadlessDesktopUpdate({ check: false }, h.deps);
    expect(result).toMatchObject({ outcome: "runtime-replaced", exitCode: 0, targetVersion: "2.100.18", runtime: { pid: 8, version: "2.100.18" } });
    expect(h.events).toEqual(["lease", "recover", "fetch latest.json 262144", "capture 7 true", "revalidate", "restart 7 2.100.18", "release"]);
  });

  test("--check only reports it and binds nothing", async () => {
    const h = harness({ installed: "2.100.18", runtime: [live(7, "2.100.17")] });
    expect(await runHeadlessDesktopUpdate({ check: true }, h.deps)).toMatchObject({ outcome: "old-runtime-serving", exitCode: 2 });
    expect(h.events.some(event => event.startsWith("capture") || event.startsWith("restart"))).toBe(false);
  });

  test("an image that is not the installed ocx, or a runtime that cannot be bound, is never restarted", async () => {
    const foreign = harness({ installed: "2.100.18", capture: { imageMatches: false, image: "/usr/local/bin/ocx" }, runtime: [live(7, "2.100.17")] });
    expect(await runHeadlessDesktopUpdate({ check: false }, foreign.deps)).toMatchObject({ outcome: "old-runtime-serving", exitCode: 2, reason: "foreign-image" });
    expect(foreign.events.some(event => event.startsWith("restart"))).toBe(false);
    const unbound = harness({ installed: "2.100.18", capture: null, runtime: [live(7, "2.100.17")] });
    expect(await runHeadlessDesktopUpdate({ check: false }, unbound.deps)).toMatchObject({ outcome: "old-runtime-serving", exitCode: 2, reason: "unattested" });
    expect(unbound.events.some(event => event.startsWith("restart"))).toBe(false);
    const changed = harness({ installed: "2.100.18", revalidate: false, runtime: [live(7, "2.100.17")] });
    expect(await runHeadlessDesktopUpdate({ check: false }, changed.deps)).toMatchObject({ outcome: "old-runtime-serving", reason: "runtime-changed" });
    expect(changed.events.some(event => event.startsWith("restart"))).toBe(false);
  });
});

// #9395: a Home updating a linked Child pins the published version to its own.
describe("--version pins the published version", () => {
  test("a different published version is refused before any artifact is fetched, on check and on apply", async () => {
    const apply = harness();
    expect(await runHeadlessDesktopUpdate({ check: false, expectedVersion: "2.100.19" }, apply.deps)).toMatchObject({
      outcome: "refused", exitCode: HEADLESS_EXIT.unchanged, reason: "version_mismatch", targetVersion: "2.100.18", artifact: null });
    expect(apply.events).toEqual(["lease", "recover", "fetch latest.json 262144", "release"]);
    const check = harness();
    expect(await runHeadlessDesktopUpdate({ check: true, expectedVersion: "2.100.16" }, check.deps)).toMatchObject({
      outcome: "refused", exitCode: HEADLESS_EXIT.unchanged, reason: "version_mismatch", targetVersion: "2.100.18" });
    expect(check.events).toEqual(["fetch latest.json 262144"]);
  });

  test("the pinned version itself installs as without the pin", async () => {
    const h = harness();
    expect(await runHeadlessDesktopUpdate({ check: false, expectedVersion: "2.100.18" }, h.deps)).toMatchObject({
      outcome: "updated", exitCode: 0, targetVersion: "2.100.18", runtime: { version: "2.100.18" } });
    expect(h.events.some(event => event.startsWith("apply"))).toBe(true);
  });

  test("an install already at the pinned version is up to date (or names its stale runtime) even when the feed is newer", async () => {
    const current = harness({ installed: "2.100.17", runtime: [live(7, "2.100.17")] });
    expect(await runHeadlessDesktopUpdate({ check: false, expectedVersion: "2.100.17" }, current.deps)).toMatchObject({
      outcome: "up-to-date", exitCode: 0, installedVersion: "2.100.17", targetVersion: "2.100.17", artifact: null });
    expect(current.events.some(event => event.startsWith("apply") || event.includes(ASSET))).toBe(false);
    const checked = harness({ installed: "2.100.17", runtime: [live(7, "2.100.17")] });
    expect(await runHeadlessDesktopUpdate({ check: true, expectedVersion: "2.100.17" }, checked.deps)).toMatchObject({ outcome: "up-to-date", targetVersion: "2.100.17" });
    const stale = harness({ installed: "2.100.17", runtime: [live(7, "2.100.16")] });
    expect(await runHeadlessDesktopUpdate({ check: true, expectedVersion: "2.100.17" }, stale.deps)).toMatchObject({
      outcome: "old-runtime-serving", exitCode: HEADLESS_EXIT.runtimeStale, targetVersion: "2.100.17", runtime: { version: "2.100.16" } });
    const unpinned = harness({ installed: "2.100.17", runtime: [live(7, "2.100.16")] });
    expect(await runHeadlessDesktopUpdate({ check: true }, unpinned.deps)).toMatchObject({
      outcome: "available", exitCode: HEADLESS_EXIT.ok, targetVersion: "2.100.18", runtime: { version: "2.100.16" } });
  });

  test("--version takes exactly one strict version", () => {
    expect(parseHeadlessArgs(["--desktop", "--check", "--json", "--version", "2.100.18"])).toEqual({ ok: true, check: true, json: true, version: "2.100.18" });
    expect(parseHeadlessArgs(["--version", "2.100.18-preview.1", "--desktop"])).toEqual({ ok: true, check: false, json: false, version: "2.100.18-preview.1" });
    for (const args of [["--desktop", "--version"], ["--desktop", "--version", "v2.100.18"], ["--desktop", "--version", "--json"],
      ["--desktop", "--version", "2.100.18", "--version", "2.100.18"], ["--desktop", "--version", "2.100"]]) {
      expect(parseHeadlessArgs(args)).toEqual({ ok: false });
    }
  });
});
