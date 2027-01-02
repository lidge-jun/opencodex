export type CardState = "loading" | "error" | "unknown" | "normal";
export type SectionStatus = "ok" | "error" | "unknown";

export interface EngineBlockerView {
  kind: string;
  id: string;
  message: string;
}

export interface EngineSectionView {
  status: SectionStatus;
  engine: "ts" | "unknown";
  version: string | null;
  buildSha: string | null;
  startedAt: string | null;
  protocol: string | null;
  runtimeRole: string;
  selectionStatus: "ok" | "unavailable" | "error" | "unknown";
  requestedEngine: string | null;
  selectedEngine: "ts" | null;
  blockers: EngineBlockerView[] | null;
  blockerCount: number | null;
  leaseState: string;
  writerEpoch: number | null;
  engineSwitchBlocked: string | null;
}

export interface WasmSectionView {
  status: SectionStatus;
  enabled: boolean | null;
  loaded: boolean | null;
  backend: string;
  abiVersion: number | null;
  fallbackReason: string | null;
  manifestStatus: string;
  manifestBuildVersion: string | null;
  manifestBuildCommit: string | null;
  manifestSha256: string | null;
  artifactAbi: number | null;
  supportedResponsibilities: string[] | null;
  activeResponsibilities: string[] | null;
}

export interface HelpersSectionView {
  status: SectionStatus;
  ownedStatus: string;
  ownedBlocked: boolean | null;
  ownedTotal: number | null;
  acpCount: number | null;
  sshCount: number | null;
  cliCount: number | null;
  unconfirmedCount: number | null;
  remoteLinkStatus: string;
  remoteLinkRole: string;
  listenerState: string;
  totalLinks: number | null;
  ocxChildCount: number | null;
  fullChildCount: number | null;
  connectedCount: number | null;
  reconnectingCount: number | null;
  failedCount: number | null;
}

export interface StorageSectionView {
  status: SectionStatus;
  stateManifestSchema: number | null;
  manifestStatus: string;
  writtenByVersion: string | null;
  writtenByEngine: string | null;
  knownStoreCount: number | null;
  recordedStoreCount: number | null;
  formatVersions: Record<string, number> | null;
}

export interface UpdateSectionView {
  status: SectionStatus;
  installer: string;
  channel: string;
  jobStatus: string;
  targetVersion: string | null;
  jobUpdatedAt: string | null;
  journalStatus: string;
  rollbackPhase: string | null;
  rollbackEligible: boolean | null;
  rollbackReason: string | null;
}

export interface RuntimeSnapshot {
  schema: string;
  scope: "local" | "remote";
  source: string;
  observedAt: string | null;
  partial: boolean;
  engine: EngineSectionView;
  wasm: WasmSectionView;
  helpers: HelpersSectionView;
  storage: StorageSectionView;
  update: UpdateSectionView;
}

export interface FeatureSwitchItem {
  id: string;
  disabled: boolean;
  disabledBy: string[];
  restartRequired: boolean | null;
  takesEffect: string;
  summary: string;
  whenDisabled: string;
}

export interface FeatureSafetySnapshot {
  fileStatus: string;
  fileUnknown: string[];
  envVariable: string | null;
  envUnknown: string[];
  features: FeatureSwitchItem[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function asKnownString(value: unknown): string | null {
  const str = asString(value);
  return str && str.toLowerCase() !== "unknown" ? str : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function asStringList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  return value.filter((item): item is string => typeof item === "string" && item.length > 0);
}

function asSectionStatus(value: unknown): SectionStatus {
  return value === "ok" || value === "error" ? value : "unknown";
}

function parseBlockers(raw: unknown): EngineBlockerView[] | null {
  if (!Array.isArray(raw)) return null;
  const out: EngineBlockerView[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    if (!rec) continue;
    const kind = asString(rec.kind);
    const id = asString(rec.id);
    const message = asString(rec.message);
    if (kind && id && message) out.push({ kind, id, message });
  }
  return out;
}

function parseFormatVersions(raw: unknown): Record<string, number> | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(rec)) {
    if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
  }
  return out;
}

