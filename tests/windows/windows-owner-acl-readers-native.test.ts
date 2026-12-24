import { expect, spyOn, test } from "bun:test";
import { dlopen, ptr, type Pointer } from "bun:ffi";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";
import {
  setWindowsNativeAclSourceForTests, setWindowsOwnerAclRunnerForTests, verifyWindowsEntriesAcl, verifyWindowsEntriesAclAsync,
  windowsEntriesAclMatches, windowsOwnerAclDefaultRunnerForTests, windowsProcessAclSourceForTests, type WindowsAclPolicy,
} from "../../src/lib/windows-owner-acl";
import { resolveTrustedWindowsIcaclsExe, resolveTrustedWindowsSystemDirectory } from "../../src/lib/windows-elevation";
import { currentSid } from "../helpers/windows-permissions";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const windows = process.platform === "win32" && process.arch === "x64";
const POLICIES: WindowsAclPolicy[] = ["private", "private-runtime-directory", "write-private", "trusted-ancestry",
  "machine-write-private", "machine-trusted-ancestry"];
const wide = (text: string) => new Uint16Array([...Array.from({ length: text.length }, (_, i) => text.charCodeAt(i)), 0]);

/** With long names: the temporary folder can be spelled with a short one, and such a path is left to PowerShell. */
const newFolder = (prefix: string) => realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));

/** Writes the list as it is. .NET and icacls would first sort and merge it, and refuse some of these. */
function rawPermissionWriter() {
  const directory = resolveTrustedWindowsSystemDirectory();
  const advapi = dlopen(win32.join(directory, "advapi32.dll"), {
    ConvertStringSecurityDescriptorToSecurityDescriptorW: { args: ["ptr", "u32", "ptr", "ptr"], returns: "i32" },
    SetFileSecurityW: { args: ["ptr", "u32", "ptr"], returns: "i32" },
  });
  const kernel = dlopen(win32.join(directory, "kernel32.dll"), { LocalFree: { args: ["ptr"], returns: "ptr" } });
  return {
    write(path: string, sddl: string): boolean {
      const text = wide(sddl), name = wide(path), out = new BigUint64Array(1);
      if (!advapi.symbols.ConvertStringSecurityDescriptorToSecurityDescriptorW(ptr(text), 1, ptr(out), null)) return false;
      const descriptor = Number(out[0]) as Pointer;
      try {
        const information = 4 | (sddl.startsWith("O:") ? 1 : 0) | (/D:(?:AI)?P/.test(sddl) ? 0x80000000 : 0x20000000);
        return advapi.symbols.SetFileSecurityW(ptr(name), information >>> 0, descriptor) !== 0;
      } finally { kernel.symbols.LocalFree(descriptor); }
    },
    close() { kernel.close(); advapi.close(); },
  };
}

function shortPath(path: string): string {
  const kernel = dlopen(win32.join(resolveTrustedWindowsSystemDirectory(), "kernel32.dll"), { GetShortPathNameW: { args: ["ptr", "ptr", "u32"], returns: "u32" } });
  try {
    const name = wide(path), out = new Uint16Array(1024), length = kernel.symbols.GetShortPathNameW(ptr(name), ptr(out), out.length);
    return length > 0 && length < out.length ? String.fromCharCode(...out.subarray(0, length)) : path;
  } finally { kernel.close(); }
}

/** One PowerShell read per batch, split up so that every object can be judged alone. Null: it could not be read. */
function powerShellReads(entries: readonly { path: string; directory: boolean }[]): (string | null)[] {
  if (entries.length === 0) return [];
  const result = windowsOwnerAclDefaultRunnerForTests(entries, 60_000);
  const lines = Buffer.from(result.stdout as Uint8Array).toString("ascii").split(/\r?\n/);
  if (!result.success || !lines.includes("END")) {
    if (entries.length === 1) return [null];
    const middle = Math.ceil(entries.length / 2);
    return [...powerShellReads(entries.slice(0, middle)), ...powerShellReads(entries.slice(middle))];
  }
  return entries.map((_, index) => [lines[0]!, ...lines.filter(line => /^[EA]\|/.test(line) && line.split("|")[1] === String(index))
    .map(line => line.replace(/^([EA])\|\d+\|/, "$1|0|")), "END", ""].join("\n"));
}

