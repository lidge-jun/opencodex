/**
 * Management API routes for the opt-in Session Inspector dashboard surface.
 */
import {
  clearCapturedSessions,
  deleteCapturedSession,
  hasRemainingSession,
  getCapturedSessionDetail,
  getCapturedSessionTurn,
  getSessionInspectorSettingsState,
  listCapturedSessions,
  updateSessionInspectorSettings,
} from "../../session-inspector/store";
import type { SessionInspectorSettings } from "../../session-inspector/types";
import { SnapshotRemovalUnsupported, supportsSnapshotRemoval } from "../../session-inspector/snapshot-removal";
import { jsonResponse } from "../auth-cors";
import { readManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";
import type { ManagementContext } from "./context";

function decodePathSegment(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw).trim();
    return decoded.length > 0 && !decoded.includes("/") && !decoded.includes("\\") && decoded !== ".."
      ? decoded
      : null;
  } catch {
    return null;
  }
}

export async function handleSessionInspectorRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config } = ctx;

  if (url.pathname === "/api/session-inspector/settings" && req.method === "GET") {
    return jsonResponse(getSessionInspectorSettingsState(), 200, req, config);
  }

  if (url.pathname === "/api/session-inspector/settings" && req.method === "PUT") {
    let raw: unknown;
    try {
      raw = await readManagementJsonBody(req);
    } catch (error) {
      rethrowManagementBodyTooLarge(error);
      return jsonResponse({ error: "invalid JSON body" }, 400, req, config);
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return jsonResponse({ error: "settings payload must be an object" }, 400, req, config);
    }
    const body = raw as Record<string, unknown>;
    const patch: Partial<SessionInspectorSettings> = {};
    for (const key of ["enabled", "persistToDisk", "redactSecrets"] as const) {
      if (body[key] === undefined) continue;
      if (typeof body[key] !== "boolean") {
        return jsonResponse({ error: `${key} must be a boolean` }, 400, req, config);
      }
      patch[key] = body[key];
    }
    for (const key of ["maxSessions", "maxTurnsPerSession", "maxDiskMb"] as const) {
      if (body[key] === undefined) continue;
      if (typeof body[key] !== "number" || !Number.isFinite(body[key])) {
        return jsonResponse({ error: `${key} must be a finite number` }, 400, req, config);
      }
      patch[key] = body[key];
    }
    if (Object.keys(patch).length === 0) {
      return jsonResponse({ error: "provide at least one session-inspector setting" }, 400, req, config);
    }
    try {
      return jsonResponse(updateSessionInspectorSettings(patch), 200, req, config);
    } catch (error) {
      if (error instanceof SnapshotRemovalUnsupported) {
        return jsonResponse({ error: "session_count_trim_unsupported" }, 501, req, config);
      }
      throw error;
    }
  }

  if (url.pathname === "/api/session-inspector/sessions" && req.method === "GET") {
    const query = url.searchParams.get("q") ?? undefined;
    const activeOnly = url.searchParams.get("active") === "1" || url.searchParams.get("active") === "true";
    const sessions = listCapturedSessions({ query, activeOnly });
    return jsonResponse({
      generatedAt: Date.now(),
      settings: getSessionInspectorSettingsState(),
      sessions,
    }, 200, req, config);
  }

  if (url.pathname === "/api/session-inspector/clear" && req.method === "POST") {
    let cleared: number;
    try {
      cleared = clearCapturedSessions();
    } catch (error) {
      if (error instanceof SnapshotRemovalUnsupported) {
        return jsonResponse({ error: "session_clear_unsupported" }, 501, req, config);
      }
      return jsonResponse({ error: "session_clear_failed" }, 500, req, config);
    }
    return jsonResponse({ ok: true, cleared, settings: getSessionInspectorSettingsState() }, 200, req, config);
  }

  const turnMatch = /^\/api\/session-inspector\/sessions\/([^/]+)\/turns\/([^/]+)$/.exec(url.pathname);
  if (turnMatch && req.method === "GET") {
    const sessionId = decodePathSegment(turnMatch[1]!);
    const turnId = decodePathSegment(turnMatch[2]!);
    if (!sessionId || !turnId) {
      return jsonResponse({ error: "invalid_session_or_turn_id" }, 400, req, config);
    }
    const turn = getCapturedSessionTurn(sessionId, turnId);
    if (!turn) return jsonResponse({ error: "turn_not_found" }, 404, req, config);
    return jsonResponse({ turn }, 200, req, config);
  }

  const sessionMatch = /^\/api\/session-inspector\/sessions\/([^/]+)$/.exec(url.pathname);
  if (sessionMatch && req.method === "GET") {
    const sessionId = decodePathSegment(sessionMatch[1]!);
    if (!sessionId) return jsonResponse({ error: "invalid_session_id" }, 400, req, config);
    const requestedTurnId = url.searchParams.get("turnId")?.trim() || undefined;
    const detail = getCapturedSessionDetail(sessionId, requestedTurnId);
    if (!detail) return jsonResponse({ error: "session_not_found" }, 404, req, config);
    return jsonResponse(detail, 200, req, config);
  }

  if (sessionMatch && req.method === "DELETE") {
    const sessionId = decodePathSegment(sessionMatch[1]!);
    if (!sessionId) return jsonResponse({ error: "invalid_session_id" }, 400, req, config);
    const deleted = deleteCapturedSession(sessionId);
    if (!deleted && hasRemainingSession(sessionId)) {
      if (!supportsSnapshotRemoval()) return jsonResponse({ error: "session_delete_unsupported" }, 501, req, config);
      return jsonResponse({ error: "session_delete_incomplete" }, 409, req, config);
    }
    if (!deleted) return jsonResponse({ error: "session_not_found" }, 404, req, config);
    return jsonResponse({ ok: true, deleted: sessionId, settings: getSessionInspectorSettingsState() }, 200, req, config);
  }

  return null;
}
