import { describe, expect, test } from "bun:test";
import { dlopen, ptr, toArrayBuffer, type Pointer } from "bun:ffi";
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { childGoneWithCalls, windowsCodexCliChildGone, type WindowsLifetimeCalls } from "../../src/codex/windows-cli-recovery";
import { securityAttributes, wide, WindowsChildNative } from "../../src/codex/windows-cli-child-native";
import { cleanupUnstartedWindowsChild, startWindowsCliChildWithNative, type WindowsCliChild } from "../../src/codex/windows-cli-child";
import { nativeCodexCliJobPath } from "../../src/codex/windows-nt-object";
import { queryWindowsFixtureObjectName } from "../fixtures/windows-cli-child-object-name";

const windows = process.platform === "win32" && process.arch === "x64";
const NO_PROCESS = 0x7ffffffc; // Windows never hands out a number this high.
const toBuffer = (address: unknown, length: number): ArrayBuffer => toArrayBuffer(address as Pointer, 0, length);
const jobName = () => "Global\\ocx-cli-" + crypto.randomUUID();

describe("whether the child of an earlier update is gone", () => {
  const SUCCESS = 0, NAME_NOT_FOUND = 0xc0000034, UNKNOWN_PROCESS = 0xc000000b;
  const decide = (job: number, process: number, more: { active?: number; query?: number; times?: number; wait?: number; created?: bigint } = {}) => {
    const closed: bigint[] = [], given: bigint[] = [], opened = (status: number, handle: bigint) => (output: unknown) => {
      if (status === SUCCESS) { given.push(handle); new DataView(toBuffer(output, 8)).setBigUint64(0, handle, true); }
      return status | 0;
    };
    const calls = {
      NtOpenJobObject: opened(job, 7n), NtOpenProcess: opened(process, 8n),
      QueryInformationJobObject: (_job: bigint, _kind: number, output: unknown) => {
        new DataView(toBuffer(output, 48)).setUint32(40, more.active ?? 0, true); return more.query ?? 1;
      },
      GetProcessTimes: (_process: bigint, created: unknown) => {
        new DataView(toBuffer(created, 8)).setBigUint64(0, more.created ?? 5n, true); return more.times ?? 1;
      },
      WaitForSingleObject: () => more.wait ?? 258, CloseHandle: (handle: bigint) => { closed.push(handle); return 1; },
    } as unknown as WindowsLifetimeCalls;
    const gone = childGoneWithCalls(calls, 1234, "5", "Global\\ocx-cli-12345678-1234-1234-1234-123456789abc");
    expect(closed.toSorted()).toEqual(given.toSorted()); // Every handle that Windows gave is closed, once.
    return gone;
  };

  test("only an unknown name and an unknown process number mean that it does not exist", () => {
    expect(decide(NAME_NOT_FOUND, UNKNOWN_PROCESS)).toBe(true);
    expect(decide(SUCCESS, UNKNOWN_PROCESS)).toBe(true);
    // Path not found, access denied, wrong type, invalid parameter, no memory, and answers that are no error.
    for (const status of [0xc000003a, 0xc0000022, 0xc0000024, 0xc000000d, 0xc0000017, 0x40000000, 0x103]) {
      expect({ status, job: decide(status, UNKNOWN_PROCESS) }).toEqual({ status, job: false });
      expect({ status, process: decide(NAME_NOT_FOUND, status) }).toEqual({ status, process: false });
    }
    // The answer to one question is no answer to the other.
    expect(decide(UNKNOWN_PROCESS, UNKNOWN_PROCESS)).toBe(false);
    expect(decide(NAME_NOT_FOUND, NAME_NOT_FOUND)).toBe(false);
  });

  test("a Job with processes, a running process and a failed look keep it", () => {
    expect(decide(SUCCESS, UNKNOWN_PROCESS, { active: 1 })).toBe(false);
    expect(decide(SUCCESS, UNKNOWN_PROCESS, { query: 0 })).toBe(false);
    expect(decide(NAME_NOT_FOUND, SUCCESS)).toBe(false);
    expect(decide(NAME_NOT_FOUND, SUCCESS, { times: 0 })).toBe(false);
    expect(decide(NAME_NOT_FOUND, SUCCESS, { wait: 0 })).toBe(true);
    expect(decide(NAME_NOT_FOUND, SUCCESS, { created: 6n })).toBe(true);
  });

  test("only the name of a Codex update has a native path", () => {
    expect(nativeCodexCliJobPath("Global\\ocx-cli-12345678-1234-1234-1234-123456789abc")).toBe("\\BaseNamedObjects\\ocx-cli-12345678-1234-1234-1234-123456789abc");
    for (const name of ["ocx-cli-12345678-1234-1234-1234-123456789abc", "Local\\ocx-cli-12345678-1234-1234-1234-123456789abc", "Global\\other", "Global\\ocx-cli-..\\x"]) {
      expect(() => nativeCodexCliJobPath(name)).toThrow("windows_job_name");
    }
  });
});

