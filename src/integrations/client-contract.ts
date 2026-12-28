/**
 * The one contract between the client integrations of the management API and their callers.
 *
 * `ocx client`, the older `ocx integration` spellings and the dashboard all build their requests here and read an
 * older server's state through the same projection, so an action cannot mean one thing in a terminal and
 * another in a browser. The server stays the only writer; this module names its routes and their bodies.
 *
 * The dashboard bundles and type-checks this file, so it may import only modules without Node or Bun
 * dependencies, types included. The server takes the types it shares with a browser from here.
 */
import { EXPORT_CLIENT_IDS, type ExportClientId } from "../clients/client-ids";
import { unifiedIntegrationState, type IntegrationSafetyState, type UnifiedIntegrationState } from "./unified-state";

/** Clients whose own config file holds a block that OpenCodex writes and can take back. */
export const FILE_CLIENT_IDS = EXPORT_CLIENT_IDS;
/** Clients that OpenCodex routes through settings of its own. */
export const NATIVE_CLIENT_IDS = ["claude", "claude-desktop", "codex", "grok"] as const;
/** Google clients that are pointed at the gateway. */
export const GATEWAY_CLIENT_IDS = ["antigravity", "agy"] as const;
/** Clients that are configured inside the client. OpenCodex only sees whether they call it. */
export const OBSERVED_CLIENT_IDS = ["cursor"] as const;

export type FileClientId = ExportClientId;
export type NativeClientId = (typeof NATIVE_CLIENT_IDS)[number];
export type GatewayClientId = (typeof GATEWAY_CLIENT_IDS)[number];
export type GatewaySafetyState = "connected" | "disconnected" | "drifted";
export type ObservedClientId = (typeof OBSERVED_CLIENT_IDS)[number];
export type ClientId = NativeClientId | GatewayClientId | ObservedClientId | FileClientId;
export type ClientFamily = "native" | "gateway" | "observed" | "file";

const FAMILIES: ReadonlyMap<string, ClientFamily> = new Map<string, ClientFamily>([
  ...NATIVE_CLIENT_IDS.map(id => [id, "native"] as const),
  ...GATEWAY_CLIENT_IDS.map(id => [id, "gateway"] as const),
  ...OBSERVED_CLIENT_IDS.map(id => [id, "observed"] as const),
  ...FILE_CLIENT_IDS.map(id => [id, "file"] as const),
]);
export const CLIENT_IDS = [...FAMILIES.keys()] as readonly ClientId[];
export function clientFamily(id: string): ClientFamily | undefined { return FAMILIES.get(id); }

export interface ClientRequest {
  method: "GET" | "PUT" | "POST" | "DELETE";
  /** Path and query, relative to the management origin. */
  path: string;
  body?: Record<string, unknown>;
}

/** One file client. `profile` is an Aside account ID or a Hermes profile name; no other client has profiles. */
export interface FileClientTarget {
  clientId: string;
  profile?: string | number;
}

export type ClientPlanOperation = "apply" | "overwrite" | "disable" | "restore";
/** How the generated configuration names models: the routed selector or its alias. */
export type ClientModelNames = "routed" | "alias";

/** What a previewed change is held to. The server refuses the change when the preview went stale. */
export interface ClientPlanBinding {
  operation: ClientPlanOperation;
  planFingerprint: string;
}

interface FileChangeSettings {
  /** Droid only. An empty map clears the saved defaults. */
  droidReasoningDefaults?: Record<string, string>;
  /** Hermes and Command Code only. */
  modelNames?: ClientModelNames;
}
export interface FileSwitchOptions extends FileChangeSettings {
  enabled: boolean;
  overwriteConflict?: boolean;
  binding?: ClientPlanBinding;
}
export interface FilePreviewOptions extends FileChangeSettings {
  operation: Exclude<ClientPlanOperation, "restore">;
}
export interface FileRestoreOptions {
  opId: string;
  confirmDrift: boolean;
  /** Restores through the client's own route, which refuses an operation of any other client. */
  expectedClientId?: string;
}

const FILE_ROOT = "/api/client-integrations";
const NATIVE_ROOT = "/api/native-integrations";
const GATEWAY_ROOT = "/api/gateway-clients";

