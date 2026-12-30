import { dashboardRememberHttpOriginsSchema, parseDashboardRememberHttpOrigins } from "./dashboard-remember-http";
import { dashboardTrustedProxySchema, parseDashboardTrustedProxy } from "./dashboard-trusted-proxy";

/** Load schema: a malformed hand edit disables only that opt-in, so Remember stays direct HTTPS or loopback. */
export const dashboardAccessSchemaFields = {
  dashboardTrustedProxy: dashboardTrustedProxySchema.optional().catch(undefined),
  dashboardRememberHttpOrigins: dashboardRememberHttpOriginsSchema.optional().catch(undefined),
};

const PARSERS = {
  dashboardTrustedProxy: parseDashboardTrustedProxy,
  dashboardRememberHttpOrigins: parseDashboardRememberHttpOrigins,
};

/** Loading drops a malformed value (#8338); a live write gets the reason instead. */
export function dashboardAccessConfigError(value: unknown): string | null {
  if (value === null || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  for (const [key, parse] of Object.entries(PARSERS)) {
    if (!Object.hasOwn(raw, key) || raw[key] === undefined) continue;
    const parsed = parse(raw[key]);
    if (typeof parsed === "string") return `schema_invalid: ${key}: ${parsed}`;
  }
  return null;
}
