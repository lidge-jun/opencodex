import { randomUUID } from "node:crypto";
import { ptr } from "bun:ffi";
import { fixedBuffer } from "../lib/fixed-buffer";
import { securityAttributes, wide, WIN64_CHILD_ABI, WindowsChildNative } from "./windows-cli-child-native";

const STATUS_PENDING = 0x103, STATUS_PIPE_BROKEN = 0xc000014b;
/** Success and information. Warnings and errors have the highest bit set. */
const succeeded = (status: number): boolean => status < 0x80000000;

/**
 * One overlapped operation and one retained buffer per pipe. Never PeekNamedPipe.
 * Whether a read is over is decided by the status that Windows itself writes or returns, never by GetLastError:
 * a pending read that is taken for a failed one gives up a child that still runs, or memory that Windows still uses.
 */
export class WindowsChildPipe {
  readonly overlapped = fixedBuffer(WIN64_CHILD_ABI.overlapped); // Starts with the status and the number of bytes.
  readonly buffer = fixedBuffer(64 * 1024);
  readonly count = fixedBuffer(4);
  handle = 0n;
  child = 0n;
  event = 0n;
  pending = false;
  eof = false;
  error = false;
  /** Which call failed and with which status, as a code for the log. */
  failure: string | null = null;
  private disposed = false;
  constructor(readonly native: WindowsChildNative) {}
  open(): void {
    const n = this.native, k = n.k;
    const descriptor = n.privateDescriptor();
    try {
      const sa = securityAttributes(false, descriptor), childSa = securityAttributes(true, descriptor);
      const name = wide(`\\\\.\\pipe\\ocx-child-${randomUUID()}`);
      // Inbound, OVERLAPPED, FIRST_PIPE_INSTANCE; byte stream, REJECT_REMOTE_CLIENTS.
      this.handle = n.keep(k.CreateNamedPipeW!(ptr(name), 0x40080001, 8, 1, 0, this.buffer.length, 0, ptr(sa)));
      this.event = n.keep(k.CreateEventW!(null, 1, 0, null));
      // The only client this instance allows. Its open connects the pipe, so ConnectNamedPipe has nothing left to wait for.
      this.child = n.keep(k.CreateFileW!(ptr(name), 0x40000000, 0, ptr(childSa), 3, 0, 0n));
    } finally { k.LocalFree!(descriptor); }
  }
  closeChild(): void { if (this.child) { this.native.close(this.child); this.child = 0n; } }
  /** Bounded synchronous work; pending overlapped operations always return immediately. */
  pump(consume: (bytes: Buffer) => void): void {
    if (this.disposed) return;
    if (this.eof) return;
    const k = this.native.k;
    for (let i = 0; i < 4 && !this.eof; i++) {
      let done: number;
      if (this.pending) {
        if (!k.GetOverlappedResult!(this.handle, ptr(this.overlapped), ptr(this.count), 0)) {
          const status = this.status();
          if (status === STATUS_PENDING) return; // Retain buffers and operation.
          if (succeeded(status)) continue; // It ended between the two looks.
          this.pending = false; this.finish("getoverlappedresult", status); return;
        }
        this.pending = false;
        done = this.count.readUInt32LE();
      } else {
        // As ReadFile does it, with the status as the answer. A pipe has no position, so the offset stays 0.
        this.overlapped.fill(0); this.overlapped.writeUInt32LE(STATUS_PENDING, 0); this.overlapped.writeBigUInt64LE(this.event, 24);
        const status = Number(this.native.n.NtReadFile!(this.handle, this.event, null, null, ptr(this.overlapped), ptr(this.buffer),
          this.buffer.length, ptr(this.overlapped, 16), null)) >>> 0;
        if (status === STATUS_PENDING) { this.pending = true; return; }
        if (!succeeded(status)) { this.finish("ntreadfile", status); return; }
        done = this.overlapped.readUInt32LE(8);
      }
      if (!done) { this.eof = true; return; }
      consume(this.buffer.subarray(0, done));
    }
  }
  private status(): number { return this.overlapped.readUInt32LE(0); }
  private finish(call: string, status: number): void {
    this.eof = true; this.error = status !== STATUS_PIPE_BROKEN;
    if (this.error) this.failure = call + "_0x" + status.toString(16);
  }
  /** Cancel is only a request. Keep the OVERLAPPED, event and bytes until settlement. */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.closeChild();
    if (this.pending) {
      this.native.k.CancelIoEx!(this.handle, ptr(this.overlapped));
      while (this.status() === STATUS_PENDING) await Bun.sleep(5);
      this.pending = false;
    }
    if (this.handle) this.native.close(this.handle);
    if (this.event) this.native.close(this.event);
    this.disposed = true;
  }
}
