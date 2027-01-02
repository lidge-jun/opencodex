import {
  asHubNumber,
  asHubString,
  isHubRecord,
  parseHubBlockingTargets,
  parseHubItemView,
  parseHubLinkItem,
  parseHubPlanItem,
  parseHubPreviewEntry,
  type HubApplyResultView,
  type HubBlockingTarget,
  type HubDeleteItemResultView,
  type HubImportCollisionPolicy,
  type HubImportPreviewEntryView,
  type HubImportResultView,
  type HubItemKind,
  type HubItemView,
  type HubLinkConfirmResultView,
  type HubLinkDiscardResultView,
  type HubLinkItemView,
  type HubLinkPreviewView,
  type HubPlanItemView,
  type HubPlanQuery,
  type HubReconcileAction,
  type HubReconcilePlanView,
  type HubShareLinkView,
  type HubTargetState,
} from "./hub-contract";

export type {
  HubApplyResultView,
  HubBlockingTarget,
  HubDeleteItemResultView,
  HubImportCollisionPolicy,
  HubImportPreviewEntryView,
  HubImportResultView,
  HubItemKind,
  HubItemView,
  HubLinkConfirmResultView,
  HubLinkDiscardResultView,
  HubLinkItemView,
  HubLinkPreviewView,
  HubPlanItemView,
  HubPlanQuery,
  HubReconcileAction,
  HubReconcilePlanView,
  HubShareLinkView,
  HubTargetState,
};

export class HubApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly blockingTargets: readonly HubBlockingTarget[];
  readonly missingRefs: readonly string[];

  constructor(
    message: string,
    status: number,
    code = "HUB_API_ERROR",
    options?: {
      readonly blockingTargets?: readonly HubBlockingTarget[];
      readonly missingRefs?: readonly string[];
      readonly cause?: unknown;
    },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "HubApiError";
    this.status = status;
    this.code = code;
    this.blockingTargets = options?.blockingTargets ?? [];
    this.missingRefs = options?.missingRefs ?? [];
  }
}

async function requestHubJson(
  apiBase: string,
  path: string,
  options: { method?: "GET" | "POST" | "DELETE"; body?: unknown; signal?: AbortSignal } = {},
): Promise<unknown> {
  const method = options.method ?? "GET";
  const res = await fetch(`${apiBase}${path}`, {
    method,
    signal: options.signal,
    ...(options.body === undefined
      ? {}
      : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(options.body) }),
  });

  let parsed: unknown = null;
  try {
    const text = typeof res.text === "function" ? await res.text() : JSON.stringify(await res.json());
    if (text.trim().length > 0) parsed = JSON.parse(text);
  } catch (error) {
    if (!res.ok) throw new HubApiError(`HTTP ${res.status}`, res.status, "HUB_HTTP_ERROR", { cause: error });
    throw new HubApiError("Invalid JSON response from Hub API", res.status, "HUB_INVALID_RESPONSE", { cause: error });
  }

  if (!res.ok) {
    const record = isHubRecord(parsed) ? parsed : {};
    const message = asHubString(record.error) ?? asHubString(record.message) ?? `HTTP ${res.status}`;
    const code = asHubString(record.code) ?? "HUB_HTTP_ERROR";
    const blockingTargets = parseHubBlockingTargets(record.blockingTargets);
    const missingRefs = Array.isArray(record.missingRefs)
      ? record.missingRefs.filter((v): v is string => typeof v === "string")
      : [];
    throw new HubApiError(message, res.status, code, { blockingTargets, missingRefs });
  }

  return parsed;
}

export async function listHubItemsApi(
  apiBase: string,
  options: { readonly kind?: string; readonly signal?: AbortSignal } = {},
): Promise<HubItemView[]> {
  const query = options.kind ? `?kind=${encodeURIComponent(options.kind)}` : "";
  const raw = await requestHubJson(apiBase, `/api/hub/items${query}`, { signal: options.signal });
  if (!isHubRecord(raw) || !Array.isArray(raw.items)) {
    throw new HubApiError("Unexpected Hub item list payload", 502, "HUB_INVALID_RESPONSE");
  }
  const items: HubItemView[] = [];
  for (const entry of raw.items) {
    const parsed = parseHubItemView(entry);
    if (!parsed) throw new HubApiError("Invalid Hub item record in response", 502, "HUB_INVALID_RESPONSE");
    items.push(parsed);
  }
  return items;
}

