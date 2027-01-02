import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { getConfigDir } from "../../config/paths";
import {
  discoverClientHubCandidates,
  type HubImportCandidate,
} from "../../hub/client-discovery";
import {
  importClientHubItems,
  previewClientHubImport,
  redactHubItemForDisplay,
  type HubImportCollisionPolicy,
} from "../../hub/import";
import { HubLinkDraftStore } from "../../hub/link-draft";
import { exportHubItemsToLink } from "../../hub/link-export";
import { HubLinkError } from "../../hub/link-parser";
import {
  applyDefaultHubPlanTarget,
  deriveHubReconcileInputs,
  parseHubPlanQuery,
} from "../../hub/plan-service";
import { applyHubReconcilePlan, buildHubReconcilePlan } from "../../hub/reconcile";
import { syncHubRecoveryFileFromDb } from "../../hub/recovery-file";
import {
  deleteHubItemWithSecrets,
  getHubItem,
  listHubItems,
  listHubTargets,
} from "../../hub/store";
import {
  HubItemDeleteBlockedError,
  HubMissingSecretRefError,
  HubPlanFingerprintMismatchError,
  HubSecretLeakError,
  HubSecretsCorruptError,
  HubStoreValidationError,
  type HubReconcilePlanItem,
} from "../../hub/types";
import type { OcxDbHandle } from "../../state/db/connection";
import { ocxDbPathForHome, openOcxDb } from "../../state/db/open";
import { jsonResponse } from "../auth-cors";
import { isJsonObject, readManagementJsonBody, readOptionalManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";
import type { ManagementContext } from "./context";

export interface HubRoutesDeps {
  readonly homeDir?: string;
  readonly clientHomeDir?: string;
  readonly clientEnv?: NodeJS.ProcessEnv;
  readonly dbHandle?: OcxDbHandle;
  readonly draftStore?: HubLinkDraftStore;
  readonly now?: () => number;
  readonly applyTarget?: (item: HubReconcilePlanItem, handle: OcxDbHandle, homeDir: string) => unknown;
}

const SUPPORTED_DISCOVERY_CLIENTS: ReadonlySet<string> = new Set([
  "claude",
  "codex",
  "cursor",
  "opencode",
  "cline",
]);
const MAX_IMPORT_CANDIDATES = 64;

const defaultDraftStore = new HubLinkDraftStore();

const LITERAL_ALLOW_METHODS: Readonly<Record<string, string>> = {
  "/api/hub/items": "GET",
  "/api/hub/plan": "POST",
  "/api/hub/apply": "POST",
  "/api/hub/import": "POST",
  "/api/hub/link/preview": "POST",
  "/api/hub/link/confirm": "POST",
  "/api/hub/link/draft": "DELETE",
};

const SHARE_ROUTE_RE = /^\/api\/hub\/items\/([^/]+)\/share$/;
const ITEM_ROUTE_RE = /^\/api\/hub\/items\/([^/]+)$/;

function hubJson(
  ctx: ManagementContext,
  body: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  const response = jsonResponse(body, status, ctx.req, ctx.config);
  response.headers.set("Cache-Control", "no-store");
  if (extraHeaders) {
    for (const [key, value] of Object.entries(extraHeaders)) response.headers.set(key, value);
  }
  return response;
}

function hubHomeDir(ctx: ManagementContext): string {
  return ctx.deps.hub?.homeDir ?? getConfigDir();
}

function hubDraftStore(ctx: ManagementContext): HubLinkDraftStore {
  return ctx.deps.hub?.draftStore ?? defaultDraftStore;
}

function hubNow(ctx: ManagementContext): number {
  return ctx.deps.hub?.now?.() ?? ctx.deps.now?.() ?? Date.now();
}

function withHubDbReadOnly<T>(ctx: ManagementContext, fn: (handle: OcxDbHandle | null) => T): T {
  const injected = ctx.deps.hub?.dbHandle;
  if (injected) return fn(injected);
  const dbPath = ocxDbPathForHome(hubHomeDir(ctx));
  if (!existsSync(dbPath)) return fn(null);
  const handle = openOcxDb({ path: dbPath, readOnly: true, autoMigrate: false });
  try {
    return fn(handle);
  } finally {
    handle.close();
  }
}

function withHubDbWritable<T>(ctx: ManagementContext, fn: (handle: OcxDbHandle) => T): T {
  const injected = ctx.deps.hub?.dbHandle;
  if (injected) return fn(injected);
  const handle = openOcxDb({ path: ocxDbPathForHome(hubHomeDir(ctx)), readOnly: false, autoMigrate: true });
  try {
    return fn(handle);
  } finally {
    handle.close();
  }
}

function decodePathId(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw).trim();
    return decoded.length > 0 && !decoded.includes("/") ? decoded : null;
  } catch {
    return null;
  }
}

