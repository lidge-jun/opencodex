import type { ChildOp, ChildOperationSummary } from "../link/child-observations";
import type { InstallKind, UpdateRoute } from "../link/child-update-contract";
import type { LinkChildOpsStatus } from "../link/status-projection";
import {
  CHILD_ACP_QUOTA_FAMILIES, CHILD_ACP_QUOTA_SOURCES, CHILD_ACP_QUOTA_STATUSES, CHILD_ACP_QUOTA_WINDOWS, type ChildAcpQuotaBucket, type ChildAcpQuotaGroup,
  type ChildAcpQuotaStatus,
} from "../link/child-quota-advert";
import { terminalSafeText } from "../lib/terminal-safe-text";
import { remainingPercentFromFraction } from "../providers/quota-unified/types";

/** What the Child reports about its Codex app-servers (wp8); known fields only, each optional. */
export interface LinkChildCodexView {
  appServers?: "fresh" | "stale" | "not_running" | "unknown"; staleCount?: number; catalogMatchesHome?: boolean | null;
  catalogSyncedAt?: number | null; reportedAt?: number | null;
}

/**
 * A row's `child` block as this CLI reads it. Tolerant (G1): a later Home may add keys or enum values, so unknown keys
 * are dropped and an unknown enum value reads "unknown"; a known key with the wrong type is still rejected.
 */
export type LinkChildOpsView = Omit<LinkChildOpsStatus, "update" | "codex" | "activeJob" | "lastOperation" | "holds" | "acpQuota"> & {
  update: { route: UpdateRoute | "unknown" | null; reason: string | null; observedAt: string | null; mode?: "manual" | "unknown" };
  codex: LinkChildCodexView | null;
  activeJob: { jobId: string; op: ChildOp | string; state: "queued" | "running" | "unknown" } | null;
  lastOperation: (Omit<ChildOperationSummary, "op"> & { op: ChildOp | string }) | null;
  /** Link WebSocket activity holds (D8); absent while nothing holds the link. Unknown reasons read "unknown". */
  holds?: LinkHoldsView;
  /** The Child's own Antigravity ACP quota (display only); absent until the Child advertised one, null when this CLI cannot read it. */
  acpQuota?: LinkChildQuotaView | null;
};

/** `child.acpQuota` as this CLI reads it: an enum value a later Home may add reads "unknown". */
export type LinkChildQuotaView = Omit<ChildAcpQuotaStatus, "status" | "source" | "groups"> & {
  status: ChildAcpQuotaStatus["status"] | "unknown"; source: ChildAcpQuotaStatus["source"] | "unknown";
  groups: Array<Omit<ChildAcpQuotaGroup, "family" | "buckets"> & { family: ChildAcpQuotaGroup["family"] | "unknown";
    buckets: Array<Omit<ChildAcpQuotaBucket, "window"> & { window: ChildAcpQuotaBucket["window"] | "unknown" }> }>;
};

export interface LinkHoldsView { holds: Array<{ since: number; reasons: string[]; pendingResults: number; runningTurns: number; runningUnknown: number }>; unknown: string | null }

const INSTALL_KINDS: ReadonlySet<string> = new Set<InstallKind>(["npm", "pnpm", "bun", "source", "mise", "desktop-app", "goat", "standalone", "ocx-child", "unknown"]);
const ROUTES: ReadonlySet<string> = new Set<UpdateRoute>(["orchestrated", "desktop-request", "owner-action", "replant", "none"]);
const SKEWS: ReadonlySet<string> = new Set(["same", "behind", "ahead", "unknown"]);
const CATALOG_STATES: ReadonlySet<string> = new Set(["current", "behind", "unknown"]);
const APP_SERVER_STATES: ReadonlySet<string> = new Set(["fresh", "stale", "not_running", "unknown"]);

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

