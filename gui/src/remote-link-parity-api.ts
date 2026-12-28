import { isRecord, LinkApiError, requestLinkJson, type ExplicitRouteView, type LinkRouteListView } from "./remote-link-api";
import { settleOrAbort } from "./remote-link-child-ops-api";

export interface LinkRecoveryTombstoneView { linkId: string; alias: string; revokedAt: string; remotePlatform?: "posix" | "windows" }
export interface LinkOperationView {
  operationId: string;
  kind: "enroll" | "revoke";
  alias: string;
  digest: string;
  createdAt: string;
  updatedAt: string;
  state: string;
  linkId?: string;
  error?: { code: string; status: number };
  finishedAt?: string;
  resolvedAt?: string;
  childResidual?: true;
  effects?: Array<{ effect: string; phase: string; at: string }>;
  reserved?: { linkId: string; apiKeyId: string; tunnelPort: number | null; explicitRoute?: ExplicitRouteView; exclusive?: true };
  receipt?: { purged: true; linkId: string };
}
export interface LinkRecoveryView { tombstones: LinkRecoveryTombstoneView[]; operations: LinkOperationView[]; tombstonesError?: true; operationsError?: true; tombstonesErrorCode?: string; operationsErrorCode?: string }

const RECOVERY_READ_TIMEOUT_MS = 10_000;
async function readRecoveryJson(apiBase: string, path: string, signal?: AbortSignal): Promise<unknown> {
  const controller = new AbortController();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener("abort", () => controller.abort(), { once: true });
  const deadline = setTimeout(() => controller.abort(), RECOVERY_READ_TIMEOUT_MS);
  try { return await settleOrAbort(requestLinkJson<unknown>(apiBase, path, { signal: controller.signal }), controller.signal); }
  finally { clearTimeout(deadline); }
}

function text(value: unknown): string | null { return typeof value === "string" && value.length > 0 ? value : null; }
const LINK_ID = /^lnk_[0-9a-f]{16}$/;
const OPERATION_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const API_KEY_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/;
const SSH_ALIAS = /^[A-Za-z0-9_][A-Za-z0-9._@%+:[\]-]{0,252}$/;
const ENROLL_EFFECTS = ["plant", "key_issued", "link_recorded", "child_enrolled", "relay_verified"] as const;
const REVOKE_EFFECTS = ["remote_cleanup", "key_revoked", "record_removed"] as const;
const OPERATION_KEYS = new Set(["alias", "childResidual", "createdAt", "digest", "effects", "error", "finishedAt", "kind", "linkId", "operationId", "receipt", "resolvedAt", "reserved", "state", "updatedAt"]);
function isAlias(value: string): boolean {
  return value.length > 0 && value.length <= 255 && [...value].every(character => {
    const code = character.codePointAt(0) ?? 0;
    return code > 0x1f && code !== 0x7f;
  });
}

function parseExplicitRoute(value: unknown): ExplicitRouteView {
  if (!isRecord(value) || Object.keys(value).some(key => !["identityFile", "port", "proxyCommand", "user"].includes(key))
    || typeof value.proxyCommand !== "string" || value.proxyCommand.length === 0 || typeof value.user !== "string" || value.user.length === 0
    || typeof value.port !== "number" || !Number.isInteger(value.port) || value.port < 1 || value.port > 65535
    || (value.identityFile !== undefined && typeof value.identityFile !== "string")) throw new Error("invalid explicit route");
  return { proxyCommand: value.proxyCommand, user: value.user, port: value.port, ...(typeof value.identityFile === "string" ? { identityFile: value.identityFile } : {}) };
}

