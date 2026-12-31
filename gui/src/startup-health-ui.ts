import type { TKey } from "./i18n/translation-context";
import type { StartupHealthData } from "./pages/startup-status";

interface StartupRiskDetail {
  desktop?: Pick<NonNullable<StartupHealthData["desktop"]>, "owned" | "supervisor">;
  diagnosticStale?: boolean;
  routingKind: "native" | "opencodex-local" | "custom-local" | "custom-remote" | "unknown";
  shimCoverage: "full" | "cli-only" | "none";
}

export function desktopManagesStartup(health: { desktop?: { owned?: boolean; supervisor?: unknown } }): boolean {
  return health.desktop !== undefined && (health.desktop.owned === true || health.desktop.supervisor !== undefined);
}

type DesktopPresentation = { owned?: boolean; supervisor?: unknown; loginState?: unknown; running?: boolean; viable?: boolean; supervisionUnknown?: boolean };

export function desktopSupervisionFailed(data: {
  routingKind?: unknown; diagnosticStale?: unknown; desktop?: DesktopPresentation;
}): boolean {
  return data.diagnosticStale !== true && startupDesktopContext(data)
    && data.desktop?.running === false && data.desktop.viable === false && data.desktop.supervisionUnknown !== true;
}

/** Presentation is distinct from conservative restart-protection credit. */
export function startupPresentation(data: {
  status: "native" | "protected" | "at-risk";
  routingKind?: unknown;
  diagnosticStale?: unknown;
  desktop?: DesktopPresentation;
}, failed = false): "native" | "protected" | "at-risk" | "unverified" | "error" {
  if (!failed && data.diagnosticStale !== true && (data.status === "native" || data.status === "protected")) return data.status;
  if (data.diagnosticStale === true && data.routingKind === "opencodex-local") return "unverified";
  if (!failed && desktopSupervisionFailed(data)) return data.status;
  if (startupDesktopContext(data)
    && (failed || data.diagnosticStale === true
      || (data.desktop?.supervisionUnknown === true && data.desktop.loginState !== "disabled")
      || (data.desktop?.loginState !== "disabled" && data.desktop?.loginState !== "enabled"))) return "unverified";
  return failed ? "error" : data.status;
}

export function startupChecklistDone(data: {
  status?: "native" | "protected" | "at-risk";
  routingKind?: unknown;
  diagnosticStale?: unknown;
  desktop?: DesktopPresentation;
  protection?: string;
  serviceInstalled?: boolean;
  shimInstalled?: boolean;
}): boolean | undefined {
  if (data.status && startupPresentation({ ...data, status: data.status }) === "unverified") return undefined;
  return (data.protection !== undefined && data.protection !== "none") || Boolean(data.serviceInstalled || data.shimInstalled);
}

export type StartupChecklistBody = Parameters<typeof startupChecklistDone>[0] & { platform?: string };

interface StartupChecklistStep {
  /** The reading names an OpenCodex Desktop app that runs this proxy. */
  desktop: boolean;
  /** undefined while unknown: neither done nor to do. */
  done: boolean | undefined;
  titleKey: TKey;
  hintKey: TKey;
  /** Startup sub-view the step opens. */
  subPath?: "desktop";
}

export function startupChecklistStep(data: StartupChecklistBody | null | undefined): StartupChecklistStep {
  if (!data || !desktopManagesStartup(data)) {
    return { desktop: false, done: data ? startupChecklistDone(data) : undefined, titleKey: "shellV2.stepAutostart", hintKey: "shellV2.stepAutostartHint" };
  }
  const desktop = data.desktop!;
  const done = data.diagnosticStale === true ? undefined
    : desktop.viable === true ? true
    : desktop.loginState === "disabled" ? false
    : data.platform === "darwin" && desktop.running === false && desktop.viable === false && desktop.supervisionUnknown !== true ? false
    : undefined;
  return { desktop: true, done, titleKey: "shellV2.stepAutostartDesktop", hintKey: "shellV2.stepAutostartDesktopHint", subPath: "desktop" };
}

export function desktopBadgeKey(
  desktop: Pick<NonNullable<StartupHealthData["desktop"]>, "owned" | "supervisor" | "running" | "loginEnabled" | "loginState" | "viable">,
  failed: boolean,
): TKey {
  if (failed) return "startup.unhealthy";
  if (desktop.viable) return "startup.viable";
  if (desktop.running && desktop.loginState === "disabled" && (desktop.owned || desktop.supervisor !== undefined)) return "startup.loginDisabled";
  if (desktop.running && !desktop.loginEnabled && (desktop.owned || desktop.supervisor !== undefined)) {
    return "startup.desktopLoginUnverified";
  }
  return "startup.unhealthy";
}

