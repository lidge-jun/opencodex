export type BrowserLaunch = "started" | "failed" | "skipped";

/** Narrow an untrusted response field; anything unexpected reads as unknown. */
export function parseBrowserLaunch(value: unknown): BrowserLaunch | undefined {
  return value === "started" || value === "failed" || value === "skipped" ? value : undefined;
}