function mapHubError(ctx: ManagementContext, error: unknown): Response {
  rethrowManagementBodyTooLarge(error);
  if (error instanceof SyntaxError) {
    return hubJson(ctx, { error: "invalid JSON request body", code: "INVALID_JSON" }, 400);
  }
  if (error instanceof HubLinkError) {
    return hubJson(ctx, { error: error.message, code: error.code }, error.httpStatus);
  }
  if (error instanceof HubPlanFingerprintMismatchError) {
    return hubJson(ctx, { error: error.message, code: error.code }, 409);
  }
  if (error instanceof HubItemDeleteBlockedError) {
    return hubJson(
      ctx,
      { error: error.message, code: error.code, itemId: error.itemId, blockingTargets: error.blockingTargets },
      409,
    );
  }
  if (error instanceof HubMissingSecretRefError) {
    return hubJson(ctx, { error: error.message, code: error.code, missingRefs: error.missingRefs }, 409);
  }
  if (error instanceof HubSecretLeakError) {
    return hubJson(ctx, { error: error.message, code: error.code }, 400);
  }
  if (error instanceof HubSecretsCorruptError) {
    return hubJson(ctx, { error: error.message, code: error.code }, 500);
  }
  if (error instanceof HubStoreValidationError) {
    return hubJson(ctx, { error: error.message, code: error.code }, 400);
  }
  throw error;
}

function parseCollisionPolicy(raw: unknown): HubImportCollisionPolicy {
  if (raw === undefined) return "skip";
  if (raw === "skip" || raw === "overwrite" || raw === "error") return raw;
  throw new HubStoreValidationError("onCollision must be one of skip, overwrite, or error");
}

function handleGetItems(ctx: ManagementContext): Response {
  const kind = ctx.url.searchParams.get("kind")?.trim() || undefined;
  return withHubDbReadOnly(ctx, handle => {
    if (!handle) return hubJson(ctx, { schema: "ocx.hub-items/1", items: [] });
    const items = listHubItems(handle, kind ? { kind } : {}).map(item => ({
      ...redactHubItemForDisplay(item),
      targets: listHubTargets(handle, { itemId: item.id }),
    }));
    return hubJson(ctx, { schema: "ocx.hub-items/1", items });
  });
}

async function handlePlan(ctx: ManagementContext): Promise<Response> {
  const parsed = parseHubPlanQuery(await readOptionalManagementJsonBody(ctx.req));
  return withHubDbReadOnly(ctx, handle => {
    const inputs = deriveHubReconcileInputs(handle, hubHomeDir(ctx), parsed);
    return hubJson(ctx, buildHubReconcilePlan(inputs));
  });
}

async function handleApply(ctx: ManagementContext): Promise<Response> {
  const body = await readManagementJsonBody(ctx.req);
  if (!isJsonObject(body)) throw new HubStoreValidationError("apply request body must be a JSON object");
  const planFingerprint = typeof body.planFingerprint === "string" ? body.planFingerprint.trim() : "";
  if (planFingerprint.length === 0) {
    return hubJson(ctx, { error: "planFingerprint is required", code: "HUB_PLAN_FINGERPRINT_REQUIRED" }, 400);
  }
  const parsed = parseHubPlanQuery(body);
  const homeDir = hubHomeDir(ctx);
  const nowUnixMs = hubNow(ctx);

  return withHubDbWritable(ctx, handle => {
    const inputs = deriveHubReconcileInputs(handle, homeDir, parsed);
    const freshPlan = buildHubReconcilePlan(inputs);
    const outcome = applyHubReconcilePlan(
      freshPlan,
      { planFingerprint, reverifyInputs: inputs },
      planItem => ctx.deps.hub?.applyTarget
        ? ctx.deps.hub.applyTarget(planItem, handle, homeDir)
        : applyDefaultHubPlanTarget(handle, planItem, freshPlan.planFingerprint, nowUnixMs),
    );
    syncHubRecoveryFileFromDb(handle, homeDir, nowUnixMs);
    return hubJson(ctx, { ok: true, ...outcome });
  });
}

function parseStringMap(raw: unknown, field: string): Record<string, string> | undefined {
  if (raw === undefined) return undefined;
  if (!isJsonObject(raw)) throw new HubStoreValidationError(`${field} must be an object of string values`);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== "string") throw new HubStoreValidationError(`${field}.${k} must be a string`);
    out[k] = v;
  }
  return out;
}

function parseStringList(raw: unknown, field: string): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || !raw.every(v => typeof v === "string")) {
    throw new HubStoreValidationError(`${field} must be an array of strings`);
  }
  return raw as string[];
}

