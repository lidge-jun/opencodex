import { orcaLauncher } from "../../clients/orca/launcher";
import { desktopGuiOrigin, hasDesktopForwardingHeaders } from "../../lib/desktop-gui-origin";
import { jsonResponse } from "../auth-cors";
import { readManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";
import { hasHumanDashboardSession } from "./consent-session";
import { managementInferencePort, type ManagementContext } from "./context";

function localSession(ctx: ManagementContext) {
  const { req, config, url } = ctx;
  return hasHumanDashboardSession(ctx)
    && (ctx.guiSessionIssuance === "loopback" || ctx.guiSessionIssuance === "pairing")
    && ctx.trustedLoopbackIngress && !hasDesktopForwardingHeaders(req)
    && (config.hostname ?? "127.0.0.1") === "127.0.0.1"
    && managementInferencePort(ctx) === config.port
    && desktopGuiOrigin(config, url.origin) === url.origin
    && (req.method === "GET" || req.headers.get("origin") === url.origin)
    && ctx.sessionControl?.isCurrent(req, config) === true;
}

export async function handleOrcaRoutes(ctx: ManagementContext, launcher = orcaLauncher): Promise<Response | null> {
  const { req, url } = ctx;
  let action: "status" | "save" | "launch";
  if (url.pathname === "/api/orca/route" && req.method === "GET") {
    action = "status";
  } else if (url.pathname === "/api/orca/route" && req.method === "PUT") {
    action = "save";
  } else if (url.pathname === "/api/orca/launch" && req.method === "POST") {
    action = "launch";
  } else {
    return null;
  }
  const denied = () => jsonResponse({ error: "local_dashboard_required" }, 403);
  const invalid = () => jsonResponse({ error: "invalid_request" }, 400);
  if (!localSession(ctx)) return denied();
  if (url.search) return invalid();
  try {
    if (!launcher.supported()) return action === "status"
      ? jsonResponse({ supported: false })
      : jsonResponse({ error: "unsupported" }, 409);
    if (action === "status") return jsonResponse({ supported: true, enabled: launcher.read() });
    if (req.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") return invalid();
    let body;
    try { body = await readManagementJsonBody(req); }
    catch (error) { rethrowManagementBodyTooLarge(error); return invalid(); }
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 1
      || !("enabled" in body) || typeof body.enabled !== "boolean") return invalid();
    if (!localSession(ctx)) return denied();
    const enabled = body.enabled;
    if (action === "save") {
      launcher.save(enabled);
      return jsonResponse({ supported: true, enabled });
    }
    const result = await launcher.launch(enabled, managementInferencePort(ctx), () => localSession(ctx));
    if (result === "forbidden") return denied();
    if (result !== "started") return jsonResponse({ error: result }, 409);
    return jsonResponse({ started: true, enabled }, 202);
  } catch (error) {
    rethrowManagementBodyTooLarge(error);
    return jsonResponse({ error: "orca_unavailable" }, 503);
  }
}
