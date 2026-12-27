import { isRecord, requestLinkJson, type LinkRouteListView } from "./remote-link-api";

export interface LinkRecoveryTombstoneView { linkId: string; alias: string; revokedAt: string; remotePlatform?: "posix" | "windows" }
export interface LinkOperationView {
  operationId: string;
  kind: "enroll" | "revoke";
  alias: string;
  createdAt: string;
  updatedAt: string;
  state: string;
  linkId?: string;
  error?: { code: string; status: number };
  finishedAt?: string;
}
export interface LinkRecoveryView { tombstones: LinkRecoveryTombstoneView[]; operations: LinkOperationView[] }

function text(value: unknown): string | null { return typeof value === "string" && value.length > 0 ? value : null; }

function parseRouteList(value: unknown): LinkRouteListView {
  if (!isRecord(value) || !text(value.linkId) || !text(value.pin) || !Array.isArray(value.routes)
    || !value.routes.every(route => typeof route === "string" && route.length > 0)) throw new Error("invalid link routes");
  return { linkId: text(value.linkId)!, pin: text(value.pin)!, routes: value.routes as string[], ...(value.exclusive === true ? { exclusive: true as const } : {}) };
}

function parseRecovery(value: unknown): LinkRecoveryTombstoneView[] {
  if (!isRecord(value) || !Array.isArray(value.tombstones)) throw new Error("invalid recovery list");
  return value.tombstones.filter(isRecord).map(item => {
    if (!text(item.linkId) || !text(item.alias) || !text(item.revokedAt)) throw new Error("invalid recovery item");
    return { linkId: text(item.linkId)!, alias: text(item.alias)!, revokedAt: text(item.revokedAt)!, ...(item.remotePlatform === "posix" || item.remotePlatform === "windows" ? { remotePlatform: item.remotePlatform } : {}) };
  });
}

function parseOperations(value: unknown): LinkOperationView[] {
  if (!isRecord(value) || !Array.isArray(value.operations)) throw new Error("invalid operation list");
  return value.operations.filter(isRecord).map(item => {
    if (!text(item.operationId) || (item.kind !== "enroll" && item.kind !== "revoke") || !text(item.alias)
      || !text(item.createdAt) || !text(item.updatedAt) || !text(item.state)) throw new Error("invalid operation");
    const error = isRecord(item.error) && typeof item.error.code === "string" && typeof item.error.status === "number"
      ? { code: item.error.code, status: item.error.status } : undefined;
    return { operationId: text(item.operationId)!, kind: item.kind, alias: text(item.alias)!, createdAt: text(item.createdAt)!, updatedAt: text(item.updatedAt)!,
      state: text(item.state)!, ...(text(item.linkId) ? { linkId: text(item.linkId)! } : {}), ...(error ? { error } : {}), ...(text(item.finishedAt) ? { finishedAt: text(item.finishedAt)! } : {}) };
  });
}

export async function fetchLinkRoutes(apiBase: string, linkId: string, signal?: AbortSignal): Promise<LinkRouteListView> {
  return parseRouteList(await requestLinkJson<unknown>(apiBase, `/api/link/${encodeURIComponent(linkId)}/routes`, { signal }));
}

export async function editLinkRoutes(apiBase: string, linkId: string, body: Record<string, unknown>): Promise<LinkRouteListView> {
  return parseRouteList(await requestLinkJson<unknown>(apiBase, `/api/link/${encodeURIComponent(linkId)}/routes`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }));
}

export async function fetchLinkRecovery(apiBase: string): Promise<LinkRecoveryView> {
  const [tombstones, operations] = await Promise.all([
    requestLinkJson<unknown>(apiBase, "/api/link/recover"),
    requestLinkJson<unknown>(apiBase, "/api/link/operations"),
  ]);
  return { tombstones: parseRecovery(tombstones), operations: parseOperations(operations) };
}

export async function recoverLink(apiBase: string, body: { linkId?: string; operationId?: string }): Promise<{ linkId: string; outcome?: string; purged?: boolean }> {
  const value = await requestLinkJson<unknown>(apiBase, "/api/link/recover", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!isRecord(value) || typeof value.linkId !== "string") throw new Error("invalid recovery result");
  return { linkId: value.linkId, outcome: typeof value.outcome === "string" ? value.outcome : undefined, purged: value.purged === true };
}
