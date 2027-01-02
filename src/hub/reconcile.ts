import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { canonicalHubJson } from "./store";
import {
  HubMissingSecretRefError,
  HubPlanFingerprintMismatchError,
  type HubDesiredTarget,
  type HubReconcileAction,
  type HubReconcileInput,
  type HubReconcilePlan,
  type HubReconcilePlanItem,
  type HubSecretRef,
  type HubTargetRecord,
  type HubTargetState,
} from "./types";

const DEFAULT_PROFILE_ID = "default";
const AGENTS_MD_NAME = "agents.md";
const AGENTS_OVERRIDE_FILENAME = "AGENTS.override.md";

const WINDOWS_PATH_RE = /^(?:[A-Za-z]:\/|\/\/)/;

function normalizePosixPath(path: string): string {
  const normalized = posix.normalize(path.replaceAll("\\", "/"));
  if (normalized === "/" || /^[A-Za-z]:\/$/.test(normalized)) return normalized;
  return normalized.replace(/\/+$/, "");
}

function canonicalLocationPath(path: string): string {
  const normalized = normalizePosixPath(path);
  const caseInsensitive = process.platform === "win32" || WINDOWS_PATH_RE.test(normalized);
  return caseInsensitive ? normalized.toLowerCase() : normalized;
}

export function findAgentsOverrideShadow(
  targetPath: string,
  existingSiblingPaths?: readonly string[],
): string | null {
  const normalizedTarget = normalizePosixPath(targetPath);
  if (posix.basename(normalizedTarget).toLowerCase() !== AGENTS_MD_NAME) {
    return null;
  }
  const dir = posix.dirname(normalizedTarget);
  const expectedOverride = posix.normalize(posix.join(dir, AGENTS_OVERRIDE_FILENAME));
  if (existingSiblingPaths !== undefined) {
    const targetLower = expectedOverride.toLowerCase();
    for (const candidate of existingSiblingPaths) {
      if (normalizePosixPath(candidate).toLowerCase() === targetLower) {
        return candidate;
      }
    }
    return null;
  }
  const fsCandidate = join(dirname(targetPath), AGENTS_OVERRIDE_FILENAME);
  return existsSync(fsCandidate) ? fsCandidate : null;
}

function resolveShadowingPath(input: HubReconcileInput): string | null {
  if (input.observation.shadowedByPath) {
    return input.observation.shadowedByPath;
  }
  if (input.observation.existingSiblingPaths !== undefined) {
    return findAgentsOverrideShadow(input.desired.targetPath, input.observation.existingSiblingPaths);
  }
  return findAgentsOverrideShadow(input.desired.targetPath);
}

function sameTargetLocation(record: HubTargetRecord, desired: HubDesiredTarget): boolean {
  return (
    canonicalLocationPath(record.targetPath) === canonicalLocationPath(desired.targetPath)
    && record.targetKey === desired.targetKey
  );
}

function buildPlanItem(
  input: HubReconcileInput,
  classifiedState: HubTargetState,
  action: HubReconcileAction,
  reason: string,
  shadowedByPath: string | null,
  locationMatchesRecord: boolean,
  missingSecretRefs: readonly HubSecretRef[] = [],
): HubReconcilePlanItem {
  const profileId = input.desired.profileId ?? input.record?.profileId ?? DEFAULT_PROFILE_ID;
  return {
    itemId: input.desired.itemId,
    clientId: input.desired.clientId,
    profileId,
    targetPath: input.desired.targetPath,
    targetKey: input.desired.targetKey,
    previousState: locationMatchesRecord ? input.record!.state : null,
    classifiedState,
    action,
    reason,
    writtenSha256: locationMatchesRecord ? input.record!.writtenSha256 : null,
    observedSha256: input.observation.observedSha256,
    desiredSha256: input.desired.desiredSha256,
    shadowedByPath,
    missingSecretRefs: [...missingSecretRefs].sort(),
  };
}

