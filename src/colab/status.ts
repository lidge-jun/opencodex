/** The one status projection shared by `GET /api/colab` and `ocx colab status`. No token, no secret. */
import { getLoginStatus } from "../oauth/index";
import { GOOGLE_COLAB_PROVIDER_ID } from "../providers/login-only";
import { ColabApiError, getColabPlan, listColabRuntimeSpecs, type ColabPlan, type ColabRuntimeSpec } from "./google-api";
import { ColabSettingsError, readColabState, summarizeColabClient, type ColabClientSummary, type ColabLimits } from "./state";

export interface ColabStatus {
  client: ColabClientSummary;
  signIn: { state: "signed_out" | "signed_in" | "sign_in_again"; email: string | null };
  /** Null when `colab.json` could not be read. */
  agentAccess: boolean | null;
  limits: ColabLimits;
  /** Null while signed out, or when Google did not answer. */
  plan: ColabPlan | null;
  runtimeSpecs: ColabRuntimeSpec[] | null;
  problem: { code: string; message: string; enableUrl?: string } | null;
}

function problemOf(error: unknown): NonNullable<ColabStatus["problem"]> {
  if (error instanceof ColabApiError) {
    return { code: error.code, message: error.message, ...(error.enableUrl ? { enableUrl: error.enableUrl } : {}) };
  }
  if (error instanceof ColabSettingsError) return { code: error.code, message: error.message };
  throw error;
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
    problem: null,
  };
  try {
    const { client, agentAccess, limits } = readColabState();
    status.client = summarizeColabClient(client);
    status.agentAccess = agentAccess;
    status.limits = limits;
  } catch (error) {
    // Without the client no token can be renewed, so Google is not asked either.
    return { ...status, problem: problemOf(error) };
  }
  if (status.signIn.state === "signed_out") return status;
  const [plan, specs] = await Promise.allSettled([getColabPlan(options.signal), listColabRuntimeSpecs(options.signal)]);
  if (plan.status === "fulfilled") status.plan = plan.value;
  if (specs.status === "fulfilled") status.runtimeSpecs = specs.value;
  const failed = [plan, specs].find(result => result.status === "rejected");
  if (failed) status.problem = problemOf(failed.reason);
  // A refused renewal marks the account during these calls, so the sign-in is read again.
  status.signIn = signInStatus(options.maskEmails);
  return status;
}
