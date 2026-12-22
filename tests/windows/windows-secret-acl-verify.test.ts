import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  hardenElevatedStageDir,
  hardenElevatedStagePath,
  hardenSecretDir,
  hardenSecretDirAsync,
  hardenSecretPath,
  hardenSecretPathAsync,
  reattributeHardenedSecretPath,
  resetHardenedStateForTests,
  setAsyncIcaclsRunnerForTests,
  setIcaclsRunnerForTests,
  setPlatformForTests,
  setWindowsPermissionReaderForTests,
  timedOutSecretPathCountForTests,
  type IcaclsResult,
} from "../../src/lib/windows-secret-acl";
import {
  atomicWriteFile,
  atomicWriteFileAsync,
  atomicWriteFileStreamed,
  setWindowsHardeningForTests,
} from "../../src/config/atomic-write";
import {
  resetWindowsPrincipalForTests,
  setAsyncWindowsPrincipalRunnerForTests,
  setWindowsPrincipalRunnerForTests,
} from "../../src/lib/windows-user-principal";
import { parseWindowsAclSddl, type WindowsPermissionRead } from "../../src/lib/windows-file-permissions";
import { judgeWindowsAclStepResult } from "../../src/lib/windows-secret-acl-verify";

const USER = "S-1-5-21-9-9-9-1001";
const OWNER = "EXAMPLE\\Owner";
const OK: IcaclsResult = { success: true, exitCode: 0, timedOut: false, stdout: "" };

function privateAcl(directory = false, extras: readonly string[] = []): WindowsPermissionRead {
  return {
    ownerSid: USER,
    protected: true,
    list: "present",
    entries: [
      { type: 0, flags: directory ? 3 : 0, mask: 0x1f01ff, sid: USER },
      ...extras.map(sid => ({ type: 0, flags: directory ? 3 : 0, mask: directory ? 0x1200a9 : 0x120089, sid })),
    ],
  };
}

const otherAcl: WindowsPermissionRead = {
  ownerSid: USER,
  protected: true,
  list: "present",
  entries: [],
};

let root = "";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ocx-acl-verify-"));
  setPlatformForTests("win32");
  resetHardenedStateForTests();
  setWindowsPrincipalRunnerForTests(() => ({ ...OK, stdout: `${USER}\n${OWNER}\n` }));
  setAsyncWindowsPrincipalRunnerForTests(async () => ({ ...OK, stdout: `${USER}\n${OWNER}\n` }));
});

afterEach(() => {
  setWindowsHardeningForTests(null);
  setIcaclsRunnerForTests(null);
  setAsyncIcaclsRunnerForTests(null);
  setWindowsPermissionReaderForTests(null);
  setPlatformForTests(null);
  setWindowsPrincipalRunnerForTests(null);
  setAsyncWindowsPrincipalRunnerForTests(null);
  resetWindowsPrincipalForTests();
  resetHardenedStateForTests();
  if (root && existsSync(root)) rmSync(root, { recursive: true, force: true });
  root = "";
});

function file(name = "secret.json"): string {
  const path = join(root, name);
  writeFileSync(path, "fixture", "utf8");
  return path;
}

