import type { OcxDbHandle } from "../state/db/connection";
import type { HubImportCandidate } from "./client-discovery";
import { assertNoPlaintextSecretLeak } from "./secrets";
import {
  canonicalHubJson,
  createHubItemWithSecrets,
  getHubItemByKindAndName,
  updateHubItemWithSecrets,
} from "./store";
import {
  HubStoreValidationError,
  type HubItemKind,
  type HubItemRecord,
  type HubSecretRef,
} from "./types";

export type HubImportCollisionPolicy = "skip" | "overwrite" | "error";

export interface HubImportFieldDiff {
  readonly field: string;
  readonly existing: unknown;
  readonly incoming: unknown;
}

export interface HubImportPreviewEntry {
  readonly kind: HubItemKind;
  readonly name: string;
  readonly description: string | null;
  readonly sourceClient: string | null;
  readonly sourcePath: string | null;
  readonly status: "new" | "identical" | "collision";
  readonly collision: boolean;
  readonly existingItemId: string | null;
  readonly secretEnvKeys: readonly string[];
  readonly secretHeaderKeys: readonly string[];
  readonly redactedSpec: Record<string, unknown>;
  readonly existingRedactedSpec: Record<string, unknown> | null;
  readonly diff: readonly HubImportFieldDiff[];
}

export interface HubImportPreviewResult {
  readonly entries: readonly HubImportPreviewEntry[];
  readonly collisionCount: number;
  readonly newCount: number;
  readonly identicalCount: number;
}

export interface HubImportedItemSummary {
  readonly id: string;
  readonly kind: HubItemKind;
  readonly name: string;
  readonly description: string | null;
  readonly enabled: boolean;
  readonly revision: number;
  readonly secretEnvKeys: readonly string[];
  readonly secretHeaderKeys: readonly string[];
  readonly redactedSpec: Record<string, unknown>;
  readonly action: "imported" | "updated" | "skipped";
}

export interface HubClientImportResult {
  readonly dryRun: boolean;
  readonly imported: readonly HubImportedItemSummary[];
  readonly updated: readonly HubImportedItemSummary[];
  readonly skipped: readonly HubImportedItemSummary[];
  readonly collisions: readonly HubImportPreviewEntry[];
  readonly preview: HubImportPreviewResult;
}

export interface ImportClientHubOptions {
  readonly candidates: readonly HubImportCandidate[];
  readonly onCollision?: HubImportCollisionPolicy;
  readonly dryRun?: boolean;
  readonly enabled?: boolean;
  readonly nowUnixMs?: number;
  readonly engine?: "ts" | "rust";
}

export interface RedactedHubItemView {
  readonly id: string;
  readonly kind: HubItemKind;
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
  readonly spec: Record<string, unknown>;
}

const MCP_SECRET_MAP_KEYS = new Set(["env", "headers", "http_headers", "envSecretRefs", "headerSecretRefs"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sortedUniqueStrings(values: Iterable<string>): string[] {
  const set = new Set<string>();
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed.length > 0) set.add(trimmed);
  }
  return [...set].sort();
}

function secretKeyNamesFromSpec(spec: Record<string, unknown>, field: "env" | "headers"): string[] {
  const keys: string[] = [];
  const listKey = field === "env" ? "envKeys" : "headerKeys";
  const refKey = field === "env" ? "envSecretRefs" : "headerSecretRefs";
  if (Array.isArray(spec[listKey])) {
    for (const entry of spec[listKey] as unknown[]) {
      if (typeof entry === "string") keys.push(entry);
    }
  }
  if (isPlainObject(spec[refKey])) keys.push(...Object.keys(spec[refKey] as Record<string, unknown>));
  if (Array.isArray(spec[field])) {
    for (const entry of spec[field] as unknown[]) {
      if (typeof entry === "string") keys.push(entry);
    }
  } else if (isPlainObject(spec[field])) {
    keys.push(...Object.keys(spec[field] as Record<string, unknown>));
  }
  if (field === "headers" && isPlainObject(spec.http_headers)) {
    keys.push(...Object.keys(spec.http_headers as Record<string, unknown>));
  }
  return sortedUniqueStrings(keys);
}

export function redactHubSpecForDisplay(
  spec: Record<string, unknown>,
  extraEnvKeys: readonly string[] = [],
  extraHeaderKeys: readonly string[] = [],
): {
  readonly redactedSpec: Record<string, unknown>;
  readonly secretEnvKeys: readonly string[];
  readonly secretHeaderKeys: readonly string[];
} {
  const secretEnvKeys = sortedUniqueStrings([...secretKeyNamesFromSpec(spec, "env"), ...extraEnvKeys]);
  const secretHeaderKeys = sortedUniqueStrings([...secretKeyNamesFromSpec(spec, "headers"), ...extraHeaderKeys]);
  const redactedSpec: Record<string, unknown> = {};
  for (const key of Object.keys(spec).sort()) {
    if (MCP_SECRET_MAP_KEYS.has(key) || key === "envKeys" || key === "headerKeys") continue;
    redactedSpec[key] = spec[key];
  }
  if (secretEnvKeys.length > 0) redactedSpec.envKeys = secretEnvKeys;
  if (secretHeaderKeys.length > 0) redactedSpec.headerKeys = secretHeaderKeys;
  return { redactedSpec, secretEnvKeys, secretHeaderKeys };
}