test.skipIf(!windows)("on real files the in-process reader never passes what PowerShell refuses", () => {
  const root = newFolder("ocx-acl-readers-"), U = currentSid(), X = "S-1-5-21-9-9-9-2002";
  const writer = rawPermissionWriter();
  const lists = [
    "D:P(A;;FA;;;U)", "D:P(A;OICI;FA;;;U)", "D:PAI(A;;FA;;;U)(A;;FA;;;SY)(A;;FA;;;BA)", "D:PAI(A;OICI;FA;;;U)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)",
    "D:(A;;FA;;;U)", "D:AI(A;ID;FA;;;U)(A;ID;FA;;;SY)", "D:P", "D:", "D:NO_ACCESS_CONTROL", "D:P(A;;FA;;;SY)", "D:P(A;;FA;;;BA)",
    "D:P(A;;FA;;;U)(A;;FA;;;U)", "D:P(A;;FR;;;U)(A;;FW;;;U)", "D:P(A;;FR;;;U)", "D:P(A;;GA;;;U)", "D:P(A;;GR;;;U)", "D:P(A;;FA;;;OW)",
    ...["WD", "BU", "AU", "AN", "AC", "CO", "OW", X].flatMap(who => [
      "D:P(A;;FR;;;" + who + ")(A;;FA;;;U)", "D:P(A;;FA;;;U)(A;;FA;;;" + who + ")", "D:P(A;OICI;FA;;;U)(A;OICIIO;FA;;;" + who + ")",
    ]),
    ...["CC", "DC", "LC", "SD", "WD", "WO", "WP", "DT", "0x0", "0x100004", "0x40000000", "0x80000000", "0x10000000"].map(right =>
      "D:P(A;;FA;;;U)(A;;" + right + ";;;BU)"),
    "D:P(A;;FA;;;U)(A;;0x80000000;;;SY)", "D:P(A;;FA;;;U)(A;;0xffffffff;;;SY)", "D:P(A;;0x801f01ff;;;U)",
    "D:P(D;;FA;;;WD)(A;;FA;;;U)", "D:P(A;;FA;;;U)(D;;FA;;;U)", "D:P(D;;FW;;;BU)(A;;FA;;;U)(A;;FA;;;BU)",
    "D:P(A;;FA;;;U)(A;IO;FA;;;BU)", "D:P(A;NP;FA;;;U)", "D:P(A;CI;FA;;;U)", "D:P(A;OI;FA;;;U)",
    "D:P(A;;FA;;;U)(XA;;FA;;;WD;(Member_of {SID(BU)}))", "D:P(XA;;FA;;;U;(Member_of {SID(BU)}))",
    "D:P(A;;FA;;;U)(OA;;FA;bf967aba-0de6-11d0-a285-00aa003049e2;;WD)",
  ].map(text => text.replaceAll(";U)", ";" + U + ")").replaceAll(";U;", ";" + U + ";"));
  const entries: { path: string; directory: boolean }[] = [];
  let written = 0;
  try {
    let index = 0;
    for (const owner of ["", "O:" + U, "O:BA"]) for (const sddl of lists) for (const directory of [false, true]) {
      const path = join(root, "o" + index++);
      if (directory) mkdirSync(path); else writeFileSync(path, "");
      const done = writer.write(path, owner + sddl);
      // Only the owner Administrators needs an elevated process. Every other list has to be the one that is compared.
      if (owner !== "O:BA" && !done) throw new Error("not written: " + sddl.replaceAll(U, "<user>"));
      if (done) written++;
      entries.push({ path, directory });
    }
    // Lists that Windows, an installer or another program really made.
    const system = resolveTrustedWindowsSystemDirectory(), windowsRoot = dirname(system), drive = win32.parse(system).root;
    for (const path of [drive, windowsRoot, system, join(drive, "Users"), join(drive, "Users", "Public"), join(drive, "ProgramData"),
      join(drive, "Program Files"), join(drive, "Program Files (x86)"), dirname(process.execPath), tmpdir(), root]) entries.push({ path, directory: true });
    entries.push({ path: process.execPath, directory: false });
    for (const [parent, limit] of [[system, 150], [windowsRoot, 60], [join(drive, "Program Files"), 40]] as const) {
      for (const item of readdirSync(parent, { withFileTypes: true }).slice(0, limit)) entries.push({ path: join(parent, item.name), directory: item.isDirectory() });
    }
    const reads: (string | null)[] = [];
    for (let i = 0; i < entries.length; i += 128) reads.push(...powerShellReads(entries.slice(i, i + 128)));
    setWindowsNativeAclSourceForTests(windowsProcessAclSourceForTests());
    setWindowsOwnerAclRunnerForTests(() => ({ success: false, timedOut: false, stdout: "" }));
    const count = { checks: 0, both: 0, onlyPowerShell: 0, refused: 0 }, wrong: string[] = [];
    entries.forEach((object, i) => {
      for (const policy of POLICIES) for (const directory of [false, true]) {
        const entry = { path: object.path, directory, policy }, there = reads[i] !== null && windowsEntriesAclMatches(reads[i]!, [entry]);
        const here = verifyWindowsEntriesAcl([entry], 5_000);
        count.checks++;
        if (here && !there) wrong.push(policy + " " + directory + " #" + i + " " + (reads[i]?.replaceAll(U, "<user>").split("\n").slice(1, 8).join(" ") ?? "unreadable"));
        else if (here) count.both++;
        else if (there) count.onlyPowerShell++;
        else count.refused++;
      }
    });
    console.log("permission readers: " + entries.length + " objects, " + written + " written lists, " + JSON.stringify(count) + ", passed only here " + wrong.length);
    expect(wrong).toEqual([]);
    expect(written).toBeGreaterThan(lists.length * 2 - 10);
    expect(count.refused).toBeGreaterThan(500);
    // The private and the inherited normal cases must not need PowerShell.
    expect(verifyWindowsEntriesAcl([{ path: entries[lists.length * 2]!.path, directory: false, policy: "private" }], 5_000)).toBe(true);
    expect(count.both).toBeGreaterThan(200);
  } finally {
    setWindowsNativeAclSourceForTests(null);
    setWindowsOwnerAclRunnerForTests(null);
    writer.close();
    Bun.spawnSync([resolveTrustedWindowsIcaclsExe(), root, "/reset", "/T", "/C", "/Q"], { stdin: "ignore", stdout: "ignore", stderr: "ignore", windowsHide: true });
    removeTreeWithRetry(root);
  }
}, 240_000);

