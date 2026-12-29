import type { InstallIdentity } from "./lkg.mjs";
import type { ProcessHolderIo } from "../lib/process-holder.mjs";
import type { ProbationNotes, ProbationPresence, ProbationSample } from "./boot-probation-probe.mjs";

export interface ProbationLimits {
  windowMs: number; pollMs: number; watchMs: number; startupMs: number; unhealthyMs: number; pauseMs: number;
  totalMs: number; sleepSlackMs: number; parentMs: number; leaseMs: number; startFailures: number; handoverMs: number;
}
export declare const PROBATION_LIMITS: Readonly<ProbationLimits>;

export interface ProbationProcess { pid: number; startId?: string | null; ownerScope?: unknown }
export interface ProbationExpectation {
  version: string;
  buildSha: string;
  homeId: string;
  previous: ProbationProcess | null;
  parent?: ProbationProcess | null;
  /** "present": it could be parsed, but nobody said that the version before used it. */
  configBefore?: "readable" | "present" | "absent" | "unreadable";
  /** SHA-256 of the config file that the version before called usable. */
  configDigest?: string;
  /** Whether the version before the update had written state-manifest.json. */
  manifestBefore?: "present" | "absent";
  /** The ids that "state.unproven" of the self-check named before the update. They only warn. */
  stateUnprovenBefore?: string[];
  stateUnreadableBefore?: string[];
  readyBefore?: boolean;
}
export type BootCheckName = "home" | "process" | "health" | "config" | "state" | "management" | "self-check" | "sustained";
export declare const BOOT_CHECKS: readonly BootCheckName[];
/** One check. "ok" is null when it could not be proven either way. Anything but true has a reason. */
export interface BootCheckResult { name: BootCheckName; ok: boolean | null; reason?: string }
/** What a watch leaves in the journal. "checks" always holds all eight, in the order of BOOT_CHECKS. */
interface ProbationReport { reasons: string[]; warnings: string[]; checks: BootCheckResult[]; at: string }
/** "probation.verdict": the only field that may lead to a commit or a rollback. */
export interface ProbationVerdict extends ProbationReport { result: "confirmed" | "failed" }
/** "probation.lastWatch": how a watch without a verdict ended. For diagnosis alone. */
export interface ProbationLastWatch extends ProbationReport { outcome: "suspended" | "inconclusive" | "blocked" }
export interface ProbationEvaluation {
  result: "healthy" | "unhealthy" | "unjudgeable";
  reasons: string[];
  checks: BootCheckResult[];
  warnings: string[];
}
export declare function evaluateProbation(sample: ProbationSample, expected: ProbationExpectation): ProbationEvaluation;

export interface AwakeClock {
  awake(): number;
  wall(): number;
  pause(ms: number): Promise<void>;
  run<T>(work: () => T | Promise<T>): Promise<T>;
  sleptUntilNow(): boolean;
  takeSlept(): boolean;
}
export declare function createAwakeClock(io?: {
  wall?: () => number; monotonic?: () => number; delay?: (ms: number) => Promise<void>; slackMs?: number;
  /** Calls "tick" at this interval and returns how to stop it. */
  every?: (ms: number, tick: () => void) => () => void;
}): AwakeClock;