export function validateChildOps(value: unknown, index: number): LinkChildOpsView {
  const fail = (field: string): never => { throw new Error(`invalid link API response: link ${index} child ${field}`); };
  const record = (target: unknown, field: string): Record<string, unknown> => isRecord(target) ? target : fail(field);
  const text = (target: unknown, field: string): string => typeof target === "string" && target.length <= 256 ? target : fail(field);
  const nullableText = (target: unknown, field: string): string | null => target === null ? null : text(target, field);
  const count = (target: unknown, field: string): number => typeof target === "number" && Number.isFinite(target) && target >= 0 ? target : fail(field);
  const nullableCount = (target: unknown, field: string): number | null => target === null ? null : count(target, field);
  const member = <T extends string>(set: ReadonlySet<string>, target: unknown, field: string): T | "unknown" =>
    set.has(text(target, field)) ? target as T : "unknown";
  const child = record(value, "");
  const update = record(child.update, "update");
  const catalog = record(child.catalog, "catalog");
  const activity = record(child.activity, "activity");
  if (typeof activity.idle !== "boolean") fail("activity.idle");
  const installKind = child.installKind === null ? null : member<InstallKind>(INSTALL_KINDS, child.installKind, "installKind");
  return {
    homeVersion: text(child.homeVersion, "homeVersion"),
    runningVersion: nullableText(child.runningVersion, "runningVersion"),
    installedVersion: nullableText(child.installedVersion, "installedVersion"),
    installKind: installKind as InstallKind | null,
    versionSkew: member<LinkChildOpsStatus["versionSkew"]>(SKEWS, child.versionSkew, "versionSkew"),
    update: {
      route: update.route === null ? null : member<UpdateRoute>(ROUTES, update.route, "update.route"),
      reason: nullableText(update.reason, "update.reason"),
      observedAt: nullableText(update.observedAt, "update.observedAt"),
      ...(update.mode === undefined ? {} : { mode: text(update.mode, "update.mode") === "manual" ? "manual" as const : "unknown" as const }),
    },
    catalog: {
      state: member<LinkChildOpsStatus["catalog"]["state"]>(CATALOG_STATES, catalog.state, "catalog.state"),
      pulledAt: nullableCount(catalog.pulledAt, "catalog.pulledAt"),
      homeChangedAt: nullableCount(catalog.homeChangedAt, "catalog.homeChangedAt"),
    },
    codex: child.codex === null ? null : validateCodex(record(child.codex, "codex"), fail, member, nullableCount, count),
    activity: { idle: activity.idle as boolean, inFlight: count(activity.inFlight, "activity.inFlight"), lastDataEndAt: nullableCount(activity.lastDataEndAt, "activity.lastDataEndAt") },
    activeJob: child.activeJob === null ? null : (() => {
      const job = record(child.activeJob, "activeJob");
      const state = text(job.state, "activeJob.state");
      return { jobId: text(job.jobId, "activeJob.jobId"), op: text(job.op, "activeJob.op"), state: state === "queued" || state === "running" ? state : "unknown" as const };
    })(),
    lastOperation: child.lastOperation === null ? null : (() => {
      const last = record(child.lastOperation, "lastOperation");
      return {
        op: text(last.op, "lastOperation.op"), jobId: text(last.jobId, "lastOperation.jobId"), state: text(last.state, "lastOperation.state"),
        reason: nullableText(last.reason, "lastOperation.reason"),
        ...(last.fromVersion === undefined ? {} : { fromVersion: text(last.fromVersion, "lastOperation.fromVersion") }),
        ...(last.toVersion === undefined ? {} : { toVersion: text(last.toVersion, "lastOperation.toVersion") }),
        finishedAt: text(last.finishedAt, "lastOperation.finishedAt"),
      };
    })(),
    ...(child.holds === undefined ? {} : { holds: validateHolds(child.holds, fail) }),
    ...(child.acpQuota === undefined ? {} : { acpQuota: readChildQuota(child.acpQuota) }),
  };
}

