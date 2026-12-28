import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "bun:test";
import { watchdogMs } from "../helpers/ci-watchdog";
import { repoPath } from "../helpers/repo-root";

type RunningLease = {
  child: ReturnType<typeof spawn>;
  output: { value: string };
  leaseDir: string;
};

const WRAPPER = repoPath("scripts", "with-build-lease.mjs");
const NODE_RUNTIME = execFileSync("node", ["-p", "process.execPath"], { encoding: "utf8" }).trim();
const TEST_ROOTS: string[] = [];
type SpawnedChild = ReturnType<typeof spawn>;
const TEST_CHILDREN = new Set<SpawnedChild>();
const CHILD_LEASE_DIRS = new Map<SpawnedChild, string>();
const TEST_LEASE_DIRS = new Set<string>();

afterAll(async () => {
  try {
    await Promise.all([...TEST_LEASE_DIRS].map(stopLeaseHolder));
    await Promise.all([...TEST_CHILDREN].map(stopChild));
  } finally {
    for (const path of TEST_ROOTS.splice(0)) rmSync(path, { recursive: true, force: true });
  }
});

function trackChild(child: SpawnedChild): SpawnedChild {
  TEST_CHILDREN.add(child);
  return child;
}

function isRunning(child: SpawnedChild): boolean {
  return child.exitCode === null && child.signalCode === null;
}

function waitForChildExit(child: SpawnedChild): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (!isRunning(child)) return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  return new Promise(resolve => {
    let settled = false;
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      resolve({ code, signal });
    };
    child.once("exit", finish);
    child.once("close", finish);
  });
}

async function stopChild(child: SpawnedChild): Promise<void> {
  if (!isRunning(child)) return;
  try {
    if (process.platform === "win32" && child.pid) {
      execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      child.kill("SIGTERM");
    }
  } catch (error) {
    if (isRunning(child) && error?.code !== "ESRCH" && error?.code !== "ENOENT") throw error;
  }
  await Promise.race([
    waitForChildExit(child),
    new Promise(resolve => setTimeout(resolve, 1_000)),
  ]);
  if (isRunning(child)) {
    if (process.platform !== "win32" && child.pid) {
      const leaseDir = CHILD_LEASE_DIRS.get(child);
      const metadataPath = leaseDir && join(leaseDir, "holder.json");
      try {
        if (!metadataPath) throw Object.assign(new Error("lease metadata path is unavailable"), { code: "ENOENT" });
        const metadata = JSON.parse(readFileSync(metadataPath, "utf8"));
        if (metadata.wrapperPid === child.pid && Number.isSafeInteger(metadata.pid)) signalProcessGroup(metadata.pid, "SIGKILL");
      } catch (error) {
        if (error?.code !== "ESRCH" && error?.code !== "ENOENT") throw error;
      }
    } else {
      try { child.kill("SIGKILL"); }
      catch (error) { if (error?.code !== "ESRCH") throw error; }
    }
    if (isRunning(child)) {
      try { child.kill("SIGKILL"); }
      catch (error) { if (error?.code !== "ESRCH") throw error; }
    }
    await Promise.race([waitForChildExit(child), new Promise(resolve => setTimeout(resolve, 1_000))]);
  }
}

function holderPid(leaseDir: string): number | null {
  try {
    const metadata = JSON.parse(readFileSync(join(leaseDir, "holder.json"), "utf8"));
    return Number.isSafeInteger(metadata.pid) && metadata.pid > 0 ? metadata.pid : null;
  } catch (error) {
    if (error?.code === "ENOENT" || error instanceof SyntaxError) return null;
    throw error;
  }
}

function signalProcessGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if (error?.code === "ESRCH" || error?.code === "EPERM") return false;
    throw error;
  }
}

async function stopLeaseHolder(leaseDir: string): Promise<void> {
  if (process.platform === "win32") return;
  const pid = holderPid(leaseDir);
  if (!pid || !signalProcessGroup(pid, 0)) return;
  signalProcessGroup(pid, "SIGTERM");
  await new Promise(resolve => setTimeout(resolve, 1_000));
  if (signalProcessGroup(pid, 0)) signalProcessGroup(pid, "SIGKILL");
}

function testRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "opencodex-build-lease-"));
  TEST_ROOTS.push(root);
  return root;
}

