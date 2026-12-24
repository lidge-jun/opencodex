/**
 * Jobs: code that runs on a runtime, or the start of one, apart from the request that asked for it.
 *
 * An agent waits a while, gets "in_progress" and asks again, so no client time limit ends the work.
 * The code goes on when an agent stops asking. Only `cancel`, the job's own time limit and the end
 * of the runtime stop it. A cancel is answered soon. When the runtime has not confirmed the end of
 * the code by then, that is pursued without the job, and the next code of the session waits for it.
 */
import { createHash, randomUUID } from "node:crypto";
import type { ColabClock } from "./clock";
import { ColabRequestError, describeColabError, type ColabFailure } from "./errors";
import type { ColabKernels } from "./kernel";
import { OutputCollector, type JobOutput } from "./output";
import { DEFAULT_IDLE_MINUTES, fits, type ColabRuntimes, type ColabSession, type HardwareWish, type OwnRuntime, type ReleaseWish, type RuntimeView } from "./runtimes";

const MINUTE_MS = 60_000;
const MAX_JOBS = 64;
const KEEP_FINISHED_MS = 30 * MINUTE_MS;
/** So long an agent that cancels waits for the end of the code. */
const CANCEL_ANSWER_MS = 15_000;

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
  /** The runtime was not given back although `releaseAfter` was asked for, because another client has used it meanwhile. */
  keptRuntime?: true;
}

export type JobPhase = "starting_runtime" | "waiting_for_session" | "running" | "reattaching";
type JobOutcome = Pick<JobView, "status" | "failure" | "releasedRuntime" | "keptRuntime"> & Partial<JobOutput>;

export interface Job {
  readonly id: string;
  readonly kind: JobView["kind"];
  readonly client: string | null;
  readonly startedAt: number;
  readonly runtime: OwnRuntime;
  readonly session?: string;
  phase: JobPhase;
  /** Aborts when the agent cancels. */
  readonly cancelled: AbortController;
  /** What its code has printed so far. It is part of the answer however the job ends. */
  readonly output: OutputCollector;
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

  constructor(readonly runtimes: ColabRuntimes, readonly kernels: ColabKernels, readonly clock: ColabClock) {}

  // --- Public surface ----------------------------------------------------------------------------

  /** Start a runtime. Refusals that need no answer from Google's side throw here. */
  async start(request: StartRequest): Promise<Job> {
    this.#makeRoom();
    const runtime = await this.runtimes.start(request, request.idleMinutes, request.client);
    return this.#add("start", runtime, request.client, undefined, job => this.#untilReady(job).then(() => ({ status: "done" })));
  }

  async run(request: RunRequest): Promise<Job> {
    this.#makeRoom();
    const { client, idleMinutes, releaseAfter } = request;
    const session = request.session ?? sessionOfClient(client);
    const named = request.runtime === undefined ? undefined : this.#named(request.runtime, request);
    // Ending a runtime takes away what others keep on it.
    const runtime = named ?? this.runtimes.pick(request, { client, session, alone: releaseAfter })
      ?? await this.runtimes.start(request, idleMinutes ?? DEFAULT_IDLE_MINUTES, client);
    this.runtimes.noteUse(runtime, client, "ran");
    // Whoever else keeps files on it may count on the time it has now.
    if (idleMinutes !== undefined) runtime.idleMinutes = named || this.runtimes.usedOnlyBy(runtime, client) ? idleMinutes : Math.max(idleMinutes, runtime.idleMinutes);
    return this.#add("run", runtime, client, session, async job => {
      await this.#untilReady(job);
      const ended = this.#inTurn(job, session, () => this.#execute(job, session, request.code, request.jobMinutes));
      return Promise.race([ended, this.#unconfirmed(job)]);
    }, releaseAfter ? named ? "always" : { whileOnlyUsedBy: client } : undefined);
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
    if (!job.outcome) job.cancelled.abort(CANCELLED);
  }

