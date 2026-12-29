import { win32 } from "node:path";
import { ptr } from "bun:ffi";
import { securityAttributes, wide, WIN64_CHILD_ABI, WindowsChildNative } from "./windows-cli-child-native";
import { WindowsChildPipe } from "./windows-cli-child-pipe";
import { startWindowsCliRecoveryGuardian } from "./windows-cli-recovery-guardian";
import { nativeCodexCliJobPath, NT_STATUS, openNtObject, statusText } from "./windows-nt-object";
import type { CodexCliUpdateNativeRecoveryProof } from "./cli-update-recovery";

const JOB_OBJECT_ALL_ACCESS = 0x1f003f; // What CreateJobObjectW asks for.
/** How long a finished child waits for its recovery observer, which is a PowerShell start of its own. */
export const WINDOWS_CLI_OBSERVER_WAIT_MS = 60_000;
export type WindowsCliChildPolicy = "installer" | "pack" | "version" | "delegation";
export function windowsCliChildPolicy(policy: WindowsCliChildPolicy) {
  switch (policy) {
    case "installer": return { captureBytes: 0, deadlineMs: null, reapMs: null, terminate: false } as const;
    case "pack": return { captureBytes: 1024 * 1024, deadlineMs: null, reapMs: null, terminate: false } as const;
    case "version": return { captureBytes: 16 * 1024, deadlineMs: 8000, reapMs: 1000, terminate: true } as const;
    case "delegation": return { captureBytes: 8 * 1024 * 1024, deadlineMs: null, reapMs: 5000, terminate: true } as const;
  }
}
export interface WindowsCliChildInvocation {
  readonly executable: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<NodeJS.ProcessEnv>;
  readonly policy: WindowsCliChildPolicy;
  /** Private durable recovery identity, selected before native creation. */
  readonly recoveryJobName?: string;
  readonly recoveryProof?: CodexCliUpdateNativeRecoveryProof;
  /** Opt-in JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, applied before CreateProcessW. Incompatible with recoveryJobName. */
  readonly killOnJobClose?: boolean;
}
export interface WindowsCliChildResult {
  readonly terminal: boolean;
  /** Terminal process/Job accounting does not establish successful handle disposal. */
  readonly cleanupComplete: boolean;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr?: string;
  readonly overflow: boolean;
  readonly failed: boolean;
  readonly reason: string | null;
  /** Why the observer gave no proof, or why its end is unknown. Never the reason of the child itself. */
  readonly observerFailure: string | null;
}
/** CRT argv quoting, with explicit lpApplicationName; never cmd.exe or PATH lookup. */
export function quoteWindowsChildArg(arg: string): string {
  return '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, '$1$1') + '"';
}
function validate(invocation: WindowsCliChildInvocation): void {
  const localAbsolute = (value: string) => typeof value === "string" && /^[A-Za-z]:[\\/]/.test(value)
    && win32.isAbsolute(value) && !value.includes("\0");
  if (!localAbsolute(invocation.executable) || !/\.exe$/i.test(invocation.executable)
    || !localAbsolute(invocation.cwd) || !Array.isArray(invocation.args)
    || invocation.args.some(arg => typeof arg !== "string" || arg.includes("\0"))
    || !windowsCliChildPolicy(invocation.policy)
    || (invocation.killOnJobClose && invocation.recoveryJobName !== undefined)
    || (invocation.recoveryJobName !== undefined && !/^Global\\ocx-cli-[0-9a-f-]{36}$/.test(invocation.recoveryJobName))) throw new Error("windows_child_invalid_invocation");
}
function environmentBlock(env: Readonly<NodeJS.ProcessEnv>, native: WindowsChildNative): Buffer {
  const entries = Object.keys(env).filter(key => env[key] !== undefined).map(key => {
    const value = env[key]!;
    if (!key || /[=\0]/.test(key) || value.includes("\0")) throw new Error("windows_child_invalid_environment");
    return { key: wide(key), entry: `${key}=${value}` };
  });
  // Windows requires case-insensitive ordinal sorting, independent of JS/host locale.
  const compare = (a: typeof entries[number], b: typeof entries[number]) => {
    const result = Number(native.k.CompareStringOrdinal!(ptr(a.key), -1, ptr(b.key), -1, 1));
    if (!result) throw new Error("windows_child_environment_compare_failed");
    return result - 2;
  };
  entries.sort(compare);
  for (let i = 1; i < entries.length; i++) if (compare(entries[i - 1]!, entries[i]!) === 0) throw new Error("windows_child_invalid_environment");
  return Buffer.from(entries.map(item => item.entry).join("\0") + "\0\0", "utf16le");
}

