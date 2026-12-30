/** Mistral budget windows the reset detector may keep while their percent is unknown. */
export function mistralUnknownBudgetWindows(
  quota: { unknownBudgetWindows?: ReadonlyArray<{ label: string; resetAt?: number }> },
): { window: string; resetAt: number }[] {
  return (quota.unknownBudgetWindows ?? []).flatMap(entry => {
    const match = /^(API budget|Vibe budget)(?: \((?:FREE|INDIVIDUAL|EDU|TEAM)\))?$/.exec(entry.label);
    return match && typeof entry.resetAt === "number" && Number.isFinite(entry.resetAt) && entry.resetAt > 0
      ? [{ window: `custom:${match[1]}`, resetAt: entry.resetAt }]
      : [];
  });
}
