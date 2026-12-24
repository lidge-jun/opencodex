/** The one status projection shared by `GET /api/colab` and `ocx colab status`. No token, no secret. */
import { getLoginStatus } from "../oauth/index";
import { GOOGLE_COLAB_PROVIDER_ID } from "../providers/login-only";
import { describeColabError, type ColabFailure } from "./errors";
import { getColabPlan, listColabRuntimeIds, listColabRuntimeSpecs, type ColabPlan, type ColabRuntimeSpec } from "./google-api";
import type { JobView } from "./jobs";
import { readLedger } from "./ledger";
import type { RuntimeView } from "./runtimes";
import { colabService } from "./service";
import { readColabState, summarizeColabClient, type ColabClientSummary, type ColabLimits } from "./state";

export interface ColabStatus {
  client: ColabClientSummary;
  signIn: { state: "signed_out" | "signed_in" | "sign_in_again"; email: string | null };
  /** Null when `colab.json` could not be read. */
  agentAccess: boolean | null;
  limits: ColabLimits;
  /** Null while signed out, or when Google did not answer. */
  plan: ColabPlan | null;
  runtimeSpecs: ColabRuntimeSpec[] | null;
  /** Runtimes OpenCodex created. While signed out, those Google did not confirm to be gone. */
  runtimes: RuntimeView[];
  /** Jobs of the last 30 minutes, without their output. */
  jobs: JobView[];
  /** How many runtimes of the account OpenCodex did not create. Nothing else is said about them. */
  otherRuntimes: number | null;
  problem: ColabFailure | null;
}

function problemOf(error: unknown): ColabFailure {
  const known = describeColabError(error);
  if (!known) throw error;
  return known.failure;
}

/** Count the runtimes OpenCodex has no row for, and drop own ones that ended without it. */
async function countOtherRuntimes(signal?: AbortSignal): Promise<number> {
  const { runtimes, clock } = colabService();
  const askedAt = clock.now();
  const ids = await listColabRuntimeIds(signal);
  const own = new Set(readLedger().map(row => row.id));
  await runtimes.compareWith(new Set(ids), askedAt);
  return ids.filter(id => id === null || !own.has(id)).length;
}

function signInStatus(maskEmails: boolean): ColabStatus["signIn"] {
  const login = getLoginStatus(GOOGLE_COLAB_PROVIDER_ID, maskEmails);
  const state = login.loggedIn ? "signed_in" : login.accounts?.length ? "sign_in_again" : "signed_out";
  return { state, email: login.email ?? null };
}

export async function collectColabStatus(options: { maskEmails: boolean; signal?: AbortSignal }): Promise<ColabStatus> {
  const status: ColabStatus = {
    client: { source: "none", projectNumber: null },
    signIn: signInStatus(options.maskEmails),
    agentAccess: null,
    limits: {},
    plan: null,
    runtimeSpecs: null,
    runtimes: [],
    jobs: [],
    otherRuntimes: null,
    problem: null,
  };
  const { runtimes, jobs } = colabService();
  try {
    const { client, agentAccess, limits } = readColabState();
    status.client = summarizeColabClient(client);
    status.agentAccess = agentAccess;
    status.limits = limits;
    status.jobs = jobs.views();
    status.runtimes = runtimes.views();
  } catch (error) {
    // Without the client no token can be renewed, so Google is not asked either.
    return { ...status, problem: problemOf(error) };
  }
  if (status.signIn.state === "signed_out") return status;
  const [plan, specs, others] = await Promise.allSettled([
    getColabPlan(options.signal), listColabRuntimeSpecs(options.signal), countOtherRuntimes(options.signal),
  ]);
  if (plan.status === "fulfilled") status.plan = plan.value;
  if (specs.status === "fulfilled") status.runtimeSpecs = specs.value;
  if (others.status === "fulfilled") status.otherRuntimes = others.value;
  const failed = [plan, specs, others].find(result => result.status === "rejected");
  if (failed) status.problem = problemOf(failed.reason);
  // A refused renewal marks the account during these calls, and a runtime can turn out to be gone.
  status.signIn = signInStatus(options.maskEmails);
  status.runtimes = runtimes.views();
  return status;
}