test.skipIf(!windows)("a file with the inheritance flags of a folder never passes as one, in either reader", () => {
  // The first version of the in-process reader passed these eight, and PowerShell refused them.
  const root = newFolder("ocx-acl-file-as-folder-"), writer = rawPermissionWriter(), U = currentSid();
  try {
    const wrong: string[] = [];
    let checks = 0;
    for (const owner of ["", "O:" + U]) for (const more of ["", "(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)"]) {
      const path = join(root, "file" + checks);
      writeFileSync(path, "");
      expect(writer.write(path, owner + (more ? "D:PAI" : "D:P") + "(A;OICI;FA;;;" + U + ")" + more)).toBe(true);
      const [read] = powerShellReads([{ path, directory: true }]);
      expect(read).toBeString();
      setWindowsNativeAclSourceForTests(windowsProcessAclSourceForTests());
      setWindowsOwnerAclRunnerForTests(() => ({ success: false, timedOut: false, stdout: "" }));
      for (const policy of ["private", "private-runtime-directory"] as const) {
        const entry = { path, directory: true, policy };
        checks++;
        if (verifyWindowsEntriesAcl([entry], 5_000)) wrong.push("in process: " + policy + " " + owner + more);
        if (windowsEntriesAclMatches(read!, [entry])) wrong.push("PowerShell: " + policy + " " + owner + more);
      }
    }
    expect(checks).toBe(8);
    expect(wrong).toEqual([]);
  } finally {
    setWindowsNativeAclSourceForTests(null);
    setWindowsOwnerAclRunnerForTests(null);
    writer.close();
    removeTreeWithRetry(root);
  }
}, 120_000);

