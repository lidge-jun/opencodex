/**
 * Does the dashboard in this tab match the opencodex that is running now?
 *
 * The page keeps the code it was loaded with, while the server under it can be updated or rolled
 * back. This module compares the two builds, tells the shell, and refuses management writes the
 * running server may not understand. A mismatch alone never reloads the page.
 *
 * Every write is decided by a fresh answer from the server that will receive it, never by a
 * remembered one. api.ts binds that answer to the session the write is sent with: session tokens live
 * only in the memory of the process that issued them (src/server/gui-session.ts), so a server
 * started after the check rejects the write, and the guard runs again before any replay. An admin
 * token outlives the process, so a write that carries one names the build it was checked against.
 */
import { runtimeBuildKey } from "../../src/protocols/runtime-capabilities";
import { apiSessionRevision, currentApiTargets, fetchApiSessionValidation, setManagementWriteGuard, type ManagementWrite, type WriteDecision } from "./api";
import { isConnectedRuntime, type ApiPlane } from "./api-targets";
import { withFetchDeadline } from "./bounded-fetch";
import { catalogValue, type TKey } from "./i18n/loader";
import { getActiveLocale, interpolate } from "./i18n/shared";
import { isCleanupWrite, isMissingFromLegacy, isVersionedWrite } from "./management-write-routes";
import { NO_BUILD, readServerRuntime, type BuildIdentity, type RuntimeSource, type ServerRuntime } from "./server-build";
import { hasUnsavedInput } from "./unsaved-input";

export type CompatibilityState =
  | "unknown" | "compatible"
  /** Same version from another commit since the page opened: a source checkout, never a release. */
  | "build-unverified"
  | "legacy" | "older-server"
  | "newer-server" | "rebuilt-server" | "unsupported";

export interface ServerStatus {
  state: CompatibilityState;
  server: BuildIdentity;
}

type WriteAccess = "all" | "legacy" | "none";
export type BlockedReason = "refresh" | "older-server" | "hub";

export interface RuntimeCompatibilitySnapshot {
  dashboard: BuildIdentity;
  /** The process that serves this page. */
  serving: ServerStatus;
  /** A Hub this dashboard manages directly; null when there is none. */
  hub: ServerStatus | null;
  /** The last write that was refused and never sent. */
  blocked: BlockedReason | null;
}

const CHECK_TIMEOUT_MS = 5_000;
const REFRESH_MARK_KEY = "ocx.dashboard-refresh";
const UNKNOWN_STATUS: ServerStatus = { state: "unknown", server: NO_BUILD };

/** The build of the code running in this tab. Tests load the module without Vite's defines. */
export function loadedDashboardBuild(): BuildIdentity {
  return {
    version: typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : null,
    buildSha: typeof __APP_BUILD_SHA__ === "string" ? __APP_BUILD_SHA__ : null,
  };
}

const VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

/** SemVer precedence: negative when left is older. Null when either text is not a version. */
export function compareVersions(left: string, right: string): number | null {
  const a = VERSION.exec(left), b = VERSION.exec(right);
  if (!a || !b) return null;
  for (let part = 1; part <= 3; part++) {
    const difference = Number(a[part]) - Number(b[part]);
    if (difference !== 0) return difference;
  }
  if (a[4] === undefined || b[4] === undefined) return Number(a[4] === undefined) - Number(b[4] === undefined);
  const x = a[4].split("."), y = b[4].split(".");
  for (let part = 0; part < Math.max(x.length, y.length); part++) {
    const one = x[part], other = y[part];
    if (one === other) continue;
    if (one === undefined) return -1;
    if (other === undefined) return 1;
    const numericOne = /^\d+$/.test(one), numericOther = /^\d+$/.test(other);
    if (numericOne && numericOther) return Number(one) - Number(other);
    if (numericOne !== numericOther) return numericOne ? -1 : 1;
    return one < other ? -1 : 1;
  }
  return 0;
}

/**
 * Compare the page with one answer of the server.
 *
 * firstBuildSha is the commit the server reported when this page first asked. A source checkout can
 * hold a dashboard and an update contract from different commits. Refreshing cannot change that, so
 * a commit difference counts as a replacement only when the server's commit changed later.
 */
