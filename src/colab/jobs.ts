/**
 * Jobs: code that runs on a runtime, or the start of one, apart from the request that asked for it.
 *
 * An agent waits a while, gets "in_progress" and asks again, so no client time limit ends the work.
 * The code goes on when an agent stops asking. Only `cancel`, the job's own time limit and the end
 * of the runtime stop it. One execution ID is used until Google sent the result and never again.
 */
import { createHash, randomUUID } from "node:crypto";
import type { ColabClock } from "./clock";
import { ColabRequestError, describeColabError, type ColabFailure } from "./errors";
import { ColabApiError } from "./google-api";
import { ColabCallCutError, ColabInterruptedError, deleteColabSession, executeColabCode, listColabSessionIds, type ColabExecution } from "./google-mcp";
import { boundedOutput, type JobOutput } from "./output";
import { DEFAULT_IDLE_MINUTES, fits, type ColabRuntimes, type ColabSession, type HardwareWish, type OwnRuntime, type RuntimeView } from "./runtimes";

const MINUTE_MS = 60_000;
const MAX_JOBS = 64;
const KEEP_FINISHED_MS = 30 * MINUTE_MS;
const FIRST_PAUSE_MS = 2_000;
/** Google takes a few runs per minute, and every repetition counts as one. */
const FIRST_QUOTA_PAUSE_MS = 5_000;
const LONGEST_PAUSE_MS = 60_000;
/** A refusal comes at once, so Google has taken a call that is still open after this. */
const TAKEN_CALL_MS = 3_000;
/** A call that stayed open this long was attached to the code, so the connection works. */
const WORKING_CALL_MS = 30_000;
/** Google said that the code did not run because of its request limit. */
const REFUSED_GIVE_UP_MS = 10 * MINUTE_MS;
/** The code may run on while Google cannot be reached. */
const CUT_OFF_GIVE_UP_MS = 30 * MINUTE_MS;

export interface JobView extends Partial<JobOutput> {
  jobId: string;
  kind: "run" | "start";
  /** The ID its client sent, by which that client knows its own jobs. Null when it sent none. */
  client: string | null;
  /** Code that raised an error is "done": `executionError` says so. */
  status: "in_progress" | "done" | "failed" | "cancelled";
  phase?: JobPhase;
  elapsedMs: number;
  runtime: RuntimeView | null;
  session?: string;
  failure?: ColabFailure;
  /** Set when `releaseAfter` was asked for: whether Google confirmed that the runtime is gone. */
  releasedRuntime?: boolean;
}

/** "waiting_for_quota": Google takes no more runs in this minute, and the code has not started. */
export type JobPhase = "starting_runtime" | "waiting_for_session" | "waiting_for_quota" | "running" | "reattaching";
type JobOutcome = Pick<JobView, "status" | "failure" | "releasedRuntime"> & Partial<JobOutput>;

export interface Job {
  readonly id: string;
  readonly kind: JobView["kind"];
  readonly client: string | null;
  readonly startedAt: number;
  readonly runtime: OwnRuntime;
  readonly session?: string;
  phase: JobPhase;
  /** Aborts when the code has to stop: "cancelled" by the agent, or the error of a limit. */
  readonly end: AbortController;
  outcome?: JobOutcome;
  finishedAt?: number;
  settled: Promise<void>;
}

export interface StartRequest extends HardwareWish {
  client: string | null;
  idleMinutes: number;
}

export interface RunRequest extends HardwareWish {
  code: string;
  /** One coding client. It gets a session of its own unless it names one. */
  client: string;
  runtime?: string;
  session?: string;
  idleMinutes?: number;
  releaseAfter: boolean;
  jobMinutes?: number;
}

const CANCELLED = "cancelled";

/** Two agents never share variables by accident, because each client has its own session name. */
export function sessionOfClient(client: string): string {
  return `agent-${createHash("sha256").update(client).digest("hex").slice(0, 16)}`;
}

export class ColabJobs {
  readonly #jobs = new Map<string, Job>();

  constructor(readonly runtimes: ColabRuntimes, readonly clock: ColabClock) {}

  // --- Public surface ----------------------------------------------------------------------------

  /** Start a runtime. Refusals that need no answer from Google's side throw here. */
  async start(request: StartRequest): Promise<Job> {
    this.#makeRoom();
    const runtime = await this.runtimes.start(request, request.idleMinutes, request.client);
    return this.#add("start", runtime, request.client, undefined, job => this.#untilReady(job).then(() => ({ status: "done" })), false);
  }

