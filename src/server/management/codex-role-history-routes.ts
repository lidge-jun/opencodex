/**
 * The restore points of omo (Codex / LazyCodex) role models: list, preview, restore, delete.
 * The Pi-based omo's models.json has its own journal and restore under `/api/client-integrations`.
 * Loaded on demand by `codex-agent-role-routes.ts`.
 */
import { detectLazyCodex } from "../../clients/lazycodex";
import { omoJsoncPath, readOmoRoleModels } from "../../clients/omo-role-models";
import { roleFile } from "../../codex/agent-role-models";
import { getCodexHome } from "../../codex/paths";
import { deleteRoleHistoryPoint, listRoleHistoryPoints, roleChangesSince, type RoleChangesSince } from "../../codex/role-history-points";
import { isRoleHistoryBatch, RoleHistoryTrimError } from "../../codex/role-model-history";
import { jsonResponse } from "../auth-cors";
import { isJsonObject, readManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";
import { applyRoleRestore, planRoleRestore } from "./codex-role-restore";
import type { ManagementContext } from "./context";

interface PointRequest {
  readonly codexHome: string;
  readonly batch: string;
}

function refuse(ctx: ManagementContext, status: number, code: string, error: string, detail: Record<string, unknown> = {}): Response {
  return jsonResponse({ error, code, ...detail }, status, ctx.req, ctx.config);
}

function pointNotFound(ctx: ManagementContext): Response {
  return refuse(ctx, 404, "role_history_not_found", "this Codex home's change history has no such restore point");
}

function historyFailed(ctx: ManagementContext, error: unknown): Response {
  console.error(`[codex-agent-roles] could not use the change history: ${String(error)}`);
  return refuse(ctx, 503, "role_history_unavailable", "the change history could not be read or written");
}

function pointRequest(ctx: ManagementContext, batch: unknown): PointRequest | Response {
  if (!isRoleHistoryBatch(batch)) return refuse(ctx, 400, "invalid_batch", "batch must be 1 to 64 letters, digits or dashes");
  const codexHome = getCodexHome();
  if (detectLazyCodex(codexHome).detected) return { codexHome, batch };
  return refuse(ctx, 409, "lazycodex_not_detected", "omo (Codex / LazyCodex) is not installed in this CODEX_HOME");
}

async function bodyFields(ctx: ManagementContext): Promise<Record<string, unknown> | Response> {
  try {
    const body: unknown = await readManagementJsonBody(ctx.req);
    return isJsonObject(body) ? body : {};
  } catch (error) {
    rethrowManagementBodyTooLarge(error);
    return jsonResponse({ error: "invalid JSON body" }, 400, ctx.req, ctx.config);
  }
}

function changesSince(ctx: ManagementContext, { codexHome, batch }: PointRequest): RoleChangesSince | Response {
  let since: ReturnType<typeof roleChangesSince>;
  try {
    since = roleChangesSince(codexHome, batch);
  } catch (error) {
    return historyFailed(ctx, error);
  }
  if (since === "not_found") return pointNotFound(ctx);
  if (since === "incomplete") {
    return refuse(ctx, 409, "role_restore_incomplete", "changes made after this restore point are no longer in the history, so it cannot be restored in full");
  }
  return since;
}

function listPoints(ctx: ManagementContext): Response {
  const respond = (body: Record<string, unknown>) => jsonResponse(body, 200, ctx.req, ctx.config);
  const codexHome = getCodexHome();
  const lazycodex = detectLazyCodex(codexHome);
  if (!lazycodex.detected) return respond({ lazycodex, omoJsonc: null, points: [] });
  const path = omoJsoncPath();
  const omoJsonc = { path, state: readOmoRoleModels(path).state };
  try {
    const { points, retiredAt } = listRoleHistoryPoints(codexHome);
    return respond({
      lazycodex,
      omoJsonc,
      retiredAt,
      points: points.map(point => ({
        ...point,
        changes: point.changes.map(change => ({ ...change, path: roleFile(change.role, codexHome) })),
      })),
    });
  } catch (error) {
    console.error(`[codex-agent-roles] could not read the change history: ${String(error)}`);
    return respond({ lazycodex, omoJsonc, points: [], historyUnavailable: true });
  }
}

function deletePoint(ctx: ManagementContext): Response {
  const request = pointRequest(ctx, ctx.url.searchParams.get("batch"));
  if (request instanceof Response) return request;
  const { codexHome, batch } = request;
  try {
    const outcome = deleteRoleHistoryPoint(codexHome, batch, ctx.principal ?? "admin-token");
    if (outcome === "not_found") return pointNotFound(ctx);
    if (outcome === "newest") return refuse(ctx, 409, "role_history_newest_protected", "the newest restore point cannot be deleted");
  } catch (error) {
    if (!(error instanceof RoleHistoryTrimError)) return historyFailed(ctx, error);
    // The deletion is recorded; only the trim is left for the next append.
    console.error(`[codex-agent-roles] ${error.message}: ${String(error.cause)}`);
  }
  return jsonResponse({ ok: true, batch }, 200, ctx.req, ctx.config);
}

async function previewRestore(ctx: ManagementContext): Promise<Response> {
  const fields = await bodyFields(ctx);
  if (fields instanceof Response) return fields;
  const request = pointRequest(ctx, fields.batch);
  if (request instanceof Response) return request;
  const since = changesSince(ctx, request);
  if (since instanceof Response) return since;
  return jsonResponse({ ...planRoleRestore(request.codexHome, request.batch, since) }, 200, ctx.req, ctx.config);
}

async function restorePoint(ctx: ManagementContext): Promise<Response> {
  const fields = await bodyFields(ctx);
  if (fields instanceof Response) return fields;
  const { planFingerprint } = fields;
  if (typeof planFingerprint !== "string") {
    return refuse(ctx, 400, "invalid_plan_fingerprint", "planFingerprint must be the fingerprint of the previewed plan");
  }
  const request = pointRequest(ctx, fields.batch);
  if (request instanceof Response) return request;
  // No await from here on: the history read, the plan and the writes are one turn.
  const since = changesSince(ctx, request);
  if (since instanceof Response) return since;
  const outcome = applyRoleRestore(request.codexHome, request.batch, since, planFingerprint);
  switch (outcome.kind) {
    case "restored":
      return jsonResponse({ ok: true, restores: request.batch, batch: outcome.batch, plan: outcome.plan }, 200, ctx.req, ctx.config);
    case "stale":
      return refuse(ctx, 409, "role_restore_stale", "the roles or the history changed since the preview; review the new plan", { plan: outcome.plan });
    case "blocked":
      return refuse(ctx, 409, "role_restore_blocked", "at least one role cannot be restored, so nothing was changed", { plan: outcome.plan });
    case "failed":
      return refuse(ctx, 500, "write_failed", outcome.rolledBack
        ? "the restore failed and every file was put back"
        : "the restore failed and at least one file could not be put back", { rolledBack: outcome.rolledBack });
  }
}

export async function handleCodexRoleHistoryRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url } = ctx;
  if (url.pathname === "/api/codex-agent-roles/history" && req.method === "GET") {
    return listPoints(ctx);
  }
  if (url.pathname === "/api/codex-agent-roles/history" && req.method === "DELETE") {
    return deletePoint(ctx);
  }
  if (url.pathname === "/api/codex-agent-roles/history/restore/preview" && req.method === "POST") {
    return await previewRestore(ctx);
  }
  if (url.pathname === "/api/codex-agent-roles/history/restore" && req.method === "POST") {
    return await restorePoint(ctx);
  }
  return null;
}
