import type { MainAccountHardLockStatus } from "./hooks/useCodexAccountPool";
import { isValidDateTimestampMs } from "../../src/codex/quota-types";

type WindowStatus = NonNullable<MainAccountHardLockStatus["windows"]>[number];
type Override = NonNullable<MainAccountHardLockStatus["overrides"]>[number];
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const date = (value: unknown): value is number => isValidDateTimestampMs(value);
const kind = (value: unknown): value is "short" | "long" => value === "short" || value === "long";

export function parseHardLockWindows(value: unknown): WindowStatus[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item): WindowStatus[] => {
    if (!record(item) || !kind(item.kind) || !["short", "weekly", "monthly"].includes(String(item.period))
      || !["ready", "blocked", "unknown", "reset-passed", "unlocked"].includes(String(item.state))
      || !finite(item.threshold) || item.threshold < 0 || item.threshold > 100) return [];
    return [{ kind: item.kind, period: item.period as WindowStatus["period"], state: item.state as WindowStatus["state"], threshold: item.threshold,
      ...(finite(item.percent) && item.percent >= 0 && item.percent <= 100 ? { percent: item.percent } : {}),
      ...(date(item.resetAt) ? { resetAt: item.resetAt } : {}),
      ...(["override", "use-remaining", "credits"].includes(String(item.unlockedBy)) ? { unlockedBy: item.unlockedBy as WindowStatus["unlockedBy"] } : {}) }];
  });
}

export function parseHardLockOverrides(value: unknown): Override[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item): Override[] => {
    if (!record(item) || !kind(item.window) || !date(item.expiresAt)) return [];
    return [{ window: item.window, expiresAt: item.expiresAt, ...(date(item.resetAt) ? { resetAt: item.resetAt } : {}), ...(item.suspended === true ? { suspended: true } : {}) }];
  });
}
