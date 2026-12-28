import { z } from "zod";

/**
 * `dashboardRememberHttpOrigins`: the exact plain-HTTP origins at which a standalone dashboard may
 * still remember devices. Pure parsing shared by the load schema, the live-write check and the
 * request path, so every reader applies the same rules.
 *
 * Only a private-network (RFC 1918) IPv4 literal is accepted. A host name is refused because DNS
 * decides where it points, and a public address because its plaintext leaves the local network.
 */
export const MAX_DASHBOARD_REMEMBER_HTTP_ORIGINS = 16;

/** Checked on the raw text: the URL parser would fold `/dir/..` into a bare origin. */
const BARE_HTTP_ORIGIN = /^http:\/\/[^/\\?#@\s]+\/?$/i;
const PRIVATE_IPV4 = /^(?:10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d{1,3}\.\d{1,3}$/;

/** The canonical origins, or the reason the setting is unusable. */
export function parseDashboardRememberHttpOrigins(value: unknown): ReadonlySet<string> | string {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_DASHBOARD_REMEMBER_HTTP_ORIGINS) {
    return `must list 1 to ${MAX_DASHBOARD_REMEMBER_HTTP_ORIGINS} origins`;
  }
  const origins = new Set<string>();
  for (const entry of value) {
    let url: URL;
    if (typeof entry !== "string") return "each entry must be one exact http origin";
    try { url = new URL(entry); } catch { return "each entry must be one exact http origin"; }
    if (url.protocol !== "http:") return "each origin must use http (an https origin needs no entry)";
    if (!BARE_HTTP_ORIGIN.test(entry)) {
      return "each entry must be an origin without credentials, path, query, or fragment";
    }
    // The URL parser canonicalizes other IPv4 spellings (0x0a.0.0.1) before this check sees them.
    if (!PRIVATE_IPV4.test(url.hostname)) {
      return "each origin must name a private IPv4 address (10.0.0.0/8, 172.16.0.0/12 or 192.168.0.0/16), not a host name";
    }
    origins.add(url.origin);
  }
  return origins;
}

/** Load schema: keeps the operator's spelling and refuses anything the parser refuses. */
export const dashboardRememberHttpOriginsSchema = z.unknown().superRefine((value, ctx) => {
  const parsed = parseDashboardRememberHttpOrigins(value);
  if (typeof parsed === "string") ctx.addIssue({ code: "custom", message: parsed });
}) as unknown as z.ZodType<string[]>;
