/** What the parts of `ocx colab` have in common. */
import type { ColabPlan } from "../colab/google-api";
import { RuntimeApiError, runtimeRequest, type RuntimeApiDeps } from "./runtime-api";

/** A changed sign-in is never a reason to repeat a removal. Only format validated counts. */
export function loginConflictText(body: unknown): string | undefined {
  if (!body || typeof body !== "object" || !("code" in body) || body.code !== "login_changed") return;
  const cleanup = "cleanup" in body && body.cleanup;
  const parts = ["The sign-in changed during cleanup. The new sign-in was kept."];
  if (cleanup && typeof cleanup === "object" && "stopped" in cleanup && "unconfirmed" in cleanup
    && typeof cleanup.stopped === "number" && Number.isSafeInteger(cleanup.stopped) && cleanup.stopped >= 0
    && typeof cleanup.unconfirmed === "number" && Number.isSafeInteger(cleanup.unconfirmed) && cleanup.unconfirmed >= 0) {
    parts.push(`Confirmed stopped: ${cleanup.stopped}. Unconfirmed: ${cleanup.unconfirmed}.`);
  }
  if (cleanup && typeof cleanup === "object" && "ledgerComplete" in cleanup && cleanup.ledgerComplete === false) {
    parts.push("The runtime ledger could not be verified.");
  }
  parts.push("Check the selected account and Manage sessions in Colab. Do not repeat the removal automatically.");
  return parts.join(" ");
}

export const PLAN_LABELS: Readonly<Record<ColabPlan, string>> = {
  free: "Free", pro: "Pro", pro_plus: "Pro+", unknown: "not reported by Google",
};

/** Only explicit user commands request this additional per-action proof. Keep discovery
 * and the actual operation on one target. An absent proxy retains the local settings path. */
export async function operatorRequest<T extends Pick<RuntimeApiDeps, "baseUrl" | "findLiveProxy">>(
  deps: T, method: "GET" | "PUT" | "DELETE" | "POST", path: string, selectionBody?: string,
) {
  if (deps.baseUrl) return { deps, headers: undefined };
  const live = await (deps.findLiveProxy ?? (await import("../server/proxy-liveness")).findLiveProxy)();
  const pinned = { ...deps, findLiveProxy: async () => live };
  if (live?.source === "runtime" && live.pid !== null && live.role !== "client") {
    const record = (await import("../config/process-state")).readRuntimePort(live.pid);
    if (record?.attestationSecret && record.port === live.port) {
      if (method === "PUT" && path === "/api/oauth/accounts/active" && selectionBody !== undefined) {
        // Use the same body-bound, single-use account switch as the desktop.
        const { createLocalAttestationChallenge } = await import("../lib/local-management-attestation");
        const local = await import("../lib/local-management-capability");
        const { createLocalAccountSwitchCapability, accountSwitchBodyDigest, LOCAL_ACCOUNT_SWITCH_BODY_HEADER } = await import("../lib/local-account-switch-capability");
        const nonce = createLocalAttestationChallenge();
        const expires = Date.now() + local.LOCAL_MANAGEMENT_CAPABILITY_TTL_MS;
        const digest = accountSwitchBodyDigest(new TextEncoder().encode(selectionBody));
        const proof = createLocalAccountSwitchCapability(record.attestationSecret, nonce, method, path, live.pid, live.port, expires, digest);
        if (proof) return { deps: pinned, headers: {
          [local.LOCAL_MANAGEMENT_EXPECTED_PID_HEADER]: String(live.pid),
          [local.LOCAL_MANAGEMENT_NONCE_HEADER]: nonce,
          [local.LOCAL_MANAGEMENT_CAPABILITY_EXPIRES_AT_HEADER]: String(expires),
          [local.LOCAL_MANAGEMENT_CAPABILITY_HEADER]: proof,
          [LOCAL_ACCOUNT_SWITCH_BODY_HEADER]: digest,
        } };
      }
      const { colabOperatorHeaders } = await import("../lib/colab-operator");
      const headers = colabOperatorHeaders({ attestationSecret: record.attestationSecret, pid: live.pid, port: live.port }, method, path);
      return { deps: pinned, headers };
    }
  }
  return { deps: pinned, headers: undefined };
}

/**
 * The running proxy does the work when there is one. This process uses the same files itself when
 * none runs, when the listener of this machine leads to a hub or a Home and serves no management,
 * or when the proxy predates Colab: these routes give a 404 for no other reason that this process
 * would not find as well, and the shared sign-in routes of such a proxy do not know the name.
 */
export async function viaProxy<T>(deps: RuntimeApiDeps, path: string, init: RequestInit, locally: () => Promise<T>): Promise<T> {
  try {
    return await runtimeRequest<T>(path, init, deps);
  } catch (error) {
    // Every `code` says that no proxy here could take the request, so nothing was sent.
    if (!(error instanceof RuntimeApiError) || (!error.code && error.status !== 404 && error.message !== "unknown oauth provider")) throw error;
  }
  return locally();
}
