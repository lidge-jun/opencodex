import { afterEach, describe, expect, test } from "bun:test";
import {
  setWindowsNativeAclSourceForTests, setWindowsOwnerAclAsyncRunnerForTests, setWindowsOwnerAclRunnerForTests,
  refusedWindowsEntry, verifyWindowsEntriesAcl, verifyWindowsEntriesAclAsync, verifyWindowsPrivateEntries,
  windowsEntriesAclMatches, windowsOwnerAclTimedOut, withWindowsOwnerAclTimeouts, type WindowsAclEntry, type WindowsAclPolicy, type WindowsOwnerAclResult,
} from "../../src/lib/windows-owner-acl";
import type { WindowsPermissionEntry, WindowsPermissionRead, WindowsSecurityDescriptor } from "../../src/lib/windows-file-permissions";

const USER = "S-1-5-21-9-9-9-1001", OTHER = "S-1-5-21-9-9-9-2002", SYSTEM = "S-1-5-18", ADMINISTRATORS = "S-1-5-32-544";
const USERS = "S-1-5-32-545", CREATOR = "S-1-3-0", INSTALLER = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";
const FULL = 0x1f01ff, READ = 0x1200a9;
const allow = (sid: string, mask = FULL, flags = 0): WindowsPermissionEntry => ({ type: 0, flags, mask, sid });
const deny = (sid: string, mask = FULL, flags = 0): WindowsPermissionEntry => ({ type: 1, flags, mask, sid });
const list = (entries: WindowsPermissionEntry[], more: Partial<WindowsSecurityDescriptor> = {}): WindowsSecurityDescriptor =>
  ({ ownerSid: USER, protected: true, list: "present", entries, ...more });
const at = (name: string, policy?: WindowsAclPolicy, directory = false): WindowsAclEntry => ({ path: "C:\\home\\" + name, directory, policy });

/** What the PowerShell reader prints for these lists. */
function printed(reads: readonly WindowsSecurityDescriptor[], administrators = false): string {
  return ["U|" + USER + "|" + USER + "|" + (administrators ? "True" : "False"), ...reads.flatMap((read, index) => [
    ["E", index, read.ownerSid, 0x8004 | (read.protected ? 0x1000 : 0), read.list === "missing" ? -1 : read.entries.length].join("|"),
    ...read.entries.map(entry => ["A", index, entry.type, entry.flags, entry.mask | 0, entry.sid, "False"].join("|")),
  ]), "END", ""].join("\n");
}

let calls: { paths: string[]; timeoutMs: number }[] = [];
function use(native: (path: string) => WindowsPermissionRead, powerShell: WindowsOwnerAclResult | null = null, userSid = () => USER) {
  calls = [];
  const run = (entries: readonly { path: string }[], timeoutMs: number): WindowsOwnerAclResult => {
    calls.push({ paths: entries.map(entry => entry.path), timeoutMs });
    if (!powerShell) throw new Error("PowerShell must not start");
    return powerShell;
  };
  setWindowsNativeAclSourceForTests({ userSid, read: native });
  setWindowsOwnerAclRunnerForTests(run);
  setWindowsOwnerAclAsyncRunnerForTests(async (entries, timeoutMs) => run(entries, timeoutMs));
}
const accepted = (reads: readonly WindowsSecurityDescriptor[]): WindowsOwnerAclResult => ({ success: true, timedOut: false, stdout: printed(reads) });
const both = async (entries: WindowsAclEntry[], timeoutMs = 5_000) => {
  const sync = verifyWindowsEntriesAcl(entries, timeoutMs), async = await verifyWindowsEntriesAclAsync(entries, timeoutMs);
  expect(async).toBe(sync);
  return sync;
};
afterEach(() => {
  setWindowsNativeAclSourceForTests(null);
  setWindowsOwnerAclRunnerForTests(null);
  setWindowsOwnerAclAsyncRunnerForTests(null);
});

