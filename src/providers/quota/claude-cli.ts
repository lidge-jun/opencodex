/**
 * Claude Code (SDK) (`claude-cli`) quota projection helper.
 *
 * Kept strictly off the `src/providers/quota/` import cycle (zero runtime import from
 * `./report-cache` or `../quota.ts`) and free of static adapter/Keychain/child-process imports
 * so both `tests/ci-workflows/import-cycle-ratchet.test.ts` and `tests/lab/core-lab-boundary.test.ts`
 * remain clean while `src/providers/quota.ts` stays within its 558-line cap.
 */
import type { OcxConfig } from "../../types";
import type { ProviderQuota } from "../quota-types";
import {
  activeModelRefusals,
  claudeSignedInIdentity,
  listClaudeProfileUsageObservations,
  peekClaudeProfileUsageObservation,
  peekClaudeUsageObservation,
  type ClaudeProfileUsageObservation,
  type ClaudeUsageObservation,
} from "../claude-cli-usage-state";
import type {
  ProviderQuotaProbeResult,
  ProviderQuotaReport,
} from "./report-cache";

export interface ClaudeCliQuotaReportPrimitives {
  report: (provider: string, source: string, quota: ProviderQuota) => ProviderQuotaReport | null;
  accountReportCurrent: WeakMap<ProviderQuotaReport, () => boolean>;
  AUTHORITATIVE_EMPTY_QUOTA: Extract<ProviderQuotaProbeResult, symbol>;
  TERMINAL_QUOTA_FAILURE: Extract<ProviderQuotaProbeResult, symbol>;
}

/**
 * The quota for the provider-wide report. Its readers take the fullest window as the state of the whole
 * account, so the window of a model the CLI refuses is left out. The account rows still show that limit.
 */
function accountWideQuota(observation: ClaudeUsageObservation & { quota: ProviderQuota }): ProviderQuota {
  const refused = Object.keys(activeModelRefusals([observation], Date.now()).modelRefusals ?? {});
  const { customWindows, ...quota } = observation.quota;
  const kept = customWindows?.filter(window => window.scope !== "model"
    || !refused.some(family => window.label.toLowerCase().includes(family)));
  return kept?.length ? { ...quota, customWindows: kept } : quota;
}

/**
 * Bind `claude-cli` observed-quota helpers to `report-cache` primitives supplied lazily by the
 * caller (`vendor-probes-oauth.ts`), breaking the static edge back into `report-cache.ts` while
 * avoiding top-level TDZ reads when `report-cache.ts` initializes after `vendor-probes-oauth.ts`.
 */
