function uleb(n: number): number[] {
  const out: number[] = [];
  let v = n >>> 0;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    out.push(b);
  } while (v !== 0);
  return out;
}

function sleb(n: number): number[] {
  const out: number[] = [];
  let v = n | 0;
  let more = true;
  while (more) {
    let b = v & 0x7f;
    v >>= 7;
    const signBit = (b & 0x40) !== 0;
    if ((v === 0 && !signBit) || (v === -1 && signBit)) more = false;
    else b |= 0x80;
    out.push(b);
  }
  return out;
}

const section = (id: number, payload: number[]): number[] => [id, ...uleb(payload.length), ...payload];
const wasmStr = (s: string): number[] => {
  const encoded = Array.from(new TextEncoder().encode(s));
  return [...uleb(encoded.length), ...encoded];
};
const u32le = (n: number): number[] => [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff];

/**
 * Build a valid WASI (`wasi_snapshot_preview1`) `.wasm` module exercising
 * `fd_read`, `random_get`, `fd_write`, and `proc_exit` (with configurable behavior
 * for positive and negative sandbox tests).
 */
export function buildWasiTestModule(opts: {
  responseJson: string;
  exitCode?: number;
  trapAfterReadByte?: number;
  nonzeroExitAfterReadByte?: number;
  oobWrite?: boolean;
  oobRandom?: boolean;
}): Uint8Array {
  const msgBytes = Array.from(new TextEncoder().encode(opts.responseJson));
  const readIovPtr = 0; // [128, 64] -> read stdin into offset 128
  const writeIovPtr = 8; // [256, msgLen] or OOB [65530, 16]
  const nreadPtr = 16;
  const nwrittenPtr = 20;
  const randPtr = opts.oobRandom ? 65530 : 32;
  const randLen = 16;
  const readBufPtr = 128;
  const msgPtr = 256;

  // Types:
  // 0: (i32, i32, i32, i32) -> i32  [fd_read, fd_write]
  // 1: (i32, i32) -> i32            [random_get]
  // 2: (i32) -> ()                  [proc_exit]
  // 3: () -> ()                     [_start]
  const typeSec = section(1, [
    4,
    0x60, 4, 0x7f, 0x7f, 0x7f, 0x7f, 1, 0x7f,
    0x60, 2, 0x7f, 0x7f, 1, 0x7f,
    0x60, 1, 0x7f, 0,
    0x60, 0, 0,
  ]);
  const importSec = section(2, [
    4,
    ...wasmStr("wasi_snapshot_preview1"), ...wasmStr("fd_read"), 0x00, 0,
    ...wasmStr("wasi_snapshot_preview1"), ...wasmStr("fd_write"), 0x00, 0,
    ...wasmStr("wasi_snapshot_preview1"), ...wasmStr("random_get"), 0x00, 1,
    ...wasmStr("wasi_snapshot_preview1"), ...wasmStr("proc_exit"), 0x00, 2,
  ]);
  const funcSec = section(3, [1, 3]);
  const memSec = section(5, [1, 0x00, 1]);
  const exportSec = section(7, [
    2,
    ...wasmStr("memory"), 0x02, 0,
    ...wasmStr("_start"), 0x00, 4,
  ]);

  const body: number[] = [
    0, // 0 locals
    // Call fd_read(0, readIovPtr, 1, nreadPtr); trap if errno != 0
    0x41, ...sleb(0), 0x41, ...sleb(readIovPtr), 0x41, ...sleb(1), 0x41, ...sleb(nreadPtr),
    0x10, 0, // call fd_read
    0x04, 0x40, 0x00, 0x0b, // if (errno != 0) unreachable
    // Call random_get(randPtr, randLen); trap if errno != 0
    0x41, ...sleb(randPtr), 0x41, ...sleb(randLen),
    0x10, 2, // call random_get
    0x04, 0x40, 0x00, 0x0b, // if (errno != 0) unreachable
  ];

  // Optional conditional trap or nonzero exit based on first byte of stdin.
  if (opts.trapAfterReadByte !== undefined) {
    body.push(
      0x41, ...sleb(readBufPtr), 0x2d, 0x00, 0x00, // i32.load8_u (readBufPtr)
      0x41, ...sleb(opts.trapAfterReadByte),
      0x46, // i32.eq
      0x04, 0x40, 0x00, 0x0b, // if equal -> unreachable
    );
  }
  if (opts.nonzeroExitAfterReadByte !== undefined) {
    body.push(
      0x41, ...sleb(1), 0x41, ...sleb(writeIovPtr), 0x41, ...sleb(1), 0x41, ...sleb(nwrittenPtr),
      0x10, 1, 0x1a, // fd_write(1, ...); drop
      0x41, ...sleb(readBufPtr), 0x2d, 0x00, 0x00,
      0x41, ...sleb(opts.nonzeroExitAfterReadByte),
      0x46,
      0x04, 0x40, 0x41, ...sleb(opts.exitCode ?? 3), 0x10, 3, 0x0b, // if equal -> proc_exit(exitCode)
      0x41, ...sleb(0), 0x10, 3, 0x0b,
    );
  } else {
    body.push(
      // Call fd_write(1, writeIovPtr, 1, nwrittenPtr); trap if errno != 0
      0x41, ...sleb(1), 0x41, ...sleb(writeIovPtr), 0x41, ...sleb(1), 0x41, ...sleb(nwrittenPtr),
      0x10, 1, // call fd_write
      0x04, 0x40, 0x00, 0x0b, // if (errno != 0) unreachable
      0x41, ...sleb(opts.exitCode ?? 0),
      0x10, 3, // call proc_exit
      0x0b,
    );
  }

  const codeSec = section(10, [1, ...uleb(body.length), ...body]);
  const readIovData = [...u32le(readBufPtr), ...u32le(64)];
  const writeIovData = opts.oobWrite ? [...u32le(65530), ...u32le(16)] : [...u32le(msgPtr), ...u32le(msgBytes.length)];
  const dataSec = section(11, [
    3,
    0, 0x41, ...sleb(readIovPtr), 0x0b, ...uleb(readIovData.length), ...readIovData,
    0, 0x41, ...sleb(writeIovPtr), 0x0b, ...uleb(writeIovData.length), ...writeIovData,
    0, 0x41, ...sleb(msgPtr), 0x0b, ...uleb(msgBytes.length), ...msgBytes,
  ]);

  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...typeSec, ...importSec, ...funcSec, ...memSec, ...exportSec, ...codeSec, ...dataSec,
  ]);
}
