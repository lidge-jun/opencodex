import { jsonResponse } from "../auth-cors";
import { readManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";
import type { ManagementContext } from "./context";
import { requireDesktopAuthorization } from "./desktop-authorization";

const PATH = "/api/codex/desktop-compatibility/settings";
export async function handleDesktopCompatibilitySettingsRoutes(ctx: ManagementContext): Promise<Response | null> {
  if (ctx.url.pathname !== PATH) return null;
  if (ctx.req.method !== "GET" && ctx.req.method !== "POST") return jsonResponse({ error: "method_not_allowed" }, 405);
  if (ctx.req.method === "POST") { const denied = requireDesktopAuthorization(ctx); if (denied) return denied; }
  let update: { startOnProxyStart: boolean; routedProviderUnlock?: boolean; revision: string } | undefined;
  if (ctx.req.method === "POST") {
    let body: unknown;
    try { body = await readManagementJsonBody(ctx.req); }
    catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid_json" }, 400); }
    if (!body || typeof body !== "object" || Array.isArray(body)) return jsonResponse({ error: "invalid_request" }, 400);
    const value = body as Record<string, unknown>;
    if (Object.keys(value).some(key => !["startOnProxyStart", "routedProviderUnlock", "revision", "confirmed"].includes(key)) || value.confirmed !== true
      || (value.routedProviderUnlock !== undefined && typeof value.routedProviderUnlock !== "boolean")
      || typeof value.startOnProxyStart !== "boolean" || typeof value.revision !== "string" || !/^[a-f0-9]{64}$/.test(value.revision)) return jsonResponse({ error: "invalid_request" }, 400);
    update = { startOnProxyStart: value.startOnProxyStart, revision: value.revision,
      ...(value.routedProviderUnlock === undefined ? {} : { routedProviderUnlock: value.routedProviderUnlock as boolean }) };
  }
  const module = ctx.deps.desktopStartupSettings ? null : await import("../../codex/desktop-compatibility/startup-settings");
  if (ctx.req.method === "POST") { const denied = requireDesktopAuthorization(ctx); if (denied) return denied; }
  const service = ctx.deps.desktopStartupSettings ?? module!.createDesktopStartupSettings({ liveConfig: ctx.config });
  try { return jsonResponse({ ok: true, settings: update ? service.set(update.startOnProxyStart, update.revision, update.routedProviderUnlock) : service.status() }); }
  catch (error) {
    const code = error instanceof Error ? error.message.replace(/^desktop_compatibility_settings_/, "") : "operation_unconfirmed";
    return jsonResponse({ ok: false, error: ["unavailable", "invalid", "changed", "invalid_request"].includes(code) ? `settings_${code}` : "settings_operation_unconfirmed" }, 409);
  }
}