export interface ProbationExit {
  pid: number; startId?: string | null; kind: "stop" | "restart" | "signal" | "error" | "unknown";
  /** When it was recorded. Without it, two equal exits are told apart only when a look sees the record cleared in between. */
  at?: string;
  counted?: boolean;
  /** Which spawned proxy it was (ProbationRecord.spawned). */
  id?: string; start?: string | null; order?: number;
}
/** The "probation" field of the activation journal. All of it is optional there, and then less can be proven. */
export interface ProbationRecord {
  homeId?: string;
  buildSha?: string;
  previous?: ProbationProcess;
  parent?: ProbationProcess;
  configBefore?: ProbationExpectation["configBefore"];
  configDigest?: string;
  manifestBefore?: ProbationExpectation["manifestBefore"];
  stateUnprovenBefore?: string[];
  stateUnreadableBefore?: string[];
  /** The Node that ran the updater, for a controller that the proxy has to start. */
  runtime?: string;
  lastExit?: ProbationExit;
  /** The process that said it is shutting down. However it ends, that is the end of a stop. */
  leaving?: ProbationProcess & { bootId?: string | null };
  /** The last proxy that a launcher spawned. "start" is the last start then, and "order" tells apart those of one start. */
  spawned?: ProbationProcess & { id: string; start: string | null; order: number };
  /** How many crashes counted. The journal's own "startFailures" counts the starts that the selector of a service saw. */
  crashes?: number;
  /** The spawned proxies whose exit counted, or never will. */
  countedExits?: string[];
  verdict?: ProbationVerdict;
  lastWatch?: ProbationLastWatch;
}
export type ProbationDecision = "watch" | "confirmed" | "failed" | "suspended" | "inconclusive";
export declare function createProbationWindow(options?: { limits?: ProbationLimits; startExpected?: boolean; previous?: ProbationProcess | null }):
  (input: {
    awake: number; slept?: boolean; presence: ProbationPresence; evaluation?: Pick<ProbationEvaluation, "result" | "reasons"> | null;
    currentBootId?: string | null; lastExit?: ProbationExit | null; startFailures?: number;
    /** The answers came from the process that holds the secret of the runtime record. */
    attested?: boolean;
    /** The process said that it is shutting down. */
    stopping?: boolean;
    /** Names the proxy that a launcher spawned, while it lives. */
    startUnderWay?: string | null;
    /** The process that the journal says was shutting down. */
    recordedLeaving?: ProbationRecord["leaving"] | null;
  }) => { decision: ProbationDecision; reasons?: string[]; healthyMs?: number; countExit: boolean; excuseExit: boolean };

export interface ProbationJournal {
  read(): { status: string; value?: any };
  /** "beforeWrite" runs under the journal lock and refuses the write by throwing. */
  transition(expected: { attempt: string; revision: number }, patch: Record<string, unknown>, beforeWrite?: () => void): Promise<any>;
}
export declare function createJournalAdapter(module: any, options: {
  home: string; scopeRoot: string; waitMs?: number; delay?: (ms: number) => Promise<void>;
}): ProbationJournal;

export interface ProbationRequest {
  schema: 1;
  attempt: string;
  home: string;
  installRoot: string;
  scopeRoot: string;
  /** The caller is starting the new version itself, so its absence means something. */
  startExpected?: boolean;
}
export declare function parseProbationRequest(value: unknown): ProbationRequest;

export interface ProbationResult { outcome: string; reasons?: string[]; warnings?: string[]; by?: "parent" | "lease"; code?: string }
export interface ProbationLease { readonly token: string; release(): void }
export declare function runBootProbation(options: {
  request: ProbationRequest;
  journal: ProbationJournal;
  /** Runs once, after the recorded parent has ended and while "lease" is held. */
  onFailed?: (failure: { record: any; reasons: string[]; lease: ProbationLease }) => void | Promise<void>;
  onConfirmed?: (success: { record: any; warnings: string[] }) => void | Promise<void>;
  signal?: { readonly aborted: boolean };
  limits?: ProbationLimits;
  clock?: AwakeClock;
  holder?: ProcessHolderIo;
  presence?: () => ProbationPresence;
  /** What the launchers left beside the journal. */
  notes?: () => ProbationNotes;
  sample?: (presence: ProbationPresence) => Promise<ProbationSample>;
  inspect?: (root: string) => InstallIdentity | undefined;
  controller?: { pid: number; startTime?: string; ownerScope?: unknown };
  acquireLease?: () => ProbationLease;
}): Promise<ProbationResult>;
