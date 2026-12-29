/** A home, an installed package and a proxy that exist only as far as the boot probation controller looks. */
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProbationPresence, ProbationSample } from "../../src/update/boot-probation-probe.mjs";
import * as activation from "../../src/update/activation-journal.mjs";
import {
  createAwakeClock, createJournalAdapter, PROBATION_LIMITS, runBootProbation, type ProbationRequest,
} from "../../src/update/boot-probation.mjs";
import { observedInstallIdentity } from "../../src/update/lkg.mjs";
import { removeTreeWithRetry } from "./remove-tree";

export const ATTEMPT = "11111111-2222-4333-8444-555555555555";
export const BUILD = "b".repeat(40);
export const HOME_ID = "home-id-1";
export const OLD = { pid: 100, startId: "old" };
export const NEW = { pid: 200, startId: "new" };
export const CONFIG_DIGEST = "d".repeat(64);
/** The PID space every process of these tests is in, unless one says otherwise. */
export const SCOPE = { host: "test", boot: "test", network: "test", pidNamespace: "test" };
export const UPDATER = { pid: 300, startId: "updater", ownerScope: SCOPE };

export const running = (process: { pid: number; startId: string | null } = NEW): ProbationPresence =>
  ({ kind: "running", ...process, identityMatches: true, identityProven: true, port: 10100, hostname: "127.0.0.1", secret: "s" });

const answer = (body: object, status = 200) => ({ status, headers: {}, body });

/** Everything a sound new version answers. "change" edits the parsed bodies. */
export function healthySample(presence: ProbationPresence = running(), change: (parts: Record<string, any>) => void = () => {}): ProbationSample {
  const parts: Record<string, any> = {
    presence, local: true, attested: true, hasToken: true,
    health: answer({ status: "ok", version: "2.0.0", buildSha: BUILD, pid: presence.pid, bootId: "boot-" + presence.pid }),
    management: answer({ status: "ok", pid: presence.pid }),
    selfCheck: answer({
      ok: true, pid: presence.pid, homeId: HOME_ID, config: { source: "file", onDisk: "usable", digest: CONFIG_DIGEST }, state: { ok: true, unreadable: [], unproven: [] },
      pipeline: { ok: true, events: 9, durationMs: 1 },
    }),
    ready: answer({ status: "ready" }),
  };
  change(parts);
  return parts as unknown as ProbationSample;
}

/** Directories only their owner can write to, as the journal demands. */
export function probationHome(): { root: string; home: string; installRoot: string; scopeRoot: string; remove(): void } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ocx-probation-")));
  const home = join(root, "home"), scopeRoot = join(root, "scope"), installRoot = join(scopeRoot, "opencodex");
  for (const path of [home, scopeRoot, installRoot]) {
    mkdirSync(path, { mode: 0o700 });
    chmodSync(path, 0o700);
  }
  writeFileSync(join(installRoot, "package.json"), '{"version":"2.0.0"}');
  return { root, home, installRoot, scopeRoot, remove: () => removeTreeWithRetry(root) };
}

export interface World {
  /** Seconds since the controller started. */
  seconds(): number;
  presence: ProbationPresence;
  change: (parts: Record<string, any>) => void;
  gone: Set<number>;
  leaseHeld: boolean;
  leaseBusy: boolean;
  /** Runs at every virtual wait, before the controller looks again. */
  script: (seconds: number) => void | Promise<void>;
  record(): any;
  patch(change: (record: any) => Record<string, unknown>): void;
  sleepMachine(seconds: number, options?: { monotonicRuns: boolean }): void;
}