function assertProfileOwner({ clientId, profile }: FileClientTarget): void {
  // Dropping the selector would change another configuration than the one that was named.
  if (profile !== undefined && clientId !== "aside" && clientId !== "hermes") throw new TypeError(`${clientId} has no profiles`);
}

/** Aside addresses a profile in the path, Hermes in the query. */
function clientPath(target: FileClientTarget): string {
  assertProfileOwner(target);
  const { clientId, profile } = target;
  const base = `${FILE_ROOT}/${encodeURIComponent(clientId)}`;
  if (clientId === "aside") return `${base}/profiles${profile === undefined ? "" : `/${encodeURIComponent(profile)}`}`;
  return profile === undefined ? base : `${base}?profile=${encodeURIComponent(profile)}`;
}

/** Verbs that act on one Aside profile. The server has no aggregate form of them. */
function asideProfilePath(target: FileClientTarget): string {
  if (target.profile === undefined) throw new TypeError("aside needs one profile for this operation");
  return clientPath(target);
}

/** Verbs every client shares carry a Hermes profile in the query, together with the client it belongs to. */
function sharedPath(verb: string, target: FileClientTarget | null): string {
  if (target) assertProfileOwner(target);
  return `${FILE_ROOT}/${verb}${target?.profile === undefined ? "" : `?client=${encodeURIComponent(target.clientId)}&profile=${encodeURIComponent(target.profile)}`}`;
}

function changeSettings({ droidReasoningDefaults, modelNames }: FileChangeSettings): Record<string, unknown> {
  return {
    ...(droidReasoningDefaults === undefined ? {} : { droidReasoningDefaults }),
    ...(modelNames === undefined ? {} : { modelNames }),
  };
}

export const fileClientsRequest = (): ClientRequest => ({ method: "GET", path: FILE_ROOT });
export const clientProfilesRequest = (clientId: "aside" | "hermes"): ClientRequest => ({ method: "GET", path: `${FILE_ROOT}/${clientId}/profiles` });
export const fileClientRequest = (target: FileClientTarget): ClientRequest => ({ method: "GET", path: clientPath(target) });

export function fileSwitchRequest(target: FileClientTarget, options: FileSwitchOptions): ClientRequest {
  return {
    method: "PUT", path: clientPath(target),
    // The waiver is sent only when asked for, so an older server sees the request it always saw.
    body: { enabled: options.enabled, ...(options.overwriteConflict ? { overwriteConflict: true } : {}), ...options.binding, ...changeSettings(options) },
  };
}

export function filePreviewRequest(target: FileClientTarget, options: FilePreviewOptions): ClientRequest {
  const body = { operation: options.operation, ...changeSettings(options) };
  return target.clientId === "aside" ? { method: "POST", path: `${asideProfilePath(target)}/preview`, body }
    : { method: "POST", path: sharedPath("preview", target), body: { clientId: target.clientId, ...body } };
}

/** Settles an interrupted change and starts no other one. */
export function fileRecoverRequest(target: FileClientTarget): ClientRequest {
  return target.clientId === "aside" ? { method: "POST", path: `${asideProfilePath(target)}/recover`, body: {} }
    : { method: "POST", path: sharedPath("recover", target), body: { clientId: target.clientId } };
}

function restorePath(target: FileClientTarget | null, expectedClientId: string | undefined): string {
  if (expectedClientId !== undefined) return `${clientPath({ clientId: expectedClientId })}/restore`;
  return target?.clientId === "aside" ? `${asideProfilePath(target)}/restore` : sharedPath("restore", target);
}

/** Without a target the server finds the client from the operation. */
export function fileRestoreRequest(target: FileClientTarget | null, options: FileRestoreOptions & { binding?: ClientPlanBinding }): ClientRequest {
  const { binding, ...body } = options;
  return { method: "POST", path: restorePath(target, options.expectedClientId), body: { ...body, ...binding } };
}

export function fileRestorePreviewRequest(target: FileClientTarget | null, options: FileRestoreOptions): ClientRequest {
  if (target?.clientId === "aside") return { method: "POST", path: `${asideProfilePath(target)}/preview`, body: { operation: "restore", ...options } };
  return {
    method: "POST", body: { ...options },
    path: options.expectedClientId === undefined ? sharedPath("restore/preview", target) : `${restorePath(null, options.expectedClientId)}/preview`,
  };
}

