/** The one status projection shared by `GET /api/colab` and `ocx colab status`. No token, no secret. */
import { getLoginStatus } from "../oauth/index";
import { reserveAccountPlanProbe, setAccountPlan } from "../oauth/store";
import { GOOGLE_COLAB_PROVIDER_ID } from "../providers/login-only";
import { describeColabError, type ColabFailure } from "./errors";
import { colabRegistrations, currentColabAccount, getColabPlan, listColabRuntimeIds, listColabRuntimeSpecs, type ColabPlan, type ColabRuntimeSpec } from "./google-api";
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
  /**
   * Runtimes of saved accounts that are not in use, with the alias or address of the account. They are for the
   * user, who may want to stop one. Agents are not told that other accounts are saved.
   */
  savedAccountRuntimes: (RuntimeView & { account: string })[];
  /** A runtime with no saved account or an unconfirmed stop may still consume units. For the user only. */
  cleanupIncomplete?: true;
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
async function countOtherRuntimes(account: string, signal?: AbortSignal): Promise<number> {
  const { runtimes, clock } = colabService();
  const askedAt = clock.now();
  const ids = await listColabRuntimeIds(account, signal);
  const own = new Set(readLedger().map(row => row.id));
  await runtimes.compareWith(account, new Set(ids), askedAt);
  return ids.filter(id => id === null || !own.has(id)).length;
}

function signInStatus(account: string | null, maskEmails: boolean): ColabStatus["signIn"] {
  const row = getLoginStatus(GOOGLE_COLAB_PROVIDER_ID, maskEmails).accounts?.find(candidate => candidate.id === account);
  if (!row) return { state: "signed_out", email: null };
  return { state: row.needsReauth ? "sign_in_again" : "signed_in", email: row.email ?? null };
}

/** The runtimes OpenCodex created, those of the account in use apart from those of the others. */
function runtimeViews(account: string | null, maskEmails: boolean): Pick<ColabStatus, "runtimes" | "savedAccountRuntimes" | "cleanupIncomplete"> {
  const { views, cleanupIncomplete } = colabService().runtimes.statusSnapshot();
  const others = getLoginStatus(GOOGLE_COLAB_PROVIDER_ID, maskEmails).accounts?.filter(({ id }) => id !== account) ?? [];
  return {
    ...(cleanupIncomplete ? { cleanupIncomplete: true } : {}),
    runtimes: views(account),
    savedAccountRuntimes: others.flatMap(({ id, alias, email }) => views(id).map(view => ({ ...view, account: alias ?? email ?? id }))),
  };
}

/** The selected account plus the user-only views of saved accounts and unresolved cleanup. */
export async function collectColabStatus({ maskEmails, signal }: { maskEmails: boolean; signal?: AbortSignal }): Promise<ColabStatus> {
  // One account for the whole answer, also when the user switches while Google is being asked.
  const { account, loginId, saved } = colabRegistrations();
  const status: ColabStatus = {
    client: { source: "none", projectNumber: null },
    signIn: signInStatus(account, maskEmails),
    agentAccess: null,
    limits: {},
    plan: null,
    runtimeSpecs: null,
    runtimes: [],
    savedAccountRuntimes: [],
    jobs: [],
    otherRuntimes: null,
    problem: null,
  };
  try {
    const { client, agentAccess, limits } = readColabState();
    status.client = summarizeColabClient(client);
    status.agentAccess = agentAccess;
    status.limits = limits;
    readLedger();
  } catch (error) {
    // The user has to repair the file first, so Google is not asked.
    // Even when a file needs repair, keep the known runtimes available to stop.
    return { ...status, ...runtimeViews(account, maskEmails), jobs: account === null ? [] : colabService().jobs.views(account), problem: problemOf(error) };
  }
  if (account === null) return { ...status, ...runtimeViews(account, maskEmails) };
  const probe = await reserveAccountPlanProbe(GOOGLE_COLAB_PROVIDER_ID, account, loginId, saved.get(account)).catch(() => undefined);
  const [plan, specs, others] = await Promise.allSettled([
    getColabPlan(account, signal), listColabRuntimeSpecs(account, signal), countOtherRuntimes(account, signal),
  ]);
  if (plan.status === "fulfilled") {
    status.plan = plan.value;
    // For the list of saved accounts, which asks Google nothing. Without it the list only lacks the plan.
    if (probe && plan.value !== "unknown") await setAccountPlan(GOOGLE_COLAB_PROVIDER_ID, account, plan.value, probe).catch(() => undefined);
  }
  if (specs.status === "fulfilled") status.runtimeSpecs = specs.value;
  if (others.status === "fulfilled") status.otherRuntimes = others.value;
  const failed = [plan, specs, others].find(result => result.status === "rejected");
  if (failed) status.problem = problemOf(failed.reason);
  // A refused renewal marks the account during these calls, and a runtime can turn out to be gone.
  status.signIn = signInStatus(account, maskEmails);
  // A removal or selection change can finish while Google answers. Never return stale job metadata.
  if (account === currentColabAccount()) status.jobs = colabService().jobs.views(account);
  return { ...status, ...runtimeViews(account, maskEmails) };
}
