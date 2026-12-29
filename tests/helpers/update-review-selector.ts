// Best-effort regression lint data, not a security boundary or completeness proof.
// Review rows for src/update/selector.mjs. It runs as a copy outside the repository, so it cannot go through
// mutation-guard.mjs. Its own authority is the activation lock, a journal owner proven gone, and the
// prepareRollback hook for everything that could still run.
import type { UpdateReviewTable } from "./update-review-table";

const FILE = "src/update/selector.mjs";
/** [function, exact expression, reason, occurrences]. */
const sites: readonly (readonly [context: string, expression: string, reason: string, count: number])[] = [
  ["<module>", 'import { spawn, spawnSync } from "node:child_process";', "starts only its own worker, a Bun of the same installation for it, and two read-only identity queries", 1],
  ["<module>", 'import { closeSync, constants as fsConstants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync, writeSync, } from "node:fs";', "a copied file cannot import mutation-guard.mjs; every use is reviewed below", 1],
  ["<module>", 'import { createRequire } from "node:module";', "only for the builtin bun:ffi in darwinStart", 1],
  ["<module>", 'import { hostname, networkInterfaces, uptime } from "node:os";', "read-only", 1],
  ["<module>", 'import { lookup } from "node:dns/promises";', "dialAddresses only: every address of a configured name", 1],
  ["<module>", 'import { connect, createServer, isIP } from "node:net";', "portClosed only: whether anything listens on the address of the proxy", 1],
  ["readBounded", "openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0))", "read-only: bounded record read that follows no link", 1],
  ["readBounded", "readSync(fd, bytes, offset, bytes.length - offset, offset)", "read-only: bounded record read", 1],
  ["readBounded", "closeSync(fd)", "read-only: bounded record read", 1],
  ["currentBoot", "uptime()", "read-only: when this boot began, where the system has no id for it", 1],
  ["selectorOwnerScope", "hostname()", "read-only: digested into the owner scope", 2],
  ["listensAnywhere", 'spawnSync(join(root, "System32", "netstat.exe"), ["-a", "-n"], { encoding: "utf8", timeout: 5_000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 })', "read-only: bounded list of the listening ports, by the absolute path of the Windows folder", 1],
  ["portClosed", "connect({ host, port })", "sends nothing: one dial of the recorded or configured proxy address, closed at once", 1],
  ["portClosed", "createServer(other => other.destroy())", "one bind of that address for an instant, to prove that nobody holds it", 1],
  ["localAddresses", "networkInterfaces()", "read-only: the addresses of this machine", 1],
  ["windowsEnd", "isIP(address)", "pure: address syntax", 1],
  ["dialAddresses", "isIP(written)", "pure: address syntax", 1],
  ["dialAddresses", "isIP(address)", "pure: address syntax", 1],
  ["dialAddresses", "lookup(written, { all: true })", "read-only: name resolution of the configured or recorded proxy address", 1],
  ["darwinStart", 'const { dlopen, ptr } = createRequire(import.meta.url)("bun:ffi");', "read-only: builtin FFI, reached under Bun on macOS only", 1],
  ["darwinStart", 'const lib = dlopen("/usr/lib/libSystem.B.dylib", { sysctl: { args: ["ptr", "u32", "ptr", "ptr", "ptr", "u64"], returns: "i32" }, });', "read-only: the same sysctl binding as src/server/recorded-pid-identity.ts", 1],
  ["darwinStart", "if (lib.symbols.sysctl(ptr(mib), mib.length, ptr(info), ptr(size), null, 0n) !== 0 || size[0] !== 648n) return undefined;", "read-only: kern.proc.pid of one process, no new value is passed", 1],
  ["darwinStart", "lib.close()", "read-only: releases the sysctl binding", 1],
  ["windowsStart", 'spawnSync(join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", "(Get-Process -Id " + pid + " -ErrorAction Stop).StartTime.ToUniversalTime().Ticks"], { encoding: "utf8", timeout: 5_000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] })', "read-only: bounded creation time query for one checked integer PID", 1],
  ["startDiffers", "LINUX_START.exec", "pure: RegExp#exec, not a process exec", 1],
  ["startDiffers", "DARWIN_START.exec", "pure: RegExp#exec, not a process exec", 1],
  ["startDiffers", "WIN32_START.exec", "pure: RegExp#exec, not a process exec", 2],
  ["startDiffers", 'spawnSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 2_000, env: { LC_ALL: "C", TZ: "UTC0" }, stdio: ["ignore", "pipe", "ignore"], })', "read-only: bounded creation time query for one checked integer PID", 1],
  ["judgeHolder", "ctx.io.kill(pid, 0)", "read-only: signal-zero probe of a recorded owner", 1],
  ["syncFolder", 'openSync(path, "r")', "fsync of a folder after a rename, link or unlink in it", 1],
  ["syncFolder", "closeSync(fd)", "fsync of a folder after a rename, link or unlink in it", 1],
  ["writeNew", 'openSync(path, "wx", 0o600)', "exclusive new private file under a random name", 1],
  ["writeNew", "ctx.io.write(fd, JSON.stringify(value) + \"\\n\")", "writes only the exclusive new file", 1],
  ["writeNew", "closeSync(fd)", "writes only the exclusive new file", 1],
  ["transition", "renameSync(temporary, journalFile(ctx))", "replaces only the known journal, with the lock held and attempt and revision compared", 1],
  ["transition", "unlinkSync(temporary)", "removes only its own unrenamed temporary file", 1],
  ["removeClaim", 'unlinkSync(join(path, "claim.json"))', "removes only its own claim, or one of a process proven gone for a lock that no longer exists", 1],
  ["removeClaim", "rmdirSync(path)", "removes only an emptied claim folder", 1],
  ["deadClaims", "rmdirSync(path)", "removes only an empty claim folder that nobody signed for a minute", 1],
  ["publishLock", "linkSync(temporary, path)", "publishes the lock; fails when one exists", 1],
  ["publishLock", "unlinkSync(temporary)", "removes only its own temporary name of the lock", 1],
  ["publishLock", "unlinkSync(path)", "releases only the lock that carries its own token", 1],
  ["removeDeadLock", "mkdirSync(temporary, { mode: 0o700 })", "exclusive new private claim folder under a random name", 1],
  ["removeDeadLock", "renameSync(temporary, claim)", "publishes the claim for one dead lock; fails when another process has it", 1],
  ["removeDeadLock", "unlinkSync(lockFile(ctx))", "removes only the lock it claimed, after its owner was proven gone twice", 1],
  ["moveFolder", "ctx.io.rename(from, to)", "moves one install folder into a free name, with the lock held, after the intent is durable", 1],
  ["replaceNew", "ctx.io.rename(parkedDir, owned.to.root)", "puts the parked version back into the slot it just left, with the lock held, when the rollback failed", 1],
  ["createContext", "rename: renameSync", "default of the injected rename, used by moveFolder only", 1],
  ["createContext", "write: writeFileSync", "default of the injected write, used by writeNew only", 1],
  ["createContext", "fsync: fsyncSync", "default of the injected fsync", 1],
  ["createContext", "uptime", "read-only: default of the injected uptime", 1],
  ["createContext", "process.kill(pid, signal)", "read-only: default of the injected signal-zero probe", 1],
  ["clearRestoreMark", "unlinkSync(join(dirname(journal.to.root), RESTORE_MARK))", "removes only the name that the updater left for the Windows wrapper, once a version is in the slot", 1],
  ["say", "process.stderr.write(\"[opencodex selector] \" + String(message).replace(/[\\x00-\\x1f\\x7f-\\x9f]+/g, \" \") + \"\\n\")", "one log line without control characters", 1],
  ["superviseSelector", 'spawn(execPath, [entry, "--worker", ...args, "--budget-ms", String(timeoutMs * 0.85)], { cwd: dirname(entry), stdio: ["ignore", "pipe", "inherit"], windowsHide: true })', "starts only this file again, as the worker it supervises", 1],
  ["runWorker", "writeSync(1, HOLD)", "one fixed line for its own supervisor", 1],
  ["superviseSelector", 'child.kill("SIGKILL")', "ends only that worker, through its own ChildProcess", 1],
  ["runWorker", 'spawnSync(bun.path, [entry, ...args, "--budget-ms", String(retryMs)], { stdio: ["ignore", "inherit", "inherit"], timeout: retryMs, killSignal: "SIGKILL" })', "starts only this file again, with a Bun of the same installation", 1],
  ["<module>", "process.exit(code)", "ends the selector process with its result", 1],
  ["<module>", 'process.exit(["repair", "--worker"].includes(process.argv[2]) ? 1 : 0)', "ends the selector process after an unexpected failure", 1],
];

