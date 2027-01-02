import { readConfigDiagnostics } from "../../config/diagnostics";
import { getConfigDir } from "../../config/paths";
import { hasDesktopForwardingHeaders } from "../../lib/desktop-gui-origin";
import { CORE_WASM_ABI, CORE_WASM_ID, readNativeSetManifest, runningNativeSet, type NativeSetManifestResult } from "../../lib/native-set";
import { peekOcxCoreBrainDiagnostics, type OcxCoreBrainPassiveSnapshot } from "../../lib/ocx-core-brain";
import { redactSecretString } from "../../lib/redact";
import { hasProxyEvidence } from "../../lib/request-peer-scope";
import { linkStorePath } from "../../link/paths";
import { readLinkStore, type LinkStore } from "../../link/store";
import type { LinkTunnelStatus } from "../../link/supervisor";
import { localEngineSelection, resolveEngineSelection, type EngineBlocker } from "../../runtime/engine-selection";
import { homeLeaseSnapshot } from "../../runtime/home-lease";
import { HOME_LOCK_UNSUPPORTED } from "../../runtime/home-lease-descriptor";
import { ownedProcessesSnapshot, type OwnedProcessesSnapshot } from "../../runtime/owned-processes";
import { STATE_STORE_FORMATS } from "../../state/formats";
import { readStateManifest, STATE_MANIFEST_SCHEMA, type StateManifestRead } from "../../state/manifest";
import { activationHome, readActivationJournal, type ActivationRecord } from "../../update/activation-journal.mjs";
import { defaultUpdateTag, detectInstall, type Installer } from "../../update/index";
import { readUpdateJobForStatus, type UpdateJobState } from "../../update/job";
import type { OcxConfig } from "../../types";
import { jsonResponse } from "../auth-cors";
import { runtimeCapabilities } from "../runtime-capabilities";
import type { ManagementContext } from "./context";
import { engineDiagnostics } from "./engine-settings";

export const SYSTEM_RUNTIME_SCHEMA = "ocx.system-runtime/1";
const PROCESS_STARTED_AT = new Date(Date.now() - Math.round(process.uptime() * 1000)).toISOString();
const WASM_RESPONSIBILITIES = Object.freeze([
  "protocol_sse", "protocol_turn_eval", "protocol_body_veto",
  "quota_parse", "pool_select", "circuit_breaker",
] as const);
const KNOWN_FORMAT_VERSIONS: Readonly<Record<string, number>> = Object.freeze(
  Object.fromEntries(STATE_STORE_FORMATS.map(({ id, format }) => [id, format])),
);

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const HEX40_RE = /^[0-9a-f]{40}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const SAFE_IDENT_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/i;
const SAFE_REASON_RE = /^[a-z0-9_:-]{1,64}$/i;
const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;
const PATH_LIKE_RE = /(?:[A-Za-z]:[\\/]|\/(?:Users|home|tmp|var|etc|opt|mnt|root|private|proc|sys|dev|usr)\/)/;
const EMAIL_LIKE_RE = /\b[^\s@]+@[^\s@]+\.[^\s@]+\b/;

const UPDATE_PHASE_SET = new Set<string>([
  "pre_snapshot", "pre_spawn", "activating", "swapped", "probation", "rolling_back",
  "recovery_required", "installed_pending_verification", "verified_committed",
  "committed", "cancelled", "closed",
]);
const ROLLBACK_ELIGIBLE_PHASES = new Set<string>(["activating", "swapped", "probation", "rolling_back"]);
const INSTALLER_SET = new Set<string>(["bun", "npm", "pnpm", "mise", "source", "standalone"]);
const ROLE_SET = new Set<string>(["standalone", "hub", "client"]);
const JOB_STATUS_SET = new Set<string>(["running", "restarting", "succeeded", "failed"]);
const LEASE_STATE_SET = new Set<string>(["held", "unsupported", "lost", "unheld"]);

