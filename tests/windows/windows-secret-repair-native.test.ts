import { expect, test } from "bun:test";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nativeMainClaimPath, withNativeMainSharedClaim } from "../../src/codex/native-main-claim";
import type { NativeProfileContext } from "../../src/codex/native-profile-store";
import { readWindowsFilePermissions } from "../../src/lib/windows-file-permissions";
import {
  hardenSecretDirAsync,
  hardenSecretPath,
  hardenSecretPathAsync,
  resetHardenedStateForTests,
  setAsyncIcaclsRunnerForTests,
  setIcaclsRunnerForTests,
  setWindowsPermissionReaderForTests,
} from "../../src/lib/windows-secret-acl";
import { judgeWindowsAclStepResult } from "../../src/lib/windows-secret-acl-verify";
import { repairOwnedSecretPath, repairOwnedSecretPathSync } from "../../src/lib/windows-secret-repair";
import { checkPrivateFiles } from "../../src/cli/doctor-private-files";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import {
  ADMINISTRATORS, boundByPermissions, currentSid, expectPermissionState, icacls, listedPermissions, mustIcacls, startWithPermissions, SYSTEM, USERS,
} from "../helpers/windows-permissions";

const windowsX64 = process.platform === "win32" && process.arch === "x64";
function cleanUp(root: string, files: readonly string[]): void {
  setIcaclsRunnerForTests(null);
  setAsyncIcaclsRunnerForTests(null);
  setWindowsPermissionReaderForTests(null);
  resetHardenedStateForTests();
  for (const path of files) icacls([path, "/grant:r", "*" + currentSid() + ":(F)"]);
  removeTreeWithRetry(root);
}

test.skipIf(!windowsX64)("a private file without permissions is repaired by its owner", async () => {
  const root = mkdtempSync(join(tmpdir(), "ocx-secret-repair-native-"));
  const files: string[] = [];
  const bound = boundByPermissions(root);
  const damage = (path: string) => {
    startWithPermissions(path, []);
    expectPermissionState(path, "file", "no-access");
    if (bound) expect(() => readFileSync(path)).toThrow(/EPERM|EACCES/);
  };
  try {
    for (const repair of [repairOwnedSecretPathSync, repairOwnedSecretPath]) {
      const path = join(root, "auth-" + files.length + ".json"); files.push(path);
      const content = JSON.stringify({ token: "made-up-" + files.length }) + "\n";
      writeFileSync(path, content);
      const before = lstatSync(path, { bigint: true });
      damage(path);
      expect(await repair(path)).toBe("repaired");
      expect(readFileSync(path, "utf8")).toBe(content);
      expect(lstatSync(path, { bigint: true }).ino).toBe(before.ino);
      expectPermissionState(path, "file", "private");
    }

    // As on a host without the native read: the real "icacls /save" decides, before and after.
    setWindowsPermissionReaderForTests(() => "unavailable");
    for (const repair of [repairOwnedSecretPathSync, repairOwnedSecretPath]) {
      const path = join(root, "saved-" + files.length + ".json"); files.push(path);
      writeFileSync(path, "made-up");
      startWithPermissions(path, [[currentSid(), "(F)"]]);
      expect(await repair(path, { accessRefused: true })).toBe("not-needed");
      damage(path);
      expect(await repair(path)).toBe("unknown-state");
      expect(await repair(path, { accessRefused: true })).toBe("repaired");
      expect(readFileSync(path, "utf8")).toBe("made-up");
      expectPermissionState(path, "file", "private");
    }
    setWindowsPermissionReaderForTests(null);

    const context = { codexHome: root, homeId: crypto.randomUUID() } as NativeProfileContext;
    const claim = nativeMainClaimPath(context); files.push(claim);
    writeFileSync(claim, "");
    damage(claim);
    await expect(withNativeMainSharedClaim(context, async () => "ran")).resolves.toBe("ran");
    expectPermissionState(claim, "file", "private");
  } finally { cleanUp(root, files); }
}, 60_000);

test.skipIf(!windowsX64)("a file that kept only the entries of the system accounts is repaired, one with another entry is not", async () => {
  const root = mkdtempSync(join(tmpdir(), "ocx-secret-default-native-"));
  const files: string[] = [];
  try {
    for (const reader of [null, () => "unavailable" as const]) {
      setWindowsPermissionReaderForTests(reader);
      for (const repair of [repairOwnedSecretPathSync, repairOwnedSecretPath]) {
        const path = join(root, "auth-" + files.length + ".json"); files.push(path);
        writeFileSync(path, "made-up");
        // A process with administrator rights can still open this file, any other one is refused.
        startWithPermissions(path, [[SYSTEM, "(F)"], [ADMINISTRATORS, "(F)"]]);
        const damaged = listedPermissions(path);
        // Without the native read the owner is unknown, and an elevated process could change another account's file.
        expect(await repair(path, { accessRefused: true })).toBe(reader ? "unknown-state" : "repaired");
        const read = readWindowsFilePermissions(path);
        if (reader) expect(listedPermissions(path)).toBe(damaged);
        else if (judgeWindowsAclStepResult(read, false, currentSid()) !== "private") throw new Error("not usable after the repair: " + listedPermissions(path));

        startWithPermissions(path, [[SYSTEM, "(F)"], [USERS, "(R)"]]);
        const before = listedPermissions(path);
        expect(await repair(path, { accessRefused: true })).toBe("not-needed");
        expect(listedPermissions(path)).toBe(before);
      }
    }
  } finally { cleanUp(root, files); }
}, 60_000);