export function createClaudeCliObservedQuotaHelpers(getPrimitives: () => ClaudeCliQuotaReportPrimitives) {
  /** Resolve against the latest recorded identity without accessing credentials or probing. */
  function heldClaudeCliObservedQuota(provider: string): ProviderQuotaProbeResult {
    const { report, accountReportCurrent, AUTHORITATIVE_EMPTY_QUOTA } = getPrimitives();
    const identity = claudeSignedInIdentity();
    if (!identity) return AUTHORITATIVE_EMPTY_QUOTA;
    const observation = peekClaudeUsageObservation({ identity });
    if (!observation?.quota) return AUTHORITATIVE_EMPTY_QUOTA;
    const quota = accountWideQuota({ ...observation, quota: observation.quota });
    const built = report(provider, `${provider}:subscription-observation`, quota);
    if (!built) return AUTHORITATIVE_EMPTY_QUOTA;
    // Tagged here rather than inside report(), which every probed path shares.
    const row = { ...built, observed: true };
    accountReportCurrent.set(row, () => claudeSignedInIdentity() === identity);
    return row;
  }

  /**
   * Refresh the local sign-in identity for `claude-cli` and return its observed subscription quota row.
   * Never issues an upstream HTTP fetch inside `/api/provider-quotas`: upstream 0-turn probing runs
   * via `usage-admission.ts` (default-ON auto quota probe) and `/api/claude-cli/accounts` refresh.
   */
  async function fetchClaudeCliObservedQuota(
    provider: string,
    forceRefresh: boolean,
  ): Promise<ProviderQuotaProbeResult> {
    // Lazy: keeps Keychain and child-process readers off the core import path.
    const { currentClaudeIdentityKey } = await import("../../adapters/claude-cli/usage-admission");
    await currentClaudeIdentityKey(forceRefresh);
    return heldClaudeCliObservedQuota(provider);
  }

  /** Refresh only Claude CLI rows in a held response; other providers keep their cached readings. */
  function refreshHeldClaudeCliReports(
    config: OcxConfig,
    reports: ProviderQuotaReport[],
  ): ProviderQuotaReport[] {
    const { AUTHORITATIVE_EMPTY_QUOTA, TERMINAL_QUOTA_FAILURE } = getPrimitives();
    const claude = Object.entries(config.providers)
      .filter(([, provider]) => provider.adapter === "claude-cli" && provider.disabled !== true);
    if (!claude.length) return reports;
    const names = new Set(claude.map(([name]) => name));
    const current = claude
      .map(([name]) => heldClaudeCliObservedQuota(name))
      .filter((item): item is ProviderQuotaReport =>
        item !== null && item !== TERMINAL_QUOTA_FAILURE && item !== AUTHORITATIVE_EMPTY_QUOTA,
      );
    return [...reports.filter(item => !names.has(item.provider)), ...current];
  }

  /**
   * Before the provider-report cache fast path: re-read the Claude Code sign-in (bounded by the
   * admission's one-minute identity cache) so a cached Claude CLI row stops being current within a
   * minute of a sign-out or account switch. Returns undefined when no `claude-cli` provider is enabled.
   */
  function refreshClaudeCliSignIn(config: OcxConfig): Promise<unknown> | undefined {
    if (!Object.values(config.providers).some(provider => provider.adapter === "claude-cli" && provider.disabled !== true)) {
      return undefined;
    }
    return import("../../adapters/claude-cli/usage-admission").then(admission => admission.currentClaudeIdentityKey());
  }

  return {
    fetchClaudeCliObservedQuota,
    heldClaudeCliObservedQuota,
    refreshHeldClaudeCliReports,
    refreshClaudeCliSignIn,
  };
}

/** Read-only per-profile quota summary for management routes and diagnostics. */
export function readClaudeCliProfileQuotaMap(
  deps: { statePath?: string } = {},
): Record<string, ClaudeProfileUsageObservation> {
  return listClaudeProfileUsageObservations(deps);
}

/** Read-only quota observation for a single named or default profile. */
export function readClaudeCliProfileQuota(
  profileName: string,
  deps: { statePath?: string } = {},
): ClaudeProfileUsageObservation | null {
  return peekClaudeProfileUsageObservation(profileName, deps);
}

export interface ClaudeNamedProfileReading {
  name: string;
  label?: string;
  observation: ClaudeProfileUsageObservation;
}

/**
 * The selected profile, and the saved usage of every named one for the account signed in to it now.
 * Reads files only: no Keychain access, process or request, so a profile whose files do not name its
 * account has no reading.
 */
export async function listNamedClaudeProfileReadings(
  deps: { configDir?: string; statePath?: string } = {},
): Promise<{ selected: string; readings: ClaudeNamedProfileReading[] }> {
  const observations = readClaudeCliProfileQuotaMap({ statePath: deps.statePath });
  const { listClaudeCliProfiles, readClaudeCliSettings } = await import("../../adapters/claude-cli/account-profiles");
  const { selected } = readClaudeCliSettings(deps.configDir);
  const readings = listClaudeCliProfiles({ configDir: deps.configDir }).flatMap(profile => {
    const observation = observations[profile.name];
    if (profile.isDefault || !profile.accountKey || observation?.identity !== profile.accountKey) return [];
    return [{
      name: profile.name,
      ...(profile.label ? { label: profile.label } : {}),
      observation,
    }];
  });
  return { selected, readings };
}