function validateImportCandidate(raw: unknown, index: number): HubImportCandidate {
  if (!isJsonObject(raw)) throw new HubStoreValidationError(`candidates[${index}] must be an object`);
  const kind = typeof raw.kind === "string" ? raw.kind.trim() : "";
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!kind || !name) throw new HubStoreValidationError(`candidates[${index}] requires non-empty kind and name`);
  if (!isJsonObject(raw.spec)) throw new HubStoreValidationError(`candidates[${index}].spec must be an object`);
  if (raw.description !== undefined && raw.description !== null && typeof raw.description !== "string") {
    throw new HubStoreValidationError(`candidates[${index}].description must be a string or null`);
  }
  return {
    kind,
    name,
    ...(raw.description !== undefined ? { description: raw.description as string | null } : {}),
    spec: raw.spec,
    envSecrets: parseStringMap(raw.envSecrets, `candidates[${index}].envSecrets`),
    headerSecrets: parseStringMap(raw.headerSecrets, `candidates[${index}].headerSecrets`),
    envKeys: parseStringList(raw.envKeys, `candidates[${index}].envKeys`),
    headerKeys: parseStringList(raw.headerKeys, `candidates[${index}].headerKeys`),
  };
}

async function handleImport(ctx: ManagementContext): Promise<Response> {
  const body = await readManagementJsonBody(ctx.req);
  if (!isJsonObject(body)) throw new HubStoreValidationError("import request body must be a JSON object");
  if (body.sources !== undefined || body.clientHomeDir !== undefined) {
    throw new HubStoreValidationError("caller-supplied sources and clientHomeDir are forbidden; discovery uses server-owned client paths");
  }
  const onCollision = parseCollisionPolicy(body.onCollision);
  const dryRun = body.dryRun === true;
  const enabled = typeof body.enabled === "boolean" ? body.enabled : false;
  const homeDir = hubHomeDir(ctx);
  const nowUnixMs = hubNow(ctx);

  let candidates: HubImportCandidate[];
  if (body.candidates !== undefined) {
    if (!Array.isArray(body.candidates) || body.candidates.length > MAX_IMPORT_CANDIDATES) {
      throw new HubStoreValidationError(`candidates must be an array of at most ${MAX_IMPORT_CANDIDATES} items`);
    }
    candidates = body.candidates.map(validateImportCandidate);
  } else {
    let clientIds: string[] | undefined;
    if (body.clientIds !== undefined) {
      if (!Array.isArray(body.clientIds) || !body.clientIds.every(v => typeof v === "string")) {
        throw new HubStoreValidationError("clientIds must be an array of allowlisted client IDs");
      }
      clientIds = body.clientIds.map(v => v.trim());
      for (const id of clientIds) {
        if (!SUPPORTED_DISCOVERY_CLIENTS.has(id)) {
          throw new HubStoreValidationError(`unsupported discovery clientId: ${id}`);
        }
      }
    }
    const kindFilter = typeof body.kind === "string" && body.kind.trim().length > 0 ? body.kind.trim() : undefined;
    const clientHome = ctx.deps.hub?.clientHomeDir ?? homedir();
    const clientEnv = ctx.deps.hub?.clientEnv ?? (ctx.deps.hub?.clientHomeDir ? {} : process.env);
    const discovered = discoverClientHubCandidates({ homeDir: clientHome, env: clientEnv, clientIds });
    candidates = kindFilter ? discovered.filter(c => c.kind === kindFilter) : discovered;
  }

  if (dryRun) {
    return withHubDbReadOnly(ctx, handle => {
      const preview = previewClientHubImport(handle, candidates);
      const collisions = preview.entries.filter(entry => entry.collision);
      return hubJson(ctx, { dryRun: true, imported: [], updated: [], skipped: [], collisions, preview });
    });
  }

  return withHubDbWritable(ctx, handle => {
    const result = importClientHubItems(handle, homeDir, {
      candidates,
      onCollision,
      dryRun: false,
      enabled,
      nowUnixMs,
      engine: "ts",
    });
    return hubJson(ctx, result);
  });
}

function handleDeleteItem(ctx: ManagementContext, id: string): Response {
  const homeDir = hubHomeDir(ctx);
  return withHubDbWritable(ctx, handle => {
    const outcome = deleteHubItemWithSecrets(handle, homeDir, id);
    if (!outcome.deleted) {
      return hubJson(ctx, { error: `hub_item ${id} not found`, code: "HUB_ITEM_NOT_FOUND" }, 404);
    }
    syncHubRecoveryFileFromDb(handle, homeDir, hubNow(ctx));
    return hubJson(ctx, { ok: true, id, deleted: true, deletedSecretCount: outcome.deletedSecretRefs.length });
  });
}

