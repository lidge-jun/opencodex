import type { OcxConfig } from "../types";
import { codexCredentialMutationEpoch } from "./credential-mutation-epoch";
import { cachedAccountModels, invalidateCodexModelEntitlementsForAccount, MODEL_ROSTER_CACHE_MAX } from "./entitlement-cache";
import { resolveCodexEntitlementClientVersion } from "./entitlement-client-version";
import {
  accountCredentialSnapshot,
  candidateAccountIds,
  type CodexModelEntitlementResolveOptions,
  credentialIdentityResolver,
  currentCredentialIdentity,
  normalizedCandidateAccountIds,
} from "./entitlement-credentials";
import type { CodexModelEntitlementProvenance } from "./entitlement-roster";
import { resolveCodexModelEntitlements } from "./entitlement-snapshot";
import { MAIN_CODEX_ACCOUNT_ID } from "./main-account";
import { withNativeMainCredentialAdmission } from "./native-main-admission";
import { forgetObservedCodexModelDenialsForAccount } from "./observed-model-denials";
import { loadPersistedCodexRuntime } from "./runtime";

const MODEL_ROSTER_NEGATIVE_CREDENTIAL_TTL_MS = 5_000;

export type CodexModelEntitlementStatus =
  | { readonly status: "unavailable" }
  | { readonly status: "fresh" }
  | { readonly status: "unconfirmed-empty" }
  | { readonly status: "failed"; readonly reason: "http-error"; readonly httpStatus: number }
  | {
      readonly status: "failed";
      readonly reason: Exclude<CodexModelEntitlementProvenance["kind"], "parsed-empty" | "http-error">;
      readonly httpStatus?: never;
    }
  | { readonly status: "expired-refresh-in-flight" };

export interface CodexEntitlementFreshnessOptions extends Pick<
  CodexModelEntitlementResolveOptions,
  | "clientVersion"
  | "credentialSnapshot"
  | "fetcher"
  | "loadPersistedRuntime"
  | "nativeMainRefreshDependencies"
  | "now"
  | "signal"
> {
  readonly waitMs?: number;
  /** Omit accounts outside the caller's scope before observing credential identity or scheduling work. */
  readonly excludeAccountIds?: ReadonlySet<string>;
  /** Test seam for the native-main admission fence around the refresh workset. */
  readonly nativeMainCredentialAdmission?: typeof withNativeMainCredentialAdmission;
}

interface NegativeCredentialMemo {
  readonly credentialIdentity: string | null;
  readonly mutationEpoch: number;
  readonly expiresAt: number;
}

interface EntitlementEnsureFlight {
  readonly startedAt: number;
  readonly promise: Promise<void>;
  readonly clientVersion: string;
  readonly identityVector: ReadonlyMap<string, string | null>;
  readonly workset: readonly string[];
}

const negativeCredentialMemo = new Map<string, NegativeCredentialMemo>();
const entitlementEnsureFlights = new Map<string, EntitlementEnsureFlight>();

function freshNegativeCredentialMemo(
  accountId: string,
  credentialIdentity: string | null,
  mutationEpoch: number,
  now: number,
): boolean {
  const memo = negativeCredentialMemo.get(accountId);
  if (
    memo
    && memo.credentialIdentity === credentialIdentity
    && memo.mutationEpoch === mutationEpoch
    && memo.expiresAt > now
  ) return true;
  if (memo) negativeCredentialMemo.delete(accountId);
  return false;
}

function boundedNegativeCredentialMemoSet(accountId: string, memo: NegativeCredentialMemo): void {
  negativeCredentialMemo.delete(accountId);
  negativeCredentialMemo.set(accountId, memo);
  for (const oldest of [...negativeCredentialMemo.keys()].slice(0, Math.max(
    0,
    negativeCredentialMemo.size - MODEL_ROSTER_CACHE_MAX,
  ))) negativeCredentialMemo.delete(oldest);
}

function needsEntitlementRefresh(
  accountId: string,
  credentialIdentity: string | null,
  clientVersion: string,
  mutationEpoch: number,
  now: number,
): boolean {
  const cached = cachedAccountModels(accountId, clientVersion);
  if (cached && cached.credentialIdentity !== credentialIdentity) {
    invalidateCodexModelEntitlementsForAccount(accountId);
    // Only credential replacement makes observed refusals obsolete. A stale roster alone does not.
    forgetObservedCodexModelDenialsForAccount(accountId);
  } else if (cached && cached.expiresAt > now) {
    return false;
  }
  return !freshNegativeCredentialMemo(accountId, credentialIdentity, mutationEpoch, now);
}