  /** The jobs of an account, or all of them while signed out. Any other job is still found by its ID. */
  views(account: string | null): JobView[] {
    this.#prune();
    return [...this.#jobs.values()].filter(job => account === null || job.runtime.account === account).map(job => this.view(job, false));
  }

  view(job: Job, withOutput = true): JobView {
    const { outcome } = job;
    const output = outcome && !withOutput ? { status: outcome.status, failure: outcome.failure, releasedRuntime: outcome.releasedRuntime, keptRuntime: outcome.keptRuntime } : outcome;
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
  #add(kind: Job["kind"], runtime: OwnRuntime, client: string | null, session: string | undefined, work: (job: Job) => Promise<JobOutcome>, wish?: ReleaseWish): Job {
    const job: Job = {
      id: randomUUID(), kind, runtime, client, session, startedAt: this.clock.now(),
      phase: runtime.state === "starting" ? "starting_runtime" : "running",
      cancelled: new AbortController(), output: new OutputCollector(), settled: Promise.resolve(),
    };
    runtime.jobs.set(job.id, kind);
    this.#jobs.set(job.id, job);
    job.settled = (async () => {
      const outcome = await work(job).catch((error: unknown) => this.#failed(job, error));
      const output = kind === "run" ? job.output.read() : {};
      const released = await this.runtimes.jobEnded(runtime, job.id, wish);
      const kept = wish !== undefined && !released && runtime.releaseWish === undefined;
      job.finishedAt = this.clock.now();
      job.outcome = { ...outcome, ...output, ...(wish ? { releasedRuntime: released } : {}), ...(kept ? { keptRuntime: true } : {}) };
    })();
    return job;
  }

  #failed(job: Job, error: unknown): JobOutcome {
    if (error === CANCELLED) return { status: "cancelled" };
    const known = describeColabError(error);
    if (!known) console.error(`[colab] Job ${job.id} failed: ${error instanceof Error ? error.name : typeof error}`);
    const failure = known?.failure ?? { code: "unexpected_response", message: "OpenCodex could not finish the job because of an error of its own." };
    return { status: "failed", failure };
  }

  /** Wait for a runtime that is starting. */
  async #untilReady({ runtime, cancelled: { signal } }: Job): Promise<void> {
    const waiting = new AbortController();
    await Promise.race([runtime.ready, new Promise<never>((_resolve, reject) => {
      if (signal.aborted) reject(signal.reason);
      signal.addEventListener("abort", () => reject(signal.reason), { signal: waiting.signal });
    })]).finally(() => waiting.abort());
  }

  /** A session does one thing after the other: `work` has its turn until it settles. Waiting here instead lets a cancel stop only its own code. */
  async #inTurn<T>(job: Job, name: string, work: () => Promise<T>): Promise<T> {
    const { runtime } = job;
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
    const stop = AbortSignal.any([job.cancelled.signal, runtime.gone.signal]);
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

  #assertWanted({ runtime, cancelled }: Job): void {
    if (runtime.gone.signal.aborted) throw runtime.gone.signal.reason;
    if (cancelled.signal.aborted) throw cancelled.signal.reason;
  }

  /** Settles when the code has really ended, which can be long after it was told to. */
  async #execute(job: Job, session: string, code: string, minutes: number | undefined): Promise<JobOutcome> {
    const limit = new AbortController();
    const stop = AbortSignal.any([job.cancelled.signal, limit.signal]);
    let timer = new AbortController();
    try {
      const end = await this.kernels.run({
        runtime: job.runtime, session, code, output: job.output, stop,
        onConnection: there => { job.phase = there ? "running" : "reattaching"; },
        onSent: () => {
          timer.abort();
          const { signal } = timer = new AbortController();
          if (minutes !== undefined) void this.clock.sleep(minutes * MINUTE_MS, signal, true).then(() => { if (!signal.aborted) limit.abort(); });
        },
      });
      if (end === "itself") return { status: "done" };
      const lost = end === "killed" ? "The code did not react to the interruption, so its Python process was ended. The variables of its session are gone, the files are still there." : "";
      if (stop.reason === CANCELLED) return { status: "cancelled", ...(lost ? { failure: { code: "session_ended", message: lost } } : {}) };
      return { status: "failed", failure: { code: "limit_reached", message: `The job reached its own limit of ${minutes} minutes and was stopped. ${lost}`.trimEnd() } };
    } finally {
      timer.abort();
    }
  }

  /** The answer to a cancel when the end of the code is not known in time. */
  async #unconfirmed({ cancelled: { signal } }: Job): Promise<JobOutcome> {
    if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    await this.clock.sleep(CANCEL_ANSWER_MS, undefined, true);
    return { status: "cancelled", failure: { code: "still_running", message: "The runtime has not confirmed that the code ended, so it may still be running. OpenCodex goes on stopping it, and the next code of this session waits for that. If the code ignores it, its Python process is ended and the variables are gone. To end it for certain, stop the runtime." } };
  }
}
