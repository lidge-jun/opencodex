export const COMBO_SPEED_TIERS = ["fast", "ultrafast"] as const;
export type OcxComboSpeedTier = typeof COMBO_SPEED_TIERS[number];

export function isComboSpeedTiers(value: unknown): value is OcxComboSpeedTier[] {
  if (!Array.isArray(value) || value.length > COMBO_SPEED_TIERS.length) return false;
  for (const tier of value) {
    if (tier !== "fast" && tier !== "ultrafast") return false;
  }
  return new Set(value).size === value.length;
}