export function startupRiskDetailKey(health: StartupRiskDetail): TKey {
  if (health.routingKind === "custom-local") return "startup.riskDetailCustomLocal";
  if (health.routingKind === "opencodex-local") {
    if (health.diagnosticStale && health.desktop) return "startup.desktopReopenRecovery";
    if (health.desktop?.owned) return "startup.desktopRecovery";
    if (health.desktop?.supervisor) return "startup.desktopSupervisedRecovery";
  }
  if (health.shimCoverage === "cli-only") return "startup.riskDetailWindowsShim";
  return "startup.riskDetail";
}

interface SettingsPollEpoch {
  request: number;
  mutation: number;
}

export function settingsPollMayCommit(
  started: SettingsPollEpoch,
  current: SettingsPollEpoch & { mutationInFlight: boolean },
): boolean {
  return !current.mutationInFlight
    && started.request === current.request
    && started.mutation === current.mutation;
}

/** Snapshot + bump one request epoch before issuing a poll fetch. */
export function beginPollEpoch(
  request: { current: number },
  mutation: { current: number },
): SettingsPollEpoch {
  return {
    request: ++request.current,
    mutation: mutation.current,
  };
}

/** Snapshot + bump request epochs before issuing paired settings/shadow poll fetches. */
export function beginPollEpochs(refs: {
  settingsRequest: { current: number };
  settingsMutation: { current: number };
  shadowRequest: { current: number };
  shadowMutation: { current: number };
}): {
  settings: SettingsPollEpoch;
  shadow: SettingsPollEpoch;
} {
  return {
    settings: beginPollEpoch(refs.settingsRequest, refs.settingsMutation),
    shadow: beginPollEpoch(refs.shadowRequest, refs.shadowMutation),
  };
}

export type StartupHealthStatus = "native" | "protected" | "at-risk" | "unverified" | "error";

export interface StartupHealthProbe {
  status: StartupHealthStatus;
  /** True while the server is still resolving the real answer in the background. */
  stale: boolean;
  /** This reading identifies a Desktop-managed local proxy. */
  desktopManaged?: boolean;
}

export function startupDesktopContext(data: { routingKind?: unknown; desktop?: { owned?: boolean; supervisor?: unknown } }): boolean {
  const value = data.desktop?.supervisor;
  const supervisor = value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
  const validSupervisor = supervisor !== null && typeof supervisor.supervisorPid === "number" && Number.isSafeInteger(supervisor.supervisorPid) && supervisor.supervisorPid > 0
    && typeof supervisor.runtimePid === "number" && Number.isSafeInteger(supervisor.runtimePid) && supervisor.runtimePid > 0
    && typeof supervisor.app === "string" && supervisor.app.length > 0;
  return data.routingKind === "opencodex-local" && (data.desktop?.owned === true || validSupervisor);
}

export function mergeStartupProbe(probe: StartupHealthProbe, previousDesktop: boolean): { status: StartupHealthStatus; desktopManaged: boolean } {
  if (probe.status === "error") return { status: previousDesktop ? "unverified" : "error", desktopManaged: previousDesktop };
  return { status: probe.status, desktopManaged: probe.desktopManaged === true || (probe.stale && probe.status === "unverified" && previousDesktop) };
}

/** How soon to re-ask after a stale answer; matches the Startup page's follow-up delay. */
export const STARTUP_HEALTH_STALE_RETRY_MS = 2_000;

export function mapStartupHealthProbe(data: {
  status?: unknown;
  diagnosticStale?: unknown;
  routingKind?: unknown;
  desktop?: DesktopPresentation;
}): StartupHealthStatus | null {
  const status = data.status;
  const valid = status === "native" || status === "protected" || status === "at-risk";
  if (!valid) return null;
  return startupPresentation({ ...data, status });
}

/** True when a probe result should be re-fetched shortly instead of waiting for the poll. */
export function probeNeedsFastRetry(probe: StartupHealthProbe | undefined | null): boolean {
  if (!probe) return false;
  // A hard error is retried by the normal poll; only an in-progress server refresh
  // resolves on its own within seconds.
  return probe.stale && probe.status !== "error";
}

export function seedStartupHealthFromSettings(
  previous: StartupHealthStatus | null,
  seeded: { status: "native" | "protected" | "at-risk"; diagnosticStale: boolean; routingKind?: unknown; desktop?: DesktopPresentation } | null | undefined,
  authoritative = previous !== null && previous !== "error",
): StartupHealthStatus | null {
  if (!seeded) return previous;
  if (authoritative) return previous;
  if (seeded.diagnosticStale) return seeded.routingKind === "opencodex-local" ? "unverified" : previous;
  return startupPresentation(seeded);
}

/** Single owner cadence for project-config diagnostics (ms). */
export const PROJECT_CONFIG_DIAGNOSTICS_POLL_MS = 30_000;
