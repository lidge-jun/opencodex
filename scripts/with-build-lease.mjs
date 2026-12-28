#!/usr/bin/env node

import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { constants as osConstants, homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { quotePowerShell } from "../src/lib/powershell-quote.mjs";

const WRITE_METADATA_ARG = "--ocx-build-lease-write-metadata";
const LOCK_FILE = "build.lock";
const METADATA_FILE = "holder.json";
const PREFLIGHT_SCRIPT = fileURLToPath(new URL("./rust-preflight.mjs", import.meta.url));
const SCRIPT_PATH = fileURLToPath(import.meta.url);
const READY_PREFIX = "READY\t";
const POWERSHELL_WRITE_METADATA_ARG = quotePowerShell(WRITE_METADATA_ARG);
const POSIX_USE_SETSID = "${OCX_BUILD_LEASE_USE_SETSID:-0}";

function installOutputErrorHandlers() {
  for (const stream of [process.stdout, process.stderr]) {
    stream.on("error", error => {
      if (error?.code !== "EPIPE") throw error;
    });
  }
}

function usage() {
  return [
    "Usage: with-build-lease.mjs [--preflight-dir DIR] -- COMMAND [ARG ...]",
    "",
    "Serialize a build-like command behind the per-user, per-machine Rust build lease.",
    "The command runs only after scripts/rust-preflight.mjs accepts the checkout volume.",
  ].join("\n");
}

function failUsage(message) {
  throw Object.assign(new Error(message), { usageError: true });
}

function parseArgs(args) {
  let preflightDir = process.cwd();
  let index = 0;
  // Bun consumes a bare `--` before it populates process.argv when the script
  // is launched as `bun script.mjs -- command`. Preserve that documented form.
  if (process.versions.bun && args.length > 0 && !args[0].startsWith("-")) {
    return { command: args, preflightDir };
  }
  while (index < args.length && args[index] !== "--") {
    const arg = args[index];
    if (arg === "--help" || arg === "-h") return { help: true };
    if (arg === "--preflight-dir") {
      if (!args[index + 1] || args[index + 1] === "--") failUsage("--preflight-dir requires a directory");
      preflightDir = args[index + 1];
      index += 2;
      continue;
    }
    failUsage(`unknown option ${arg}`);
  }
  if (args[index] !== "--" || args.length === index + 1) {
    failUsage("a wrapped command is required after --");
  }
  return { command: args.slice(index + 1), preflightDir };
}

function defaultLeaseDir(env = process.env, platform = process.platform) {
  if (env.OCX_BUILD_LEASE_DIR) return env.OCX_BUILD_LEASE_DIR;
  if (platform === "win32") {
    return join(env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "opencodex", "build-lease");
  }
  return join(env.XDG_CACHE_HOME || join(homedir(), ".cache"), "opencodex", "build-lease");
}

function ensureLeaseDir(path) {
  if (!isAbsolute(path)) throw new Error("OCX_BUILD_LEASE_DIR must be an absolute path");
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const entry = lstatSync(path);
  if (!entry.isDirectory() || entry.isSymbolicLink()) {
    throw new Error(`build lease directory is not a real directory: ${path}`);
  }
}

function resolvePreflightScript(env = process.env) {
  if (env.NODE_ENV === "test" && env.OCX_BUILD_LEASE_TEST_PREFLIGHT_SCRIPT) {
    if (!isAbsolute(env.OCX_BUILD_LEASE_TEST_PREFLIGHT_SCRIPT)) {
      throw new Error("OCX_BUILD_LEASE_TEST_PREFLIGHT_SCRIPT must be absolute");
    }
    return env.OCX_BUILD_LEASE_TEST_PREFLIGHT_SCRIPT;
  }
  return PREFLIGHT_SCRIPT;
}

function commandSummary(command) {
  const executable = typeof command[0] === "string" ? command[0].replace(/[\u0000-\u001f\u007f]/g, " ") : "";
  const safeSubcommands = new Set(["build", "check", "clippy", "fmt", "run", "test"]);
  const subcommand = command.slice(1).find(value => safeSubcommands.has(value));
  return subcommand ? `${executable} ${subcommand}` : executable;
}

function worktreePath() {
  try { return realpathSync.native(process.cwd()); }
  catch { return process.cwd(); }
}

function writeMetadata(path, metadata) {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(metadata, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
  try {
    renameSync(temporary, path);
  } catch (error) {
    if (process.platform !== "win32" || !existsSync(path)) throw error;
    const replaceScript = `[IO.File]::Replace(${quotePowerShell(temporary)}, ${quotePowerShell(path)}, [NullString]::Value, $true)`;
    const replaced = ["powershell.exe", "pwsh"].some(executable => {
      const result = spawnSync(executable, ["-NoProfile", "-NonInteractive", "-Command", replaceScript], { stdio: "ignore", windowsHide: true });
      return result.error?.code !== "ENOENT" && result.status === 0;
    });
    if (!replaced) {
      rmSync(temporary, { force: true });
      throw error;
    }
    rmSync(temporary, { force: true });
  }
}

function writeMetadataFromEnvironment(path) {
  const metadata = JSON.parse(process.env.OCX_BUILD_LEASE_METADATA_JSON || "null");
  const pid = Number(process.env.OCX_BUILD_LEASE_HOLDER_PID);
  if (!metadata || !Number.isSafeInteger(pid) || pid <= 0) {
    throw new Error("build lease metadata environment is incomplete");
  }
  metadata.pid = pid;
  metadata.startedAt = new Date().toISOString();
  writeMetadata(path, metadata);
}

function spawnHolder(command, args, env) {
  return spawn(command, args, {
    cwd: process.cwd(),
    env,
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
    windowsHide: true,
  });
}

function signalHolderTree(child, signal) {
  if (process.platform !== "win32" && child.pid) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch (error) {
      if (!isExpectedProcessError(error)) throw error;
    }
  }
  try {
    child.kill(signal);
  } catch (error) {
    if (!isExpectedProcessError(error)) throw error;
  }
}

function isExpectedProcessError(error) {
  return error?.code === "ESRCH" || error?.code === "EPERM" || error?.code === "EINVAL" || error?.code === "ENOSYS";
}

function readyHolder(child, label) {
  return new Promise((resolve, reject) => {
    let stdout = Buffer.alloc(0);
    let stderr = Buffer.alloc(0);
    let settled = false;
    const rejectWith = error => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const readyMarker = Buffer.from(READY_PREFIX);
    const closeOnBrokenOutput = (stream, error) => {
      if (error?.code === "EPIPE") {
        stream.destroy();
      }
    };
    const stdoutError = error => closeOnBrokenOutput(child.stdout, error);
    const stderrError = error => closeOnBrokenOutput(child.stderr, error);
    process.stdout.on("error", stdoutError);
    process.stderr.on("error", stderrError);
    child.once("exit", () => {
      process.stdout.removeListener("error", stdoutError);
      process.stderr.removeListener("error", stderrError);
    });
    child.stdout.on("data", chunk => {
      if (settled) {
        process.stdout.write(chunk);
        return;
      }
      stdout = Buffer.concat([stdout, chunk]);
      const marker = stdout.indexOf(readyMarker);
      if (marker < 0) return;
      const lineEnd = stdout.indexOf(0x0a, marker + readyMarker.length);
      if (lineEnd < 0) return;
      const pid = Number(stdout.subarray(marker + readyMarker.length, lineEnd).toString("utf8").trim());
      if (!Number.isSafeInteger(pid) || pid <= 0) {
        rejectWith(new Error(`${label} reported an invalid holder PID`));
        return;
      }
      process.stdout.write(stdout.subarray(0, marker));
      process.stdout.write(stdout.subarray(lineEnd + 1));
      if (stderr.length > 0) process.stderr.write(stderr);
      stdout = Buffer.alloc(0);
      stderr = Buffer.alloc(0);
      settled = true;
      resolve({ child, pid });
    });
    child.stderr.on("data", chunk => {
      if (settled) process.stderr.write(chunk);
      else stderr = Buffer.concat([stderr, chunk]);
    });
    child.once("error", error => rejectWith(Object.assign(error, { spawnError: true })));
    child.once("exit", (code, signal) => {
      if (settled) return;
      const detail = stderr.toString("utf8").trim() || stdout.toString("utf8").trim();
      rejectWith(new Error(`${label} exited before acquiring the build lease (${code ?? signal ?? "unknown"})${detail ? `: ${detail}` : ""}`));
    });
  });
}

const POSIX_LOCK_RUNNER = String.raw`set -eu
supervisor_pid=$PPID
command_pid=$$
(
  while kill -0 "$supervisor_pid" 2>/dev/null && kill -0 "$command_pid" 2>/dev/null; do /bin/sleep 0.1; done
  if ! kill -0 "$supervisor_pid" 2>/dev/null; then kill -TERM -"$command_pid" 2>/dev/null || true; fi
) >/dev/null 2>&1 &
"$OCX_BUILD_LEASE_RUNTIME" "$OCX_BUILD_LEASE_PREFLIGHT" "$OCX_BUILD_LEASE_PREFLIGHT_DIR" >&2
export OCX_BUILD_LEASE_HOLDER_PID=$$
"$OCX_BUILD_LEASE_RUNTIME" "$OCX_BUILD_LEASE_SCRIPT" --ocx-build-lease-write-metadata "$OCX_BUILD_LEASE_METADATA_PATH"
printf 'READY\t%s\n' "$$"
if [ "${POSIX_USE_SETSID}" = 1 ] && command -v setsid >/dev/null 2>&1; then exec setsid "$@"; fi
exec "$@"
`;

// Perl's default close-on-exec ceiling is fd 2. The parent keeps the lock and
// waits while the child closes its inherited descriptor before exec. This
// prevents detached command descendants from extending the lease.
const PERL_LOCKER = String.raw`$^F = 1000000; use Fcntl qw(LOCK_EX); use POSIX qw(setpgid); open my $fh, '>>', $ARGV[0] or die "open: $!\n"; flock($fh, LOCK_EX) or die "flock: $!\n"; my $pid = fork(); die "fork: $!\n" unless defined $pid; if ($pid == 0) { eval { setpgid(0, 0) }; close $fh; exec @ARGV[1..$#ARGV] or die "exec: $!\n"; } for my $signal (qw(INT TERM HUP QUIT)) { $SIG{$signal} = sub { kill $signal, -$pid; }; } waitpid($pid, 0); my $status = $?; exit(($status & 127) ? 128 + ($status & 127) : ($status >> 8));`;

const POWERSHELL_LOCKER = String.raw`
$ErrorActionPreference = 'Stop'
$commandJson = $env:OCX_BUILD_LEASE_COMMAND_JSON
Remove-Item Env:OCX_BUILD_LEASE_COMMAND_JSON -ErrorAction SilentlyContinue
$path = $env:OCX_BUILD_LEASE_LOCK_PATH
$stream = $null
while ($true) {
  try {
    $stream = [System.IO.FileStream]::new($path, [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::ReadWrite)
    try {
      $stream.Lock(0, [Int64]::MaxValue)
      break
    } catch [System.IO.IOException] {
      $stream.Dispose()
      $stream = $null
      Start-Sleep -Milliseconds 100
    }
  } catch [System.UnauthorizedAccessException] {
    throw
  }
}
$preflightLines = & $env:OCX_BUILD_LEASE_RUNTIME $env:OCX_BUILD_LEASE_PREFLIGHT $env:OCX_BUILD_LEASE_PREFLIGHT_DIR
$preflightLines | ForEach-Object { [Console]::Error.WriteLine([string]$_) }
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
$env:OCX_BUILD_LEASE_HOLDER_PID = $PID
& $env:OCX_BUILD_LEASE_RUNTIME $env:OCX_BUILD_LEASE_SCRIPT ${POWERSHELL_WRITE_METADATA_ARG} $env:OCX_BUILD_LEASE_METADATA_PATH
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
[Console]::Out.WriteLine(("READY" + [char]9 + $PID))
[Console]::Out.Flush()
$job = $null
$runnerProcessHandle = [IntPtr]::Zero
$runnerThreadHandle = [IntPtr]::Zero
$code = 127
try {
  Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class OcxBuildLeaseJob {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool SetInformationJobObject(IntPtr job, int kind, IntPtr info, uint length);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern bool CreateProcess(string application, System.Text.StringBuilder commandLine, IntPtr processAttributes, IntPtr threadAttributes, bool inheritHandles, uint flags, IntPtr environment, string directory, ref StartupInfo startup, out ProcessInfo process);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool GetExitCodeProcess(IntPtr process, out uint code);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool TerminateProcess(IntPtr process, uint code);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr GetStdHandle(int kind);
  [StructLayout(LayoutKind.Sequential)] public struct Basic { public long processTime; public long jobTime; public uint flags; public UIntPtr minWorkingSet; public UIntPtr maxWorkingSet; public uint activeProcessLimit; public UIntPtr affinity; public uint priority; public uint scheduling; }
  [StructLayout(LayoutKind.Sequential)] public struct Io { public ulong readOps; public ulong writeOps; public ulong otherOps; public ulong readBytes; public ulong writeBytes; public ulong otherBytes; }
  [StructLayout(LayoutKind.Sequential)] public struct Extended { public Basic basic; public Io io; public UIntPtr processMemoryLimit; public UIntPtr jobMemoryLimit; public UIntPtr peakProcessMemoryUsed; public UIntPtr peakJobMemoryUsed; }
  [StructLayout(LayoutKind.Sequential)] public struct StartupInfo { public int cb; public IntPtr reserved; public IntPtr desktop; public IntPtr title; public int x; public int y; public int xSize; public int ySize; public int xCountChars; public int yCountChars; public int fillAttribute; public int flags; public short showWindow; public short reserved2; public IntPtr reserved3; public IntPtr stdInput; public IntPtr stdOutput; public IntPtr stdError; }
  [StructLayout(LayoutKind.Sequential)] public struct ProcessInfo { public IntPtr process; public IntPtr thread; public uint processId; public uint threadId; }
}
"@
  $job = [OcxBuildLeaseJob]::CreateJobObject([IntPtr]::Zero, $null)
  if ($job -eq [IntPtr]::Zero) { throw "CreateJobObject failed" }
  $basic = New-Object OcxBuildLeaseJob+Basic
  $basic.flags = [uint32]0x2000
  $limits = New-Object OcxBuildLeaseJob+Extended
  $limits.basic = $basic
  $size = [Runtime.InteropServices.Marshal]::SizeOf($limits)
  $memory = [Runtime.InteropServices.Marshal]::AllocHGlobal($size)
  try {
    [Runtime.InteropServices.Marshal]::StructureToPtr($limits, $memory, $false)
    if (-not [OcxBuildLeaseJob]::SetInformationJobObject($job, 9, $memory, [uint32]$size)) { throw "SetInformationJobObject failed" }
  } finally { [Runtime.InteropServices.Marshal]::FreeHGlobal($memory) }
$parsed = ConvertFrom-Json -InputObject $commandJson
  $command = @($parsed | ForEach-Object { $_ })
  $quoteWindowsArgument = { param([string]$value)
    if ($value.Length -gt 0 -and $value -notmatch '[\s"]') { return $value }
    $slash = [string][char]92; $result = '"'; $slashes = 0
    foreach ($character in $value.ToCharArray()) {
      if ($character -eq [char]92) { $slashes++; continue }
      if ($character -eq '"') { $result += ($slash * (2 * $slashes + 1)) + '"'; $slashes = 0; continue }
      if ($slashes -gt 0) { $result += ($slash * $slashes); $slashes = 0 }
      $result += $character
    }
    if ($slashes -gt 0) { $result += ($slash * (2 * $slashes)) }
    return $result + '"'
  }
  $arguments = @($command | ForEach-Object { & $quoteWindowsArgument ([string]$_) })
  $commandLine = New-Object System.Text.StringBuilder(($arguments -join ' '))
  $startup = New-Object OcxBuildLeaseJob+StartupInfo
  $startup.cb = [Runtime.InteropServices.Marshal]::SizeOf($startup)
  $startup.flags = 0x100
  $startup.stdInput = [OcxBuildLeaseJob]::GetStdHandle(-10)
  $startup.stdOutput = [OcxBuildLeaseJob]::GetStdHandle(-11)
  $startup.stdError = [OcxBuildLeaseJob]::GetStdHandle(-12)
  $processInfo = New-Object OcxBuildLeaseJob+ProcessInfo
  if (-not [OcxBuildLeaseJob]::CreateProcess([NullString]::Value, $commandLine, [IntPtr]::Zero, [IntPtr]::Zero, $true, 0x4, [IntPtr]::Zero, [NullString]::Value, [ref]$startup, [ref]$processInfo)) { throw "command process failed to start" }
  $runnerProcessHandle = $processInfo.process
  $runnerThreadHandle = $processInfo.thread
  if (-not [OcxBuildLeaseJob]::AssignProcessToJobObject($job, $runnerProcessHandle)) {
    [OcxBuildLeaseJob]::TerminateProcess($runnerProcessHandle, 127) | Out-Null
    throw "AssignProcessToJobObject failed"
  }
  if ([OcxBuildLeaseJob]::ResumeThread($runnerThreadHandle) -eq [uint32]::MaxValue) {
    [OcxBuildLeaseJob]::TerminateProcess($runnerProcessHandle, 127) | Out-Null
    throw "ResumeThread failed"
  }
  [OcxBuildLeaseJob]::WaitForSingleObject($runnerProcessHandle, [uint32]::MaxValue) | Out-Null
  $exitCode = [uint32]0
  if (-not [OcxBuildLeaseJob]::GetExitCodeProcess($runnerProcessHandle, [ref]$exitCode)) { throw "GetExitCodeProcess failed" }
  $code = [BitConverter]::ToInt32([BitConverter]::GetBytes($exitCode), 0)
} catch {
  if ($runnerProcessHandle -ne [IntPtr]::Zero) {
    try {
      $existingCode = [uint32]0
      if ([OcxBuildLeaseJob]::GetExitCodeProcess($runnerProcessHandle, [ref]$existingCode) -and $existingCode -eq 259) {
        [OcxBuildLeaseJob]::TerminateProcess($runnerProcessHandle, 127) | Out-Null
      }
    } catch { $alreadyExited = $true }
  }
  [Console]::Error.WriteLine($_.Exception.Message)
  $code = 127
} finally {
  if ($runnerThreadHandle -ne [IntPtr]::Zero) { [OcxBuildLeaseJob]::CloseHandle($runnerThreadHandle) | Out-Null }
  if ($runnerProcessHandle -ne [IntPtr]::Zero) { [OcxBuildLeaseJob]::CloseHandle($runnerProcessHandle) | Out-Null }
  if ($null -ne $job) { [OcxBuildLeaseJob]::CloseHandle($job) | Out-Null }
  try { $stream.Unlock(0, [Int64]::MaxValue) } catch { $unlockAlreadyReleased = $true }
  $stream.Dispose()
}
exit $code
`;

async function acquireHolder(lockPath, { command, preflightDir, metadataPath, metadata, onSpawn }) {
  const commonEnv = {
    ...process.env,
    OCX_BUILD_LEASE_RUNTIME: process.execPath,
    OCX_BUILD_LEASE_SCRIPT: SCRIPT_PATH,
    OCX_BUILD_LEASE_PREFLIGHT: resolvePreflightScript(),
    OCX_BUILD_LEASE_PREFLIGHT_DIR: preflightDir,
    OCX_BUILD_LEASE_METADATA_PATH: metadataPath,
    OCX_BUILD_LEASE_METADATA_JSON: JSON.stringify(metadata),
    OCX_BUILD_LEASE_USE_SETSID: "0",
  };
  if (process.platform === "win32") {
    const env = {
      ...commonEnv,
      OCX_BUILD_LEASE_LOCK_PATH: lockPath,
      OCX_BUILD_LEASE_COMMAND_JSON: JSON.stringify(command),
    };
    for (const executable of ["powershell.exe", "pwsh"]) {
      const child = spawnHolder(executable, ["-NoProfile", "-NonInteractive", "-Command", POWERSHELL_LOCKER], env);
      onSpawn?.(child);
      try { return await readyHolder(child, executable); }
      catch (error) {
        if (error.spawnError && error.code === "ENOENT") continue;
        throw error;
      }
    }
    throw new Error("no PowerShell executable is available for the Windows build lease");
  }

  const shellArgs = ["/bin/sh", "-c", POSIX_LOCK_RUNNER, "opencodex-build-lease", ...command];
  const setsidAvailable = spawnSync("/bin/sh", ["-c", "command -v setsid >/dev/null 2>&1"], { stdio: "ignore" }).status === 0;
  if (setsidAvailable) {
    // Keep the advisory lock in flock's supervisor and close its descriptor in
    // the shell child. The supervisor waits for the command and releases the
    // lock when the command exits, even if a descendant remains alive.
    const flockEnv = { ...commonEnv, OCX_BUILD_LEASE_USE_SETSID: "1" };
    const flock = spawnHolder("flock", ["-o", "-x", lockPath, ...shellArgs], flockEnv);
    onSpawn?.(flock);
    try {
      return await readyHolder(flock, "flock");
    } catch (error) {
      if (error.code !== "ENOENT" && !/invalid option|unrecognized option|illegal option/i.test(error.message)) throw error;
    }
  }

  const perl = spawnHolder("perl", ["-e", PERL_LOCKER, lockPath, ...shellArgs], commonEnv);
  onSpawn?.(perl);
  return readyHolder(perl, "Perl flock fallback");
}

function signalExitCode(signal) {
  return 128 + (osConstants.signals?.[signal] ?? 1);
}

function runtimeExitCode(code) {
  if (process.platform === "win32" && process.versions.bun && code !== 0 && (code < 0 || code > 255)) {
    return (code & 0xff) || 1;
  }
  return code;
}

function waitForHolder(child) {
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      // A detached descendant can retain the inherited stdout/stderr pipe
      // after the holder exits. The command status settles the lease here,
      // so do not let that unrelated descriptor keep the wrapper alive.
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ code, signal });
    });
  });
}