describe("ACL result verification", () => {
  test.each([false, true])("repeats one time and succeeds when read-back changes (%s)", async asynchronous => {
    const target = asynchronous ? file("async.json") : file();
    let reads = 0;
    const commands: string[][] = [];
    setWindowsPermissionReaderForTests(() => reads++ < 2 ? otherAcl : privateAcl(asynchronous));
    setIcaclsRunnerForTests(args => { commands.push(args); return OK; });
    setAsyncIcaclsRunnerForTests(async args => { commands.push(args); return OK; });

    const result = asynchronous
      ? await hardenSecretPathAsync(target, { required: true })
      : hardenSecretPath(target, { required: true });
    expect(result).toEqual({ ok: true });
    expect(reads).toBe(3);
    expect(commands.filter(args => args.includes("/grant:r"))).toHaveLength(2);
  });

  test.each([false, true])("reports a stable wrong state without timeout memory (%s)", async asynchronous => {
    const target = asynchronous ? file("async-wrong.json") : file("wrong.json");
    let reads = 0;
    const commands: string[][] = [];
    setWindowsPermissionReaderForTests(() => { reads++; return otherAcl; });
    setIcaclsRunnerForTests(args => { commands.push(args); return OK; });
    setAsyncIcaclsRunnerForTests(async args => { commands.push(args); return OK; });

    const caught = asynchronous
      ? await hardenSecretPathAsync(target, { required: true }).then(() => null, error => error as NodeJS.ErrnoException)
      : (() => { try { hardenSecretPath(target, { required: true }); return null; } catch (error) { return error as NodeJS.ErrnoException; } })();
    expect(caught).toMatchObject({ code: "EACLVERIFY" });
    expect(String(caught)).not.toContain(target);
    expect(String(caught)).not.toContain(USER);
    expect(reads).toBe(3);
    expect(commands.filter(args => args.includes("/grant:r"))).toHaveLength(2);
    expect(timedOutSecretPathCountForTests()).toBe(0);
  });

  test("optional verification failure reports a warning without exposing inputs", () => {
    const target = file("optional.json");
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.join(" "));
    try {
      setWindowsPermissionReaderForTests(() => otherAcl);
      setIcaclsRunnerForTests(() => OK);
      const result = hardenSecretPath(target, { required: false });
      expect(result.ok).toBe(false);
      expect(result.diagnostics).toContain("EACLVERIFY");
      expect(warnings.join(" ")).toContain("EACLVERIFY");
      expect(warnings.join(" ")).not.toContain(target);
      expect(warnings.join(" ")).not.toContain(USER);
    } finally {
      console.warn = originalWarn;
    }
  });

  test("does not treat an undecidable read as success", () => {
    const target = file();
    setWindowsPermissionReaderForTests(() => "unknown");
    setIcaclsRunnerForTests(args => args.length === 1
      ? { ...OK, stdout: "unrecognized listing\n" }
      : OK);
    expect(() => hardenSecretPath(target, { required: true })).toThrow(/EACLVERIFY/);
  });

  test.each([false, true])("checks folder permissions with the same rule (%s)", async asynchronous => {
    const target = join(root, asynchronous ? "folder-async" : "folder");
    mkdirSync(target);
    let reads = 0;
    setWindowsPermissionReaderForTests(() => reads++ === 0 ? otherAcl : privateAcl(true));
    setIcaclsRunnerForTests(() => OK);
    setAsyncIcaclsRunnerForTests(async () => OK);
    const result = asynchronous
      ? await hardenSecretDirAsync(target, { required: true })
      : hardenSecretDir(target, { required: true });
    expect(result).toEqual({ ok: true });
    expect(reads).toBe(2);
  });
});