test.skipIf(!windowsX64)("a new file in a folder that passes nothing on is repaired when it loses the user's entry", async () => {
  const root = mkdtempSync(join(tmpdir(), "ocx-secret-closed-native-"));
  const sid = currentSid();
  const files: string[] = [];
  try {
    const folder = join(root, "home"); mkdirSync(folder);
    startWithPermissions(folder, [[sid, "(F)"]]);
    for (const repair of [repairOwnedSecretPathSync, repairOwnedSecretPath]) {
      // The entries Windows itself chooses here differ by account. All of them count as default ones.
      const path = join(folder, "auth-" + files.length + ".json"); files.push(path);
      writeFileSync(path, "made-up");
      mustIcacls(path, "/grant:r", "*" + sid + ":(F)");
      mustIcacls(path, "/inheritance:r");
      mustIcacls(path, "/remove:g", "*" + sid);
      const damaged = listedPermissions(path);
      const outcome = await repair(path, { accessRefused: true });
      if (outcome !== "repaired") throw new Error("got " + outcome + " for " + damaged);
      writeFileSync(path, "written again");
      if (judgeWindowsAclStepResult(readWindowsFilePermissions(path), false, sid) !== "private") throw new Error("not usable after the repair: " + listedPermissions(path));
    }
  } finally { cleanUp(root, files); }
}, 60_000);

test.skipIf(!windowsX64)("doctor mentions a file that cannot be written and ignores the read-only attribute", () => {
  const root = mkdtempSync(join(tmpdir(), "ocx-secret-doctor-native-"));
  const sid = currentSid();
  const home = join(root, "home"), codexHome = join(root, "codex"), path = join(home, "config.json");
  const check = () => checkPrivateFiles(home, codexHome);
  const healthy = { lines: ["  ok  Every private file can be opened."], failed: false };
  try {
    mkdirSync(home); mkdirSync(codexHome); writeFileSync(path, "{}");
    startWithPermissions(path, [[sid, "(F)"]]);
    expect(check()).toEqual(healthy);
    chmodSync(path, 0o444);
    expect(check()).toEqual(healthy);
    chmodSync(path, 0o666);
    startWithPermissions(path, [[sid, "(R)"]]);
    const before = listedPermissions(path);
    // The list decides, so an elevated doctor says the same.
    expect(check()).toEqual({ lines: ["  !!  config.json (OpenCodex home) can be read but not written. OpenCodex left its permissions alone."], failed: false });
    expect(listedPermissions(path)).toBe(before);

    for (const entries of [[], [[SYSTEM, "(F)"], [ADMINISTRATORS, "(F)"]]] as const) {
      startWithPermissions(path, entries);
      expect(check()).toEqual({ lines: ["  ok  config.json (OpenCodex home) had lost its permissions and was repaired. Its content is unchanged."], failed: false });
      if (judgeWindowsAclStepResult(readWindowsFilePermissions(path), false, sid) !== "private") throw new Error("not usable after the repair: " + listedPermissions(path));
      expect(readFileSync(path, "utf8")).toBe("{}");
      expect(check()).toEqual(healthy);
    }
  } finally { cleanUp(root, [path]); }
}, 60_000);

test.skipIf(!windowsX64)("a permission step on real files is ordered, checked and repeated", async () => {
  const root = mkdtempSync(join(tmpdir(), "ocx-secret-order-native-"));
  const sid = currentSid();
  const files: string[] = [];
  try {
    resetHardenedStateForTests();
    setWindowsPermissionReaderForTests(path => readWindowsFilePermissions(path));

    // Forced by order: right after the step that cuts the file off from its folder, the file's own
    // entry is removed once, as a second writer would. All commands still report success.
    const path = join(root, "auth.json"); files.push(path);
    writeFileSync(path, "made-up");
    startWithPermissions(path, [[sid, "(F)"], [USERS, "(R)"]]);
    let disturbed = 0;
    setIcaclsRunnerForTests(args => {
      const result = icacls(args);
      if (args.includes("/inheritance:r") && disturbed++ === 0) icacls([path, "/remove:g", "*" + sid]);
      return result;
    });
    expect(hardenSecretPath(path, { required: true })).toEqual({ ok: true });
    expect(disturbed).toBe(2);
    expectPermissionState(path, "file", "private");
    expect(readFileSync(path, "utf8")).toBe("made-up");

    // Forced by order: the folder's last command waits for a command of the file. With ordered
    // steps none can come before the folder is done, so the wait has to run out.
    const folder = join(root, "home"); mkdirSync(folder);
    startWithPermissions(folder, [[sid, "(OI)(CI)(F)"], [USERS, "(OI)(CI)(R)"]]);
    const inside = join(folder, "config.json"); files.push(inside);
    writeFileSync(inside, "{}");
    const seen: string[] = [];
    let fileStarted!: () => void;
    const fileCommand = new Promise<void>(resolve => { fileStarted = resolve; });
    setAsyncIcaclsRunnerForTests(async args => {
      const own = args[0] === inside;
      if (own) fileStarted();
      else if (args.includes("/remove:g")) await Promise.race([fileCommand, Bun.sleep(1_000)]);
      seen.push(own ? "file" : "folder");
      return icacls(args);
    });
    const results = await Promise.all([hardenSecretDirAsync(folder, { required: true }), hardenSecretPathAsync(inside, { required: true })]);
    expect(results).toEqual([{ ok: true }, { ok: true }]);
    expect(seen).toEqual(["folder", "folder", "folder", "file", "file", "file"]);
    expectPermissionState(folder, "folder", "private");
    expectPermissionState(inside, "file", "private");
  } finally { cleanUp(root, files); }
}, 60_000);