function parseRouteList(value: unknown, expectedLinkId?: string): LinkRouteListView {
  const linkId = isRecord(value) ? text(value.linkId) : null;
  const pin = isRecord(value) ? text(value.pin) : null;
  if (!isRecord(value)) throw new Error("invalid link routes");
  const keys = Object.keys(value).sort().join(",");
  if (keys !== "linkId,pin,routes" && keys !== "exclusive,linkId,pin,routes") throw new Error("invalid link routes");
  if (!linkId || !LINK_ID.test(linkId) || (expectedLinkId !== undefined && linkId !== expectedLinkId) || !pin || !SSH_ALIAS.test(pin)
    || !Array.isArray(value.routes) || value.routes.length < 1 || !value.routes.every(route => typeof route === "string" && SSH_ALIAS.test(route))
    || new Set(value.routes).size !== value.routes.length || !value.routes.includes(pin)
    || (value.exclusive !== undefined && (value.exclusive !== true || value.routes.length !== 1))) throw new Error("invalid link routes");
  return { linkId, pin, routes: value.routes as string[], ...(value.exclusive === true ? { exclusive: true as const } : {}) };
}

export function routeListFromError(error: LinkApiError, expectedLinkId?: string): LinkRouteListView | null {
  const body = error.details;
  const linkId = body ? text(body.linkId) : null;
  const pin = body ? text(body.pin) : null;
  try {
    const value = { linkId, pin, routes: body?.routes, ...(body && Object.hasOwn(body, "exclusive") ? { exclusive: body.exclusive } : {}) };
    return parseRouteList(value, expectedLinkId);
  } catch { return null; }
}

function parseRecovery(value: unknown): LinkRecoveryTombstoneView[] {
  if (!isRecord(value) || Object.keys(value).join(",") !== "tombstones" || !Array.isArray(value.tombstones)) throw new Error("invalid recovery list");
  if (!value.tombstones.every(isRecord)) throw new Error("invalid recovery item");
  return value.tombstones.map(item => {
    const alias = text(item.alias);
    const revokedAt = text(item.revokedAt);
    if (!LINK_ID.test(String(item.linkId)) || !alias || !isAlias(alias) || !revokedAt || Number.isNaN(Date.parse(revokedAt))
      || (item.remotePlatform !== undefined && item.remotePlatform !== "posix" && item.remotePlatform !== "windows")) throw new Error("invalid recovery item");
    return { linkId: text(item.linkId)!, alias, revokedAt, ...(item.remotePlatform === "posix" || item.remotePlatform === "windows" ? { remotePlatform: item.remotePlatform } : {}) };
  });
}