type SectionStatus = "ok" | "error";
type RuntimeRole = "standalone" | "hub" | "client" | "unknown";
type ListenerState = "off" | "listening" | "failed" | "unknown";
type ManifestStatus = "present" | "missing" | "unreadable" | "invalid" | "mismatch" | "unknown";
type LeaseState = "held" | "unsupported" | "lost" | "unheld" | "unknown";
type InstallerStatus = "bun" | "npm" | "pnpm" | "mise" | "source" | "standalone" | "unknown";
type JobStatus = "running" | "restarting" | "succeeded" | "failed" | "idle" | "unknown";
type RollbackJournalStatus = "known" | "absent" | "malformed" | "unreadable" | "out_of_scope" | "unknown";

export interface RuntimeStatusCollectors {
  readHomeLease?: () => ReturnType<typeof homeLeaseSnapshot>;
  readEngineDiagnostics?: (lease: ReturnType<typeof homeLeaseSnapshot>) => ReturnType<typeof engineDiagnostics>;
  readWasmBrain?: () => OcxCoreBrainPassiveSnapshot;
  readNativeManifest?: () => NativeSetManifestResult;
  readOwnedProcesses?: () => OwnedProcessesSnapshot;
  readLinkStore?: () => LinkStore;
  readLinkSupervisorStates?: () => readonly LinkTunnelStatus[] | null;
  readLinkListenerState?: () => ListenerState;
  readStateManifest?: () => StateManifestRead;
  readInstaller?: () => Installer;
  readUpdateJob?: () => UpdateJobState | null;
  readActivationJournal?: () => ReturnType<typeof readActivationJournal>;
}

export interface RuntimeStatusLocal {
  schema: typeof SYSTEM_RUNTIME_SCHEMA;
  schemaVersion: 1;
  scope: "local";
  source: "proxy" | "local";
  observedAt: string;
  partial: boolean;
  sections: { engine: SectionStatus; wasm: SectionStatus; helpers: SectionStatus; storage: SectionStatus; update: SectionStatus };
  engine: {
    status: SectionStatus;
    active: { engine: "ts" | "unknown"; version: string | null; buildSha: string | null; startedAt: string | null; protocol: string | null; runtimeRole: RuntimeRole };
    selection: { status: "ok" | "unavailable" | "error"; requested: string | null; engine: "ts" | null; blockers: EngineBlocker[] };
    homeLease: { state: LeaseState; writerEpoch: number | null; engineSwitchBlocked: string | null };
  };
  wasm: {
    status: SectionStatus;
    enabled: boolean | null;
    loaded: boolean | null;
    backend: "wasm-wasi" | "wasm-linear" | "ts-fallback" | "unknown";
    abiVersion: number | null;
    fallbackReason: string | null;
    manifest: { status: ManifestStatus; buildVersion: string | null; buildCommit: string | null; sha256: string | null; artifactAbi: number | null };
    responsibilities: { supported: readonly string[]; active: readonly string[] } | null;
  };
  helpers: {
    status: SectionStatus;
    ownedProcesses: { status: "tracked" | "untracked" | "unknown"; blocked: boolean | null; total: number | null; acpCount: number | null; sshCount: number | null; cliCount: number | null; unconfirmedCount: number | null };
    remoteLink: { status: "ok" | "unavailable" | "unknown"; role: "standalone" | "home" | "child" | "unknown"; listenerState: ListenerState; totalLinks: number | null; ocxChildCount: number | null; fullChildCount: number | null; connectedCount: number | null; reconnectingCount: number | null; failedCount: number | null };
  };
  storage: {
    status: SectionStatus;
    stateManifestSchema: number | null;
    manifestStatus: "ready" | "missing" | "corrupt" | "unsupported" | "unknown";
    writtenBy: { version: string | null; engine: string | null };
    knownStoreCount: number | null;
    recordedStoreCount: number | null;
    formatVersions: Record<string, number> | null;
  };
  update: {
    status: SectionStatus;
    installer: InstallerStatus;
    channel: "latest" | "preview" | "unknown";
    job: { status: JobStatus; targetVersion: string | null; updatedAt: string | null };
    rollback: { journalStatus: RollbackJournalStatus; phase: string | null; eligible: boolean | null; reason: string | null };
  };
}

