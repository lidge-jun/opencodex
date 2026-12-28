/** What the Google Colab card reads and writes: the shapes of `/api/colab` and one request helper. */
import { targetFetch, type ApiTargetCapture } from "../../api";
import { isTargetChangedError } from "../../api-error";
import { GOOGLE_COLAB_PROVIDER_ID } from "../../../../src/providers/login-only";
import type { TFn, TKey } from "../../i18n/shared";

export { GOOGLE_COLAB_PROVIDER_ID };

export interface ColabProblem { code: string; message: string; enableUrl?: string }

export interface ColabHardware { variant: "CPU" | "GPU" | "TPU"; accelerator: string | null; highMemory: boolean }

export interface ColabRuntime extends ColabHardware {
  id: string;
  /** "unknown": another OpenCodex process looks after it. */
  state: "starting" | "ready" | "stopping" | "unknown";
  idleReleaseAt: string | null;
  runningJobs: number;
}

export interface ColabJob {
  jobId: string;
  status: "in_progress" | "done" | "failed" | "cancelled";
  /** A newer proxy may name one that this list does not have. */
  phase?: "starting_runtime" | "running" | "reattaching" | "waiting_for_session";
  elapsedMs: number;
  runtime: ColabRuntime | null;
}

export interface ColabLimits { maxRuntimes?: number; maxRuntimeMinutes?: number }

export interface ColabStatus {
  client: { source: "imported" | "built_in" | "none"; projectNumber: string | null };
  signIn: { state: "signed_out" | "signed_in" | "sign_in_again"; email: string | null };
  agentAccess: boolean | null;
  limits: ColabLimits;
  plan: "free" | "pro" | "pro_plus" | "unknown" | null;
  runtimeSpecs: (ColabHardware & { eligible: boolean })[] | null;
  runtimes: ColabRuntime[];
  /** Of saved accounts that are not in use. A proxy from before this field leaves it out. */
  savedAccountRuntimes?: (ColabRuntime & { account: string })[];
  retiredRuntimes?: (ColabRuntime & { account: string })[];
  cleanupIncomplete?: true;
  localCleanupOnly?: true;
  jobs: ColabJob[];
  otherRuntimes: number | null;
  problem: ColabProblem | null;
}

export interface ColabAccount {
  id: string;
  alias?: string;
  email?: string;
  accountLabel?: string;
  maskedLabel?: string;
  active: boolean;
  needsReauth?: boolean;
  plan?: string | null;
}

export interface ColabSignInStatus {
  loggedIn: boolean;
  email?: string;
  error?: string;
  errorCode?: string;
  /** Life of the newest browser sign-in, whoever started it. */
  status?: "idle" | "pending" | "error" | "complete";
  hint?: { url?: string; instructions?: string };
  accounts?: ColabAccount[];
}

export interface ColabClient {
  id: string;
  label: string;
  detected: boolean;
  shared?: boolean;
  state: "connected" | "outdated" | "not_connected" | "foreign_entry" | "unreadable";
}

export type ColabAnswer<T> = { ok: true; data: T } | { ok: false; code?: string; error?: string; enableUrl?: string };

/** A refusal is an answer, not an exception. Only a request that never got one has no `error`. */
export async function colabRequest<T>(capture: ApiTargetCapture, path: string, method = "GET", body?: unknown): Promise<ColabAnswer<T>> {
  try {
    const response = await targetFetch(capture, `${capture.apiBase}${path}`, {
      method,
      ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    });
    const data: unknown = await response.json().catch(() => ({}));
    if (response.ok) return { ok: true, data: data as T };
    const { error, code, enableUrl } = (data ?? {}) as { error?: unknown; code?: unknown; enableUrl?: unknown };
    return {
      ok: false,
      code: isTargetChangedError(data) ? "target_changed" : typeof code === "string" ? code : "refused",
      ...(typeof error === "string" ? { error } : {}),
      ...(typeof enableUrl === "string" ? { enableUrl } : {}),
    };
  } catch {
    return { ok: false };
  }
}

/** The reading half, for `useKeyedClientResource`: a failure keeps the last good data on screen. */
export async function readColab<T>(capture: ApiTargetCapture, path: string, signal: AbortSignal): Promise<T> {
  const response = await targetFetch(capture, `${capture.apiBase}${path}`, { signal, cache: "no-store" });
  if (!response.ok) throw new Error(String(response.status));
  return await response.json() as T;
}

const PROBLEM_KEYS: Readonly<Record<string, TKey>> = {
  target_changed: "prov.targetChanged",
  api_not_enabled: "colab.error.apiOff",
  sign_in_again: "colab.error.signInAgain",
  permission_denied: "colab.error.denied",
  quota: "colab.error.quota",
  unavailable: "colab.error.offline",
  unreachable: "colab.error.offline",
  unexpected_response: "colab.error.offline",
  client_secret_missing: "colab.error.noSecret",
};

/** The dashboard's own words for what a user meets here. A rare code shows the proxy's text. */
export function problemText(t: TFn, problem: { code?: string; error?: string; message?: string }): string {
  const { code, error, message } = problem;
  if (code && Object.hasOwn(PROBLEM_KEYS, code)) return t(PROBLEM_KEYS[code]!);
  if (code?.startsWith("client_file") || code === "client_id_invalid") return t("colab.error.file");
  if (code === undefined) return t("prov.networkError");
  return error ?? message ?? t("colab.error.failed");
}

/** "CPU", "T4" or "TPU V5E1": a TPU name alone tells a reader little. */
export function hardwareName({ variant, accelerator }: ColabHardware): string {
  if (accelerator === null) return variant;
  return variant === "TPU" ? `${variant} ${accelerator}` : accelerator;
}

/** Google's names of the paid plans are the same in every language. */
export function planName(plan: string, t: TFn): string {
  if (plan === "pro") return "Colab Pro";
  if (plan === "pro_plus") return "Colab Pro+";
  if (plan === "free") return t("colab.plan.free");
  return plan === "unknown" ? t("colab.plan.unknown") : plan;
}