function parseEngineSection(raw: unknown, scope: "local" | "remote"): EngineSectionView {
  const sec = asRecord(raw);
  const active = asRecord(sec?.active);
  const sel = asRecord(sec?.selection);
  const lease = asRecord(sec?.homeLease);
  const selectionStatus = sel?.status === "ok" || sel?.status === "unavailable" || sel?.status === "error"
    ? sel.status
    : "unknown";
  const blockers = scope === "local" ? parseBlockers(sel?.blockers) : null;
  const blockerCount = scope === "remote"
    ? asNumber(sel?.blockerCount)
    : (blockers !== null ? blockers.length : null);
  return {
    status: asSectionStatus(sec?.status),
    engine: active?.engine === "ts" ? "ts" : "unknown",
    version: asString(active?.version),
    buildSha: asString(active?.buildSha),
    startedAt: asString(active?.startedAt),
    protocol: asString(active?.protocol),
    runtimeRole: asString(active?.runtimeRole) ?? "unknown",
    selectionStatus,
    requestedEngine: asString(sel?.requested),
    selectedEngine: sel?.engine === "ts" ? "ts" : null,
    blockers,
    blockerCount,
    leaseState: asString(lease?.state) ?? "unknown",
    writerEpoch: asNumber(lease?.writerEpoch),
    engineSwitchBlocked: asString(lease?.engineSwitchBlocked),
  };
}

function parseWasmSection(raw: unknown): WasmSectionView {
  const sec = asRecord(raw);
  const manifest = asRecord(sec?.manifest);
  const resp = asRecord(sec?.responsibilities);
  return {
    status: asSectionStatus(sec?.status),
    enabled: asBoolean(sec?.enabled),
    loaded: asBoolean(sec?.loaded),
    backend: asString(sec?.backend) ?? "unknown",
    abiVersion: asNumber(sec?.abiVersion),
    fallbackReason: asString(sec?.fallbackReason),
    manifestStatus: asString(manifest?.status) ?? "unknown",
    manifestBuildVersion: asString(manifest?.buildVersion),
    manifestBuildCommit: asString(manifest?.buildCommit),
    manifestSha256: asString(manifest?.sha256),
    artifactAbi: asNumber(manifest?.artifactAbi),
    supportedResponsibilities: asStringList(resp?.supported),
    activeResponsibilities: asStringList(resp?.active),
  };
}

function parseHelpersSection(raw: unknown, scope: "local" | "remote"): HelpersSectionView {
  const sec = asRecord(raw);
  const owned = asRecord(sec?.ownedProcesses);
  const link = asRecord(sec?.remoteLink);
  return {
    status: asSectionStatus(sec?.status),
    ownedStatus: asString(owned?.status) ?? "unknown",
    ownedBlocked: asBoolean(owned?.blocked),
    ownedTotal: asNumber(owned?.total),
    acpCount: asNumber(owned?.acpCount),
    sshCount: asNumber(owned?.sshCount),
    cliCount: asNumber(owned?.cliCount),
    unconfirmedCount: asNumber(owned?.unconfirmedCount),
    remoteLinkStatus: scope === "local" ? (asString(link?.status) ?? "unknown") : "unknown",
    remoteLinkRole: asString(scope === "local" ? link?.role : sec?.remoteLinkRole) ?? "unknown",
    listenerState: asString(scope === "local" ? link?.listenerState : sec?.remoteLinkListenerState) ?? "unknown",
    totalLinks: asNumber(link?.totalLinks),
    ocxChildCount: asNumber(link?.ocxChildCount),
    fullChildCount: asNumber(link?.fullChildCount),
    connectedCount: asNumber(link?.connectedCount),
    reconnectingCount: asNumber(link?.reconnectingCount),
    failedCount: asNumber(link?.failedCount),
  };
}