export function classifyHubTarget(input: HubReconcileInput): HubReconcilePlanItem {
  const { desired, record, observation } = input;
  const missingRefs = desired.missingSecretRefs ?? [];
  const locationMatchesRecord = record !== null && sameTargetLocation(record, desired);

  if (!observation.supported) {
    return buildPlanItem(input, "unsupported", "noop", "target-unsupported", null, locationMatchesRecord);
  }

  const recoveryActive =
    observation.recoveryPending === true
    || (locationMatchesRecord && record.state === "recovering" && observation.recoverySettled !== true);
  if (recoveryActive) {
    return buildPlanItem(input, "recovering", "recover", "recovery-pending", null, locationMatchesRecord);
  }

  const shadowedByPath = resolveShadowingPath(input);
  const ownedWrittenSha = locationMatchesRecord ? record.writtenSha256 : null;
  const hashMatchesOwned =
    observation.entryExists
    && ownedWrittenSha !== null
    && observation.observedSha256 !== null
    && observation.observedSha256 === ownedWrittenSha;

  if (shadowedByPath !== null) {
    if (!desired.enabled && hashMatchesOwned) {
      return buildPlanItem(input, "shadowed", "remove", "shadowed-hash-matched-remove", shadowedByPath, locationMatchesRecord);
    }
    return buildPlanItem(input, "shadowed", "noop", "shadowed-by-override", shadowedByPath, locationMatchesRecord);
  }

  if (!observation.entryExists) {
    if (!desired.enabled) {
      return buildPlanItem(input, "absent", "noop", "already-absent", null, locationMatchesRecord);
    }
    if (missingRefs.length > 0) {
      return buildPlanItem(input, "absent", "blocked", "missing-secret-ref", null, locationMatchesRecord, missingRefs);
    }
    return buildPlanItem(input, "absent", "create", "create-missing-entry", null, locationMatchesRecord);
  }

  if (ownedWrittenSha === null) {
    return buildPlanItem(input, "foreign", "noop", "foreign-entry-unowned", null, locationMatchesRecord);
  }

  if (!hashMatchesOwned) {
    return buildPlanItem(input, "drifted", "preserve", "drifted-hash-mismatch", null, locationMatchesRecord);
  }

  if (!desired.enabled) {
    return buildPlanItem(input, "applied", "remove", "hash-matched-remove", null, locationMatchesRecord);
  }
  if (missingRefs.length > 0) {
    return buildPlanItem(input, "applied", "blocked", "missing-secret-ref", null, locationMatchesRecord, missingRefs);
  }
  if (desired.desiredSha256 !== null && desired.desiredSha256 === ownedWrittenSha) {
    return buildPlanItem(input, "applied", "noop", "already-applied", null, locationMatchesRecord);
  }
  return buildPlanItem(input, "applied", "update", "hash-matched-update", null, locationMatchesRecord);
}

