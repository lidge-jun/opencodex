/** What the Google Colab tools tell an agent: the proxy's answers, field by field, without account data. */
import type { ColabRuntimeSpec } from "./google-api";
import type { JobPhase, JobView } from "./jobs";
import type { RuntimeView } from "./runtimes";
import type { ColabStatus } from "./status";

export type ToolFields = Record<string, unknown>;

const COST = "CPU is cheapest. Stronger GPUs, TPUs and high memory use the plan's paid units faster, and an idle runtime still uses them. Stop what you no longer need.";

function runtimeFields(view: RuntimeView): ToolFields {
  return {
    runtime: view.id,
    accelerator: view.accelerator ?? view.variant,
    high_memory: view.highMemory,
    state: view.state,
    idle_minutes: view.idleMinutes,
    ...(view.idleReleaseAt ? { stops_when_idle_at: view.idleReleaseAt } : {}),
    running_jobs: view.runningJobs,
    ...(view.sessions.length > 0 ? { sessions: view.sessions } : {}),
  };
}

export function failureFields({ code, message, enableUrl }: { code: string; message: string; enableUrl?: string }): ToolFields {
  const link = agentEnableUrl(enableUrl);
  return { code, message, ...(link ? { enable_url: link, enable_note: "The user has to choose the right project on that page. ocx colab status shows the user a link that opens it there." } : {}) };
}

const CONSOLE_HOSTS: ReadonlySet<string> = new Set(["console.cloud.google.com", "console.developers.google.com"]);

/** Google's page that turns the API on, without the number of the user's project that comes with it. */
export function agentEnableUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || !URL.canParse(value)) return undefined;
  const { protocol, host, origin, pathname } = new URL(value);
  return protocol === "https:" && CONSOLE_HOSTS.has(host) ? origin + pathname : undefined;
}

/** The arguments `colab_run` and `colab_start_runtime` take for each kind of machine. */
function hardwareFields(specs: readonly ColabRuntimeSpec[]): ToolFields[] {
  const kinds = new Map<string, { accelerator: string; type: string; high_memory: Set<boolean> }>();
  for (const spec of specs) {
    if (!spec.eligible) continue;
    const accelerator = spec.accelerator ?? spec.variant;
    const kind = kinds.get(accelerator) ?? { accelerator, type: spec.variant, high_memory: new Set() };
    kind.high_memory.add(spec.highMemory);
    kinds.set(accelerator, kind);
  }
  return [...kinds.values()].map(kind => ({ ...kind, high_memory: kind.high_memory.size === 2 ? "optional" : kind.high_memory.has(true) ? "always" : "never" }));
}

/** Why no tool can work now, with what the user can do about it. */
function unavailable(status: ColabStatus): ToolFields | null {
  const answer = (code: string, message: string): ToolFields => ({ available: false, code, message });
  if (status.agentAccess === false) return answer("agent_access_off", "The user turned off Google Colab for agents. Only the user may turn it on again, with: ocx colab agents on");
  if (status.signIn.state === "signed_in" && status.agentAccess !== null) return null;
  if (status.problem) return { available: false, ...failureFields(status.problem) };
  if (status.client.source === "none") return answer("client_missing", "Google Colab is not set up. The user can see the steps with: ocx colab setup");
  return answer("signed_out", "The user is not signed in to Google Colab, or the sign-in expired. The user can sign in with: ocx login google-colab");
}

/** `client` is the ID that came with the request for the job. A proxy from before it was kept leaves it out. */
export type SentJob = JobView & { client?: string | null };

/** `client` is the ID of the asking process. Other jobs belong to other agents, or to an earlier process of this one. */
export function statusFields(status: ColabStatus, transfers: ToolFields[], client: string): ToolFields {
  const { runtimes, jobs, otherRuntimes, limits, plan, runtimeSpecs, problem } = status;
  const blocked = unavailable(status);
  if (blocked) return blocked;
  return {
    available: true,
    plan: plan ?? "unknown",
    ...(runtimeSpecs ? { hardware: hardwareFields(runtimeSpecs) } : {}),
    cost: COST,
    runtimes: runtimes.map(runtimeFields),
    jobs: [
      ...jobs.map((job: SentJob) => ({
        job_id: job.jobId, status: job.status, started_by: job.client === client ? "you" : "another agent, or this one before its restart", ...(job.phase ? { phase: job.phase } : {}), elapsed_ms: job.elapsedMs,
        ...(job.runtime ? { runtime: job.runtime.id } : {}), ...(job.session ? { session: job.session } : {}),
      })),
      ...transfers,
    ],
    ...(otherRuntimes ? { other_runtimes: otherRuntimes, other_runtimes_note: "Opened by the user or another program. They share the plan's limits and cannot be used or stopped here." } : {}),
    ...(limits.maxRuntimes || limits.maxRuntimeMinutes ? {
      limits_set_by_the_user: {
        ...(limits.maxRuntimes ? { runtimes: limits.maxRuntimes } : {}), ...(limits.maxRuntimeMinutes ? { minutes_per_runtime: limits.maxRuntimeMinutes } : {}),
      },
    } : {}),
    ...(problem ? { problem: failureFields(problem) } : {}),
  };
}