function entitlementEnsureFlightKey(
  candidateAccountIds: readonly string[],
  clientVersion: string,
  mutationEpoch: number,
  identityVector: readonly (readonly [string, string | null])[],
  workset: readonly string[],
): string {
  return JSON.stringify([candidateAccountIds, clientVersion, mutationEpoch, identityVector, workset]);
}

async function refreshCodexEntitlementWorkset(
  config: Pick<OcxConfig, "codexAccounts">,
  workset: readonly string[],
  identityVector: ReadonlyMap<string, string | null>,
  clientVersion: string,
  mutationEpoch: number,
  options: CodexEntitlementFreshnessOptions,
): Promise<void> {
  const run = async (
    excludedAccountIds: ReadonlySet<string>,
    releaseMainLease?: () => void,
  ): Promise<void> => {
    // An excluded main is filtered before the snapshot phase, not just before the
    // roster fetch: it never produces an absence observation, so a denied
    // admission cannot memoize a credential read that never happened.
    const admittedWorkset = excludedAccountIds.size === 0
      ? workset
      : workset.filter(accountId => !excludedAccountIds.has(accountId));
    const credentialSnapshot = options.credentialSnapshot ?? accountCredentialSnapshot;
    const observations = await Promise.all(admittedWorkset.map(async accountId => {
      const credential = await credentialSnapshot(accountId, {
        ...options,
        releaseNativeMainCredentialLease: releaseMainLease,
      });
      return {
        accountId,
        credential,
        absenceObservedAt: options.now ?? Date.now(),
      };
    }));
    // The lease fences only the credential phase; release before roster fetches
    // so a profile drain never waits on upstream network work.
    releaseMainLease?.();
    const credentials = observations.flatMap(observation => observation.credential
      ? [observation.credential]
      : []);
    if (credentials.length > 0) {
      await resolveCodexModelEntitlements(config, {
        ...options,
        clientVersion,
        credentialMutationEpoch: mutationEpoch,
        credentials,
      });
    }

    for (const observation of observations) {
      if (observation.credential) continue;
      const capturedIdentity = identityVector.get(observation.accountId) ?? null;
      if (codexCredentialMutationEpoch() !== mutationEpoch) continue;
      if ((currentCredentialIdentity(observation.accountId) ?? null) !== capturedIdentity) continue;
      boundedNegativeCredentialMemoSet(observation.accountId, {
        credentialIdentity: capturedIdentity,
        mutationEpoch,
        expiresAt: observation.absenceObservedAt + MODEL_ROSTER_NEGATIVE_CREDENTIAL_TTL_MS,
      });
    }
  };
  if (!workset.includes(MAIN_CODEX_ACCOUNT_ID)) return run(new Set<string>());
  const admission = options.nativeMainCredentialAdmission ?? withNativeMainCredentialAdmission;
  return admission(run);
}

