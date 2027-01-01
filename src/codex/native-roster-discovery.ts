import type { OcxConfig } from "../types";
import { recordDiscoveredNativeModels } from "./catalog/discovered-natives";
import {
  accountCredentialSnapshot,
  type CodexModelEntitlementCredentialSnapshot,
  type CodexModelEntitlementResolveOptions,
  normalizedCandidateAccountIds,
} from "./entitlement-credentials";
import { parseAccountModels, readRosterBody, requestModelRoster, rosterTimeout } from "./entitlement-roster";
import { MAIN_CODEX_ACCOUNT_ID } from "./main-account";
import { withNativeMainCredentialAdmission } from "./native-main-admission";
import { CODEX_ROSTER_DISCOVERY_CLIENT_VERSION } from "../providers/model-discovery-limits";

export { CODEX_ROSTER_DISCOVERY_CLIENT_VERSION };

export type CodexNativeRosterDiscoveryOutcome = "recorded" | "not-modified" | "unavailable";

export interface CodexNativeRosterDiscoveryOptions extends Pick<
  CodexModelEntitlementResolveOptions,
  "credentials" | "fetcher" | "signal" | "now" | "nativeMainRefreshDependencies"
> {
  /** Discover only stored Pool accounts without reading or claiming the native Codex login. */
  readonly poolOnly?: boolean;
  readonly isCurrent?: () => boolean;
}

// A 304 cannot renew last-seen times. Require a full roster daily to keep discoveries alive.
const discoveryEtags = new Map<string, { etag: string; fetchedAt: number }>();
const DISCOVERY_ETAG_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Background discovery of native rows this build does not pin, independent of entitlement. */
export async function discoverCodexNativeRoster(
  config: Pick<OcxConfig, "codexAccounts">,
  options: CodexNativeRosterDiscoveryOptions = {},
): Promise<CodexNativeRosterDiscoveryOutcome> {
  const fetcher = options.fetcher ?? fetch;
  const run = async (excluded: ReadonlySet<string>, releaseMainLease?: () => void) => {
    const credentials: CodexModelEntitlementCredentialSnapshot[] = (options.credentials ?? [])
      .filter(credential => !options.poolOnly || credential.accountId !== MAIN_CODEX_ACCOUNT_ID);
    for (const accountId of options.credentials ? [] : normalizedCandidateAccountIds(config)) {
      if (options.signal?.aborted || options.isCurrent?.() === false) break;
      if (excluded.has(accountId) || (options.poolOnly && accountId === MAIN_CODEX_ACCOUNT_ID)) continue;
      const credential = await accountCredentialSnapshot(accountId, {
        nativeMainRefreshDependencies: options.nativeMainRefreshDependencies,
        signal: options.signal,
      }).catch(() => null);
      if (credential) credentials.push(credential);
    }
    releaseMainLease?.();
    for (const credential of credentials) {
      const outcome = await fetchDiscoveryRoster(credential, fetcher, options).catch(() => "unavailable" as const);
      if (outcome !== "unavailable") return outcome;
    }
    return "unavailable" as const;
  };
  try {
    return options.poolOnly ? await run(new Set()) : await withNativeMainCredentialAdmission(run);
  } catch {
    return "unavailable";
  }
}

async function fetchDiscoveryRoster(
  credential: CodexModelEntitlementCredentialSnapshot,
  fetcher: typeof fetch,
  options: Pick<CodexNativeRosterDiscoveryOptions, "signal" | "now" | "isCurrent">,
): Promise<CodexNativeRosterDiscoveryOutcome> {
  if (options.signal?.aborted || options.isCurrent?.() === false) return "unavailable";
  const controller = new AbortController();
  const abort = () => controller.abort(options.signal?.reason);
  options.signal?.addEventListener("abort", abort, { once: true });
  const timer = rosterTimeout(controller);
  try {
    const now = options.now ?? Date.now();
    const cached = discoveryEtags.get(credential.credentialIdentity);
    const etag = cached && now - cached.fetchedAt < DISCOVERY_ETAG_MAX_AGE_MS ? cached.etag : undefined;
    const response = await requestModelRoster(credential, fetcher, CODEX_ROSTER_DISCOVERY_CLIENT_VERSION, controller.signal, etag);
    if (response.status === 304) return "not-modified";
    if (!response.ok) return "unavailable";
    const parsed = parseAccountModels(await readRosterBody(response, controller.signal));
    if (parsed === null || parsed.models.size === 0) return "unavailable";
    if (controller.signal.aborted || options.isCurrent?.() === false) return "unavailable";
    recordDiscoveredNativeModels(parsed.discoveredRows, CODEX_ROSTER_DISCOVERY_CLIENT_VERSION, now);
    const nextEtag = response.headers.get("etag");
    if (nextEtag && nextEtag.length <= 256) discoveryEtags.set(credential.credentialIdentity, { etag: nextEtag, fetchedAt: now });
    else discoveryEtags.delete(credential.credentialIdentity);
    if (discoveryEtags.size > 64) discoveryEtags.delete(discoveryEtags.keys().next().value!);
    return "recorded";
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", abort);
  }
}

export function resetCodexNativeRosterDiscoveryForTests(): void {
  discoveryEtags.clear();
}
