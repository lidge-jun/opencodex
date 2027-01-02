import { readFileSync } from "node:fs";
import { homedir, release as osRelease, userInfo } from "node:os";
import { readConfigDiagnostics } from "../config";
import { getConfigDir } from "../config/paths";
import { packageVersion } from "../lib/package-version";
import { runPassiveRead } from "../lib/passive-read";
import { lastStopRefusalCode } from "../lib/process-control";
import { REDACTED_SECRET, redactSecretString, redactSecrets, redactUrlForLog, redactUserPath } from "../lib/redact";
import {
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  PROXY_STOP_EXIT_GRACE_MS,
  launchdExitTimeoutSeconds,
  resolveShutdownTimeoutMs,
  stopExitWaitMs,
} from "../lib/shutdown-budget";
import { localEngineSelection } from "../runtime/engine-selection";
import { homeLeaseSnapshot } from "../runtime/home-lease";
import { observeHolder, readHomeLeaseDescriptor } from "../runtime/home-lease-descriptor";
import { serviceRefusalStateFile } from "../service/start-refusal-pacing.mjs";
import { collectServiceStatusJson } from "../service/status-json";
import { STATE_ROLLBACK_FLOOR, STATE_STORE_FORMATS } from "../state/formats";
import { readStateManifest } from "../state/manifest";
import {
  DESKTOP_RESTART_EXIT_CODE,
  NORMAL_EXIT_CODE,
  RESTART_EXIT_CODE,
  SERVICE_STAY_OUT_EXIT_CODE,
  STATE_REFUSED_EXIT_CODE,
  STOP_HISTORY_DEFERRED_EXIT_CODE,
  STOP_HISTORY_INCOMPLETE_EXIT_CODE,
  STOP_TEARDOWN_HANDED_OVER_EXIT_CODE,
  WINDOWS_WRAPPER_STAY_OUT_EXIT_CODE,
} from "../update/stop-contract.mjs";
import { takeFlag } from "./runtime-api";
import { observeStandingStartupRefusal } from "./startup-refusal-status";

const KEY_SCHEMA_STORES = [
  "config",
  "auth",
  "service-state",
  "routing-history",
  "usage-filter-index",
  "responses-state",
  "codex-coordinator",
  "codex-affinity",
  "thought-signature-replay",
] as const;

