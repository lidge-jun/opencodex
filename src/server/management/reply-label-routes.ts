import { isReplyLabelLocale, type ReplyLabelSettings } from "../../combos/reply-label";
import { mutatePersistedConfig } from "../../config";
import { readConfigFileSnapshot } from "../../config/diagnostics";
import { adoptPersistedConfigField } from "../../config/live-reconcile";
import { ConfigWritePublishedError } from "../../config/persist-unlocked";
import { jsonResponse } from "../auth-cors";
import { managementBodyTooLargeResponse, readManagementJsonBody } from "./body";
import { hasHumanDashboardSession } from "./consent-session";
import type { ManagementContext } from "./context";
import { dispatchManagementRoute } from "./route-dispatcher";
import { isPlainRecord } from "./request-input";

export const REPLY_LABEL_PATH = "/api/combo-reply-labels";

function view(ctx: ManagementContext, status = 200): Response {
  const { enabled = false, locale = null } = ctx.config.routedReplyLabels ?? {};
  const response = jsonResponse({ enabled, locale }, status, ctx.req, ctx.config);
  response.headers.set("cache-control", "no-store");
  return response;
}

function dashboardOnly(handle: (ctx: ManagementContext) => Response | Promise<Response>) {
  return (ctx: ManagementContext) => hasHumanDashboardSession(ctx)
    ? handle(ctx)
    : jsonResponse({ error: "dashboard session required" }, 403, ctx.req, ctx.config);
}

export function handleRouteFamily(ctx: ManagementContext): Promise<Response | null> {
  return dispatchManagementRoute(ctx, [
    { method: "GET", path: REPLY_LABEL_PATH, handle: dashboardOnly(routeCtx => view(routeCtx)) },
    { method: "PUT", path: REPLY_LABEL_PATH, handle: dashboardOnly(writeSettings) },
  ]);
}

async function writeSettings(ctx: ManagementContext): Promise<Response> {
  const { req, config } = ctx;
  let body: unknown;
  const invalid = () => jsonResponse({ error: "invalid reply label preference" }, 400, req, config);
  try {
    body = await readManagementJsonBody(req);
  } catch (error) {
    return managementBodyTooLargeResponse(error, req, config) ?? invalid();
  }
  if (!isPlainRecord(body) || !isReplyLabelLocale(body.locale)) return invalid();
  const { locale, enabled, expectedEnabled } = body;
  const languageOnly = Object.keys(body).length === 1;
  if (!languageOnly && (Object.keys(body).length !== 3 || typeof enabled !== "boolean"
    || typeof expectedEnabled !== "boolean" || enabled === expectedEnabled)) return invalid();

  try {
    const outcome = mutatePersistedConfig<{ settings?: ReplyLabelSettings; conflict: boolean }>(persisted => {
      const current = persisted.routedReplyLabels;
      const conflict = !languageOnly && (current?.enabled ?? false) !== expectedEnabled;
      if (conflict || (languageOnly && (!current?.enabled || current.locale === locale))) {
        return { changed: false, value: { settings: current, conflict } };
      }
      const settings = { enabled: languageOnly || enabled === true, locale };
      persisted.routedReplyLabels = settings;
      return { changed: true, value: { settings, conflict: false } };
    });
    if (outcome.status === "unavailable") return jsonResponse({ error: "config unavailable" }, 409, req, config);
    const { settings, conflict } = outcome.value;
    adoptPersistedConfigField(config, "routedReplyLabels", settings);
    return view(ctx, conflict ? 409 : 200);
  } catch (error) {
    if (error instanceof ConfigWritePublishedError) {
      const { diagnostics } = readConfigFileSnapshot({ passive: true });
      if (diagnostics.source === "file") {
        adoptPersistedConfigField(config, "routedReplyLabels", diagnostics.config.routedReplyLabels);
      }
    }
    throw error;
  }
}