/**
 * Owns an unnamed non-inheritable Job and the original primary process handle.
 * No KILL_ON_JOB_CLOSE, active-process limit, BREAKAWAY, PID reopen, or running abort.
 * A caller must adopt lease/staging ownership BEFORE calling start, and retain this
 * object and those resources whenever wait() returns terminal:false.
 */
export class WindowsCliChild {
  readonly pipe: WindowsChildPipe;
  readonly errorPipe?: WindowsChildPipe;
  private readonly errors: Buffer[] = [];
  private errorBytes = 0;
  readonly policy: ReturnType<typeof windowsCliChildPolicy>;
  readonly startedAt = Date.now();
  private readonly clockStartedAt = performance.now();
  pid: number | null = null;
  creationTime: string | null = null;
  process = 0n;
  job = 0n;
  recoveryGuardian = 0n;
  observerWaitMs = WINDOWS_CLI_OBSERVER_WAIT_MS;
  private observerWaitStartedAt: number | null = null;
  private observerFailure: string | null = null;
  setupFailure: string | null = null;
  private stopAt: number | null = null;
  private terminationFailed = false;
  private failed = false;
  private reason: string | null = null;
  private overflow = false;
  private chunks: Buffer[] = [];
  private captured = 0;
  private waiting = false;
  private finished: WindowsCliChildResult | undefined;
  private observedTerminal: { terminal: true; exitCode: number; unknown: false } | undefined;
  private prestartTerminationFailed = false;
  constructor(readonly native: WindowsChildNative, policy: WindowsCliChildPolicy) {
    this.policy = windowsCliChildPolicy(policy); this.pipe = new WindowsChildPipe(native);
    if (policy === "delegation") this.errorPipe = new WindowsChildPipe(native);
  }
  private fail(reason: string): void { this.failed = true; this.reason ??= reason; }
  private consume = (bytes: Buffer): void => {
    const remaining = this.policy.captureBytes - this.captured;
    if (bytes.length > remaining && this.policy.captureBytes) this.overflow = true;
    if (remaining > 0) { const chunk = Buffer.from(bytes.subarray(0, remaining)); this.chunks.push(chunk); this.captured += chunk.length; }
    // Update installers and pack jobs never stop for output overflow.
    if (this.overflow && this.policy.terminate) this.stop("output_limit");
  };
  private stop(reason?: string): void {
    if (reason) this.fail(reason);
    if (this.stopAt !== null || !this.policy.terminate) return;
    this.stopAt = performance.now();
    if (!this.native.k.TerminateJobObject!(this.job, 1)) this.terminationFailed = true;
  }
  private result(terminal: boolean, exitCode: number | null): WindowsCliChildResult {
    return { terminal, cleanupComplete: terminal && this.native.handles.size === 0 && this.native.borrowedMemory.size === 0,
      exitCode, stdout: Buffer.concat(this.chunks, this.captured).toString("utf8"),
      ...(this.errorPipe ? { stderr: Buffer.concat(this.errors).toString("utf8") } : {}),
      overflow: this.overflow, failed: this.failed || !!this.setupFailure, reason: this.setupFailure ?? this.reason,
      observerFailure: this.observerFailure };
  }
  /** A successful accounting query plus a signaled original process handle, never PID absence or STILL_ACTIVE. */
  observe(): { terminal: boolean; exitCode: number | null; unknown: boolean } {
    if (this.observedTerminal) return this.observedTerminal;
    const k = this.native.k, accounting = Buffer.alloc(WIN64_CHILD_ABI.jobAccounting), code = Buffer.alloc(4);
    const wait = Number(k.WaitForSingleObject!(this.process, 0));
    if (wait !== 0 && wait !== 258) { this.fail("process_wait_failed"); return { terminal: false, exitCode: null, unknown: true }; }
    if (!k.QueryInformationJobObject!(this.job, 1, ptr(accounting), accounting.length, null)) {
      this.fail("job_query_failed"); return { terminal: false, exitCode: null, unknown: true };
    }
    if (wait !== 0 || accounting.readUInt32LE(40) !== 0) {
      // A delegated CLI may leave tools alive after exiting, even with both pipes closed.
      if (wait === 0 && this.errorPipe) this.stop();
      return { terminal: false, exitCode: null, unknown: false };
    }
    if (!k.GetExitCodeProcess!(this.process, ptr(code))) {
      this.fail("process_exit_query_failed"); return { terminal: false, exitCode: null, unknown: true };
    }
    return this.observedTerminal = { terminal: true, exitCode: code.readUInt32LE(), unknown: false };
  }
  async wait(signal?: AbortSignal): Promise<WindowsCliChildResult> {
    if (this.finished) return this.finished;
    if (!this.process) throw new Error("windows_child_not_created_use_cleanup");
    if (this.waiting) throw new Error("windows_child_wait_already_owned");
    this.waiting = true;
    try {
      for (;;) {
        this.pipe.pump(this.consume);
        if (this.errorPipe) {
          if (signal?.aborted) this.stop("cancelled");
          this.errorPipe.pump(bytes => {
            this.errorBytes += bytes.length;
            if (this.errorBytes > this.policy.captureBytes) {
              this.overflow = true;
              this.stop("output_limit");
            }
            else this.errors.push(Buffer.from(bytes));
          });
          if (this.errorPipe.error) this.stop("stderr_read_failed");
        }
        if (this.pipe.error) { this.fail("pipe_read_failed_" + this.pipe.failure); if (this.policy.terminate) this.stop("pipe_read_failed"); }
        const observed = this.observe();
        if (observed.terminal && this.pipe.eof && (!this.errorPipe || this.errorPipe.eof)) {
          if (this.recoveryGuardian) {
            // The child is over, so its own deadline no longer applies. Only the observer is still awaited.
            this.observerWaitStartedAt ??= performance.now();
            const wait = Number(this.native.k.WaitForSingleObject!(this.recoveryGuardian, 0));
            if (wait === 258) {
              if (performance.now() - this.observerWaitStartedAt >= this.observerWaitMs) {
                this.observerFailure = "recovery_observer_timeout"; return this.result(false, null);
              }
              await Bun.sleep(5); continue;
            }
            if (wait !== 0) { this.observerFailure = "recovery_observer_wait_failed"; return this.result(false, null); }
            this.observerFailure = null; // A later wait can see the end that an earlier one missed.
            const code = Buffer.alloc(4);
            if (!this.native.k.GetExitCodeProcess!(this.recoveryGuardian, ptr(code))) this.observerFailure = "recovery_observer_exit_unknown";
            else if (code.readUInt32LE() !== 0) this.observerFailure = "recovery_observer_exit_" + code.readUInt32LE();
            this.native.close(this.recoveryGuardian);
          }
          await this.pipe.dispose();
          await this.errorPipe?.dispose();
          this.native.close(this.process); this.native.close(this.job);
          const released = this.native.dispose();
          if (!released) this.fail("handle_close_failed");
          return this.finished = this.result(true, observed.exitCode);
        }
        if (observed.unknown || this.terminationFailed || this.prestartTerminationFailed) return this.result(false, null);
        if (this.policy.deadlineMs !== null && performance.now() - this.clockStartedAt >= this.policy.deadlineMs) this.stop("deadline");
        if (this.stopAt !== null && performance.now() - this.stopAt >= this.policy.reapMs!) return this.result(false, null);
        await Bun.sleep(5);
      }
    } finally { this.waiting = false; }
  }
  /** Not a running-child disposal API: only pre-user-code setup failures may call it. */
  reapUnstarted(): boolean {
    if (!this.setupFailure || !this.process || this.finished || !this.native.handles.has(this.process)) return false;
    this.prestartTerminationFailed = !this.native.k.TerminateProcess!(this.process, 1);
    return !this.prestartTerminationFailed;
  }
}

