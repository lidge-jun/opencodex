import { afterEach, beforeEach, expect, jest, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { registerAclStep } from "../../src/lib/windows-secret-acl-order";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { flushWindowsSecretAclReapsBeforeRemoval, hardenSecretDirAsync, hardenSecretPathAsync, resetHardenedStateForTests, setAsyncIcaclsBeltSchedulerForTests, setAsyncIcaclsRunnerForTests, setPlatformForTests, type IcaclsResult } from "../../src/lib/windows-secret-acl";
import { RETAINED_COMMAND_WAIT_MS } from "../../src/lib/windows-secret-acl-order";
import { setSyntheticWindowsPrincipalForTests } from "../../src/lib/windows-user-principal";

const success: IcaclsResult = { success: true, exitCode: 0, timedOut: false, stdout: "" };
let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "acl-order-")); resetHardenedStateForTests(); setPlatformForTests("win32"); setSyntheticWindowsPrincipalForTests("*S-1-5-21-1-2-3-1001"); });
afterEach(async () => { await flushWindowsSecretAclReapsBeforeRemoval(root); setAsyncIcaclsRunnerForTests(null); setAsyncIcaclsBeltSchedulerForTests(null); setPlatformForTests(null); resetHardenedStateForTests(); rmSync(root, { recursive: true, force: true }); });

for (const directoryFirst of [true, false]) {
  test(`orders file and folder steps (${directoryFirst ? "folder" : "file"} first)`, async () => {
    const file = join(root, "file"); writeFileSync(file, "test");
    let release!: (result: IcaclsResult) => void;
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const held = new Promise<IcaclsResult>(resolve => { release = resolve; });
    const calls: string[] = [];
    setAsyncIcaclsRunnerForTests(args => { calls.push(args[0]!); if (calls.length === 1) { entered(); return held; } return Promise.resolve(success); });
    const first = directoryFirst ? hardenSecretDirAsync(root, { required: true }) : hardenSecretPathAsync(file, { required: true });
    await started;
    const second = directoryFirst ? hardenSecretPathAsync(file, { required: true }) : hardenSecretDirAsync(root, { required: true });
    try { await new Promise(resolve => setTimeout(resolve, 20)); expect(calls).toEqual([directoryFirst ? root : file]); }
    finally { release(success); await Promise.all([first, second]); }
    expect(calls.slice(0, 3)).toEqual(Array(3).fill(directoryFirst ? root : file));
  });
}

test("independent files and folders start without waiting", async () => {
  const left = join(root, "left"), right = join(root, "right"); mkdirSync(left); mkdirSync(right);
  const a = join(left, "a"), b = join(left, "b"); writeFileSync(a, "a"); writeFileSync(b, "b");
  let release!: (result: IcaclsResult) => void, entered!: () => void;
  const held = new Promise<IcaclsResult>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const calls: string[] = [];
  setAsyncIcaclsRunnerForTests(args => { calls.push(args[0]!); if (calls.length === 1) { entered(); return held; } return Promise.resolve(success); });
  const first = hardenSecretPathAsync(a, { required: true }); await started;
  try {
    await Promise.all([hardenSecretPathAsync(b, { required: true }), hardenSecretDirAsync(right, { required: true })]);
    expect(calls).toContain(b); expect(calls).toContain(right);
  } finally { release(success); await first; }
});

for (const required of [true, false]) {
  test(`waiting respects the ${required ? "required" : "optional"} deadline`, async () => {
    const file = join(root, "file"); writeFileSync(file, "test");
    let release!: (result: IcaclsResult) => void, entered!: () => void;
    const held = new Promise<IcaclsResult>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const calls: string[] = [];
    setAsyncIcaclsRunnerForTests(args => { calls.push(args[0]!); if (calls.length === 1) { entered(); return held; } return Promise.resolve(success); });
    const folder = hardenSecretDirAsync(root, { required: true }); await started;
    try {
      const result = await hardenSecretPathAsync(file, { required, deadlineMs: 20 }).catch(error => error);
      if (required) { expect(result.code).toBe("ETIMEDOUT"); expect(result.message).not.toContain(file); }
      else expect(result.ok).toBe(false);
      expect(calls).toEqual([root]);
    } finally { release(success); await folder; }
    expect((await hardenSecretPathAsync(file, { required: true })).ok).toBe(true);
  });
}

test("a waiting step holds removal for its own path", async () => {
  const file = join(root, "file"); writeFileSync(file, "test");
  let release!: (result: IcaclsResult) => void, entered!: () => void;
  const held = new Promise<IcaclsResult>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  let calls = 0;
  setAsyncIcaclsRunnerForTests(() => { calls++; if (calls === 1) { entered(); return held; } return Promise.resolve(success); });
  const folder = hardenSecretDirAsync(root, { required: true }); await started;
  const fileWork = hardenSecretPathAsync(file, { required: true });
  let drained = false; const barrier = flushWindowsSecretAclReapsBeforeRemoval(file).then(() => { drained = true; });
  try { await new Promise(resolve => setTimeout(resolve, 20)); expect(drained).toBe(false); expect(calls).toBe(1); }
  finally { release(success); await Promise.all([folder, fileWork, barrier]); }
  expect(drained).toBe(true);
});