export function assessCompatibility(
  dashboard: BuildIdentity,
  server: ServerRuntime,
  firstBuildSha: string | null = server.buildSha,
  options: { ignoreVersion?: boolean } = {},
): CompatibilityState {
  const compared = dashboard.version !== null && server.version !== null && !options.ignoreVersion;
  const order = compared && dashboard.version !== server.version ? compareVersions(dashboard.version!, server.version!) : 0;
  // Two different versions that cannot be ordered get the stricter answer.
  if (order === null || order < 0) return "newer-server";
  if (server.contract === "unsupported") return "unsupported";
  if (order > 0) return "older-server";
  if (server.contract === "legacy") return "legacy";
  if (!compared) return server.contract === "current" ? "compatible" : "unknown";
  if (server.buildSha === null || server.buildSha === dashboard.buildSha) return "compatible";
  if (server.buildSha !== firstBuildSha) return "rebuilt-server";
  return dashboard.buildSha === null ? "compatible" : "build-unverified";
}

function writeAccess(state: CompatibilityState): WriteAccess {
  if (state === "newer-server" || state === "rebuilt-server" || state === "unsupported") return "none";
  return state === "older-server" || state === "legacy" ? "legacy" : "all";
}

export function isReadOnlyState(state: CompatibilityState): boolean {
  return writeAccess(state) === "none";
}

/** The page and the server are different builds, whichever is newer. */
export function isMismatch(state: CompatibilityState): boolean {
  return isReadOnlyState(state) || state === "older-server";
}

interface CheckTarget {
  role: "serving" | "hub";
  key: string;
  base: string;
  source: RuntimeSource;
}

interface CheckedServer {
  key: string;
  sequence: number;
  firstBuildSha: string | null;
  status: ServerStatus;
  comparesBuilds: boolean;
  /** Sessions the last answer was read under; see checkedWhileUnloading. */
  sessions: Record<ApiPlane, object | null>;
}

const checked = new Map<CheckTarget["role"], CheckedServer>();
/** The latest check that did not identify the server. An older good answer no longer clears a write. */
const failedChecks = new Map<CheckTarget["role"], number>();
const listeners = new Set<() => void>();
let snapshot: RuntimeCompatibilitySnapshot | null = null;
let blocked: BlockedReason | null = null;
let checkSequence = 0;
let unloading = false;

/** The server that receives a plane's requests. A relayed plane is received by this machine's listener. */
function targetForPlane(plane: ApiPlane): CheckTarget {
  const targets = currentApiTargets();
  if (plane === "shared" && targets.connected && targets.shared.transport === "direct") {
    return { role: "hub", key: targets.shared.serverOrigin, base: targets.shared.baseUrl, source: "management" };
  }
  return {
    role: "serving", key: targets.machine.serverOrigin, base: targets.machine.baseUrl,
    source: targets.connected || isConnectedRuntime() ? "health" : "management",
  };
}

function sameStatus(left: ServerStatus | null, right: ServerStatus | null): boolean {
  return left === right || (!!left && !!right && left.state === right.state
    && left.server.version === right.server.version && left.server.buildSha === right.server.buildSha);
}

function publish(): void {
  const previous = snapshot;
  const next: RuntimeCompatibilitySnapshot = {
    dashboard: loadedDashboardBuild(),
    serving: checked.get("serving")?.status ?? UNKNOWN_STATUS,
    hub: checked.get("hub")?.status ?? null,
    blocked,
  };
  if (previous && sameStatus(previous.serving, next.serving) && sameStatus(previous.hub, next.hub) && previous.blocked === next.blocked) return;
  snapshot = next;
  for (const listener of listeners) listener();
}

export function runtimeCompatibilitySnapshot(): RuntimeCompatibilitySnapshot {
  if (!snapshot) publish();
  return snapshot!;
}

