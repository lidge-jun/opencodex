import { parseChildOps, type ChildOpsRowView } from "./remote-link-child-ops-api";

export const LINK_ERROR_CODES = [
  "admission_timeout",
  "admission_failed",
  "child_external_provider_conflict",
  "child_port_busy",
  "compensation_failed",
  "fingerprint_failed",
  "forbidden",
  "host_confirmation_expired",
  "host_fingerprint_mismatch",
  "host_key_changed",
  "host_not_confirmed",
  "invalid_alias",
  "invalid_body",
  "invalid_job_id",
  "invalid_link_id",
  "join_connect_failed",
  "join_in_progress",
  "join_issue_failed",
  "join_port_failed",
  "join_port_mismatch",
  "join_restart_failed",
  "join_rollback_failed",
  "join_tunnel_failed",
  "job_not_found",
  "key_cleanup_failed",
  "key_issue_failed",
  "key_revoke_failed",
  "link_apply_failed",
  "link_cleanup_uncertain",
  "link_exists",
  "link_not_found",
  "link_not_home_initiated",
  "link_operation_in_progress",
  "link_pin_conflict",
  "link_remove_failed",
  "link_unavailable",
  "listener_unavailable",
  "no_eligible_links",
  "policy_write_failed",
  "probe_failed",
  "purge_unsupported",
  "remote_connect_failed",
  "remote_disconnect_failed",
  "remote_ocx_missing",
  "remote_ocx_outdated",
  "remote_ocx_unrecognized",
  "remote_plant_failed",
  "remote_plant_timeout",
  "remote_plant_unavailable",
  "remote_port_failed",
  "runtime_role_client",
  "standalone_required",
  "tailscale_session_refused",
  "trust_file_unexpected",
  "version_probe_failed",
] as const;

export type LinkErrorCode = typeof LINK_ERROR_CODES[number];

export type LinkWireDirection = "hub-initiated" | "client-initiated";
export type LinkWireState = "connecting" | "connected" | "reconnecting" | "failed" | "idle";
export type LinkListenerState = "off" | "listening" | "failed";
export type LinkRuntimeKind = "full" | "ephemeral" | "missing";
export const LINK_JOIN_DENIALS = ["pairing_required", "standalone_required", "join_port_mismatch"] as const;
export type LinkJoinDenied = typeof LINK_JOIN_DENIALS[number];

export interface LinkCandidateView { alias: string; source: string }
export interface LinkProbeView { alias: string; fingerprint: string; keyType: string }
export interface ExplicitRouteView { proxyCommand: string; user: string; port: number; identityFile?: string }
export interface LinkRouteStatusView { name: string; eligibleAt: string | null; lastOutcome: { class: string; at: string } | null }
export interface LinkRouteListView { linkId: string; pin: string; routes: string[]; exclusive?: true }
export interface LinkConfirmHostView {
  alias: string;
  fingerprint: string;
  ocxVersion: string | null;
  runtimeKind: LinkRuntimeKind;
  targetTriple: string | null;
  plantable: boolean;
  binarySizeBytes: number | null;
  plantUnavailableReason: string | null;
}
export interface LinkRowWire {
  id: string;
  alias: string;
  direction: LinkWireDirection;
  state: LinkWireState;
  since: string;
  reason: string | null;
  tunnelPort: number;
  childKind?: "full" | "ephemeral" | null;
  exclusive?: true;
  explicitRoute?: ExplicitRouteView;
  routes?: LinkRouteStatusView[];
  route?: { name: string; index: number; since: string } | null;
  routeBlocked?: string | null;
  appliedCodexSettingsDigest?: string | null;
  /** Present only on a Home that runs wp2 or later; absent rows render exactly as before. */
  child?: ChildOpsRowView | null;
}
export interface RemoteLinkStatusWire {
  role: "standalone" | "home" | "child";
  listener: { state: LinkListenerState; port: number | null };
  links: LinkRowWire[];
  child: null | { alias: string; state: LinkWireState; since: string; reason: string | null };
  /**
   * Whether this dashboard session may join a Home as a Child: a paired dashboard session on a
   * standalone runtime that listens on its configured port. The server omits the field for
   * non-dashboard callers, read as false.
   */
  joinAvailable: boolean;
  /** GUI-only gate explanation. Older servers may omit it; unknown reasons normalize to null. */
  joinDenied?: LinkJoinDenied | null;
  homeCodexSettingsDigest?: string | null;
}

const LINK_STATES: readonly LinkWireState[] = ["connecting", "connected", "reconnecting", "failed", "idle"];
const LINK_ROLES = ["standalone", "home", "child"] as const;

