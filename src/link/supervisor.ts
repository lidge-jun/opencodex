import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverTracksChildren, spawnOwnedProcess } from "../runtime/owned-processes";
import type { RuntimeOwnerScope } from "../config/process-state";
import { ownerScope as currentOwnerScope, provableOwnerScope, samePidSpace, startIdentityOf, UNPROVABLE_OWNER_SCOPE } from "../lib/process-holder.mjs";
import { linkDir, linkKnownHostsPath, linkStorePath } from "./paths";
import { buildTunnelArgv } from "./ssh-argv";
import { nextLinkConnectionGeneration } from "./relay-auth";
import { createSshRunner, type SshChild, type SshRunner } from "./ssh-runner";
import { defaultSshCaptureOpener, openSshCapture, retainSshCapture, type SshCaptureOpener } from "./ssh-capture";
import type { LinkDiagnosticSink } from "./diagnostics";
import { createTunnelHistoryBook, exitCause, type TunnelCause, type TunnelHistory } from "./tunnel-history";
import {
  classifySshStderr,
  dueForSpawn,
  failedSpawnTunnel,
  HOME_TUNNEL_RETRY_POLICY,
  IDLE,
  reduceTunnel,
  type TunnelFailure,
  type TunnelState,
} from "./tunnel-state";
import { effectiveLinkRoutes, emptyLinkStore, readLinkStore, type LinkRecord, type LinkStore } from "./store";
import { CANDIDATE_KILL_GRACE_MS, createRouteRounds, type LinkRouteStatus } from "./route-rounds";
import { linkSuspendedByRevoke, operationsJournalPath, revokeSuspensions } from "./operations-journal";
import type { RouteProofRegistry } from "./route-proof";
import { hasExpiredLease, hasLeaseRecords, LEASE_SWEEP_INTERVAL_MS } from "./ephemeral-lease";

export type LinkTunnelStatus =
  | {
    linkId: string;
    direction: "hub-initiated";
    state: TunnelState;
    pid: number | null;
    orphan?: "orphan-unverified";
    /** Attempts, last change and last failure cause of this tunnel (`tunnel-history.ts`). */
    history?: TunnelHistory;
    /** A same-route forward retry due before the current route round advances. */
    forwardRetryAt?: number;
    /** Links with several routes only (src/link/route-rounds.ts). */
    routes?: LinkRouteStatus;
    /** An unsettled revoke keeps this link down (revokeSuspendsLink); absent otherwise. */
    suspended?: { operationId: string; since: string };
  }
  | {
    linkId: string;
    direction: "client-initiated";
    state: "client-owned";
    pid: null;
  };

export interface LinkSupervisor {
  start(): void;
  ensureStarted(): Promise<void>;
  reload(): Promise<void>;
  /** True once started and until stopped; a caller that must not start tunnels (the lease fallback sweep) checks it. */
  running?(): boolean;
  stopLink(linkId: string): Promise<void>;
  /** Reserve a link against reconnects and automatic spawns for a removal transaction. */
  holdLink?(linkId: string): () => void;
  /**
   * Restart one Home-initiated tunnel now: stop its child, forget the backoff or failed state,
   * and spawn a fresh attempt. False when the link is not a Home-initiated link of this store.
   * "suspended" when an unsettled revoke keeps the link down: nothing was stopped or spawned.
   */
  reconnect(linkId: string): Promise<boolean | "suspended">;
  status(): readonly LinkTunnelStatus[];
  /** `<runtime instance>:<generation>` of a Home-initiated link's current tunnel; every spawn changes it. */
  connectionGeneration?(linkId: string): string | undefined;
  notifyAuthenticatedRequest?(apiKeyId: string): void;
  stop(): Promise<void>;
}

export interface LinkSupervisorBookkeepingForTests {
  states: string[];
  connectionNames: string[];
  generations: string[];
  linkRevisions: string[];
  holds: string[];
  reconnects: string[];
}

const supervisorBookkeepingForTests = new WeakMap<LinkSupervisor, () => LinkSupervisorBookkeepingForTests>();

export function inspectLinkSupervisorBookkeepingForTests(
  supervisor: LinkSupervisor,
): LinkSupervisorBookkeepingForTests | null {
  return supervisorBookkeepingForTests.get(supervisor)?.() ?? null;
}

interface WatchedProcess {
  pid: number;
  argv: readonly string[];
  startTime?: number;
  startIdentity?: string;
  ownerScope?: object;
  /** Set while this supervisor is stopping the process it identified. */
  signal?: { at: number; killed: boolean };
}

interface OrphanWatch {
  /**
   * The link record instance it belongs to; a removed or one-route record retires it. A reload that
   * replaces a flagged multi-route record re-keys it to the new instance as observe-only.
   */
  instance: string;
  /** The pidfile content the watch last saw; only this file is ever removed by it. */
  file: ProcessRef;
  /** Every process this pidfile has named since the watch began; the link stays blocked until all are gone. */
  processes: WatchedProcess[];
  /** Set once its record was replaced: it never signals or removes the pidfile, also when it ends. */
  observeOnly?: true;
}

interface Pidfile {
  version: 1;
  linkId: string;
  pid: number;
  argv: string[];
  /** The process start time (/proc/<pid>/stat field 22) written right after spawn, when readable. */
  startTime?: number;
  /**
   * The ssh child's boot-qualified creation identity and this supervisor's owner scope
   * (src/lib/process-holder.mjs), written right after spawn; absent in older pidfiles.
   */
  startIdentity?: string;
  ownerScope?: object;
}

/** The process a pidfile or watch names, with whatever identity it recorded. */
type ProcessRef = { pid: number; argv: readonly string[]; startTime?: number; startIdentity?: string; ownerScope?: object };

function refOf(file: ProcessRef): ProcessRef {
  return {
    pid: file.pid, argv: file.argv,
    ...(file.startTime === undefined ? {} : { startTime: file.startTime }),
    ...(file.startIdentity === undefined ? {} : { startIdentity: file.startIdentity }),
    ...(file.ownerScope === undefined ? {} : { ownerScope: file.ownerScope }),
  };
}

