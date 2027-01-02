import { createHash, randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";
import { withWriteTransaction, type OcxDbHandle } from "../state/db/connection";
import {
  assertNoPlaintextSecretLeak,
  deleteHubSecretsUnlocked,
  gcOrphanHubSecretsUnlocked,
  isValidHubSecretRef,
  putHubSecretsUnlocked,
  withHubSecretsLock,
  type HubSecretGcResult,
} from "./secrets";
import {
  HubItemDeleteBlockedError,
  HubStoreValidationError,
  isHubTargetState,
  type CreateHubItemInput,
  type CreateHubItemWithSecretsInput,
  type DeleteHubItemResult,
  type DeleteHubItemWithSecretsResult,
  type HubItemRecord,
  type HubItemWithSecretsResult,
  type HubSecretRef,
  type HubTargetKey,
  type HubTargetRecord,
  type HubTargetState,
  type UpdateHubItemInput,
  type UpdateHubItemResult,
  type UpdateHubItemWithSecretsInput,
  type UpdateHubItemWithSecretsResult,
  type UpsertHubTargetInput,
} from "./types";

const DEFAULT_PROFILE_ID = "default";

interface HubItemRow {
  id: string;
  kind: string;
  name: string;
  description: string | null;
  enabled: number;
  spec_json: string;
  secret_refs_json: string;
  content_sha256: string;
  revision: number;
  created_at_ms: number;
  updated_at_ms: number;
  updated_by_engine: string;
}

interface HubTargetRow {
  item_id: string;
  client_id: string;
  profile_id: string;
  target_path: string;
  target_key: string;
  desired_enabled: number;
  state: string;
  written_sha256: string | null;
  observed_sha256: string | null;
  fence_marker: string | null;
  shadowed_by_path: string | null;
  last_plan_fingerprint: string | null;
  last_error: string | null;
  applied_at_ms: number | null;
  updated_at_ms: number;
  updated_by_engine: string;
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const prop = (value as Record<string, unknown>)[key];
      if (prop !== undefined) out[key] = canonicalValue(prop);
    }
    return out;
  }
  return value;
}

export function canonicalHubJson(value: unknown): string {
  return JSON.stringify(canonicalValue(value));
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function requireNonEmpty(value: string, field: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) throw new HubStoreValidationError(`${field} must be a non-empty string`);
  return trimmed;
}

function normalizeSecretRefs(refs: readonly string[] | undefined): HubSecretRef[] {
  if (!refs || refs.length === 0) return [];
  const unique = new Set<HubSecretRef>();
  for (const ref of refs) {
    if (!isValidHubSecretRef(ref)) throw new HubStoreValidationError(`invalid hub secret_ref: ${ref}`);
    unique.add(ref);
  }
  return [...unique].sort();
}

function parseStoredSecretRefs(raw: string): HubSecretRef[] {
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed)) throw new HubStoreValidationError("hub_item.secret_refs_json must be a JSON array");
  return normalizeSecretRefs(parsed.map(String));
}

function computeItemContentHash(
  kind: string,
  name: string,
  enabled: boolean,
  specJson: string,
  secretRefs: readonly HubSecretRef[],
): string {
  return sha256Text(canonicalHubJson({ kind, name, enabled, specJson, secretRefs }));
}

function mapItemRow(row: HubItemRow): HubItemRecord {
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    description: row.description,
    enabled: row.enabled === 1,
    specJson: row.spec_json,
    secretRefs: parseStoredSecretRefs(row.secret_refs_json),
    contentSha256: row.content_sha256,
    revision: row.revision,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
    updatedByEngine: row.updated_by_engine === "rust" ? "rust" : "ts",
  };
}

function mapTargetRow(row: HubTargetRow): HubTargetRecord {
  if (!isHubTargetState(row.state)) throw new HubStoreValidationError(`invalid stored hub_target state: ${row.state}`);
  return {
    itemId: row.item_id,
    clientId: row.client_id,
    profileId: row.profile_id,
    targetPath: row.target_path,
    targetKey: row.target_key,
    desiredEnabled: row.desired_enabled === 1,
    state: row.state,
    writtenSha256: row.written_sha256,
    observedSha256: row.observed_sha256,
    fenceMarker: row.fence_marker,
    shadowedByPath: row.shadowed_by_path,
    lastPlanFingerprint: row.last_plan_fingerprint,
    lastError: row.last_error,
    appliedAtMs: row.applied_at_ms,
    updatedAtMs: row.updated_at_ms,
    updatedByEngine: row.updated_by_engine === "rust" ? "rust" : "ts",
  };
}