function parseOperation(item: Record<string, unknown>): LinkOperationView {
    if (Object.keys(item).some(key => !OPERATION_KEYS.has(key))) throw new Error("invalid operation fields");
    const operationId = text(item.operationId);
    const alias = text(item.alias);
    const digest = text(item.digest);
    const createdAt = text(item.createdAt);
    const updatedAt = text(item.updatedAt);
    if (!operationId || !OPERATION_ID.test(operationId) || (item.kind !== "enroll" && item.kind !== "revoke") || !alias || !isAlias(alias)
      || !digest || !DIGEST.test(digest) || !createdAt || Number.isNaN(Date.parse(createdAt)) || !updatedAt || Number.isNaN(Date.parse(updatedAt))
      || !["open", "committed", "failed_clean", "residual", "unknown"].includes(String(item.state))
      || !Array.isArray(item.effects)) throw new Error("invalid operation");
    const allowedEffects = new Set(item.kind === "enroll" ? ENROLL_EFFECTS : REVOKE_EFFECTS);
    if (!item.effects.every(effect => isRecord(effect) && Object.keys(effect).sort().join(",") === "at,effect,phase" && allowedEffects.has(effect.effect as never)
      && (effect.phase === "intent" || effect.phase === "done") && typeof effect.at === "string" && !Number.isNaN(Date.parse(effect.at)))) throw new Error("invalid operation effects");
    if (item.finishedAt !== undefined && (typeof item.finishedAt !== "string" || Number.isNaN(Date.parse(item.finishedAt)) || (item.state === "open"))) throw new Error("invalid operation finishedAt");
    if (item.state !== "open" && item.finishedAt === undefined) throw new Error("invalid operation finishedAt");
    if (item.resolvedAt !== undefined && (typeof item.resolvedAt !== "string" || Number.isNaN(Date.parse(item.resolvedAt)) || (item.state !== "residual" && item.state !== "unknown"))) throw new Error("invalid operation resolvedAt");
    if (item.childResidual !== undefined && (item.childResidual !== true || item.kind !== "enroll")) throw new Error("invalid operation childResidual");
    const error = isRecord(item.error) && Object.keys(item.error).sort().join(",") === "code,status" && typeof item.error.code === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(item.error.code) && typeof item.error.status === "number" && Number.isInteger(item.error.status) && item.error.status >= 400 && item.error.status <= 599
      ? { code: item.error.code, status: item.error.status } : undefined;
    if (item.error !== undefined && !error) throw new Error("invalid operation error");
    if (item.kind === "revoke" && (typeof item.linkId !== "string" || !LINK_ID.test(item.linkId) || item.reserved !== undefined)) throw new Error("invalid revoke operation");
    const reservedValue = item.reserved;
    if (item.kind === "enroll") {
      if (item.linkId !== undefined || !isRecord(reservedValue) || Object.keys(reservedValue).some(key => !["apiKeyId", "exclusive", "explicitRoute", "linkId", "tunnelPort"].includes(key))
        || typeof reservedValue.linkId !== "string" || !LINK_ID.test(reservedValue.linkId) || typeof reservedValue.apiKeyId !== "string" || !API_KEY_ID.test(reservedValue.apiKeyId)
        || (reservedValue.tunnelPort !== null && (typeof reservedValue.tunnelPort !== "number" || !Number.isInteger(reservedValue.tunnelPort) || reservedValue.tunnelPort < 1 || reservedValue.tunnelPort > 65535))
        || (reservedValue.exclusive !== undefined && reservedValue.exclusive !== true)
        || (reservedValue.explicitRoute !== undefined && (reservedValue.exclusive !== true || !isRecord(reservedValue.explicitRoute)))) throw new Error("invalid enroll operation");
    }
    const reservation = isRecord(reservedValue) ? reservedValue : undefined;
    const reserved = item.kind === "enroll" ? { linkId: reservation!.linkId as string, apiKeyId: reservation!.apiKeyId as string, tunnelPort: reservation!.tunnelPort as number | null, ...(reservation!.exclusive === true ? { exclusive: true as const } : {}), ...(reservation!.explicitRoute !== undefined ? { explicitRoute: parseExplicitRoute(reservation!.explicitRoute) } : {}) } : undefined;
    const receipt = item.receipt === undefined ? undefined : isRecord(item.receipt) && Object.keys(item.receipt).sort().join(",") === "linkId,purged" && item.receipt.purged === true && item.kind === "revoke" && item.receipt.linkId === item.linkId ? { purged: true as const, linkId: item.receipt.linkId as string } : (() => { throw new Error("invalid operation receipt"); })();
    const effects = item.effects.map(effect => ({ effect: (effect as Record<string, unknown>).effect as string, phase: (effect as Record<string, unknown>).phase as string, at: (effect as Record<string, unknown>).at as string }));
    return { operationId, kind: item.kind, alias, createdAt, updatedAt,
      digest, state: item.state as string, ...(typeof item.linkId === "string" ? { linkId: item.linkId } : {}), ...(error ? { error } : {}), ...(typeof item.finishedAt === "string" ? { finishedAt: item.finishedAt } : {}),
      ...(typeof item.resolvedAt === "string" ? { resolvedAt: item.resolvedAt } : {}), ...(item.childResidual === true ? { childResidual: true as const } : {}), effects, ...(reserved ? { reserved } : {}), ...(receipt ? { receipt } : {}) };
}

function parseOperations(value: unknown): LinkOperationView[] {
  if (!isRecord(value) || Object.keys(value).join(",") !== "operations" || !Array.isArray(value.operations)) throw new Error("invalid operation list");
  if (!value.operations.every(isRecord)) throw new Error("invalid operation item");
  return value.operations.map(parseOperation);
}

