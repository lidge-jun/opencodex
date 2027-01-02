/** Crash recovery for server-owned children. A child handle stays private until its record is durable. */
import { execFileSync, spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFileNoFollow, atomicWriteFileNoFollowUnclaimed } from "../config/atomic-write";
import { ownerScope, samePidSpace, startIdentityOf } from "../lib/process-holder.mjs";
import { assertSpendLedgerOwnerHeld } from "../lib/spend-ledger-owner";
import { commandInvocation } from "../lib/win-exec";
import { openVerifiedPidfd } from "../service/health-sentinel-linux";
import { windowsOwnedProcessNative } from "../service/windows-process-native";
import { heldHomeId, holdWriterEpoch, homeLeaseSnapshot, recordLockPaths, type HomeLease } from "./home-lease";
import { currentHolder, isWriterEpoch, observeHolder, type HomeLeaseHolder } from "./home-lease-descriptor";

const FILE = "owned-processes.json";
const MAX_BYTES = 2 * 1024 * 1024;
type Kind = "ssh" | "cli" | "acp";
interface RecordEntry extends HomeLeaseHolder {
  kind: Kind;
  key?: string;
  startId: string;
  homeId: string;
  writerEpoch: number;
  ownerPid: number;
  ownerStartId: string;
}

function validPid(pid: number): boolean {
  return Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff;
}

function read(path: string): string | null {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_BYTES) throw new Error("Unsafe child registry");
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function parse(text: string | null): RecordEntry[] {
  if (text === null) return [];
  const body = JSON.parse(text);
  if (body?.schema !== 1 || !Array.isArray(body.children)) throw new Error("Unknown child registry");
  for (const r of body.children as RecordEntry[]) {
    if (!r || "released" in r || !validPid(r.pid) || r.pid === 1 || !validPid(r.ownerPid) || r.pid === r.ownerPid
      || !isWriterEpoch(r.writerEpoch) || typeof r.homeId !== "string"
      || typeof r.ownerStartId !== "string" || !r.ownerStartId || typeof r.startId !== "string" || !r.startId
      || r.role !== "server" || r.engine !== "ts" || !["ssh", "cli", "acp"].includes(r.kind)
      || (r.key !== undefined && typeof r.key !== "string")) throw new Error("Invalid child record");
  }
  return body.children;
}

/** A lockless writer can only publish its own file. No shared index or directory sweep. */
function ownerFile(holder: HomeLeaseHolder, epoch: number): string {
  const identity = [holder.ownerScope, holder.pid, holder.startId, holder.bootId, epoch];
  const digest = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  return `owned-processes-${digest}.json`;
}

export type TunnelObservation =
  | { state: "running"; pid: number }
  | { state: "absent" | "unknown"; pid: null };

/**
 * Doctor only. The current lease descriptor cannot identify a prior lockless owner's file.
 * A verified live match wins. Only a complete, readable lookup can establish absence.
 * Startup recovery never uses this directory scan as authority to signal a process.
 */
export function observeOwnedTunnel(configDir: string, key: string): TunnelObservation {
  let files: string[];
  try { files = readdirSync(configDir); }
  catch { return { state: "unknown", pid: null }; }

  let unknown = false;
  for (const file of files) {
    if (file !== FILE && !/^owned-processes-[a-f0-9]{64}\.json$/.test(file)) continue;
    try {
      const bytes = read(join(configDir, file));
      if (bytes === null) { unknown = true; continue; } // Disappeared after enumeration.
      for (const row of parse(bytes)) {
        if (row.kind !== "ssh" || row.key !== key) continue;
        const state = observeHolder(row);
        if (state === "running") return { state, pid: row.pid };
        if (state === "unknown") unknown = true;
      }
    } catch {
      unknown = true; // Another file can still prove a live match.
    }
  }
  return { state: unknown ? "unknown" : "absent", pid: null };
}

function ownerExited(row: RecordEntry): boolean {
  return observeHolder({ ...row, pid: row.ownerPid, startId: row.ownerStartId }) === "exited";
}

/** Only the recorded leader. A numeric process group can outlive that leader and be reused. */
function terminate(row: RecordEntry, verify: () => boolean): void {
  if (process.platform === "linux") {
    const opened = openVerifiedPidfd(row.pid, verify);
    if (opened.kind !== "bound") return;
    try { if (verify()) opened.handle.terminate(); }
    finally { opened.handle.close(); }
  } else if (process.platform === "win32") {
    const native = windowsOwnedProcessNative();
    if (native && verify()) native.terminate(row.pid, BigInt(row.startId.slice("win32:".length)));
  } else if (process.platform === "darwin" && verify()) {
    process.kill(row.pid, "SIGKILL");
  }
}