describe("what counts as a correct result", () => {
  const BACKUP = "S-1-5-21-9-9-9-2002";
  const withEntry = (entry: { type?: number; flags?: number; mask?: number; sid: string }, directory = false): WindowsPermissionRead => {
    const base = privateAcl(directory);
    if (typeof base === "string") throw new Error("fixture");
    return { ...base, entries: [...base.entries, { type: 0, flags: 0, mask: 0x120089, ...entry }] };
  };

  test.each([
    ["an entry somebody else set explicitly", { sid: BACKUP }, true],
    ["a deny of deletion", { type: 1, sid: "S-1-1-0", mask: 0x10040 }, true],
    ["a deny of access for the user", { type: 1, sid: USER, mask: 0x1f01ff }, false],
    ["a deny of access for Everyone", { type: 1, sid: "S-1-1-0", mask: 0x1f01ff }, false],
    ["an inherited entry", { flags: 0x10, sid: BACKUP }, false],
    ["a grant for Users", { sid: "S-1-5-32-545" }, false],
    ["a grant for Everyone", { sid: "S-1-1-0" }, false],
  ] as const)("%s", (_name, entry, accepted) => {
    const target = join(root, "folder"); mkdirSync(target);
    const commands: string[][] = [];
    setWindowsPermissionReaderForTests(() => withEntry(entry, true));
    setIcaclsRunnerForTests(args => { commands.push(args); return OK; });
    if (accepted) expect(hardenSecretDir(target, { required: true })).toEqual({ ok: true });
    else expect(() => hardenSecretDir(target, { required: true })).toThrow(/EACLVERIFY/);
    // Only a list without any other entry lets the commands be skipped.
    expect(commands.filter(args => args.includes("/grant:r"))).toHaveLength(accepted ? 1 : 2);
  });

  test.each([
    ["read on a file", false, 0x120089, true],
    ["read without entering on a folder", true, 0x120089, false],
    ["read and enter on a folder", true, 0x1200a9, true],
    ["generic read on a file", false, 0x80000000, true],
    ["generic read on a folder", true, 0x80000000, false],
    ["generic read and enter on a folder", true, 0xa0000000, true],
    ["generic full control on a folder", true, 0x10000000, true],
  ] as const)("a requested reader: %s", (_name, directory, mask, accepted) => {
    const list = withEntry({ sid: BACKUP, flags: directory ? 3 : 0, mask }, directory);
    const ace = "*" + BACKUP + (directory ? ":(OI)(CI)(RX)" : ":(R)");
    expect(judgeWindowsAclStepResult(list, directory, USER, [ace])).toBe(accepted ? "private" : "other");
  });

  test("a list that is no longer protected is not accepted", () => {
    const target = file();
    const base = privateAcl();
    setWindowsPermissionReaderForTests(() => typeof base === "string" ? base : { ...base, protected: false });
    setIcaclsRunnerForTests(() => OK);
    expect(() => hardenSecretPath(target, { required: true })).toThrow(/EACLVERIFY/);
  });
});

test("a new file that still follows its folder is wrong for both readers", () => {
  // Text icacls saved for a new file, and the same list as stored: without the inherited mark.
  const saved = "sample.txt\r\nD:(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;FA;;;" + USER + ")\r\n";
  const list = parseWindowsAclSddl(saved, USER);
  if (list === "unknown") throw new Error("fixture");
  expect(list.entries.map(entry => entry.sid)).toEqual(["S-1-5-18", "S-1-5-32-544", USER]);
  const stored = { ...list, entries: list.entries.map(entry => ({ ...entry, flags: 0 })) };
  expect(judgeWindowsAclStepResult(list, false, USER)).toBe("other");
  expect(judgeWindowsAclStepResult(stored, false, USER)).toBe("other");
});

describe("without a native read", () => {
  const other = "S-1-5-21-9-9-9-2002";
  const saving = (list: string | null) => (args: string[]): IcaclsResult => {
    if (args[1] === "/save" && list !== null) writeFileSync(args[2]!, "\uFEFFsecret.json\r\n" + list + "\r\n", "utf16le");
    return OK;
  };
  test.each([
    ["the user alone", "D:PAI(A;;FA;;;" + USER + ")", true],
    ["a further explicit entry", "D:PAI(A;;FA;;;" + USER + ")(A;;0x1200a9;;;" + other + ")", true],
    ["another account instead of the user", "D:PAI(A;;FA;;;" + other + ")", false],
    ["Everyone instead of the user", "D:PAI(A;;FA;;;WD)", false],
    ["a grant for Users as well", "D:PAI(A;;FA;;;" + USER + ")(A;;FR;;;BU)", false],
    ["an inherited entry", "D:PAI(A;;FA;;;" + USER + ")(A;ID;FA;;;SY)", false],
    ["inheritance still on", "D:AI(A;;FA;;;" + USER + ")", false],
    ["an empty list", "D:PAI", false],
    ["read access only", "D:PAI(A;;FR;;;" + USER + ")", false],
    ["no saved list", null, false],
  ] as const)("the saved list decides: %s", async (_name, list, accepted) => {
    setWindowsPermissionReaderForTests(() => "unavailable");
    setIcaclsRunnerForTests(saving(list));
    setAsyncIcaclsRunnerForTests(async args => saving(list)(args));
    const outcome = async (run: () => unknown) => { try { return await run(); } catch (error) { return (error as NodeJS.ErrnoException).code; } };
    const expected = accepted ? { ok: true } : "EACLVERIFY";
    expect(await outcome(() => hardenSecretPath(file(), { required: true }))).toEqual(expected as never);
    expect(await outcome(() => hardenSecretPathAsync(file("second.json"), { required: true }))).toEqual(expected as never);
    expect(readdirSync(tmpdir()).filter(name => name.startsWith("ocx-acl-") && name.endsWith(".txt"))).toEqual([]);
  });

  test("a stalled read is reported and remembered as a timeout", () => {
    const target = file();
    setWindowsPermissionReaderForTests(() => "unavailable");
    setIcaclsRunnerForTests(args => args[1] === "/save" ? { success: false, exitCode: null, timedOut: true, stdout: "" } : OK);
    expect(() => hardenSecretPath(target, { required: true })).toThrow(/ETIMEDOUT/);
    expect(timedOutSecretPathCountForTests()).toBe(1);
  });
});

