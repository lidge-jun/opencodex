import { expect, spyOn, test } from "bun:test";
import * as ffi from "bun:ffi";
import { selfHolderIdentity, startIdentityOf } from "../../src/lib/process-holder.mjs";
import { setTrustedWindowsSystemDirectoryResolverForTests } from "../../src/lib/windows-elevation";
import * as windows from "../../src/service/windows-process-native";
import * as sid from "../../src/codex/windows-current-sid";

test("Windows ARM64 reads live same-user holder and child ticks without enabling service stop", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const arch = Object.getOwnPropertyDescriptor(process, "arch")!;
  const child = process.pid + 1;
  // Each OpenProcess returns a fresh handle distinct from the PID.
  const opened: number[] = [], closed: number[] = [], terminated: number[] = [];
  const target = (handle: number) => opened[handle - 1];
  let foreign = false, exited = false, denied = false;
  const owner = spyOn(sid, "readWindowsCurrentSid").mockImplementation(api => {
    const handle = api.openProcessToken(8, new BigUint64Array(1));
    return foreign && target(handle) === child ? "S-1-5-21-2" : "S-1-5-21-1";
  });
  const symbols = {
    OpenProcess: (_access: number, _inherit: number, pid: number) => denied ? 0 : opened.push(pid),
    GetLastError: () => 5,
    CloseHandle: (handle: number) => { closed.push(handle); },
    GetCurrentProcess: () => -1,
    OpenProcessToken: (handle: number) => handle,
    WaitForSingleObject: () => exited ? 0 : 0x102,
    TerminateProcess: (handle: number) => { terminated.push(handle); return 1; },
    GetProcessTimes(handle: number, creation: ffi.Pointer) {
      const times = new BigUint64Array(ffi.toArrayBuffer(creation, 0, 8));
      times[0] = 133_000_000_000_000_007n + (target(handle) === child ? 10n : 0n);
      return 1;
    },
  };
  const load = spyOn(require("bun:ffi") as typeof ffi, "dlopen").mockImplementation((() => ({ symbols })) as never);
  setTrustedWindowsSystemDirectoryResolverForTests(() => "C:\\Windows\\System32");
  try {
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    Object.defineProperty(process, "arch", { ...arch, value: "arm64" });
    windows.resetWindowsProcessCacheForTests();
    const holder = () => selfHolderIdentity({ ownScope: { host: "machine" } }).startTime;
    const check = () => {
      expect(holder()).toBe("win32:637911232000000000");
      expect(startIdentityOf(child)).toBe("win32:637911232000000010");
      expect(windows.windowsProcessNative()).toBeNull();
    };
    check();
    require("../../src/lib/process-holder-native");
    check();
    const native = windows.windowsOwnedProcessNative()!;
    const ticks = 637_911_232_000_000_010n;
    const ms = native.creationTime(child);
    expect(ms).toBe(1_655_526_400_000);
    // A millisecond match is insufficient even for an untyped caller.
    expect(native.terminate(child, ms as unknown as bigint)).toEqual({ status: "unavailable" });
    expect(native.terminate(child, ticks - 10n)).toEqual({ status: "reused" });
    foreign = true;
    expect(startIdentityOf(child)).toBeUndefined();
    expect(native.terminate(child, ticks)).toEqual({ status: "owner-unverified" });
    foreign = false;
    exited = true;
    expect(startIdentityOf(child)).toBeUndefined();
    expect(native.terminate(child, ticks)).toEqual({ status: "gone" });
    exited = false;
    denied = true;
    expect(native.terminate(child, ticks)).toEqual({ status: "denied" });
    denied = false;
    expect(terminated).toEqual([]);
    expect(native.terminate(child, ticks)).toEqual({ status: "terminated" });
    expect(terminated).toEqual([opened.length]);
    expect(opened.slice(0, 4)).toEqual([process.pid, child, process.pid, child]);
    expect(opened.slice(4)).toEqual(Array(7).fill(child));
    expect(closed).toEqual(opened.map((_, index) => index + 1));
    for (const [, definitions] of load.mock.calls) {
      expect(definitions).not.toHaveProperty("OpenSCManagerW");
      expect(definitions).not.toHaveProperty("GetExitCodeProcess");
    }
    expect(load.mock.calls.some(([, definitions]) => "TerminateProcess" in definitions)).toBe(true);
    expect(windows.windowsProcessNative()).toBeNull();

    windows.resetWindowsProcessCacheForTests();
    load.mockImplementation(() => { throw new Error("DLL unavailable"); });
    expect(holder()).toBeUndefined();
    expect(startIdentityOf(child)).toBeUndefined();
    expect(windows.windowsProcessNative()).toBeNull();
  } finally {
    Object.defineProperty(process, "arch", arch);
    Object.defineProperty(process, "platform", platform);
    load.mockRestore();
    owner.mockRestore();
    setTrustedWindowsSystemDirectoryResolverForTests(null);
    windows.resetWindowsProcessCacheForTests();
  }
});

test.if(process.platform === "win32" && (process.arch === "arm64" || process.arch === "x64"))(
  "native Windows reads stable creation identities for the holder and its live child", async () => {
    const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], {
      stdio: ["ignore", "ignore", "ignore"], windowsHide: true,
    });
    try {
      const holder = selfHolderIdentity().startTime;
      const start = startIdentityOf(child.pid);
      expect(holder).toMatch(/^win32:[1-9]\d+0$/);
      expect(start).toMatch(/^win32:[1-9]\d+0$/);
      expect(startIdentityOf(process.pid)).toBe(holder);
      expect(startIdentityOf(child.pid)).toBe(start);
      if (process.arch === "arm64") expect(windows.windowsProcessNative()).toBeNull();
      const native = windows.windowsOwnedProcessNative()!;
      const ticks = BigInt(start!.slice("win32:".length));
      expect(native.terminate(child.pid, ticks - 10n)).toEqual({ status: "reused" });
      expect(startIdentityOf(child.pid)).toBe(start);
      expect(native.terminate(child.pid, ticks)).toEqual({ status: "terminated" });
      await child.exited;
      expect(native.sameUserIdentity(child.pid)).toBeNull();
    } finally {
      child.kill();
      await child.exited;
    }
  },
);