/** The tolerant reader of a row's `child.acpQuota` (G1): unknown keys dropped, unknown words "unknown", a wrong type throws. */
function validateChildQuota(value: unknown): LinkChildQuotaView {
  const fail = (field: string): never => { throw new Error(`invalid child quota: ${field}`); };
  const record = (target: unknown, field: string): Record<string, unknown> => isRecord(target) ? target : fail(field);
  // Counted in characters, as the Home counts them: 160 of them can take 320 UTF-16 units.
  const text = (target: unknown, field: string): string => typeof target === "string" && [...target].length <= 256 ? target : fail(field);
  const count = (target: unknown, field: string): number => typeof target === "number" && Number.isFinite(target) && target >= 0 ? target : fail(field);
  const word = <T extends string>(words: readonly T[], target: unknown, field: string): T | "unknown" => {
    const read = text(target, field);
    return words.find(known => known === read) ?? "unknown";
  };
  const list = (target: unknown, field: string): unknown[] => Array.isArray(target) && target.length <= 64 ? target : fail(field);
  const quota = record(value, "acpQuota");
  return {
    provider: text(quota.provider, "acpQuota.provider"),
    status: word(CHILD_ACP_QUOTA_STATUSES, quota.status, "acpQuota.status"),
    source: quota.source === null ? null : word(CHILD_ACP_QUOTA_SOURCES, quota.source, "acpQuota.source"),
    detail: quota.detail === null ? null : text(quota.detail, "acpQuota.detail"),
    groups: list(quota.groups, "acpQuota.groups").map((raw, index) => {
      const at = `acpQuota.groups.${index}`;
      const group = record(raw, at);
      if (group.informational !== undefined && typeof group.informational !== "boolean") fail(`${at}.informational`);
      return {
        family: word(CHILD_ACP_QUOTA_FAMILIES, group.family, `${at}.family`), name: text(group.name, `${at}.name`),
        ...(group.informational === true ? { informational: true as const } : {}),
        buckets: list(group.buckets, `${at}.buckets`).map((entry, position) => {
          const where = `${at}.buckets.${position}`;
          const bucket = record(entry, where);
          const remainingFraction = count(bucket.remainingFraction, `${where}.remainingFraction`);
          if (remainingFraction > 1) fail(`${where}.remainingFraction`);
          return { id: text(bucket.id, `${where}.id`), window: word(CHILD_ACP_QUOTA_WINDOWS, bucket.window, `${where}.window`), remainingFraction,
            ...(bucket.resetAtMs === undefined ? {} : { resetAtMs: count(bucket.resetAtMs, `${where}.resetAtMs`) }) };
        }),
      };
    }),
    receivedAt: count(quota.receivedAt, "acpQuota.receivedAt"),
    ageMs: count(quota.ageMs, "acpQuota.ageMs"),
    fresh: typeof quota.fresh === "boolean" ? quota.fresh : fail("acpQuota.fresh"),
  };
}

/**
 * Null for a quota this CLI cannot read. Its text comes from a Child and is only shown, so it never costs the status
 * command its answer, nor a reader of the same row (`ocx sync`) the running job and activity beside it.
 */
function readChildQuota(value: unknown): LinkChildQuotaView | null {
  try { return validateChildQuota(value); } catch { return null; }
}

const QUOTA_STATUS_TEXT: Record<Exclude<LinkChildQuotaView["status"], "ok">, string> = {
  needs_login: "not signed in on the Child",
  not_eligible: "the Child's account cannot use it",
  unavailable: "the Child could not check it",
  error: "the check on the Child failed",
  unknown: "state unknown to this ocx version",
};

/** Matches the dashboard's remaining-percent rule: floor consumed share, with <= 0.5% remaining as 0%. */
function percentLeft(fraction: number): string {
  return `${remainingPercentFromFraction(fraction) ?? 0}%`;
}

function agePhrase(ageMs: number): string {
  const minutes = Math.floor(ageMs / 60_000);
  if (minutes < 1) return "just now";
  return minutes < 120 ? `${minutes} min ago` : `${Math.floor(minutes / 60)} h ago`;
}

/** The lines `ocx link status` adds for a person: each Child's advertised quota, nothing for a row without one. */
export function childQuotaLines(links: ReadonlyArray<{ id: string; alias: string; child?: LinkChildOpsView }>): string[] {
  const lines: string[] = [];
  for (const link of links) {
    const quota = link.child?.acpQuota;
    if (quota === undefined) continue;
    if (quota === null) {
      lines.push(`${link.alias} (${link.id}): this ocx version cannot read the quota this Child reported`);
      continue;
    }
    const name = quota.provider === "antigravity" ? "Antigravity" : quota.provider;
    lines.push(`${link.alias} (${link.id}): ${name} quota on this Child, received ${agePhrase(quota.ageMs)}${quota.fresh ? "" : " (outdated)"}`);
    if (quota.status !== "ok") lines.push(`  ${QUOTA_STATUS_TEXT[quota.status]}${quota.detail ? `: ${quota.detail}` : ""}`);
    else if (quota.groups.length === 0) lines.push("  no limits reported");
    for (const group of quota.groups) {
      const buckets = group.buckets.map(bucket => {
        const window = bucket.window === "five_hour" ? "5-hour" : bucket.window === "weekly" ? "weekly" : bucket.id;
        const reset = bucket.resetAtMs === undefined ? null : new Date(bucket.resetAtMs);
        return `${window} ${percentLeft(bucket.remainingFraction)} left${reset && Number.isFinite(reset.getTime()) ? ` (resets ${reset.toISOString()})` : ""}`;
      });
      lines.push(`  ${group.name}${group.informational ? " (information only)" : ""}: ${buckets.join(", ") || "no limits reported"}`);
    }
  }
  return lines.map(terminalSafeText);
}