/**
 * The Child may still be connected after a refused apply (`residual: true`). The server's closed words pick the step:
 * residualKind plant (a purge, by remotePlatform), else residualInstall (ephemeral, full), else an install not recorded
 * (unknown). Each step is bound to the attempt's link id the answer names, used only in its exact shape; without one nothing
 * can be bound (noLink). The server's recovery prose is never read or shown.
 */
/** purgeAny: a plant whose Child platform is not known (a journalled reply), so every managed location is named. */
export type LinkResidualStep = "purge" | "purgeWindows" | "purgeAny" | "ephemeral" | "full" | "unknown" | "noLink";
/** platform: the Child's, when the answer names it; it picks the lightweight agent's managed path. */
export interface LinkResidual { readonly step: LinkResidualStep; readonly linkId: string | null; readonly platform?: "posix" | "windows" }

function residualStep(body: Record<string, unknown>): LinkResidual {
  const linkId = typeof body.linkId === "string" && /^lnk_[0-9a-f]{16}$/.test(body.linkId) ? body.linkId : null;
  if (linkId === null) return { step: "noLink", linkId: null };
  if (body.residualKind === "plant") return { step: body.remotePlatform === "windows" ? "purgeWindows" : body.remotePlatform === "posix" ? "purge" : "purgeAny", linkId };
  const platform = body.remotePlatform === "posix" || body.remotePlatform === "windows" ? body.remotePlatform : undefined;
  return { step: body.residualInstall === "ephemeral" || body.residualInstall === "full" ? body.residualInstall : "unknown", linkId, ...(platform ? { platform } : {}) };
}

export class LinkApiError extends Error {
  readonly code: string;
  readonly status: number;
  /** The server's bounded hint line (ssh stderr, the ssh runner's own failure, or the parsed remote version), shown under the translated message. */
  readonly hint: string | null;
  /** Set when the server says the Child may still be connected; null otherwise. */
  readonly residual: LinkResidual | null;
  readonly details: Record<string, unknown> | null;

  constructor(code: string, status: number, hint: string | null = null, residual: LinkResidual | null = null, details: Record<string, unknown> | null = null) {
    super(code);
    this.name = "LinkApiError";
    this.code = code;
    this.status = status;
    this.hint = hint;
    this.residual = residual;
    this.details = details;
  }
}

const HINT_MAX_CHARS = 160;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** C0/C1 controls plus the invisible and bidi formatting ranges, compared by code point. */
function isHintControl(code: number): boolean {
  return code < 0x20 || (code >= 0x7f && code <= 0x9f) || (code >= 0x200b && code <= 0x200f)
    || (code >= 0x202a && code <= 0x202e) || (code >= 0x2060 && code <= 0x206f) || code === 0xfeff;
}

/**
 * The server already bounds hints; the dashboard re-bounds them so no response can grow the UI.
 * The cap counts and cuts code points, so an astral character is never split into a lone surrogate.
 */
export function boundLinkHint(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const clean = Array.from(value, char => isHintControl(char.codePointAt(0) ?? 0) ? " " : char).join("").replace(/\s+/g, " ").trim();
  if (!clean) return null;
  const points = Array.from(clean);
  return points.length > HINT_MAX_CHARS ? `${points.slice(0, HINT_MAX_CHARS - 1).join("")}\u2026` : clean;
}

/** A link-bound refusal (#8662): the Child answered and refused, so the force dialog says that instead of "could not reach". */
export const BOUND_REFUSALS = ["child_link_mismatch", "child_residual", "child_disconnect_pending", "expect_link_unsupported"] as const;
export type BoundRefusal = typeof BOUND_REFUSALS[number];
export function boundRefusal(hint: string | null): BoundRefusal | null { return BOUND_REFUSALS.find(item => item === hint) ?? null; }

function nonEmpty(value: unknown): value is string { return typeof value === "string" && value.length > 0; }
// The store's own link-id form (src/link/store.ts). The dashboard copies an id into shell commands, so nothing else passes.
const LINK_ID = /^lnk_[0-9a-f]{16}$/;
function isLinkId(value: unknown): value is string { return typeof value === "string" && LINK_ID.test(value); }
function isLinkState(value: unknown): value is LinkWireState { return typeof value === "string" && LINK_STATES.includes(value as LinkWireState); }

function parseExplicitRoute(value: unknown): ExplicitRouteView | undefined {
  if (!isRecord(value) || typeof value.proxyCommand !== "string" || typeof value.user !== "string"
    || typeof value.port !== "number" || !Number.isInteger(value.port) || value.port < 1 || value.port > 65535
    || (value.identityFile !== undefined && typeof value.identityFile !== "string")) return undefined;
  return { proxyCommand: value.proxyCommand, user: value.user, port: value.port, ...(value.identityFile === undefined ? {} : { identityFile: value.identityFile }) };
}

