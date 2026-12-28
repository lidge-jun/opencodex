import { dlopen, ptr, type Library, type Symbols } from "bun:ffi";
import { nativeCodexCliJobPath, NT_STATUS, openNtObject } from "./windows-nt-object";

const KERNEL = {
  QueryInformationJobObject: { args: ["u64", "i32", "ptr", "u32", "ptr"], returns: "i32" },
  GetProcessTimes: { args: ["u64", "ptr", "ptr", "ptr", "ptr"], returns: "i32" },
  WaitForSingleObject: { args: ["u64", "u32"], returns: "u32" },
  CloseHandle: { args: ["u64"], returns: "i32" },
} as const satisfies Symbols;
const NT = {
  NtOpenJobObject: { args: ["ptr", "u32", "ptr"], returns: "i32" },
  NtOpenProcess: { args: ["ptr", "u32", "ptr", "ptr"], returns: "i32" },
} as const satisfies Symbols;
export type WindowsLifetimeCalls = Library<typeof KERNEL>["symbols"] & Library<typeof NT>["symbols"];

/** Read-only lifetime proof. Never signals a process, opens a foreign Job for
 * termination, or treats access/query failures as terminal evidence.
 */
export function windowsCodexCliChildGone(pid: number, creationTime: string, jobName: string): boolean {
  if (process.platform !== "win32" || process.arch !== "x64" || !Number.isSafeInteger(pid) || pid <= 0
    || !/^[1-9][0-9]{0,19}$/.test(creationTime) || !/^Global\\ocx-cli-[0-9a-f-]{36}$/.test(jobName)) return false;
  const kernel = dlopen("kernel32.dll", KERNEL);
  try {
    const nt = dlopen("ntdll.dll", NT);
    try { return childGoneWithCalls({ ...kernel.symbols, ...nt.symbols }, pid, creationTime, jobName); }
    finally { nt.close(); }
  } finally { kernel.close(); }
}
/** The decision itself. Only a status that says "does not exist" counts as absence. Exported for tests with other answers. */
export function childGoneWithCalls(calls: WindowsLifetimeCalls, pid: number, creationTime: string, jobName: string): boolean {
  let job = 0n, processHandle = 0n;
  try {
    const openedJob = openNtObject(nativeCodexCliJobPath(jobName), 0n, [],
      (output, attributes) => calls.NtOpenJobObject(output, 4, attributes)); // JOB_OBJECT_QUERY only
    if (openedJob.status !== NT_STATUS.nameNotFound) {
      if (openedJob.status !== NT_STATUS.success || !openedJob.handle) return false;
      job = openedJob.handle;
      const accounting = Buffer.alloc(48);
      if (!calls.QueryInformationJobObject(job, 1, ptr(accounting), 48, null)
        || accounting.readUInt32LE(40) !== 0) return false;
    }
    const client = Buffer.alloc(16); // CLIENT_ID: the process number, and no thread.
    client.writeBigUInt64LE(BigInt(pid), 0);
    const openedProcess = openNtObject(null, 0n, [client],
      (output, attributes) => calls.NtOpenProcess(output, 0x101000, attributes, ptr(client)));
    if (openedProcess.status === NT_STATUS.unknownProcess) return true;
    if (openedProcess.status !== NT_STATUS.success || !openedProcess.handle) return false;
    processHandle = openedProcess.handle;
    const created = Buffer.alloc(8), exited = Buffer.alloc(8), kernel = Buffer.alloc(8), user = Buffer.alloc(8);
    if (!calls.GetProcessTimes(processHandle, ptr(created), ptr(exited), ptr(kernel), ptr(user))) return false;
    // A reused PID names another lifetime; it cannot keep the original Job alive.
    return created.readBigUInt64LE().toString() !== creationTime || calls.WaitForSingleObject(processHandle, 0) === 0;
  } finally {
    if (processHandle) calls.CloseHandle(processHandle);
    if (job) calls.CloseHandle(job);
  }
}