class Registry {
  readonly path: string;
  readonly holder = currentHolder("server");
  readonly homeId: string | null;
  references = 0;
  blocked = false;
  private bytes: string | null = null;
  private children: RecordEntry[] = [];
  /** Records the startup sweep could not retire, and whether a later launch attempt proved the exit. */
  private unconfirmed = new Map<RecordEntry, boolean>();

  constructor(readonly home: string, readonly epoch: number, readonly lockUnsupported: boolean) {
    this.path = join(home, lockUnsupported ? ownerFile(this.holder, epoch) : FILE);
    this.homeId = heldHomeId(home);
  }

  /** The spend owner is process-wide. All simultaneous listeners share this exact instance. */
  private check(): void {
    const lease = homeLeaseSnapshot(this.home);
    if (active !== this || lease.state !== (this.lockUnsupported ? "unsupported" : "held") || lease.writerEpoch !== this.epoch
      || !this.homeId || heldHomeId(this.home) !== this.homeId) throw new Error("Child ownership lost");
    assertSpendLedgerOwnerHeld(this.home);
    if (read(this.path) !== this.bytes) throw new Error("Child registry replaced");
  }

  private save(children: RecordEntry[]): void {
    const bytes = JSON.stringify({ schema: 1, children }) + "\n";
    if (Buffer.byteLength(bytes) > MAX_BYTES) throw new Error("Child registry full");
    const release = holdWriterEpoch(this.home);
    try {
      this.check();
      const hooks = { syncBeforeRename: true, beforeRename: () => this.check() };
      if (this.lockUnsupported) {
        if (children.length === 0) unlinkSync(this.path);
        else atomicWriteFileNoFollowUnclaimed(this.path, bytes, hooks);
      } else {
        atomicWriteFileNoFollow(this.path, bytes, undefined, hooks);
      }
      this.bytes = this.lockUnsupported && children.length === 0 ? null : bytes;
      this.children = children;
    } finally { release(); }
  }

  block(): void {
    if (!this.blocked) console.warn("Managed child launches suspended. Check owned-processes.json and restart OpenCodex.");
    this.blocked = true;
  }

  /** Whether this server succeeds the one that wrote the record and shares its PID space. */
  private mayRetire(row: RecordEntry): boolean {
    return row.homeId === this.homeId && row.writerEpoch < this.epoch && samePidSpace(row.ownerScope, ownerScope());
  }

  recover(): void {
    if (this.lockUnsupported) {
      // No proof of exclusion: never read, replace or sweep another owner's registry.
      this.check();
      recordLockPaths(this.home, [this.path]);
      return;
    }
    this.bytes = read(this.path);
    this.children = parse(this.bytes);
    this.check();
    if (process.env.OPENCODEX_DISABLE_ORPHAN_CLEANUP === "1") return;
    const pending = new Set(this.children);
    const signalled: RecordEntry[] = [];
    for (const row of this.children) {
      if (!this.mayRetire(row)) continue;
      const state = observeHolder(row);
      if (state === "exited") { pending.delete(row); continue; }
      if (state !== "running" || row.pid === process.pid || row.bootId !== this.holder.bootId || !ownerExited(row)) continue;
      const release = holdWriterEpoch(this.home);
      try {
        terminate(row, () => {
          this.check();
          return ownerExited(row) && startIdentityOf(row.pid) === row.startId;
        });
        signalled.push(row);
      } finally { release(); }
    }
    // One deadline for the entire sweep. A delivered signal alone does not prove an exit.
    const deadline = performance.now() + 1_000;
    for (const row of signalled) {
      // Decide on one observation. A zombie reads as exited, then as unknown while its parent reaps it.
      for (;;) {
        const state = observeHolder(row);
        if (state === "exited") pending.delete(row);
        if (state === "exited" || performance.now() >= deadline) break;
        Bun.sleepSync(5);
      }
    }
    if (pending.size !== this.children.length) this.save([...pending]);
    if (pending.size) {
      for (const row of pending) this.unconfirmed.set(row, false);
      console.warn("Managed child launches suspended. OpenCodex could not confirm that every process in owned-processes.json has exited. Each launch attempt checks again.");
    }
  }

  /**
   * A child can exit after the sweep's deadline. Its record goes before any launch is admitted.
   * An exit stays proved, because the PID can be reused by a process whose identity is unreadable.
   */
  private retireUnconfirmed(): void {
    let waiting = false;
    for (const [row, proved] of this.unconfirmed) {
      if (proved) continue;
      if (this.mayRetire(row) && observeHolder(row) === "exited") this.unconfirmed.set(row, true);
      else waiting = true;
    }
    if (waiting) throw new Error("Managed child cleanup is unconfirmed");
    this.save(this.children.filter(row => !this.unconfirmed.has(row)));
    this.unconfirmed.clear();
  }