function parseRouteStatus(value: unknown): LinkRouteStatusView[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.every(item => isRecord(item) && typeof item.name === "string")
    ? value.map(item => ({ name: item.name as string, eligibleAt: typeof item.eligibleAt === "string" ? item.eligibleAt : null,
      lastOutcome: isRecord(item.lastOutcome) && typeof item.lastOutcome.class === "string" && typeof item.lastOutcome.at === "string"
        ? { class: item.lastOutcome.class, at: item.lastOutcome.at } : null })) : undefined;
}

export function parseRemoteLinkStatus(value: unknown): RemoteLinkStatusWire {
  if (!isRecord(value) || !LINK_ROLES.includes(value.role as typeof LINK_ROLES[number])) throw new Error("invalid status");
  const listener = value.listener;
  if (!isRecord(listener) || !["off", "listening", "failed"].includes(String(listener.state)) || (listener.port !== null && typeof listener.port !== "number")) throw new Error("invalid listener");
  if (!Array.isArray(value.links)) throw new Error("invalid links");
  const links = value.links.map(item => {
    if (!isRecord(item) || !isLinkId(item.id) || !nonEmpty(item.alias) || !["hub-initiated", "client-initiated"].includes(String(item.direction)) || !isLinkState(item.state) || !nonEmpty(item.since) || (item.reason !== null && typeof item.reason !== "string") || typeof item.tunnelPort !== "number") throw new Error("invalid link");
    const childKind: "full" | "ephemeral" | null = item.childKind === "full" || item.childKind === "ephemeral" ? item.childKind : null;
    const appliedCodexSettingsDigest = nonEmpty(item.appliedCodexSettingsDigest) ? item.appliedCodexSettingsDigest : null;
    const explicitRoute = parseExplicitRoute(item.explicitRoute);
    const route = isRecord(item.route) && typeof item.route.name === "string" && typeof item.route.index === "number" && typeof item.route.since === "string"
      ? { name: item.route.name, index: item.route.index, since: item.route.since } : null;
    return { id: item.id, alias: item.alias, direction: item.direction as LinkWireDirection, state: item.state, since: item.since, reason: item.reason as string | null, tunnelPort: item.tunnelPort, childKind,
      ...(item.exclusive === true ? { exclusive: true as const } : {}), ...(explicitRoute ? { explicitRoute } : {}), routes: parseRouteStatus(item.routes), route,
      routeBlocked: typeof item.routeBlocked === "string" ? item.routeBlocked : null, appliedCodexSettingsDigest,
      child: parseChildOps(item.child) };
  });
  let child: RemoteLinkStatusWire["child"] = null;
  if (value.child !== null) {
    if (!isRecord(value.child) || !nonEmpty(value.child.alias) || !isLinkState(value.child.state) || !nonEmpty(value.child.since) || (value.child.reason !== null && typeof value.child.reason !== "string")) throw new Error("invalid child");
    child = { alias: value.child.alias, state: value.child.state, since: value.child.since, reason: value.child.reason as string | null };
  }
  const joinDenied = LINK_JOIN_DENIALS.includes(value.joinDenied as LinkJoinDenied) ? value.joinDenied as LinkJoinDenied : null;
  const homeCodexSettingsDigest = nonEmpty(value.homeCodexSettingsDigest) ? value.homeCodexSettingsDigest : null;
  return { role: value.role as RemoteLinkStatusWire["role"], listener: { state: listener.state as LinkListenerState, port: listener.port as number | null }, links, child, joinAvailable: value.joinAvailable === true, joinDenied, homeCodexSettingsDigest };
}

export function parseRemoteLinkConfirmation(value: unknown): LinkConfirmHostView {
  if (!isRecord(value) || !nonEmpty(value.alias) || !nonEmpty(value.fingerprint)) throw new Error("invalid confirmation");
  const runtimeKind: LinkRuntimeKind = value.runtimeKind === "ephemeral" || value.runtimeKind === "missing" ? value.runtimeKind : "full";
  if (runtimeKind === "missing") {
    if (value.ocxVersion !== null && value.ocxVersion !== undefined) throw new Error("invalid confirmation");
  } else if (!nonEmpty(value.ocxVersion)) {
    throw new Error("invalid confirmation");
  }
  return {
    alias: value.alias,
    fingerprint: value.fingerprint,
    ocxVersion: runtimeKind === "missing" ? null : String(value.ocxVersion),
    runtimeKind,
    targetTriple: nonEmpty(value.targetTriple) ? value.targetTriple : null,
    plantable: value.plantable === true,
    binarySizeBytes: typeof value.binarySizeBytes === "number" && Number.isFinite(value.binarySizeBytes) && value.binarySizeBytes > 0 ? value.binarySizeBytes : null,
    plantUnavailableReason: nonEmpty(value.plantUnavailableReason) ? value.plantUnavailableReason : null,
  };
}