export function fileHistoryRequest(target: FileClientTarget | null): ClientRequest {
  if (target?.clientId === "aside") return { method: "GET", path: `${clientPath(target)}/journal` };
  return { method: "GET", path: target && target.profile === undefined ? `${FILE_ROOT}/journal?client=${encodeURIComponent(target.clientId)}` : sharedPath("journal", target) };
}

/** An operation ID names its client, so only a store of its own (Aside, a Hermes profile) is addressed. */
export function fileHistoryRemoveRequest(target: FileClientTarget | null, opId: string): ClientRequest {
  const path = target?.clientId === "aside" ? `${clientPath(target)}/journal` : sharedPath("journal", target);
  return { method: "DELETE", path: `${path}${path.includes("?") ? "&" : "?"}opId=${encodeURIComponent(opId)}` };
}

export const asideSyncRequest = (): ClientRequest => ({ method: "POST", path: `${FILE_ROOT}/aside/sync`, body: {} });

export const nativeClientsRequest = (): ClientRequest => ({ method: "GET", path: NATIVE_ROOT });
export const nativeSwitchRequest = (clientId: NativeClientId, enabled: boolean): ClientRequest =>
  ({ method: "PUT", path: `${NATIVE_ROOT}/${clientId}`, body: { enabled } });
export const cursorRequest = (): ClientRequest => ({ method: "GET", path: `${NATIVE_ROOT}/cursor` });
export const cursorInstallerRequest = (): ClientRequest => ({ method: "GET", path: `${NATIVE_ROOT}/cursor/local-installer` });

export const gatewayClientsRequest = (): ClientRequest => ({ method: "GET", path: GATEWAY_ROOT });
export const gatewayActionRequest = (clientId: GatewayClientId, action: "connect" | "disconnect", model?: string): ClientRequest =>
  ({ method: "POST", path: `${GATEWAY_ROOT}/${clientId}/${action}`, body: model ? { model } : {} });

/**
 * The state every surface shows. The server sends it since the six-state contract; the rest of each function
 * reads the detailed state of an older server, for example a Remote Link Home that was not updated yet.
 */
export function fileClientState(status: { unifiedState?: UnifiedIntegrationState; state: IntegrationSafetyState; installed: boolean }): UnifiedIntegrationState {
  return status.unifiedState ?? unifiedIntegrationState({ safetyState: status.state, installed: status.installed, pending: false });
}
export const nativeClientState = fileClientState;
/**
 * Whether switching a client off works although its state blocks switching it on: the server takes out what is ours and
 * leaves the rest. The server says so with canDisconnect. Kilo's candidate issues predate that field, and there the file
 * in the way is another one than the file OpenCodex recorded.
 */
export function canDisconnectClient(status: {
  clientId: string; state: IntegrationSafetyState; safetyState?: IntegrationSafetyState; canDisconnect?: boolean;
  lastOpId?: string; reason?: string; configPath?: string; candidateFailurePath?: string;
}): boolean {
  if (status.canDisconnect === true) return true;
  if (status.clientId !== "kilo" || !status.lastOpId) return false;
  return status.reason === "candidate-conflict" || ((status.safetyState ?? status.state) === "unsafe"
    && !!status.candidateFailurePath && status.candidateFailurePath !== status.configPath);
}
export function gatewayClientState(status: { unifiedState?: UnifiedIntegrationState; state: GatewaySafetyState }): UnifiedIntegrationState {
  const safetyState = status.state === "connected" ? "current" : status.state === "drifted" ? "stale" : "absent";
  return status.unifiedState ?? unifiedIntegrationState({ safetyState, installed: true, pending: false });
}

/** How long a request from Cursor counts as connected. OpenCodex sees nothing else of its configuration. */
export const CURSOR_SEEN_WINDOW_MS = 24 * 60 * 60 * 1000;
export function cursorClientState(
  status: { unifiedState?: UnifiedIntegrationState; privateInference: { installed: boolean }; lastSeen: { at: number } | null }, now = Date.now(),
): UnifiedIntegrationState {
  const seen = status.lastSeen !== null && now - status.lastSeen.at < CURSOR_SEEN_WINDOW_MS;
  // Only Private Inference can use the gateway. A request from the regular app beside it proves no connection.
  if (!status.privateInference.installed) return "unavailable";
  return status.unifiedState ?? (seen ? "on" : "off");
}