test("a retained command delays a later overlapping step", async () => {
  const file = join(root, "file"); writeFileSync(file, "test");
  let release!: (result: IcaclsResult) => void, entered!: () => void;
  const held = new Promise<IcaclsResult>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const timers: Array<() => void> = [];
  setAsyncIcaclsBeltSchedulerForTests(callback => { timers.push(callback); return () => {}; });
  const calls: string[] = [];
  setAsyncIcaclsRunnerForTests(args => { calls.push(args[0]!); if (calls.length === 1) { entered(); return held; } return Promise.resolve(success); });
  const folder = hardenSecretDirAsync(root, { required: false }); await started;
  timers[0]!(); await folder;
  const fileWork = hardenSecretPathAsync(file, { required: true });
  try { await new Promise(resolve => setTimeout(resolve, 20)); expect(calls).not.toContain(file); }
  finally { release(success); await fileWork; }
  expect(calls).toContain(file);
});

test("many registration orders finish", async () => {
  const sub = join(root, "sub"); mkdirSync(sub);
  const a = join(root, "a"), b = join(sub, "b"); writeFileSync(a, "a"); writeFileSync(b, "b");
  setAsyncIcaclsRunnerForTests(async () => success);
  const actions = [() => hardenSecretDirAsync(root, { required: true }), () => hardenSecretDirAsync(sub, { required: true }), () => hardenSecretPathAsync(a, { required: true }), () => hardenSecretPathAsync(b, { required: true })];
  function permutations<T>(items: T[]): T[][] {
    return items.length === 0 ? [[]] : items.flatMap((item, index) =>
      permutations(items.filter((_, i) => i !== index)).map(rest => [item, ...rest]));
  }
  for (const ordered of permutations(actions)) {
    resetHardenedStateForTests();
    expect((await Promise.all(ordered.map(action => action()))).every(result => result.ok)).toBe(true);
  }
});

test("a command that never exits holds back later steps only for a bounded time", async () => {
  const file = join(root, "file"); writeFileSync(file, "test");
  let release!: (result: IcaclsResult) => void, entered!: () => void;
  const held = new Promise<IcaclsResult>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const timers: Array<() => void> = [];
  setAsyncIcaclsBeltSchedulerForTests(callback => { timers.push(callback); return () => {}; });
  const calls: string[] = [];
  setAsyncIcaclsRunnerForTests(args => { calls.push(args[0]!); if (calls.length === 1) { entered(); return held; } return Promise.resolve(success); });
  jest.useFakeTimers();
  try {
    const folder = hardenSecretDirAsync(root, { required: false }); await started;
    timers[0]!(); await folder;
    const fileWork = hardenSecretPathAsync(file, { required: true });
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(calls).not.toContain(file);
    jest.advanceTimersByTime(RETAINED_COMMAND_WAIT_MS);
    expect((await fileWork).ok).toBe(true);
    expect(calls).toContain(file);
  } finally { jest.useRealTimers(); release(success); }
});

test("two steps on the same file run one after the other", async () => {
  const file = join(root, "file"); writeFileSync(file, "test");
  let release!: (result: IcaclsResult) => void, entered!: () => void;
  const held = new Promise<IcaclsResult>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  let calls = 0;
  setAsyncIcaclsRunnerForTests(() => { calls++; if (calls === 1) { entered(); return held; } return Promise.resolve(success); });
  const first = hardenSecretPathAsync(file, { required: true }); await started;
  const second = hardenSecretPathAsync(file, { required: true });
  try { await new Promise(resolve => setTimeout(resolve, 20)); expect(calls).toBe(1); }
  finally { release(success); await Promise.all([first, second]); }
  expect(calls).toBe(3);
});

test("unrelated folder steps start independently", async () => {
  const left = join(root, "left"), right = join(root, "right"); mkdirSync(left); mkdirSync(right);
  let release!: (result: IcaclsResult) => void, entered!: () => void;
  const held = new Promise<IcaclsResult>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const calls: string[] = [];
  setAsyncIcaclsRunnerForTests(args => { calls.push(args[0]!); if (calls.length === 1) { entered(); return held; } return Promise.resolve(success); });
  const first = hardenSecretDirAsync(left, { required: true }); await started;
  try { expect((await hardenSecretDirAsync(right, { required: true, deadlineMs: 100 })).ok).toBe(true); expect(calls).toContain(right); }
  finally { release(success); await first; }
});

test("a waiting step rechecks remembered state before starting", async () => {
  let release!: (result: IcaclsResult) => void, entered!: () => void;
  const held = new Promise<IcaclsResult>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  let calls = 0;
  setAsyncIcaclsRunnerForTests(() => { calls++; if (calls === 1) { entered(); return held; } return Promise.resolve(success); });
  const first = hardenSecretDirAsync(root, { required: true }); await started;
  const second = hardenSecretDirAsync(root, { required: true });
  try { await new Promise(resolve => setTimeout(resolve, 20)); expect(calls).toBe(1); }
  finally { release(success); await Promise.all([first, second]); }
  expect(calls).toBe(3);
});

test("registering a step resolves only its own path", () => {
  const lookups = spyOn(realpathSync, "native");
  const registered: { finish(): void }[] = [];
  try {
    for (let i = 0; i < 20; i++) registered.push(registerAclStep(root, true));
    expect(lookups.mock.calls.length).toBe(20);
  } finally {
    for (const step of registered) step.finish();
    lookups.mockRestore();
  }
});