  /** Passive in-memory summary for runtime introspection. Reads no files and signals no processes. */
  snapshot(): { blocked: boolean; total: number; acp: number; ssh: number; cli: number; unconfirmed: number } {
    let acp = 0;
    let ssh = 0;
    let cli = 0;
    for (const row of this.children) {
      if (row.kind === "acp") acp += 1;
      else if (row.kind === "ssh") ssh += 1;
      else if (row.kind === "cli") cli += 1;
    }
    return { blocked: this.blocked, total: this.children.length, acp, ssh, cli, unconfirmed: this.unconfirmed.size };
  }

  admit(key?: string): void {
    if (this.blocked) throw new Error("Managed child cleanup is unconfirmed");
    this.check();
    if (this.unconfirmed.size) this.retireUnconfirmed();
    if (key && this.children.some(row => row.key === key && observeHolder(row) !== "exited")) {
      throw new Error("A managed tunnel is still running");
    }
  }

  register(pid: number, startId: string, kind: Kind, key?: string): () => void {
    const { holder, homeId } = this;
    if (!holder.startId || !homeId || !samePidSpace(holder.ownerScope, ownerScope())) {
      throw new Error("Managed child identity unavailable");
    }
    const entry: RecordEntry = {
      ...holder, pid, startId, kind, ...(key ? { key } : {}), homeId, writerEpoch: this.epoch,
      ownerPid: holder.pid, ownerStartId: holder.startId,
    };
    this.save([...this.children, entry]);
    return () => {
      if (active !== this || !this.children.includes(entry)) return;
      try { this.save(this.children.filter(row => row !== entry)); }
      catch { this.block(); }
    };
  }
}

let active: Registry | undefined;

/** Called only after the server holds both locks. Re-entering for a second listener never sweeps. */
export function beginOwnedProcesses(configDir: string, home: HomeLease): () => void {
  if (!active) {
    const registry = new Registry(realpathSync.native(configDir), home.writerEpoch, home.lockUnsupported);
    active = registry;
    try { registry.recover(); } catch { registry.block(); }
  }
  const registry = active;
  registry.references++;
  return () => { if (--registry.references === 0 && active === registry) active = undefined; };
}

type ManagedChild = {
  pid?: number;
  readonly exitCode?: number | null;
  readonly signalCode?: NodeJS.Signals | number | null;
  kill(signal: NodeJS.Signals): unknown;
};

function exited(child: Pick<ManagedChild, "exitCode" | "signalCode">): boolean {
  return child.exitCode != null || child.signalCode != null;
}

function launchOwned<T extends ManagedChild>(
  kind: Kind, launch: () => T, onExit: (child: T, release: () => void) => void, key?: string,
): T {
  const registry = active;
  if (!registry) return launch(); // Standalone tools have no server lease or recovery authority.
  registry.admit(key);
  const child = launch();
  if (child.pid === undefined) return child; // node:child_process reports spawn failures asynchronously.
  try {
    // A short probe can finish before the OS identity read. Preserve its pipes and status.
    if (exited(child)) return child;
    const startId = startIdentityOf(child.pid);
    if (exited(child)) return child;
    if (!startId) {
      // An unreadable live PID (including EPERM) is not proof of exit.
      try { process.kill(child.pid, 0); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return child; }
      throw new Error("Managed child identity unavailable");
    }
    const release = registry.register(child.pid, startId, kind, key);
    onExit(child, release);
    return child;
  } catch (cause) {
    // For a batch shim the handle is cmd.exe. Ending only that would leave the CLI it started.
    if (process.platform === "win32" && !exited(child)) {
      try { killOwnedProcessTreeSync(child.pid); } catch { /* the handle below still ends the leader */ }
    }
    try { child.kill("SIGKILL"); } finally { registry.block(); }
    throw new Error("Could not register managed child", { cause });
  }
}

export function spawnOwnedNode<T extends ChildProcess>(kind: Kind, launch: () => T, key?: string): T {
  return launchOwned(kind, launch, (child, release) => child.once("exit", release), key);
}

export function spawnOwnedProcess<T extends ManagedChild & { exited: Promise<number> }>(kind: Kind, launch: () => T, key?: string): T {
  return launchOwned(kind, launch, (child, release) => { void child.exited.then(release, () => {}); }, key);
}

export function serverTracksChildren(): boolean {
  return active !== undefined;
}