export async function planHubReconcileApi(
  apiBase: string,
  query: HubPlanQuery,
  signal?: AbortSignal,
): Promise<HubReconcilePlanView> {
  const body: Record<string, unknown> = {};
  if (query.itemIds !== undefined) body.itemIds = [...query.itemIds];
  if (query.kind !== undefined) body.kind = query.kind;
  if (query.clientId !== undefined) body.clientId = query.clientId;
  if (query.profileId !== undefined) body.profileId = query.profileId;
  if (query.desiredEnabled !== undefined) body.desiredEnabled = query.desiredEnabled;
  const raw = await requestHubJson(apiBase, "/api/hub/plan", { method: "POST", body, signal });
  if (!isHubRecord(raw) || typeof raw.planFingerprint !== "string" || !raw.planFingerprint || !Array.isArray(raw.items)) {
    throw new HubApiError("Unexpected Hub plan payload", 502, "HUB_INVALID_RESPONSE");
  }
  const items: HubPlanItemView[] = [];
  for (const entry of raw.items) {
    const parsed = parseHubPlanItem(entry);
    if (!parsed) throw new HubApiError("Invalid Hub plan item in response", 502, "HUB_INVALID_RESPONSE");
    items.push(parsed);
  }
  return { planFingerprint: raw.planFingerprint, items };
}

export async function applyHubReconcileApi(
  apiBase: string,
  params: HubPlanQuery & { readonly planFingerprint: string },
  signal?: AbortSignal,
): Promise<HubApplyResultView> {
  const body: Record<string, unknown> = { planFingerprint: params.planFingerprint };
  if (params.itemIds !== undefined) body.itemIds = [...params.itemIds];
  if (params.kind !== undefined) body.kind = params.kind;
  if (params.clientId !== undefined) body.clientId = params.clientId;
  if (params.profileId !== undefined) body.profileId = params.profileId;
  if (params.desiredEnabled !== undefined) body.desiredEnabled = params.desiredEnabled;
  const raw = await requestHubJson(apiBase, "/api/hub/apply", { method: "POST", body, signal });
  if (!isHubRecord(raw) || raw.ok !== true || typeof raw.planFingerprint !== "string") {
    throw new HubApiError("Unexpected Hub apply payload", 502, "HUB_INVALID_RESPONSE");
  }
  const executed: Array<{ readonly item: HubPlanItemView }> = [];
  if (Array.isArray(raw.executed)) {
    for (const entry of raw.executed) {
      if (isHubRecord(entry)) {
        const parsed = parseHubPlanItem(entry.item);
        if (parsed) executed.push({ item: parsed });
      }
    }
  }
  const skipped: HubPlanItemView[] = [];
  if (Array.isArray(raw.skipped)) {
    for (const entry of raw.skipped) {
      const parsed = parseHubPlanItem(entry);
      if (parsed) skipped.push(parsed);
    }
  }
  return { ok: true, planFingerprint: raw.planFingerprint, executed, skipped };
}

export async function importHubClientsApi(
  apiBase: string,
  params: {
    readonly dryRun: boolean;
    readonly onCollision?: HubImportCollisionPolicy;
    readonly kind?: string;
    readonly clientIds?: readonly string[];
    readonly enabled?: boolean;
  },
  signal?: AbortSignal,
): Promise<HubImportResultView> {
  const body: Record<string, unknown> = {
    dryRun: params.dryRun,
    onCollision: params.onCollision ?? "skip",
    enabled: params.enabled === true,
  };
  if (params.kind) body.kind = params.kind;
  if (params.clientIds) body.clientIds = [...params.clientIds];
  const raw = await requestHubJson(apiBase, "/api/hub/import", { method: "POST", body, signal });
  if (!isHubRecord(raw) || !isHubRecord(raw.preview) || !Array.isArray(raw.preview.entries)) {
    throw new HubApiError("Unexpected Hub import payload", 502, "HUB_INVALID_RESPONSE");
  }
  const entries: HubImportPreviewEntryView[] = [];
  for (const rawEntry of raw.preview.entries) {
    const parsed = parseHubPreviewEntry(rawEntry);
    if (!parsed) throw new HubApiError("Invalid Hub import preview entry", 502, "HUB_INVALID_RESPONSE");
    entries.push(parsed);
  }
  let collisions: HubImportPreviewEntryView[];
  if (raw.collisions !== undefined) {
    if (!Array.isArray(raw.collisions)) {
      throw new HubApiError("Invalid Hub import collisions payload", 502, "HUB_INVALID_RESPONSE");
    }
    collisions = [];
    for (const rawCollision of raw.collisions) {
      const parsed = parseHubPreviewEntry(rawCollision);
      if (!parsed) throw new HubApiError("Invalid Hub import collision entry", 502, "HUB_INVALID_RESPONSE");
      collisions.push(parsed);
    }
  } else {
    collisions = entries.filter(entry => entry.collision);
  }
  return {
    dryRun: raw.dryRun === true,
    importedCount: Array.isArray(raw.imported) ? raw.imported.length : 0,
    updatedCount: Array.isArray(raw.updated) ? raw.updated.length : 0,
    skippedCount: Array.isArray(raw.skipped) ? raw.skipped.length : 0,
    collisions,
    entries,
  };
}

export async function deleteHubItemApi(
  apiBase: string,
  id: string,
  signal?: AbortSignal,
): Promise<HubDeleteItemResultView> {
  const raw = await requestHubJson(apiBase, `/api/hub/items/${encodeURIComponent(id)}`, { method: "DELETE", signal });
  if (!isHubRecord(raw) || raw.ok !== true || raw.deleted !== true || typeof raw.id !== "string") {
    throw new HubApiError("Unexpected Hub delete payload", 502, "HUB_INVALID_RESPONSE");
  }
  return {
    ok: true,
    id: raw.id,
    deleted: true,
    deletedSecretCount: asHubNumber(raw.deletedSecretCount) ?? 0,
  };
}

