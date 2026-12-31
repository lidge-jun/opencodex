import { expect } from "bun:test";
import { toArrayBuffer, type Pointer } from "bun:ffi";
import { WindowsCliChild } from "../../src/codex/windows-cli-child";
import type { WindowsChildNative } from "../../src/codex/windows-cli-child-native";

function childWithStderr(bytes: number): WindowsCliChild {
const handles = new Set<bigint>([1n, 2n]);
const native = {
  handles,
  borrowedMemory: new Set<Buffer>(),
  k: { TerminateJobObject: () => 1 },
  close: (handle: bigint) => { handles.delete(handle); },
  dispose: () => handles.size === 0,
} as unknown as WindowsChildNative;
const child = new WindowsCliChild(native, "delegation");
child.process = 1n;
child.job = 2n;
child.pipe.eof = true;
child.pipe.pump = () => {};
child.pipe.dispose = async () => {};
child.errorPipe!.eof = true;
child.errorPipe!.pump = consume => consume(Buffer.alloc(bytes));
child.errorPipe!.dispose = async () => {};
child.observe = () => ({ terminal: true, exitCode: 0, unknown: false });
return child;
}

async function assertDelegationStderrOverflowSetsOverflowAndTerminatesWhileInLimit() {
  const limit = 8 * 1024 * 1024;
  let stops = 0;
  const oversized = childWithStderr(limit + 1);
  oversized.native.k.TerminateJobObject = () => ++stops;
  const overflow = await oversized.wait();
  expect(overflow).toMatchObject({ failed: true, reason: "output_limit", overflow: true });
  expect(stops).toBe(1);

  const exact = childWithStderr(limit);
  exact.native.k.TerminateJobObject = () => ++stops;
  const withinLimit = await exact.wait();
  expect(withinLimit).toMatchObject({ failed: false, reason: null, overflow: false });
  expect(stops).toBe(1);
}

async function assertDelegationCancellationTerminatesTheJobAndWaitsForStderrEOF() {
  const child = childWithStderr(0);
  let stops = 0;
  child.native.k.TerminateJobObject = () => ++stops;
  let reads = 0;
  child.errorPipe!.eof = false;
  child.errorPipe!.pump = () => { child.errorPipe!.eof = ++reads === 2; };
  const result = await child.wait(AbortSignal.abort());
  expect(result).toMatchObject({ failed: true, reason: "cancelled", cleanupComplete: true });
  expect(stops).toBe(1);
  expect(reads).toBe(2);
}

async function assertDelegationStopsSurvivingToolsAndWaitsForAnEmptyJob() {
  const child = childWithStderr(0);
  child.observe = WindowsCliChild.prototype.observe;
  let stops = 0;
  let polls = 0;
  Object.assign(child.native.k, {
    WaitForSingleObject: () => 0,
    QueryInformationJobObject: (_job: bigint, _kind: number, address: Pointer, length: number) => {
      const accounting = new DataView(toArrayBuffer(address, 0, length));
      accounting.setUint32(40, ++polls === 1 ? 1 : 0, true);
      return 1;
    },
    TerminateJobObject: () => ++stops,
    GetExitCodeProcess: () => 1,
  });
  expect(await child.wait()).toMatchObject({ terminal: true, cleanupComplete: true, exitCode: 0 });
  expect(stops).toBe(1);
  expect(polls).toBe(2);
}

async function assertTerminalDelegationResultKeepsFailedNativeCleanupUnconfirmed() {
  const child = childWithStderr(0);
  child.native.close = handle => { if (handle !== child.process) child.native.handles.delete(handle); };
  child.observe = () => ({ terminal: true, exitCode: 0, unknown: false });

  await expect(child.wait()).resolves.toMatchObject({ terminal: true, cleanupComplete: false, exitCode: 0 });
}

export async function assertWindowsCodexJob() {
  await assertDelegationStderrOverflowSetsOverflowAndTerminatesWhileInLimit();
  await assertDelegationCancellationTerminatesTheJobAndWaitsForStderrEOF();
  await assertDelegationStopsSurvivingToolsAndWaitsForAnEmptyJob();
  await assertTerminalDelegationResultKeepsFailedNativeCleanupUnconfirmed();
}
