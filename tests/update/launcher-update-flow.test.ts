import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runLauncherUpdateStartup, updateContention } from "../../src/update/launcher-update-flow.mjs";
import { createLegacyUpdateSession } from "../../src/update/orchestrated-session.mjs";
import { createTempHome, type TempHome } from "../helpers/temp-home";

const savedArgv = [...process.argv];
const savedRecoveryChild = process.env.OCX_UPDATE_RECOVERY_CHILD;
const savedRecoveryParent = process.env.OCX_UPDATE_RECOVERY_PARENT_PID;
let fixture: TempHome | undefined;

afterEach(() => {
  process.argv = [...savedArgv];
  if (savedRecoveryChild === undefined) delete process.env.OCX_UPDATE_RECOVERY_CHILD;
  else process.env.OCX_UPDATE_RECOVERY_CHILD = savedRecoveryChild;
  if (savedRecoveryParent === undefined) delete process.env.OCX_UPDATE_RECOVERY_PARENT_PID;
  else process.env.OCX_UPDATE_RECOVERY_PARENT_PID = savedRecoveryParent;
  fixture?.remove(); fixture = undefined;
});

describe("launcher update startup fence", () => {
  test("allows a first launch to create a missing configuration home", () => {
    fixture = createTempHome("ocx-launcher-flow-");
    const missing = join(fixture.root, "missing-home");
    let probes = 0;
    const result = runLauncherUpdateStartup({
      home: missing, packageDir: fixture.root, argv: ["node", "ocx", "start"], updaterIsRunning: () => false,
      bootProbe: () => { probes++; return { action: "none" }; },
    });
    expect(result).toEqual({ action: "none" });
    expect(probes).toBe(1);
  });

  test("requires the recovery child to be owned by the live update mutex", () => {
    fixture = createTempHome("ocx-launcher-flow-");
    process.env.OCX_UPDATE_RECOVERY_CHILD = "1";
    process.env.OCX_UPDATE_RECOVERY_PARENT_PID = String(process.ppid);
    const result = runLauncherUpdateStartup({
      home: fixture.root, packageDir: fixture.root, updaterIsRunning: () => "update",
      argv: ["node", "ocx", "start"],
      recoveryOwner: () => false, bootProbe: () => ({ action: "none" }),
    });
    expect(result).toEqual({ action: "fenced", reason: "recovery-owner-mismatch" });
  });

  test("does not let a recovery child bypass an unknown activation lock", () => {
    fixture = createTempHome("ocx-launcher-flow-");
    mkdirSync(join(fixture.root, "update"), { recursive: true });
    writeFileSync(join(fixture.root, "update", "journal.lock"), "malformed");
    process.env.OCX_UPDATE_RECOVERY_CHILD = "1";
    process.env.OCX_UPDATE_RECOVERY_PARENT_PID = String(process.ppid);
    const result = runLauncherUpdateStartup({
      home: fixture.root, packageDir: fixture.root, updaterIsRunning: () => "update",
      argv: ["node", "ocx", "start"], recoveryOwner: () => true,
      bootProbe: () => ({ action: "none" }),
    });
    expect(result).toEqual({ action: "fenced", reason: "recovery-owner-mismatch" });
  });

  test("fences an updater that appears after the initial admission check", () => {
    fixture = createTempHome("ocx-launcher-flow-");
    let checks = 0;
    const result = runLauncherUpdateStartup({
      home: fixture.root, packageDir: fixture.root,
      argv: ["node", "ocx", "start"],
      updaterIsRunning: () => checks++ > 0,
      bootProbe: () => ({ action: "none" }),
    });
    expect(result).toEqual({ action: "fenced", reason: "update-in-flight" });
  });

  test("does not skip a later interrupted snapshot after an absent earlier one", () => {
    fixture = createTempHome("ocx-launcher-flow-");
    mkdirSync(join(fixture.root, "backups", "update-a"), { recursive: true });
    mkdirSync(join(fixture.root, "backups", "update-b"), { recursive: true });
    const restored: string[] = [];
    let probes = 0;
    const result = runLauncherUpdateStartup({
      home: fixture.root, packageDir: fixture.root, updaterIsRunning: () => false,
      argv: ["node", "ocx", "start"],
      findInterrupted: () => "backups/update-b",
      inspectRestore: () => ({ state: "interrupted" }),
      restore: ({ snapshot }) => { restored.push(snapshot); return { ok: true }; },
      bootProbe: () => { probes++; return { action: "none" }; },
    });
    expect(restored).toEqual(["backups/update-b"]);
    expect(probes).toBe(1);
    expect(result).toEqual({ action: "none" });
  });

  test("a second update learns how long the first may take, also before its journal exists", () => {
    fixture = createTempHome("ocx-launcher-flow-");
    expect(updateContention(fixture.root)).toBe("");
    const first = createLegacyUpdateSession({ home: fixture.root });
    expect(first.start().ok).toBe(true);
    try {
      expect(createLegacyUpdateSession({ home: fixture.root }).start()).toMatchObject({ ok: false, error: "update-in-flight" });
      const [, seconds] = /^ \(up to (\d+)s remaining\)$/.exec(updateContention(fixture.root)) ?? [];
      expect(Number(seconds)).toBeGreaterThan(800);
      expect(Number(seconds)).toBeLessThanOrEqual(900);
    } finally { first.finishPreflight(); }
    expect(updateContention(fixture.root)).toBe("");
  });
});
