export type HubTargetState =
  | "absent"
  | "applied"
  | "drifted"
  | "foreign"
  | "shadowed"
  | "recovering"
  | "unsupported";

export type HubItemKind = "mcp" | "skill" | "prompt";
export type HubImportCollisionPolicy = "skip" | "overwrite" | "error";
export type HubReconcileAction = "create" | "update" | "remove" | "recover" | "preserve" | "blocked" | "noop";

export interface HubTargetView {
  readonly itemId: string;
  readonly clientId: string;
  readonly profileId: string;
  readonly targetPath: string;
  readonly targetKey: string;
  readonly desiredEnabled: boolean;
  readonly state: HubTargetState;
  readonly shadowedByPath: string | null;
  readonly lastError: string | null;
  readonly appliedAtMs: number | null;
  readonly updatedAtMs: number;
}

export interface HubRedactedSpec {
  readonly transport?: string;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly url?: string;
  readonly format?: string;
  readonly filename?: string;
  readonly content?: string;
  readonly envKeys?: readonly string[];
  readonly headerKeys?: readonly string[];
}

export interface HubItemView {
  readonly id: string;
  readonly kind: string;
  readonly name: string;
  readonly description: string | null;
  readonly enabled: boolean;
  readonly revision: number;
  readonly contentSha256: string;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly updatedByEngine: "ts" | "rust";
  readonly secretEnvKeys: readonly string[];
  readonly secretHeaderKeys: readonly string[];
  readonly spec: HubRedactedSpec;
  readonly targets: readonly HubTargetView[];
}

export interface HubPlanQuery {
  readonly itemIds?: readonly string[];
  readonly kind?: string;
  readonly clientId?: string;
  readonly profileId?: string;
  readonly desiredEnabled?: boolean;
}

export interface HubPlanItemView {
  readonly itemId: string;
  readonly clientId: string;
  readonly profileId: string;
  readonly targetPath: string;
  readonly targetKey: string;
  readonly previousState: HubTargetState | null;
  readonly classifiedState: HubTargetState;
  readonly action: HubReconcileAction;
  readonly reason: string;
  readonly shadowedByPath: string | null;
  readonly missingSecretRefs: readonly string[];
}

export interface HubReconcilePlanView {
  readonly planFingerprint: string;
  readonly items: readonly HubPlanItemView[];
}

export interface HubApplyResultView {
  readonly ok: true;
  readonly planFingerprint: string;
  readonly executed: ReadonlyArray<{ readonly item: HubPlanItemView }>;
  readonly skipped: readonly HubPlanItemView[];
}

export interface HubImportFieldDiffView {
  readonly field: string;
  readonly existing: unknown;
  readonly incoming: unknown;
}

export interface HubImportPreviewEntryView {
  readonly kind: string;
  readonly name: string;
  readonly description: string | null;
  readonly sourceClient: string | null;
  readonly sourcePath: string | null;
  readonly status: "new" | "identical" | "collision";
  readonly collision: boolean;
  readonly existingItemId: string | null;
  readonly secretEnvKeys: readonly string[];
  readonly secretHeaderKeys: readonly string[];
  readonly redactedSpec: HubRedactedSpec;
  readonly existingRedactedSpec: HubRedactedSpec | null;
  readonly diff: readonly HubImportFieldDiffView[];
}

export interface HubImportResultView {
  readonly dryRun: boolean;
  readonly importedCount: number;
  readonly updatedCount: number;
  readonly skippedCount: number;
  readonly collisions: readonly HubImportPreviewEntryView[];
  readonly entries: readonly HubImportPreviewEntryView[];
}

export interface HubLinkItemView {
  readonly kind: string;
  readonly name: string;
  readonly description: string | null;
  readonly spec: {
    readonly transport?: string;
    readonly command?: string;
    readonly args?: readonly string[];
    readonly cwd?: string;
    readonly url?: string;
    readonly env?: readonly string[];
    readonly headers?: readonly string[];
    readonly format?: string;
    readonly filename?: string;
    readonly content?: string;
  };
}

