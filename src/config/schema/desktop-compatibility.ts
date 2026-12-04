import * as z from "zod/v4";
/**
 * Startup resumes observation. `routedProviderUnlock` additionally starts the standing policy that
 * corrects the usage gate only while another provider has usage. Certificate trust, app launch and
 * the short account-wide trial are never saved here.
 */
export const desktopCompatibilitySchema = z.object({ startOnProxyStart: z.boolean(), routedProviderUnlock: z.boolean().optional() }).strict();
export function desktopCompatibilityConfigError(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const setting = (value as Record<string, unknown>).desktopCompatibility;
  return setting === undefined || desktopCompatibilitySchema.safeParse(setting).success
    ? null : "schema_invalid: desktopCompatibility: requires boolean startOnProxyStart and optional boolean routedProviderUnlock";
}