export interface RuntimeStatusRemote {
  schema: typeof SYSTEM_RUNTIME_SCHEMA;
  schemaVersion: 1;
  scope: "remote";
  source: "proxy" | "local";
  observedAt: string;
  partial: boolean;
  sections: RuntimeStatusLocal["sections"];
  engine: {
    status: SectionStatus;
    active: { engine: "ts" | "unknown"; version: string | null; buildSha: string | null; startedAt: string | null; runtimeRole: RuntimeRole };
    selection: { status: "ok" | "unavailable" | "error"; engine: "ts" | null; blockerCount: number | null };
  };
  wasm: { status: SectionStatus; enabled: boolean | null; backend: RuntimeStatusLocal["wasm"]["backend"]; abiVersion: number | null };
  helpers: { status: SectionStatus; remoteLinkRole: RuntimeStatusLocal["helpers"]["remoteLink"]["role"]; remoteLinkListenerState: ListenerState };
  storage: { status: SectionStatus; stateManifestSchema: number | null; manifestStatus: RuntimeStatusLocal["storage"]["manifestStatus"] };
  update: { status: SectionStatus; jobStatus: JobStatus; rollbackEligible: boolean | null };
}

const isSecretFree = (value: string): boolean =>
  !PATH_LIKE_RE.test(value) && !EMAIL_LIKE_RE.test(value) && redactSecretString(value) === value;
const cleanSemver = (value: unknown): string | null =>
  typeof value === "string" && SEMVER_RE.test(value) && isSecretFree(value) ? value : null;
const cleanIdent = (value: unknown): string | null =>
  typeof value === "string" && SAFE_IDENT_RE.test(value) && isSecretFree(value) ? value : null;
const cleanReason = (value: unknown): string | null =>
  typeof value === "string" && SAFE_REASON_RE.test(value) && isSecretFree(value) ? value : null;
const cleanIsoTimestamp = (value: unknown): string | null =>
  typeof value === "string" && ISO_TS_RE.test(value) && Number.isFinite(Date.parse(value)) ? value : null;
const cleanHex = (value: unknown, pattern: RegExp): string | null =>
  typeof value === "string" && pattern.test(value) ? value : null;
const cleanRole = (value: unknown): RuntimeRole =>
  typeof value === "string" && ROLE_SET.has(value) ? value as RuntimeRole : "unknown";

function cleanBlockers(raw: readonly EngineBlocker[] | undefined): EngineBlocker[] {
  if (!Array.isArray(raw)) return [];
  const out: EngineBlocker[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const kind = item.kind === "version" || item.kind === "home" || item.kind === "provider" || item.kind === "feature"
      ? item.kind
      : null;
    const id = cleanIdent(item.id);
    const message = typeof item.message === "string" && item.message.length <= 200 && isSecretFree(item.message) ? item.message : null;
    if (kind && id && message) out.push({ kind, id, message });
  }
  return out;
}

function sanitizeOutputTree(value: unknown): unknown {
  if (typeof value === "string") return isSecretFree(value) ? value : "unknown";
  if (Array.isArray(value)) return value.map(sanitizeOutputTree);
  if (value === null || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(value)) out[key] = sanitizeOutputTree(field);
  return out;
}