export interface HubLinkPreviewView {
  readonly draftId: string;
  readonly schema: 1;
  readonly previewFingerprint: string;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
  readonly items: readonly HubLinkItemView[];
  readonly collisions: readonly HubImportPreviewEntryView[];
}

export interface HubLinkConfirmResultView {
  readonly draftId: string;
  readonly previewFingerprint: string;
  readonly importedCount: number;
  readonly updatedCount: number;
  readonly skippedCount: number;
  readonly desiredDefault: "off";
  readonly draftCleared: true;
}

export interface HubLinkDiscardResultView {
  readonly ok: true;
  readonly cleared: boolean;
  readonly draftId: string | null;
}

export interface HubShareLinkView {
  readonly itemId: string;
  readonly kind: string;
  readonly name: string;
  readonly schema: number;
  readonly link: string;
  readonly byteLength: number;
  readonly decodedByteLength: number;
  readonly strippedSecretCount: number;
}

export interface HubBlockingTarget {
  readonly clientId: string;
  readonly profileId: string;
  readonly desiredEnabled: boolean;
  readonly state: HubTargetState;
}

export interface HubDeleteItemResultView {
  readonly ok: true;
  readonly id: string;
  readonly deleted: true;
  readonly deletedSecretCount: number;
}

const VALID_TARGET_STATES: ReadonlySet<string> = new Set([
  "absent",
  "applied",
  "drifted",
  "foreign",
  "shadowed",
  "recovering",
  "unsupported",
]);

const VALID_ACTIONS: ReadonlySet<string> = new Set([
  "create",
  "update",
  "remove",
  "recover",
  "preserve",
  "blocked",
  "noop",
]);

const HUB_SECRET_REF_RE = /hubsec_[0-9a-f]{32}/i;

const SAFE_DIFF_FIELDS: ReadonlySet<string> = new Set([
  "transport",
  "command",
  "args",
  "cwd",
  "url",
  "format",
  "filename",
  "content",
  "envKeys",
  "headerKeys",
  "description",
]);

const FORBIDDEN_LINK_SPEC_KEYS: ReadonlySet<string> = new Set([
  "secretrefs",
  "secret_refs",
  "envsecretrefs",
  "headersecretrefs",
  "http_headers",
  "secrets",
  "secret",
]);

function isSafeDiffScalarOrList(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === "boolean" || typeof value === "number") return true;
  if (typeof value === "string") return !HUB_SECRET_REF_RE.test(value);
  if (Array.isArray(value)) {
    return value.every(entry => typeof entry === "string" && !HUB_SECRET_REF_RE.test(entry));
  }
  return false;
}

export function isHubRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function asHubString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

export function asHubNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === "string" && item.trim().length > 0 && !HUB_SECRET_REF_RE.test(item)) {
      out.push(item.trim());
    }
  }
  return out;
}

function asTargetState(value: unknown): HubTargetState | null {
  return typeof value === "string" && VALID_TARGET_STATES.has(value) ? value as HubTargetState : null;
}

function asReconcileAction(value: unknown): HubReconcileAction | null {
  return typeof value === "string" && VALID_ACTIONS.has(value) ? value as HubReconcileAction : null;
}

function parseRedactedSpec(raw: unknown): HubRedactedSpec {
  if (!isHubRecord(raw)) return {};
  const spec: Record<string, unknown> = {};
  for (const key of ["transport", "command", "cwd", "url", "format", "filename", "content"] as const) {
    const val = asHubString(raw[key]);
    if (val !== null && !HUB_SECRET_REF_RE.test(val)) spec[key] = val;
  }
  if (Array.isArray(raw.args)) {
    const args = raw.args.filter((v): v is string => typeof v === "string" && !HUB_SECRET_REF_RE.test(v));
    if (args.length > 0) spec.args = args;
  }
  const envKeys = asStringList(raw.envKeys);
  if (envKeys.length > 0) spec.envKeys = envKeys;
  const headerKeys = asStringList(raw.headerKeys);
  if (headerKeys.length > 0) spec.headerKeys = headerKeys;
  return spec as HubRedactedSpec;
}