function validateCodex(codex: Record<string, unknown>, fail: (field: string) => never,
  member: <T extends string>(set: ReadonlySet<string>, target: unknown, field: string) => T | "unknown",
  nullableCount: (target: unknown, field: string) => number | null, count: (target: unknown, field: string) => number): LinkChildCodexView {
  const view: LinkChildCodexView = {};
  if (codex.appServers !== undefined) view.appServers = member<NonNullable<LinkChildCodexView["appServers"]>>(APP_SERVER_STATES, codex.appServers, "codex.appServers");
  if (codex.staleCount !== undefined) view.staleCount = count(codex.staleCount, "codex.staleCount");
  if (codex.catalogMatchesHome !== undefined) {
    if (codex.catalogMatchesHome !== null && typeof codex.catalogMatchesHome !== "boolean") fail("codex.catalogMatchesHome");
    view.catalogMatchesHome = codex.catalogMatchesHome as boolean | null;
  }
  if (codex.catalogSyncedAt !== undefined) view.catalogSyncedAt = nullableCount(codex.catalogSyncedAt, "codex.catalogSyncedAt");
  if (codex.reportedAt !== undefined) view.reportedAt = nullableCount(codex.reportedAt, "codex.reportedAt");
  return view;
}

const HOLD_REASONS: ReadonlySet<string> = new Set(["pending-results", "running-turn", "running-unknown", "untracked", "no-thread"]);

/** The tolerant reader of a row's `child.holds` (G1): unknown reasons read "unknown"; a wrong type is rejected. */
function validateHolds(value: unknown, fail: (field: string) => never): LinkHoldsView {
  if (!isRecord(value) || !Array.isArray(value.holds)) return fail("holds");
  const count = (target: unknown, field: string): number => typeof target === "number" && Number.isFinite(target) && target >= 0 ? target : fail(field);
  return {
    holds: value.holds.map((raw, index) => {
      if (!isRecord(raw) || !Array.isArray(raw.reasons)) return fail(`holds.${index}`);
      return { since: count(raw.since, `holds.${index}.since`),
        reasons: raw.reasons.map(reason => typeof reason === "string" && HOLD_REASONS.has(reason) ? reason : "unknown"),
        pendingResults: count(raw.pendingResults, `holds.${index}.pendingResults`), runningTurns: count(raw.runningTurns, `holds.${index}.runningTurns`),
        runningUnknown: count(raw.runningUnknown, `holds.${index}.runningUnknown`) };
    }),
    unknown: value.unknown === null ? null : typeof value.unknown === "string" && value.unknown.length <= 64 ? value.unknown : fail("holds.unknown"),
  };
}

/** A row's `ws` block (design 9.3) as this CLI reads it: counts are checked, reason keys are kept as sent (G1). */
export interface LinkWsView { open: number; upgrades: number; refused: Record<string, number>; closes: Record<string, number>; holds: number }

export function validateLinkWs(value: unknown, index: number): LinkWsView {
  const fail = (field: string): never => { throw new Error(`invalid link API response: link ${index} ws ${field}`); };
  if (!isRecord(value)) return fail("object");
  const count = (target: unknown, field: string): number => typeof target === "number" && Number.isSafeInteger(target) && target >= 0 ? target : fail(field);
  const tally = (target: unknown, field: string): Record<string, number> => {
    if (!isRecord(target)) return fail(field);
    const out: Record<string, number> = {};
    for (const [key, raw] of Object.entries(target)) {
      if (key.length > 32) fail(field);
      out[key] = count(raw, `${field}.${key}`);
    }
    return out;
  };
  return { open: count(value.open, "open"), upgrades: count(value.upgrades, "upgrades"), refused: tally(value.refused, "refused"),
    closes: tally(value.closes, "closes"), holds: count(value.holds, "holds") };
}