export async function fetchLinkRoutes(apiBase: string, linkId: string, signal?: AbortSignal): Promise<LinkRouteListView> {
  return parseRouteList(await requestLinkJson<unknown>(apiBase, `/api/link/${encodeURIComponent(linkId)}/routes`, { signal }), linkId);
}

export async function editLinkRoutes(apiBase: string, linkId: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<LinkRouteListView> {
  return parseRouteList(await requestLinkJson<unknown>(apiBase, `/api/link/${encodeURIComponent(linkId)}/routes`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal,
  }), linkId);
}

export async function fetchLinkRecovery(apiBase: string, signal?: AbortSignal): Promise<LinkRecoveryView> {
  const [tombstoneResult, operationResult] = await Promise.allSettled([
    readRecoveryJson(apiBase, "/api/link/recover", signal),
    readRecoveryJson(apiBase, "/api/link/operations", signal),
  ]);
  let tombstones: LinkRecoveryTombstoneView[] = [];
  let operations: LinkOperationView[] = [];
  let tombstonesError = false;
  let operationsError = false;
  let tombstonesErrorCode: string | undefined;
  let operationsErrorCode: string | undefined;
  if (tombstoneResult.status === "fulfilled") {
    try { tombstones = parseRecovery(tombstoneResult.value); } catch { tombstonesError = true; tombstonesErrorCode = "invalid_body"; }
  } else { tombstonesError = true; tombstonesErrorCode = tombstoneResult.reason instanceof LinkApiError ? tombstoneResult.reason.code : "unknown"; }
  if (operationResult.status === "fulfilled") {
    try { operations = parseOperations(operationResult.value); } catch { operationsError = true; operationsErrorCode = "invalid_body"; }
  } else { operationsError = true; operationsErrorCode = operationResult.reason instanceof LinkApiError ? operationResult.reason.code : "unknown"; }
  return { tombstones, operations, ...(tombstonesError ? { tombstonesError: true as const } : {}), ...(operationsError ? { operationsError: true as const } : {}), ...(tombstonesErrorCode ? { tombstonesErrorCode } : {}), ...(operationsErrorCode ? { operationsErrorCode } : {}) };
}

export async function recoverLink(apiBase: string, body: { linkId?: string; operationId?: string }): Promise<{ linkId: string; outcome?: string; purged?: boolean }> {
  const value = await requestLinkJson<unknown>(apiBase, "/api/link/recover", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!isRecord(value) || Object.keys(value).sort().join(",") !== "linkId,outcome,purged" || typeof value.linkId !== "string" || !LINK_ID.test(value.linkId) || value.outcome !== "clean" || typeof value.purged !== "boolean") throw new Error("invalid recovery result");
  if (body.linkId !== undefined && value.linkId !== body.linkId) throw new Error("recovery link mismatch");
  return { linkId: value.linkId, outcome: value.outcome, purged: value.purged };
}

export async function fetchLinkOperation(apiBase: string, operationId: string): Promise<LinkOperationView> {
  const value = await requestLinkJson<unknown>(apiBase, `/api/link/operations/${encodeURIComponent(operationId)}`);
  if (!isRecord(value)) throw new Error("invalid operation");
  const operation = parseOperation(value);
  if (operation.operationId !== operationId) throw new Error("operation id mismatch");
  return operation;
}

export async function resolveLinkOperation(apiBase: string, operationId: string): Promise<LinkOperationView> {
  const value = await requestLinkJson<unknown>(apiBase, `/api/link/operations/${encodeURIComponent(operationId)}/resolve`, {
    method: "POST", headers: { "content-type": "application/json" }, body: "{}",
  });
  if (!isRecord(value)) throw new Error("invalid operation");
  const operation = parseOperation(value);
  if (operation.operationId !== operationId) throw new Error("operation id mismatch");
  return operation;
}