function parseTargetView(raw: unknown): HubTargetView | null {
  if (!isHubRecord(raw)) return null;
  const itemId = asHubString(raw.itemId);
  const clientId = asHubString(raw.clientId);
  const profileId = asHubString(raw.profileId);
  const targetPath = asHubString(raw.targetPath);
  const targetKey = asHubString(raw.targetKey);
  const state = asTargetState(raw.state);
  if (!itemId || !clientId || !profileId || !targetPath || !targetKey || !state) return null;
  return {
    itemId,
    clientId,
    profileId,
    targetPath,
    targetKey,
    desiredEnabled: raw.desiredEnabled === true,
    state,
    shadowedByPath: asHubString(raw.shadowedByPath),
    lastError: asHubString(raw.lastError),
    appliedAtMs: asHubNumber(raw.appliedAtMs),
    updatedAtMs: asHubNumber(raw.updatedAtMs) ?? 0,
  };
}

export function parseHubItemView(raw: unknown): HubItemView | null {
  if (!isHubRecord(raw)) return null;
  const id = asHubString(raw.id);
  const kind = asHubString(raw.kind);
  const name = asHubString(raw.name);
  const contentSha256 = asHubString(raw.contentSha256);
  const revision = asHubNumber(raw.revision);
  if (!id || !kind || !name || !contentSha256 || revision === null) return null;
  const targets: HubTargetView[] = [];
  if (raw.targets !== undefined) {
    if (!Array.isArray(raw.targets)) return null;
    for (const entry of raw.targets) {
      const parsed = parseTargetView(entry);
      if (!parsed) return null;
      targets.push(parsed);
    }
  }
  return {
    id,
    kind,
    name,
    description: asHubString(raw.description),
    enabled: raw.enabled === true,
    revision,
    contentSha256,
    createdAtMs: asHubNumber(raw.createdAtMs) ?? 0,
    updatedAtMs: asHubNumber(raw.updatedAtMs) ?? 0,
    updatedByEngine: raw.updatedByEngine === "rust" ? "rust" : "ts",
    secretEnvKeys: asStringList(raw.secretEnvKeys),
    secretHeaderKeys: asStringList(raw.secretHeaderKeys),
    spec: parseRedactedSpec(raw.spec),
    targets,
  };
}

export function parseHubPlanItem(raw: unknown): HubPlanItemView | null {
  if (!isHubRecord(raw)) return null;
  const itemId = asHubString(raw.itemId);
  const clientId = asHubString(raw.clientId);
  const profileId = asHubString(raw.profileId);
  const targetPath = asHubString(raw.targetPath);
  const targetKey = asHubString(raw.targetKey);
  const classifiedState = asTargetState(raw.classifiedState);
  const action = asReconcileAction(raw.action);
  const reason = asHubString(raw.reason);
  if (!itemId || !clientId || !profileId || !targetPath || !targetKey || !classifiedState || !action || !reason) {
    return null;
  }
  let previousState: HubTargetState | null = null;
  if (raw.previousState !== null && raw.previousState !== undefined) {
    const parsedPrev = asTargetState(raw.previousState);
    if (!parsedPrev) return null;
    previousState = parsedPrev;
  }
  const missingSecretRefs = Array.isArray(raw.missingSecretRefs)
    ? raw.missingSecretRefs.filter((v): v is string => typeof v === "string")
    : [];
  return {
    itemId,
    clientId,
    profileId,
    targetPath,
    targetKey,
    previousState,
    classifiedState,
    action,
    reason,
    shadowedByPath: asHubString(raw.shadowedByPath),
    missingSecretRefs,
  };
}