export async function probationWorld(options: {
  probation?: Record<string, unknown>; record?: Record<string, unknown>; request?: Partial<ProbationRequest>;
} = {}) {
  const dirs = probationHome();
  const module = activation as any;
  const { home, installRoot, scopeRoot } = dirs;
  const locked = <T>(run: (lock: unknown) => T): T => { const lock = module.acquireActivationLock({ home }); try { return run(lock); } finally { lock.release(); } };
  const to = observedInstallIdentity(installRoot), from = { root: join(scopeRoot, ".ocx-lkg-1.0.0"), version: "1.0.0", identity: "1:2:3" };
  locked(lock => module.publishActivationJournal({ home, scopeRoot, lock, record: module.createUpdateRecord({ attempt: ATTEMPT, manager: "npm", from, to, service: { readyBefore: true }, startFailures: 0 }) }));
  const read = () => module.readActivationJournal({ home, scopeRoot }).value;
  /** An exit that a test only describes is that of the last spawned proxy. */
  const identified = ({ startAttempts }: any, given: any) => {
    const { probation, startAttempts: starts = startAttempts } = given, { lastExit } = probation ?? {};
    if (!lastExit || lastExit.id !== undefined) return given;
    const id = [lastExit.pid, lastExit.startId, lastExit.kind, lastExit.at].join("-");
    return { ...given, probation: { ...probation, lastExit: { id, start: starts?.at(-1)?.id ?? null, order: 1_000, ...lastExit } } };
  };
  const patch = (change: (record: any) => Record<string, unknown>) => locked(lock => {
    const record = read();
    module.transitionActivationJournal({ home, scopeRoot, lock, expectedAttempt: record.attempt, expectedRevision: record.revision, patch: identified(record, change(record)) });
  });
  patch(() => ({
    phase: "swapped", ...options.record,
    probation: { homeId: HOME_ID, buildSha: BUILD, previous: OLD, configBefore: "readable", configDigest: CONFIG_DIGEST, parent: null, ...options.probation },
  }));

  let wall = 1_700_000_000_000, monotonic = 0;
  const world: World = {
    seconds: () => monotonic / 1000, presence: running(), change: () => {}, gone: new Set(), leaseHeld: false, leaseBusy: false, script: () => {},
    record: read, patch,
    sleepMachine(seconds, { monotonicRuns } = { monotonicRuns: false }) {
      wall += seconds * 1000;
      if (monotonicRuns) monotonic += seconds * 1000;
    },
  };
  const delay = async (ms: number) => { wall += ms; monotonic += ms; await world.script(monotonic / 1000); };
  const failures: Array<{ reasons: string[]; leaseHeld: boolean; at: number }> = [];
  const controller = new AbortController();
  const request: ProbationRequest = { schema: 1, attempt: ATTEMPT, home, installRoot, scopeRoot, startExpected: true, ...options.request };
  const run = (extra: Partial<Parameters<typeof runBootProbation>[0]> = {}) => runBootProbation({
    request, signal: controller.signal,
    journal: createJournalAdapter(module, { home, scopeRoot, delay }),
    clock: createAwakeClock({
      wall: () => wall, monotonic: () => monotonic,
      delay,
    }),
    presence: () => world.presence,
    sample: async presence => healthySample(presence, parts => {
      if (presence.kind !== "running") Object.assign(parts, { attested: false, hasToken: false, health: null, management: null, selfCheck: null, ready: null });
      else world.change(parts);
    }),
    controller: { pid: 400, startTime: "controller", ownerScope: SCOPE },
    holder: { ownScope: SCOPE, kill: pid => { if (world.gone.has(pid)) throw Object.assign(new Error("gone"), { code: "ESRCH" }); } },
    acquireLease: () => {
      if (world.leaseBusy) throw Object.assign(new Error("busy"), { code: "OWNERSHIP_MUTATION_LEASE_BUSY" });
      world.leaseHeld = true;
      return { token: "t", release() { world.leaseHeld = false; } };
    },
    onFailed: ({ reasons }) => { failures.push({ reasons, leaseHeld: world.leaseHeld, at: monotonic / 1000 }); },
    ...extra,
  });
  return { ...dirs, world, run, request, failures, module, limits: PROBATION_LIMITS, abort: () => controller.abort() };
}
