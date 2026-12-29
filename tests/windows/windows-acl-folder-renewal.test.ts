/**
 * A private folder is hardened once, not once per file written into it (src/lib/windows-secret-acl.ts).
 *
 * The permission steps keep entries for SYSTEM and Administrators that were set explicitly, as folders made by
 * an elevated account often have. The check for an existing private folder refuses those, and every file that
 * comes or goes moves the folder's time, so each write used to run three icacls processes on the home again.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  hardenElevatedStageDir, hardenSecretDir, hardenSecretDirAsync, resetHardenedStateForTests,
  setAsyncIcaclsRunnerForTests, setIcaclsRunnerForTests, setPlatformForTests, setStatForTests, setWindowsPermissionReaderForTests,
  type IcaclsResult,
} from "../../src/lib/windows-secret-acl";
import { setWindowsOwnerAclRunnerForTests } from "../../src/lib/windows-owner-acl";
import type { WindowsPermissionEntry, WindowsPermissionRead } from "../../src/lib/windows-file-permissions";
import {
  resetWindowsPrincipalForTests, setAsyncWindowsPrincipalRunnerForTests, setWindowsPrincipalRunnerForTests,
} from "../../src/lib/windows-user-principal";

const USER = "S-1-5-21-9-9-9-1001";
const OK: IcaclsResult = { success: true, exitCode: 0, timedOut: false, stdout: "" };
const full = (sid: string): WindowsPermissionEntry => ({ type: 0, flags: 3, mask: 0x1f01ff, sid });
const folder = (...sids: string[]): WindowsPermissionRead =>
  ({ ownerSid: USER, protected: true, list: "present", entries: [USER, ...sids].map(full) });
const WITH_ADMIN_ENTRIES = folder("S-1-5-18", "S-1-5-32-544");

let root = "";
let steps = 0;
let permissions: WindowsPermissionRead = WITH_ADMIN_ENTRIES;
let stat = { dev: 1n, ino: 2n, ctimeNs: 1n };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ocx-acl-folder-"));
  steps = 0;
  permissions = WITH_ADMIN_ENTRIES;
  stat = { dev: 1n, ino: 2n, ctimeNs: 1n };
  setPlatformForTests("win32");
  resetHardenedStateForTests();
  setWindowsPrincipalRunnerForTests(() => ({ ...OK, stdout: USER + "\nEXAMPLE\\Owner\n" }));
  setAsyncWindowsPrincipalRunnerForTests(async () => ({ ...OK, stdout: USER + "\nEXAMPLE\\Owner\n" }));
  setIcaclsRunnerForTests(() => { steps++; return OK; });
  setAsyncIcaclsRunnerForTests(async () => { steps++; return OK; });
  setWindowsPermissionReaderForTests(() => permissions);
  setStatForTests(() => stat);
});

afterEach(() => {
  setIcaclsRunnerForTests(null);
  setAsyncIcaclsRunnerForTests(null);
  setWindowsPermissionReaderForTests(null);
  setWindowsOwnerAclRunnerForTests(null);
  setStatForTests(null);
  setPlatformForTests(null);
  setWindowsPrincipalRunnerForTests(null);
  setAsyncWindowsPrincipalRunnerForTests(null);
  resetWindowsPrincipalForTests();
  resetHardenedStateForTests();
  rmSync(root, { recursive: true, force: true });
});

/** What a file created in or removed from the folder does to it. */
const contentChanged = (): void => { stat = { ...stat, ctimeNs: stat.ctimeNs + 1n }; };
const required = { required: true };

for (const [mode, harden] of [
  ["sync", async () => hardenSecretDir(root, required)],
  ["async", () => hardenSecretDirAsync(root, required)],
] as const) {
  test(mode + ": files that come and go do not harden the folder again", async () => {
    await harden();
    // The entries for SYSTEM and Administrators do not pass as already private, so the first call runs the steps.
    expect(steps).toBe(3);
    for (let write = 0; write < 5; write++) { contentChanged(); expect(await harden()).toEqual({ ok: true }); }
    expect(steps).toBe(3);
  });

  test(mode + ": a permission that changed since is repaired", async () => {
    await harden();
    for (const changed of [
      folder("S-1-1-0"),
      { ...(WITH_ADMIN_ENTRIES as object), protected: false } as WindowsPermissionRead,
      { ownerSid: USER, protected: true, list: "present", entries: [full("S-1-5-18")] } as WindowsPermissionRead,
    ]) {
      const before = steps;
      contentChanged();
      permissions = changed;
      const repair = () => { steps++; permissions = WITH_ADMIN_ENTRIES; return OK; };
      setIcaclsRunnerForTests(repair);
      setAsyncIcaclsRunnerForTests(async () => repair());
      expect(await harden()).toEqual({ ok: true });
      expect(steps).toBe(before + 3);
    }
  });

  test(mode + ": another folder at the same path is hardened", async () => {
    await harden();
    stat = { dev: 1n, ino: 3n, ctimeNs: 9n };
    await harden();
    expect(steps).toBe(6);
  });

  test(mode + ": an unreadable permission list does not renew anything", async () => {
    await harden();
    contentChanged();
    let reads = 0;
    setWindowsPermissionReaderForTests(() => ++reads === 1 ? "unknown" : WITH_ADMIN_ENTRIES);
    await harden();
    expect(steps).toBe(6);
  });

  test(mode + ": a change while the permissions are read does not renew anything", async () => {
    for (const change of [contentChanged, () => { stat = { ...stat, ino: stat.ino + 1n }; }]) {
      await harden();
      const before = steps;
      contentChanged();
      let reads = 0;
      setWindowsPermissionReaderForTests(() => { if (++reads === 1) change(); return WITH_ADMIN_ENTRIES; });
      await harden();
      expect(steps).toBe(before + 3);
    }
  });
}

test("a staged payload keeps its full steps", () => {
  const read = { type: 0, flags: 3, mask: 0x1200a9 };
  permissions = { ownerSid: USER, protected: true, list: "present",
    entries: [full(USER), { ...read, sid: "S-1-5-18" }, { ...read, sid: "S-1-5-32-544" }] };
  hardenElevatedStageDir(root, required);
  contentChanged();
  hardenElevatedStageDir(root, required);
  expect(steps).toBe(6);
});

test("a strict runtime folder is verified again and not renewed from the general memo", () => {
  hardenSecretDir(root, required);
  contentChanged();
  let verified = 0;
  setWindowsOwnerAclRunnerForTests(() => { verified++; return { success: false, timedOut: false, stdout: "" }; });
  hardenSecretDir(root, { required: true, verifyExistingRuntimeDirectory: true });
  expect(verified).toBe(1);
  expect(steps).toBe(6);
});