test.skipIf(!windows)("a private object starts no process, and a link is left to PowerShell", async () => {
  const root = newFolder("ocx-acl-reader-"), writer = rawPermissionWriter(), U = currentSid();
  const file = join(root, "file"), folder = join(root, "folder"), link = join(root, "link");
  writeFileSync(file, ""); mkdirSync(folder); symlinkSync(folder, link, "junction");
  const entries = [{ path: file, directory: false }, { path: folder, directory: true }];
  const spawnSync = spyOn(Bun, "spawnSync"), spawn = spyOn(Bun, "spawn");
  try {
    expect(writer.write(file, "O:" + U + "D:P(A;;FA;;;" + U + ")")).toBe(true);
    expect(writer.write(folder, "O:" + U + "D:P(A;OICI;FA;;;" + U + ")")).toBe(true);
    expect(verifyWindowsEntriesAcl(entries, 5_000)).toBe(true);
    expect(await verifyWindowsEntriesAclAsync(entries, 5_000)).toBe(true);
    expect(spawnSync).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    expect(windowsProcessAclSourceForTests()!.read(link, true)).toBe("unknown");
    // A file with the flags of a folder is no private folder, whatever the caller calls it.
    expect(writer.write(file, "D:P(A;OICI;FA;;;" + U + ")")).toBe(true);
    expect(windowsProcessAclSourceForTests()!.read(file, true)).toBe("unknown");
    expect(verifyWindowsEntriesAcl([{ path: file, directory: true }], 60_000)).toBe(false);
    spawnSync.mockClear();
    // Somebody else may write: PowerShell looks as well and refuses.
    expect(writer.write(file, "D:P(A;;FA;;;" + U + ")(A;;FA;;;BU)")).toBe(true);
    expect(verifyWindowsEntriesAcl(entries, 60_000)).toBe(false);
    expect(spawnSync).toHaveBeenCalledTimes(1);
  } finally {
    spawnSync.mockRestore(); spawn.mockRestore(); writer.close();
    removeTreeWithRetry(root);
  }
}, 120_000);

test.skipIf(!windows)("an object below a link or on a substituted drive is left to PowerShell", () => {
  const root = newFolder("ocx-acl-way-"), writer = rawPermissionWriter(), U = currentSid();
  const folder = join(root, "a longer name"), file = join(folder, "file"), link = join(root, "link");
  mkdirSync(folder); writeFileSync(file, ""); symlinkSync(folder, link, "junction");
  const read = (path: string, directory = false) => windowsProcessAclSourceForTests()!.read(path, directory);
  const subst = join(resolveTrustedWindowsSystemDirectory(), "subst.exe");
  const free = [..."ZYXWVUTSRQP"].map(letter => letter + ":").find(drive => !existsSync(drive + "\\"));
  try {
    expect(writer.write(file, "O:" + U + "D:P(A;;FA;;;" + U + ")")).toBe(true);
    expect(read(file)).toBeObject();
    expect(read(file.toUpperCase())).toBeObject();
    expect(read(folder, true)).toBeObject();
    expect(read(file + "\\")).toBe("unknown");
    expect(read(join(link, "file"))).toBe("unknown");
    expect(read(link, true)).toBe("unknown");
    // Another spelling of the same folder, where the drive still makes short names.
    const short = shortPath(folder);
    console.log("short name: " + (short !== folder) + ", temporary folder with a short name: " + tmpdir().includes("~"));
    if (short !== folder) expect(read(short, true)).toBe("unknown");
    expect(read(join(root, "missing"))).toBe("unknown");
    expect(free).toBeString();
    expect(Bun.spawnSync([subst, free!, folder], { stdin: "ignore", stdout: "ignore", stderr: "ignore", windowsHide: true }).exitCode).toBe(0);
    expect(existsSync(free + "\\file")).toBe(true);
    expect(read(free + "\\file")).toBe("unknown");
    expect(verifyWindowsEntriesAcl([{ path: file, directory: false }], 5_000)).toBe(true);
  } finally {
    if (free) Bun.spawnSync([subst, free, "/D"], { stdin: "ignore", stdout: "ignore", stderr: "ignore", windowsHide: true });
    writer.close();
    removeTreeWithRetry(root);
  }
}, 60_000);
