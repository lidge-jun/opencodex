import { describe, expect, test } from "bun:test";
import { createWindowsHeldPermissionReader, plainWindowsDrivePath, type WindowsHeldPermissionApi } from "../../src/lib/windows-held-permissions";

/** A descriptor that SYSTEM owns, with one entry that gives SYSTEM everything. */
function descriptor(padding = 0): Uint8Array {
  const sid = [1, 1, 0, 0, 0, 0, 0, 5, 18, 0, 0, 0], bytes = new Uint8Array(20 + 12 + 28 + padding), view = new DataView(bytes.buffer);
  bytes[0] = 1; view.setUint16(2, 0x9004, true); view.setUint32(4, 20, true); view.setUint32(16, 32, true);
  bytes.set(sid, 20);
  bytes[32] = 2; view.setUint16(34, 28, true); view.setUint16(36, 1, true);
  view.setUint16(42, 20, true); view.setUint32(44, 0x1f01ff, true); bytes.set(sid, 48);
  return bytes;
}
const FOLDER = 0x10, FILE = 0x20, LINK = 0x400;

function windows(change: Partial<WindowsHeldPermissionApi> = {}) {
  const calls: string[] = [], held = new Map<bigint, string>();
  let next = 1n;
  const api: WindowsHeldPermissionApi = {
    driveType: root => { calls.push("drive " + root); return 3; },
    attributes: path => { calls.push("folder " + path); return FOLDER; },
    open: path => { calls.push("open " + path); held.set(next, path); return next++; },
    fileType: () => 1,
    heldAttributes: () => FILE,
    finalPath: handle => held.get(handle)!,
    security: (_handle, buffer) => { const bytes = descriptor(); buffer.set(bytes); return { copied: true, needed: bytes.length }; },
    close: handle => { calls.push("close"); expect(held.delete(handle)).toBe(true); },
    ...change,
  };
  return { api, calls, held, ...createWindowsHeldPermissionReader(api) };
}