const INSTALL = "src/update/selector-install.mjs";
/** [function, exact expression, reason, occurrences]. The copy is the selector's own file. Nothing starts it here. */
const installSites: readonly (readonly [context: string, expression: string, reason: string, count: number])[] = [
  ["<module>", 'import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";', "writes one private file below the home, reviewed below", 1],
  ["installSelector", 'openSync(temporary, "wx", 0o600)', "exclusive new private file under a random name", 1],
  ["installSelector", "writeFileSync(fd, bytes)", "writes only the exclusive new file", 1],
  ["installSelector", "closeSync(fd)", "writes only the exclusive new file", 1],
  ["installSelector", "fsyncSync(fd)", "flushes only the exclusive new file", 1],
  ["installSelector", "mkdirSync(dirname(target), { recursive: true, mode: 0o700 })", "the private folder that the activation journal uses as well", 1],
  ["installSelector", "renameSync(temporary, target)", "replaces only the selector's own copy as a whole, in a folder without links", 1],
  ["installSelector", "unlinkSync(temporary)", "removes only its own unrenamed temporary file", 1],
];

export const selectorReview: UpdateReviewTable = {
  staticImports: {
    [INSTALL]: [
      'import { randomUUID } from "node:crypto";',
      'import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";',
      'import { dirname, join } from "node:path";',
      'import { fileURLToPath } from "node:url";',
      'import { quotePowerShell } from "../lib/powershell-quote.mjs";',
      'import { activationHome, assertNoLinkPath } from "./activation-journal.mjs";',
      'import { syncDirectories } from "./lkg.mjs";',
    ],
    [FILE]: [
      'import { spawn, spawnSync } from "node:child_process";',
      'import { closeSync, constants as fsConstants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync, writeSync, } from "node:fs";',
      'import { createRequire } from "node:module";',
      'import { lookup } from "node:dns/promises";',
      'import { connect, createServer, isIP } from "node:net";',
      'import { hostname, networkInterfaces, uptime } from "node:os";',
      'import { createHash, randomUUID } from "node:crypto";',
      'import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";',
      'import { fileURLToPath } from "node:url";',
    ],
  },
  deferredImports: [],
  primitive: [],
  process: [[FILE, sites] as const, [INSTALL, installSites] as const].flatMap(([file, rows]) =>
    rows.map(([context, expression, reason, count]) => [file + ":" + context + ":" + expression, reason, count] as const)),
  contracts: [
    ...installSites.filter(([, expression]) => expression.endsWith(")")).map(([context, expression, reason, count]) => [INSTALL, context, expression, count, reason] as const),
    // The inventory lists calls only, and takes the injected write for an ordinary method.
    ...sites.filter(([, expression]) => expression.endsWith(")") && !expression.startsWith("ctx.io.write("))
      .map(([context, expression, reason, count]) => [FILE, context, expression, count, reason] as const),
    [FILE, "currentBoot", "Math.round(Date.now() / 1000 - uptime())", 1, "pure: the second in which this boot began"],
    [FILE, "selectorOwnerScope", "digest(", 2, "pure: hash of values read for the owner scope"],
    [FILE, "darwinStart", "createRequire(import.meta.url)", 2, "read-only: loads the builtin bun:ffi"],
    [FILE, "darwinStart", "dlopen(\"/usr/lib/libSystem.B.dylib\",", 1, "read-only: sysctl binding"],
    [FILE, "darwinStart", "lib.symbols.sysctl(", 1, "read-only: kern.proc.pid of one process"],
    [FILE, "darwinStart", "ptr(", 3, "read-only: buffers of that one call"],
    [FILE, "retryBusy", "operation()", 1, "the reviewed rename of transition or moveFolder, tried again on Windows"],
  ],
};