function collectEngineSection(options: {
  source: "proxy" | "local";
  version?: string;
  config?: Pick<OcxConfig, "runtimeRole">;
  collectors: RuntimeStatusCollectors;
}): RuntimeStatusLocal["engine"] {
  try {
    const lease = (options.collectors.readHomeLease ?? homeLeaseSnapshot)();
    const leaseState: LeaseState = LEASE_STATE_SET.has(lease.state) ? lease.state : "unknown";
    const writerEpoch = typeof lease.writerEpoch === "number" && Number.isSafeInteger(lease.writerEpoch) ? lease.writerEpoch : null;
    const switchBlocked = lease.engineSwitchBlocked === HOME_LOCK_UNSUPPORTED ? HOME_LOCK_UNSUPPORTED : null;

    let runtimeRole: RuntimeRole = options.config ? cleanRole(options.config.runtimeRole ?? "standalone") : "unknown";
    let selection: RuntimeStatusLocal["engine"]["selection"];
    if (options.source === "proxy" || options.collectors.readEngineDiagnostics) {
      const diag = (options.collectors.readEngineDiagnostics ?? engineDiagnostics)(lease);
      selection = "engineSelection" in diag && diag.engineSelection
        ? {
          status: "ok",
          requested: cleanIdent(diag.engineSelection.requested) ?? "unknown",
          engine: diag.engineSelection.engine === "ts" ? "ts" : null,
          blockers: cleanBlockers(diag.engineSelection.blockers),
        }
        : { status: "unavailable", requested: null, engine: null, blockers: [] };
    } else {
      const diag = readConfigDiagnostics({ passive: true });
      runtimeRole = diag.source === "fallback" ? "unknown" : cleanRole(diag.config.runtimeRole ?? "standalone");
      if (diag.source === "fallback") {
        selection = { status: "unavailable", requested: null, engine: null, blockers: [] };
      } else {
        const configDir = getConfigDir();
        const resolved = options.collectors.readHomeLease
          ? resolveEngineSelection(diag.config.engine, switchBlocked === HOME_LOCK_UNSUPPORTED, { config: diag.config, configDir })
          : localEngineSelection(diag.config.engine, configDir, diag.config);
        selection = {
          status: "ok",
          requested: cleanIdent(resolved.requested) ?? "unknown",
          engine: resolved.engine,
          blockers: cleanBlockers(resolved.blockers),
        };
      }
    }

    const activeProtocol = typeof runtimeCapabilities.protocol === "string" && isSecretFree(runtimeCapabilities.protocol)
      ? runtimeCapabilities.protocol : null;
    return {
      status: "ok",
      active: {
        engine: runtimeCapabilities.engine === "ts" ? "ts" : "unknown",
        version: cleanSemver(options.version ?? runtimeCapabilities.version),
        buildSha: cleanHex(runtimeCapabilities.buildSha, HEX40_RE),
        startedAt: options.source === "proxy" ? PROCESS_STARTED_AT : null,
        protocol: activeProtocol,
        runtimeRole,
      },
      selection,
      homeLease: { state: leaseState, writerEpoch, engineSwitchBlocked: switchBlocked },
    };
  } catch {
    return {
      status: "error",
      active: { engine: "unknown", version: null, buildSha: null, startedAt: null, protocol: null, runtimeRole: "unknown" },
      selection: { status: "error", requested: null, engine: null, blockers: [] },
      homeLease: { state: "unknown", writerEpoch: null, engineSwitchBlocked: null },
    };
  }
}

function mapManifestStatus(result: NativeSetManifestResult): RuntimeStatusLocal["wasm"]["manifest"] {
  if (!result.ok) {
    const code = result.failure.code;
    const status: ManifestStatus = code === "manifest_missing" ? "missing"
      : code === "manifest_unreadable" ? "unreadable"
      : code === "manifest_invalid" ? "invalid"
      : (code === "version_mismatch" || code === "commit_mismatch") ? "mismatch" : "unknown";
    return { status, buildVersion: null, buildCommit: null, sha256: null, artifactAbi: null };
  }
  const entry = result.manifest.artifacts.find(item => item.id === CORE_WASM_ID);
  return {
    status: entry ? "present" : "missing",
    buildVersion: cleanSemver(result.manifest.version),
    buildCommit: cleanHex(result.manifest.commit, HEX40_RE),
    sha256: entry ? cleanHex(entry.sha256, HEX64_RE) : null,
    artifactAbi: entry && Number.isSafeInteger(entry.abi) ? entry.abi : null,
  };
}

function collectWasmSection(collectors: RuntimeStatusCollectors): RuntimeStatusLocal["wasm"] {
  try {
    const brain = (collectors.readWasmBrain ?? peekOcxCoreBrainDiagnostics)();
    const manifest = mapManifestStatus((collectors.readNativeManifest ?? (() => readNativeSetManifest(runningNativeSet())))());
    const backend = brain.backend === "wasm-wasi" || brain.backend === "wasm-linear" || brain.backend === "ts-fallback"
      ? brain.backend : "unknown";
    const activeWasm = backend === "wasm-wasi" || backend === "wasm-linear";
    return {
      status: "ok",
      enabled: typeof brain.wasmEnabled === "boolean" ? brain.wasmEnabled : null,
      loaded: typeof brain.loaded === "boolean" ? brain.loaded : null,
      backend,
      abiVersion: Number.isSafeInteger(brain.abiVersion) ? brain.abiVersion : CORE_WASM_ABI,
      fallbackReason: brain.fallbackReason === null ? null : (cleanReason(brain.fallbackReason) ?? "unknown"),
      manifest,
      responsibilities: { supported: [...WASM_RESPONSIBILITIES], active: activeWasm ? [...WASM_RESPONSIBILITIES] : [] },
    };
  } catch {
    return {
      status: "error", enabled: null, loaded: null, backend: "unknown", abiVersion: null, fallbackReason: null,
      manifest: { status: "unknown", buildVersion: null, buildCommit: null, sha256: null, artifactAbi: null },
      responsibilities: null,
    };
  }
}