function collectReferencedRefsOnDb(db: Database): Set<string> {
  const rows = db.query<{ secret_refs_json: string }, []>("SELECT secret_refs_json FROM hub_item").all();
  const referenced = new Set<string>();
  for (const row of rows) {
    for (const ref of parseStoredSecretRefs(row.secret_refs_json)) referenced.add(ref);
  }
  return referenced;
}

export function collectReferencedSecretRefs(handle: OcxDbHandle): Set<string> {
  return collectReferencedRefsOnDb(handle.db);
}

function assertSecretRefsUnaliased(
  db: Database,
  itemId: string,
  secretRefs: readonly HubSecretRef[],
): void {
  if (secretRefs.length === 0) return;
  const rows = db
    .query<{ id: string; secret_refs_json: string }, [string]>(
      "SELECT id, secret_refs_json FROM hub_item WHERE id != ?1",
    )
    .all(itemId);
  const otherRefs = new Set<string>();
  for (const row of rows) {
    for (const ref of parseStoredSecretRefs(row.secret_refs_json)) otherRefs.add(ref);
  }
  for (const ref of secretRefs) {
    if (otherRefs.has(ref)) {
      throw new HubStoreValidationError(`secret_ref ${ref} is already owned by another hub_item`);
    }
  }
}

export function createHubItem(handle: OcxDbHandle, input: CreateHubItemInput): HubItemRecord {
  const id = input.id ? requireNonEmpty(input.id, "id") : `hub_${randomUUID()}`;
  const kind = requireNonEmpty(input.kind, "kind");
  const name = requireNonEmpty(input.name, "name");
  const description = input.description ?? null;
  const enabled = input.enabled ?? true;
  const specJson = canonicalHubJson(input.spec);
  const secretRefs = normalizeSecretRefs(input.secretRefs);
  const contentSha256 = computeItemContentHash(kind, name, enabled, specJson, secretRefs);
  const now = input.nowUnixMs ?? Date.now();
  const engine = input.engine ?? "ts";

  return withWriteTransaction(handle, db => {
    assertSecretRefsUnaliased(db, id, secretRefs);
    db.query(
      `INSERT INTO hub_item
         (id, kind, name, description, enabled, spec_json, secret_refs_json, content_sha256, revision, created_at_ms, updated_at_ms, updated_by_engine)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 1, ?9, ?9, ?10)`,
    ).run(id, kind, name, description, enabled ? 1 : 0, specJson, JSON.stringify(secretRefs), contentSha256, now, engine);
    const row = db.query<HubItemRow, [string]>("SELECT * FROM hub_item WHERE id = ?1").get(id);
    if (!row) throw new HubStoreValidationError(`failed to load created hub_item ${id}`);
    return mapItemRow(row);
  });
}

export function getHubItem(handle: OcxDbHandle, id: string): HubItemRecord | null {
  const row = handle.db.query<HubItemRow, [string]>("SELECT * FROM hub_item WHERE id = ?1").get(id);
  return row ? mapItemRow(row) : null;
}

export function getHubItemByKindAndName(handle: OcxDbHandle, kind: string, name: string): HubItemRecord | null {
  const row = handle.db
    .query<HubItemRow, [string, string]>("SELECT * FROM hub_item WHERE kind = ?1 AND name = ?2")
    .get(kind, name);
  return row ? mapItemRow(row) : null;
}