test("a file that is replaced while its permissions are read is not remembered", async () => {
  for (const harden of [hardenSecretPath, hardenSecretPathAsync]) {
    const target = file(harden.name + ".json");
    let swapped = false, commands = 0;
    setWindowsPermissionReaderForTests(() => {
      if (!swapped) { swapped = true; const next = file("next.json"); renameSync(next, target); }
      return privateAcl();
    });
    const count = (args: string[]) => { if (args.includes("/grant:r")) commands++; return OK; };
    setIcaclsRunnerForTests(count);
    setAsyncIcaclsRunnerForTests(async args => count(args));
    expect(await harden(target, { required: true })).toEqual({ ok: true });
    expect(commands).toBe(1);
  }
});

test("the optional check of existing permissions does not accept a file that was swapped in", async () => {
  const previous = process.env.OPENCODEX_ACL_VERIFY_EXISTING;
  process.env.OPENCODEX_ACL_VERIFY_EXISTING = "1";
  try {
    // The listing names accounts, so it is used only once the account is known.
    setWindowsPermissionReaderForTests(() => privateAcl());
    setIcaclsRunnerForTests(() => OK);
    hardenSecretPath(file("first.json"), { required: true });
    for (const harden of [hardenSecretPath, hardenSecretPathAsync]) {
      const target = file("listed-" + harden.name + ".json");
      let swapped = false, commands = 0;
      setWindowsPermissionReaderForTests(() => commands === 0 ? otherAcl : privateAcl());
      const run = (args: string[]): IcaclsResult => {
        if (args.includes("/grant:r")) commands++;
        if (args.length !== 1) return OK;
        if (!swapped) { swapped = true; renameSync(file("incoming.json"), target); }
        return { ...OK, stdout: target + " " + OWNER + ":(F)\r\n\r\n" };
      };
      setIcaclsRunnerForTests(run);
      setAsyncIcaclsRunnerForTests(async args => run(args));
      expect(await harden(target, { required: true })).toEqual({ ok: true });
      expect({ swapped, commands }).toEqual({ swapped: true, commands: 1 });
    }
  } finally {
    if (previous === undefined) delete process.env.OPENCODEX_ACL_VERIFY_EXISTING;
    else process.env.OPENCODEX_ACL_VERIFY_EXISTING = previous;
  }
});

test.each([false, true])("the elevated shape needs both read entries (directory %s)", directory => {
  const target = directory ? join(root, "stage") : file("stage.xml");
  if (directory) mkdirSync(target);
  const readers = ["S-1-5-18", "S-1-5-32-544"];
  const attempt = (acl: WindowsPermissionRead) => {
    resetHardenedStateForTests();
    setWindowsPermissionReaderForTests(() => acl);
    setIcaclsRunnerForTests(() => OK);
    return directory ? hardenElevatedStageDir(target, { required: true }) : hardenElevatedStagePath(target, { required: true });
  };
  expect(attempt(privateAcl(directory, readers))).toEqual({ ok: true });
  expect(() => attempt(privateAcl(directory))).toThrow(/EACLVERIFY/);
  expect(() => attempt(privateAcl(directory, readers.slice(0, 1)))).toThrow(/EACLVERIFY/);
});