export interface LinkSupervisorDeps {
  readStore?: () => LinkStore;
  writeStore?: (store: LinkStore) => void;
  runner?: SshRunner;
  now?: () => number;
  setTimer?: (callback: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearTimer?: (timer: ReturnType<typeof setInterval>) => void;
  readProcessArgv?: (pid: number) => readonly string[] | null;
  /** Start time of a live process (Linux /proc/<pid>/stat field 22), null when unreadable or gone. */
  readProcessStartTime?: (pid: number) => number | null;
  /** Boot-qualified creation identity of a process (`startIdentityOf`), undefined when unreadable. */
  readProcessStartIdentity?: (pid: number) => string | undefined;
  /** This supervisor's owner scope (`ownerScope` in src/lib/process-holder.mjs). */
  ownerScope?: RuntimeOwnerScope;
  killProcess?: (pid: number, signal?: NodeJS.Signals) => void;
  /** false when the pid does not exist, true when it does, null when that cannot be told. */
  processAlive?: (pid: number) => boolean | null;
  pidfileDir?: string;
  /** The link's pidfile, null only when there is none; throws when one exists but cannot be read or parsed. */
  readPidfile?: (path: string) => Pidfile | null;
  writePidfile?: (path: string, pidfile: Pidfile) => void;
  removePidfile?: (path: string) => void;
  platform?: NodeJS.Platform;
  random?: () => number;
  apiKeys?: () => readonly { id: string; name: string }[];
  revokeApiKey?: (id: string) => boolean;
  warn?: (message: string) => void;
  /** Where tunnel state changes are recorded; production passes the bounded diagnostics file. */
  diagnostic?: LinkDiagnosticSink;
  /** Bounded drain of `diagnostic` at stop. */
  flushDiagnostics?: () => Promise<void>;
  /** Opt-in SSH capture (src/link/ssh-capture.ts); defaults to the one for this link directory. */
  sshCapture?: SshCaptureOpener;
  /** Readiness proofs of multi-route candidates; without it no multi-route link can be proven. */
  routeProof?: RouteProofRegistry;
  /** The operation journal; a link with an unsettled revoke there is not reconnected (src/link/operations-journal.ts). */
  operationsJournalPath?: string;
  /**
   * Removes every expired ephemeral lease with its key (link.ephemeral/1). The supervisor calls it from a timer that
   * runs only while a lease exists, and only once one has expired; one call at a time. It opens no SSH.
   */
  sweepExpiredLeases?: () => Promise<void> | void;
}

const TIMER_MS = 1_000;
const SPAWN_GRACE_MS = 5_000;
const FORWARD_RELEASE_DELAYS_MS = [1_000, 2_000] as const;
const FORWARD_RELEASE_WINDOW_MS = 8_000;

interface ForwardRelease {
  generation: number;
  deadline: number;
  attempts: number;
  pending?: { at: number; resume: (allowed: boolean) => void };
}

/**
 * A retry runs while the network may still be down, and ssh can wait out its whole ConnectTimeout
 * (10 s for the TCP connect, the SSH handshake and key exchange, see ssh-argv.ts) before it exits.
 * A retry is promoted only once it has outlived that, so an attempt that never reached the Child
 * does not read connected and restart the outage clock. Like the first attempt's five seconds,
 * liveness is a heuristic: authentication and the forward request come after ConnectTimeout, so
 * one that stalls past the grace reads connected until ssh exits.
 */
const RETRY_GRACE_MS = 15_000;

/** A retry whose ssh child is still running: reconnecting, or failed under the retry policy. */
function retryInFlight(state: TunnelState): boolean {
  return (state.kind === "reconnecting" || state.kind === "failed") && state.inFlight === true;
}

function sameArgv(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function parsePidfile(text: string): Pidfile | null {
  try {
    const raw: unknown = JSON.parse(text);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const body = raw as Record<string, unknown>;
    if (body.version !== 1 || typeof body.linkId !== "string" || typeof body.pid !== "number"
      || !Number.isSafeInteger(body.pid) || body.pid < 1 || !Array.isArray(body.argv)
      || body.argv.some(value => typeof value !== "string")
      || (body.startTime !== undefined && (typeof body.startTime !== "number" || !Number.isSafeInteger(body.startTime) || body.startTime < 0))) return null;
    if (body.startIdentity !== undefined && (typeof body.startIdentity !== "string" || body.startIdentity.length > 80)) return null;
    if (body.ownerScope !== undefined && (typeof body.ownerScope !== "object" || body.ownerScope === null || Array.isArray(body.ownerScope))) return null;
    return {
      version: 1, linkId: body.linkId, pid: body.pid, argv: body.argv as string[],
      ...(typeof body.startTime === "number" ? { startTime: body.startTime } : {}),
      ...(typeof body.startIdentity === "string" ? { startIdentity: body.startIdentity } : {}),
      ...(body.ownerScope ? { ownerScope: body.ownerScope } : {}),
    };
  } catch {
    return null;
  }
}

function linuxProcessArgv(pid: number): readonly string[] | null {
  try {
    const values = readFileSync(`/proc/${pid}/cmdline`).toString().split("\0");
    if (values.at(-1) === "") values.pop();
    return values.length > 0 ? values : null;
  } catch {
    return null;
  }
}

/** Field 22 of /proc/<pid>/stat, counted after the command name's closing parenthesis. */
function linuxProcessStartTime(pid: number): number | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const value = Number(fields[19]);
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  } catch {
    return null;
  }
}

function defaultProcessAlive(pid: number): boolean | null {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ESRCH" ? false : code === "EPERM" ? true : null;
  }
}