export function listHubItems(
  handle: OcxDbHandle,
  filter: { readonly kind?: string; readonly enabled?: boolean } = {},
): HubItemRecord[] {
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  if (filter.kind !== undefined) {
    clauses.push(`kind = ?${params.length + 1}`);
    params.push(filter.kind);
  }
  if (filter.enabled !== undefined) {
    clauses.push(`enabled = ?${params.length + 1}`);
    params.push(filter.enabled ? 1 : 0);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  return handle.db
    .query<HubItemRow, Array<string | number>>(`SELECT * FROM hub_item ${where} ORDER BY kind ASC, name ASC`)
    .all(...params)
    .map(mapItemRow);
}

export function updateHubItem(handle: OcxDbHandle, id: string, patch: UpdateHubItemInput): UpdateHubItemResult {
  const now = patch.nowUnixMs ?? Date.now();
  const engine = patch.engine ?? "ts";

  return withWriteTransaction(handle, db => {
    const existingRow = db.query<HubItemRow, [string]>("SELECT * FROM hub_item WHERE id = ?1").get(id);
    if (!existingRow) throw new HubStoreValidationError(`hub_item ${id} does not exist`);
    const existing = mapItemRow(existingRow);
    const description = patch.description !== undefined ? patch.description : existing.description;
    const enabled = patch.enabled !== undefined ? patch.enabled : existing.enabled;
    const specJson = patch.spec !== undefined ? canonicalHubJson(patch.spec) : existing.specJson;
    const secretRefs = patch.secretRefs !== undefined
      ? normalizeSecretRefs(patch.secretRefs)
      : [...existing.secretRefs];
    assertSecretRefsUnaliased(db, id, secretRefs);
    const contentSha256 = computeItemContentHash(existing.kind, existing.name, enabled, specJson, secretRefs);

    db.query(
      `UPDATE hub_item
       SET description = ?1, enabled = ?2, spec_json = ?3, secret_refs_json = ?4,
           content_sha256 = ?5, revision = ?6, updated_at_ms = ?7, updated_by_engine = ?8
       WHERE id = ?9`,
    ).run(description, enabled ? 1 : 0, specJson, JSON.stringify(secretRefs), contentSha256, existing.revision + 1, now, engine, id);

    const remainingRefs = collectReferencedRefsOnDb(db);
    const orphanedSecretRefs = existing.secretRefs.filter(ref => !remainingRefs.has(ref));
    const updatedRow = db.query<HubItemRow, [string]>("SELECT * FROM hub_item WHERE id = ?1").get(id);
    if (!updatedRow) throw new HubStoreValidationError(`failed to reload updated hub_item ${id}`);
    return { item: mapItemRow(updatedRow), orphanedSecretRefs };
  });
}

function isBlockingTargetForDelete(target: HubTargetRecord): boolean {
  return (
    target.desiredEnabled
    || target.writtenSha256 !== null
    || target.state === "applied"
    || target.state === "drifted"
    || target.state === "recovering"
  );
}

export function deleteHubItem(handle: OcxDbHandle, id: string): DeleteHubItemResult {
  return withWriteTransaction(handle, db => {
    const existingRow = db.query<HubItemRow, [string]>("SELECT * FROM hub_item WHERE id = ?1").get(id);
    if (!existingRow) return { deleted: false, orphanedSecretRefs: [] };
    const existing = mapItemRow(existingRow);
    const targets = db
      .query<HubTargetRow, [string]>("SELECT * FROM hub_target WHERE item_id = ?1 ORDER BY client_id ASC, profile_id ASC")
      .all(id)
      .map(mapTargetRow);
    const blocking = targets.filter(isBlockingTargetForDelete);
    if (blocking.length > 0) {
      throw new HubItemDeleteBlockedError(
        id,
        blocking.map(({ clientId, profileId, desiredEnabled, state }) => ({ clientId, profileId, desiredEnabled, state })),
      );
    }
    db.query("DELETE FROM hub_target WHERE item_id = ?1").run(id);
    db.query("DELETE FROM hub_item WHERE id = ?1").run(id);
    const remainingRefs = collectReferencedRefsOnDb(db);
    return { deleted: true, orphanedSecretRefs: existing.secretRefs.filter(ref => !remainingRefs.has(ref)) };
  });
}

export function upsertHubTarget(handle: OcxDbHandle, input: UpsertHubTargetInput): HubTargetRecord {
  const itemId = requireNonEmpty(input.itemId, "itemId");
  const clientId = requireNonEmpty(input.clientId, "clientId");
  const profileId = requireNonEmpty(input.profileId ?? DEFAULT_PROFILE_ID, "profileId");
  const targetPath = requireNonEmpty(input.targetPath, "targetPath");
  const targetKey = requireNonEmpty(input.targetKey, "targetKey");
  const state: HubTargetState = input.state ?? "absent";
  if (!isHubTargetState(state)) throw new HubStoreValidationError(`invalid hub_target state: ${state}`);
  const now = input.nowUnixMs ?? Date.now();
  const engine = input.engine ?? "ts";

  return withWriteTransaction(handle, db => {
    db.query(
      `INSERT INTO hub_target
         (item_id, client_id, profile_id, target_path, target_key, desired_enabled, state, written_sha256, observed_sha256, fence_marker, shadowed_by_path, last_plan_fingerprint, last_error, applied_at_ms, updated_at_ms, updated_by_engine)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)
       ON CONFLICT(item_id, client_id, profile_id) DO UPDATE SET
         target_path = excluded.target_path, target_key = excluded.target_key,
         desired_enabled = excluded.desired_enabled, state = excluded.state,
         written_sha256 = excluded.written_sha256, observed_sha256 = excluded.observed_sha256,
         fence_marker = excluded.fence_marker, shadowed_by_path = excluded.shadowed_by_path,
         last_plan_fingerprint = excluded.last_plan_fingerprint, last_error = excluded.last_error,
         applied_at_ms = excluded.applied_at_ms, updated_at_ms = excluded.updated_at_ms,
         updated_by_engine = excluded.updated_by_engine`,
    ).run(
      itemId, clientId, profileId, targetPath, targetKey, (input.desiredEnabled ?? true) ? 1 : 0, state,
      input.writtenSha256 ?? null, input.observedSha256 ?? null, input.fenceMarker ?? null,
      input.shadowedByPath ?? null, input.lastPlanFingerprint ?? null, input.lastError ?? null,
      input.appliedAtMs ?? null, now, engine,
    );
    const row = db
      .query<HubTargetRow, [string, string, string]>(
        "SELECT * FROM hub_target WHERE item_id = ?1 AND client_id = ?2 AND profile_id = ?3",
      )
      .get(itemId, clientId, profileId);
    if (!row) throw new HubStoreValidationError("failed to reload upserted hub_target");
    return mapTargetRow(row);
  });
}

export function getHubTarget(handle: OcxDbHandle, key: HubTargetKey): HubTargetRecord | null {
  const row = handle.db
    .query<HubTargetRow, [string, string, string]>(
      "SELECT * FROM hub_target WHERE item_id = ?1 AND client_id = ?2 AND profile_id = ?3",
    )
    .get(key.itemId, key.clientId, key.profileId ?? DEFAULT_PROFILE_ID);
  return row ? mapTargetRow(row) : null;
}

export function listHubTargets(
  handle: OcxDbHandle,
  filter: { readonly itemId?: string; readonly clientId?: string; readonly state?: HubTargetState } = {},
): HubTargetRecord[] {
  const clauses: string[] = [];
  const params: string[] = [];
  if (filter.itemId !== undefined) {
    clauses.push(`item_id = ?${params.length + 1}`);
    params.push(filter.itemId);
  }
  if (filter.clientId !== undefined) {
    clauses.push(`client_id = ?${params.length + 1}`);
    params.push(filter.clientId);
  }
  if (filter.state !== undefined) {
    clauses.push(`state = ?${params.length + 1}`);
    params.push(filter.state);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  return handle.db
    .query<HubTargetRow, string[]>(
      `SELECT * FROM hub_target ${where} ORDER BY item_id ASC, client_id ASC, profile_id ASC`,
    )
    .all(...params)
    .map(mapTargetRow);
}

export function deleteHubTarget(handle: OcxDbHandle, key: HubTargetKey): boolean {
  const profileId = key.profileId ?? DEFAULT_PROFILE_ID;
  return withWriteTransaction(handle, db => {
    const result = db
      .query("DELETE FROM hub_target WHERE item_id = ?1 AND client_id = ?2 AND profile_id = ?3")
      .run(key.itemId, key.clientId, profileId);
    return result.changes > 0;
  });
}

export function createHubItemWithSecrets(
  handle: OcxDbHandle,
  homeDir: string,
  input: CreateHubItemWithSecretsInput,
): HubItemWithSecretsResult {
  const secretKeys = input.secrets ? Object.keys(input.secrets) : [];
  if (input.secrets && secretKeys.length > 0) {
    assertNoPlaintextSecretLeak([input.kind, input.name, input.description ?? null], input.secrets, canonicalHubJson);
  }
  // SECURITY: Hold cross-process secret lock from secret-file write through ocx.db commit so GC cannot reap in-flight refs.
  return withHubSecretsLock(homeDir, () => {
    const mintedRefs = secretKeys.length > 0
      ? putHubSecretsUnlocked(homeDir, input.secrets!, { nowUnixMs: input.nowUnixMs })
      : {};
    let spec: unknown;
    try {
      spec = input.buildSpec(mintedRefs);
      if (input.secrets && secretKeys.length > 0) {
        assertNoPlaintextSecretLeak([spec], input.secrets, canonicalHubJson);
      }
    } catch (error) {
      deleteHubSecretsUnlocked(homeDir, Object.values(mintedRefs));
      throw error;
    }
    input.onBeforeDbWrite?.(mintedRefs);
    const item = createHubItem(handle, {
      id: input.id,
      kind: input.kind,
      name: input.name,
      description: input.description,
      enabled: input.enabled,
      spec,
      secretRefs: Object.values(mintedRefs),
      nowUnixMs: input.nowUnixMs,
      engine: input.engine,
    });
    return { item, mintedRefs };
  });
}

export function updateHubItemWithSecrets(
  handle: OcxDbHandle,
  homeDir: string,
  id: string,
  patch: UpdateHubItemWithSecretsInput,
): UpdateHubItemWithSecretsResult {
  const secretKeys = patch.secrets ? Object.keys(patch.secrets) : [];
  if (secretKeys.length > 0 && !patch.buildSpec) {
    throw new HubStoreValidationError("updateHubItemWithSecrets requires buildSpec when secrets are provided");
  }
  if (patch.secrets && secretKeys.length > 0) {
    assertNoPlaintextSecretLeak([patch.description ?? null], patch.secrets, canonicalHubJson);
  }
  return withHubSecretsLock(homeDir, () => {
    const existing = getHubItem(handle, id);
    if (!existing) throw new HubStoreValidationError(`hub_item ${id} does not exist`);
    if (patch.keepSecretRefs !== undefined) {
      const owned = new Set<string>(existing.secretRefs);
      for (const ref of patch.keepSecretRefs) {
        if (!owned.has(ref)) {
          throw new HubStoreValidationError(`keepSecretRefs contains ref ${ref} not owned by hub_item ${id}`);
        }
      }
    }
    const mintedRefs = secretKeys.length > 0
      ? putHubSecretsUnlocked(homeDir, patch.secrets!, { nowUnixMs: patch.nowUnixMs })
      : {};
    let spec: unknown;
    try {
      spec = patch.buildSpec ? patch.buildSpec(mintedRefs) : undefined;
      if (patch.secrets && secretKeys.length > 0 && spec !== undefined) {
        assertNoPlaintextSecretLeak([spec], patch.secrets, canonicalHubJson);
      }
    } catch (error) {
      deleteHubSecretsUnlocked(homeDir, Object.values(mintedRefs));
      throw error;
    }
    patch.onBeforeDbWrite?.(mintedRefs);
    const nextRefs = secretKeys.length > 0 || patch.keepSecretRefs !== undefined
      ? [...(patch.keepSecretRefs ?? []), ...Object.values(mintedRefs)]
      : undefined;
    const updated = updateHubItem(handle, id, {
      description: patch.description,
      enabled: patch.enabled,
      spec,
      secretRefs: nextRefs,
      nowUnixMs: patch.nowUnixMs,
      engine: patch.engine,
    });
    // SECURITY: Remove superseded secrets ONLY AFTER ocx.db commits the new refs.
    patch.onBeforeSecretDelete?.(updated.orphanedSecretRefs);
    return { item: updated.item, mintedRefs, deletedSecretRefs: deleteHubSecretsUnlocked(homeDir, updated.orphanedSecretRefs) };
  });
}

export function deleteHubItemWithSecrets(
  handle: OcxDbHandle,
  homeDir: string,
  id: string,
  options: { readonly onBeforeSecretDelete?: (orphanedRefs: readonly HubSecretRef[]) => void } = {},
): DeleteHubItemWithSecretsResult {
  // SECURITY: Delete from ocx.db FIRST under the shared lock; secret cleanup runs only after DB commit succeeds.
  return withHubSecretsLock(homeDir, () => {
    const outcome = deleteHubItem(handle, id);
    if (!outcome.deleted) return { deleted: false, deletedSecretRefs: [] };
    options.onBeforeSecretDelete?.(outcome.orphanedSecretRefs);
    return { deleted: true, deletedSecretRefs: deleteHubSecretsUnlocked(homeDir, outcome.orphanedSecretRefs) };
  });
}

export function gcOrphanHubSecretsForDb(handle: OcxDbHandle, homeDir: string): HubSecretGcResult {
  return withHubSecretsLock(homeDir, () => gcOrphanHubSecretsUnlocked(homeDir, collectReferencedSecretRefs(handle)));
}
