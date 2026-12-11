/** Session-owned dashboard seeds, including Startup's fallback page cache. */
const PREFIXES = [
  "ocx.startup-checklist.v1:", "ocx.startup.page.v1:", "ocx.home.config-summary.v1:",
  "ocx.home.health.v1:", "ocx.home.usage7d.v1:", "ocx.setup.usageAll.v1:",
  "ocx.home.failures.v1:", "ocx.telemetry-profile.status.v1:", "ocx.telemetry-profile.rank.v1:",
];

export function purgeHomeSessionCaches(): void {
  try {
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const key = sessionStorage.key(i);
      if (key && PREFIXES.some(prefix => key.startsWith(prefix))) sessionStorage.removeItem(key);
    }
  } catch { /* Storage may be unavailable. */ }
}
