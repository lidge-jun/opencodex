import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { nativeMainClaimPath, withNativeMainSharedClaim } from "../../src/codex/native-main-claim";
import { NATIVE_MAIN_OWNER_DB, retainNativeMainOwner } from "../../src/codex/native-main-owner";
import type { NativeProfileContext } from "../../src/codex/native-profile-store";
import {
  hardenSecretPath,
  resetHardenedStateForTests,
  setAsyncIcaclsRunnerForTests,
  setIcaclsRunnerForTests,
  setPlatformForTests,
  setWindowsPermissionReaderForTests,
  type IcaclsResult,
} from "../../src/lib/windows-secret-acl";
import { openWithSecretRepair, openWithSecretRepairSync, repairOwnedSecretPath, repairOwnedSecretPathSync } from "../../src/lib/windows-secret-repair";
import { codexInstallationIdForAccount } from "../../src/codex/installation-id";
import { hardenReusedServiceApiToken } from "../../src/lib/service-secrets";
import { withWindowsServiceMutationLock } from "../../src/lib/windows-service-mutation-lock";
import { writeServiceApiTokenFile } from "../../src/service/guards";
import { checkPrivateFiles } from "../../src/cli/doctor-private-files";
import { doctorFailed, runDoctor } from "../../src/cli/doctor-command";
import { listOwnedConfigPaths, recordOwnedConfigPath } from "../../src/lib/config-ownership";
import { setAlwaysElevatedWindowsUserForTests, setWindowsElevationProbeForTests } from "../../src/lib/windows-elevation";
import { windowsListRefusesUser, type WindowsPermissionRead } from "../../src/lib/windows-file-permissions";
import {
  resetWindowsPrincipalForTests,
  setAsyncWindowsPrincipalRunnerForTests,
  setWindowsPrincipalRunnerForTests,
} from "../../src/lib/windows-user-principal";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const USER = "S-1-5-21-9-9-9-1001";
const ADMINISTRATORS = "S-1-5-32-544";
const OK: IcaclsResult = { success: true, exitCode: 0, timedOut: false, stdout: "" };
const principal = { ...OK, stdout: USER + "\nEXAMPLE\\Owner\n" };

// Mode 0 stands in for an empty permission list: every open is refused, and the owner may still
// change it. The grant command below restores access. Root is never refused.
const refusable = process.platform !== "win32" && process.getuid!() !== 0;

let root = "";
let commands: string[][] = [];
let ownerSid = USER;
let onGrant: (path: string) => void;
/** Entries a file keeps when the one of its user is lost. */
let leftover: { type: number; flags: number; mask: number; sid: string }[] = [];

function read(path: string): WindowsPermissionRead {
  const stat = statSync(path);
  const entry = { type: 0, flags: stat.isDirectory() ? 3 : 0, mask: 0x1f01ff, sid: USER };
  return { ownerSid, protected: true, list: "present", entries: (stat.mode & 0o777) === 0 ? leftover : [...leftover, entry] };
}
const sddl = (path: string) => (statSync(path).mode & 0o777) === 0 ? "D:PAI" : "D:PAI(A;;FA;;;" + USER + ")";
/** What icacls writes for /save: the name and the list, as UTF-16. */
const save = (args: string[], list: string) => writeFileSync(args[2]!, "\uFEFFname\r\n" + list + "\r\n", "utf16le");
function icacls(args: string[]): IcaclsResult {
  if (args[1] === "/save") { save(args, sddl(args[0]!)); return OK; }
  commands.push(args);
  if (args.includes("/grant:r") && !statSync(args[0]!).isDirectory()) onGrant(args[0]!);
  return OK;
}
function damagedFile(name: string, content = ""): string {
  const path = join(root, name);
  writeFileSync(path, content);
  chmodSync(path, 0);
  return path;
}
const grants = () => commands.filter(args => args.includes("/grant:r")).length;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ocx-secret-repair-"));
  commands = [];
  ownerSid = USER;
  leftover = [];
  onGrant = path => chmodSync(path, 0o600);
  setPlatformForTests("win32");
  // The answers must not come from the account that runs the tests.
  setWindowsElevationProbeForTests(() => null);
  setAlwaysElevatedWindowsUserForTests(false);
  resetHardenedStateForTests();
  setWindowsPrincipalRunnerForTests(() => principal);
  setAsyncWindowsPrincipalRunnerForTests(async () => principal);
  setWindowsPermissionReaderForTests(read);
  setIcaclsRunnerForTests(icacls);
  setAsyncIcaclsRunnerForTests(async args => { await Promise.resolve(); return icacls(args); });
});

afterEach(() => {
  setWindowsElevationProbeForTests(null);
  setAlwaysElevatedWindowsUserForTests(null);
  setIcaclsRunnerForTests(null);
  setAsyncIcaclsRunnerForTests(null);
  setWindowsPermissionReaderForTests(null);
  setWindowsPrincipalRunnerForTests(null);
  setAsyncWindowsPrincipalRunnerForTests(null);
  resetWindowsPrincipalForTests();
  resetHardenedStateForTests();
  setPlatformForTests(null);
  removeTreeWithRetry(root);
});