function startLease(
  leaseDir: string,
  cwd: string,
  command: readonly string[],
  onLine?: (line: string) => void,
  extraEnv: Record<string, string> = {},
  runtime = process.execPath,
): RunningLease {
  mkdirSync(cwd, { recursive: true });
  mkdirSync(leaseDir, { recursive: true });
  TEST_LEASE_DIRS.add(leaseDir);
  const preflightStub = join(leaseDir, "test-preflight.mjs");
  writeFileSync(preflightStub, "process.exit(0);\n");
  const child = trackChild(spawn(runtime, [WRAPPER, "--preflight-dir", repoPath(), "--", ...command], {
    cwd,
    env: {
      ...process.env,
      NODE_ENV: "test",
      OCX_BUILD_LEASE_DIR: leaseDir,
      OCX_BUILD_LEASE_TEST_PREFLIGHT_SCRIPT: preflightStub,
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  }));
  CHILD_LEASE_DIRS.set(child, leaseDir);
  child.once("close", () => CHILD_LEASE_DIRS.delete(child));
  const output = { value: "" };
  let pending = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", chunk => {
    pending += chunk;
    output.value += chunk;
    const lines = pending.split(/\r?\n/);
    pending = lines.pop() || "";
    for (const line of lines) onLine?.(line);
  });
  child.stderr.on("data", chunk => { output.value += chunk; });
  return { child, output, leaseDir };
}

/**
 * Bounds a hung holder. On Windows the first holder starts PowerShell and its C# compiler cold, which
 * took more than 5 s once on a hosted runner and 1.5 s on the repeat. The lease itself has no such limit.
 */
function waitForText(run: RunningLease, text: string, timeoutMs = watchdogMs(5_000)): Promise<void> {
  if (run.output.value.includes(text)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let interval: ReturnType<typeof setInterval>;
    const timer = setTimeout(() => {
      clearInterval(interval);
      reject(new Error(`timed out waiting for ${text}\n${run.output.value}`));
    }, timeoutMs);
    interval = setInterval(() => {
      if (!run.output.value.includes(text)) return;
      clearTimeout(timer);
      clearInterval(interval);
      resolve();
    }, 10);
  });
}

function waitForExit(run: RunningLease): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return waitForChildExit(run.child);
}

function sleepCommand(label: string, delayMs: number): string[] {
  return [
    process.execPath,
    "-e",
    `process.stdout.write(${JSON.stringify(`${label}-start\n`)}); setTimeout(() => process.stdout.write(${JSON.stringify(`${label}-end\n`)}), ${delayMs});`,
  ];
}

function killHolder(pid: number): void {
  if (process.platform === "win32") {
    execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    execFileSync("kill", ["-KILL", String(pid)], { stdio: "ignore" });
  }
}

function sendUnixSignal(pid: number, signal: string): void {
  execFileSync("kill", [`-${signal}`, String(pid)], { stdio: "ignore" });
}

