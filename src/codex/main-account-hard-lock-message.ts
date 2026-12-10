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
    const reset = window.resetAt !== undefined && Number.isFinite(window.resetAt) && window.resetAt > now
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
  return lead + check + remedy;
}