function parseStorageSection(raw: unknown): StorageSectionView {
  const sec = asRecord(raw);
  const writtenBy = asRecord(sec?.writtenBy);
  return {
    status: asSectionStatus(sec?.status),
    stateManifestSchema: asNumber(sec?.stateManifestSchema),
    manifestStatus: asString(sec?.manifestStatus) ?? "unknown",
    writtenByVersion: asKnownString(writtenBy?.version),
    writtenByEngine: asKnownString(writtenBy?.engine),
    knownStoreCount: asNumber(sec?.knownStoreCount),
    recordedStoreCount: asNumber(sec?.recordedStoreCount),
    formatVersions: parseFormatVersions(sec?.formatVersions),
  };
}

function parseUpdateSection(raw: unknown, scope: "local" | "remote"): UpdateSectionView {
  const sec = asRecord(raw);
  const job = asRecord(sec?.job);
  const rollback = asRecord(sec?.rollback);
  return {
    status: asSectionStatus(sec?.status),
    installer: asString(sec?.installer) ?? "unknown",
    channel: asString(sec?.channel) ?? "unknown",
    jobStatus: asString(scope === "local" ? job?.status : sec?.jobStatus) ?? "unknown",
    targetVersion: asString(job?.targetVersion),
    jobUpdatedAt: asString(job?.updatedAt),
    journalStatus: asString(rollback?.journalStatus) ?? "unknown",
    rollbackPhase: asKnownString(rollback?.phase),
    rollbackEligible: asBoolean(scope === "local" ? rollback?.eligible : sec?.rollbackEligible),
    rollbackReason: asKnownString(rollback?.reason),
  };
}

export function parseRuntimePayload(raw: unknown): RuntimeSnapshot | null {
  const rec = asRecord(raw);
  if (!rec || rec.schema !== "ocx.system-runtime/1") return null;
  const scope = rec.scope === "local" || rec.scope === "remote" ? rec.scope : null;
  if (!scope) return null;
  return {
    schema: rec.schema,
    scope,
    source: asString(rec.source) ?? "unknown",
    observedAt: asString(rec.observedAt),
    partial: rec.partial === true,
    engine: parseEngineSection(rec.engine, scope),
    wasm: parseWasmSection(rec.wasm),
    helpers: parseHelpersSection(rec.helpers, scope),
    storage: parseStorageSection(rec.storage),
    update: parseUpdateSection(rec.update, scope),
  };
}

export function parseFeatureSafetyPayload(raw: unknown): FeatureSafetySnapshot | null {
  const rec = asRecord(raw);
  if (!rec || !Array.isArray(rec.features)) return null;
  const file = asRecord(rec.file);
  const env = asRecord(rec.env);
  const features: FeatureSwitchItem[] = [];
  for (const item of rec.features) {
    const entry = asRecord(item);
    if (!entry) continue;
    const id = asString(entry.id);
    if (!id || typeof entry.disabled !== "boolean") continue;
    features.push({
      id,
      disabled: entry.disabled,
      disabledBy: asStringList(entry.disabledBy) ?? [],
      restartRequired: asBoolean(entry.restartRequired),
      takesEffect: asString(entry.takesEffect) ?? "unknown",
      summary: asString(entry.summary) ?? "",
      whenDisabled: asString(entry.whenDisabled) ?? "",
    });
  }
  return {
    fileStatus: asString(file?.status) ?? "unknown",
    fileUnknown: asStringList(file?.unknown) ?? [],
    envVariable: asString(env?.variable),
    envUnknown: asStringList(env?.unknown) ?? [],
    features,
  };
}

export function formatTimestamp(iso: string | null, locale: string, unknownLabel: string): string {
  if (!iso) return unknownLabel;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return unknownLabel;
  return new Date(ms).toLocaleString(locale);
}

export function resolveRecoveryHref(apiBase: string): string {
  const trimmed = apiBase.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      return `${new URL(trimmed).origin}/recovery`;
    } catch {
      return "/recovery";
    }
  }
  return "/recovery";
}

export function resolveCardState(options: {
  loading: boolean;
  failed: boolean;
  sectionStatus: SectionStatus | null;
  allUnknown: boolean;
}): CardState {
  if (options.loading) return "loading";
  if (options.failed || options.sectionStatus === "error") return "error";
  if (options.sectionStatus === null || options.sectionStatus === "unknown" || options.allUnknown) return "unknown";
  return "normal";
}
