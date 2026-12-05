import { canonicalFastTierMarker, type ResolvedFastPolicy } from "../providers/fastwire";
import type { OcxComboSpeedTier, OcxComboTarget, OcxConfig } from "../types";
import { getCombo } from "./types";

const STANDARD_ONLY: readonly OcxComboSpeedTier[] = Object.freeze([]);

export function comboHasSpeedPolicy(targets: readonly OcxComboTarget[]): boolean {
  return targets.some(target => target.speedTiers !== undefined);
}

/** Undefined keeps legacy behavior. Once configured, an unset target permits only standard speed. */
export function targetSpeedTiersForCombo(
  targets: readonly OcxComboTarget[],
  target: OcxComboTarget,
  changedProvider = false,
): readonly OcxComboSpeedTier[] | undefined {
  const targetTiers = changedProvider ? undefined : target.speedTiers;
  return targetTiers ?? (comboHasSpeedPolicy(targets) ? STANDARD_ONLY : undefined);
}

/** A router-collapsed Combo skips the dispatch loop but keeps its selected target. */
export function routeComboSpeedTiers(
  config: Pick<OcxConfig, "combos">,
  pick: { comboId: string; target: OcxComboTarget } | undefined,
  changedProvider?: boolean,
): readonly OcxComboSpeedTier[] | undefined {
  if (!pick) return undefined;
  const combo = getCombo(config, pick.comboId);
  return combo && targetSpeedTiersForCombo(combo.targets, pick.target, changedProvider);
}

/** Use the provider wire only to recognize alternative spellings of a caller's speed request. */
export function comboBlocksSpeedTier(
  allowed: readonly OcxComboSpeedTier[] | undefined,
  fastMode: boolean | undefined,
  callerTier: string | undefined,
  wire?: ResolvedFastPolicy["fastWire"],
): boolean {
  if (allowed === undefined) return false;
  let requested = canonicalFastTierMarker(callerTier);
  if (requested === undefined && callerTier !== undefined && wire?.kind === "service-tier") {
    const { ultrafast, priority } = wire.canonicalToWire;
    if (callerTier === ultrafast) requested = "ultrafast";
    else if (callerTier === priority) requested = "priority";
  }
  if (requested && !allowed.includes(requested === "priority" ? "fast" : requested)) return true;
  return fastMode === true && !allowed.includes("fast");
}
