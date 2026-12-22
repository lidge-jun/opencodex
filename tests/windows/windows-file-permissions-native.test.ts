import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveWindowsCurrentSid } from "../../src/codex/windows-current-sid";
import {
  judgeWindowsFilePermissions,
  parseWindowsAclSddl,
  readWindowsFilePermissions,
  type WindowsPermissionEntry,
} from "../../src/lib/windows-file-permissions";
import { judgeWindowsAclStepResult } from "../../src/lib/windows-secret-acl-verify";
import { ADMINISTRATORS, startWithPermissions, SYSTEM } from "../helpers/windows-permissions";

const windowsX64 = process.platform === "win32" && process.arch === "x64";
test.skipIf(!windowsX64)("permission lists match saved output", () => {
  const dir = mkdtempSync(join(tmpdir(), "ocx-permission-test-"));
  const file = join(dir, "sample.txt"), saved = join(dir, "saved.txt");
  const sid = resolveWindowsCurrentSid(() => { throw new Error("native SID unavailable"); });
  const icacls = (...args: string[]) => execFileSync("icacls.exe", args, { stdio: "pipe" });
  const compare = () => {
    icacls(file, "/save", saved);
    const sddl = readFileSync(saved, "utf16le").replace(/^\uFEFF/, "");
    const dacl = sddl.match(/D:([^\r\n]*)/i)?.[1];
    expect(dacl).toBeDefined();
    const result = readWindowsFilePermissions(file);
    expect(typeof result).toBe("object");
    if (typeof result !== "object") throw new Error("permission read failed");
    expect(result.list).toBe("present");
    expect(result.protected).toBe(/^P/i.test(dacl!));
    expect(result.entries.length).toBe((dacl!.match(/\(/g) ?? []).length);
    // The two readers must agree, because hosts without the native read use the other. One difference
    // is expected: Windows stores the entries of a new file without the inherited mark, and icacls
    // adds it by comparing with the folder. Such a list is not protected, which both readers show.
    const list = parseWindowsAclSddl(readFileSync(saved, "utf16le"), sid);
    if (list === "unknown") throw new Error("saved list not understood");
    const comparable = (entries: readonly WindowsPermissionEntry[]) => result.protected ? entries
      : entries.map(entry => ({ ...entry, flags: entry.flags & ~0x10 }));
    expect(comparable(list.entries)).toEqual(comparable(result.entries));
    expect({ ...list, entries: [] }).toEqual({ ...result, ownerSid: null, entries: [] });
    expect(judgeWindowsAclStepResult(list, false, sid)).toBe(judgeWindowsAclStepResult(result, false, sid));
    return result;
  };
  try {
    writeFileSync(file, "sample");
    compare();
    startWithPermissions(file, [[sid, "(F)"]]);
    const protectedResult = compare();
    expect(protectedResult.entries).toEqual([{ type: 0, flags: 0, mask: 0x1f01ff, sid }]);
    expect(judgeWindowsFilePermissions(protectedResult, sid, "file").state).toBe("private");
    // Entries of other accounts stay when inheritance goes. Both readers have to show them.
    startWithPermissions(file, [[SYSTEM, "(F)"], [ADMINISTRATORS, "(F)"], [sid, "(F)"]]);
    const three = compare();
    expect(three.entries.map(entry => entry.sid).sort()).toEqual([SYSTEM, ADMINISTRATORS, sid].sort());
    expect(judgeWindowsFilePermissions(three, sid, "file").state).toBe("other");
    expect(judgeWindowsAclStepResult(three, false, sid)).toBe("private");
    for (const entry of three.entries) icacls(file, entry.type === 1 ? "/remove:d" : "/remove:g", `*${entry.sid}`);
    const emptied = compare();
    expect(emptied.entries).toHaveLength(0);
    expect(judgeWindowsFilePermissions(emptied, sid, "file").state).toBe("no-access");
    expect(readWindowsFilePermissions(join(dir, "missing.txt"))).toBe("unknown");
  } finally {
    try { icacls(file, "/grant:r", `*${sid}:F`); } catch { /* cleanup continues */ }
    rmSync(dir, { recursive: true, force: true });
  }
});
