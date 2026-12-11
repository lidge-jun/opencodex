/**
 * Production bindings of the POSIX appliers of `ocx update --desktop` (#8246): bounded tool runs,
 * private stage directories, the durable transaction journal, the atomic bundle exchange, and the
 * pre-install runtime identity on macOS. Decisions stay in `./macos.ts`, `./linux.ts` and
 * `./runtime.ts`; this file only touches the system.
 */
import { closeSync, constants, accessSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes, createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dlopen, ptr, read } from "bun:ffi";
import { directorySink, extractAppArchive } from "./archive";
import { JOURNAL, JOURNAL_SCHEMA, type Journal, type MacApplierDeps, type RunResult } from "./macos";
import type { DebApplierDeps } from "./linux";
import type { RuntimeCapture } from "./runtime";
import { acquireOwnershipMutationLease } from "../service/ownership-mutation-lease.mjs";
import { readRuntimePort } from "../config/process-state";

const OUTPUT_CAP = 64 * 1024;

/** Run a trusted absolute tool with a clean environment; output is captured and bounded. */
export async function runTool(file: string, args: readonly string[], timeoutMs: number): Promise<RunResult & { timedOut: boolean }> {
  const child = Bun.spawn([file, ...args], {
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
    env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LC_ALL: "C" },
  });
  // Drain both pipes from the start, keeping only a bounded tail, so a chatty tool never blocks on a
  // full pipe and never grows this process's memory.
  const stdout = boundedTail(child.stdout);
  const stderr = boundedTail(child.stderr);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const exited = await Promise.race([
    child.exited.then(code => ({ code: code as number | null, done: true })),
    new Promise<{ code: null; done: false }>(resolve => { timer = setTimeout(() => resolve({ code: null, done: false }), timeoutMs); }),
  ]);
  clearTimeout(timer);
  if (!exited.done) {
    // Past its deadline the tool is left running (an installer is never killed mid-transaction).
    child.unref();
    return { code: null, stdout: "", stderr: "", timedOut: true };
  }
  const [out, err] = await Promise.all([stdout, stderr]);
  return { code: exited.code, stdout: out, stderr: err, timedOut: false };
}

/** Read a stream to its end, keeping at most the last {@link OUTPUT_CAP} bytes, decoded once. */
export async function boundedTail(stream: ReadableStream<Uint8Array>, cap = OUTPUT_CAP): Promise<string> {
  const chunks: Uint8Array[] = [];
  let kept = 0;
  for await (const chunk of stream) {
    chunks.push(chunk);
    kept += chunk.byteLength;
    while (kept - chunks[0]!.byteLength >= cap) kept -= chunks.shift()!.byteLength;
  }
  const joined = Buffer.concat(chunks);
  return new TextDecoder().decode(joined.subarray(Math.max(0, joined.byteLength - cap)));
}