export function createLinkSupervisor(deps: LinkSupervisorDeps = {}): LinkSupervisor {
  const storePath = linkStorePath();
  const journalPath = deps.operationsJournalPath ?? operationsJournalPath();
  const storeDir = deps.pidfileDir ?? linkDir();
  const readStore = deps.readStore ?? (() => readLinkStore(storePath));
  const runner = deps.runner ?? createSshRunner();
  const launchTunnel = (linkId: string, argv: string[], stderrLine?: (line: string) => boolean): SshChild => {
    // The built-in runner registers the raw child before attaching readers. An injected runner
    // owns its spawn internals, so register its returned handle before the supervisor uses it.
    if (deps.runner) return spawnOwnedProcess("ssh", () => stderrLine
      ? runner.spawnTunnel(argv, { stderrLine }) : runner.spawnTunnel(argv), linkId);
    return runner.spawnTunnel(argv, { stderrLine, launch: launch => spawnOwnedProcess("ssh", launch, linkId) });
  };
  const now = deps.now ?? (() => Date.now());
  const setTimer = deps.setTimer ?? ((callback, ms) => setInterval(callback, ms));
  const clearTimer = deps.clearTimer ?? ((timer: ReturnType<typeof setInterval>) => clearInterval(timer));
  const platform = deps.platform ?? process.platform;
  const readProcessArgv = deps.readProcessArgv ?? (platform === "linux" ? linuxProcessArgv : () => null);
  const readProcessStartTime = deps.readProcessStartTime ?? (platform === "linux" ? linuxProcessStartTime : () => null);
  const readProcessStartIdentity = deps.readProcessStartIdentity ?? (platform === "linux" ? (pid: number) => startIdentityOf(pid) : () => undefined);
  const ownScope = deps.ownerScope ?? currentOwnerScope();
  /** Identity fields for a just-spawned child's pidfile. */
  const spawnIdentity = (pid: number): Pick<Pidfile, "startTime" | "startIdentity" | "ownerScope"> => {
    const startTime = readProcessStartTime(pid);
    const startIdentity = readProcessStartIdentity(pid);
    // Every new pidfile carries a scope. Where this PID space cannot be proven it is the unprovable marker,
    // which no reader matches: such a pidfile is never signalled or dropped by another process, only removed
    // by its own supervisor or by hand.
    const scope = provableOwnerScope(ownScope, platform);
    return {
      ...(startTime === null ? {} : { startTime }),
      ...(scope ? { ownerScope: scope, ...(startIdentity ? { startIdentity } : {}) } : { ownerScope: { ...UNPROVABLE_OWNER_SCOPE } }),
    };
  };
  // Legacy pidfiles cannot prove server ownership. Only an external runner with its own
  // identity and signalling callbacks can manage them. The proxy observes them passively.
  const killProcess = serverTracksChildren() ? undefined : deps.killProcess;
  const processAlive = deps.processAlive ?? defaultProcessAlive;
  const loadPidfile = deps.readPidfile ?? ((path: string): Pidfile | null => {
    let text: string;
    try { text = readFileSync(path, "utf8"); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    const pidfile = parsePidfile(text);
    if (pidfile === null) throw new Error("link pidfile unreadable");
    return pidfile;
  });
  /** Every reader except the orphan-flag lift treats an unreadable pidfile as none, as before. */
  const readPidfile = (path: string): Pidfile | null => {
    try { return loadPidfile(path); } catch { return null; }
  };
  const writePidfile = serverTracksChildren() ? undefined : deps.writePidfile;
  const removePidfile = serverTracksChildren() ? undefined : deps.removePidfile;
  const warn = deps.warn ?? ((message: string) => console.warn(message));
  const sshCapture = deps.sshCapture ?? defaultSshCaptureOpener(storeDir);
  // Runs at server start even with no links, so an earlier process's capture files still expire.
  if (!deps.sshCapture) retainSshCapture(storeDir);

  let store: LinkStore = emptyLinkStore();
  let started = false;
  let stopping = false;
  let lifecycleFlight: Promise<void> | undefined;
  let lifecycleRevision = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  const states = new Map<string, TunnelState>();
  /** stopAt/killed/warned: a failed link's child the tick stopped, kept until its exit is seen. */
  const children = new Map<string, { child: SshChild; argv: readonly string[]; spawnedAt: number; stopAt?: number; killed?: boolean; warned?: boolean }>();
  /**
   * Tunnel children (one-route tunnels, multi-route candidates and proven tunnels) a stop sent SIGTERM
   * and is awaiting; the tick sends SIGKILL after the grace.
   */
  const draining = new Set<{ linkId: string; child: SshChild; stopAt: number; killed: boolean; warned: boolean }>();
  /** Per-link generation, advanced by spawns and explicit stop/removal reservations. */
  const generations = new Map<string, number>();
  /** Global monotonic generation counter so removed and re-added link IDs never reuse an older generation. */
  let nextGeneration = 0;
  /** The process-unique connection name of each link's current ssh child, minted at spawn. */
  const connectionNames = new Map<string, string>();
  const linkRevisions = new Map<string, number>();
  let nextLinkRevision = 0;
  /** Reconnects in flight, so overlapping requests for one link restart it once. */
  const reconnects = new Map<string, Promise<boolean | "suspended">>();
  /** Only a manual reconnect that drained an owned child can open this short retry window. */
  const forwardReleases = new Map<string, ForwardRelease>();
  const holds = new Map<string, number>();
  const orphanUnverified = new Set<string>();
  /** The generation of the child whose exit is still being classified, per link. */
  const exiting = new Map<string, number>();
  const recordInstances = new Map<string, string>();
  /** Multi-route links blocked by an earlier tunnel, watched until it is gone (src/link/route-rounds.ts relies on it). */
  const orphanWatches = new Map<string, OrphanWatch>();
  /**
   * Multi-route links blocked by a pidfile that exists but cannot be read or parsed, read again every
   * tick; false once a reload replaced the record, so the watch that file may become only observes.
   */
  const unreadablePidfiles = new Map<string, boolean>();
  const history = createTunnelHistoryBook({
    diagnostic: deps.diagnostic,
    tunnelPort: linkId => store.links.find(link => link.id === linkId)?.tunnelPort,
  });

  const reconcileApiKeys = (): void => {
    const keys = deps.apiKeys?.() ?? [];
    if (!deps.revokeApiKey || keys.length === 0) return;
    const referenced = new Set(store.links.map(link => link.apiKeyId));
    for (const key of keys) {
      if (!key.name.startsWith("link:") || referenced.has(key.id)) continue;
      try {
        if (deps.revokeApiKey(key.id)) warn(`[link] revoked orphaned link key id=${key.id}`);
      } catch (error) {
        warn(`[link] orphaned link key revoke failed id=${key.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  };

  const pidfilePath = (linkId: string): string => join(storeDir, `${linkId}.pid`);

  const recordInstance = (record: LinkRecord, listenerPort: number | null): string => JSON.stringify([
    record.id,
    record.alias,
    record.direction,
    record.hostKeyFingerprint,
    record.tunnelPort,
    record.apiKeyId,
    record.createdAt,
    listenerPort,
    // How ssh reaches the alias: an edit restarts the tunnel on the new route instead of keeping the old one. exclusive
    // alone changes no argv (it only locks the route list), so it is not part of the instance.
    record.explicitRoute ?? null,
  ]);

  const conditionalRemovePidfile = (linkId: string, pid: number): void => {
    const path = pidfilePath(linkId);
    const current = readPidfile(path);
    if (current?.linkId === linkId && current.pid === pid) dropStalePidfile(linkId);
  };

  const reapOrphans = (): void => {
    for (const record of store.links) {
      if (rounds.isMultiRoute(record)) {
        recheckPidfile(record);
        continue;
      }
      const pidfile = readPidfile(pidfilePath(record.id));
      if (!pidfile || pidfile.linkId !== record.id) continue;
      // macOS deliberately has no exact argv source here. A ps rendering is not an identity proof.
      if (!killProcess || platform !== "linux") {
        orphanUnverified.add(record.id);
        continue;
      }
      // A pidfile with a recorded identity is signalled only when pid, argv and creation identity all
      // still name its process in its own PID space; a pid now naming another one (or gone) only drops
      // the pidfile. A pidfile from an older version keeps the argv match it was written for.
      if (identified(pidfile)) {
        const identity = processIdentity(pidfile);
        if (identity === "same") {
          try { killProcess(pidfile.pid); } finally { dropStalePidfile(record.id); }
        } else if (identity === "gone" || identity === "different") {
          dropStalePidfile(record.id);
        } else {
          orphanUnverified.add(record.id);
        }
        continue;
      }
      const actualArgv = readProcessArgv(pidfile.pid);
      if (actualArgv && sameArgv(actualArgv, pidfile.argv)) {
        try { killProcess(pidfile.pid); } finally { dropStalePidfile(record.id); }
      } else {
        orphanUnverified.add(record.id);
      }
    }
  };

  /**
   * The pidfile's own process, identified by pid, exact argv and creation identity. "gone" and
   * "different" both mean the recorded process has exited (a different one may reuse the pid);
   * "unreadable" means a live pid whose identity could not be read, which never counts as gone. A
   * pidfile that states its PID space is judged only in that space: elsewhere its PID names nothing
   * here, so the answer is "unreadable" whatever this PID space holds.
   */
  const processIdentity = (ref: ProcessRef): "same" | "gone" | "different" | "unreadable" => {
    if (ref.ownerScope !== undefined && !samePidSpace(ref.ownerScope, ownScope)) return "unreadable";
    // A scoped pidfile without a creation identity is never matched by pid, argv or ticks: only ESRCH
    // in its own PID space releases it, and nothing is signalled.
    if (ref.ownerScope !== undefined && ref.startIdentity === undefined) return processAlive(ref.pid) === false ? "gone" : "unreadable";
    const actualArgv = readProcessArgv(ref.pid);
    if (ref.startIdentity !== undefined) {
      const actualStart = readProcessStartIdentity(ref.pid);
      if (actualArgv === null || actualStart === undefined) return processAlive(ref.pid) === false ? "gone" : "unreadable";
      return sameArgv(actualArgv, ref.argv) && actualStart === ref.startIdentity ? "same" : "different";
    }
    if (ref.startTime === undefined) return processAlive(ref.pid) === false ? "gone" : "unreadable";
    const actualStart = readProcessStartTime(ref.pid);
    if (actualArgv === null || actualStart === null) return processAlive(ref.pid) === false ? "gone" : "unreadable";
    return sameArgv(actualArgv, ref.argv) && actualStart === ref.startTime ? "same" : "different";
  };

  /** Whether a pidfile or watch recorded anything beyond pid and argv to identify its process by. */
  const identified = (ref: ProcessRef): boolean =>
    ref.startTime !== undefined || ref.startIdentity !== undefined || ref.ownerScope !== undefined;

  /**
   * Remove a link's pidfile once its process is gone, or has been sent SIGTERM (an earlier one-route
   * ssh matched at startup), or once this process's own child has exited or been stopped. A removal
   * that fails (a read-only directory, a sharing lock) is warned and never stops the caller: a tick goes on
   * to every other link, an exit is still classified, a stop or reload completes, and the block it
   * was lifting stays lifted. The file left behind is mostly harmless: on Linux with a start time the
   * next start sees its process gone; without a start time, a pid reused by another process blocks a
   * multi-route link at the next start until that process exits.
   */
  const dropStalePidfile = (linkId: string): void => {
    try { removePidfile?.(pidfilePath(linkId)); } catch { warn(`[link] stale pidfile could not be removed link=${linkId}`); }
  };

  /**
   * A multi-route link never starts a candidate while an earlier tunnel of it may live: the readiness
   * proof's attribution relies on that. Only a process proven to be the pidfile's own (pid, argv and
   * the start time written at spawn) is signalled, and its identity is re-read before every signal.
   * Every blocked pidfile stays watched without signals, and the block lifts once the process is shown
   * gone (or its pid now names another process); the link's first round then starts.
   * With act false (a reload that replaced the record) nothing is signalled or removed: the new
   * instance's watch only observes, as no watch acts for a replaced instance.
   */
  const reapMultiRouteOrphan = (record: LinkRecord, pidfile: Pidfile, act = true): void => {
    const watched: WatchedProcess = refOf(pidfile);
    if (processGone(watched)) { if (act) dropStalePidfile(record.id); return; }
    orphanUnverified.add(record.id);
    const identity = platform === "linux" && identified(pidfile) ? processIdentity(pidfile) : "unreadable";
    if (act && killProcess && identity === "same") {
      killProcess(pidfile.pid, "SIGTERM");
      watched.signal = { at: now(), killed: false };
    }
    orphanWatches.set(record.id, {
      instance: recordInstance(record, store.listenerPort), file: fileIdentity(pidfile), processes: [watched], ...(act ? {} : { observeOnly: true as const }),
    });
  };

  /**
   * A multi-route link's block, settled from its pidfile: the earlier tunnel it names is watched, no
   * pidfile (ENOENT) lifts the block, and one that exists but cannot be read or parsed keeps it, since
   * it may name the ssh still holding the port. That file is read again every tick, so making it
   * readable or deleting it settles the block without a restart.
   */
  const recheckPidfile = (record: LinkRecord, act = true): void => {
    let file: Pidfile | null;
    try { file = loadPidfile(pidfilePath(record.id)); } catch {
      if (!unreadablePidfiles.has(record.id)) warn(`[link] pidfile unreadable; link stays blocked link=${record.id}`);
      unreadablePidfiles.set(record.id, (unreadablePidfiles.get(record.id) ?? true) && act);
      orphanUnverified.add(record.id);
      return;
    }
    unreadablePidfiles.delete(record.id);
    if (file !== null && file.linkId === record.id) reapMultiRouteOrphan(record, file, act);
    if (!orphanWatches.has(record.id)) orphanUnverified.delete(record.id);
  };

  const fileIdentity = (pidfile: Pidfile): OrphanWatch["file"] => refOf(pidfile);

  /** True when the process has exited (or, with a recorded identity on Linux, its pid names another one). */
  const processGone = (watched: WatchedProcess): boolean => {
    if (identified(watched) && platform === "linux") {
      const identity = processIdentity(watched);
      return identity === "gone" || identity === "different";
    }
    return processAlive(watched.pid) === false;
  };

  /** Pid, argv and every recorded identity field, owner scope included: any difference is another process. */
  const sameProcess = (left: ProcessRef, right: ProcessRef): boolean =>
    left.pid === right.pid && sameArgv(left.argv, right.argv) && left.startTime === right.startTime
    && left.startIdentity === right.startIdentity && JSON.stringify(left.ownerScope ?? null) === JSON.stringify(right.ownerScope ?? null);

  const sameFile = (file: Pidfile, seen: OrphanWatch["file"]): boolean => sameProcess(file, seen);

  /** A watch belongs to one record instance; it never acts for a removed, replaced or one-route link. */
  const watchCurrent = (linkId: string, watch: OrphanWatch): boolean => {
    const record = store.links.find(link => link.id === linkId);
    return record !== undefined && rounds.isMultiRoute(record) && recordInstance(record, store.listenerPort) === watch.instance;
  };

  const tickOrphanWatches = (current: number): void => {
    for (const [linkId, watch] of [...orphanWatches]) {
      if (!watchCurrent(linkId, watch)) { orphanWatches.delete(linkId); continue; }
      // A pidfile that exists but cannot be read may name another tunnel now: it never ends the watch.
      let file: Pidfile | null = null;
      let unreadable = false;
      try { file = loadPidfile(pidfilePath(linkId)); } catch { unreadable = true; }
      if (file !== null && file.linkId === linkId && !sameFile(file, watch.file)) {
        // Another owner replaced the pidfile: nothing is signalled any more, and the replacement joins
        // the watched processes; the link stays blocked until every one of them is gone.
        for (const watched of watch.processes) delete watched.signal;
        watch.file = fileIdentity(file);
        // Identity is pid, argv, start time, creation identity and scope together: a replacement that
        // reuses an old pid is a new process.
        if (!watch.processes.some(watched => sameProcess(watched, file))) {
          watch.processes.push(refOf(file));
        }
      }
      watch.processes = watch.processes.filter(watched => !processGone(watched));
      if (watch.processes.length === 0) {
        orphanWatches.delete(linkId);
        if (unreadable) {
          // Every watched process is gone, but the file cannot say what it names: stay blocked and read
          // it again every tick. Whatever it names once readable is a replacement to this watch, so it
          // is only observed: no signal, no removal.
          if (!unreadablePidfiles.has(linkId)) warn(`[link] pidfile unreadable; link stays blocked link=${linkId}`);
          unreadablePidfiles.set(linkId, false);
          continue;
        }
        orphanUnverified.delete(linkId);
        if (!watch.observeOnly && file !== null && file.linkId === linkId && sameFile(file, watch.file)) dropStalePidfile(linkId);
        // The link was waiting for this: start its first round now.
        const record = store.links.find(link => link.id === linkId);
        if (record && !children.has(linkId) && (states.get(linkId) ?? IDLE).kind === "idle") spawnFor(record);
        continue;
      }
      for (const watched of watch.processes) {
        const signal = watched.signal;
        if (!signal || !identified(watched) || watch.observeOnly) continue;
        if (file === null || processIdentity(watched) !== "same") {
          // Cannot tell it is ours any more: no further signal; the watch goes on.
          delete watched.signal;
        } else if (!signal.killed && current - signal.at >= 2_000) {
          signal.killed = true;
          killProcess?.(watched.pid, "SIGKILL");
        } else if (current - signal.at >= 4_000) {
          // Still there: nothing is signalled again; the link stays blocked until the watch sees it gone.
          delete watched.signal;
        }
      }
    }
    for (const [linkId, act] of [...unreadablePidfiles]) {
      const record = store.links.find(link => link.id === linkId);
      if (!record || !rounds.isMultiRoute(record) || !orphanUnverified.has(linkId) || orphanWatches.has(linkId)) {
        unreadablePidfiles.delete(linkId);
        continue;
      }
      recheckPidfile(record, act);
      // Nothing is left to wait for: start the link's first round now, as a watch that ends does.
      if (!orphanUnverified.has(linkId) && !children.has(linkId) && (states.get(linkId) ?? IDLE).kind === "idle") spawnFor(record);
    }
  };

  /** Every state change goes through here, so the history sees each transition and its cause. */
  const put = (linkId: string, next: TunnelState, cause: TunnelCause | null = null): TunnelState => {
    const before = states.get(linkId) ?? IDLE;
    states.set(linkId, next);
    // Keep ordinary backoff in the reducer for when the short window expires or is cancelled.
    const shortRetryAt = forwardReleases.get(linkId)?.pending?.at;
    history.observe(linkId, before, next.kind === "failed" && shortRetryAt !== undefined ? { ...next, retryAt: shortRetryAt } : next, cause, now());
    return next;
  };

  const setEvent = (linkId: string, event: Parameters<typeof reduceTunnel>[1], cause: TunnelCause | null = null): TunnelState =>
    put(linkId, reduceTunnel(states.get(linkId) ?? IDLE, event, deps.random, HOME_TUNNEL_RETRY_POLICY), cause);

  const registerGeneration = (linkId: string): number => {
    const previous = generations.get(linkId) ?? 0;
    const generation = ++nextGeneration;
    generations.set(linkId, generation);
    const release = forwardReleases.get(linkId);
    if (release?.generation === previous) release.generation = generation;
    return generation;
  };

  const scheduleForwardRelease = (linkId: string, generation: number, resume: (allowed: boolean) => void): boolean => {
    const release = forwardReleases.get(linkId);
    if (!release || release.generation !== generation || stopping || holds.has(linkId)) return false;
    const delay = FORWARD_RELEASE_DELAYS_MS[release.attempts];
    if (delay === undefined) return false;
    const at = now() + delay;
    if (at >= release.deadline) return false;
    release.attempts++;
    release.pending = { at, resume };
    return true;
  };

  /** Fail a link whose attempt could not start; a due retry that fails this way counts as one. */
  const failAttempt = (linkId: string, prior: TunnelState | undefined, reason: TunnelFailure, cause: TunnelCause): void => {
    forwardReleases.delete(linkId);
    put(linkId, failedSpawnTunnel(prior, reason, now(), HOME_TUNNEL_RETRY_POLICY), cause);
  };

  /** Every tunnel child's exit, one-route or multi-route, goes through here. */
  const watchExit = (linkId: string, child: SshChild, generation: number): void => {
    void child.exited.then(async () => {
      if (children.get(linkId)?.child !== child) return;
      children.delete(linkId);
      conditionalRemovePidfile(linkId, child.pid);
      if (stopping || generations.get(linkId) !== generation) return;
      exiting.set(linkId, generation);
      try {
        let stderr = "";
        // An unreadable stderr (the runner rejects it past its size cap) still reports the exit.
        try { stderr = child.stderr ? await child.stderr : ""; } catch { /* classified as unknown */ }
        // A reconnect may have started a fresh child meanwhile; its own lifecycle owns the state.
        if (stopping || generations.get(linkId) !== generation) return;
        if (rounds.exited(linkId, child, stderr, resume => scheduleForwardRelease(linkId, generation, resume))) {
          if (forwardReleases.get(linkId)?.pending) history.recordFailure(linkId, "remote_forward_conflict", now());
          else forwardReleases.delete(linkId);
          return;
        }
        const stderrClass = classifySshStderr(stderr);
        const shortRetry = stderrClass === "remote_forward" && scheduleForwardRelease(linkId, generation, allowed => {
          const record = store.links.find(record => record.id === linkId);
          if (allowed && record) spawnFor(record, true);
        });
        if (!shortRetry) forwardReleases.delete(linkId);
        setEvent(linkId, { type: "exit", now: now(), stderrClass }, exitCause(stderrClass));
      } finally {
        if (exiting.get(linkId) === generation) exiting.delete(linkId);
        pruneRemovedLink(linkId);
      }
    }).catch(() => {
      if (children.get(linkId)?.child !== child) return;
      children.delete(linkId);
      conditionalRemovePidfile(linkId, child.pid);
      if (stopping || generations.get(linkId) !== generation) return;
      forwardReleases.delete(linkId);
      if (rounds.exited(linkId, child, "")) {
        pruneRemovedLink(linkId);
        return;
      }
      setEvent(linkId, { type: "exit", now: now(), stderrClass: "network" }, "network");
      pruneRemovedLink(linkId);
    });
  };

  const rounds = createRouteRounds({
    runner,
    now,
    random: () => (deps.random ?? Math.random)(),
    knownHostsFile: () => linkKnownHostsPath(),
    listenerPort: () => store.listenerPort,
    record: linkId => store.links.find(link => link.id === linkId),
    blocked: linkId => stopping || holds.has(linkId) || orphanUnverified.has(linkId),
    busy: () => lifecycleFlight !== undefined,
    ownsChild: (linkId, child) => children.get(linkId)?.child === child,
    spawnTunnel(record, destination, stderrLine) {
      if (store.listenerPort === null) throw new Error("link listener unavailable");
      const argv = buildTunnelArgv({
        alias: record.alias,
        destination,
        direction: "R",
        bindPort: record.tunnelPort,
        targetPort: store.listenerPort,
        knownHostsFile: linkKnownHostsPath(),
        // OpenSSH confirms the granted remote listener at DEBUG1; the tap keeps today's classifier lines only.
        logLevel: "DEBUG1",
        // A record with a route list cannot carry an explicit route (store.ts rejects it). If one ever arrives here,
        // buildTunnelArgv refuses an explicit route for any destination but the alias instead of ignoring it.
        route: record.explicitRoute ?? null,
      });
      const child = launchTunnel(record.id, argv, stderrLine);
      const generation = registerGeneration(record.id);
      const connection = nextLinkConnectionGeneration();
      connectionNames.set(record.id, connection);
      exiting.delete(record.id);
      children.set(record.id, { child, argv, spawnedAt: now() });
      // Owned and watched before anything else can fail, so a failed pidfile write never leaves an untracked tunnel.
      watchExit(record.id, child, generation);
      try {
        writePidfile?.(pidfilePath(record.id), { version: 1, linkId: record.id, pid: child.pid, argv, ...spawnIdentity(child.pid) });
      } catch {
        forwardReleases.delete(record.id);
        return { child, generation: connection, setupFailed: true };
      }
      return { child, generation: connection };
    },
    captureTap(linkId) {
      const capture = openSshCapture(sshCapture, "home", linkId);
      return capture ? line => capture.stderrLine(line) : undefined;
    },
    setEvent(linkId, event, cause) {
      if (event.type === "ready") forwardReleases.delete(linkId);
      return setEvent(linkId, event, cause ?? null);
    },
    deferRetry(linkId, at) {
      const state = states.get(linkId);
      if (state && (state.kind === "reconnecting" || state.kind === "failed") && state.retryAt !== undefined && state.retryAt < at) {
        states.set(linkId, { ...state, retryAt: at });
      }
    },
    attempted: linkId => history.spawned(linkId),
    ...(deps.routeProof ? { routeProof: deps.routeProof } : {}),
    warn,
  });

  const spawnFor = (record: LinkRecord, forwardRelease = false): void => {
    if (stopping || holds.has(record.id) || record.direction !== "hub-initiated" || children.has(record.id)) return;
    // A revoke that reached the Child's cleanup and stopped unknown may have purged it: no reconnect until resolved.
    if (linkSuspendedByRevoke(journalPath, record.id)) return;
    // Only a fresh link or a due attempt spawns. A reload must neither skip the backoff nor start
    // a second child while an exited one is still reporting its stderr.
    const prior = states.get(record.id);
    if (!forwardRelease && prior && prior.kind !== "idle" && !dueForSpawn(prior, now())) return;
    if (store.listenerPort === null) {
      // Retried like any forward failure; a reload that brings the listener back starts it fresh.
      failAttempt(record.id, prior, "forward", "listener_unavailable");
      return;
    }
    // Several routes: an ordered, proven selection round (src/link/route-rounds.ts) instead.
    if (rounds.begin(record)) return;
    let argv: string[];
    try {
      // Off unless the operator opened a capture window on this machine; then only the level changes.
      const capture = openSshCapture(sshCapture, "home", record.id);
      argv = buildTunnelArgv({
        alias: record.alias,
        direction: "R",
        bindPort: record.tunnelPort,
        targetPort: store.listenerPort,
        knownHostsFile: linkKnownHostsPath(),
        ...(capture ? { logLevel: capture.logLevel } : {}),
        route: record.explicitRoute ?? null,
      });
      const child = launchTunnel(record.id, argv, capture?.stderrLine);
      const generation = registerGeneration(record.id);
      connectionNames.set(record.id, nextLinkConnectionGeneration());
      // An older child's exit still being classified no longer speaks for this link.
      exiting.delete(record.id);
      children.set(record.id, { child, argv, spawnedAt: now() });
      orphanUnverified.delete(record.id);
      history.spawned(record.id);
      setEvent(record.id, { type: "spawn", now: now() });
      // Watched before the pidfile write can fail, so a child whose write failed still has its exit seen.
      watchExit(record.id, child, generation);
      writePidfile?.(pidfilePath(record.id), { version: 1, linkId: record.id, pid: child.pid, argv, ...spawnIdentity(child.pid) });
    } catch {
      failAttempt(record.id, prior, "forward", "spawn_failed");
    }
  };

  const tick = (): void => {
    // The SIGKILL for any tunnel child a stop is draining runs even while lifecycle work is pending or the
    // supervisor shuts down: no reload, removal, reconnect or shutdown waits on an ssh that ignores SIGTERM.
    // (A candidate route-rounds already stopped gets a fresh stop time from stopChild; one it already halted
    // with SIGKILL gets a second, harmless one on the same unreaped process.)
    for (const drain of draining) {
      const age = now() - drain.stopAt;
      if (!drain.killed && age >= CANDIDATE_KILL_GRACE_MS) {
        drain.killed = true;
        try { drain.child.kill("SIGKILL"); } catch { /* already gone */ }
      } else if (drain.killed && !drain.warned && age >= 2 * CANDIDATE_KILL_GRACE_MS) {
        // Its exit is still unseen, so the stop holds the lifecycle queue: say so once.
        drain.warned = true;
        warn(`[link] tunnel exit unconfirmed link=${drain.linkId}`);
      }
    }
    if (stopping) return;
    // Route deadlines run even while lifecycle work is pending, so a stuck reload cannot stretch a probe.
    for (const record of store.links) if (rounds.isMultiRoute(record) && !holds.has(record.id)) rounds.tick(record.id);
    if (lifecycleFlight) return;
    const current = now();
    tickOrphanWatches(current);
    for (const record of store.links) {
      if (record.direction !== "hub-initiated") continue;
      if (holds.has(record.id)) continue;
      // The exit is still being classified. Failing the link on the outage clock now would make
      // a later host-key or auth exit land on a failed state that ignores it.
      if (exiting.has(record.id)) continue;
      const release = forwardReleases.get(record.id);
      if (release) {
        const expired = current >= release.deadline || release.generation !== generations.get(record.id);
        const pending = release.pending;
        if (expired) forwardReleases.delete(record.id);
        if (pending && (expired || current >= pending.at)) {
          delete release.pending;
          if (linkSuspendedByRevoke(journalPath, record.id)) {
            forwardReleases.delete(record.id);
            rounds.cancel(record.id);
          } else {
            pending.resume(!expired);
          }
        }
      }
      const before = states.get(record.id) ?? IDLE;
      const child = children.get(record.id);
      if (rounds.isMultiRoute(record)) {
        // Promotion comes only from a proven candidate; the outage clock still runs across rounds.
        const next = setEvent(record.id, { type: "tick", now: current }, "timeout");
        if (next.kind === "failed" && !next.inFlight && (rounds.inRound(record.id) || child)) {
          states.set(record.id, { ...next, inFlight: true });
        } else if (dueForSpawn(next, current)) {
          spawnFor(record);
        }
        continue;
      }
      // Promotion is checked before the outage limit, so a child that has outlived its grace by the
      // time this tick runs (at the limit, or late after a sleep) is promoted rather than killed.
      // An idle Child may send no catalog request for hours; for a retry, staying up past the
      // retry grace is the proof instead, as five seconds is for a first attempt.
      if (child && ((before.kind === "connecting" && current - before.since >= SPAWN_GRACE_MS)
        || (retryInFlight(before) && current - child.spawnedAt >= RETRY_GRACE_MS))) {
        setEvent(record.id, { type: "ready", now: current });
        continue;
      }
      const next = setEvent(record.id, { type: "tick", now: current }, "timeout");
      if (next.kind === "failed" && !next.inFlight && child && retryInFlight(before)) {
        // A retry started just before the outage limit has not had its grace yet. It carries on as
        // the failed state's retry instead of being killed with a link that may already be back.
        states.set(record.id, { ...next, inFlight: true });
      } else if (next.kind === "failed" && !next.inFlight && child) {
        // A failed link with a running child (its pidfile write failed): stop it, SIGKILL after the grace,
        // and keep it until its exit is seen, as a stopped candidate is. watchExit then forgets it and
        // removes the pidfile naming it; until then no retry and no round starts past it.
        if (child.stopAt === undefined) {
          child.stopAt = current;
          try { child.child.kill("SIGTERM"); } catch { /* already gone */ }
        } else if (!child.killed && current - child.stopAt >= CANDIDATE_KILL_GRACE_MS) {
          child.killed = true;
          try { child.child.kill("SIGKILL"); } catch { /* already gone */ }
        } else if (child.killed && !child.warned && current - child.stopAt >= 2 * CANDIDATE_KILL_GRACE_MS) {
          // Its exit was never seen: the link stays failed and owned, as a halted candidate does, and says so once.
          child.warned = true;
          warn(`[link] tunnel exit unconfirmed link=${record.id}`);
        }
      } else if (dueForSpawn(next, current)) {
        spawnFor(record);
      }
    }
  };

  const syncTimer = (): void => {
    const hasHubLinks = store.links.some(record => record.direction === "hub-initiated");
    if (hasHubLinks && timer === undefined && !stopping) timer = setTimer(tick, TIMER_MS);
    if (!hasHubLinks && timer !== undefined) {
      clearTimer(timer);
      timer = undefined;
    }
    syncLeaseTimer();
  };

  // Lease expiry (link.ephemeral/1). Admission already refuses an expired lease; this only cleans it up.
  let leaseTimer: ReturnType<typeof setInterval> | undefined;
  let leaseSweep: Promise<void> | undefined;
  const leaseTick = (): void => {
    if (stopping || leaseSweep || !deps.sweepExpiredLeases) return;
    // Judged on the file, not the loaded store: a lease is due whatever wrote links.json last.
    let current: LinkStore;
    try { current = readStore(); } catch { current = store; }
    if (!hasExpiredLease(current, now())) return;
    const sweep = deps.sweepExpiredLeases;
    leaseSweep = Promise.resolve()
      .then(() => sweep())
      .catch(error => { warn(`[link] lease sweep failed: ${error instanceof Error ? error.name : "unknown"}`); })
      .finally(() => { leaseSweep = undefined; });
  };
  const syncLeaseTimer = (): void => {
    const wanted = Boolean(deps.sweepExpiredLeases) && hasLeaseRecords(store) && !stopping;
    if (wanted && leaseTimer === undefined) leaseTimer = setTimer(leaseTick, LEASE_SWEEP_INTERVAL_MS);
    if (!wanted && leaseTimer !== undefined) {
      clearTimer(leaseTimer);
      leaseTimer = undefined;
    }
  };

  const begin = (): void => {
    if (started || stopping) return;
    store = readStore();
    reconcileApiKeys();
    reapOrphans();
    started = true;
    for (const record of store.links) recordInstances.set(record.id, recordInstance(record, store.listenerPort));
    for (const record of store.links) {
      if (record.direction === "hub-initiated") spawnFor(record);
    }
    syncTimer();
  };

  const runLifecycle = (operation: () => void | Promise<void>): Promise<void> => {
    // Every caller keeps its own operation and completion; no later reload can replace a stop.
    const flight = (lifecycleFlight ?? Promise.resolve()).catch(() => {}).then(operation).finally(() => {
      if (lifecycleFlight === flight) lifecycleFlight = undefined;
    });
    lifecycleFlight = flight;
    return flight;
  };

  const stopChild = async (linkId: string): Promise<void> => {
    forwardReleases.delete(linkId);
    rounds.cancel(linkId);
    const current = children.get(linkId);
    if (!current) {
      put(linkId, IDLE);
      return;
    }
    const generation = generations.get(linkId);
    children.delete(linkId);
    current.child.kill("SIGTERM");
    // A child the tick already stopped keeps its stop time and its SIGKILL.
    const drain = { linkId, child: current.child, stopAt: current.stopAt ?? now(), killed: current.killed === true, warned: current.warned === true };
    draining.add(drain);
    try { await current.child.exited; } finally { draining.delete(drain); }
    conditionalRemovePidfile(linkId, current.child.pid);
    // A stop or removal reservation made while this child exited owns the next state.
    if (generations.get(linkId) === generation) put(linkId, IDLE);
  };

  const invalidateTunnel = (linkId: string): void => {
    forwardReleases.delete(linkId);
    exiting.delete(linkId);
    generations.set(linkId, ++nextGeneration);
    rounds.cancel(linkId);
  };

  const invalidateLink = (linkId: string): void => {
    linkRevisions.set(linkId, ++nextLinkRevision);
    invalidateTunnel(linkId);
  };

  /**
   * A removed record loses its tunnel state even if a hold or reconnect still
   * needs its generation fence. A new record with the same ID starts fresh.
   */
  const pruneRemovedLink = (linkId: string): void => {
    if (
      recordInstances.has(linkId)
      || store.links.some(link => link.id === linkId)
      || children.has(linkId)
      || exiting.has(linkId)
    ) {
      return;
    }
    states.delete(linkId);
    connectionNames.delete(linkId);
    forwardReleases.delete(linkId);
    history.forget(linkId);
    rounds.forget(linkId);
    if (!holds.has(linkId) && !reconnects.has(linkId)) {
      generations.delete(linkId);
      linkRevisions.delete(linkId);
    }
  };

  const holdLink = (linkId: string): (() => void) => {
    holds.set(linkId, (holds.get(linkId) ?? 0) + 1);
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      const remaining = (holds.get(linkId) ?? 1) - 1;
      if (remaining) holds.set(linkId, remaining);
      else {
        holds.delete(linkId);
        pruneRemovedLink(linkId);
      }
    };
    // A cancellation that throws must not leave a hold nobody can release.
    try { invalidateLink(linkId); } catch (error) { release(); throw error; }
    return release;
  };

  const supervisor: LinkSupervisor = {
    start() {
      if (lifecycleFlight) return;
      begin();
    },
    connectionGeneration(linkId) {
      return children.has(linkId) ? connectionNames.get(linkId) : undefined;
    },
    running: () => started && !stopping,
    ensureStarted() {
      return runLifecycle(begin);
    },
    async reload() {
      lifecycleRevision += 1;
      await runLifecycle(async () => {
        if (stopping) return;
        if (!started) {
          begin();
          return;
        }
        const nextStore = readStore();
        const nextInstances = new Map(nextStore.links.map(record => [record.id, recordInstance(record, nextStore.listenerPort)]));
        const knownBefore = new Set(recordInstances.keys());
        const changed = new Set<string>();
        const routesEdited: LinkRecord[] = [];
        const gainedRoutes: LinkRecord[] = [];
        const gainedOnChange: string[] = [];
        for (const record of nextStore.links) {
          if (recordInstances.get(record.id) !== undefined && recordInstances.get(record.id) !== nextInstances.get(record.id)) {
            changed.add(record.id);
            // A changed record that also goes from one route to several never reaches the gained-routes
            // check below; it settles from its pidfile with the flagged changed links, after the reload
            // stopped its child (whose pidfile may not name it: a failed write keeps an older one).
            const before = store.links.find(link => link.id === record.id);
            if (before && !rounds.isMultiRoute(before) && rounds.isMultiRoute(record)) gainedOnChange.push(record.id);
            continue;
          }
          const before = store.links.find(link => link.id === record.id);
          if (!before || sameArgv(effectiveLinkRoutes(before), effectiveLinkRoutes(record))) continue;
          // A route edit restarts nothing unless the tunnel's own route is gone, or the link changes
          // between one route and several while no adoptable tunnel runs.
          const wasMulti = rounds.isMultiRoute(before);
          const isMulti = rounds.isMultiRoute(record);
          const live = wasMulti ? rounds.liveRoute(record.id) : children.has(record.id) ? before.alias : undefined;
          if (live !== undefined && !effectiveLinkRoutes(record).includes(live)) { changed.add(record.id); continue; }
          if (wasMulti && !isMulti) {
            if (rounds.inRound(record.id) && live !== record.alias) { changed.add(record.id); continue; }
            rounds.forget(record.id);
          } else if (!wasMulti && isMulti) {
            const child = children.get(record.id);
            const state = states.get(record.id);
            // An unproven child is stopped by this reload; its link then settles from its pidfile as above.
            if (child && state?.kind !== "connected") { changed.add(record.id); gainedOnChange.push(record.id); continue; }
            if (child && state?.kind === "connected") rounds.adopt(record, child.child, state.since);
            gainedRoutes.push(record);
          }
          routesEdited.push(record);
        }
        // Nothing of a changed or removed link's old round may advance while the stops below await,
        // and no orphan watch acts for a record instance that is gone or no longer has several routes.
        // A changed record does not end an earlier tunnel that may still hold the Child's port (a new
        // listener port changes every instance and keeps every tunnel port). A flagged link that stays
        // multi-route keeps its watch, re-keyed to the new instance and observe-only (it never acts for
        // a replaced instance); one with nothing watched is settled again from its pidfile below.
        const flaggedChanged = [...changed].filter(linkId => orphanUnverified.has(linkId));
        for (const linkId of changed) {
          invalidateTunnel(linkId);
          const watch = orphanWatches.get(linkId);
          const next = nextStore.links.find(link => link.id === linkId);
          if (watch && orphanUnverified.has(linkId) && next && rounds.isMultiRoute(next)) {
            watch.instance = recordInstance(next, nextStore.listenerPort);
            watch.observeOnly = true;
            for (const watched of watch.processes) delete watched.signal;
          } else {
            orphanWatches.delete(linkId);
          }
        }
        // A removed link takes its block with it; a link added again later is settled from its pidfile below.
        for (const linkId of recordInstances.keys()) {
          if (nextInstances.has(linkId)) continue;
          invalidateTunnel(linkId);
          orphanWatches.delete(linkId);
          orphanUnverified.delete(linkId);
          unreadablePidfiles.delete(linkId);
        }
        for (const record of nextStore.links) if (!rounds.isMultiRoute(record)) orphanWatches.delete(record.id);
        store = nextStore;
        // A one-route link that gains routes with no running child (its spawn failed: ssh missing, say)
        // settles from its pidfile, flagged or not: removing a link drops its flag, so a re-added link
        // may carry none. Watch an earlier process, or lift the flag when there is none (recheckPidfile:
        // an unreadable pidfile keeps the flag).
        for (const record of gainedRoutes) {
          if (orphanWatches.has(record.id) || children.has(record.id)) continue;
          recheckPidfile(record);
        }
        if (routesEdited.some(record => rounds.isMultiRoute(record))) rounds.recheckClient();
        for (const record of routesEdited) {
          forwardReleases.delete(record.id);
          if (rounds.isMultiRoute(record)) rounds.routesChanged(record);
        }
        for (const [linkId] of [...children]) {
          if (nextInstances.has(linkId) && !changed.has(linkId)) continue;
          await stopChild(linkId);
          states.delete(linkId);
          history.forget(linkId);
          orphanUnverified.delete(linkId);
          recordInstances.delete(linkId);
          if (stopping) return;
        }
        for (const record of nextStore.links) {
          if (changed.has(record.id)) {
            rounds.cancel(record.id);
            states.delete(record.id);
            history.forget(record.id);
            orphanUnverified.delete(record.id);
          }
        }
        for (const linkId of flaggedChanged) {
          const record = nextStore.links.find(link => link.id === linkId);
          if (!record || !rounds.isMultiRoute(record)) continue;
          if (orphanWatches.has(linkId)) orphanUnverified.add(linkId);
          else recheckPidfile(record, false);
        }
        for (const linkId of gainedOnChange) {
          const record = nextStore.links.find(link => link.id === linkId);
          if (!record || flaggedChanged.includes(linkId) || orphanWatches.has(linkId)) continue;
          // Observe-only, as for a changed record (a route edit that restarts the child keeps its instance).
          recheckPidfile(record, false);
        }
        // A link new to this process settles from its pidfile as it would at startup.
        for (const record of nextStore.links) if (!knownBefore.has(record.id) && rounds.isMultiRoute(record)) recheckPidfile(record);
        recordInstances.clear();
        for (const [linkId, instance] of nextInstances) recordInstances.set(linkId, instance);
        const trackedIds = new Set([
          ...states.keys(),
          ...connectionNames.keys(),
          ...generations.keys(),
          ...linkRevisions.keys(),
        ]);
        for (const linkId of trackedIds) {
          if (!nextInstances.has(linkId)) pruneRemovedLink(linkId);
        }
        for (const record of nextStore.links) {
          if (stopping || record.direction !== "hub-initiated" || children.has(record.id)) continue;
          spawnFor(record);
        }
        syncTimer();
      });
    },
    stopLink(linkId: string) {
      invalidateLink(linkId);
      return runLifecycle(async () => {
        try { await stopChild(linkId); } finally { pruneRemovedLink(linkId); }
      });
    },
    holdLink,
    reconnect(linkId: string) {
      const inFlight = reconnects.get(linkId);
      if (inFlight) return inFlight;
      const linkRevision = linkRevisions.get(linkId);
      let restarted: boolean | "suspended" = false;
      const flight = runLifecycle(async () => {
        if (stopping || !started || holds.has(linkId) || linkRevisions.get(linkId) !== linkRevision) return;
        const record = store.links.find(link => link.id === linkId && link.direction === "hub-initiated");
        if (!record) return;
        // spawnFor would decline it after the stop; answer that instead of stopping a child and claiming a restart.
        if (linkSuspendedByRevoke(journalPath, linkId)) {
          restarted = "suspended";
          return;
        }
        // An earlier tunnel of a multi-route link that may still live is never bypassed by a reconnect.
        if (rounds.isMultiRoute(record) && orphanUnverified.has(linkId)) return;
        // A preceding reload may have spawned a new generation; it is the current one we drain.
        const generation = generations.get(linkId);
        const ownedChild = children.has(linkId);
        const revision = lifecycleRevision;
        const instance = recordInstance(record, store.listenerPort);
        await stopChild(linkId);
        const latest = readStore();
        const fresh = latest.links.find(link => link.id === linkId && link.direction === "hub-initiated");
        if (stopping || holds.has(linkId) || generations.get(linkId) !== generation
          || lifecycleRevision !== revision || !fresh || recordInstance(fresh, latest.listenerPort) !== instance) return;
        if (linkSuspendedByRevoke(journalPath, linkId)) {
          restarted = "suspended";
          return;
        }
        if (ownedChild && generation !== undefined) {
          forwardReleases.set(linkId, { generation, deadline: now() + FORWARD_RELEASE_WINDOW_MS, attempts: 0 });
        }
        spawnFor(fresh);
        restarted = true;
      }).then(() => restarted).finally(() => {
        reconnects.delete(linkId);
        pruneRemovedLink(linkId);
      });
      reconnects.set(linkId, flight);
      return flight;
    },
    notifyAuthenticatedRequest(apiKeyId: string) {
      for (const record of store.links) {
        // A multi-route link is promoted only by its candidate's correlated readiness proof.
        if (rounds.isMultiRoute(record)) continue;
        if (record.direction === "hub-initiated" && record.apiKeyId === apiKeyId && children.has(record.id)) {
          // An authenticated catalog request proves the forward. The timed SSH liveness
          // promotion alone cannot close the window while a forward request may still be pending.
          forwardReleases.delete(record.id);
          const state = states.get(record.id);
          if (state?.kind === "connecting" || state?.kind === "reconnecting" || (state && retryInFlight(state))) {
            setEvent(record.id, { type: "ready", now: now() });
          }
        }
      }
    },
    status() {
      const suspensionOf = revokeSuspensions(journalPath);
      return store.links.map(record => {
        if (record.direction === "client-initiated") {
          return { linkId: record.id, direction: record.direction, state: "client-owned", pid: null };
        }
        const child = children.get(record.id);
        const recorded = history.get(record.id);
        const routes = rounds.isMultiRoute(record) ? rounds.status(record.id) : undefined;
        const suspension = suspensionOf(record.id);
        const state = states.get(record.id) ?? IDLE;
        const release = forwardReleases.get(record.id);
        const retryAt = release && !stopping && !suspension && release.generation === generations.get(record.id)
          && now() < release.deadline ? release.pending?.at : undefined;
        return {
          linkId: record.id,
          direction: record.direction,
          state: state.kind === "failed" && retryAt !== undefined ? { ...state, retryAt } : state,
          pid: child?.child.pid ?? null,
          ...(orphanUnverified.has(record.id) ? { orphan: "orphan-unverified" as const } : {}),
          ...(recorded ? { history: recorded } : {}),
          ...(routes && retryAt !== undefined ? { forwardRetryAt: retryAt } : {}),
          ...(routes ? { routes } : {}),
          ...(suspension ? { suspended: { operationId: suspension.operationId, since: suspension.since } } : {}),
        };
      });
    },
    async stop() {
      stopping = true;
      syncLeaseTimer();
      forwardReleases.clear();
      rounds.stop();
      try {
        await runLifecycle(async () => {
          // Every stop runs to its end, so one that fails cannot cut short another child's drain.
          const results = await Promise.allSettled([...children.keys()].map(stopChild));
          const failed = results.find(result => result.status === "rejected");
          if (failed) throw failed.reason;
          for (const record of store.links) {
            if (record.direction === "hub-initiated") put(record.id, IDLE);
          }
        });
      } finally {
        // The timer runs until the stops above are done: it alone sends SIGKILL to a child that ignores
        // SIGTERM. It goes even when a stop failed, so it never keeps the process alive.
        if (timer !== undefined) {
          clearTimer(timer);
          timer = undefined;
        }
      }
      try { await deps.flushDiagnostics?.(); } catch { /* best effort */ }
    },
  };
  supervisorBookkeepingForTests.set(supervisor, () => ({
    states: [...states.keys()],
    connectionNames: [...connectionNames.keys()],
    generations: [...generations.keys()],
    linkRevisions: [...linkRevisions.keys()],
    holds: [...holds.keys()],
    reconnects: [...reconnects.keys()],
  }));
  return supervisor;
}

export type { Pidfile };