export function redactHubItemForDisplay(item: HubItemRecord): RedactedHubItemView {
  let parsed: Record<string, unknown> = {};
  try {
    const raw = JSON.parse(item.specJson) as unknown;
    if (isPlainObject(raw)) parsed = raw;
  } catch {
    parsed = {};
  }
  const { redactedSpec, secretEnvKeys, secretHeaderKeys } = redactHubSpecForDisplay(parsed);
  return {
    id: item.id,
    kind: item.kind,
    name: item.name,
    description: item.description,
    enabled: item.enabled,
    revision: item.revision,
    contentSha256: item.contentSha256,
    createdAtMs: item.createdAtMs,
    updatedAtMs: item.updatedAtMs,
    updatedByEngine: item.updatedByEngine,
    secretEnvKeys,
    secretHeaderKeys,
    spec: redactedSpec,
  };
}

function diffRedactedSpecs(
  existing: Record<string, unknown>,
  incoming: Record<string, unknown>,
): HubImportFieldDiff[] {
  const keys = sortedUniqueStrings([...Object.keys(existing), ...Object.keys(incoming)]);
  const diffs: HubImportFieldDiff[] = [];
  for (const field of keys) {
    const left = existing[field];
    const right = incoming[field];
    if (canonicalHubJson(left ?? null) !== canonicalHubJson(right ?? null)) {
      diffs.push({ field, existing: left ?? null, incoming: right ?? null });
    }
  }
  return diffs;
}

function candidateSecretKeys(candidate: HubImportCandidate): { envKeys: string[]; headerKeys: string[] } {
  const envKeys = sortedUniqueStrings([
    ...(candidate.envKeys ?? []),
    ...Object.keys(candidate.envSecrets ?? {}),
  ]);
  const headerKeys = sortedUniqueStrings([
    ...(candidate.headerKeys ?? []),
    ...Object.keys(candidate.headerSecrets ?? {}),
  ]);
  return { envKeys, headerKeys };
}

export function previewClientHubImport(
  handle: OcxDbHandle | null,
  candidates: readonly HubImportCandidate[],
): HubImportPreviewResult {
  const entries: HubImportPreviewEntry[] = [];
  const seenBatch = new Map<string, Record<string, unknown>>();
  let collisionCount = 0;
  let newCount = 0;
  let identicalCount = 0;

  for (const candidate of candidates) {
    const kind = candidate.kind.trim();
    const name = candidate.name.trim();
    if (!kind || !name) {
      throw new HubStoreValidationError("import candidate requires non-empty kind and name");
    }
    const batchKey = `${kind}\0${name}`;
    const { envKeys, headerKeys } = candidateSecretKeys(candidate);
    const incoming = redactHubSpecForDisplay(candidate.spec, envKeys, headerKeys);
    const secrets = buildSecretsPayload(candidate);
    if (Object.keys(secrets).length > 0) {
      assertNoPlaintextSecretLeak(
        [kind, name, candidate.description ?? null, incoming.redactedSpec],
        secrets,
        canonicalHubJson,
      );
    }
    const existing = handle ? getHubItemByKindAndName(handle, kind, name) : null;
    const batchPrev = seenBatch.get(batchKey);
    if (!existing && !batchPrev) {
      seenBatch.set(batchKey, incoming.redactedSpec);
      newCount += 1;
      entries.push({
        kind,
        name,
        description: candidate.description ?? null,
        sourceClient: candidate.sourceClient ?? null,
        sourcePath: candidate.sourcePath ?? null,
        status: "new",
        collision: false,
        existingItemId: null,
        secretEnvKeys: incoming.secretEnvKeys,
        secretHeaderKeys: incoming.secretHeaderKeys,
        redactedSpec: incoming.redactedSpec,
        existingRedactedSpec: null,
        diff: [],
      });
      continue;
    }

    const existingSpec = existing ? redactHubItemForDisplay(existing).spec : batchPrev!;
    const diff = diffRedactedSpecs(existingSpec, incoming.redactedSpec);
    const status = diff.length === 0 ? "identical" : "collision";
    if (status === "collision") collisionCount += 1;
    else identicalCount += 1;

    entries.push({
      kind,
      name,
      description: candidate.description ?? null,
      sourceClient: candidate.sourceClient ?? null,
      sourcePath: candidate.sourcePath ?? null,
      status,
      collision: true,
      existingItemId: existing?.id ?? null,
      secretEnvKeys: incoming.secretEnvKeys,
      secretHeaderKeys: incoming.secretHeaderKeys,
      redactedSpec: incoming.redactedSpec,
      existingRedactedSpec: existingSpec,
      diff,
    });
  }

  return { entries, collisionCount, newCount, identicalCount };
}