export function parseHubPreviewEntry(raw: unknown): HubImportPreviewEntryView | null {
  if (!isHubRecord(raw)) return null;
  const kind = asHubString(raw.kind);
  const name = asHubString(raw.name);
  const status = raw.status === "new" || raw.status === "identical" || raw.status === "collision" ? raw.status : null;
  if (!kind || !name || !status) return null;
  const diff: HubImportFieldDiffView[] = [];
  if (raw.diff !== undefined) {
    if (!Array.isArray(raw.diff)) return null;
    for (const d of raw.diff) {
      if (!isHubRecord(d) || typeof d.field !== "string" || !SAFE_DIFF_FIELDS.has(d.field)) {
        return null;
      }
      if (!isSafeDiffScalarOrList(d.existing) || !isSafeDiffScalarOrList(d.incoming)) {
        return null;
      }
      diff.push({ field: d.field, existing: d.existing, incoming: d.incoming });
    }
  }
  return {
    kind,
    name,
    description: asHubString(raw.description),
    sourceClient: asHubString(raw.sourceClient),
    sourcePath: asHubString(raw.sourcePath),
    status,
    collision: raw.collision === true,
    existingItemId: asHubString(raw.existingItemId),
    secretEnvKeys: asStringList(raw.secretEnvKeys),
    secretHeaderKeys: asStringList(raw.secretHeaderKeys),
    redactedSpec: parseRedactedSpec(raw.redactedSpec),
    existingRedactedSpec: raw.existingRedactedSpec ? parseRedactedSpec(raw.existingRedactedSpec) : null,
    diff,
  };
}

export function parseHubLinkItem(raw: unknown): HubLinkItemView | null {
  if (!isHubRecord(raw)) return null;
  const kind = asHubString(raw.kind);
  const name = asHubString(raw.name);
  if (!kind || !name || !isHubRecord(raw.spec)) return null;
  const s = raw.spec;
  for (const key of Object.keys(s)) {
    if (FORBIDDEN_LINK_SPEC_KEYS.has(key.toLowerCase())) return null;
  }
  const spec: Record<string, unknown> = {};
  for (const key of ["transport", "command", "cwd", "url", "format", "filename", "content"] as const) {
    if (s[key] === undefined) continue;
    const val = asHubString(s[key]);
    if (val === null || HUB_SECRET_REF_RE.test(val)) return null;
    spec[key] = val;
  }
  if (s.args !== undefined) {
    if (!Array.isArray(s.args) || !s.args.every(v => typeof v === "string" && !HUB_SECRET_REF_RE.test(v))) {
      return null;
    }
    spec.args = [...(s.args as string[])];
  }
  for (const key of ["env", "headers"] as const) {
    if (s[key] === undefined) continue;
    if (!Array.isArray(s[key])) return null;
    const names: string[] = [];
    for (const entry of s[key] as unknown[]) {
      if (typeof entry !== "string" || entry.trim().length === 0 || entry.includes("=") || entry.includes(":") || HUB_SECRET_REF_RE.test(entry)) {
        return null;
      }
      names.push(entry.trim());
    }
    if (names.length > 0) spec[key] = names;
  }
  return {
    kind,
    name,
    description: asHubString(raw.description),
    spec: spec as HubLinkItemView["spec"],
  };
}

export function parseHubBlockingTargets(raw: unknown): HubBlockingTarget[] {
  if (!Array.isArray(raw)) return [];
  const out: HubBlockingTarget[] = [];
  for (const entry of raw) {
    if (!isHubRecord(entry)) continue;
    const clientId = asHubString(entry.clientId);
    const profileId = asHubString(entry.profileId);
    const state = asTargetState(entry.state);
    if (clientId && profileId && state) {
      out.push({ clientId, profileId, desiredEnabled: entry.desiredEnabled === true, state });
    }
  }
  return out;
}
