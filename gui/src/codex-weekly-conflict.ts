import { formatQuotaPercent } from "./quota-summary";
import type { TFn } from "./i18n/translation-context";
import { parseWeeklyWindowConflicts, type WeeklyWindowObservation } from "../../src/codex/quota-window-conflict";

export function weeklyWindowConflictText(value: unknown, t: TFn, locale: string): string | undefined {
  const conflict = parseWeeklyWindowConflicts(value)?.[0];
  if (!conflict) return undefined;
  const at = (ms: number) => new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(ms));
  const window = (observation: WeeklyWindowObservation) =>
    `${formatQuotaPercent(observation.usedPercent, t)} → ${at(observation.resetAtMs)} (${observation.source}, ${at(observation.observedAt)})`;
  return t("codexAuth.weeklyConflict", { first: window(conflict.windows[0]), second: window(conflict.windows[1]) });
}