function waitForEntitlementEnsureFlight(
  flight: EntitlementEnsureFlight,
  waitMs: number,
): Promise<void> {
  const remaining = Math.max(0, waitMs - Math.max(0, Date.now() - flight.startedAt));
  if (remaining === 0) return Promise.resolve();
  return new Promise(resolve => {
    const timer = setTimeout(resolve, remaining);
    void flight.promise.then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/** A management timeout stops waiting while the shared refresh continues warming the cache. */
export async function ensureCodexEntitlementFreshness(
  config: Pick<OcxConfig, "codexAccounts">,
  options: CodexEntitlementFreshnessOptions = {},
): Promise<void> {
  try {
    const now = options.now ?? Date.now();
    const clientVersion = resolveCodexEntitlementClientVersion(
      options.clientVersion,
      options.loadPersistedRuntime ?? loadPersistedCodexRuntime,
    );
    const candidates = normalizedCandidateAccountIds(config).filter(id => !options.excludeAccountIds?.has(id));
    const mutationEpoch = codexCredentialMutationEpoch();
    const identityOf = credentialIdentityResolver();
    const identityEntries = candidates.map(accountId => (
      [accountId, identityOf(accountId) ?? null] as const
    ));
    const identityVector = new Map(identityEntries);
    const workset = candidates.filter(accountId => needsEntitlementRefresh(
      accountId,
      identityVector.get(accountId) ?? null,
      clientVersion,
      mutationEpoch,
      now,
    ));
    if (workset.length === 0) return;

    const key = entitlementEnsureFlightKey(
      candidates,
      clientVersion,
      mutationEpoch,
      identityEntries,
      workset,
    );
    let flight = entitlementEnsureFlights.get(key);
    if (!flight) {
      const startedAt = Date.now();
      let created!: EntitlementEnsureFlight;
      const promise = refreshCodexEntitlementWorkset(
        config,
        workset,
        identityVector,
        clientVersion,
        mutationEpoch,
        options,
      ).catch(() => {
        // Entitlement discovery is fail-closed: callers project only confirmed cache entries.
      }).finally(() => {
        if (entitlementEnsureFlights.get(key) === created) entitlementEnsureFlights.delete(key);
      });
      created = { startedAt, promise, clientVersion, identityVector, workset };
      entitlementEnsureFlights.set(key, created);
      flight = created;
    }
    const requestedWaitMs = options.waitMs ?? 3_000;
    const waitMs = Number.isFinite(requestedWaitMs) ? Math.max(0, requestedWaitMs) : 0;
    await waitForEntitlementEnsureFlight(flight, waitMs);
  } catch {
    // The shared management boundary must degrade to the last confirmed fail-closed projection.
  }
}

export function getCodexModelEntitlementStatus(
  config: Pick<OcxConfig, "codexAccounts">,
  now = Date.now(),
  clientVersion?: string | null,
): CodexModelEntitlementStatus {
  const version = resolveCodexEntitlementClientVersion(clientVersion);
  const identityOf = credentialIdentityResolver();
  const accounts = candidateAccountIds(config).flatMap(accountId => {
    const credentialIdentity = identityOf(accountId);
    return credentialIdentity ? [{ accountId, credentialIdentity }] : [];
  });
  if (accounts.length === 0) return { status: "unavailable" };

  const entries = accounts.map(({ accountId, credentialIdentity }) => ({
    accountId,
    credentialIdentity,
    entry: cachedAccountModels(accountId, version),
  }));
  const hasRefreshFlight = (accountId: string, credentialIdentity: string): boolean => {
    return [...entitlementEnsureFlights.values()].some(flight => (
      flight.clientVersion === version
      && flight.identityVector.get(accountId) === credentialIdentity
      && flight.workset.includes(accountId)
    ));
  };
  if (entries.some(({ accountId, credentialIdentity, entry }) => (
    entry
    && entry.credentialIdentity === credentialIdentity
    && entry.expiresAt <= now
    && hasRefreshFlight(accountId, credentialIdentity)
  ))) return { status: "expired-refresh-in-flight" };
  const live = entries.flatMap(({ credentialIdentity, entry }) => (
    entry && entry.credentialIdentity === credentialIdentity && entry.expiresAt > now ? [entry] : []
  ));
  // Deliberate failure-first aggregation keeps a partial Pool refresh failure visible.
  const failed = live.find(entry => entry.provenance && entry.provenance.kind !== "parsed-empty");
  if (failed?.provenance?.kind === "http-error") {
    return { status: "failed", reason: "http-error", httpStatus: failed.provenance.httpStatus };
  }
  if (failed?.provenance?.kind === "network-error") return { status: "failed", reason: "network-error" };
  if (failed?.provenance?.kind === "timeout") return { status: "failed", reason: "timeout" };
  if (failed?.provenance?.kind === "unparseable") return { status: "failed", reason: "unparseable" };
  if (live.some(entry => entry.provenance?.kind === "parsed-empty")) {
    return { status: "unconfirmed-empty" };
  }
  if (live.some(entry => entry.confirmed)) return { status: "fresh" };
  return { status: "unavailable" };
}

export function resetEntitlementFreshnessForTests(): void {
  negativeCredentialMemo.clear();
  entitlementEnsureFlights.clear();
}

/** Test-only snapshot for proving publication fences, which cache lookup intentionally masks. */
export function codexEntitlementNegativeMemoForTests(accountId: string): Readonly<NegativeCredentialMemo> | null {
  const memo = negativeCredentialMemo.get(accountId);
  return memo ? { ...memo } : null;
}