  async run(request: RunRequest): Promise<Job> {
    this.#makeRoom();
    const { client, idleMinutes, releaseAfter } = request;
    const session = request.session ?? sessionOfClient(client);
    const named = request.runtime === undefined ? undefined : this.#named(request.runtime, request);
    // Both end the runtime earlier than whoever else keeps files on it expects.
    const picked = named ?? this.runtimes.pick(request, { client, session, alone: releaseAfter || idleMinutes !== undefined });
    const runtime = picked ?? await this.runtimes.start(request, idleMinutes ?? DEFAULT_IDLE_MINUTES, client);
    this.runtimes.noteUse(runtime, client, "ran");
    if (idleMinutes !== undefined) runtime.idleMinutes = named ? idleMinutes : Math.max(idleMinutes, runtime.idleMinutes);
    // A fresh runtime has no session yet, and a name derived from a random client ID belongs to nobody else.
    const check = picked !== undefined && request.session !== undefined;
    return this.#add("run", runtime, client, session, async job => {
      await this.#untilReady(job);
      const execution = await this.#inTurn(job, session, check, () => this.#execute(job, session, request.code, request.jobMinutes));
      return { status: "done", ...boundedOutput(execution) };
    }, releaseAfter);
  }

  get(id: string): Job {
    this.#prune();
    const job = this.#jobs.get(id);
    if (!job) throw new ColabRequestError("job_not_found");
    return job;
  }

  /** Wait until the job is over, `waitMs` have passed or the caller has gone. The job does not notice. */
  async wait(job: Job, waitMs: number, caller?: AbortSignal): Promise<void> {
    if (job.outcome || waitMs <= 0) return;
    const over = new AbortController();
    const signal = caller ? AbortSignal.any([caller, over.signal]) : over.signal;
    await Promise.race([job.settled, this.clock.sleep(waitMs, signal)]);
    over.abort();
  }

  /** Stop the code of a job, or the start of a runtime. A finished job stays as it is. */
  cancel(job: Job): void {
    if (!job.outcome) job.end.abort(CANCELLED);
  }

  /** The jobs of an account, or all of them while signed out. Any other job is still found by its ID. */
  views(account: string | null): JobView[] {
    this.#prune();
    return [...this.#jobs.values()].filter(job => account === null || job.runtime.account === account).map(job => this.view(job, false));
  }

  view(job: Job, withOutput = true): JobView {
    const { outcome } = job;
    const output = outcome && !withOutput ? { status: outcome.status, failure: outcome.failure, releasedRuntime: outcome.releasedRuntime } : outcome;
    return {
      jobId: job.id,
      kind: job.kind,
      client: job.client,
      status: "in_progress",
      ...(outcome ? {} : { phase: job.phase }),
      elapsedMs: Math.max(0, (job.finishedAt ?? this.clock.now()) - job.startedAt),
      runtime: this.runtimes.view(job.runtime),
      ...(job.session ? { session: job.session } : {}),
      ...output,
    };
  }

  // --- Life of a job -----------------------------------------------------------------------------

  #prune(): void {
    const now = this.clock.now();
    for (const [id, job] of this.#jobs) if (job.finishedAt !== undefined && now - job.finishedAt >= KEEP_FINISHED_MS) this.#jobs.delete(id);
  }

  /** Forget the oldest finished job when there are too many. Running ones are never forgotten. */
  #makeRoom(): void {
    this.#prune();
    if (this.#jobs.size < MAX_JOBS) return;
    const finished = [...this.#jobs.values()].filter(job => job.finishedAt !== undefined).sort((a, b) => a.finishedAt! - b.finishedAt!)[0];
    if (!finished) throw new ColabRequestError("limit_reached", `${MAX_JOBS} Colab jobs are running, which is the most OpenCodex follows at once. Wait for one or cancel it.`);
    this.#jobs.delete(finished.id);
  }

  #named(id: string, wish: HardwareWish): OwnRuntime {
    const runtime = this.runtimes.find(id);
    if (!fits(runtime.hardware, wish)) {
      throw new ColabRequestError("invalid_body", "The named runtime has other hardware. Leave out accelerator and high_memory to use it, or leave out runtime to get one with this hardware.");
    }
    return runtime;
  }

  /** `work` gets the result. Releasing the runtime belongs to the job, so a finished one says whether that worked. */
  #add(kind: Job["kind"], runtime: OwnRuntime, client: string | null, session: string | undefined, work: (job: Job) => Promise<JobOutcome>, releaseAfter: boolean): Job {
    const job: Job = {
      id: randomUUID(), kind, runtime, client, session, startedAt: this.clock.now(),
      phase: runtime.state === "starting" ? "starting_runtime" : "running", end: new AbortController(), settled: Promise.resolve(),
    };
    runtime.jobs.set(job.id, kind);
    this.#jobs.set(job.id, job);
    job.settled = (async () => {
      const outcome = await work(job).catch((error: unknown) => this.#failed(job, error));
      const released = await this.runtimes.jobEnded(runtime, job.id, releaseAfter);
      job.finishedAt = this.clock.now();
      job.outcome = { ...outcome, ...(releaseAfter ? { releasedRuntime: released } : {}) };
    })();
    return job;
  }

  #failed(job: Job, error: unknown): JobOutcome {
    if (error === CANCELLED) return { status: "cancelled" };
    const status = error instanceof StillRunningError && job.end.signal.reason === CANCELLED ? "cancelled" : "failed";
    const known = describeColabError(error);
    if (!known) console.error(`[colab] Job ${job.id} failed: ${error instanceof Error ? error.name : typeof error}`);
    const failure = known?.failure ?? { code: "unexpected_response", message: "OpenCodex could not finish the job because of an error of its own." };
    return { status, failure };
  }

  /** Wait for a runtime that is starting. */
  async #untilReady({ runtime, end: { signal } }: Job): Promise<void> {
    const waiting = new AbortController();
    await Promise.race([runtime.ready, new Promise<never>((_resolve, reject) => {
      if (signal.aborted) reject(signal.reason);
      signal.addEventListener("abort", () => reject(signal.reason), { signal: waiting.signal });
    })]).finally(() => waiting.abort());
  }

  /** Google runs the calls of a session one by one. Waiting here instead lets a cancel stop only its own code. */
  async #inTurn<T>(job: Job, name: string, check: boolean, work: () => Promise<T>): Promise<T> {
    const { runtime } = job;
    if (check && !runtime.sessions.has(name)) await this.#assertNotForeign(runtime, name);
    const session: ColabSession = runtime.sessions.get(name) ?? { tail: Promise.resolve(), waiting: 0 };
    runtime.sessions.set(name, session);
    const before = session.tail;
    let leave = (): void => {};
    session.tail = new Promise<void>(resolve => { leave = resolve; });
    // Whoever comes next waits for both this call and the ones before it.
    const own = session.tail;
    session.tail = before.then(() => own);
    job.phase = session.waiting > 0 ? "waiting_for_session" : "running";
    session.waiting += 1;
    const stop = AbortSignal.any([job.end.signal, runtime.gone.signal]);
    const waiting = new AbortController();
    try {
      await Promise.race([before, new Promise<void>(resolve => {
        if (stop.aborted) resolve();
        stop.addEventListener("abort", () => resolve(), { signal: waiting.signal });
      })]);
      this.#assertWanted(job);
      return await work();
    } finally {
      waiting.abort();
      session.waiting -= 1;
      leave();
    }
  }

  /** A session OpenCodex did not open belongs to the user's own notebook, and running code there would change it. */
  async #assertNotForeign(runtime: OwnRuntime, name: string): Promise<void> {
    const open = await listColabSessionIds(runtime.id, { account: runtime.account, clock: this.clock, abandon: runtime.gone.signal });
    // Another job may have opened it since.
    if (open.includes(name) && !runtime.sessions.has(name)) throw new ColabRequestError("invalid_body", "This session name is taken by a session that OpenCodex did not open. Choose another one.");
  }

  #assertWanted({ runtime, end }: Job): void {
    if (runtime.gone.signal.aborted) throw runtime.gone.signal.reason;
    if (end.signal.aborted) throw end.signal.reason;
  }

  // --- Execution ---------------------------------------------------------------------------------

  async #execute(job: Job, sessionId: string, code: string, minutes: number | undefined): Promise<ColabExecution> {
    const over = new AbortController();
    if (minutes !== undefined) {
      void this.clock.sleep(minutes * MINUTE_MS, over.signal, true).then(() => {
        if (!over.signal.aborted) job.end.abort(new ColabRequestError("limit_reached", `The job reached its own limit of ${minutes} minutes and was stopped.`));
      });
    }
    try {
      return await this.#executeUntilAnswered(job, sessionId, code);
    } finally {
      over.abort();
    }
  }

  /** Send the same execution until Google answers it. Every way out of this loop ends the execution ID. */
  async #executeUntilAnswered(job: Job, sessionId: string, code: string): Promise<ColabExecution> {
    const { runtime, end } = job;
    const execution = { session: `runtimes/${runtime.id}/sessions/${sessionId}`, executionId: randomUUID(), code };
    const stop = AbortSignal.any([end.signal, runtime.gone.signal]);
    /** Google may have started the code. */
    let started = false;
    let pause = FIRST_PAUSE_MS;
    let failingSince: number | undefined;
    for (;;) {
      const sentAt = this.clock.now();
      let sent = false;
      const over = new AbortController();
      const onSend = (): void => {
        sent = true;
        void this.clock.sleep(TAKEN_CALL_MS, over.signal, true).then(() => { if (!over.signal.aborted) job.phase = "running"; });
      };
      try {
        return await executeColabCode(execution, { account: runtime.account, clock: this.clock, interrupt: end.signal, abandon: runtime.gone.signal, onSend });
      } catch (error) {
        if (runtime.gone.signal.aborted) throw runtime.gone.signal.reason;
        if (error instanceof ColabInterruptedError) {
          if ((sent || started) && !(sent && error.told)) await this.#closeSession(job, sessionId);
          throw end.signal.reason;
        }
        const verdict = await this.#verdictOn(runtime, error, sent || started);
        started ||= sent && verdict === "cut";
        const now = this.clock.now();
        const lasted = now - sentAt;
        const attached = verdict === "cut" && lasted >= WORKING_CALL_MS;
        failingSince = attached ? undefined : failingSince ?? sentAt;
        if (failingSince !== undefined && now - failingSince >= (started ? CUT_OFF_GIVE_UP_MS : REFUSED_GIVE_UP_MS)) {
          if (verdict === "refused" && !started) {
            throw new ColabApiError("quota", { message: "Google allows only a few runs per minute, and for 10 minutes there was no room for this one. The code did not run. Try again later, with several steps in one run." });
          }
          if (!started) throw error instanceof ColabApiError ? error : new ColabApiError("unreachable");
          throw new ColabApiError("unreachable", { message: "Google could not be reached for 30 minutes, so OpenCodex stopped waiting. The code may still be running in its session." });
        }
        pause = attached ? 0 : Math.max(verdict === "refused" ? FIRST_QUOTA_PAUSE_MS : FIRST_PAUSE_MS, pause);
        // Google ends every call after 5 to 10 minutes. That is no trouble worth telling.
        if (!attached) job.phase = verdict === "refused" && !started ? "waiting_for_quota" : "reattaching";
      } finally {
        over.abort();
      }
      if (pause > 0) await this.clock.sleep(pause, stop);
      pause = Math.min(pause * 2, LONGEST_PAUSE_MS);
      if (stop.aborted) {
        if (started && !runtime.gone.signal.aborted) await this.#closeSession(job, sessionId);
        this.#assertWanted(job);
      }
    }
  }

  /** "cut": the same call finds the code again. "refused": it did not run and may later. Anything else is final and thrown. */
  async #verdictOn(runtime: OwnRuntime, error: unknown, sent: boolean): Promise<"cut" | "refused"> {
    if (error instanceof ColabCallCutError) {
      if (!error.answerStarted) return "cut";
      throw new ColabRequestError("answer_lost");
    }
    if (!(error instanceof ColabApiError)) throw error;
    if (error.code === "unreachable" || error.status === "DEADLINE_EXCEEDED" || error.status === "UNAVAILABLE") return "cut";
    if (error.code === "quota") return "refused";
    // Repeating it would run the code from its start.
    if (error.status === "ABORTED") throw new ColabRequestError("session_lost");
    if (error.status === "NOT_FOUND" && await this.runtimes.confirmGone(runtime)) throw runtime.gone.signal.reason;
    // The usual advice to try again would run the code a second time.
    if (sent && (error.code === "unavailable" || error.code === "unexpected_response")) {
      throw new ColabApiError(error.code, { status: error.status, message: "Google reported an error for this code and did not say how far it came. OpenCodex did not send it again. Check what it left behind before you repeat it." });
    }
    throw error;
  }

  /** The only sure way to stop code while no call is open. The variables of the session go with it. */
  async #closeSession(job: Job, sessionId: string): Promise<void> {
    const { runtime } = job;
    try {
      await deleteColabSession(`runtimes/${runtime.id}/sessions/${sessionId}`, { account: runtime.account, clock: this.clock, abandon: runtime.gone.signal });
      // A job that waits for its turn opens it again.
      if (runtime.sessions.get(sessionId)?.waiting === 1) runtime.sessions.delete(sessionId);
    } catch (error) {
      throw error instanceof ColabApiError ? new StillRunningError() : error;
    }
  }
}

class StillRunningError extends ColabApiError {
  constructor() {
    super("unreachable", { message: "Google could not be told to stop the code, so it may still be running. Stop the runtime to end it for certain." });
  }
}
