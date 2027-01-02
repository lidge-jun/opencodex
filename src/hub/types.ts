export const HUB_TARGET_STATES = [
  "absent",
  "applied",
  "drifted",
  "foreign",
  "shadowed",
  "recovering",
  "unsupported",
] as const;

export type HubTargetState = (typeof HUB_TARGET_STATES)[number];
export type HubItemKind = string;
export type HubSecretRef = `hubsec_${string}`;

export interface HubItemRecord {
  readonly id: string;
  readonly kind: HubItemKind;
  readonly name: string;
  readonly description: string | null;
  readonly enabled: boolean;
  readonly specJson: string;
  readonly secretRefs: readonly HubSecretRef[];
  readonly contentSha256: string;
  readonly revision: number;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly updatedByEngine: "ts" | "rust";
}

export interface CreateHubItemInput {
  readonly id?: string;
  readonly kind: HubItemKind;
  readonly name: string;
  readonly description?: string | null;
  readonly enabled?: boolean;
  readonly spec: unknown;
  readonly secretRefs?: readonly HubSecretRef[];
  readonly nowUnixMs?: number;
  readonly engine?: "ts" | "rust";
}

export interface UpdateHubItemInput {
  readonly description?: string | null;
  readonly enabled?: boolean;
  readonly spec?: unknown;
  readonly secretRefs?: readonly HubSecretRef[];
  readonly nowUnixMs?: number;
  readonly engine?: "ts" | "rust";
}

export interface UpdateHubItemResult {
  readonly item: HubItemRecord;
  readonly orphanedSecretRefs: readonly HubSecretRef[];
}

export interface DeleteHubItemResult {
  readonly deleted: boolean;
  readonly orphanedSecretRefs: readonly HubSecretRef[];
}

export interface CreateHubItemWithSecretsInput extends Omit<CreateHubItemInput, "spec" | "secretRefs"> {
  readonly secrets?: Readonly<Record<string, string>>;
  readonly buildSpec: (secretRefs: Readonly<Record<string, HubSecretRef>>) => unknown;
  readonly onBeforeDbWrite?: (mintedRefs: Readonly<Record<string, HubSecretRef>>) => void;
}

export interface HubItemWithSecretsResult {
  readonly item: HubItemRecord;
  readonly mintedRefs: Readonly<Record<string, HubSecretRef>>;
}

export interface UpdateHubItemWithSecretsInput extends Omit<UpdateHubItemInput, "spec" | "secretRefs"> {
  readonly secrets?: Readonly<Record<string, string>>;
  readonly keepSecretRefs?: readonly HubSecretRef[];
  readonly buildSpec?: (secretRefs: Readonly<Record<string, HubSecretRef>>) => unknown;
  readonly onBeforeDbWrite?: (mintedRefs: Readonly<Record<string, HubSecretRef>>) => void;
  readonly onBeforeSecretDelete?: (orphanedRefs: readonly HubSecretRef[]) => void;
}

export interface UpdateHubItemWithSecretsResult extends HubItemWithSecretsResult {
  readonly deletedSecretRefs: readonly string[];
}

export interface DeleteHubItemWithSecretsResult {
  readonly deleted: boolean;
  readonly deletedSecretRefs: readonly string[];
}

export interface HubTargetKey {
  readonly itemId: string;
  readonly clientId: string;
  readonly profileId?: string;
}

export interface HubTargetRecord {
  readonly itemId: string;
  readonly clientId: string;
  readonly profileId: string;
  readonly targetPath: string;
  readonly targetKey: string;
  readonly desiredEnabled: boolean;
  readonly state: HubTargetState;
  readonly writtenSha256: string | null;
  readonly observedSha256: string | null;
  readonly fenceMarker: string | null;
  readonly shadowedByPath: string | null;
  readonly lastPlanFingerprint: string | null;
  readonly lastError: string | null;
  readonly appliedAtMs: number | null;
  readonly updatedAtMs: number;
  readonly updatedByEngine: "ts" | "rust";
}

export interface UpsertHubTargetInput {
  readonly itemId: string;
  readonly clientId: string;
  readonly profileId?: string;
  readonly targetPath: string;
  readonly targetKey: string;
  readonly desiredEnabled?: boolean;
  readonly state?: HubTargetState;
  readonly writtenSha256?: string | null;
  readonly observedSha256?: string | null;
  readonly fenceMarker?: string | null;
  readonly shadowedByPath?: string | null;
  readonly lastPlanFingerprint?: string | null;
  readonly lastError?: string | null;
  readonly appliedAtMs?: number | null;
  readonly nowUnixMs?: number;
  readonly engine?: "ts" | "rust";
}

export interface HubSecretEntry {
  readonly value: string;
  readonly createdAtMs: number;
  readonly label?: string;
}

