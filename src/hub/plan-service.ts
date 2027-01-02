import type { OcxDbHandle } from "../state/db/connection";
import { readHubSecretsFile } from "./secrets";
import { getHubItem, listHubItems, listHubTargets, updateHubItem, upsertHubTarget } from "./store";
import {
  HubStoreValidationError,
  type HubItemRecord,
  type HubReconcileInput,
  type HubReconcilePlanItem,
  type HubSecretRef,
  type HubTargetRecord,
} from "./types";

interface HubPlanQuery {
  readonly inputs?: readonly HubReconcileInput[];
  readonly itemIds?: readonly string[];
  readonly kind?: string;
  readonly clientId?: string;
  readonly profileId?: string;
  readonly desiredEnabled?: boolean;
  readonly targetPath?: string;
  readonly targetKey?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function missingSecretRefsForItem(item: HubItemRecord, presentSecretKeys: ReadonlySet<string>): HubSecretRef[] {
  return item.secretRefs.filter(ref => !presentSecretKeys.has(ref));
}

export function parseHubPlanQuery(body: unknown): HubPlanQuery {
  if (!isPlainObject(body)) {
    throw new HubStoreValidationError("plan request body must be a JSON object");
  }
  const out: Record<string, unknown> = {};
  if (body.inputs !== undefined) {
    if (!Array.isArray(body.inputs)) throw new HubStoreValidationError("inputs must be an array");
    out.inputs = body.inputs;
  }
  if (body.itemIds !== undefined) {
    if (!Array.isArray(body.itemIds) || !body.itemIds.every(v => typeof v === "string" && v.trim().length > 0)) {
      throw new HubStoreValidationError("itemIds must be an array of non-empty strings");
    }
    out.itemIds = body.itemIds;
  }
  for (const field of ["kind", "clientId", "profileId", "targetPath", "targetKey"] as const) {
    if (body[field] !== undefined) {
      if (typeof body[field] !== "string" || body[field].trim().length === 0) {
        throw new HubStoreValidationError(`${field} must be a non-empty string`);
      }
      out[field] = body[field].trim();
    }
  }
  if (body.desiredEnabled !== undefined) {
    if (typeof body.desiredEnabled !== "boolean") {
      throw new HubStoreValidationError("desiredEnabled must be a boolean");
    }
    out.desiredEnabled = body.desiredEnabled;
  }
  return out as HubPlanQuery;
}

export function deriveHubReconcileInputs(
  handle: OcxDbHandle | null,
  homeDir: string,
  req: HubPlanQuery,
): HubReconcileInput[] {
  if (req.inputs !== undefined) return [...req.inputs];
  if (!handle) return [];

  const allItems = listHubItems(handle, req.kind ? { kind: req.kind } : {});
  const idFilter = req.itemIds ? new Set(req.itemIds) : null;
  const selectedItems = idFilter ? allItems.filter(item => idFilter.has(item.id)) : allItems;
  const presentKeys = new Set(Object.keys(readHubSecretsFile(homeDir).entries));
  const inputs: HubReconcileInput[] = [];

  for (const item of selectedItems) {
    const missingRefs = missingSecretRefsForItem(item, presentKeys);
    const allTargets = listHubTargets(handle, {
      itemId: item.id,
      ...(req.clientId ? { clientId: req.clientId } : {}),
    });
    const targets = req.profileId
      ? allTargets.filter(target => target.profileId === req.profileId)
      : allTargets;

    if (targets.length === 0 && (req.clientId !== undefined || req.desiredEnabled !== undefined)) {
      const clientId = req.clientId ?? "hub";
      const profileId = req.profileId ?? "default";
      inputs.push({
        desired: {
          itemId: item.id,
          clientId,
          profileId,
          targetPath: req.targetPath ?? `hub://${clientId}/${item.kind}/${item.name}`,
          targetKey: req.targetKey ?? item.name,
          enabled: req.desiredEnabled ?? item.enabled,
          desiredSha256: item.contentSha256,
          missingSecretRefs: missingRefs,
        },
        record: null,
        observation: { supported: true, entryExists: false, observedSha256: null },
      });
      continue;
    }

    for (const target of targets) {
      const entryExists = target.writtenSha256 !== null
        || target.state === "applied"
        || target.state === "drifted"
        || target.state === "foreign"
        || target.state === "shadowed";
      inputs.push({
        desired: {
          itemId: item.id,
          clientId: target.clientId,
          profileId: target.profileId,
          targetPath: target.targetPath,
          targetKey: target.targetKey,
          enabled: req.desiredEnabled ?? target.desiredEnabled,
          desiredSha256: item.contentSha256,
          missingSecretRefs: missingRefs,
        },
        record: target,
        observation: {
          supported: target.state !== "unsupported",
          entryExists,
          observedSha256: target.observedSha256 ?? target.writtenSha256,
          recoveryPending: target.state === "recovering",
          shadowedByPath: target.shadowedByPath,
        },
      });
    }
  }

  return inputs;
}

export function applyDefaultHubPlanTarget(
  handle: OcxDbHandle,
  planItem: HubReconcilePlanItem,
  planFingerprint: string,
  nowUnixMs: number,
): HubTargetRecord {
  const existingItem = getHubItem(handle, planItem.itemId);
  if (!existingItem) {
    throw new HubStoreValidationError(`hub_item ${planItem.itemId} does not exist`);
  }
  const enabling = planItem.action === "create" || planItem.action === "update";
  const updatedTarget = upsertHubTarget(handle, {
    itemId: planItem.itemId,
    clientId: planItem.clientId,
    profileId: planItem.profileId,
    targetPath: planItem.targetPath,
    targetKey: planItem.targetKey,
    desiredEnabled: enabling,
    state: enabling ? "applied" : "absent",
    writtenSha256: enabling ? (planItem.desiredSha256 ?? existingItem.contentSha256) : null,
    observedSha256: enabling ? (planItem.desiredSha256 ?? existingItem.contentSha256) : null,
    lastPlanFingerprint: planFingerprint,
    lastError: null,
    appliedAtMs: enabling ? nowUnixMs : null,
    nowUnixMs,
    engine: "ts",
  });
  const anyEnabled = listHubTargets(handle, { itemId: planItem.itemId }).some(t => t.desiredEnabled);
  if (existingItem.enabled !== anyEnabled) {
    updateHubItem(handle, existingItem.id, { enabled: anyEnabled, nowUnixMs, engine: "ts" });
  }
  return updatedTarget;
}