function fsyncDirectory(path: string): void {
  const fd = openSync(path, constants.O_RDONLY);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function validJournal(value: unknown): value is Journal {
  const j = value as Record<string, unknown> | null;
  return !!j && j.schema === JOURNAL_SCHEMA && ["staging", "swapping", "swapped", "committed"].includes(String(j.state))
    && typeof j.appPath === "string" && typeof j.target === "string" && typeof j.previousVersion === "string"
    && (j.previousVerified === undefined || typeof j.previousVerified === "boolean");
}

const RENAME_SWAP = 0x2;
let libSystem: ReturnType<typeof openLibSystem> | null = null;
function openLibSystem() {
  return dlopen("/usr/lib/libSystem.B.dylib", {
    renamex_np: { args: ["ptr", "ptr", "u32"], returns: "i32" },
    __error: { args: [], returns: "ptr" },
  });
}

/** `renamex_np(left, right, RENAME_SWAP)`: both entries exchange in one step or neither moves. */
export function swapEntries(left: string, right: string): void {
  libSystem ??= openLibSystem();
  const a = Buffer.from(`${left}\0`);
  const b = Buffer.from(`${right}\0`);
  if (libSystem.symbols.renamex_np(ptr(a), ptr(b), RENAME_SWAP) === 0) return;
  const errno = read.i32(libSystem.symbols.__error()!, 0);
  const names: Record<number, string> = { 45: "ENOTSUP", 22: "EINVAL", 1: "EPERM", 13: "EACCES", 2: "ENOENT", 18: "EXDEV" };
  const error = new Error(`renamex_np failed (${names[errno] ?? `errno ${errno}`})`) as Error & { code?: string };
  error.code = names[errno] ?? `E${errno}`;
  throw error;
}

function installationLease(lockPath: string): { release(): void } | null {
  try {
    const lease = acquireOwnershipMutationLease([`${lockPath}.state`], { lockPath, isolated: true, waitMs: 0, holderKind: "update", processImage: () => null });
    return { release: () => lease.release() };
  } catch { return null; }
}

export function macSystemDeps(readVersion: (ocx: string) => Promise<string | null>, bundleInfo: MacApplierDeps["bundleInfo"]): MacApplierDeps {
  return {
    arch: process.arch,
    run: runTool,
    bundleInfo,
    writable: path => { try { accessSync(path, constants.W_OK); return true; } catch { return false; } },
    createStage: (parent, name) => { mkdirSync(join(parent, name), { mode: 0o700 }); fsyncDirectory(parent); },
    randomHex: () => randomBytes(16).toString("hex"),
    list: parent => readdirSync(parent),
    isOwnDirectory: path => {
      const stat = lstatSync(path);
      return stat.isDirectory() && !stat.isSymbolicLink() && stat.uid === process.getuid?.();
    },
    writeJournal: (dir, journal) => {
      const temp = join(dir, `${JOURNAL}.${randomBytes(6).toString("hex")}.tmp`);
      const fd = openSync(temp, "wx", 0o600);
      try { writeFileSync(fd, `${JSON.stringify(journal)}\n`); fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(temp, join(dir, JOURNAL));
      fsyncDirectory(dir);
    },
    readJournal: dir => {
      try {
        const text = readFileSync(join(dir, JOURNAL), "utf8");
        if (text.length > 64 * 1024) return null;
        const value = JSON.parse(text) as unknown;
        return validJournal(value) ? value : null;
      } catch { return null; }
    },
    remove: path => rmSync(path, { recursive: true, force: true }),
    extract: (bytes, destination) => extractAppArchive(bytes, directorySink(destination)),
    swap: swapEntries,
    readVersion,
    lease: installationLease,
  };
}

export function debSystemDeps(readVersion: (ocx: string) => Promise<string | null>): DebApplierDeps {
  return {
    uid: process.getuid?.() ?? -1,
    run: runTool,
    createPrivateDirectory: () => mkdtempSync(join(tmpdir(), "ocx-desktop-update-")),
    writeFile: (path, bytes) => writeFileSync(path, bytes, { flag: "wx", mode: 0o600 }),
    readFile: path => new Uint8Array(readFileSync(path)),
    remove: path => rmSync(path, { recursive: true, force: true }),
    join,
    readVersion,
  };
}

/** The executable a process was started from (macOS `ps` keeps the exec-time path), resolved. */
export async function posixProcessImage(pid: number): Promise<string | null> {
  const shown = await runTool("/bin/ps", ["-p", String(pid), "-o", "comm="], 10_000);
  const path = shown.code === 0 ? shown.stdout.trim() : "";
  if (!path.startsWith("/")) return null;
  try { return realpathSync.native(path); } catch { return null; }
}

async function processStart(pid: number): Promise<string | null> {
  const shown = await runTool("/bin/ps", ["-p", String(pid), "-o", "lstart="], 10_000);
  const text = shown.code === 0 ? shown.stdout.trim() : "";
  return text || null;
}

function recordDigest(pid: number): string | null {
  const record = readRuntimePort(pid);
  if (!record?.attestationSecret || record.pid !== pid) return null;
  return createHash("sha256").update(`${record.pid}:${record.port}:${record.attestationSecret}`).digest("hex");
}

/**
 * The path in a `/proc/<pid>/exe` link. After dpkg replaces the file a running process still maps,
 * the kernel reports the path it was started from with " (deleted)" appended; that path is still the
 * installation the process came from.
 */
export function linuxImageFromExeLink(link: string): string | null {
  const suffix = " (deleted)";
  const path = link.endsWith(suffix) ? link.slice(0, -suffix.length) : link;
  return path.startsWith("/") && !/[\0\n]/.test(path) ? path : null;
}

/** Field 22 (start time in clock ticks) of `/proc/<pid>/stat`, counted after the command name's last ")". */
export function linuxStartTimeFromStat(stat: string): string | null {
  const close = stat.lastIndexOf(")");
  if (close < 0) return null;
  const value = stat.slice(close + 1).trim().split(/\s+/)[19];
  return value && /^\d+$/.test(value) ? value : null;
}

/** The executable a Linux process was started from, resolved; null when it cannot be read. */
export function linuxProcessImage(pid: number): string | null {
  let path: string | null;
  try { path = linuxImageFromExeLink(readlinkSync(`/proc/${pid}/exe`)); } catch { return null; }
  if (!path) return null;
  try { return realpathSync.native(path); } catch { return path; }
}

function linuxProcessStart(pid: number): string | null {
  try { return linuxStartTimeFromStat(readFileSync(`/proc/${pid}/stat`, "utf8")); } catch { return null; }
}

interface ProcessProbe {
  image(pid: number): string | null | Promise<string | null>;
  start(pid: number): string | null | Promise<string | null>;
}

async function capturePosixRuntime(pid: number, port: number, installedExe: string, supervisor: (pid: number) => string | null, probe: ProcessProbe): Promise<RuntimeCapture | null> {
  const [image, started] = [await probe.image(pid), await probe.start(pid)];
  const digest = recordDigest(pid);
  if (!started || !digest) return null;
  let installed: string;
  try { installed = realpathSync.native(installedExe); } catch { return null; }
  let app: string | null;
  try { app = supervisor(pid); } catch { app = null; }
  return { pid, port, image, imageMatches: image === installed, supervisor: app, identity: `${started}|${digest}` };
}

/** Bind a macOS runtime before its bundle is exchanged; see {@link RuntimeCapture}. */
export function captureMacRuntime(pid: number, port: number, installedExe: string, supervisor: (pid: number) => string | null): Promise<RuntimeCapture | null> {
  return capturePosixRuntime(pid, port, installedExe, supervisor, { image: posixProcessImage, start: processStart });
}

/** Bind a Linux runtime before dpkg replaces its executable, or the runtime an earlier install left behind. */
export function captureLinuxRuntime(pid: number, port: number, installedExe: string, supervisor: (pid: number) => string | null): Promise<RuntimeCapture | null> {
  return capturePosixRuntime(pid, port, installedExe, supervisor, { image: linuxProcessImage, start: linuxProcessStart });
}

/** Synchronous re-check of a Linux capture: same start time and runtime record. */
export function revalidateLinuxRuntime(capture: RuntimeCapture): boolean {
  return `${linuxProcessStart(capture.pid)}|${recordDigest(capture.pid)}` === capture.identity;
}

/** Synchronous re-check of a capture: same start time and runtime record. */
export function revalidateMacRuntime(capture: RuntimeCapture): boolean {
  const shown = Bun.spawnSync(["/bin/ps", "-p", String(capture.pid), "-o", "lstart="], { env: { PATH: "/usr/bin:/bin", LC_ALL: "C" }, stdout: "pipe", stderr: "ignore" });
  const started = shown.exitCode === 0 ? new TextDecoder().decode(shown.stdout).trim() : "";
  return `${started}|${recordDigest(capture.pid)}` === capture.identity;
}
