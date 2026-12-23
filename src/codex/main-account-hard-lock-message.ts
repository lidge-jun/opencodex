import { isValidDateTimestampMs } from "./quota-types";

export interface MainHardLockRefusalDetails {
  windows: Array<{ kind: "short" | "long"; period: "short" | "weekly" | "monthly"; percent?: number; threshold: number; resetAt?: number }>;
  mode: "pool" | "direct";
  recheck: "not-needed" | "still-blocked" | "failed" | "skipped";
}

/** Produce local guidance without incorporating account identifiers or upstream text. */
export function formatMainHardLockMessage(details: MainHardLockRefusalDetails, now: number): string {
  const bounded = (value: number) => Math.max(0, Math.min(100, Number.isFinite(value) ? value : 0));
  const windows = details.windows.map(window => {
    const name = window.period === "short" ? "5-hour" : window.period;
    const reading = window.percent === undefined ? "has unknown usage" : `is at ${bounded(window.percent)}%`;
    const reset = isValidDateTimestampMs(window.resetAt) && window.resetAt > now
      ? `resets at ${new Date(window.resetAt).toISOString().replace(".000Z", "Z")}` : "reset time unknown";
    return `the ${name} window ${reading} (protection threshold ${bounded(window.threshold)}%), ${reset}`;
  });
  const lead = `OpenCodex paused the ChatGPT main account to keep it below its usage limit: ${windows.join("; ")}.`;
  const check = details.recheck === "still-blocked" ? " A fresh usage check confirmed it."
    : details.recheck === "failed" || details.recheck === "skipped"
      ? " OpenCodex could not re-check usage just now, so this uses the last reading." : "";
  const remedy = details.mode === "pool"
    ? " Another pool account will be used when one is eligible; you can also turn off main-account protection in Settings."
    : " Set a fallback model for the main-account lock, switch to Pool mode, or turn off main-account protection in Settings.";
  // The unlock is per window and ends at that window's reset (or an OpenCodex restart).
  const kinds = new Set(details.windows.map(window => window.kind));
  const target = kinds.size > 1 ? "both" : kinds.has("short") ? "short" : "long";
  const unlock = details.windows.length === 0 ? "" : target === "both"
    ? " You can also allow both windows up to 100% until their reset from the main account card or with `ocx system settings --main-account-hard-lock-unlock both`."
    : " You can also allow this window up to 100% until its reset from the main account card or with `ocx system settings --main-account-hard-lock-unlock " + target + "`.";
  return lead + check + remedy + unlock;
}