const URL_PATTERN = /\b[a-z][a-z0-9+.-]*:\/\/(?:[^\s"'`<>)\]/@]+@)?(?:\[[^\]\s"'`<>)]+\][^\s"'`<>)\]]*|[^\s"'`<>)\]]+)/gi;
const URL_USERINFO_FALLBACK_PATTERN = /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s@]+)@/gi;
const WINDOWS_FORWARD_USER_PATH = /([A-Za-z]:\/Users\/)[^/\s"'`<>]+/gi;

const EXTRA_TOKEN_PATTERNS: readonly RegExp[] = [
  /\b(?:sk|pk)_(?:live|test)_[A-Za-z0-9_-]{12,}\b/g,
  /\bsk-(?:proj-|ant-|svcacct-)?[A-Za-z0-9_-]{16,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\beyJ[A-Za-z0-9_-]{6,}\.eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g,
];

const GENERIC_PATH_SEGMENTS = new Set([
  "root", "bin", "tmp", "var", "usr", "etc", "opt", "dev", "run",
  "lib", "srv", "app", "home", "users", "windows", "program", "system",
]);

interface EngineReport {
  schema: "ocx.engine.report/1";
  generatedAt: string;
  runtime: {
    engine: "ts";
    requestedEngine: string;
    version: string;
    bunVersion: string | null;
    nodeVersion: string | null;
    platform: NodeJS.Platform;
    arch: string;
    osRelease: string;
  };
  engineSelection: {
    requested: string;
    engine: "ts";
    blockers: Array<{ kind: "version" | "home" | "provider"; id: string; message: string }>;
  };
  state: {
    configSource: string;
    configNewerVersion: { field: string; found: number; supported: number } | null;
    manifestKind: "missing" | "corrupt" | "unsupported" | "ready" | "unreadable";
    manifestSchema: number | null;
    writtenBy: { version: string; engine: string } | null;
    rollbackFloor: string | null;
    defaultRollbackFloor: string;
    storeCount: number;
    schemaVersions: Record<string, number>;
  };
  homeLease: {
    snapshotState: "held" | "unheld" | "unsupported" | "lost";
    descriptorPresent: boolean;
    role: "server" | "cli" | null;
    engine: string | null;
    writerEpoch: number | null;
    holderStatus: "running" | "exited" | "unknown" | null;
    engineSwitchBlocked: string | null;
    released: boolean | null;
  };
  service: {
    supported: boolean;
    backend: string;
    installed: boolean;
    enabled: boolean;
    running: boolean;
    viable: boolean;
    stale: boolean;
    conflict: boolean;
    serving: { probed: boolean; ok: boolean; port: number | null };
    summary: string;
    logPath: string;
    ownershipLease: string | null;
    desktopLogin: string | null;
  };
  shutdown: {
    defaultTimeoutMs: number;
    configuredTimeoutMs: number;
    exitGraceMs: number;
    stopExitWaitMs: number;
    launchdExitTimeoutSeconds: number;
  };
  exitCodes: {
    normal: number;
    restart: number;
    serviceStayOut: number;
    windowsWrapperStayOut: number;
    desktopRestart: number;
    stateRefused: number;
    stopHistoryIncomplete: number;
    stopHistoryDeferred: number;
    stopTeardownHandedOver: number;
  };
  refusals: {
    standingStartupRefusal: { reason: string | null; message: string } | null;
    serviceStartRefusalBackoff: { count: number; lastAt: number } | null;
    lastStopRefusalCode: string | null;
  };
  paths: {
    configDir: string;
  };
}

interface EngineReportDeps {
  configDir?: string;
  homeRoots?: readonly string[];
  usernames?: readonly string[];
  now?: () => Date;
  platform?: NodeJS.Platform;
  arch?: string;
  osRelease?: string;
  readConfig?: () => ReturnType<typeof readConfigDiagnostics>;
  readServiceStatus?: () => ReturnType<typeof collectServiceStatusJson>;
  observeStartupRefusal?: typeof observeStandingStartupRefusal;
}

function defaultHomeRoots(): string[] {
  let detectedHome: string | undefined;
  try { detectedHome = homedir(); } catch { detectedHome = undefined; }
  const candidates = [detectedHome, process.env.HOME, process.env.USERPROFILE]
    .filter((value): value is string => typeof value === "string" && value.trim().length > 1)
    .map(value => value.trim().replace(/[\\/]+$/, ""))
    .filter(value => value.length > 1);
  return [...new Set(candidates)];
}

function defaultUsernames(): string[] {
  let osUser: string | undefined;
  try { osUser = userInfo().username; } catch { osUser = undefined; }
  const candidates = [osUser, process.env.USER, process.env.USERNAME]
    .filter((value): value is string => typeof value === "string" && value.trim().length >= 3)
    .map(value => value.trim())
    .filter(value => !GENERIC_PATH_SEGMENTS.has(value.toLowerCase()));
  return [...new Set(candidates)];
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function redactDiagnosticText(
  value: string,
  homeRoots: readonly string[],
  usernames: readonly string[],
): string {
  let out = value;
  out = out.replace(URL_PATTERN, match => {
    const trailing = /[,.;:}]+$/.exec(match)?.[0] ?? "";
    const core = trailing ? match.slice(0, -trailing.length) : match;
    return `${redactUrlForLog(core)}${trailing}`;
  });
  out = out.replace(URL_USERINFO_FALLBACK_PATTERN, `$1${REDACTED_SECRET}@`);
  const normalizedRoots = [...new Set(
    homeRoots
      .map(root => root.trim().replace(/[\\/]+$/, ""))
      .filter(root => root.length > 1),
  )].sort((left, right) => right.length - left.length);
  for (const root of normalizedRoots) {
    const isWindowsPath = /^[A-Za-z]:[\\/]/.test(root) || process.platform === "win32";
    const flags = isWindowsPath ? "gi" : "g";
    out = out.replace(new RegExp(escapeRegExp(root), flags), "[HOME]");
    const alt = root.includes("\\") ? root.replaceAll("\\", "/") : root.replaceAll("/", "\\");
    if (alt !== root) out = out.replace(new RegExp(escapeRegExp(alt), flags), "[HOME]");
  }
  const filteredUsers = [...new Set(
    usernames
      .map(name => name.trim())
      .filter(name => name.length >= 3 && !GENERIC_PATH_SEGMENTS.has(name.toLowerCase())),
  )].sort((left, right) => right.length - left.length);
  for (const username of filteredUsers) {
    const pattern = new RegExp(`([\\\\/])${escapeRegExp(username)}(?=[\\\\/]|$)`, "gi");
    out = out.replace(pattern, "$1[USER]");
  }
  out = out.replace(WINDOWS_FORWARD_USER_PATH, "$1[USER]");
  out = redactUserPath(out);
  out = redactSecretString(out);
  for (const pattern of EXTRA_TOKEN_PATTERNS) {
    out = out.replace(pattern, REDACTED_SECRET);
  }
  return out;
}

function redactOptionalText(
  value: string | null | undefined,
  homeRoots: readonly string[],
  usernames: readonly string[],
): string | null {
  if (typeof value !== "string" || !value) return null;
  return redactDiagnosticText(value, homeRoots, usernames);
}

function readServiceRefusalBackoffPassively(configDir: string): { count: number; lastAt: number } | null {
  try {
    const raw = JSON.parse(readFileSync(serviceRefusalStateFile(configDir), "utf8")) as { count?: unknown; lastAt?: unknown };
    if (Number.isSafeInteger(raw.count) && (raw.count as number) >= 0 && typeof raw.lastAt === "number" && Number.isFinite(raw.lastAt)) {
      return { count: raw.count as number, lastAt: raw.lastAt };
    }
    return null;
  } catch {
    return null;
  }
}

function summarizeSchemaVersions(manifestStores?: Record<string, unknown>): Record<string, number> {
  const tableFormats = Object.fromEntries(STATE_STORE_FORMATS.map(store => [store.id, store.format]));
  const result: Record<string, number> = {};
  for (const id of KEY_SCHEMA_STORES) {
    const recorded = manifestStores && Object.hasOwn(manifestStores, id) ? manifestStores[id] : undefined;
    const format = recorded && typeof recorded === "object" && "format" in recorded
      && typeof (recorded as { format?: unknown }).format === "number"
      ? (recorded as { format: number }).format
      : tableFormats[id];
    if (typeof format === "number") result[id] = format;
  }
  return result;
}

async function collectEngineReport(deps: EngineReportDeps = {}): Promise<EngineReport> {
  return runPassiveRead(async () => {
    const configDir = deps.configDir ?? getConfigDir();
    const homeRoots = [...defaultHomeRoots(), ...(deps.homeRoots ?? [])];
    const usernames = [...defaultUsernames(), ...(deps.usernames ?? [])];
    const redact = (text: string) => redactDiagnosticText(text, homeRoots, usernames);
    const redactOpt = (text: string | null | undefined) => redactOptionalText(text, homeRoots, usernames);
    const configDiag = (deps.readConfig ?? (() => readConfigDiagnostics({ passive: true })))();
    const selection = localEngineSelection(configDiag.config.engine, configDir);
    let manifestKind: EngineReport["state"]["manifestKind"] = "unreadable";
    let manifestSchema: number | null = null;
    let writtenBy: { version: string; engine: string } | null = null;
    let rollbackFloor: string | null = null;
    let manifestStores: Record<string, unknown> | undefined;
    try {
      const read = readStateManifest(configDir);
      manifestKind = read.kind;
      if (read.kind === "ready") {
        manifestSchema = read.manifest.schema;
        writtenBy = {
          version: redact(read.manifest.writtenBy.version),
          engine: redact(read.manifest.writtenBy.engine),
        };
        rollbackFloor = read.manifest.rollbackFloor ?? null;
        manifestStores = read.manifest.stores;
      } else if (read.kind === "unsupported") {
        manifestSchema = read.schema;
      }
    } catch {
      manifestKind = "unreadable";
    }
    const leaseSnapshot = homeLeaseSnapshot(configDir);
    const descriptor = readHomeLeaseDescriptor(configDir);
    const serviceStatus = await (deps.readServiceStatus ?? (() => collectServiceStatusJson()))();
    const standingRefusal = await (deps.observeStartupRefusal ?? observeStandingStartupRefusal)(() => configDiag.config);
    const configuredTimeoutMs = resolveShutdownTimeoutMs(configDiag.config.shutdownTimeoutMs);

    const rawReport: EngineReport = {
      schema: "ocx.engine.report/1",
      generatedAt: (deps.now ?? (() => new Date()))().toISOString(),
      runtime: {
        engine: "ts",
        requestedEngine: redact(selection.requested),
        version: packageVersion(),
        bunVersion: typeof Bun !== "undefined" ? Bun.version : null,
        nodeVersion: process.versions.node ?? null,
        platform: deps.platform ?? process.platform,
        arch: deps.arch ?? process.arch,
        osRelease: deps.osRelease ?? osRelease(),
      },
      engineSelection: {
        requested: redact(selection.requested),
        engine: selection.engine,
        blockers: selection.blockers.map(blocker => ({
          kind: blocker.kind,
          id: blocker.id,
          message: redact(blocker.message),
        })),
      },
      state: {
        configSource: configDiag.source,
        configNewerVersion: configDiag.newerVersion
          ? {
            field: configDiag.newerVersion.field,
            found: configDiag.newerVersion.found,
            supported: configDiag.newerVersion.supported,
          }
          : null,
        manifestKind,
        manifestSchema,
        writtenBy,
        rollbackFloor,
        defaultRollbackFloor: STATE_ROLLBACK_FLOOR,
        storeCount: STATE_STORE_FORMATS.length,
        schemaVersions: summarizeSchemaVersions(manifestStores),
      },
      homeLease: {
        snapshotState: leaseSnapshot.state,
        descriptorPresent: descriptor !== null,
        role: descriptor?.role ?? null,
        engine: descriptor ? redact(descriptor.engine) : null,
        writerEpoch: leaseSnapshot.writerEpoch ?? descriptor?.writerEpoch ?? null,
        holderStatus: descriptor ? observeHolder(descriptor) : null,
        engineSwitchBlocked: redactOpt(leaseSnapshot.engineSwitchBlocked ?? descriptor?.engineSwitchBlocked),
        released: typeof descriptor?.released === "boolean" ? descriptor.released : null,
      },
      service: {
        supported: serviceStatus.supported,
        backend: serviceStatus.backend,
        installed: serviceStatus.installed,
        enabled: serviceStatus.enabled,
        running: serviceStatus.running,
        viable: serviceStatus.viable,
        stale: serviceStatus.stale,
        conflict: serviceStatus.conflict,
        serving: serviceStatus.serving,
        summary: redact(serviceStatus.summary),
        logPath: redact(serviceStatus.logPath),
        ownershipLease: redactOpt(serviceStatus.ownershipLease),
        desktopLogin: redactOpt(serviceStatus.desktopLogin),
      },
      shutdown: {
        defaultTimeoutMs: DEFAULT_SHUTDOWN_TIMEOUT_MS,
        configuredTimeoutMs,
        exitGraceMs: PROXY_STOP_EXIT_GRACE_MS,
        stopExitWaitMs: stopExitWaitMs(configuredTimeoutMs),
        launchdExitTimeoutSeconds: launchdExitTimeoutSeconds(configuredTimeoutMs),
      },
      exitCodes: {
        normal: NORMAL_EXIT_CODE,
        restart: RESTART_EXIT_CODE,
        serviceStayOut: SERVICE_STAY_OUT_EXIT_CODE,
        windowsWrapperStayOut: WINDOWS_WRAPPER_STAY_OUT_EXIT_CODE,
        desktopRestart: DESKTOP_RESTART_EXIT_CODE,
        stateRefused: STATE_REFUSED_EXIT_CODE,
        stopHistoryIncomplete: STOP_HISTORY_INCOMPLETE_EXIT_CODE,
        stopHistoryDeferred: STOP_HISTORY_DEFERRED_EXIT_CODE,
        stopTeardownHandedOver: STOP_TEARDOWN_HANDED_OVER_EXIT_CODE,
      },
      refusals: {
        standingStartupRefusal: standingRefusal
          ? { reason: standingRefusal.reason, message: redact(standingRefusal.message) }
          : null,
        serviceStartRefusalBackoff: readServiceRefusalBackoffPassively(configDir),
        lastStopRefusalCode: redactOpt(lastStopRefusalCode()),
      },
      paths: {
        configDir: redact(configDir),
      },
    };
    return redactSecrets(rawReport) as EngineReport;
  });
}

function formatEngineReport(report: EngineReport): string {
  const lines = [
    `Engine Report (${report.schema})`,
    `  Runtime: engine=${report.runtime.engine} (requested=${report.runtime.requestedEngine}) version=${report.runtime.version} os=${report.runtime.platform}/${report.runtime.arch} (${report.runtime.osRelease})`,
    `  State: config=${report.state.configSource} manifest=${report.state.manifestKind} stores=${report.state.storeCount} rollbackFloor=${report.state.rollbackFloor ?? "none"} (default=${report.state.defaultRollbackFloor})`,
    `  Schemas: ${Object.entries(report.state.schemaVersions).map(([k, v]) => `${k}=${v}`).join(", ")}`,
    `  Home lease: state=${report.homeLease.snapshotState} descriptor=${report.homeLease.descriptorPresent ? "present" : "absent"} epoch=${report.homeLease.writerEpoch ?? "none"} holder=${report.homeLease.holderStatus ?? "none"}`,
    `  Service: backend=${report.service.backend} installed=${report.service.installed} running=${report.service.running} serving=${report.service.serving.ok} (${report.service.summary})`,
    `  Shutdown budget: drain=${report.shutdown.configuredTimeoutMs}ms grace=${report.shutdown.exitGraceMs}ms stopWait=${report.shutdown.stopExitWaitMs}ms launchdExitTimeOut=${report.shutdown.launchdExitTimeoutSeconds}s`,
    `  Exit codes: normal=${report.exitCodes.normal} restart=${report.exitCodes.restart} desktopRestart=${report.exitCodes.desktopRestart} stayOut=${report.exitCodes.serviceStayOut}/${report.exitCodes.windowsWrapperStayOut} stateRefused=${report.exitCodes.stateRefused}`,
    `  Refusals: startup=${report.refusals.standingStartupRefusal?.reason ?? "none"} backoffCount=${report.refusals.serviceStartRefusalBackoff?.count ?? 0} lastStopCode=${report.refusals.lastStopRefusalCode ?? "none"}`,
    `  Config dir: ${report.paths.configDir}`,
  ];
  if (report.service.logPath) lines.push(`  Service log: ${report.service.logPath}`);
  if (report.engineSelection.blockers.length > 0) {
    lines.push(`  Blockers: ${report.engineSelection.blockers.map(b => `${b.id}: ${b.message}`).join("; ")}`);
  }
  return lines.join("\n");
}

export async function runEngineCommand(
  rawArgs: string[],
  io: {
    deps?: EngineReportDeps;
    stdout?: (line: string) => void;
    stderr?: (line: string) => void;
  } = {},
): Promise<number> {
  const args = [...rawArgs];
  const json = takeFlag(args, "--json");
  const stdout = io.stdout ?? (line => console.log(line));
  const stderr = io.stderr ?? (line => console.error(line));
  if (args.length !== 1 || args[0] !== "report") {
    stderr("Usage: ocx engine report [--json]");
    return 64;
  }
  try {
    const report = await collectEngineReport(io.deps);
    stdout(json ? JSON.stringify(report, null, 2) : formatEngineReport(report));
    return NORMAL_EXIT_CODE;
  } catch (error) {
    const homeRoots = [...defaultHomeRoots(), ...(io.deps?.homeRoots ?? [])];
    const usernames = [...defaultUsernames(), ...(io.deps?.usernames ?? [])];
    const detail = redactDiagnosticText(error instanceof Error ? error.message : String(error), homeRoots, usernames);
    stderr(`Failed to collect engine report: ${detail}`);
    return RESTART_EXIT_CODE;
  }
}