describe("permissions read from one held object", () => {
  test("the way is checked from the drive down before the object is opened, and each folder once", () => {
    const w = windows();
    expect(w.read("C:\\a\\b\\file", false)).toMatchObject({ ownerSid: "S-1-5-18", protected: true, list: "present", entries: [{ type: 0, mask: 0x1f01ff, sid: "S-1-5-18" }] });
    expect(w.read("C:\\a\\b\\other", false)).toBeObject();
    expect(w.calls).toEqual(["drive C:\\", "folder \\\\?\\C:\\a", "folder \\\\?\\C:\\a\\b", "open \\\\?\\C:\\a\\b\\file", "close", "open \\\\?\\C:\\a\\b\\other", "close"]);
  });

  test("after a pause the way is checked again, and a folder that became a link meanwhile is not followed", () => {
    let link = false;
    const w = windows({ attributes: () => link ? FOLDER | LINK : FOLDER });
    expect(w.read("C:\\a\\one", false)).toBeObject();
    link = true; w.forget(); w.calls.length = 0;
    expect(w.read("C:\\a\\two", false)).toBe("unknown");
    expect(w.calls).toEqual(["drive C:\\"]);
  });

  test("a closing backslash after the name of a file is left to PowerShell", () => {
    const w = windows();
    expect(w.read("C:\\a\\file\\", false)).toBe("unknown");
    expect(w.calls).toEqual([]);
  });

  test("the drive itself, a closing backslash and another case of plain letters are the same object", () => {
    const w = windows({ heldAttributes: () => FOLDER });
    for (const path of ["C:\\", "C:\\a\\", "\\\\?\\C:\\a"]) expect(w.read(path, true), path).toBeObject();
    expect(windows({ finalPath: () => "\\\\?\\C:\\Users\\Me" }).read("c:\\users\\me", false)).toBeObject();
  });

  test.each([0, 1, 2, 4, 5, 6, 99])("a drive of type %i is not local, and nothing on it is touched", type => {
    const w = windows({ driveType: () => type });
    expect(w.read("Z:\\a\\file", false)).toBe("unknown");
    expect(w.calls).toEqual([]);
  });

  test("a folder that is a link, a file or unreadable ends the read before anything below it is touched", () => {
    for (const found of [FOLDER | LINK, FILE, null]) {
      const calls: string[] = [], w = windows({ attributes: path => { calls.push(path); return path.endsWith("\\b") ? found : FOLDER; } });
      expect(w.read("C:\\a\\b\\c\\file", false)).toBe("unknown");
      expect(calls).toEqual(["\\\\?\\C:\\a", "\\\\?\\C:\\a\\b"]);
      expect(w.calls.some(call => call.startsWith("open"))).toBe(false);
    }
  });

  test("a folder that is replaced after it was looked at cannot lead the read to another object", () => {
    let asked = false;
    const w = windows({ finalPath: () => "\\\\?\\D:\\elsewhere\\file", security: () => { asked = true; return { copied: true, needed: 60 }; } });
    expect(w.read("C:\\a\\file", false)).toBe("unknown");
    expect(asked).toBe(false);
    expect(w.held.size).toBe(0);
  });

  test.each([
    ["a short name", { finalPath: () => "\\\\?\\C:\\a\\long name" }], ["a share", { finalPath: () => "\\\\?\\UNC\\server\\file" }],
    ["no final path", { finalPath: () => null }], ["a letter that only looks the same", { finalPath: () => "\\\\?\\C:\\\u212a" }],
    ["a link", { heldAttributes: () => FILE | LINK }], ["a folder instead of a file", { heldAttributes: () => FOLDER }],
    ["no attributes", { heldAttributes: () => null }], ["a pipe or a device", { fileType: () => 3 }],
    ["an unreadable list", { security: () => ({ copied: false, needed: 0 }) }], ["a list without an end", { security: () => ({ copied: false, needed: 0x7fffffff }) }],
    ["a list that grows again", { security: (_handle: bigint, buffer: Uint8Array) => ({ copied: false, needed: buffer.length + 1 }) }],
    ["a size that was not copied", { security: (_handle: bigint, buffer: Uint8Array) => ({ copied: true, needed: buffer.length + 1 }) }],
  ] as [string, Partial<WindowsHeldPermissionApi>][])("%s is unknown, and the object is closed", (_name, change) => {
    const w = windows(change);
    expect(w.read("C:\\k", false)).toBe("unknown");
    expect(w.held.size).toBe(0);
  });

  test("a folder must not pass as a file, nor a file as a folder", () => {
    expect(windows().read("C:\\a", true)).toBe("unknown");
    expect(windows({ heldAttributes: () => FOLDER }).read("C:\\a", true)).toBeObject();
  });

  test("an object that cannot be opened is unknown, and a call that throws still closes it", () => {
    const closed = windows({ open: () => null });
    expect(closed.read("C:\\a", false)).toBe("unknown");
    expect(closed.calls).toEqual(["drive C:\\"]);
    const thrown = windows({ security: () => { throw new Error("fixture"); } });
    expect(() => thrown.read("C:\\a", false)).toThrow("fixture");
    expect(thrown.held.size).toBe(0);
  });

  test("a long list is read again with the size that Windows names", () => {
    const long = descriptor(6000), sizes: number[] = [];
    const w = windows({ security(_handle, buffer) { sizes.push(buffer.length); if (buffer.length < long.length) return { copied: false, needed: long.length }; buffer.set(long); return { copied: true, needed: long.length }; } });
    expect(w.read("C:\\a", false)).toBeObject();
    expect(sizes).toEqual([4096, long.length]);
  });

  test("names that Windows takes for a device are left alone", () => {
    for (const path of ["C:\\NUL", "C:\\a\\con", "C:\\a\\nul.txt", "C:\\COM1\\file", "C:\\lpt\u00b9", "\\\\?\\C:\\aux"]) expect(plainWindowsDrivePath(path), path).toBeNull();
    for (const path of ["C:\\null", "C:\\console", "C:\\com", "C:\\com10", "C:\\a\\my con"]) expect(plainWindowsDrivePath(path), path).not.toBeNull();
  });
});