function countTunnelStates(states: readonly LinkTunnelStatus[] | null) {
  if (!states) return { connectedCount: null, reconnectingCount: null, failedCount: null };
  let connectedCount = 0, reconnectingCount = 0, failedCount = 0;
  for (const item of states) {
    if (item.direction !== "hub-initiated") continue;
    if (item.suspended || item.orphan === "orphan-unverified" || item.state.kind === "failed") failedCount += 1;
    else if (item.state.kind === "connected") connectedCount += 1;
    else if (item.state.kind === "reconnecting" || item.state.kind === "connecting") reconnectingCount += 1;
  }
  return { connectedCount, reconnectingCount, failedCount };
}

function emptyRemoteLink(status: "unavailable" | "unknown"): RuntimeStatusLocal["helpers"]["remoteLink"] {
  return {
    status, role: "unknown", listenerState: "unknown", totalLinks: null, ocxChildCount: null,
    fullChildCount: null, connectedCount: null, reconnectingCount: null, failedCount: null,
  };
}

function collectHelpersSection(runtimeRole: RuntimeRole, collectors: RuntimeStatusCollectors): RuntimeStatusLocal["helpers"] {
  try {
    const owned = (collectors.readOwnedProcesses ?? ownedProcessesSnapshot)();
    const ownedProcesses: RuntimeStatusLocal["helpers"]["ownedProcesses"] = {
      status: owned.tracked ? "tracked" : "untracked",
      blocked: owned.blocked, total: owned.total, acpCount: owned.acpCount,
      sshCount: owned.sshCount, cliCount: owned.cliCount, unconfirmedCount: owned.unconfirmedCount,
    };
    let remoteLink: RuntimeStatusLocal["helpers"]["remoteLink"];
    try {
      const store = (collectors.readLinkStore ?? (() => readLinkStore(linkStorePath())))();
      let ocxChildCount = 0, fullChildCount = 0;
      for (const link of store.links) {
        if (link.childKind === "ephemeral") ocxChildCount += 1;
        else fullChildCount += 1;
      }
      const rawListener = collectors.readLinkListenerState ? collectors.readLinkListenerState() : "unknown";
      const listenerState: ListenerState = rawListener === "off" || rawListener === "listening" || rawListener === "failed"
        ? rawListener : "unknown";
      const counts = countTunnelStates(collectors.readLinkSupervisorStates ? collectors.readLinkSupervisorStates() : null);
      const role = runtimeRole === "client" ? "child" : store.links.length > 0 ? "home" : "standalone";
      remoteLink = { status: "ok", role, listenerState, totalLinks: store.links.length, ocxChildCount, fullChildCount, ...counts };
    } catch {
      remoteLink = emptyRemoteLink("unavailable");
    }
    return { status: "ok", ownedProcesses, remoteLink };
  } catch {
    return {
      status: "error",
      ownedProcesses: { status: "unknown", blocked: null, total: null, acpCount: null, sshCount: null, cliCount: null, unconfirmedCount: null },
      remoteLink: emptyRemoteLink("unknown"),
    };
  }
}