export interface HubSecretsDocument {
  readonly version: 1;
  readonly entries: Record<string, HubSecretEntry>;
}

export interface HubRecoveryEntry {
  readonly itemId: string;
  readonly clientId: string;
  readonly profileId: string;
  readonly targetPath: string;
  readonly targetKey: string;
  readonly writtenSha256: string;
  readonly fenceMarker: string | null;
  readonly state: HubTargetState;
  readonly recordedAtMs: number;
}

export interface HubRecoveryDocument {
  readonly version: 1;
  readonly updatedAtMs: number;
  readonly entries: readonly HubRecoveryEntry[];
}

export interface HubTargetObservation {
  readonly supported: boolean;
  readonly entryExists: boolean;
  readonly observedSha256: string | null;
  readonly recoveryPending?: boolean;
  readonly recoverySettled?: boolean;
  readonly shadowedByPath?: string | null;
  readonly existingSiblingPaths?: readonly string[];
}

export interface HubDesiredTarget {
  readonly itemId: string;
  readonly clientId: string;
  readonly profileId?: string;
  readonly targetPath: string;
  readonly targetKey: string;
  readonly enabled: boolean;
  readonly desiredSha256: string | null;
  readonly missingSecretRefs?: readonly HubSecretRef[];
}

export type HubReconcileAction = "create" | "update" | "remove" | "recover" | "preserve" | "blocked" | "noop";

export interface HubReconcileInput {
  readonly desired: HubDesiredTarget;
  readonly record: HubTargetRecord | null;
  readonly observation: HubTargetObservation;
  readonly previousLocationObservation?: HubTargetObservation;
}

export interface HubReconcilePlanItem {
  readonly itemId: string;
  readonly clientId: string;
  readonly profileId: string;
  readonly targetPath: string;
  readonly targetKey: string;
  readonly previousState: HubTargetState | null;
  readonly classifiedState: HubTargetState;
  readonly action: HubReconcileAction;
  readonly reason: string;
  readonly writtenSha256: string | null;
  readonly observedSha256: string | null;
  readonly desiredSha256: string | null;
  readonly shadowedByPath: string | null;
  readonly missingSecretRefs: readonly HubSecretRef[];
}

export interface HubReconcilePlan {
  readonly planFingerprint: string;
  readonly items: readonly HubReconcilePlanItem[];
}

export class HubStoreValidationError extends Error {
  readonly code = "HUB_STORE_VALIDATION";
  constructor(message: string) {
    super(message);
    this.name = "HubStoreValidationError";
  }
}

export class HubSecretLeakError extends Error {
  readonly code = "HUB_SECRET_LEAK_BLOCKED";
  constructor() {
    super("refused to persist plaintext secret value outside hub-secrets.json");
    this.name = "HubSecretLeakError";
  }
}

export class HubMissingSecretRefError extends Error {
  readonly code = "HUB_MISSING_SECRET_REF";
  constructor(readonly missingRefs: readonly string[]) {
    super(`missing required hub secret reference(s): ${missingRefs.join(", ")}`);
    this.name = "HubMissingSecretRefError";
  }
}

export class HubSecretsCorruptError extends Error {
  readonly code = "HUB_SECRETS_CORRUPT";
  constructor(message: string) {
    super(message);
    this.name = "HubSecretsCorruptError";
  }
}

export class HubSecretsLockContendedError extends Error {
  readonly code = "HUB_SECRETS_LOCK_CONTENDED";
  constructor(message = "hub-secrets coordination lock is currently held") {
    super(message);
    this.name = "HubSecretsLockContendedError";
  }
}

export class HubItemDeleteBlockedError extends Error {
  readonly code = "HUB_ITEM_DELETE_BLOCKED";
  constructor(
    readonly itemId: string,
    readonly blockingTargets: readonly Pick<HubTargetRecord, "clientId" | "profileId" | "desiredEnabled" | "state">[],
  ) {
    const summary = blockingTargets
      .map(t => `${t.clientId}/${t.profileId} (enabled=${t.desiredEnabled}, state=${t.state})`)
      .join(", ");
    super(`cannot delete hub_item ${itemId} while targets remain active, drifted, or recovering: ${summary}`);
    this.name = "HubItemDeleteBlockedError";
  }
}

export class HubPlanFingerprintMismatchError extends Error {
  readonly code = "HUB_PLAN_FINGERPRINT_MISMATCH";
  constructor(
    readonly expectedFingerprint: string,
    readonly providedFingerprint: string,
  ) {
    super("hub apply refused: plan fingerprint mismatch");
    this.name = "HubPlanFingerprintMismatchError";
  }
}

export function isHubTargetState(value: string): value is HubTargetState {
  return (HUB_TARGET_STATES as readonly string[]).includes(value);
}