describe.skipIf(!refusable)("repair of a private file without permissions", () => {
  test.each([false, true])("restores access and keeps content and identity (async %s)", async asynchronous => {
    const path = damagedFile("auth.json", "{\"token\":\"made-up\"}\n");
    const before = lstatSync(path, { bigint: true });
    expect(() => readFileSync(path)).toThrow(/EACCES/);
    expect(asynchronous ? await repairOwnedSecretPath(path) : repairOwnedSecretPathSync(path)).toBe("repaired");
    expect(readFileSync(path, "utf8")).toBe("{\"token\":\"made-up\"}\n");
    expect(lstatSync(path, { bigint: true }).ino).toBe(before.ino);
    expect(grants()).toBe(1);
  });

  test("leaves everything else alone and runs no command", async () => {
    const refused = async (path: string, outcome: string) => {
      expect(repairOwnedSecretPathSync(path)).toBe(outcome as never);
      expect(await repairOwnedSecretPath(path)).toBe(outcome as never);
    };
    const target = damagedFile("target.json");
    const link = join(root, "link.json"); symlinkSync(target, link);
    await refused(link, "not-regular");
    await refused(root, "not-regular");
    await refused(join(root, "gone.json"), "missing");

    const named = damagedFile("named.json"); linkSync(named, join(root, "second-name.json"));
    await refused(named, "not-regular");

    const readable = damagedFile("readable.json"); chmodSync(readable, 0o600);
    await refused(readable, "not-needed");

    ownerSid = ADMINISTRATORS;
    await refused(target, "administrators-owner");
    ownerSid = "S-1-5-21-9-9-9-2002";
    await refused(target, "other-owner");
    expect(repairOwnedSecretPathSync(target, { allowAdministratorsOwner: true })).toBe("other-owner");
    ownerSid = USER;
    setWindowsPermissionReaderForTests(() => "unknown");
    await refused(target, "unknown-state");
    setWindowsPermissionReaderForTests(read);
    setPlatformForTests("linux");
    await refused(target, "not-windows");
    expect(commands).toEqual([]);
  });

  test("without a native read it needs a refused open", () => {
    const path = damagedFile("auth.json");
    setWindowsPermissionReaderForTests(() => "unavailable");
    expect(repairOwnedSecretPathSync(path)).toBe("unknown-state");
    expect(commands).toEqual([]);
    expect(openWithSecretRepairSync(path, () => readFileSync(path, "utf8"))).toBe("");
    expect(grants()).toBe(1);

    // A refusal with another cause: the list has entries or cannot be read, so nothing is changed.
    commands = [];
    for (const list of ["D:PAI(A;;FR;;;BU)", "D:PAI(D;;FA;;;WD)", "D:PAI(A;OIIO;FA;;;" + USER + ")", "not a list"]) {
      setIcaclsRunnerForTests(args => { if (args[1] === "/save") { save(args, list); return OK; } return icacls(args); });
      expect(repairOwnedSecretPathSync(path, { accessRefused: true })).toBe(list.startsWith("D:") ? "not-needed" : "unknown-state");
    }
    expect(commands).toEqual([]);
  });

  test("a file that kept only the default entries of a new file is repaired as well", async () => {
    const entry = (sid: string) => ({ type: 0, flags: 0, mask: 0x1f01ff, sid });
    for (const kept of [[entry("S-1-5-18"), entry(ADMINISTRATORS)], [entry("S-1-5-18"), { ...entry("S-1-5-5-0-1234567"), mask: 0x1200a9 }], [entry(ADMINISTRATORS)]]) {
      leftover = kept;
      for (const repair of [repairOwnedSecretPathSync, repairOwnedSecretPath]) {
        const path = damagedFile("auth.json", "made-up");
        expect(await repair(path, { accessRefused: true })).toBe("repaired");
        expect(readFileSync(path, "utf8")).toBe("made-up");
      }
    }
    // Without a native read the owner is unknown. An elevated process could change another account's file.
    setWindowsPermissionReaderForTests(() => "unavailable");
    const path = damagedFile("saved.json", "made-up");
    commands = [];
    const saved = (args: string[]) => { if (args[1] !== "/save") return icacls(args); save(args, "D:PAI(A;;FA;;;SY)(A;;FA;;;BA)"); return OK; };
    setIcaclsRunnerForTests(saved);
    setAsyncIcaclsRunnerForTests(async args => saved(args));
    expect(repairOwnedSecretPathSync(path, { accessRefused: true })).toBe("unknown-state");
    expect(await repairOwnedSecretPath(path, { accessRefused: true })).toBe("unknown-state");
    expect(commands).toEqual([]);
  });

  test("any other entry next to the default ones is left alone", async () => {
    const system = { type: 0, flags: 0, mask: 0x1f01ff, sid: "S-1-5-18" };
    const path = damagedFile("auth.json");
    for (const other of [
      { ...system, sid: "S-1-5-21-9-9-9-2002" }, { ...system, sid: "S-1-5-32-545" }, { ...system, sid: "S-1-5-5-0" }, { ...system, sid: "S-1-5-5-0-1234567" }, { ...system, sid: "S-1-5-4" },
      { ...system, type: 1 }, { ...system, flags: 0x10 },
    ]) {
      leftover = [system, other];
      expect(repairOwnedSecretPathSync(path, { accessRefused: true })).toBe("not-needed");
      expect(await repairOwnedSecretPath(path, { accessRefused: true })).toBe("not-needed");
    }
    // Still connected to its folder: then the folder may give access to these accounts only.
    leftover = [system];
    setWindowsPermissionReaderForTests(target => { const state = read(target); return typeof state === "string" ? state : { ...state, protected: false }; });
    expect(repairOwnedSecretPathSync(path, { accessRefused: true })).toBe("not-needed");
    expect(await repairOwnedSecretPath(path, { accessRefused: true })).toBe("not-needed");
    expect(commands).toEqual([]);
  });

  test("a list with entries is never replaced, even when none gives access", () => {
    const path = damagedFile("auth.json");
    for (const entry of [{ type: 0, flags: 8, mask: 0x1f01ff, sid: USER }, { type: 1, flags: 0, mask: 0x1f01ff, sid: USER }]) {
      setWindowsPermissionReaderForTests(() => ({ ownerSid: USER, protected: true, list: "present", entries: [entry] }));
      expect(repairOwnedSecretPathSync(path, { accessRefused: true })).toBe("not-needed");
    }
    setWindowsPermissionReaderForTests(() => ({ ownerSid: USER, protected: true, list: "missing", entries: [] }));
    expect(repairOwnedSecretPathSync(path, { accessRefused: true })).toBe("not-needed");
    expect(commands).toEqual([]);
  });

  test("a file that was repaired since the refusal is opened again", async () => {
    const path = damagedFile("auth.json", "content");
    const refused = Object.assign(new Error("refused"), { code: "EPERM" });
    for (const open of [openWithSecretRepairSync, openWithSecretRepair]) {
      let opens = 0;
      chmodSync(path, 0o600);
      expect(await open(path, () => { if (opens++ === 0) throw refused; return readFileSync(path, "utf8"); })).toBe("content");
    }
    expect(commands).toEqual([]);
  });

  test("a change after the first look is seen before the first command", async () => {
    const path = damagedFile("auth.json");
    const other = "S-1-5-21-9-9-9-2002";
    for (const repair of [repairOwnedSecretPathSync, repairOwnedSecretPath]) {
      for (const [change, outcome] of [
        [{ entries: [{ type: 0, flags: 0, mask: 0x120089, sid: other }] }, "not-needed"],
        [{ entries: [{ type: 1, flags: 0, mask: 0x1f01ff, sid: USER }] }, "not-needed"],
        [{ ownerSid: other }, "other-owner"],
      ] as const) {
        let reads = 0;
        setWindowsPermissionReaderForTests(target => {
          const state = read(target);
          return reads++ === 0 || typeof state === "string" ? state : { ...state, ...change };
        });
        expect(await repair(path)).toBe(outcome);
      }
      let reads = 0;
      const second = join(root, "second-" + repair.name + ".json");
      setWindowsPermissionReaderForTests(target => { if (reads++ === 1) linkSync(path, second); return read(target); });
      expect(await repair(path)).toBe("not-regular");
      rmSync(second);
    }
    expect(commands).toEqual([]);
  });

  test("a file that is replaced meanwhile is not reported as repaired", () => {
    const path = damagedFile("auth.json");
    onGrant = target => {
      const other = join(root, "other.json"); writeFileSync(other, "other", { mode: 0o600 });
      renameSync(other, target);
    };
    expect(repairOwnedSecretPathSync(path)).toBe("failed");
  });

  test("a file that is replaced during the last look is not changed", async () => {
    const path = damagedFile("auth.json");
    for (const repair of [repairOwnedSecretPathSync, repairOwnedSecretPath]) {
      let reads = 0;
      setWindowsPermissionReaderForTests(target => {
        const state = read(target);
        // The first look, the check for a private list, and the last look before the first command.
        if (++reads === 3) renameSync(damagedFile("other.json", "other"), target);
        return state;
      });
      expect(await repair(path)).toBe("failed");
      expect(reads).toBe(3);
    }
    expect(commands).toEqual([]);
  });

  test("a file that is replaced before the first command is not reported as repaired", () => {
    const path = damagedFile("auth.json");
    let swapped = false;
    setWindowsPermissionReaderForTests(target => {
      const state = read(target);
      if (!swapped) {
        swapped = true;
        renameSync(damagedFile("other.json", "other"), target);
      }
      return state;
    });
    expect(repairOwnedSecretPathSync(path)).toBe("failed");
    // The file that took its place lost its permissions too, but it was never inspected.
    expect(commands).toEqual([]);
  });

  test("a remembered file that lost its permissions is set again before it is read", async () => {
    const path = join(root, "config.json");
    writeFileSync(path, "{}", { mode: 0o644 });
    setWindowsPermissionReaderForTests(target => (statSync(target).mode & 0o777) === 0o644 ? "unknown" : read(target));
    hardenSecretPath(path, { required: false });
    expect(grants()).toBe(1);
    hardenSecretPath(path, { required: false });
    expect(grants()).toBe(1);
    await Bun.sleep(20); // Two changes within one clock tick would share a change time.
    chmodSync(path, 0);
    // The call hardenExistingSecret makes before config.json, auth.json and codex-accounts.json are read.
    hardenSecretPath(path, { required: false });
    expect(readFileSync(path, "utf8")).toBe("{}");
    expect(grants()).toBe(2);
  });

  test("an unrelated error or a failed repair keeps the original error", () => {
    const path = damagedFile("auth.json");
    const missing = Object.assign(new Error("gone"), { code: "ENOENT" });
    expect(() => openWithSecretRepairSync(path, () => { throw missing; })).toThrow(missing);
    expect(commands).toEqual([]);
    onGrant = () => {};
    let opens = 0;
    expect(() => openWithSecretRepairSync(path, () => { opens++; return readFileSync(path); })).toThrow(/EACCES/);
    expect(opens).toBe(1);
  });
});