function collectStorageSection(collectors: RuntimeStatusCollectors): RuntimeStatusLocal["storage"] {
  try {
    const manifest = (collectors.readStateManifest ?? readStateManifest)();
    if (manifest.kind === "ready") {
      return {
        status: "ok",
        stateManifestSchema: Number.isSafeInteger(manifest.manifest.schema) ? manifest.manifest.schema : STATE_MANIFEST_SCHEMA,
        manifestStatus: "ready",
        writtenBy: {
          version: cleanSemver(manifest.manifest.writtenBy.version) ?? "unknown",
          engine: cleanIdent(manifest.manifest.writtenBy.engine) ?? "unknown",
        },
        knownStoreCount: STATE_STORE_FORMATS.length,
        recordedStoreCount: Object.keys(manifest.manifest.stores).length,
        formatVersions: { ...KNOWN_FORMAT_VERSIONS },
      };
    }
    return {
      status: "ok",
      stateManifestSchema: manifest.kind === "unsupported" && Number.isSafeInteger(manifest.schema) ? manifest.schema : STATE_MANIFEST_SCHEMA,
      manifestStatus: manifest.kind,
      writtenBy: { version: null, engine: null },
      knownStoreCount: STATE_STORE_FORMATS.length,
      recordedStoreCount: null,
      formatVersions: { ...KNOWN_FORMAT_VERSIONS },
    };
  } catch {
    return {
      status: "error", stateManifestSchema: null, manifestStatus: "unknown",
      writtenBy: { version: null, engine: null }, knownStoreCount: null, recordedStoreCount: null, formatVersions: null,
    };
  }
}

function summarizeRollback(result: ReturnType<typeof readActivationJournal>): RuntimeStatusLocal["update"]["rollback"] {
  if (result.status === "known") {
    const record: ActivationRecord = result.value;
    const phase = typeof record.phase === "string" && UPDATE_PHASE_SET.has(record.phase) ? record.phase : "unknown";
    const eligible = record.kind === "update" && record.schema === 1 && ROLLBACK_ELIGIBLE_PHASES.has(record.phase);
    return { journalStatus: "known", phase, eligible, reason: eligible ? "journal-phase" : "journal-not-rollback-eligible" };
  }
  if (result.status === "absent") return { journalStatus: "absent", phase: null, eligible: false, reason: "journal-absent" };
  const status: RollbackJournalStatus = result.status === "malformed" || result.status === "unreadable" || result.status === "out_of_scope"
    ? result.status : "unknown";
  return { journalStatus: status, phase: null, eligible: null, reason: null };
}

function collectUpdateSection(version: string | null, collectors: RuntimeStatusCollectors): RuntimeStatusLocal["update"] {
  try {
    const rawInstaller = (collectors.readInstaller ?? detectInstall)();
    const installer: InstallerStatus = INSTALLER_SET.has(rawInstaller) ? rawInstaller as InstallerStatus : "unknown";
    const channel = version ? defaultUpdateTag(version) : "unknown";
    const rawJob = (collectors.readUpdateJob ?? (() => readUpdateJobForStatus()))();
    const job: RuntimeStatusLocal["update"]["job"] = rawJob === null
      ? { status: "idle", targetVersion: null, updatedAt: null }
      : {
        status: JOB_STATUS_SET.has(rawJob.status) ? rawJob.status as JobStatus : "unknown",
        targetVersion: cleanSemver(rawJob.latestVersion),
        updatedAt: cleanIsoTimestamp(rawJob.updatedAt),
      };
    let rollback: RuntimeStatusLocal["update"]["rollback"];
    try {
      const readJournal = collectors.readActivationJournal
        ?? (() => readActivationJournal({ home: activationHome(getConfigDir()), kind: "update" }));
      rollback = summarizeRollback(readJournal());
    } catch {
      rollback = { journalStatus: "unknown", phase: null, eligible: null, reason: null };
    }
    return { status: "ok", installer, channel, job, rollback };
  } catch {
    return {
      status: "error", installer: "unknown", channel: "unknown",
      job: { status: "unknown", targetVersion: null, updatedAt: null },
      rollback: { journalStatus: "unknown", phase: null, eligible: null, reason: null },
    };
  }
}