export interface OwnedProcessesSnapshot {
  readonly tracked: boolean;
  readonly blocked: boolean | null;
  readonly total: number | null;
  readonly acpCount: number | null;
  readonly sshCount: number | null;
  readonly cliCount: number | null;
  readonly unconfirmedCount: number | null;
}

/** Passive in-memory snapshot of server-tracked children. Unknown/null when no server lease is active. */
export function ownedProcessesSnapshot(): OwnedProcessesSnapshot {
  if (!active) {
    return { tracked: false, blocked: null, total: null, acpCount: null, sshCount: null, cliCount: null, unconfirmedCount: null };
  }
  const snap = active.snapshot();
  return {
    tracked: true,
    blocked: snap.blocked,
    total: snap.total,
    acpCount: snap.acp,
    sshCount: snap.ssh,
    cliCount: snap.cli,
    unconfirmedCount: snap.unconfirmed,
  };
}

export function spawnOwnedCli(command: string, args: readonly string[], options: SpawnOptions): ChildProcess {
  return spawnOwnedNode("cli", () => spawn(command, args, options));
}

/**
 * One ACP or app-server child with piped stdio, started by its own path so that a launcher sees the name it was called
 * by. A Windows batch shim (`codex.cmd` from npm) has to run through cmd.exe, because Bun refuses it with EINVAL.
 * cmd.exe is then the leader, so only a tree kill reaches the CLI.
 */
export function spawnOwnedAcp(binary: string, args: readonly string[], options: { cwd: string; env: Record<string, string> }): ChildProcess {
  const { file, args: argv, options: extra } = commandInvocation(binary, args, process.platform, { env: options.env });
  // cmd.exe reads one line. It would drop the rest of the arguments without an error.
  if (extra.windowsVerbatimArguments && args.some(arg => /[\0\r\n]/.test(arg))) {
    throw new Error("A Windows batch launcher cannot take an argument with a line break.");
  }
  // A bare name would be searched for. Take the one from Windows when the scoped environment names none.
  const command = /^cmd(\.exe)?$/i.test(file) ? `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\cmd.exe` : file;
  return spawnOwnedNode("acp", () => spawn(command, argv, {
    ...options,
    ...extra,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    shell: false,
    detached: process.platform !== "win32",
  }));
}

/** Synchronous last resort for still-owned live trees, separate from restart recovery. */
export interface OwnedProcessShutdownRegistry {
  track(pid: number): () => void;
  release(pid: number): void;
  killAll(): void;
  size(): number;
}

function killOwnedProcessTreeSync(pid: number): void {
  if (process.platform === "win32") {
    const taskkill = `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\taskkill.exe`;
    execFileSync(taskkill, ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 1_000, stdio: "ignore" });
  } else {
    process.kill(-pid, "SIGKILL");
  }
}

export function createOwnedProcessShutdownRegistry(
  kill: (pid: number) => void = killOwnedProcessTreeSync,
  options: { clearAfterKill?: boolean } = {},
): OwnedProcessShutdownRegistry {
  const pids = new Set<number>();
  return {
    track(pid: number): () => void {
      pids.add(pid);
      return () => pids.delete(pid);
    },
    release(pid: number): void {
      pids.delete(pid);
    },
    killAll(): void {
      for (const pid of pids) {
        try {
          kill(pid);
        } catch {
          /* best effort at process exit */
        }
      }
      if (options.clearAfterKill) pids.clear();
    },
    size(): number {
      return pids.size;
    },
  };
}

type TrackedChild = Pick<ManagedChild, "pid" | "exitCode" | "signalCode"> & { once(event: "exit", listener: () => void): unknown };

/** Install one last-resort exit hook per adapter, and discard the PID as soon as its leader exits. */
export function createChildShutdownHooks(kill: (pid: number) => void = killOwnedProcessTreeSync) {
  const children = new Set<TrackedChild>();
  const killAll = () => {
    for (const child of children) {
      // Another "exit" listener can end this process before the child is released. Its PID is free by then.
      if (!child.pid || exited(child)) continue;
      try { kill(child.pid); } catch { /* best effort at process exit */ }
    }
  };
  let installed = false;
  return {
    killAll,
    track(child: TrackedChild, override?: Pick<OwnedProcessShutdownRegistry, "track">): () => void {
      if (!child.pid || child.pid < 1) return () => {};
      if (!override && !installed) {
        installed = true;
        process.once("exit", killAll);
      }
      if (!override) children.add(child);
      const release = override ? override.track(child.pid) : () => { children.delete(child); };
      child.once("exit", release);
      return release;
    },
  };
}