test("a remembered timeout answers without looking up the account again", () => {
  const target = file();
  let lookups = 0;
  setWindowsPermissionReaderForTests(() => otherAcl);
  setIcaclsRunnerForTests(() => ({ success: false, exitCode: null, timedOut: true, stdout: "" }));
  expect(() => hardenSecretPath(target, { required: true })).toThrow(/ETIMEDOUT/);
  resetWindowsPrincipalForTests();
  setWindowsPrincipalRunnerForTests(() => { lookups++; return { ...OK, stdout: USER + "\n" + OWNER + "\n" }; });
  expect(() => hardenSecretPath(target, { required: true })).toThrow(/previous attempt timed out/);
  expect(lookups).toBe(0);
});

test("an already-private file and folder are remembered without a mutation command", () => {
  const target = file();
  const folder = join(root, "private-folder");
  mkdirSync(folder);
  const commands: string[][] = [];
  setWindowsPermissionReaderForTests(path => path === folder ? privateAcl(true) : privateAcl());
  setIcaclsRunnerForTests(args => { commands.push(args); return OK; });
  expect(hardenSecretPath(target, { required: true })).toEqual({ ok: true });
  expect(hardenSecretDir(folder, { required: true })).toEqual({ ok: true });
  expect(commands).toEqual([]);
});

test("the elevated shape still runs its mutation when extra entries are requested", () => {
  const target = file();
  const commands: string[][] = [];
  setWindowsPermissionReaderForTests(() => privateAcl(false, ["S-1-5-18", "S-1-5-32-544"]));
  setIcaclsRunnerForTests(args => { commands.push(args); return OK; });
  expect(hardenElevatedStagePath(target, { required: true })).toEqual({ ok: true });
  expect(commands.some(args => args.includes("/grant:r"))).toBe(true);
});

test("an ACL change between the write and its memo carry drops the memo", () => {
  const target = file();
  let state: WindowsPermissionRead = otherAcl;
  let commands = 0;
  setWindowsPermissionReaderForTests(() => state);
  setIcaclsRunnerForTests(args => { if (args.includes("/grant:r")) { commands++; state = privateAcl(); } return OK; });
  setWindowsPermissionReaderForTests(() => {
    if (commands === 0) return otherAcl;
    return state;
  });
  hardenSecretPath(target, { required: true });
  state = privateAcl();
  expect(commands).toBe(1);
  state = otherAcl;
  expect(reattributeHardenedSecretPath(target)).toBe(false);
  state = otherAcl;
  hardenSecretPath(target, { required: true });
  expect(commands).toBe(2);
});

describe("private content writers", () => {
  const writers = {
    sync: (path: string) => atomicWriteFile(path, "content"),
    streamed: (path: string) => atomicWriteFileStreamed(path, descriptor => writeFileSync(descriptor, "content")),
    async: (path: string) => atomicWriteFileAsync(path, "content"),
  };

  for (const [name, write] of Object.entries(writers)) {
    test(`${name} writes only after a passing read-back`, async () => {
      const target = join(root, `${name}.json`);
      const observed: string[] = [];
      setWindowsHardeningForTests(true);
      setWindowsPermissionReaderForTests(path => {
        observed.push(readFileSync(path, "utf8"));
        return otherAcl;
      });
      setIcaclsRunnerForTests(() => OK);
      setAsyncIcaclsRunnerForTests(async () => OK);

      await expect((async () => { await write(target); })()).rejects.toMatchObject({ code: "EACLVERIFY" });
      expect(observed.every(content => content === "")).toBe(true);
      expect(existsSync(target)).toBe(false);
      expect(readdirSync(root).some(entry => entry.endsWith(".tmp"))).toBe(false);
    });
  }
});