function buildSecretsPayload(candidate: HubImportCandidate): Record<string, string> {
  const secrets: Record<string, string> = {};
  for (const [key, value] of Object.entries(candidate.envSecrets ?? {})) {
    if (value.length > 0) secrets[`env:${key}`] = value;
  }
  for (const [key, value] of Object.entries(candidate.headerSecrets ?? {})) {
    if (value.length > 0) secrets[`header:${key}`] = value;
  }
  return secrets;
}

function buildStoredSpec(
  candidate: HubImportCandidate,
  mintedRefs: Readonly<Record<string, HubSecretRef>>,
): Record<string, unknown> {
  const { envKeys, headerKeys } = candidateSecretKeys(candidate);
  const { redactedSpec } = redactHubSpecForDisplay(candidate.spec, envKeys, headerKeys);
  const stored: Record<string, unknown> = { ...redactedSpec };
  const envSecretRefs: Record<string, HubSecretRef> = {};
  const headerSecretRefs: Record<string, HubSecretRef> = {};
  for (const [label, ref] of Object.entries(mintedRefs)) {
    if (label.startsWith("env:")) envSecretRefs[label.slice(4)] = ref;
    else if (label.startsWith("header:")) headerSecretRefs[label.slice(7)] = ref;
  }
  if (Object.keys(envSecretRefs).length > 0) stored.envSecretRefs = envSecretRefs;
  if (Object.keys(headerSecretRefs).length > 0) stored.headerSecretRefs = headerSecretRefs;
  return stored;
}

function toSummary(item: HubItemRecord, action: "imported" | "updated" | "skipped"): HubImportedItemSummary {
  const view = redactHubItemForDisplay(item);
  return {
    id: view.id,
    kind: view.kind,
    name: view.name,
    description: view.description,
    enabled: view.enabled,
    revision: view.revision,
    secretEnvKeys: view.secretEnvKeys,
    secretHeaderKeys: view.secretHeaderKeys,
    redactedSpec: view.spec,
    action,
  };
}

export function importClientHubItems(
  handle: OcxDbHandle,
  homeDir: string,
  options: ImportClientHubOptions,
): HubClientImportResult {
  const policy: HubImportCollisionPolicy = options.onCollision ?? "skip";
  const dryRun = options.dryRun === true;
  const preview = previewClientHubImport(handle, options.candidates);
  const collisions = preview.entries.filter(entry => entry.collision);

  if (dryRun) {
    return { dryRun: true, imported: [], updated: [], skipped: [], collisions, preview };
  }
  if (policy === "error" && collisions.length > 0) {
    const names = collisions.map(entry => `${entry.kind}/${entry.name}`).join(", ");
    throw new HubStoreValidationError(`hub import refused due to name collision(s): ${names}`);
  }

  const imported: HubImportedItemSummary[] = [];
  const updated: HubImportedItemSummary[] = [];
  const skipped: HubImportedItemSummary[] = [];
  const enabled = options.enabled ?? false;

  for (let i = 0; i < options.candidates.length; i += 1) {
    const candidate = options.candidates[i]!;
    const entry = preview.entries[i]!;
    const existing = getHubItemByKindAndName(handle, entry.kind, entry.name);
    const secrets = buildSecretsPayload(candidate);

    if (existing) {
      if (policy === "skip") {
        skipped.push(toSummary(existing, "skipped"));
        continue;
      }
      const outcome = updateHubItemWithSecrets(handle, homeDir, existing.id, {
        description: candidate.description !== undefined ? candidate.description : existing.description,
        secrets,
        keepSecretRefs: [],
        buildSpec: mintedRefs => buildStoredSpec(candidate, mintedRefs),
        nowUnixMs: options.nowUnixMs,
        engine: options.engine,
      });
      updated.push(toSummary(outcome.item, "updated"));
      continue;
    }

    const created = createHubItemWithSecrets(handle, homeDir, {
      kind: entry.kind,
      name: entry.name,
      description: candidate.description ?? null,
      enabled,
      secrets,
      buildSpec: mintedRefs => buildStoredSpec(candidate, mintedRefs),
      nowUnixMs: options.nowUnixMs,
      engine: options.engine,
    });
    imported.push(toSummary(created.item, "imported"));
  }

  return { dryRun: false, imported, updated, skipped, collisions, preview };
}