test.each(["SQLITE_BUSY", "SQLITE_LOCKED", "EBUSY", "ENOENT"])("%s is no refusal, so nothing is repaired or opened again", async code => {
  const path = join(root, "claim.sqlite");
  writeFileSync(path, "");
  let reads = 0;
  setWindowsPermissionReaderForTests(target => { reads++; return read(target); });
  for (const open of [openWithSecretRepairSync, openWithSecretRepair]) {
    const error = Object.assign(new Error("busy"), { code });
    let opens = 0, thrown: unknown;
    try { await open(path, () => { opens++; throw error; }); } catch (cause) { thrown = cause; }
    expect(thrown).toBe(error);
    expect(opens).toBe(1);
  }
  expect(reads).toBe(0);
  expect(commands).toEqual([]);
});

// An elevated process can open a file whatever its list says. These cases run on every platform.
describe("ocx doctor in a process that can open everything", () => {
  type Entry = { type: number; flags: number; mask: number; sid: string };
  const entry = (sid: string, mask = 0x1f01ff, more: Partial<Entry> = {}): Entry => ({ type: 0, flags: 0, mask, sid, ...more });
  const SYSTEM_ENTRY = entry("S-1-5-18"), ADMIN_ENTRY = entry(ADMINISTRATORS), SESSION_ENTRY = entry("S-1-5-5-0-1234567", 0x1200a9);
  const HEALTHY = "  ok  Every private file can be opened.";
  const REPAIRED = "  ok  auth.json (OpenCodex home) had lost its permissions and was repaired. Its content is unchanged.";
  function doctor(list: { entries: Entry[]; protected?: boolean; list?: "present" | "missing" }, owner: string | null = USER, grantWorks = true) {
    let current = { ownerSid: owner, protected: true, list: "present" as "present" | "missing", ...list };
    writeFileSync(join(root, "auth.json"), "made-up");
    commands = [];
    setWindowsPermissionReaderForTests(() => current);
    setIcaclsRunnerForTests(args => {
      commands.push(args);
      if (args.includes("/grant:r") && grantWorks) current = { ...current, entries: [...current.entries, entry(USER)] };
      return OK;
    });
    const opened: string[] = [];
    const report = checkPrivateFiles(root, join(root, "codex"), (path, mode) => { opened.push(basename(path) + " " + mode); })!;
    expect(opened).toContain("auth.json r");
    return report;
  }

  test.each([
    ["an empty list", []],
    ["only system entries", [SYSTEM_ENTRY, ADMIN_ENTRY]],
    ["only the entries of SYSTEM and the session", [SYSTEM_ENTRY, SESSION_ENTRY]],
  ] as const)("repairs a file with %s, whether the user or Administrators own it", (_name, entries) => {
    for (const owner of [USER, ADMINISTRATORS]) {
      expect(doctor({ entries: [...entries] }, owner)).toEqual({ lines: [REPAIRED], failed: false });
      expect(grants()).toBe(1);
    }
  });

  test.each([
    ["the user's own entry", { entries: [entry(USER)] }, USER],
    ["the user's own entry and Administrators as owner", { entries: [entry(USER)] }, ADMINISTRATORS],
    ["an entry of a group the user is in", { entries: [SYSTEM_ENTRY, entry("S-1-5-32-545")] }, USER],
    ["an entry of an account it cannot judge", { entries: [entry("S-1-5-21-9-9-9-2002")] }, USER],
    ["no list at all", { entries: [], list: "missing" as const }, USER],
  ] as const)("finds nothing wrong with %s", (_name, list, owner) => {
    expect(doctor({ ...list, entries: [...list.entries] }, owner)).toEqual({ lines: [HEALTHY], failed: false });
    expect(commands).toEqual([]);
  });

  test("mentions a file the user may only read", () => {
    for (const entries of [[entry(USER, 0x120089)], [SYSTEM_ENTRY, entry("S-1-5-32-545", 0x1200a9)]]) {
      expect(doctor({ entries })).toEqual({
        lines: ["  !!  auth.json (OpenCodex home) can be read but not written. OpenCodex left its permissions alone."], failed: false });
      expect(commands).toEqual([]);
    }
  });

  test.each([
    ["a deny entry", { entries: [entry(USER, 0x1f01ff, { type: 1 }), entry(USER)] }, USER],
    ["entries of the folder for system accounts only", { entries: [SYSTEM_ENTRY, ADMIN_ENTRY], protected: false }, USER],
    ["another owner", { entries: [] }, "S-1-5-21-9-9-9-2002"],
    ["an unknown owner", { entries: [SYSTEM_ENTRY, ADMIN_ENTRY] }, null],
  ] as const)("reports a file the user cannot open later and changes nothing: %s", (_name, list, owner) => {
    const report = doctor({ ...list, entries: [...list.entries] }, owner);
    expect(report.failed).toBe(true);
    expect(report.lines[0]).toBe("  !!  auth.json (OpenCodex home) cannot be opened without administrator rights and was not repaired.");
    expect(commands).toEqual([]);
  });

  test("a repair that did not help is a failure even though this process can open the file", () => {
    const report = doctor({ entries: [SYSTEM_ENTRY] }, USER, false);
    expect(report.failed).toBe(true);
    expect(report.lines[0]).toContain("cannot be opened without administrator rights and was not repaired.");
  });

  test("a list that cannot be read after a failed repair is no proof that the file is fine", () => {
    writeFileSync(join(root, "auth.json"), "made-up");
    for (const elevated of [true, null]) for (const entries of [[], [entry(USER, 0x1f01ff, { type: 1 })]]) {
      let looks = 0;
      setWindowsPermissionReaderForTests(() => looks++ === 0 ? { ownerSid: USER, protected: true, list: "present", entries } : "unknown");
      setIcaclsRunnerForTests(() => ({ ...OK, success: false, exitCode: 5 }));
      setWindowsElevationProbeForTests(() => elevated);
      const report = checkPrivateFiles(root, join(root, "codex"), () => {})!;
      expect(report.failed).toBe(true);
      expect(report.lines[0]).toContain("auth.json (OpenCodex home) cannot be opened without administrator rights and was not repaired.");
    }
  });

  test("without administrator rights an open that works again is proof, even if the list cannot be read then", () => {
    writeFileSync(join(root, "auth.json"), "made-up");
    for (const entries of [[], [entry(USER, 0x1f01ff, { type: 1 })]]) {
      let looks = 0, opens = 0;
      setWindowsPermissionReaderForTests(() => looks++ === 0 ? { ownerSid: USER, protected: true, list: "present", entries } : "unknown");
      setIcaclsRunnerForTests(() => ({ ...OK, success: false, exitCode: 5 }));
      setWindowsElevationProbeForTests(() => false);
      const report = checkPrivateFiles(root, join(root, "codex"), () => {
        if (opens++ < 2) throw Object.assign(new Error("refused"), { code: "EPERM" });
      })!;
      expect(report).toEqual({ lines: ["  ok  auth.json (OpenCodex home) can be opened again."], failed: false });
    }
  });

  test.each([
    ["it can only be read and its read-only attribute explains why", 0o444, ["r+"], "EPERM"],
    ["it is busy", 0o600, ["r", "r+"], "EBUSY"],
    ["it is busy for writing", 0o600, ["r+"], "EBUSY"],
  ] as const)("a lost entry stays reported when nothing proves the repair: %s", (_name, mode, failing, code) => {
    const path = join(root, "auth.json"); writeFileSync(path, "made-up"); chmodSync(path, mode);
    let looks = 0;
    setWindowsPermissionReaderForTests(() => looks++ === 0
      ? { ownerSid: USER, protected: true, list: "present", entries: [SYSTEM_ENTRY, SESSION_ENTRY] } : "unknown");
    setIcaclsRunnerForTests(() => ({ ...OK, success: false, exitCode: 5 }));
    setWindowsElevationProbeForTests(() => false);
    const report = checkPrivateFiles(root, join(root, "codex"), (_path, wanted) => {
      if ((failing as readonly string[]).includes(wanted)) throw Object.assign(new Error("not opened"), { code });
    })!;
    expect(report.failed).toBe(true);
    expect(report.lines[0]).toContain("and was not repaired.");
    chmodSync(path, 0o600);
  });

  test("an Administrators entry counts only for an account that always has those rights", () => {
    // Not protected, so it is no damage that a repair would fix.
    const list = { entries: [ADMIN_ENTRY], protected: false };
    setAlwaysElevatedWindowsUserForTests(true);
    expect(doctor(list)).toEqual({ lines: [HEALTHY], failed: false });
    setAlwaysElevatedWindowsUserForTests(false);
    expect(doctor(list).lines[0]).toBe("  !!  auth.json (OpenCodex home) cannot be opened without administrator rights and was not repaired.");
    expect(commands).toEqual([]);
  });

  test("a list that cannot be read leaves the file unchecked unless the process has no administrator rights", () => {
    writeFileSync(join(root, "auth.json"), "made-up");
    for (const state of ["unknown", "unavailable"] as const) {
      setWindowsPermissionReaderForTests(() => state);
      setIcaclsRunnerForTests(args => { commands.push(args); return { ...OK, success: false, exitCode: 5 }; });
      for (const elevated of [true, null, false]) {
        setWindowsElevationProbeForTests(() => elevated);
        const report = checkPrivateFiles(root, join(root, "codex"), () => {})!;
        expect(report).toEqual({ failed: false, lines: elevated === false ? [HEALTHY] : [
          "  !!  auth.json (OpenCodex home) was not checked, because its permission list could not be read.",
          "      Run 'ocx doctor' in a terminal without administrator rights to see whether your account can open it.",
        ] });
      }
      expect(commands.filter(args => args[1] !== "/save")).toEqual([]);
    }
  });

  test("an open that is refused once and a list that stays unread are no proof that the file is fine", () => {
    writeFileSync(join(root, "auth.json"), "made-up");
    setWindowsPermissionReaderForTests(() => "unknown");
    setIcaclsRunnerForTests(() => ({ ...OK, success: false, exitCode: 5 }));
    setWindowsElevationProbeForTests(() => true);
    let opens = 0;
    const report = checkPrivateFiles(root, join(root, "codex"), () => {
      if (opens++ === 0) throw Object.assign(new Error("refused"), { code: "EPERM" });
    })!;
    expect(report.lines[0]).toBe("  !!  auth.json (OpenCodex home) was not checked, because its permission list could not be read.");
  });

  test("checks colab.json, which can hold a client secret, in a home without an ownership list", () => {
    writeFileSync(join(root, "colab.json"), "made-up");
    setWindowsPermissionReaderForTests(() => ({ ownerSid: USER, protected: true, list: "present", entries: [entry(USER)] }));
    const opened: string[] = [];
    checkPrivateFiles(root, join(root, "codex"), (path, mode) => { opened.push(basename(path) + " " + mode); });
    expect(opened).toContain("colab.json r");
  });

  test.each(["first", "last"])("says nothing about a file that disappears at the %s open", when => {
    const path = join(root, "auth.json"); writeFileSync(path, "made-up");
    setWindowsPermissionReaderForTests(() => ({ ownerSid: USER, protected: true, list: "present", entries: [entry("S-1-5-21-9-9-9-2002", 0x1f01ff, { type: 1 })] }));
    let opens = 0;
    const report = checkPrivateFiles(root, join(root, "codex"), () => {
      if (++opens === (when === "first" ? 1 : 4)) rmSync(path);
      throw Object.assign(new Error("refused"), { code: "EPERM" });
    })!;
    expect(existsSync(path)).toBe(false);
    expect(report).toEqual({ lines: [HEALTHY], failed: false });
  });

  test("the order of the entries counts, and Administrators only for an account that is always elevated", () => {
    const list = (entries: Entry[]) => ({ ownerSid: USER, protected: true, list: "present" as const, entries });
    const deny = entry(USER, 0x1f01ff, { type: 1 });
    expect(windowsListRefusesUser(list([entry(USER), deny]), USER, false)).toEqual({ read: false, write: false });
    expect(windowsListRefusesUser(list([deny, entry(USER)]), "*" + USER, false)).toEqual({ read: true, write: true });
    // Whether the user belongs to the other account is unknown. The entries after its deny decide.
    const unknownDeny = entry("S-1-5-21-9-9-9-3003", 0x1f01ff, { type: 1 });
    expect(windowsListRefusesUser(list([unknownDeny, deny, entry(USER)]), USER, false)).toEqual({ read: true, write: true });
    expect(windowsListRefusesUser(list([unknownDeny]), USER, false)).toEqual({ read: true, write: true });
    expect(windowsListRefusesUser(list([unknownDeny, entry(USER)]), USER, false)).toEqual({ read: false, write: false });
    expect(windowsListRefusesUser(list([entry("S-1-5-21-9-9-9-3003"), deny]), USER, false)).toEqual({ read: false, write: false });
    expect(windowsListRefusesUser(list([entry(USER, 0x1f01ff, { flags: 8 })]), USER, false)).toEqual({ read: true, write: true });
    expect(windowsListRefusesUser(list([entry(USER, 0x80000000)]), USER, false)).toEqual({ read: false, write: true });
    expect(windowsListRefusesUser(list([ADMIN_ENTRY]), USER, false)).toEqual({ read: true, write: true });
    expect(windowsListRefusesUser(list([ADMIN_ENTRY]), USER, true)).toEqual({ read: false, write: false });
  });
});

