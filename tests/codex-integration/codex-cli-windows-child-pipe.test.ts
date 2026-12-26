import { describe, expect, test } from "bun:test";
import { dlopen, ptr } from "bun:ffi";
import { WindowsChildNative } from "../../src/codex/windows-cli-child-native";
import { WindowsChildPipe } from "../../src/codex/windows-cli-child-pipe";
import { fixedBuffer } from "../../src/lib/fixed-buffer";

const windows = process.platform === "win32" && process.arch === "x64";

describe("the pipe that a Windows child writes to", () => {
  // Bun can make a Windows call of its own between a failed call and GetLastError. Then any value can come back.
  test.skipIf(!windows).each(["connect", "read", "poll", "end"] as const)("a wrong last error after %s changes nothing", async wrongAfter => {
    const kernel = dlopen("kernel32.dll", { WriteFile: { args: ["u64", "ptr", "u32", "ptr", "ptr"], returns: "i32" } });
    const native = new WindowsChildNative(), pipe = new WindowsChildPipe(native), real = native.k.GetLastError;
    const step = <T>(name: typeof wrongAfter, run: () => T): T => {
      native.k.GetLastError = name === wrongAfter ? () => 0 : real;
      try { return run(); } finally { native.k.GetLastError = real; }
    };
    const pump = () => { let text = ""; pipe.pump(bytes => { text += bytes.toString(); }); return text; };
    try {
      step("connect", () => pipe.open());
      expect(step("read", pump)).toBe("");
      expect(pipe).toMatchObject({ pending: true, eof: false, error: false });
      expect(step("poll", pump)).toBe("");
      expect(pipe).toMatchObject({ pending: true, eof: false, error: false });
      const text = Buffer.from("written by the child"), written = new Uint32Array(1);
      expect(kernel.symbols.WriteFile(pipe.child, ptr(text), text.length, ptr(written), null)).not.toBe(0);
      let got = "";
      for (let i = 0; i < 400 && got.length < text.length; i++) { got += pump(); await Bun.sleep(5); }
      expect(got).toBe("written by the child");
      expect(pipe).toMatchObject({ eof: false, error: false });
      pipe.closeChild();
      for (let i = 0; i < 400 && !pipe.eof; i++) { step("end", pump); await Bun.sleep(5); }
      expect(pipe).toMatchObject({ pending: false, eof: true, error: false });
    } finally {
      await Promise.race([pipe.dispose(), Bun.sleep(2_000)]);
      kernel.close();
    }
    expect(native.handles.size).toBe(0);
    expect(native.dispose()).toBe(true);
  }, 20_000);

  test.skipIf(!windows)("a failed read is an error, and the end of the child is none", async () => {
    for (const [status, failure] of [[0xc0000185, "ntreadfile_0xc0000185"], [0xc00000b0, "ntreadfile_0xc00000b0"], [0xc000014b, null]] as const) {
      const native = new WindowsChildNative(), pipe = new WindowsChildPipe(native);
      pipe.open();
      native.n.NtReadFile = () => status | 0;
      pipe.pump(() => { throw new Error("no data"); });
      expect(pipe).toMatchObject({ pending: false, eof: true, error: failure !== null, failure });
      await pipe.dispose();
      expect(native.dispose()).toBe(true);
    }
  });

  /** Windows as far as one pipe needs it. A read stays pending for as many looks as asked, then ends with the status. */
  function fakeWindows(looks: number, end: number) {
    let left = 0, pipe!: WindowsChildPipe;
    const native = { n: { NtReadFile: () => { left = looks; return 0x103; } }, k: {
      GetOverlappedResult: () => { if (left-- > 0) return 0; pipe.overlapped.writeUInt32LE(end >>> 0, 0); pipe.count.writeUInt32LE(3, 0); return end === 0 ? 1 : 0; },
      GetLastError: () => { throw new Error("must not be asked"); },
    } };
    return pipe = new WindowsChildPipe(native as unknown as WindowsChildNative);
  }

  test("a pending read stays pending until Windows says otherwise", () => {
    const pipe = fakeWindows(3, 0xc000014b);
    for (let i = 0; i < 4; i++) { pipe.pump(() => {}); expect(pipe).toMatchObject({ pending: true, eof: false, error: false }); }
    pipe.pump(() => {});
    expect(pipe).toMatchObject({ pending: false, eof: true, error: false, failure: null });
    const failed = fakeWindows(0, 0xc0000120);
    failed.pump(() => {}); failed.pump(() => {});
    expect(failed).toMatchObject({ pending: false, eof: true, error: true, failure: "getoverlappedresult_0xc0000120" });
  });

  test("a read that ends between the two looks is read, not failed", () => {
    const pipe = fakeWindows(0, 0), done = pipe.native.k.GetOverlappedResult;
    let first = true, bytes = 0;
    pipe.native.k.GetOverlappedResult = (...args) => { const answer = done(...args); if (first) { first = false; return 0; } return answer; };
    pipe.pump(() => {});
    pipe.pump(chunk => { bytes += chunk.length; });
    expect(bytes).toBeGreaterThan(0);
    expect(pipe).toMatchObject({ eof: false, error: false });
  });

  test("a fixed buffer keeps its address, also after its writes were optimized", () => {
    // With Buffer.alloc the one with 16 bytes moved after 10,000 rounds.
    for (const size of [4, 16, 32, 65_536]) {
      const buffer = fixedBuffer(size), address = Number(ptr(buffer));
      const write = (value: number) => { buffer.writeUInt16LE(value & 0xffff, 0); buffer.writeUInt16LE(value & 0xffff, 2); return buffer.readUInt16LE(2); };
      for (let i = 0; i < 60_000; i++) if (write(i) !== (i & 0xffff)) throw new Error("wrong value");
      expect(Number(ptr(buffer)), String(size)).toBe(address);
    }
  });
});
