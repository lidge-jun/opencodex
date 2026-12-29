import { isReplyLabelLocale, type ReplyLabelSettings } from "../../combos/reply-label";
import { mutatePersistedConfig } from "../../config";
import { readConfigFileSnapshot } from "../../config/diagnostics";
import { adoptPersistedConfigField } from "../../config/live-reconcile";
import { ConfigWritePublishedError } from "../../config/persist-unlocked";
import { jsonResponse } from "../auth-cors";
import { managementBodyTooLargeResponse, readManagementJsonBody } from "./body";
import { hasHumanDashboardSession } from "./consent-session";
import type { ManagementContext } from "./context";
import { isPlainRecord } from "./shared";

function view(ctx: ManagementContext, status = 200): Response {
  const { enabled = false, locale = null } = ctx.config.routedReplyLabels ?? {};
  const response = jsonResponse({ enabled, locale }, status, ctx.req, ctx.config);
  response.headers.set("cache-control", "no-store");
  return response;
}

export async function handleReplyLabelRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config } = ctx;
  const allowed = hasHumanDashboardSession(ctx);
  const denied = () => jsonResponse({ error: "dashboard session required" }, 403, req, config);
  if (url.pathname === "/api/combo-reply-labels" && req.method === "GET") {
    return allowed ? view(ctx) : denied();
  }
  if (url.pathname === "/api/combo-reply-labels" && req.method === "PUT") {
    return allowed ? await writeSettings(ctx) : denied();
  }
  return null;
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

  // A language choice alone can never opt in, including when it races a
  // toggle from another browser. Only this field is patched under the config lock.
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
    // Advance the live-save baseline too, so a later unrelated save does not
    // replay this value over a newer preference on disk.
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