test("a process that can open a damaged file uses it, and the user it locks out gets the repair", () => {
  const path = join(root, "auth.json"); writeFileSync(path, "made-up");
  let entries: { type: number; flags: number; mask: number; sid: string }[] = [];
  setWindowsPermissionReaderForTests(() => ({ ownerSid: USER, protected: true, list: "present", entries }));
  onGrant = () => { entries = [{ type: 0, flags: 0, mask: 0x1f01ff, sid: USER }]; };
  expect(openWithSecretRepairSync(path, () => "elevated")).toBe("elevated");
  expect(commands).toEqual([]);
  expect(openWithSecretRepairSync(path, () => {
    if (entries.length === 0) throw Object.assign(new Error("refused"), { code: "EPERM" });
    return "normal";
  })).toBe("normal");
  expect(grants()).toBe(1);
});

describe.skipIf(!refusable)("ocx doctor", () => {
  const codexHome = () => join(root, "codex");
  const check = () => checkPrivateFiles(root, codexHome())!;

  test("repairs refused files and leaves Codex's own login alone", () => {
    mkdirSync(codexHome());
    writeFileSync(join(root, "config.json"), "{}", { mode: 0o600 });
    const login = damagedFile("auth.json", "made-up");
    const claim = damagedFile("codex/.opencodex-native-main.claim.sqlite");
    const codexLogin = damagedFile("codex/auth.json", "codex");
    const report = check();
    expect(report.failed).toBe(false);
    expect(report.lines).toEqual([
      "  ok  auth.json (OpenCodex home) had lost its permissions and was repaired. Its content is unchanged.",
      "  ok  .opencodex-native-main.claim.sqlite (Codex home) had lost its permissions and was repaired. Its content is unchanged.",
    ]);
    expect(readFileSync(login, "utf8")).toBe("made-up");
    expect(readFileSync(claim, "utf8")).toBe("");
    expect(statSync(codexLogin).mode & 0o777).toBe(0);
    expect(check()).toEqual({ lines: ["  ok  Every private file can be opened."], failed: false });
    expect(grants()).toBe(2);
  });

  test("a file another process repaired meanwhile is no failure", () => {
    const path = damagedFile("auth.json");
    setWindowsPermissionReaderForTests(target => { chmodSync(path, 0o600); return read(target); });
    expect(check()).toEqual({ lines: ["  ok  auth.json (OpenCodex home) can be opened again."], failed: false });
    expect(commands).toEqual([]);
  });

  test("repairs a login that can only be read, and says nothing about a read-only one", () => {
    // The entry of the logon session still allows reading. It ends when the user signs out.
    const session = { type: 0, flags: 0, mask: 0x1200a9, sid: "S-1-5-5-0-1234567" };
    let lost = true;
    setWindowsPermissionReaderForTests(target => {
      const state = read(target);
      return typeof state === "string" || !lost ? state : { ...state, entries: [session] };
    });
    onGrant = target => { lost = false; chmodSync(target, 0o600); };
    const path = damagedFile("auth.json", "made-up"); chmodSync(path, 0o400);
    expect(check()).toEqual({ failed: false,
      lines: ["  ok  auth.json (OpenCodex home) had lost its permissions and was repaired. Its content is unchanged."] });
    expect(statSync(path).mode & 0o777).toBe(0o600);

    commands = [];
    chmodSync(path, 0o400);
    expect(check()).toEqual({ lines: ["  ok  Every private file can be opened."], failed: false });
    setWindowsPermissionReaderForTests(() => "unknown");
    expect(check()).toEqual({ lines: ["  ok  Every private file can be opened."], failed: false });
    expect(commands).toEqual([]);
  });

  test("repairs a login that kept only the entries of the system accounts", () => {
    leftover = ["S-1-5-18", ADMINISTRATORS].map(sid => ({ type: 0, flags: 0, mask: 0x1f01ff, sid }));
    const path = damagedFile("auth.json", "made-up");
    expect(check()).toEqual({ failed: false,
      lines: ["  ok  auth.json (OpenCodex home) had lost its permissions and was repaired. Its content is unchanged."] });
    expect(readFileSync(path, "utf8")).toBe("made-up");
  });

  test("includes files from the ownership list", () => {
    const kept = join(root, "quota-cache.json");
    expect(recordOwnedConfigPath(root, kept)).toBe(true);
    damagedFile("quota-cache.json");
    damagedFile("someone-elses.json");
    expect(check().lines).toEqual([expect.stringContaining("quota-cache.json")]);
  });

  test("names the reason and the next step for a file it cannot repair", () => {
    damagedFile("auth.json");
    ownerSid = ADMINISTRATORS;
    setIcaclsRunnerForTests(args => { commands.push(args); return { ...OK, success: false, exitCode: 5 }; });
    const refused = check();
    expect(refused.failed).toBe(true);
    expect(refused.lines.join("\n")).toContain("auth.json (OpenCodex home) cannot be opened and was not repaired.");
    expect(refused.lines.join("\n")).toContain("\"Run as administrator\" and run 'ocx doctor' there once");

    ownerSid = "S-1-5-21-9-9-9-2002";
    expect(check().lines.join("\n")).toContain("takeown /F \"auth.json\"");
    ownerSid = USER;
    expect(check().lines.join("\n")).toContain("icacls \"auth.json\" /reset");
    for (const line of refused.lines) expect(line).not.toContain(root);

    // The same file in a terminal with administrator rights: the commands work.
    ownerSid = ADMINISTRATORS;
    setIcaclsRunnerForTests(icacls);
    expect(check()).toMatchObject({ failed: false, lines: [expect.stringContaining("was repaired")] });
  });

  test("a file it cannot repair makes the command fail", async () => {
    const previous = { OPENCODEX_HOME: process.env.OPENCODEX_HOME, CODEX_HOME: process.env.CODEX_HOME };
    mkdirSync(codexHome());
    process.env.OPENCODEX_HOME = root;
    process.env.CODEX_HOME = codexHome();
    damagedFile("service-api-token");
    onGrant = () => {};
    const lines: string[] = [];
    const log = spyOn(console, "log").mockImplementation((...parts: unknown[]) => { lines.push(parts.join(" ")); });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try { await runDoctor([]); }
    finally {
      log.mockRestore(); warn.mockRestore();
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
    expect(lines).toContain("\nPrivate files");
    expect(lines).toContain("  !!  service-api-token (OpenCodex home) cannot be opened and was not repaired.");
    expect(doctorFailed()).toBe(true);
  });

  test("leaves the login of Codex alone when both homes are one folder", () => {
    const login = damagedFile("auth.json", "codex");
    damagedFile("config.json", "{}");
    const alias = join(root, "alias"); symlinkSync(root, alias);
    for (const home of [root, alias]) {
      const report = checkPrivateFiles(root, home)!;
      expect(report.lines.join("\n")).not.toContain("auth.json");
    }
    expect(statSync(login).mode & 0o777).toBe(0);
    expect(readFileSync(join(root, "config.json"), "utf8")).toBe("{}");
  });

  test("never leaves the home, whatever the ownership list says", () => {
    const outside = mkdtempSync(join(tmpdir(), "ocx-secret-outside-"));
    try {
      expect(recordOwnedConfigPath(root, join(root, "linked", "secret"))).toBe(true);
      const manifestPath = join(root, ".opencodex-uninstall.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { paths: string[] };
      manifest.paths.push("../" + basename(outside) + "/secret");
      writeFileSync(manifestPath, JSON.stringify(manifest), { mode: 0o600 });
      writeFileSync(join(outside, "secret"), "not ours"); chmodSync(join(outside, "secret"), 0);
      symlinkSync(outside, join(root, "linked"));
      const listed = listOwnedConfigPaths(root);
      expect(listed).toContain(join(root, "linked", "secret"));
      expect(listed.filter(path => !path.startsWith(root + "/"))).toEqual([]);
      expect(check()).toEqual({ lines: ["  ok  Every private file can be opened."], failed: false });
      expect(commands).toEqual([]);
    } finally { chmodSync(join(outside, "secret"), 0o600); removeTreeWithRetry(outside); }
  });

  test("names a file in a subfolder so that the command reaches it", () => {
    expect(recordOwnedConfigPath(root, join(root, "nested", "secret"))).toBe(true);
    mkdirSync(join(root, "nested"));
    damagedFile("nested/secret");
    onGrant = () => {};
    const text = check().lines.join("\n");
    expect(text).toContain("nested/secret (OpenCodex home) cannot be opened");
    expect(text).toContain("icacls \"nested/secret\" /reset");
    expect(text).not.toContain(root);
  });

  test("says nothing outside Windows", () => {
    setPlatformForTests("linux");
    expect(checkPrivateFiles(root, codexHome())).toBeNull();
  });
});

describe.skipIf(!refusable)("other private files that are opened before their permissions are set", () => {
  test("the installation secret keeps its identity", () => {
    const first = codexInstallationIdForAccount("example-account", root);
    const secret = join(root, "codex-installation-secret");
    chmodSync(secret, 0);
    commands = [];
    expect(codexInstallationIdForAccount("example-account", root)).toBe(first);
    expect(grants()).toBeGreaterThan(0);
  });

  test("the stored service token is read and replaced", () => {
    const previous = process.env.OPENCODEX_HOME;
    const token = "a".repeat(64);
    process.env.OPENCODEX_HOME = root;
    try {
      damagedFile("service-api-token", token + "\n");
      expect(hardenReusedServiceApiToken(() => {})).toMatchObject({ kind: "present" });
      expect(readFileSync(join(root, "service-api-token"), "utf8")).toBe(token + "\n");

      chmodSync(join(root, "service-api-token"), 0);
      process.env.OPENCODEX_API_AUTH_TOKEN = "b".repeat(64);
      const log = spyOn(console, "log").mockImplementation(() => {});
      try { expect(writeServiceApiTokenFile()).toMatchObject({ origin: "env" }); }
      finally { log.mockRestore(); delete process.env.OPENCODEX_API_AUTH_TOKEN; }
      expect(readFileSync(join(root, "service-api-token"), "utf8")).toBe("b".repeat(64) + "\n");
    } finally {
      if (previous === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previous;
    }
  });

  test("the Windows service lock can be taken", async () => {
    const lockPath = damagedFile("service.sqlite");
    await expect(withWindowsServiceMutationLock(async () => "ran", { lockPath })).resolves.toBe("ran");
    expect(grants()).toBeGreaterThan(0);
  });
});

describe.skipIf(!refusable)("native main files without permissions", () => {
  const context = () => ({ codexHome: root, homeId: crypto.randomUUID() }) as NativeProfileContext;
  const claim = (value: string) => withNativeMainSharedClaim(context(), async () => value, { platform: "win32" });

  test("a refused claim works again in the same process", async () => {
    const path = damagedFile(".opencodex-native-main.claim.sqlite");
    expect(path).toBe(nativeMainClaimPath(context()));
    await expect(claim("ran")).resolves.toBe("ran");
    expect(grants()).toBe(1);
    // Lost again while the process still remembers the file: the next claim recovers too.
    chmodSync(path, 0);
    await expect(claim("again")).resolves.toBe("again");
    expect(grants()).toBe(2);
  });

  test("a file that is lost while another claim holds it recovers", async () => {
    await withNativeMainSharedClaim(context(), async () => {
      chmodSync(nativeMainClaimPath(context()), 0);
      await expect(claim("second")).resolves.toBe("second");
    }, { platform: "win32" });
  });

  test("claims that start together share one repair", async () => {
    damagedFile(".opencodex-native-main.claim.sqlite");
    await expect(Promise.all([claim("a"), claim("b"), claim("c")])).resolves.toEqual(["a", "b", "c"]);
    expect(grants()).toBe(1);
  });

  test("a failed repair is logged with a fixed word and stays unavailable", async () => {
    damagedFile(".opencodex-native-main.claim.sqlite");
    onGrant = () => {};
    const lines: string[] = [];
    const warn = spyOn(console, "warn").mockImplementation((...parts: unknown[]) => { lines.push(parts.join(" ")); });
    try {
      await expect(claim("must-not-run")).rejects.toMatchObject({ code: "NATIVE_MAIN_CLAIM_UNAVAILABLE", status: 503, retryable: true });
      await expect(claim("must-not-run")).rejects.toThrow(/could not be repaired automatically. Run 'ocx doctor'/);
    } finally { warn.mockRestore(); }
    const line = lines.find(entry => entry.includes("native main claim unavailable"))!;
    expect(line).toMatch(/step=open error=Error code=EACCES repair=failed elapsedMs=\d+$/);
    expect(lines.join("\n")).not.toContain(root);
    expect(lines.join("\n")).not.toContain(USER);
  });

  test("the owner lock is repaired and held", async () => {
    damagedFile(NATIVE_MAIN_OWNER_DB);
    const lease = retainNativeMainOwner(context(), { platform: "win32", retryMs: 10 });
    try {
      const deadline = Date.now() + 5_000;
      while (lease.snapshot().status === "acquiring" && Date.now() < deadline) await Bun.sleep(5);
      expect(lease.snapshot().status).toBe("held");
      expect(grants()).toBe(1);
    } finally { await lease.release(); }
  });
});