describe.skipIf(!windows)("the Job of a Codex update, here and in released versions", () => {
  const load = () => dlopen("kernel32.dll", {
    CreateJobObjectW: { args: ["ptr", "ptr"], returns: "u64" }, OpenJobObjectW: { args: ["u32", "i32", "ptr"], returns: "u64" },
    AssignProcessToJobObject: { args: ["u64", "u64"], returns: "i32" }, OpenProcess: { args: ["u32", "i32", "u32"], returns: "u64" },
    CloseHandle: { args: ["u64"], returns: "i32" }, LocalFree: { args: ["ptr"], returns: "ptr" },
    ProcessIdToSessionId: { args: ["u32", "ptr"], returns: "i32" },
  });
  /** As released versions create it. */
  const createThroughKernel32 = (kernel: ReturnType<typeof load>["symbols"], name: string): bigint => {
    const native = new WindowsChildNative(), descriptor = native.privateDescriptor(), text = wide(name), security = securityAttributes(false, descriptor);
    try { return BigInt(kernel.CreateJobObjectW(ptr(security), ptr(text))); }
    finally { native.k.LocalFree!(descriptor as never); native.dispose(); }
  };
  /** A child in a Job of this name. It ends when the test says so, also after a failed check. */
  const start = (name: string): { child: WindowsCliChild; end: () => Promise<boolean> } => {
    const gate = join(tmpdir(), "ocx-job-gate-" + crypto.randomUUID());
    const child = startWindowsCliChildWithNative({ executable: process.execPath, args: ["-e", "while (!require('fs').existsSync(" + JSON.stringify(gate) + ")) await Bun.sleep(10)"],
      cwd: process.cwd(), env: { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP }, policy: "installer", recoveryJobName: name }, new WindowsChildNative());
    return { child, end: async () => {
      writeFileSync(gate, "");
      try { return child.process ? (await child.wait()).terminal : await cleanupUnstartedWindowsChild(child); } finally { rmSync(gate, { force: true }); }
    } };
  };
  const describeHandle = (handle: bigint) => {
    const nt = dlopen("ntdll.dll", { NtQueryObject: { args: ["u64", "i32", "ptr", "u32", "ptr"], returns: "i32" } });
    const advapi = dlopen("advapi32.dll", { GetKernelObjectSecurity: { args: ["u64", "u32", "ptr", "u32", "ptr"], returns: "i32" } });
    try {
      const basic = Buffer.alloc(56), size = Buffer.alloc(4), security = Buffer.alloc(4096); // OBJECT_BASIC_INFORMATION
      expect(Number(nt.symbols.NtQueryObject(handle, 0, ptr(basic), basic.length, ptr(size)))).toBe(0);
      // Owner, group, permission list and integrity label.
      expect(advapi.symbols.GetKernelObjectSecurity(handle, 0x17, ptr(security), security.length, ptr(size))).not.toBe(0);
      // Only a digest: the descriptor names the account, and a failed comparison is printed.
      return { attributes: basic.readUInt32LE(0), access: "0x" + basic.readUInt32LE(4).toString(16),
        security: new Bun.CryptoHasher("sha256").update(security.subarray(0, size.readUInt32LE())).digest("hex") };
    } finally { nt.close(); advapi.close(); }
  };

  test("a Job from a released version is found by this one", async () => {
    const lib = load(), kernel = lib.symbols, session = Buffer.alloc(4), name = jobName(), job = createThroughKernel32(kernel, name);
    const live = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    const process_ = BigInt(kernel.OpenProcess(0x101, 0, live.pid)); // Terminate and set quota, which a Job needs.
    try {
      kernel.ProcessIdToSessionId(process.pid, ptr(session));
      expect(kernel.AssignProcessToJobObject(job, process_)).toBe(1);
      // The process number is unknown, so only the Job can say that something still runs.
      expect(windowsCodexCliChildGone(NO_PROCESS, "1", name)).toBe(false);
      expect(windowsCodexCliChildGone(NO_PROCESS, "1", jobName())).toBe(true);
      console.log("session " + session.readUInt32LE() + ", released Job " + queryWindowsFixtureObjectName(job));
      expect(queryWindowsFixtureObjectName(job)?.endsWith(nativeCodexCliJobPath(name))).toBe(true);
      live.kill(); await live.exited;
      for (let i = 0; i < 1_000 && !windowsCodexCliChildGone(NO_PROCESS, "1", name); i++) await Bun.sleep(10);
      expect(windowsCodexCliChildGone(NO_PROCESS, "1", name)).toBe(true);
    } finally { live.kill(); await live.exited; kernel.CloseHandle(process_); kernel.CloseHandle(job); lib.close(); }
  }, 30_000);

  test("a Job from this version is found by a released one", async () => {
    const lib = load(), kernel = lib.symbols, name = jobName(), text = wide(name), { child, end } = start(name);
    try {
      expect(child.setupFailure).toBeNull();
      const seen = BigInt(kernel.OpenJobObjectW(4, 0, ptr(text)));
      expect(seen).not.toBe(0n);
      const names = [queryWindowsFixtureObjectName(seen), queryWindowsFixtureObjectName(child.job)];
      kernel.CloseHandle(seen);
      expect(names[0]).toBe(names[1]!);
      expect(windowsCodexCliChildGone(NO_PROCESS, "1", name)).toBe(false);
      expect(windowsCodexCliChildGone(child.pid, child.creationTime!, jobName())).toBe(false);
      const pid = child.pid, created = child.creationTime!;
      expect(await end()).toBe(true);
      expect(windowsCodexCliChildGone(pid, created, name)).toBe(true);
    } finally { await end(); lib.close(); }
  }, 30_000);

  test("an existing name is refused and never opened", async () => {
    const lib = load(), kernel = lib.symbols, name = jobName(), text = wide(name);
    let existing = createThroughKernel32(kernel, name);
    const { child, end } = start(name);
    try {
      expect(child.setupFailure).toBe("windows_child_job_exists");
      expect({ job: child.job, process: child.process, handles: child.native.handles.size }).toEqual({ job: 0n, process: 0n, handles: 0 });
      // Nobody else holds it, so it is gone with its only handle.
      kernel.CloseHandle(existing); existing = 0n;
      expect(BigInt(kernel.OpenJobObjectW(4, 0, ptr(text)))).toBe(0n);
      expect(windowsCodexCliChildGone(NO_PROCESS, "1", name)).toBe(true);
    } finally { if (existing) kernel.CloseHandle(existing); await end(); lib.close(); }
  });

  test("rights, permission list and inheritance are those of a released version", async () => {
    const lib = load(), kernel = lib.symbols, released = createThroughKernel32(kernel, jobName()), { child, end } = start(jobName());
    try {
      expect(child.setupFailure).toBeNull();
      const here = describeHandle(child.job);
      console.log("Job attributes " + here.attributes + ", access " + here.access);
      expect(here).toEqual(describeHandle(released));
    } finally { kernel.CloseHandle(released); await end(); lib.close(); }
  }, 30_000);
});
