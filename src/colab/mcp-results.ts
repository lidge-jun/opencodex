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

function failureFields({ code, message, enableUrl }: { code: string; message: string; enableUrl?: string }): ToolFields {
  return { code, message, ...(enableUrl ? { enable_url: enableUrl } : {}) };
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
  return [...kinds.values()].map(kind => ({ ...kind, high_memory: [...kind.high_memory].sort() }));
}

/** Why no tool can work now, with what the user can do about it. */
function unavailable(status: ColabStatus): ToolFields | null {
  const answer = (code: string, message: string): ToolFields => ({ available: false, code, message });
  if (status.agentAccess === false) return answer("agent_access_off", "The user turned off Google Colab for agents. The user can turn it on with: ocx colab agents on");
  if (status.signIn.state === "signed_in" && status.agentAccess !== null) return null;
  if (status.problem) return { available: false, ...failureFields(status.problem) };
  if (status.client.source === "none") return answer("client_missing", "Google Colab is not set up. The user can see the steps with: ocx colab setup");
  return answer("signed_out", "The user is not signed in to Google Colab, or the sign-in expired. The user can sign in with: ocx login google-colab");
}

export function statusFields(status: ColabStatus, transfers: ToolFields[]): ToolFields {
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
      ...jobs.map(job => ({
        job_id: job.jobId, status: job.status, ...(job.phase ? { phase: job.phase } : {}), elapsed_ms: job.elapsedMs,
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
  waiting_for_quota: "Google takes only a few runs per minute. This code has not started yet and starts as soon as Google takes it. Do not send it again.",
  reattaching: "The connection to Google broke, not the code. OpenCodex is connecting to it again. Do not send it again.",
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
  const output = {
    ...(job.stdout ? { stdout: job.stdout } : {}),
    ...(job.stderr ? { stderr: job.stderr } : {}),
    ...(job.result !== undefined ? { result: job.result } : {}),
    ...(job.executionError ? { code_error: job.executionError } : {}),
    ...(job.shortened?.length ? {
      shortened: job.shortened.map(({ field, omittedBytes }) => ({ field, omitted_bytes: omittedBytes })),
      shortened_note: "For the whole text, write it to a file in the runtime and get that with colab_download.",
    } : {}),
  };
  const place = { ...(job.session ? { session: job.session } : {}), ...(job.runtime ? { runtime: runtimeFields(job.runtime) } : {}) };
  if (job.status === "in_progress") {
    return unfinishedFields(job.jobId, job.elapsedMs, { ...(job.phase ? { phase: job.phase } : {}), ...output, ...place }, job.phase && PHASES[job.phase]);
  }
  return {
    status: job.status,
    job_id: job.jobId,
    ...(job.failure ? failureFields(job.failure) : {}),
    ...output,
    elapsed_ms: job.elapsedMs,
    ...place,
    ...(job.releasedRuntime !== undefined ? { runtime_stopped: job.releasedRuntime } : {}),
  };
}
