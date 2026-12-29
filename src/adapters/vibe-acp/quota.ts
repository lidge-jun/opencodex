/**
 * Unified quota projection adapter for `Mistral Vibe (ACP)` (`vibe-acp`). Surfaces isolated Vibe
 * profiles with D18 display labels (CLI-reported identity -> optional label -> profile slug), live
 * 429 allowance exhaustion cooldown windows, and `needs_login` auth state.
 */
import { readVibeAcpSettings } from "./settings";
import { getConfigDir } from "../../config/paths";
import { remainingPercentFromFraction, usedPercentFromFraction } from "../../providers/quota-unified/types";
import type { UnifiedAccountQuota, UnifiedQuotaWindow } from "../../providers/quota-unified/unified-projection";
import {
  getVibeProfileCooldownUntil,
  getVibeProfileRuntimeState,
  isVibeProfileNeedsLogin,
  vibeSelectedProfile,
  listEligibleVibePoolProfiles,
} from "./pool";
import {
  listVibeProfileNames,
  readVibeProfilesMeta,
  vibeProfileDisplayLabel,
  vibeProfileRoot,
} from "./profiles";

export const VIBE_ACP_QUOTA_SOURCE = "vibe-acp:observation";

export interface VibeAcpUnifiedProjection {
  accounts: UnifiedAccountQuota[];
  windows: UnifiedQuotaWindow[];
  observed: boolean;
  source?: string;
  updatedAt?: number;
}

export function projectVibeAcpUnifiedQuota(options: {
  now?: number;
  configDir?: string;
  profileRoot?: string;
  maskEmails?: boolean;
} = {}): VibeAcpUnifiedProjection {
  const now = options.now ?? Date.now();
  const configDir = options.configDir ?? getConfigDir();
  const root = options.profileRoot ?? vibeProfileRoot();

  const names = listVibeProfileNames(root);
  const settings = readVibeAcpSettings(configDir);
  const selected = vibeSelectedProfile(configDir, settings);
  const metaMap = readVibeProfilesMeta(configDir);

  let latestObservedAt: number | undefined;
  let activeWindows: UnifiedQuotaWindow[] = [];
  let anyObserved = false;

  const accounts: UnifiedAccountQuota[] = names.map(name => {
    const state = getVibeProfileRuntimeState(name, configDir);
    const cooldownUntil = getVibeProfileCooldownUntil(name, now, configDir);
    const needsReauth = isVibeProfileNeedsLogin(name, now, configDir);
    const windows: UnifiedQuotaWindow[] = [];

    if (cooldownUntil !== null) {
      windows.push({
        id: `vibe-acp:${name}:allowance`,
        kind: "custom",
        label: "Vibe allowance",
        usedPercent: 100,
        remainingPercent: 0,
        resetAt: cooldownUntil,
        rejected: true,
      });
    } else if (
      typeof state?.remainingFraction === "number"
      && Number.isFinite(state.remainingFraction)
      && (state.resetAtMs === undefined || state.resetAtMs > now)
    ) {
      const clampedFraction = Math.max(0, Math.min(1, state.remainingFraction));
      const usedPercent = usedPercentFromFraction(clampedFraction);
      const remainingPercent = remainingPercentFromFraction(clampedFraction) ?? 0;
      windows.push({
        id: `vibe-acp:${name}:allowance`,
        kind: "custom",
        label: "Vibe allowance",
        usedPercent,
        remainingPercent,
        ...(state.resetAtMs !== undefined ? { resetAt: state.resetAtMs } : {}),
        ...(usedPercent >= 100 ? { rejected: true } : {}),
      });
    }

    if (state?.observedAt !== undefined) {
      anyObserved = true;
      if (latestObservedAt === undefined || state.observedAt > latestObservedAt) {
        latestObservedAt = state.observedAt;
      }
    }
    if (name === selected) {
      activeWindows = windows;
    }

    return {
      accountId: name,
      label: vibeProfileDisplayLabel(name, metaMap[name], options.maskEmails),
      active: name === selected,
      paused: false,
      needsReauth,
      quotaMode: "passive",
      ...(state?.observedAt !== undefined ? { updatedAt: state.observedAt } : {}),
      windows,
    };
  });

  // Only include provider-level windows when the selected profile has an active observation or
  // when every eligible signed-in profile is in cooldown (all-cooled provider state).
  const { usableProfiles } = listEligibleVibePoolProfiles({ profileRoot: root, configDir, now });
  const usableAccounts = accounts.filter(account => usableProfiles.includes(account.accountId));
  const allCooled = usableAccounts.length > 0 && usableAccounts.every(account =>
    account.windows.some(window => window.rejected === true),
  );
  const providerWindows = activeWindows.length > 0
    ? activeWindows
    : allCooled
      ? usableAccounts[0]!.windows
      : [];

  return {
    accounts,
    windows: providerWindows,
    observed: anyObserved,
    ...(anyObserved ? { source: VIBE_ACP_QUOTA_SOURCE } : {}),
    ...(latestObservedAt !== undefined ? { updatedAt: latestObservedAt } : {}),
  };
}