function projectRemoteRuntimeStatus(local: RuntimeStatusLocal): RuntimeStatusRemote {
  return {
    schema: local.schema, schemaVersion: local.schemaVersion, scope: "remote",
    source: local.source, observedAt: local.observedAt, partial: local.partial,
    sections: { ...local.sections },
    engine: {
      status: local.engine.status,
      active: {
        engine: local.engine.active.engine, version: local.engine.active.version,
        buildSha: local.engine.active.buildSha, startedAt: local.engine.active.startedAt,
        runtimeRole: local.engine.active.runtimeRole,
      },
      selection: {
        status: local.engine.selection.status, engine: local.engine.selection.engine,
        blockerCount: local.engine.selection.status === "ok" ? local.engine.selection.blockers.length : null,
      },
    },
    wasm: { status: local.wasm.status, enabled: local.wasm.enabled, backend: local.wasm.backend, abiVersion: local.wasm.abiVersion },
    helpers: {
      status: local.helpers.status,
      remoteLinkRole: local.helpers.remoteLink.role,
      remoteLinkListenerState: local.helpers.remoteLink.listenerState,
    },
    storage: {
      status: local.storage.status,
      stateManifestSchema: local.storage.stateManifestSchema,
      manifestStatus: local.storage.manifestStatus,
    },
    update: { status: local.update.status, jobStatus: local.update.job.status, rollbackEligible: local.update.rollback.eligible },
  };
}

export function collectRuntimeStatus(options: {
  source: "proxy" | "local";
  version?: string;
  config?: Pick<OcxConfig, "runtimeRole">;
  now?: () => number;
  collectors?: RuntimeStatusCollectors;
}): RuntimeStatusLocal {
  const collectors = options.collectors ?? {};
  const observedAt = new Date((options.now ?? Date.now)()).toISOString();
  const engine = collectEngineSection({ source: options.source, version: options.version, config: options.config, collectors });
  const wasm = collectWasmSection(collectors);
  const helpers = collectHelpersSection(engine.active.runtimeRole, collectors);
  const storage = collectStorageSection(collectors);
  const update = collectUpdateSection(engine.active.version, collectors);
  const sections = { engine: engine.status, wasm: wasm.status, helpers: helpers.status, storage: storage.status, update: update.status };
  const raw: RuntimeStatusLocal = {
    schema: SYSTEM_RUNTIME_SCHEMA, schemaVersion: 1, scope: "local", source: options.source,
    observedAt, partial: Object.values(sections).some(state => state === "error"),
    sections, engine, wasm, helpers, storage, update,
  };
  return sanitizeOutputTree(raw) as RuntimeStatusLocal;
}

function isLocalRuntimeCaller(
  ctx: Pick<ManagementContext, "req" | "config" | "principal" | "trustedLoopbackIngress" | "guiSessionIssuance">,
): boolean {
  if (ctx.guiSessionIssuance === "tailscale-identity") return false;
  if (hasDesktopForwardingHeaders(ctx.req) || hasProxyEvidence("public", "", undefined, ctx.req.headers)) return false;
  if (ctx.principal === "local-read-capability") return true;
  if (!ctx.trustedLoopbackIngress) return false;
  if (
    hasProxyEvidence("public", "127.0.0.1", ctx.config.dashboardTrustedProxy)
    || hasProxyEvidence("public", "::1", ctx.config.dashboardTrustedProxy)
  ) {
    return false;
  }
  return true;
}

function collectorsFromContext(ctx: ManagementContext): RuntimeStatusCollectors {
  const base = ctx.deps.runtimeStatusCollectors ?? {};
  return {
    ...base,
    readLinkStore: base.readLinkStore ?? ctx.deps.readLinkStore,
    readLinkSupervisorStates: base.readLinkSupervisorStates
      ?? (ctx.deps.linkSupervisor ? () => ctx.deps.linkSupervisor!().status() : undefined),
    readLinkListenerState: base.readLinkListenerState
      ?? (ctx.deps.linkListener ? () => ctx.deps.linkListener!().status().state : undefined),
  };
}

export async function handleRuntimeRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, version } = ctx;
  if (url.pathname === "/api/system/runtime" && req.method === "GET") {
    const local = collectRuntimeStatus({
      source: "proxy", version, config, now: ctx.deps.now, collectors: collectorsFromContext(ctx),
    });
    const body = isLocalRuntimeCaller(ctx) ? local : projectRemoteRuntimeStatus(local);
    const response = jsonResponse(body, 200, req, config);
    response.headers.set("Cache-Control", "no-store");
    return response;
  }
  return null;
}