function classifyRelocatedOldTarget(input: HubReconcileInput): HubReconcilePlanItem | null {
  const { desired, record, previousLocationObservation } = input;
  if (record === null || sameTargetLocation(record, desired)) return null;
  if (record.writtenSha256 === null && record.state !== "recovering") return null;

  const oldDesired: HubDesiredTarget = {
    itemId: desired.itemId,
    clientId: desired.clientId,
    profileId: record.profileId,
    targetPath: record.targetPath,
    targetKey: record.targetKey,
    enabled: false,
    desiredSha256: null,
  };
  if (previousLocationObservation !== undefined) {
    return classifyHubTarget({
      desired: oldDesired,
      record,
      observation: previousLocationObservation,
    });
  }
  return {
    itemId: oldDesired.itemId,
    clientId: oldDesired.clientId,
    profileId: record.profileId,
    targetPath: record.targetPath,
    targetKey: record.targetKey,
    previousState: record.state,
    classifiedState: record.state,
    action: "preserve",
    reason: "relocated-old-location-unobserved",
    writtenSha256: record.writtenSha256,
    observedSha256: record.observedSha256,
    desiredSha256: null,
    shadowedByPath: record.shadowedByPath,
    missingSecretRefs: [],
  };
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function comparePlanItems(a: HubReconcilePlanItem, b: HubReconcilePlanItem): number {
  return (
    compareCodeUnits(a.itemId, b.itemId)
    || compareCodeUnits(a.clientId, b.clientId)
    || compareCodeUnits(a.profileId, b.profileId)
    || compareCodeUnits(a.targetPath, b.targetPath)
    || compareCodeUnits(a.targetKey, b.targetKey)
  );
}

export function computeHubPlanFingerprint(items: readonly HubReconcilePlanItem[]): string {
  const sorted = [...items].sort(comparePlanItems);
  return createHash("sha256").update(canonicalHubJson(sorted), "utf8").digest("hex");
}

export function buildHubReconcilePlan(inputs: readonly HubReconcileInput[]): HubReconcilePlan {
  const items: HubReconcilePlanItem[] = [];
  for (const input of inputs) {
    items.push(classifyHubTarget(input));
    const oldLocationCleanup = classifyRelocatedOldTarget(input);
    if (oldLocationCleanup !== null) items.push(oldLocationCleanup);
  }
  items.sort(comparePlanItems);
  return {
    planFingerprint: computeHubPlanFingerprint(items),
    items,
  };
}

function fingerprintsEqual(expected: string, provided: string): boolean {
  const left = Buffer.from(expected, "utf8");
  const right = Buffer.from(provided, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

export function assertHubPlanFingerprint(plan: HubReconcilePlan, providedFingerprint: string): void {
  const recomputed = computeHubPlanFingerprint(plan.items);
  if (!fingerprintsEqual(recomputed, plan.planFingerprint)) {
    throw new HubPlanFingerprintMismatchError(recomputed, plan.planFingerprint);
  }
  if (!fingerprintsEqual(plan.planFingerprint, providedFingerprint)) {
    throw new HubPlanFingerprintMismatchError(plan.planFingerprint, providedFingerprint);
  }
}

export interface HubApplyRequest {
  readonly planFingerprint: string;
  readonly reverifyInputs?: readonly HubReconcileInput[];
}

export interface HubApplyOutcome<TResult> {
  readonly planFingerprint: string;
  readonly executed: readonly { readonly item: HubReconcilePlanItem; readonly result: TResult }[];
  readonly skipped: readonly HubReconcilePlanItem[];
}

const MUTATING_ACTIONS: ReadonlySet<HubReconcileAction> = new Set([
  "create",
  "update",
  "remove",
  "recover",
]);

export function applyHubReconcilePlan<TResult>(
  plan: HubReconcilePlan,
  request: HubApplyRequest,
  executor: (item: HubReconcilePlanItem) => TResult,
): HubApplyOutcome<TResult> {
  assertHubPlanFingerprint(plan, request.planFingerprint);
  if (request.reverifyInputs !== undefined) {
    const freshPlan = buildHubReconcilePlan(request.reverifyInputs);
    if (!fingerprintsEqual(plan.planFingerprint, freshPlan.planFingerprint)) {
      throw new HubPlanFingerprintMismatchError(freshPlan.planFingerprint, request.planFingerprint);
    }
  }
  const blockedRefs = plan.items
    .filter(item => item.action === "blocked")
    .flatMap(item => item.missingSecretRefs);
  if (blockedRefs.length > 0) {
    throw new HubMissingSecretRefError([...new Set(blockedRefs)].sort());
  }

  const executed: { readonly item: HubReconcilePlanItem; readonly result: TResult }[] = [];
  const skipped: HubReconcilePlanItem[] = [];
  for (const item of plan.items) {
    if (!MUTATING_ACTIONS.has(item.action)) {
      skipped.push(item);
      continue;
    }
    executed.push({ item, result: executor(item) });
  }
  return {
    planFingerprint: plan.planFingerprint,
    executed,
    skipped,
  };
}