export function startWindowsCliChild(invocation: WindowsCliChildInvocation): WindowsCliChild {
  validate(invocation);
  return startWindowsCliChildWithNative(invocation, new WindowsChildNative());
}

/** Internal native dispatch seam; fixtures use the real APIs with single-call faults. */
export function startWindowsCliChildWithNative(invocation: WindowsCliChildInvocation, native: WindowsChildNative): WindowsCliChild {
  validate(invocation);
  const child = new WindowsCliChild(native, invocation.policy), k = native.k;
  let stdin = 0n, stderr = 0n, thread = 0n, attributes: Buffer | undefined, initialized = false;
  let inheritedHandles: Buffer | undefined, jobList: Buffer | undefined;
  try {
    if (invocation.recoveryJobName) {
      const path = nativeCodexCliJobPath(invocation.recoveryJobName), descriptor = native.privateDescriptor();
      try {
        // Never adopt a pre-existing object, even inside the current-user boundary.
        const { status, handle } = openNtObject(path, descriptor, [],
          (output, attributes) => native.n.NtCreateJobObject!(output, JOB_OBJECT_ALL_ACCESS, attributes));
        if (status === NT_STATUS.nameExists) throw new Error("windows_child_job_exists");
        if (status !== NT_STATUS.success) throw new Error("windows_child_job_" + statusText(status));
        child.job = native.keep(handle);
      } finally { k.LocalFree!(descriptor); }
    } else child.job = native.keep(k.CreateJobObjectW!(null, null));
    if (invocation.killOnJobClose) {
      const limits = Buffer.alloc(WIN64_CHILD_ABI.jobExtendedLimit);
      limits.writeUInt32LE(0x2000, WIN64_CHILD_ABI.jobLimitFlags); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
      if (!k.SetInformationJobObject!(child.job, 9, ptr(limits), limits.length)) throw new Error("job_kill_on_close");
    }
    child.pipe.open();
    const inheritable = securityAttributes(true), nul = wide("NUL");
    stdin = native.keep(k.CreateFileW!(ptr(nul), 0x80000000, 3, ptr(inheritable), 3, 0, 0n));
    child.errorPipe?.open();
    stderr = child.errorPipe?.child ?? native.keep(k.CreateFileW!(ptr(nul), 0x40000000, 3, ptr(inheritable), 3, 0, 0n));
    const handles = inheritedHandles = Buffer.alloc(24);
    [stdin, child.pipe.child, stderr].forEach((handle, index) => handles.writeBigUInt64LE(handle, index * 8));
    const attrCount = invocation.killOnJobClose ? 2 : 1;
    const size = Buffer.alloc(8);
    k.InitializeProcThreadAttributeList!(null, attrCount, 0, ptr(size));
    const length = Number(size.readBigUInt64LE());
    if (length < 24 || length > 1024 * 1024) throw new Error("attribute_size");
    attributes = Buffer.alloc(length);
    native.borrowedMemory.add(attributes); native.borrowedMemory.add(handles);
    if (!k.InitializeProcThreadAttributeList!(ptr(attributes), attrCount, 0, ptr(size))) throw new Error("attribute_init");
    initialized = true;
    if (!k.UpdateProcThreadAttribute!(ptr(attributes), 0, 0x20002n, ptr(handles), 24n, null, null)) throw new Error("attribute_handles");
    if (invocation.killOnJobClose) {
      jobList = Buffer.alloc(8);
      jobList.writeBigUInt64LE(child.job, 0);
      native.borrowedMemory.add(jobList);
      // PROC_THREAD_ATTRIBUTE_JOB_LIST (0x2000D): atomically assigns the process to child.job
      // inside CreateProcessW so no unassigned process can ever exist even if later setup fails.
      if (!k.UpdateProcThreadAttribute!(ptr(attributes), 0, 0x2000dn, ptr(jobList), 8n, null, null)) {
        throw new Error("attribute_job_list");
      }
    }
    const startup = Buffer.alloc(WIN64_CHILD_ABI.startupInfoEx), info = Buffer.alloc(WIN64_CHILD_ABI.processInformation);
    startup.writeUInt32LE(startup.length); startup.writeUInt32LE(0x100, 60);
    [stdin, child.pipe.child, stderr].forEach((handle, index) => startup.writeBigUInt64LE(handle, 80 + index * 8));
    startup.writeBigUInt64LE(BigInt(ptr(attributes)), 104);
    const executable = wide(invocation.executable), command = wide([invocation.executable, ...invocation.args].map(quoteWindowsChildArg).join(" "));
    const cwd = wide(invocation.cwd), env = environmentBlock(invocation.env, native);
    if (command.length > 65534) throw new Error("command_length");
    // CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW.
    // All buffers above remain strongly reachable through CreateProcessW and attribute deletion.
    if (!k.CreateProcessW!(ptr(executable), ptr(command), null, null, 1, 0x08080404, ptr(env), ptr(cwd), ptr(startup), ptr(info))) {
      throw new Error(`create_process_${k.GetLastError!()}`);
    }
    child.process = native.keep(info.readBigUInt64LE(0)); thread = native.keep(info.readBigUInt64LE(8));
    child.pid = info.readUInt32LE(16);
    // Separate FILETIME buffers: creating Buffer subarrays while evaluating FFI
    // arguments can materialize a new backing store in bundled Bun on Windows.
    const creation = Buffer.alloc(8), exit = Buffer.alloc(8), kernel = Buffer.alloc(8), user = Buffer.alloc(8);
    if (!k.GetProcessTimes!(child.process, ptr(creation), ptr(exit), ptr(kernel), ptr(user))) throw new Error("process_times");
    child.creationTime = creation.readBigUInt64LE().toString();
    if (child.creationTime === "0") throw new Error("process_creation_time_unknown");
    if (!invocation.killOnJobClose && !k.AssignProcessToJobObject!(child.job, child.process)) throw new Error("job_assignment");
    if (invocation.recoveryProof) child.recoveryGuardian = startWindowsCliRecoveryGuardian(native, child.job, invocation.recoveryProof, invocation.cwd);
    if (Number(k.ResumeThread!(thread)) !== 1) throw new Error("resume_thread");
  } catch (error) {
    child.setupFailure = error instanceof Error ? error.message : "setup_failed";
    if (child.process) child.reapUnstarted();
  } finally {
    if (initialized) k.DeleteProcThreadAttributeList!(ptr(attributes!));
    if (attributes) native.borrowedMemory.delete(attributes);
    if (inheritedHandles) native.borrowedMemory.delete(inheritedHandles);
    if (jobList) native.borrowedMemory.delete(jobList);
    child.pipe.closeChild();
    child.errorPipe?.closeChild();
    if (stdin) native.close(stdin); if (stderr && !child.errorPipe) native.close(stderr); if (thread) native.close(thread);
  }
  // No await has occurred while any parent-owned inheritable stdio handle was open.
  if (!child.process) {
    // No I/O read is issued until wait(), so nothing is pending here.
    // Caller receives the owner and releases its handles via cleanupUnstartedWindowsChild.
    return child;
  }
  return child;
}

/** Setup never launched user code. Preserve owner until every handle is released. */
export async function cleanupUnstartedWindowsChild(child: WindowsCliChild): Promise<boolean> {
  if (child.process || !child.setupFailure) return false;
  await child.pipe.dispose(); await child.errorPipe?.dispose(); if (child.job) child.native.close(child.job);
  return child.native.dispose();
}
