export type ApiPlane = "machine" | "shared";
export type UsageTopology = "home" | "hub" | "link" | "unknown";
export type SharedTransport = "same-origin" | "direct" | "relay";

// Read without removing the tag: unlike the session meta, which is consumed once so a credential does not linger
// in the DOM, the role is non-secret and may be read again.
export function runtimeRoleFromDocument(): "standalone" | "hub" | "client" | null {
  if (typeof document === "undefined") return null;
  const meta = document.querySelector('meta[name="opencodex-runtime-role"]');
  const role = meta?.getAttribute("content")?.trim();
  return role === "standalone" || role === "hub" || role === "client" ? role : null;
}

export function isStandaloneRuntime(): boolean {
  return runtimeRoleFromDocument() === "standalone";
}

export function isConnectedRuntime(): boolean {
  return runtimeRoleFromDocument() === "client";
}

// Gate on server-declared bind auth requirement (not topology role) so 0.0.0.0 standalone prompts while loopback never does.
export function adminTokenPromptAllowed(): boolean {
  if (typeof document !== "undefined") {
    const declared = document
      .querySelector('meta[name="opencodex-management-auth-required"]')
      ?.getAttribute("content")
      ?.trim();
    if (declared === "1") return true;
    if (declared === "0") return false;
  }
  return runtimeRoleFromDocument() === "hub";
}

/** Remember needs direct HTTPS, loopback, or a plain-HTTP origin the operator listed. */
export function pageMayRememberDevice(): boolean {
  return window.location.protocol === "https:" || ["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname)
    || rememberOverHttpDeclared();
}

/**
 * The operator listed this page's plain-HTTP origin in `dashboardRememberHttpOrigins`. A missing
 * tag means it is not listed or the server predates the setting; Remember then stays disabled here.
 */
export function rememberOverHttpDeclared(): boolean {
  return typeof document !== "undefined" && window.location.protocol === "http:"
    && document.querySelector('meta[name="opencodex-remember-http"]')?.getAttribute("content") === "1";
}

export interface ApiTarget {
  id: ApiPlane;
  baseUrl: string;
  serverOrigin: string;
  bootstrapPath: string;
  transport: SharedTransport;
}

export interface ApiTargets {
  connected: boolean;
  usageTopology: UsageTopology;
  machine: ApiTarget;
  shared: ApiTarget;
  apiKeyId?: string;
  /** The machine listener advertises this when its relay can check an expected target. */
  relayTargetCheck?: "expected-target-v1";
  catalogSyncedAt?: string;
  /** Remote Link Child: the shared plane is the Home, read-only, relayed by this machine. */
  link?: { linkId: string; home: string | null };
}

export interface MachineStatusV1 {
  mode: "client";
  connected: true;
  machineBase: string;
  sharedBase: string;
  sharedServerOrigin: string;
  managementTransport: "direct" | "relay";
  relayTargetCheck?: "expected-target-v1";
  apiKeyId: string;
  protocolVersion: 1;
  connectedAt: string;
  catalogSyncedAt?: string;
  hubReachability: "unknown" | "online" | "offline" | "unauthorized";
  link?: { linkId: string; home: string | null; readOnly: true };
}

function trimBase(value: string): string {
  return value.replace(/\/+$/, "");
}

function absoluteBase(value: string): URL {
  return new URL(value || "/", window.location.href);
}

function canonicalOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    if ((url.protocol !== "http:" && url.protocol !== "https:")
      || url.username || url.password || url.pathname !== "/" || url.search || url.hash) return null;
    return url.origin;
  } catch {
    return null;
  }
}

function target(id: ApiPlane, baseUrl: string, serverOrigin: string, transport: SharedTransport): ApiTarget {
  const base = trimBase(baseUrl);
  return { id, baseUrl: base, serverOrigin, bootstrapPath: `${base}/opencodex-session`, transport };
}

export function standaloneApiTargets(initialBase: string): ApiTargets {
  const resolved = absoluteBase(initialBase);
  const baseUrl = trimBase(initialBase);
  return {
    connected: false,
    usageTopology: "home",
    machine: target("machine", baseUrl, resolved.origin, "same-origin"),
    shared: target("shared", baseUrl, resolved.origin, "same-origin"),
  };
}

function validStatus(value: unknown): value is MachineStatusV1 {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return row.mode === "client" && row.connected === true && row.protocolVersion === 1
    && (row.managementTransport === "direct" || row.managementTransport === "relay")
    && typeof row.machineBase === "string" && typeof row.sharedBase === "string"
    && typeof row.sharedServerOrigin === "string" && typeof row.apiKeyId === "string"
    && row.apiKeyId.trim().length > 0 && typeof row.connectedAt === "string"
    // An unknown capability string belongs to a relay we do not understand; it reads as
    // legacy rather than a malformed status. Only the exact negotiated value opts in.
    && (row.relayTargetCheck === undefined || typeof row.relayTargetCheck === "string")
    && (row.catalogSyncedAt === undefined || typeof row.catalogSyncedAt === "string");
}