export async function previewHubLinkApi(
  apiBase: string,
  link: string,
  signal?: AbortSignal,
): Promise<HubLinkPreviewView> {
  const raw = await requestHubJson(apiBase, "/api/hub/link/preview", {
    method: "POST",
    body: { link },
    signal,
  });
  if (
    !isHubRecord(raw)
    || typeof raw.draftId !== "string"
    || raw.schema !== 1
    || typeof raw.previewFingerprint !== "string"
    || !raw.previewFingerprint
    || !Array.isArray(raw.items)
  ) {
    throw new HubApiError("Unexpected Hub link preview payload", 502, "HUB_INVALID_RESPONSE");
  }
  const items: HubLinkItemView[] = [];
  for (const entry of raw.items) {
    const parsed = parseHubLinkItem(entry);
    if (!parsed) throw new HubApiError("Invalid Hub link item in preview", 502, "HUB_INVALID_RESPONSE");
    items.push(parsed);
  }
  const collisions: HubImportPreviewEntryView[] = [];
  if (raw.collisions !== undefined) {
    if (!Array.isArray(raw.collisions)) {
      throw new HubApiError("Invalid Hub link collisions payload", 502, "HUB_INVALID_RESPONSE");
    }
    for (const rawCollision of raw.collisions) {
      const parsed = parseHubPreviewEntry(rawCollision);
      if (!parsed) throw new HubApiError("Invalid Hub link collision entry", 502, "HUB_INVALID_RESPONSE");
      collisions.push(parsed);
    }
  }
  return {
    draftId: raw.draftId,
    schema: 1,
    previewFingerprint: raw.previewFingerprint,
    createdAtMs: asHubNumber(raw.createdAtMs) ?? 0,
    expiresAtMs: asHubNumber(raw.expiresAtMs) ?? 0,
    items,
    collisions,
  };
}

export async function submitHubLinkConfirmApi(
  apiBase: string,
  params: { readonly fingerprint: string; readonly onCollision: HubImportCollisionPolicy },
  signal?: AbortSignal,
): Promise<HubLinkConfirmResultView> {
  const raw = await requestHubJson(apiBase, "/api/hub/link/confirm", {
    method: "POST",
    body: { fingerprint: params.fingerprint, onCollision: params.onCollision },
    signal,
  });
  if (
    !isHubRecord(raw)
    || typeof raw.draftId !== "string"
    || typeof raw.previewFingerprint !== "string"
    || raw.desiredDefault !== "off"
    || raw.draftCleared !== true
  ) {
    throw new HubApiError("Unexpected Hub link confirm payload", 502, "HUB_INVALID_RESPONSE");
  }
  return {
    draftId: raw.draftId,
    previewFingerprint: raw.previewFingerprint,
    importedCount: Array.isArray(raw.imported) ? raw.imported.length : 0,
    updatedCount: Array.isArray(raw.updated) ? raw.updated.length : 0,
    skippedCount: Array.isArray(raw.skipped) ? raw.skipped.length : 0,
    desiredDefault: "off",
    draftCleared: true,
  };
}

export async function discardHubLinkDraftApi(
  apiBase: string,
  signal?: AbortSignal,
): Promise<HubLinkDiscardResultView> {
  const raw = await requestHubJson(apiBase, "/api/hub/link/draft", { method: "DELETE", signal });
  if (!isHubRecord(raw) || raw.ok !== true) {
    throw new HubApiError("Unexpected Hub link draft discard payload", 502, "HUB_INVALID_RESPONSE");
  }
  return {
    ok: true,
    cleared: raw.cleared === true,
    draftId: asHubString(raw.draftId),
  };
}

export async function shareHubItemApi(
  apiBase: string,
  id: string,
  signal?: AbortSignal,
): Promise<HubShareLinkView> {
  const raw = await requestHubJson(apiBase, `/api/hub/items/${encodeURIComponent(id)}/share`, { signal });
  if (
    !isHubRecord(raw)
    || typeof raw.itemId !== "string"
    || typeof raw.kind !== "string"
    || typeof raw.name !== "string"
    || typeof raw.link !== "string"
    || !raw.link.startsWith("ocx://v1/import?data=")
  ) {
    throw new HubApiError("Unexpected Hub share link payload", 502, "HUB_INVALID_RESPONSE");
  }
  return {
    itemId: raw.itemId,
    kind: raw.kind,
    name: raw.name,
    schema: asHubNumber(raw.schema) ?? 1,
    link: raw.link,
    byteLength: asHubNumber(raw.byteLength) ?? raw.link.length,
    decodedByteLength: asHubNumber(raw.decodedByteLength) ?? 0,
    strippedSecretCount: asHubNumber(raw.strippedSecretCount) ?? 0,
  };
}
