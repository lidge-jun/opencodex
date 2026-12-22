import { expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nativeMainClaimPath, withNativeMainSharedClaim } from "../../src/codex/native-main-claim";
import type { NativeProfileContext } from "../../src/codex/native-profile-store";
import { resolveWindowsCurrentSid } from "../../src/codex/windows-current-sid";
import { judgeWindowsFilePermissions, readWindowsFilePermissions } from "../../src/lib/windows-file-permissions";
import {
  hardenSecretDirAsync,
  hardenSecretPath,
  hardenSecretPathAsync,
  resetHardenedStateForTests,
  setAsyncIcaclsRunnerForTests,
  setIcaclsRunnerForTests,
  setWindowsPermissionReaderForTests,
  type IcaclsResult,
} from "../../src/lib/windows-secret-acl";
import { repairOwnedSecretPath, repairOwnedSecretPathSync } from "../../src/lib/windows-secret-repair";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const windowsX64 = process.platform === "win32" && process.arch === "x64";

test.skipIf(!windowsX64)("a private file without permissions is repaired by its owner", async () => {
  const root = mkdtempSync(join(tmpdir(), "ocx-secret-repair-native-"));
  const sid = resolveWindowsCurrentSid(() => { throw new Error("native SID unavailable"); });
  const icacls = (...args: string[]) => execFileSync("icacls.exe", args, { stdio: "pipe" });
  const state = (path: string) => judgeWindowsFilePermissions(readWindowsFilePermissions(path), sid, "file");
  // The same order every time: own entry, inheritance off, own entry removed. Nothing is left.
  const removeAllEntries = (path: string) => {
    icacls(path, "/grant:r", "*" + sid + ":(F)");
    icacls(path, "/inheritance:r");
    icacls(path, "/remove:g", "*" + sid);
    expect(state(path)).toEqual({ state: "no-access", ownerIsUser: true });
    expect(() => readFileSync(path)).toThrow(/EPERM|EACCES/);
  };
  const files: string[] = [];
  try {
    for (const repair of [repairOwnedSecretPathSync, repairOwnedSecretPath]) {
      const path = join(root, "auth-" + files.length + ".json"); files.push(path);
      const content = JSON.stringify({ token: "made-up-" + files.length }) + "\n";
      writeFileSync(path, content);
      const before = lstatSync(path, { bigint: true });
      removeAllEntries(path);
      expect(await repair(path)).toBe("repaired");
      expect(readFileSync(path, "utf8")).toBe(content);
      expect(lstatSync(path, { bigint: true }).ino).toBe(before.ino);
      expect(state(path).state).toBe("private");
    }

    // As on a host without the native read: the real "icacls /save" decides, before and after.
    setWindowsPermissionReaderForTests(() => "unavailable");
    for (const repair of [repairOwnedSecretPathSync, repairOwnedSecretPath]) {
      const path = join(root, "saved-" + files.length + ".json"); files.push(path);
      writeFileSync(path, "made-up");
      expect(await repair(path, { accessRefused: true })).toBe("not-needed");
      removeAllEntries(path);
      expect(await repair(path)).toBe("unknown-state");
      expect(await repair(path, { accessRefused: true })).toBe("repaired");
      expect(readFileSync(path, "utf8")).toBe("made-up");
      expect(state(path).state).toBe("private");
    }
    setWindowsPermissionReaderForTests(null);

    const context = { codexHome: root, homeId: crypto.randomUUID() } as NativeProfileContext;
    const claim = nativeMainClaimPath(context); files.push(claim);
    writeFileSync(claim, "");
    removeAllEntries(claim);
    await expect(withNativeMainSharedClaim(context, async () => "ran")).resolves.toBe("ran");
    expect(state(claim).state).toBe("private");
  } finally {
    setWindowsPermissionReaderForTests(null);
    for (const path of files) { try { icacls(path, "/grant:r", "*" + sid + ":(F)"); } catch { /* cleanup continues */ } }
    removeTreeWithRetry(root);
  }
}, 60_000);

test.skipIf(!windowsX64)("a permission step on real files is ordered, checked and repeated", async () => {
  const root = mkdtempSync(join(tmpdir(), "ocx-secret-order-native-"));
  const sid = resolveWindowsCurrentSid(() => { throw new Error("native SID unavailable"); });
  const icacls = (args: string[]): IcaclsResult => {
    const run = spawnSync("icacls.exe", args, { encoding: "utf8" });
    return { success: run.status === 0, exitCode: run.status, timedOut: false, stdout: run.stdout };
  };
  const state = (path: string, kind: "file" | "folder") => judgeWindowsFilePermissions(readWindowsFilePermissions(path), sid, kind).state;
  const files: string[] = [];
  try {
    resetHardenedStateForTests();
    setWindowsPermissionReaderForTests(path => readWindowsFilePermissions(path));

    // Forced by order: right after the step that cuts the file off from its folder, the file's own
    // entry is removed once, as a second writer would. All commands still report success.
    const path = join(root, "auth.json"); files.push(path);
    writeFileSync(path, "made-up");
    let disturbed = 0;
    setIcaclsRunnerForTests(args => {
      const result = icacls(args);
      if (args.includes("/inheritance:r") && disturbed++ === 0) icacls([path, "/remove:g", "*" + sid]);
      return result;
    });
    expect(hardenSecretPath(path, { required: true })).toEqual({ ok: true });
    expect(disturbed).toBe(2);
    expect(state(path, "file")).toBe("private");
    expect(readFileSync(path, "utf8")).toBe("made-up");

    // Forced by order: the folder's last command waits for a command of the file. With ordered
    // steps none can come before the folder is done, so the wait has to run out.
    const folder = join(root, "home"); mkdirSync(folder);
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
    expect(state(folder, "folder")).toBe("private");
    expect(state(inside, "file")).toBe("private");
  } finally {
    setIcaclsRunnerForTests(null);
    setAsyncIcaclsRunnerForTests(null);
    setWindowsPermissionReaderForTests(null);
    resetHardenedStateForTests();
    for (const path of files) icacls([path, "/grant:r", "*" + sid + ":(F)"]);
    removeTreeWithRetry(root);
  }
}, 60_000);