/** What a job that goes on is doing, where the name of the phase alone could mislead. */
const PHASES: Readonly<Partial<Record<JobPhase, string>>> = {
  starting_runtime: "The machine is still starting.",
  waiting_for_session: "Earlier code of the same session is still running, and this one follows it. Another session name runs beside it.",
  reattaching: "The connection to the runtime broke. That does not stop the code, and OpenCodex is connecting to it again. Do not send it again.",
};

/** The answer of a job that goes on. Changing arguments keep a client from seeing a repeated call. */
export function unfinishedFields(jobId: string, elapsedMs: number, more: ToolFields, phase = "It keeps running."): ToolFields {
  return {
    status: "in_progress",
    job_id: jobId,
    ...more,
    elapsed_ms: elapsedMs,
    next_call_arguments: { job_id: jobId, after_elapsed_ms: elapsedMs },
    instruction: `${phase} Call colab_job with next_call_arguments to wait for it, now or after other work.`,
  };
}

export function jobFields(job: JobView): ToolFields {
  // A cancellation or a wait can finish after the user withdraws access. A receipt is
  // not an empty result, and must never instruct the caller to repeat the request.
  if (job.outputWithheld) {
    return {
      status: job.status, job_id: job.jobId, elapsed_ms: job.elapsedMs, output_withheld: true,
      ...(job.failure && (job.failure.code === "still_running" || job.failure.code === "session_ended") ? failureFields(job.failure) : {}),
      ...(job.status === "failed" && job.failure?.code === "not_signed_in"
        ? { code: "not_signed_in", message: "The runtime stopped when the Google Colab sign-in ended." } : {}),
      note: "OpenCodex could not confirm permission to read the output. Do not run the code again. Ask the user to check the job in OpenCodex.",
    };
  }
  const output = {
    // First, because the job counts as done and a long output would hide it.
    ...(job.executionError ? { code_error: job.executionError } : {}),
    ...(job.stdout ? { stdout: job.stdout } : {}),
    ...(job.stderr ? { stderr: job.stderr } : {}),
    ...(job.result ? { result: job.result } : {}),
    ...(job.kind === "run" && job.status === "done" && !job.mayBeIncomplete && !job.stdout && !job.stderr && !job.result && !job.executionError ? { note: "The code ended without an error and printed nothing." } : {}),
    ...(job.mayBeIncomplete ? { incomplete_note: `The connection to the runtime broke while the code ran, so some of its output may be missing here, also an error at its end.${job.status === "done" ? " The code ran once and has ended." : ""} Look at the files it wrote if that matters.` } : {}),
    ...(job.shortened?.length ? {
      shortened: job.shortened.map(({ field, omittedBytes }) => ({ field, omitted_bytes: omittedBytes })),
      shortened_note: "For the whole text, write it to a file in the runtime and get that with colab_download.",
    } : {}),
  };
  const place = { ...(job.session ? { session: job.session } : {}), ...(job.runtime ? { runtime: runtimeFields(job.runtime) } : {}) };
  if (job.status === "in_progress") {
    const { phase, failure } = job;
    return unfinishedFields(job.jobId, job.elapsedMs, { ...(phase ? { phase } : {}), ...(failure ? failureFields(failure) : {}), ...output, ...place },
      failure ? "OpenCodex cannot reach the runtime until the user has put this right. The code may still be running, so do not send it again." : phase && PHASES[phase]);
  }
  return {
    status: job.status,
    job_id: job.jobId,
    ...(job.failure ? failureFields(job.failure) : {}),
    ...output,
    elapsed_ms: job.elapsedMs,
    ...place,
    ...(job.kind === "start" && job.status === "done" ? { next: "Your next colab_run uses this runtime. Name it there to be sure, and in uploads and downloads." } : {}),
    ...(job.releasedRuntime !== undefined ? { runtime_stopped: job.releasedRuntime } : {}),
    ...(job.keptRuntime ? { runtime_note: "Another agent has used this runtime since your code started, so it was not stopped. It stops when it is idle for its idle_minutes." }
      : job.releasedRuntime === false ? { runtime_note: "Another job still uses the runtime, or Google did not confirm the stop. OpenCodex stops it as soon as it can." } : {}),
  };
}