async function handleLinkPreview(ctx: ManagementContext): Promise<Response> {
  const body = await readManagementJsonBody(ctx.req);
  if (!isJsonObject(body) || typeof body.link !== "string") {
    throw new HubLinkError("HUB_LINK_INVALID_FORMAT", 400, "request body must include string field link");
  }
  const rawLink = body.link;
  const store = hubDraftStore(ctx);
  return withHubDbReadOnly(ctx, handle => {
    return hubJson(ctx, store.preview(rawLink, handle ? { handle } : {}));
  });
}

async function handleLinkConfirm(ctx: ManagementContext): Promise<Response> {
  const body = await readManagementJsonBody(ctx.req);
  if (!isJsonObject(body) || typeof body.fingerprint !== "string" || body.fingerprint.trim().length === 0) {
    throw new HubLinkError("HUB_LINK_FINGERPRINT_MISMATCH", 400, "request body must include non-empty fingerprint");
  }
  const onCollision = parseCollisionPolicy(body.onCollision);
  const store = hubDraftStore(ctx);
  const fingerprint = body.fingerprint.trim();
  const homeDir = hubHomeDir(ctx);
  store.validateConfirm(fingerprint);
  return withHubDbWritable(ctx, handle => {
    return hubJson(ctx, store.confirm(handle, fingerprint, { onCollision, homeDir, engine: "ts" }));
  });
}

function handleLinkDraftDelete(ctx: ManagementContext): Response {
  return hubJson(ctx, { ok: true, ...hubDraftStore(ctx).discard() });
}

function handleShareItem(ctx: ManagementContext, id: string): Response {
  const homeDir = hubHomeDir(ctx);
  return withHubDbReadOnly(ctx, handle => {
    const item = handle ? getHubItem(handle, id) : null;
    if (!item) return hubJson(ctx, { error: `hub_item ${id} not found`, code: "HUB_ITEM_NOT_FOUND" }, 404);
    const exported = exportHubItemsToLink([item], { homeDir });
    return hubJson(ctx, {
      itemId: item.id,
      kind: item.kind,
      name: item.name,
      schema: exported.schema,
      link: exported.link,
      byteLength: exported.byteLength,
      decodedByteLength: exported.decodedByteLength,
      strippedSecretCount: exported.strippedSecretCount,
    });
  });
}

export async function handleHubRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url } = ctx;
  const { pathname } = url;
  const { method } = req;

  if (!pathname.startsWith("/api/hub/")) return null;
  if (ctx.principal !== undefined && ctx.principal !== "gui-session" && ctx.principal !== "admin-token") {
    return hubJson(ctx, { error: "hub management authority required", code: "HUB_AUTH_REQUIRED" }, 403);
  }

  try {
    if (pathname === "/api/hub/items" && method === "GET") {
      return handleGetItems(ctx);
    }
    if (pathname === "/api/hub/plan" && method === "POST") {
      return await handlePlan(ctx);
    }
    if (pathname === "/api/hub/apply" && method === "POST") {
      return await handleApply(ctx);
    }
    if (pathname === "/api/hub/import" && method === "POST") {
      return await handleImport(ctx);
    }
    if (pathname === "/api/hub/link/preview" && method === "POST") {
      return await handleLinkPreview(ctx);
    }
    if (pathname === "/api/hub/link/confirm" && method === "POST") {
      return await handleLinkConfirm(ctx);
    }
    if (pathname === "/api/hub/link/draft" && method === "DELETE") {
      return handleLinkDraftDelete(ctx);
    }

    const shareMatch = SHARE_ROUTE_RE.exec(pathname);
    if (shareMatch) {
      if (method !== "GET") return hubJson(ctx, { error: "method not allowed", allowed: "GET" }, 405, { Allow: "GET" });
      const id = decodePathId(shareMatch[1]!);
      if (!id) return hubJson(ctx, { error: "invalid hub item id", code: "INVALID_ID" }, 400);
      return handleShareItem(ctx, id);
    }

    const itemMatch = ITEM_ROUTE_RE.exec(pathname);
    if (itemMatch) {
      if (method !== "DELETE") return hubJson(ctx, { error: "method not allowed", allowed: "DELETE" }, 405, { Allow: "DELETE" });
      const id = decodePathId(itemMatch[1]!);
      if (!id) return hubJson(ctx, { error: "invalid hub item id", code: "INVALID_ID" }, 400);
      return handleDeleteItem(ctx, id);
    }

    const allowed = LITERAL_ALLOW_METHODS[pathname];
    if (allowed) return hubJson(ctx, { error: "method not allowed", allowed }, 405, { Allow: allowed });
    return null;
  } catch (error) {
    return mapHubError(ctx, error);
  }
}