export function formatBinaryMegabytes(bytes: number | null): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return "~0.9 MB";
  return `~${Math.max(0.1, bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Read link-route JSON and preserve the server's machine-readable error code. */
export async function readLinkJson<T>(response: Response): Promise<T> {
  let body: unknown;
  try {
    body = await response.json();
  } catch { /* malformed response is handled by the success-body guard below */ }

  if (!response.ok) {
    const error = isRecord(body) && isRecord(body.error) ? body.error : null;
    const code = error && typeof error.code === "string" ? error.code : "unknown";
    const residual = isRecord(body) && body.residual === true ? residualStep(body) : null;
    throw new LinkApiError(code, response.status, boundLinkHint(error?.hint), residual, error);
  }
  if (body === null || body === undefined) throw new LinkApiError("invalid_body", response.status);
  return body as T;
}

export async function requestLinkJson<T>(apiBase: string, path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${apiBase}${path}`, { ...init, cache: "no-store" });
  return readLinkJson<T>(response);
}

/** The identity `/healthz` reports without a session: the runtime role and process id. */
export interface RuntimeHealthView { role: string | null; pid: number | null }

/** Read the serving runtime's `/healthz`. Never throws: no answer, or not OpenCodex, is null. */
export async function readRuntimeHealth(apiBase: string, signal?: AbortSignal, fetchImpl: typeof fetch = fetch): Promise<RuntimeHealthView | null> {
  try {
    const response = await fetchImpl(`${apiBase}/healthz`, { cache: "no-store", signal });
    if (!response.ok) return null;
    const body: unknown = await response.json();
    if (!isRecord(body) || body.service !== "opencodex") return null;
    return { role: typeof body.role === "string" ? body.role : null, pid: typeof body.pid === "number" ? body.pid : null };
  } catch {
    return null;
  }
}

export const CHILD_RESTART_POLL_MS = 1_000;
/** The poll interval once the restart is slower than the server's own handoff budget. */
export const CHILD_RESTART_SLOW_POLL_MS = 5_000;
/**
 * The server's handoff budget plus a margin, the window `ocx restart` also observes: up to 60 s of
 * drain (`MEMORY_DRAIN_RESTART_MS`), then up to 70 s for the replacement to answer
 * (`REPLACEMENT_READY_TIMEOUT_MS`), plus 15 s. Past it the page says the restart is slow and keeps
 * checking, so a Child that comes up late still reloads the page.
 */
export const CHILD_RESTART_NOTICE_MS = 145_000;
const CHILD_RESTART_PROBE_TIMEOUT_MS = 2_000;

export interface ChildRestartWaitDeps {
  fetchImpl?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Called once when the wait passes `CHILD_RESTART_NOTICE_MS`; the wait goes on. */
  onSlow?: () => void;
}

function sleepUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(done, ms);
    function done() { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); }
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * Wait for the Child runtime that replaces this standalone after a join. It is ready when
 * `/healthz` reports `role: "client"` under a pid other than the one read before the join; only
 * then is reloading safe, because the draining parent keeps answering as standalone until it
 * exits. One small unauthenticated read per second until `CHILD_RESTART_NOTICE_MS`, then one
 * every 5 seconds, until the Child answers or the caller aborts. The wait never gives up by
 * itself: a Child that is late, or restarted by its supervisor, still brings the page back.
 */
export async function waitForChildRuntime(
  apiBase: string,
  previousPid: number | null,
  signal: AbortSignal,
  deps: ChildRestartWaitDeps = {},
): Promise<"ready" | "aborted"> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? sleepUnlessAborted;
  const noticeAt = now() + CHILD_RESTART_NOTICE_MS;
  let slow = false;
  for (;;) {
    if (signal.aborted) return "aborted";
    const health = await readRuntimeHealth(apiBase, AbortSignal.any([signal, AbortSignal.timeout(CHILD_RESTART_PROBE_TIMEOUT_MS)]), deps.fetchImpl);
    if (signal.aborted) return "aborted";
    if (health?.role === "client" && (previousPid === null || health.pid !== previousPid)) return "ready";
    if (!slow && now() >= noticeAt) {
      slow = true;
      deps.onSlow?.();
    }
    await sleep(slow ? CHILD_RESTART_SLOW_POLL_MS : CHILD_RESTART_POLL_MS, signal);
  }
}