/** The optional Remote Link block; a malformed one is ignored rather than trusted. */
function linkFromStatus(value: unknown): ApiTargets["link"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  if (row.readOnly !== true || (row.home !== null && (typeof row.home !== "string" || !row.home.trim() || row.home.length > 255))) return undefined;
  if (typeof row.linkId !== "string" || !/^lnk_[0-9a-f]{16}$/.test(row.linkId)) return undefined;
  const home = typeof row.home === "string" && row.home.trim() && row.home.length <= 255 ? row.home.trim() : null;
  return { linkId: row.linkId, home };
}

export function relayUrlForPath(shared: ApiTarget, path: string): string {
  if (shared.transport !== "relay" || (!path.startsWith("/api/") && path !== "/opencodex-session")) {
    throw new TypeError("path is not eligible for the fixed hub relay");
  }
  if (path.startsWith("//") || path.includes("\\") || /%(?:2f|5c|2e)/i.test(path) || path.includes("#")) {
    throw new TypeError("encoded or authority relay path refused");
  }
  return `${trimBase(shared.baseUrl)}${path}`;
}

export function targetsFromMachineStatus(initialBase: string, status: MachineStatusV1): ApiTargets {
  if (!validStatus(status)) throw new TypeError("machine status response is invalid");
  const initial = standaloneApiTargets(initialBase);
  const machineOrigin = canonicalOrigin(status.machineBase);
  const sharedOrigin = canonicalOrigin(status.sharedServerOrigin);
  if (!machineOrigin || machineOrigin !== initial.machine.serverOrigin || !sharedOrigin) {
    throw new TypeError("machine status target origins are invalid");
  }
  let advertisedShared: URL;
  try { advertisedShared = new URL(status.sharedBase); } catch { throw new TypeError("machine status shared target is invalid"); }
  if (advertisedShared.username || advertisedShared.password || advertisedShared.search || advertisedShared.hash) {
    throw new TypeError("machine status shared target is invalid");
  }
  if (status.managementTransport === "direct") {
    if (advertisedShared.origin !== sharedOrigin || advertisedShared.pathname !== "/") {
      throw new TypeError("machine status direct target is inconsistent");
    }
  } else if (advertisedShared.origin !== machineOrigin || advertisedShared.pathname !== "/api/machine/hub-relay") {
    throw new TypeError("machine status relay target is inconsistent");
  }
  const machine = target("machine", trimBase(initialBase), machineOrigin, "same-origin");
  const shared = status.managementTransport === "relay"
    ? target("shared", `${trimBase(initialBase)}/api/machine/hub-relay`, sharedOrigin, "relay")
    : target("shared", sharedOrigin, sharedOrigin, "direct");
  const link = linkFromStatus(status.link);
  const usageTopology: UsageTopology = status.link !== undefined ? (link && status.managementTransport === "relay" ? "link" : "unknown")
    : status.managementTransport === "direct" || sharedOrigin !== machineOrigin ? "hub" : "unknown";
  return {
    connected: true, usageTopology, machine, shared, apiKeyId: status.apiKeyId,
    ...(status.relayTargetCheck === "expected-target-v1" ? { relayTargetCheck: "expected-target-v1" as const } : {}),
    catalogSyncedAt: status.catalogSyncedAt, ...(link ? { link } : {}),
  };
}

export function apiBaseForPlane(plane: ApiPlane, targets: ApiTargets): string {
  return targets[plane].baseUrl;
}

export function apiTargetIdentity(targets: ApiTargets): { key: string; label: string } {
  const linkKey = targets.link?.linkId ? `link:${targets.link.linkId}` : null;
  return {
    key: linkKey ? `${targets.shared.serverOrigin}\u0000${linkKey}` : targets.shared.serverOrigin,
    label: targets.shared.serverOrigin,
  };
}

export class ClientStateChangedError extends Error {
  constructor() {
    super("client_state_changed");
    this.name = "ClientStateChangedError";
  }
}

export async function isClientStateChangedResponse(response: Response): Promise<boolean> {
  if (response.status !== 503 || response.bodyUsed) return false;
  const body = await response.json().catch(() => null) as { error?: unknown } | null;
  return body?.error === "client_state_changed";
}

export async function discoverApiTargets(initialBase: string, signal?: AbortSignal): Promise<ApiTargets> {
  const standalone = standaloneApiTargets(initialBase);
  if (runtimeRoleFromDocument() !== "client") return standalone;
  let response: Response;
  try {
    response = await fetch(`${standalone.machine.baseUrl}/api/machine/status`, { signal, cache: "no-store" });
  } catch (error) {
    throw new Error("local machine plane unavailable", { cause: error });
  }
  if (response.status === 404) return standalone;
  if (!response.ok) {
    if (await isClientStateChangedResponse(response)) throw new ClientStateChangedError();
    throw new Error(`local machine plane refused discovery (${response.status})`);
  }
  const body = await response.json().catch(() => null);
  if (!validStatus(body)) throw new Error("local machine plane returned invalid status");
  return targetsFromMachineStatus(initialBase, body);
}
