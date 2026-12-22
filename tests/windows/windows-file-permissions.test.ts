import { describe, expect, test } from "bun:test";
import { judgeWindowsFilePermissions as judge, parseWindowsSecurityDescriptor as parse, readWindowsFilePermissions } from "../../src/lib/windows-file-permissions";

const USER = "S-1-5-21", USERS = "S-1-5-32";
function sid(sub: number): number[] { return [1, 1, 0, 0, 0, 0, 0, 5, sub, 0, 0, 0]; }
function fixture(options: { flags?: number; protected?: boolean; missing?: boolean; entries?: [number, number, number, number][]; owner?: number } = {}): Uint8Array {
  const entries = options.entries ?? [[0, options.flags ?? 0, 0x1f01ff, 21]];
  const bytes = new Uint8Array(32 + (options.missing ? 0 : 8 + entries.length * 20));
  const v = new DataView(bytes.buffer);
  bytes[0] = 1; v.setUint16(2, 0x8000 | (options.protected === false ? 0 : 0x1000) | (options.missing ? 0 : 4), true);
  v.setUint32(4, 20, true); bytes.set(sid(options.owner ?? 21), 20);
  if (!options.missing) {
    v.setUint32(16, 32, true); bytes[32] = 2; v.setUint16(34, bytes.length - 32, true); v.setUint16(36, entries.length, true);
    entries.forEach(([type, flags, mask, principal], i) => {
      const at = 40 + 20 * i; bytes[at] = type; bytes[at + 1] = flags;
      v.setUint16(at + 2, 20, true); v.setUint32(at + 4, mask, true); bytes.set(sid(principal), at + 8);
    });
  }
  return bytes;
}

describe("permission descriptor", () => {
  test("file and folder entries", () => {
    const parsed = parse(fixture());
    expect(parsed).toEqual({ ownerSid: USER, protected: true, list: "present", entries: [{ type: 0, flags: 0, mask: 0x1f01ff, sid: USER }] });
    expect(judge(parsed, USER, "file")).toEqual({ state: "private", ownerIsUser: true });
    expect(judge(parsed, USER, "folder").state).toBe("other");
    expect(judge(parse(fixture({ flags: 3 })), USER, "folder").state).toBe("private");
  });
  test("inherited, absent and empty lists", () => {
    expect(judge(parse(fixture({ protected: false, flags: 16 })), USER, "file").state).toBe("other");
    expect(judge(parse(fixture({ entries: [] })), USER, "file")).toEqual({ state: "no-access", ownerIsUser: true });
    expect(judge(parse(fixture({ missing: true })), USER, "file").state).toBe("other");
  });
  test("additional and denied entries", () => {
    const extra = parse(fixture({ entries: [[0, 0, 0x1f01ff, 21], [0, 0, 1, 32]] }));
    expect(judge(extra, USER, "file").state).toBe("other");
    expect(judge(extra, USER, "file", [USERS]).state).toBe("private");
    expect(judge(parse(fixture({ entries: [[0, 0, 0x1f01ff, 21], [1, 0, 1, 21]] })), USER, "file").state).toBe("other");
    expect(judge(parse(fixture({ owner: 32 })), USER, "file").ownerIsUser).toBe(false);
  });
  test("unknown entry type and every truncated length", () => {
    expect(parse(fixture({ entries: [[5, 0, 1, 21]] }))).toBe("unknown");
    const valid = fixture();
    for (let i = 0; i < valid.length; i++) expect(parse(valid.subarray(0, i))).toBe("unknown");
  });
  test("malformed offsets and lengths are rejected", () => {
    for (const [offset, value] of [[4, 0xfffffffc], [8, 0xfffffffc], [12, 20], [16, 0xfffffffc]] as const) {
      const bytes = fixture(); new DataView(bytes.buffer).setUint32(offset, value, true);
      expect(parse(bytes)).toBe("unknown");
    }
    const invalidSid = fixture(); invalidSid[21] = 16;
    expect(parse(invalidSid)).toBe("unknown");
    const invalidAce = fixture(); new DataView(invalidAce.buffer).setUint16(42, 24, true);
    expect(parse(invalidAce)).toBe("unknown");
  });
  test("reader failures are unknown", () => {
    expect(readWindowsFilePermissions("file", () => { throw new Error(); })).toBe("unknown");
    expect(readWindowsFilePermissions("file", () => parse(fixture()))).toEqual(parse(fixture()));
    if (process.platform !== "win32" || process.arch !== "x64") expect(readWindowsFilePermissions("file")).toBe("unavailable");
  });
});
