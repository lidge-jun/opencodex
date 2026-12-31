import { getLoginStatus } from "../oauth/index";
import { startColabPlanRead } from "../oauth/colab-plans";
import { GOOGLE_COLAB_PROVIDER_ID } from "../providers/login-only";
import { describeColabError, type ColabFailure } from "./errors";
import { ColabApiError, colabRegistrations, currentColabAccount, getColabPlan, listColabRuntimeIds, listColabRuntimeSpecs, type ColabPlan, type ColabRuntimeSpec } from "./google-api";
import type { JobView } from "./jobs";
import { readLedger } from "./ledger";
import type { RuntimeView } from "./runtimes";
import { colabService } from "./service";
import { ColabSettingsError, readColabState, summarizeColabClient, type ColabClientSummary, type ColabLimits } from "./state";

export interface ColabStatus {
  client: ColabClientSummary;
  signIn: { state: "signed_out" | "signed_in" | "sign_in_again"; email: string | null };
  agentAccess: boolean | null;
  limits: ColabLimits;
  plan: ColabPlan | null;
  runtimeSpecs: ColabRuntimeSpec[] | null;
  runtimes: RuntimeView[];
  savedAccountRuntimes: (RuntimeView & { account: string })[];
  retiredRuntimes?: (RuntimeView & { account: string })[];
  cleanupIncomplete?: true;
  localCleanupOnly?: true;
  jobs: JobView[];
  otherRuntimes: number | null;
  problem: ColabFailure | null;
}

function problemOf(error: unknown): ColabFailure {
  const known = describeColabError(error);
  if (!known) throw error;
  return known.failure;
}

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

function runtimeViews(account: string | null, maskEmails: boolean): Pick<ColabStatus, "runtimes" | "savedAccountRuntimes" | "retiredRuntimes" | "cleanupIncomplete" | "localCleanupOnly"> {
  const { views, retired, cleanupIncomplete, localCleanupOnly } = colabService().runtimes.statusSnapshot();
  const accounts = getLoginStatus(GOOGLE_COLAB_PROVIDER_ID, maskEmails).accounts ?? [];
  const others = accounts.filter(({ id }) => id !== account);
  const retiredRuntimes = accounts.flatMap(({ id, alias, email }) => retired(id).map(view => ({ ...view, account: alias ?? email ?? id })));
  return {
    ...(cleanupIncomplete ? { cleanupIncomplete: true } : {}),
    ...(localCleanupOnly ? { localCleanupOnly: true } : {}),
    ...(retiredRuntimes.length ? { retiredRuntimes } : {}),
    runtimes: views(account),
    savedAccountRuntimes: others.flatMap(({ id, alias, email }) => views(id).map(view => ({ ...view, account: alias ?? email ?? id }))),
  };
}

function agentAccess(): boolean | null {
  try { return readColabState().agentAccess; }
  catch (error) {
    if (error instanceof ColabSettingsError) return null;
    throw error;
  }
}

type ReadOptions = { maskEmails: boolean; signal?: AbortSignal };

export async function collectAgentColabStatus(
  options: ReadOptions, onCollected?: () => void,
): Promise<ColabStatus | { agentAccess: false | null }> {
  const allowed = agentAccess();
  if (allowed !== true) return { agentAccess: allowed };
  const before = colabRegistrations();
  const status = await collectColabStatus(options);
  onCollected?.();
  const current = agentAccess();
  if (current !== true) return { agentAccess: current };
  if (status.agentAccess !== true) return { agentAccess: status.agentAccess };
  const now = colabRegistrations();
  if (now.account !== before.account || now.loginId !== before.loginId
    || (now.account && now.saved.get(now.account) !== before.saved.get(now.account))) {
    throw new ColabApiError("account_changed");
  }
  delete status.retiredRuntimes;
  delete status.localCleanupOnly;
  return status;
}

export async function collectColabStatus({ maskEmails, signal }: ReadOptions): Promise<ColabStatus> {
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
    return { ...status, ...runtimeViews(account, maskEmails), jobs: account === null ? [] : colabService().jobs.views(account), problem: problemOf(error) };
  }
  if (account === null) return { ...status, ...runtimeViews(account, maskEmails) };
  const savePlan = startColabPlanRead(account, loginId, saved.get(account));
  const [plan, specs, others] = await Promise.allSettled([
    getColabPlan(account, signal), listColabRuntimeSpecs(account, signal), countOtherRuntimes(account, signal),
  ]);
  if (plan.status === "fulfilled") {
    status.plan = plan.value;
    if (plan.value !== "unknown") savePlan?.(plan.value);
  }
  if (specs.status === "fulfilled") status.runtimeSpecs = specs.value;
  if (others.status === "fulfilled") status.otherRuntimes = others.value;
  const failed = [plan, specs, others].find(result => result.status === "rejected");
  if (failed) status.problem = problemOf(failed.reason);
  status.signIn = signInStatus(account, maskEmails);
  if (account === currentColabAccount()) status.jobs = colabService().jobs.views(account);
  return { ...status, ...runtimeViews(account, maskEmails) };
}