export function subscribeRuntimeCompatibility(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Vite's dev server runs working-tree code against whichever proxy is installed. Bun's test runner also sets DEV. */
function isViteDevServer(): boolean {
  return import.meta.env?.DEV === true && import.meta.env.MODE === "development";
}

type PlaneSessions = Record<ApiPlane, object | null>;
const currentSessions = (): PlaneSessions => ({ machine: apiSessionRevision("machine"), shared: apiSessionRevision("shared") });

function record(target: CheckTarget, sequence: number, server: ServerRuntime | null, before: PlaneSessions): ServerStatus {
  const stored = checked.get(target.role);
  const previous = stored?.key === target.key ? stored : undefined;
  // Nothing new to show. The caller decides from the answer itself, not from this.
  if (!server || (server.contract === "denied" && server.version === null)) return previous?.status ?? UNKNOWN_STATUS;
  const firstBuildSha = previous ? previous.firstBuildSha : server.buildSha;
  const status: ServerStatus = {
    state: assessCompatibility(loadedDashboardBuild(), server, firstBuildSha, { ignoreVersion: isViteDevServer() }),
    server: { version: server.version, buildSha: server.buildSha },
  };
  // A slow check that started earlier must not replace a newer answer.
  if (previous && previous.sequence > sequence) return status;
  if (targetForPlane(target.role === "hub" ? "shared" : "machine").key !== target.key) return status;
  const after = currentSessions();
  checked.set(target.role, {
    key: target.key, sequence, firstBuildSha, status, comparesBuilds: server.comparesBuilds === true,
    // A session that changed during the check may belong to another process than the one that answered.
    sessions: {
      machine: before.machine === after.machine ? after.machine : null,
      shared: before.shared === after.shared ? after.shared : null,
    },
  });
  if (target.role === "serving" && !isMismatch(status.state)) clearRefreshMark();
  if (writeAccess(status.state) === "all" && blockedRole() === target.role) blocked = null;
  publish();
  return status;
}

function blockedRole(): CheckTarget["role"] | null {
  return blocked === null ? null : blocked === "hub" ? "hub" : "serving";
}

async function askServer(
  plane: ApiPlane, signal: AbortSignal | undefined, renewSession: boolean,
): Promise<{ server: ServerRuntime | null; status: ServerStatus }> {
  const target = targetForPlane(plane);
  const sequence = ++checkSequence;
  const before = currentSessions();
  const request = renewSession ? undefined : (url: string, init: RequestInit) => fetchApiSessionValidation(plane, url, init);
  const failed = () => { failedChecks.set(target.role, Math.max(sequence, failedChecks.get(target.role) ?? 0)); };
  let server: ServerRuntime | null;
  try {
    server = await withFetchDeadline(CHECK_TIMEOUT_MS, signal, deadline => readServerRuntime(target.base, target.source, deadline, request));
  } catch (error) {
    if (!signal?.aborted) failed();
    throw error;
  }
  if (!server || server.contract === "denied") failed();
  return { server, status: record(target, sequence, server, before) };
}

/** Ask the server of one plane which build it is, and update the snapshot. */
export async function checkRuntimeCompatibility(plane: ApiPlane, signal?: AbortSignal): Promise<ServerStatus> {
  return (await askServer(plane, signal, true)).status;
}

/** Forget the answer of a Hub this dashboard no longer manages, also when another Hub took its place. */
export function forgetFormerHub(): void {
  const former = checked.get("hub");
  const target = targetForPlane("shared");
  if (!former || (target.role === "hub" && target.key === former.key)) return;
  checked.delete("hub");
  if (blocked === "hub") blocked = null;
  publish();
}

function refusal(status: number, code: string, key: TKey, server: string): Response {
  const error = interpolate(catalogValue(getActiveLocale(), key), { server });
  return Response.json({ error, code }, { status, headers: { "Cache-Control": "no-store" } });
}

/**
 * No check can finish while the page unloads. The write may go only to the build that was checked.
 * The session that answer was read under proves it, because no other process accepts that session. An
 * admin token or a session renewed since proves nothing. With one of those only a cleanup write goes
 * out, and it names the build, which the checked server compares. Any other server either refuses it
 * or finds nothing to clean up.
 */
function checkedWhileUnloading(write: ManagementWrite): { status: ServerStatus; comparesBuilds: boolean; nameBuild: boolean } | null {
  const target = targetForPlane(write.plane);
  const last = checked.get(target.role);
  const session = apiSessionRevision(write.plane);
  // A denied check fails under its own number, so it is excluded together with everything before it.
  if (!last || last.key !== target.key || last.sequence <= (failedChecks.get(target.role) ?? 0) || last.status.state === "unknown") return null;
  const nameBuild = !session || last.sessions[write.plane] !== session;
  if (nameBuild && (!last.comparesBuilds || !isCleanupWrite(write.method, write.path))) return null;
  return { status: last.status, comparesBuilds: last.comparesBuilds, nameBuild };
}

const unverified = () => refusal(503, "server_version_unverified", "runtimeCompat.writeUnverified", "");

/** Either the build the write may go to, or the response the caller gets instead of sending it. */
async function decideWrite(write: ManagementWrite): Promise<WriteDecision> {
  if (!isVersionedWrite(write.method, write.path)) return { build: null };
  const answer = await decideVersionedWrite(write);
  return answer instanceof Response ? { refused: answer } : answer;
}

async function decideVersionedWrite(write: ManagementWrite): Promise<Response | { build: string; comparesBuilds: boolean; nameBuild: boolean }> {
  let status: ServerStatus;
  let deniedStatus: number | undefined;
  let comparesBuilds: boolean;
  let nameBuild = false;
  if (unloading) {
    const last = checkedWhileUnloading(write);
    if (!last) return unverified();
    ({ status, comparesBuilds, nameBuild } = last);
  } else {
    try {
      const answer = await askServer(write.plane, write.signal, write.renewSession !== false);
      if (!answer.server) return unverified();
      if (answer.server.contract === "denied") deniedStatus = answer.server.deniedStatus;
      comparesBuilds = answer.server.comparesBuilds === true;
      // A refused session can still show another version on /healthz; without one nothing is known.
      status = deniedStatus !== undefined && answer.server.version === null ? UNKNOWN_STATUS : answer.status;
    } catch (error) {
      // An aborted caller and an unreachable server look the same as for the write itself.
      if (write.signal?.aborted || error instanceof TypeError) throw error;
      return unverified();
    }
  }
  const access = writeAccess(status.state);
  const hub = targetForPlane(write.plane).role === "hub";
  if (access === "all" || (access === "legacy" && !isMissingFromLegacy(write.method, write.path, write.body, write.queryProvider))) {
    // Without a session the write would get this same 401. Any other refusal leaves the server unidentified.
    if (deniedStatus === 401) return Response.json({ error: "unauthorized" }, { status: 401, headers: { "Cache-Control": "no-store" } });
    if (deniedStatus !== undefined) return unverified();
    if (blocked !== null && hub === (blocked === "hub")) {
      blocked = null;
      publish();
    }
    return { build: runtimeBuildKey(status.server), comparesBuilds, nameBuild };
  }
  blocked = hub ? "hub" : access === "legacy" ? "older-server" : "refresh";
  publish();
  const server = status.server.version ?? "?";
  if (hub) return refusal(426, "hub_version_mismatch", access === "legacy" ? "runtimeCompat.writeHubOlder" : "runtimeCompat.writeHub", server);
  return access === "legacy"
    ? refusal(426, "server_too_old", "runtimeCompat.writeOlder", server)
    : refusal(426, "dashboard_refresh_required", "runtimeCompat.writeRefresh", server);
}

const markUnloading = () => { unloading = true; };
const markShown = () => { unloading = false; };

/** Put the guard in front of every management write. Safe to call more than once. */
export function installRuntimeWriteGuard(): void {
  setManagementWriteGuard({
    check: decideWrite,
    unverified,
    cannotNameBuild: plane => refusal(426, "server_cannot_compare_builds", "runtimeCompat.writeOtherOrigin",
      checked.get(targetForPlane(plane).role)?.status.server.version ?? "?"),
  });
  // Capture: pages send their own last writes from pagehide listeners.
  window.addEventListener("pagehide", markUnloading, true);
  window.addEventListener("pageshow", markShown, true);
}

function clearRefreshMark(): void {
  try { sessionStorage.removeItem(REFRESH_MARK_KEY); } catch { /* storage may be disabled */ }
}

/** The user refreshed for this very server build and the page still does not match it. */
export function refreshDidNotHelp(status: ServerStatus): boolean {
  if (!isMismatch(status.state)) return false;
  try { return sessionStorage.getItem(REFRESH_MARK_KEY) === runtimeBuildKey(status.server); } catch { return false; }
}

/** The Refresh button. Only a person starts this. */
export function refreshDashboard(status?: ServerStatus): void {
  if (status && isMismatch(status.state)) {
    try { sessionStorage.setItem(REFRESH_MARK_KEY, runtimeBuildKey(status.server)); } catch { /* only the follow-up text is lost */ }
  }
  window.location.reload();
}

/** After an update this page started. With unsaved input on the page the banner offers the refresh instead. */
export function reloadAfterUpdate(): void {
  if (!hasUnsavedInput()) window.location.reload();
  else if (!isMismatch(runtimeCompatibilitySnapshot().serving.state)) {
    // Show the banner now; a failed check is repeated by the caller's poll.
    void checkRuntimeCompatibility("machine").catch(() => {});
  }
}

export function resetRuntimeCompatibilityForTests(): void {
  checked.clear();
  failedChecks.clear();
  listeners.clear();
  snapshot = null;
  blocked = null;
  unloading = false;
}