describe("with-build-lease", () => {
  test("serializes commands from separate worktree directories", async () => {
    const root = testRoot();
    const leaseDir = join(root, "lease");
    const firstCwd = join(root, "first");
    const secondCwd = join(root, "second");
    const events: string[] = [];
    const first = startLease(leaseDir, firstCwd, sleepCommand("first", 350), line => {
      if (line === "first-start" || line === "first-end") events.push(line);
    });
    await waitForText(first, "first-start");
    const second = startLease(leaseDir, secondCwd, sleepCommand("second", 50), line => {
      if (line === "second-start" || line === "second-end") events.push(line);
    });
    const firstResult = await waitForExit(first);
    const secondResult = await waitForExit(second);
    expect(firstResult).toEqual({ code: 0, signal: null });
    expect(secondResult).toEqual({ code: 0, signal: null });
    expect(events.indexOf("first-end")).toBeGreaterThanOrEqual(0);
    expect(events.indexOf("first-end")).toBeLessThan(events.indexOf("second-start"));
  });

  test("serializes through the Perl advisory-lock fallback when flock is unavailable", async () => {
    if (process.platform === "win32") return;
    const root = testRoot();
    const leaseDir = join(root, "lease");
    const bin = join(root, "bin");
    mkdirSync(bin, { recursive: true });
    const perl = execFileSync("sh", ["-c", "command -v perl"], { encoding: "utf8" }).trim();
    symlinkSync(perl, join(bin, "perl"));
    const setsid = execFileSync("sh", ["-c", "command -v setsid || true"], { encoding: "utf8" }).trim();
    if (setsid) symlinkSync(setsid, join(bin, "setsid"));
    const events: string[] = [];
    const first = startLease(leaseDir, join(root, "first"), sleepCommand("perl-first", 250), line => {
      if (line === "perl-first-start" || line === "perl-first-end") events.push(line);
    }, { PATH: bin });
    await waitForText(first, "perl-first-start");
    const second = startLease(leaseDir, join(root, "second"), sleepCommand("perl-second", 20), line => {
      if (line === "perl-second-start" || line === "perl-second-end") events.push(line);
    }, { PATH: bin });
    expect(await waitForExit(first)).toEqual({ code: 0, signal: null });
    expect(await waitForExit(second)).toEqual({ code: 0, signal: null });
    expect(events.indexOf("perl-first-end")).toBeLessThan(events.indexOf("perl-second-start"));
  });

  test("releases the OS lock after the holder process is killed", async () => {
    const root = testRoot();
    const leaseDir = join(root, "lease");
    const cwd = join(root, "holder");
    const holder = startLease(leaseDir, cwd, [
      process.execPath,
      "-e",
      `process.stdout.write("holder-start\\n"); setTimeout(() => {}, 30_000);`,
    ]);
    await waitForText(holder, "holder-start");
    const metadataPath = join(leaseDir, "holder.json");
    for (let attempt = 0; attempt < 100 && !existsSync(metadataPath); attempt += 1) await new Promise(resolve => setTimeout(resolve, 10));
    const metadata = JSON.parse(readFileSync(metadataPath, "utf8"));
    expect(Number.isInteger(metadata.pid)).toBe(true);
    killHolder(metadata.pid);
    await new Promise(resolve => setTimeout(resolve, 100));

    const waiter = startLease(leaseDir, cwd, [process.execPath, "-e", "console.log('waiter-ok')"]);
    const waiterResult = await waitForExit(waiter);
    expect(waiterResult).toEqual({ code: 0, signal: null });
    expect(waiter.output.value).toContain("waiter-ok");
    if (holder.child.exitCode === null && holder.child.signalCode === null && holder.child.pid) killHolder(holder.child.pid);
  });

  test("keeps the lease with the running command after the wrapper is killed", async () => {
    if (process.platform === "win32") return;
    const root = testRoot();
    const leaseDir = join(root, "lease");
    const marker = join(root, "command-finished");
    const holder = startLease(leaseDir, join(root, "holder"), [
      process.execPath,
      "-e",
      `console.log("death-start"); setTimeout(() => require("node:fs").writeFileSync(${JSON.stringify(marker)}, "done"), 300);`,
    ]);
    await waitForText(holder, "death-start");
    const metadata = JSON.parse(readFileSync(join(leaseDir, "holder.json"), "utf8"));
    killHolder(metadata.wrapperPid);
    const waiter = startLease(leaseDir, join(root, "waiter"), [
      process.execPath,
      "-e",
      `console.log(require("node:fs").existsSync(${JSON.stringify(marker)}) ? "waiter-saw-true" : "waiter-saw-false")`,
    ]);
    expect(await waitForExit(waiter)).toEqual({ code: 0, signal: null });
    expect(waiter.output.value).toContain("waiter-saw-true");
  });

  test("forwards repeated signals and preserves command exit statuses", async () => {
    if (process.platform === "win32") return;
    const root = testRoot();
    const leaseDir = join(root, "lease");
    const repeated = startLease(leaseDir, join(root, "repeated"), [
      NODE_RUNTIME,
      "-e",
      "console.log('command-ready'); process.on('SIGINT', () => console.log('got-int')); process.on('SIGTERM', () => process.exit(9)); setTimeout(() => {}, 30_000);",
    ], undefined, {}, NODE_RUNTIME);
    await waitForText(repeated, "command-ready");
    const repeatedMetadataPath = join(leaseDir, "holder.json");
    for (let attempt = 0; attempt < 100 && !existsSync(repeatedMetadataPath); attempt += 1) await new Promise(resolve => setTimeout(resolve, 10));
    const repeatedMetadata = JSON.parse(readFileSync(repeatedMetadataPath, "utf8"));
    sendUnixSignal(repeatedMetadata.wrapperPid, "INT");
    await waitForText(repeated, "got-int");
    sendUnixSignal(repeatedMetadata.wrapperPid, "TERM");
    expect(await waitForExit(repeated)).toEqual({ code: 9, signal: null });

    const killed = startLease(leaseDir, join(root, "killed"), [NODE_RUNTIME, "-e", "process.kill(process.pid, 'SIGKILL')"]);
    expect(await waitForExit(killed)).toEqual({ code: 137, signal: null });

    const flockGrandchildMarker = join(root, "flock-grandchild-alive");
    const flockSignal = startLease(leaseDir, join(root, "flock-signal"), [
      NODE_RUNTIME,
      "-e",
      `const fs=require('node:fs'); const cp=require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>fs.writeFileSync(${JSON.stringify(flockGrandchildMarker)},"alive"),500)'],{stdio:'ignore'}); fs.writeFileSync(${JSON.stringify(join(root, "flock-grandchild-pid"))},String(cp.pid)); console.log('flock-ready'); process.on('SIGTERM', () => process.exit(9)); setTimeout(() => {}, 30_000);`,
    ]);
    await waitForText(flockSignal, "flock-ready");
    const flockMetadata = JSON.parse(readFileSync(join(leaseDir, "holder.json"), "utf8"));
    sendUnixSignal(flockMetadata.wrapperPid, "TERM");
    expect(await waitForExit(flockSignal)).toEqual({ code: 9, signal: null });
    await new Promise(resolve => setTimeout(resolve, 700));
    expect(existsSync(flockGrandchildMarker)).toBe(false);

    const perlBin = join(root, "perl-bin");
    mkdirSync(perlBin, { recursive: true });
    symlinkSync(execFileSync("sh", ["-c", "command -v perl"], { encoding: "utf8" }).trim(), join(perlBin, "perl"));
    const perlSignal = startLease(leaseDir, join(root, "perl-signal"), [
      NODE_RUNTIME,
      "-e",
      `const fs=require('node:fs'); const cp=require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>fs.writeFileSync(${JSON.stringify(join(root, "grandchild-alive"))},"alive"),500)'],{stdio:'ignore'}); fs.writeFileSync(${JSON.stringify(join(root, "grandchild-pid"))},String(cp.pid)); console.log('perl-ready'); process.on('SIGTERM', () => process.exit(9)); setTimeout(() => {}, 30_000);`,
    ], undefined, { PATH: perlBin }, NODE_RUNTIME);
    await waitForText(perlSignal, "perl-ready");
    const perlMetadata = JSON.parse(readFileSync(join(leaseDir, "holder.json"), "utf8"));
    sendUnixSignal(perlMetadata.wrapperPid, "TERM");
    expect(await waitForExit(perlSignal)).toEqual({ code: 9, signal: null });
    await new Promise(resolve => setTimeout(resolve, 700));
    expect(existsSync(join(root, "grandchild-alive"))).toBe(false);
  });

  test("refuses before the wrapped command when preflight cannot measure its volume", async () => {
    const root = testRoot();
    const leaseDir = join(root, "lease");
    const marker = join(root, "wrapped-ran");
    const lowDiskStub = join(leaseDir, "test-preflight-low-disk.mjs");
    mkdirSync(leaseDir, { recursive: true });
    writeFileSync(lowDiskStub, "console.error('simulated free space below 40 GiB'); process.exit(1);\n");
    const run = startLease(leaseDir, root, [process.execPath, "-e", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran")`], undefined, {
      OCX_BUILD_LEASE_TEST_PREFLIGHT_SCRIPT: lowDiskStub,
    });
    const result = await waitForExit(run);
    expect(result.code).not.toBe(0);
    expect(result.signal).toBeNull();
    expect(run.output.value).toContain("simulated free space below 40 GiB");
    expect(existsSync(marker)).toBe(false);
  });

  test("records holder metadata, propagates the wrapped exit code and rejects invalid usage", async () => {
    const root = testRoot();
    const leaseDir = join(root, "lease");
    const cwd = join(root, "worktree");
    const run = startLease(leaseDir, cwd, [
      process.execPath,
      "-e",
      "console.log('inspect-start'); console.log('line-two'); console.log('line-three'); setTimeout(() => process.exit(37), 100);",
      "--token=PH11_SECRET_SENTINEL",
    ]);
    await waitForText(run, "inspect-start");
    const metadata = JSON.parse(readFileSync(join(leaseDir, "holder.json"), "utf8"));
    expect(metadata.version).toBe(1);
    expect(metadata.owner).toBe(realpathSync.native(cwd));
    expect(Number.isInteger(metadata.pid)).toBe(true);
    expect(metadata.command).toContain(process.execPath);
    expect(JSON.stringify(metadata)).not.toContain("PH11_SECRET_SENTINEL");
    expect(Number.isNaN(Date.parse(metadata.startedAt))).toBe(false);
    expect(await waitForExit(run)).toEqual({ code: 37, signal: null });
    expect(run.output.value).toContain("line-two");
    expect(run.output.value).toContain("line-three");
    expect(existsSync(join(leaseDir, "holder.json"))).toBe(true);

    const windowsPathProbe = "C:\\Users\\runneradmin\\.bun\\bin\\bun.exe\n\t";
    const pathProbe = startLease(leaseDir, cwd, [windowsPathProbe]);
    expect((await waitForExit(pathProbe)).code).not.toBe(0);
    const pathMetadata = JSON.parse(readFileSync(join(leaseDir, "holder.json"), "utf8"));
    expect(pathMetadata.command).toContain(String.raw`C:\Users\runneradmin\.bun\bin\bun.exe`);
    expect(pathMetadata.command).not.toMatch(/[\u0000-\u001f\u007f]/);

    const invalid = trackChild(spawn(process.execPath, [WRAPPER], { cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true }));
    let invalidOutput = "";
    invalid.stderr.setEncoding("utf8");
    invalid.stderr.on("data", chunk => { invalidOutput += chunk; });
    const invalidResult = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => invalid.once("close", (code, signal) => resolve({ code, signal })));
    expect(invalidResult).toEqual({ code: 2, signal: null });
    expect(invalidOutput).toContain("a wrapped command is required after --");

    const bareBun = trackChild(spawn(process.execPath, [WRAPPER, "--", process.execPath, "-e", "console.log('bare-bun-ok')"], {
      cwd,
      env: { ...process.env, NODE_ENV: "test", OCX_BUILD_LEASE_DIR: leaseDir, OCX_BUILD_LEASE_TEST_PREFLIGHT_SCRIPT: join(leaseDir, "test-preflight.mjs") },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    }));
    let bareOutput = "";
    bareBun.stdout.setEncoding("utf8");
    bareBun.stderr.setEncoding("utf8");
    bareBun.stdout.on("data", chunk => { bareOutput += chunk; });
    bareBun.stderr.on("data", chunk => { bareOutput += chunk; });
    const bareResult = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => bareBun.once("close", (code, signal) => resolve({ code, signal })));
    expect(bareResult).toEqual({ code: 0, signal: null });
    expect(bareOutput).toContain("bare-bun-ok");

    const piped = trackChild(spawn(process.execPath, [WRAPPER, "--", process.execPath, "-e", "process.stdin.setEncoding('utf8'); process.stdin.on('data', chunk => process.stdout.write(chunk));"], {
      cwd,
      env: { ...process.env, NODE_ENV: "test", OCX_BUILD_LEASE_DIR: leaseDir, OCX_BUILD_LEASE_TEST_PREFLIGHT_SCRIPT: join(leaseDir, "test-preflight.mjs") },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    }));
    let pipedOutput = "";
    piped.stdout.setEncoding("utf8");
    piped.stderr.setEncoding("utf8");
    piped.stdout.on("data", chunk => { pipedOutput += chunk; });
    piped.stderr.on("data", chunk => { pipedOutput += chunk; });
    piped.stdin.write("piped-input");
    piped.stdin.end();
    const pipedResult = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => piped.once("close", (code, signal) => resolve({ code, signal })));
    expect(pipedResult).toEqual({ code: 0, signal: null });
    expect(pipedOutput).toContain("piped-input");

    const closedStdout = startLease(leaseDir, join(root, "closed-stdout"), [
      process.execPath,
      "-e",
      "process.stdout.on('error', () => {}); process.stdout.write('pipe-ready\\n'); setTimeout(() => { process.stdout.write('x'.repeat(1024 * 1024)); process.stderr.write('stderr-after-epipe\\n'); setTimeout(() => process.exit(0), 50); }, 100);",
    ]);
    await waitForText(closedStdout, "pipe-ready");
    closedStdout.child.stdout.destroy();
    expect(await waitForExit(closedStdout)).toEqual({ code: 0, signal: null });
    expect(closedStdout.output.value).toContain("stderr-after-epipe");
  });

  test("Windows launcher uses unsigned Win32 sentinels and preserves high exit bits", () => {
    const source = readFileSync(WRAPPER, "utf8");
    expect(source).toContain("[uint32]::MaxValue");
    expect(source).toContain("[BitConverter]::ToInt32([BitConverter]::GetBytes($exitCode), 0)");
    expect(source).toContain("return (code & 0xff) || 1");
    expect(source).not.toContain("[uint32]0xFFFFFFFF");
  });
});