describe("permission checks that this process can read itself", () => {
  test("a clear pass under every policy starts no process", async () => {
    const lists: Record<string, WindowsSecurityDescriptor> = {
      file: list([allow(USER)]), folder: list([allow(USER, FULL, 3), allow(SYSTEM, FULL, 3)]),
      own: list([allow(USER, FULL, 0x13), allow(USERS, READ, 0x13)], { protected: false }),
      volume: list([allow(SYSTEM, FULL, 3), allow("S-1-5-11", 0x100004), allow("S-1-5-11", 0x10000, 0xb)], { ownerSid: INSTALLER }),
      machine: list([allow(SYSTEM), allow(ADMINISTRATORS), allow(USERS, READ)], { ownerSid: ADMINISTRATORS }),
    };
    use(path => lists[path.split("\\").pop()!]!);
    const entries = [at("file"), at("file", "private"), at("folder", "private", true), at("folder", "private-runtime-directory", true),
      at("own", "write-private", true), at("volume", "trusted-ancestry", true), at("machine", "machine-write-private"),
      at("machine", "machine-trusted-ancestry", true)];
    expect(await both(entries)).toBe(true);
    expect(refusedWindowsEntry(entries, 5_000)).toBeNull();
    expect(verifyWindowsPrivateEntries([at("file")], 5_000)).toBe(true);
    expect(calls).toEqual([]);
  });

  test.each([
    ["an entry type it does not know", "unknown"],
    ["no reader on this host", "unavailable"],
    ["an owner it cannot read", list([allow(USER)], { ownerSid: null })],
    ["no permission list", list([], { list: "missing" })],
    ["Administrators as owner, which depends on the token", list([allow(USER)], { ownerSid: ADMINISTRATORS })],
    ["another account in the list", list([allow(USER), allow(OTHER, READ)])],
    ["inherited permissions", list([allow(USER, FULL, 0x10)], { protected: false })],
    ["an empty list", list([])],
  ] as const)("%s leaves the decision to PowerShell", async (_name, read) => {
    for (const answer of [true, false]) {
      use(() => read, { ...accepted([list([allow(USER)])]), success: answer });
      expect(await both([at("file", "private")])).toBe(answer);
      expect(calls.map(call => call.paths)).toEqual([["C:\\home\\file"], ["C:\\home\\file"]]);
    }
  });

  test("a failed account lookup or read leaves the decision to PowerShell", async () => {
    use(() => list([allow(USER)]), accepted([list([allow(USER)])]), () => { throw new Error("no token"); });
    expect(await both([at("file")])).toBe(true);
    expect(calls).toHaveLength(2);
    use(() => { throw new Error("gone"); }, { success: false, timedOut: false, stdout: "" });
    expect(await both([at("file")])).toBe(false);
    expect(calls).toHaveLength(2);
  });

  test("one entry without a clear pass sends the whole batch to one PowerShell read, which names it", async () => {
    const good = list([allow(USER)]), bad = list([allow(USER), allow(USERS, FULL)]);
    use(path => path.endsWith("b") ? bad : good, accepted([good, bad, good]));
    const entries = [at("a"), at("b"), at("c")];
    expect(await both(entries)).toBe(false);
    expect(refusedWindowsEntry(entries, 5_000)).toBe(1);
    expect(calls.map(call => call.paths.length)).toEqual([3, 3, 3]);
  });

  test.each([
    "\\\\server\\share\\file", "\\\\?\\UNC\\server\\share\\file", "\\\\.\\C:\\home\\file", "C:\\home\\file:stream", "C:\\home\\file.",
    "C:\\home \\file", "C:\\home\\..\\file", "C:\\home\\\\file", "C:/home/file", "home\\file", "C:file", "",
  ])("a path both readers might take differently goes to PowerShell: %s", async path => {
    let reads = 0;
    use(() => { reads++; return list([allow(USER)]); }, accepted([list([allow(USER)])]));
    expect(await both([{ path, directory: false }])).toBe(true);
    expect(reads).toBe(0);
    expect(calls).toHaveLength(2);
  });

  test("plain and extended drive paths are read here", async () => {
    use(() => list([allow(USER, FULL, 3)]));
    for (const path of ["C:\\", "\\\\?\\C:\\home\\", "\\\\?\\C:\\home\\a b\\c.d\\" + "x".repeat(300)]) {
      expect(await both([{ path, directory: true }])).toBe(true);
    }
  });

  test("a long name with a refused character is decided at once", () => {
    use(() => list([allow(USER)]), { success: false, timedOut: false, stdout: "" });
    const started = performance.now();
    expect(verifyWindowsEntriesAcl([{ path: "C:\\" + "a".repeat(30_000) + ":", directory: false }], 5_000)).toBe(false);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  test("reading that takes longer than the limit is a failed check and starts nothing", async () => {
    use(() => { Bun.sleepSync(15); return list([allow(USER)]); }, accepted([list([allow(USER)])]));
    expect(await both([at("file")], 5)).toBe(false);
    expect(refusedWindowsEntry([at("file")], 5)).toBeUndefined();
    expect(verifyWindowsPrivateEntries([at("file")], 5)).toBe(false);
    expect(calls).toEqual([]);
  });

  test("both readers share one limit, which is never above five seconds", async () => {
    use(() => { Bun.sleepSync(40); return "unknown"; }, accepted([list([allow(USER)])]));
    for (const [asked, most] of [[60_000, 4_961], [1_000, 961]] as const) {
      expect(await both([at("file")], asked)).toBe(true);
      expect(refusedWindowsEntry([at("file")], asked)).toBeNull();
      expect(verifyWindowsPrivateEntries([at("file")], asked)).toBe(true);
      expect(calls).toHaveLength(4);
      for (const { timeoutMs } of calls.splice(0)) { expect(timeoutMs).toBeLessThanOrEqual(most); expect(timeoutMs).toBeGreaterThan(most - 700); }
    }
  });

  test("no read starts when the time was over before its turn came", async () => {
    let reads = 0;
    use(() => { reads++; return list([allow(USER)]); });
    const asked = verifyWindowsEntriesAclAsync([at("file")], 10);
    Bun.sleepSync(30);
    expect(await asked).toBe(false);
    expect(reads).toBe(0);
    expect(calls).toEqual([]);
  });

  test("no further read starts when an earlier one of the same check used up the time", async () => {
    let reads = 0;
    use(() => { reads++; Bun.sleepSync(130); return list([allow(USER)]); }, accepted([list([allow(USER)]), list([allow(USER)])]));
    const entries = [at("first"), at("second")], ways: [string, () => unknown, unknown][] = [
      ["whole batch", () => verifyWindowsEntriesAcl(entries, 100), false], ["refused entry", () => refusedWindowsEntry(entries, 100), undefined],
      ["private", () => verifyWindowsPrivateEntries(entries, 100), false], ["asynchronous", () => verifyWindowsEntriesAclAsync(entries, 100), false]];
    for (const [way, ask, refused] of ways) {
      reads = 0;
      const [answer, timedOut] = await withWindowsOwnerAclTimeouts(async () => [await ask(), windowsOwnerAclTimedOut()]);
      expect({ way, reads, answer, timedOut }).toEqual({ way, reads: 1, answer: refused, timedOut: true });
    }
    expect(calls).toEqual([]);
  });

  test("the time to set up the reader counts, with a reader and without one", async () => {
    let reads = 0;
    const entries = [at("file")], reader = { userSid: () => USER, read: () => { reads++; return list([allow(USER)]); } };
    const ways: [() => unknown, unknown][] = [[() => verifyWindowsEntriesAcl(entries, 100), false], [() => refusedWindowsEntry(entries, 100), undefined],
      [() => verifyWindowsPrivateEntries(entries, 100), false], [() => verifyWindowsEntriesAclAsync(entries, 100), false]];
    use(() => "unknown", accepted([list([allow(USER)])]));
    for (const found of [reader, null]) {
      setWindowsNativeAclSourceForTests(() => { Bun.sleepSync(130); return found; });
      for (const [ask, refused] of ways) {
        const [answer, timedOut] = await withWindowsOwnerAclTimeouts(async () => [await ask(), windowsOwnerAclTimedOut()]);
        expect({ answer, timedOut, reads, started: calls.length }).toEqual({ answer: refused, timedOut: true, reads: 0, started: 0 });
      }
    }
    setWindowsNativeAclSourceForTests(() => { Bun.sleepSync(40); return null; });
    expect(await both(entries)).toBe(true);
    expect(calls).toHaveLength(2);
    for (const { timeoutMs } of calls) { expect(timeoutMs).toBeLessThanOrEqual(4_961); expect(timeoutMs).toBeGreaterThan(4_000); }
  });

  test("nothing remembered about the folders outlives a pause", async () => {
    const steps: string[] = [];
    use(() => "unknown");
    setWindowsNativeAclSourceForTests({ userSid: () => USER, read: () => { steps.push("read"); return list([allow(USER)]); }, forget: () => { steps.push("forget"); } });
    expect(await verifyWindowsEntriesAclAsync(Array.from({ length: 130 }, (_, i) => at("f" + i)), 5_000)).toBe(true);
    expect(steps.flatMap((step, i) => step === "forget" ? [i] : [])).toEqual([64, 129]);
  });

  test("reading that ran out of time counts as a timeout of its own operation, once", async () => {
    const ask = (read: () => WindowsPermissionRead) => { use(read, accepted([list([allow(USER)])])); return withWindowsOwnerAclTimeouts(async () => {
      await verifyWindowsEntriesAclAsync([at("file")], 5); return windowsOwnerAclTimedOut(); }); };
    expect(await Promise.all([ask(() => { Bun.sleepSync(15); return list([allow(USER)]); })])).toEqual([true]);
    use(() => list([allow(USER, FULL)]));
    expect(withWindowsOwnerAclTimeouts(() => { verifyWindowsEntriesAcl([at("file")], 5_000); return windowsOwnerAclTimedOut(); })).toBe(false);
    use(() => list([allow(OTHER)]), { success: false, timedOut: false, stdout: "" });
    expect(withWindowsOwnerAclTimeouts(() => { verifyWindowsEntriesAcl([at("file")], 5_000); return windowsOwnerAclTimedOut(); })).toBe(false);
  });

  test("a right in the highest bit is refused here as in PowerShell", async () => {
    const high = list([allow(USER), allow(SYSTEM, 0x80000000)]);
    use(() => high, accepted([high]));
    expect(await both([at("file", "private")])).toBe(false);
    expect(calls).toHaveLength(2);
  });

  test("the reader is told whether the caller means a file or a folder", async () => {
    const asked: string[] = [];
    setWindowsOwnerAclAsyncRunnerForTests(null);
    use(() => "unknown");
    setWindowsNativeAclSourceForTests({ userSid: () => USER, read: (path, directory) => { asked.push(path + " " + directory); return list([allow(USER, FULL, directory ? 3 : 0)]); } });
    expect(await both([at("file"), at("folder", "private", true)])).toBe(true);
    expect(asked).toEqual(["C:\\home\\file false", "C:\\home\\folder true", "C:\\home\\file false", "C:\\home\\folder true"]);
  });

  test("an asynchronous check lets other work run, once at least and between batches", async () => {
    let turns = 0, counting = true;
    const tick = () => { if (counting) { turns++; setImmediate(tick); } };
    use(() => list([allow(USER)]));
    setImmediate(tick);
    expect(await verifyWindowsEntriesAclAsync(Array.from({ length: 512 }, (_, i) => at("f" + i)), 5_000)).toBe(true);
    expect(turns).toBeGreaterThanOrEqual(5);
    turns = 0;
    expect(await verifyWindowsEntriesAclAsync([at("one")], 5_000)).toBe(true);
    expect(turns).toBeGreaterThanOrEqual(1);
    counting = false;
  });

  test("it never passes a list that the PowerShell rules refuse", () => {
    // A fixed sequence, so a failure can be repeated.
    let seed = 20261222;
    const next = (n: number) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n; };
    const pick = <T>(values: readonly T[]): T => values[next(values.length)]!;
    const sids = [USER, USER, USER, OTHER, SYSTEM, ADMINISTRATORS, USERS, CREATOR, INSTALLER, "S-1-1-0", "S-1-5-11", "S-1-3-4"];
    const masks = [FULL, FULL, READ, 0, 2, 4, 6, 0x10000, 0x40000, 0x80000, 0x10000000, 0x40000000, 0x80000000, 0x1f01fe, 0x100004];
    const policies: WindowsAclPolicy[] = ["private", "private-runtime-directory", "write-private", "trusted-ancestry", "machine-write-private", "machine-trusted-ancestry"];
    let native = 0, refused = 0;
    for (let i = 0; i < 20_000; i++) {
      const read = list(Array.from({ length: next(4) }, () => ({ type: next(6) === 0 ? 1 : 0, flags: pick([0, 0, 3, 3, 8, 0xb, 0x10, 0x13]), mask: pick(masks), sid: pick(sids) })),
        { ownerSid: pick([USER, USER, USER, OTHER, SYSTEM, ADMINISTRATORS, INSTALLER]), protected: next(3) > 0, list: next(20) === 0 ? "missing" : "present" });
      const shown = read.list === "missing" ? { ...read, entries: [] } : read;
      const entry = at("x", pick(policies), next(2) === 0);
      use(() => shown, { success: false, timedOut: false, stdout: "" });
      const here = verifyWindowsEntriesAcl([entry], 5_000), there = windowsEntriesAclMatches(printed([shown]), [entry]);
      if (here && !there) throw new Error("passed a refused list: " + JSON.stringify({ shown, entry }));
      if (here) native++;
      if (!there) refused++;
    }
    expect(native).toBeGreaterThan(1_000);
    expect(refused).toBeGreaterThan(1_000);
  });
});