async function runLease({ command, preflightDir }) {
  const leaseDir = defaultLeaseDir();
  ensureLeaseDir(leaseDir);
  const lockPath = join(leaseDir, LOCK_FILE);
  const metadataPath = join(leaseDir, METADATA_FILE);
  const metadata = {
    version: 1,
    owner: worktreePath(),
    wrapperPid: process.pid,
    command: commandSummary(command),
    startedAt: new Date().toISOString(),
  };
  let holderChild;
  let activeHolderPid;
  const pendingSignals = [];
  const forwardSignal = signal => {
    pendingSignals.push(signal);
    try {
      if (activeHolderPid && process.platform !== "win32") {
        try { process.kill(-activeHolderPid, signal); }
        catch (error) {
          if (!isExpectedProcessError(error)) throw error;
          try { process.kill(activeHolderPid, signal); }
          catch (fallbackError) {
            if (!isExpectedProcessError(fallbackError)) throw fallbackError;
          }
        }
      } else if (activeHolderPid) process.kill(activeHolderPid, signal);
      else if (holderChild) signalHolderTree(holderChild, signal);
    } catch (error) {
      if (!isExpectedProcessError(error)) throw error;
    }
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"]) process.on(signal, forwardSignal);
  try {
    let holder;
    try {
      holder = await acquireHolder(lockPath, { command, preflightDir, metadataPath, metadata, onSpawn: child => {
        holderChild = child;
        for (const signal of pendingSignals) {
          signalHolderTree(child, signal);
        }
      } });
    } catch (error) {
      if (pendingSignals.length > 0) return signalExitCode(pendingSignals.at(-1));
      throw error;
    }
    holderChild = holder.child;
    activeHolderPid = holder.pid;
    for (const signal of pendingSignals) {
      try {
        process.kill(activeHolderPid, signal);
      } catch (error) {
        if (!isExpectedProcessError(error)) throw error;
      }
    }
    metadata.pid = holder.pid;
    holder.child.stdin.on("error", error => {
      if (error?.code !== "EPIPE") console.error(`with-build-lease: stdin forwarding failed: ${error.message}`);
    });
    if (process.stdin.readable) process.stdin.pipe(holder.child.stdin);
    try {
      const result = await waitForHolder(holder.child);
      return result.signal ? signalExitCode(result.signal) : (result.code ?? 1);
    } finally {
      process.stdin.unpipe(holder.child.stdin);
      process.stdin.pause();
      holder.child.stdin.destroy();
    }
  } finally {
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"]) process.removeListener(signal, forwardSignal);
  }
}

async function main() {
  if (process.argv[2] === WRITE_METADATA_ARG) {
    if (!process.argv[3]) throw new Error(`${WRITE_METADATA_ARG} requires a metadata path`);
    writeMetadataFromEnvironment(process.argv[3]);
    return;
  }
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.help) {
    console.log(usage());
    return;
  }
  installOutputErrorHandlers();
  process.exitCode = runtimeExitCode(await runLease(parsed));
}

main().catch(error => {
  console.error(`with-build-lease: ${error.message}`);
  if (error.usageError) console.error(usage());
  process.exitCode = error.usageError ? 2 : 1;
});
