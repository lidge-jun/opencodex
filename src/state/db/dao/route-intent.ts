import {
  DEFAULT_COMPANION_SETTINGS,
  applyCompanionSettingsPatch,
  type CompanionSettings,
} from "../../../companion/settings";
import type { RouteIntentReceipt } from "../../../integrations/route-intent-contract";
import {
  ROUTE_CLIENT_IDS,
  isRouteClientId,
  parseHomeRouteIntentDocument,
  parseRouteClientIntent,
  type RouteClientId,
  type RouteIntentState,
} from "../../../link/route-intent";
import { parseRouteIntentState } from "../../../routing/route-intent-state";
import { withWriteTransaction, type OcxDbEngine, type OcxDbHandle } from "../connection";
import {
  deleteStateDocOnDb,
  extractExtraFields,
  isHex64,
  isPlainObject,
  normalizeNonNegativeInt,
  normalizeTimestampMs,
  nullProtoRecord,
  readStateDoc,
  sanitizeJsonValue,
  upsertStateDocOnDb,
} from "./doc-codec";

export const COMPANION_SETTINGS_STORE_ID = "companion-settings";
export const ROUTE_INTENT_STORE_ID = "route-intent";

const COMPANION_DOC_KEY = "settings";
const ROUTE_POLICY_DOC_KEY = "policy";
const ROUTE_LOCAL_OFF_DOC_KEY = "local-off";
const ROUTE_UNAPPLIED_DOC_KEY = "unapplied";
const ROUTE_RECEIPT_DOC_KEY = "receipt";
const ROUTE_INITIAL_PREFIX = "initial:";

const COMPANION_KNOWN_KEYS: ReadonlySet<string> = new Set(Object.keys(DEFAULT_COMPANION_SETTINGS));
const ROUTE_INTENT_TOP_KEYS: ReadonlySet<string> = new Set(["version", "defaults", "devices", "revisions"]);
const LOCAL_OFF_KEYS: ReadonlySet<string> = new Set(["version", "clients"]);
const UNAPPLIED_KEYS: ReadonlySet<string> = new Set(["version", "linkId", "connectedAt"]);
const INITIAL_TOP_KEYS: ReadonlySet<string> = new Set(["version", "linkId", "clients"]);
const RECEIPT_TOP_KEYS: ReadonlySet<string> = new Set([
  "version",
  "document",
  "clients",
  "sources",
  "selectedClients",
  "outcomes",
  "appliedAt",
  "appliedRouteIntentDigest",
  "linkId",
  "models",
]);
const LINK_ID_RE = /^lnk_[0-9a-f]{16}$/;
const VALID_RECEIPT_SOURCES: ReadonlySet<string> = new Set(["builtin", "default", "device", "native", "local"]);
const VALID_RECEIPT_OUTCOMES: ReadonlySet<string> = new Set(["current", "stale", "not_installed", "conflict", "failed"]);

export interface RouteIntentDaoWriteOptions {
  readonly nowMs?: number;
  readonly engine?: OcxDbEngine;
}

export interface StoredCompanionSettingsDoc {
  readonly settings: CompanionSettings;
  readonly extraFields?: Record<string, unknown>;
}

export interface StoredRouteIntentDoc {
  readonly state: RouteIntentState;
  readonly extraFields?: Record<string, unknown>;
}

export interface StoredLocalRouteIntentOffDoc {
  readonly version: 1;
  readonly clients: RouteClientId[];
  readonly extraFields?: Record<string, unknown>;
}

export interface StoredRouteIntentUnappliedDoc {
  readonly version: 1;
  readonly linkId: string;
  readonly connectedAt: string;
  readonly extraFields?: Record<string, unknown>;
}

export interface StoredRouteIntentReceiptDoc {
  readonly receipt: RouteIntentReceipt;
  readonly extraFields?: Record<string, unknown>;
}

export type InitialRouteIntentSelection = Partial<Record<RouteClientId, { enabled: boolean; revision: number }>>;

export interface StoredInitialRouteIntentDoc {
  readonly version: 1;
  readonly linkId: string;
  readonly clients: InitialRouteIntentSelection;
  readonly extraFields?: Record<string, unknown>;
}

function pickKnownObject(
  raw: Readonly<Record<string, unknown>>,
  knownKeys: ReadonlySet<string>,
): Record<string, unknown> {
  const known = nullProtoRecord<unknown>();
  for (const key of knownKeys) {
    if (Object.hasOwn(raw, key) && raw[key] !== undefined) {
      known[key] = sanitizeJsonValue(raw[key]);
    }
  }
  return known;
}

function sanitizeOptionalExtra(extra?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!extra) return undefined;
  const sanitized = sanitizeJsonValue(extra) as Record<string, unknown>;
  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

export function saveCompanionSettingsDoc(
  handle: OcxDbHandle,
  settings: CompanionSettings,
  options: RouteIntentDaoWriteOptions & { readonly extraFields?: Record<string, unknown> } = {},
): StoredCompanionSettingsDoc {
  const validated = applyCompanionSettingsPatch(DEFAULT_COMPANION_SETTINGS, settings);
  if ("error" in validated) throw new Error(`invalid companion settings: ${validated.error}`);
  const extraFields = sanitizeOptionalExtra(options.extraFields);
  const stored: StoredCompanionSettingsDoc = {
    settings: validated,
    ...(extraFields ? { extraFields } : {}),
  };
  const nowMs = normalizeTimestampMs(options.nowMs ?? Date.now(), "nowMs");
  withWriteTransaction(handle, db => {
    upsertStateDocOnDb(db, {
      storeId: COMPANION_SETTINGS_STORE_ID,
      docKey: COMPANION_DOC_KEY,
      payload: stored,
      updatedAtMs: nowMs,
      engine: options.engine ?? "ts",
    });
  });
  return stored;
}

export function loadCompanionSettingsDoc(handle: OcxDbHandle): StoredCompanionSettingsDoc | null {
  return readStateDoc<StoredCompanionSettingsDoc>(handle, COMPANION_SETTINGS_STORE_ID, COMPANION_DOC_KEY)?.payload ?? null;
}

export function importLegacyCompanionSettingsJson(
  handle: OcxDbHandle,
  rawJson: string,
  options: RouteIntentDaoWriteOptions = {},
): StoredCompanionSettingsDoc {
  const parsed: unknown = JSON.parse(rawJson);
  if (!isPlainObject(parsed)) throw new Error("companion settings JSON must be an object");
  const knownPatch = pickKnownObject(parsed, COMPANION_KNOWN_KEYS);
  const validated = applyCompanionSettingsPatch(DEFAULT_COMPANION_SETTINGS, knownPatch);
  if ("error" in validated) throw new Error(`invalid companion settings: ${validated.error}`);
  const extraFields = extractExtraFields(parsed, COMPANION_KNOWN_KEYS);
  return saveCompanionSettingsDoc(handle, validated, { ...options, extraFields });
}

export function serializeCompanionSettingsForLegacyMirror(doc: StoredCompanionSettingsDoc): string {
  const validated = applyCompanionSettingsPatch(DEFAULT_COMPANION_SETTINGS, doc.settings);
  if ("error" in validated) throw new Error(`invalid companion settings: ${validated.error}`);
  const strictOut = nullProtoRecord<unknown>();
  for (const key of COMPANION_KNOWN_KEYS) {
    strictOut[key] = validated[key as keyof CompanionSettings];
  }
  return `${JSON.stringify(strictOut, null, 2)}\n`;
}

export function saveRouteIntentDoc(
  handle: OcxDbHandle,
  state: RouteIntentState,
  options: RouteIntentDaoWriteOptions & { readonly extraFields?: Record<string, unknown> } = {},
): StoredRouteIntentDoc {
  const validated = parseRouteIntentState(state);
  const extraFields = sanitizeOptionalExtra(options.extraFields);
  const stored: StoredRouteIntentDoc = {
    state: validated,
    ...(extraFields ? { extraFields } : {}),
  };
  const nowMs = normalizeTimestampMs(options.nowMs ?? Date.now(), "nowMs");
  withWriteTransaction(handle, db => {
    upsertStateDocOnDb(db, {
      storeId: ROUTE_INTENT_STORE_ID,
      docKey: ROUTE_POLICY_DOC_KEY,
      payload: stored,
      updatedAtMs: nowMs,
      engine: options.engine ?? "ts",
    });
  });
  return stored;
}

export function loadRouteIntentDoc(handle: OcxDbHandle): StoredRouteIntentDoc | null {
  return readStateDoc<StoredRouteIntentDoc>(handle, ROUTE_INTENT_STORE_ID, ROUTE_POLICY_DOC_KEY)?.payload ?? null;
}

export function importLegacyRouteIntentJson(
  handle: OcxDbHandle,
  rawJson: string,
  options: RouteIntentDaoWriteOptions = {},
): StoredRouteIntentDoc {
  const parsed: unknown = JSON.parse(rawJson);
  if (!isPlainObject(parsed)) throw new Error("route-intent JSON must be an object");
  const known = pickKnownObject(parsed, ROUTE_INTENT_TOP_KEYS);
  const state = parseRouteIntentState(known);
  const extraFields = extractExtraFields(parsed, ROUTE_INTENT_TOP_KEYS);
  return saveRouteIntentDoc(handle, state, { ...options, extraFields });
}

export function serializeRouteIntentForLegacyMirror(doc: StoredRouteIntentDoc): string {
  const strictState = parseRouteIntentState(doc.state);
  const out: RouteIntentState = {
    version: 1,
    defaults: strictState.defaults,
    devices: strictState.devices,
    ...(strictState.revisions !== undefined ? { revisions: strictState.revisions } : {}),
  };
  return `${JSON.stringify(out, null, 2)}\n`;
}

export function saveLocalRouteIntentOffDoc(
  handle: OcxDbHandle,
  clients: readonly RouteClientId[],
  options: RouteIntentDaoWriteOptions & { readonly extraFields?: Record<string, unknown> } = {},
): StoredLocalRouteIntentOffDoc {
  const unique = [...new Set(clients)].filter(id => ROUTE_CLIENT_IDS.includes(id)).sort();
  if (unique.length !== new Set(clients).size) throw new RangeError("invalid local route intent opt-out client");
  const extraFields = sanitizeOptionalExtra(options.extraFields);
  const stored: StoredLocalRouteIntentOffDoc = {
    version: 1,
    clients: unique,
    ...(extraFields ? { extraFields } : {}),
  };
  const nowMs = normalizeTimestampMs(options.nowMs ?? Date.now(), "nowMs");
  withWriteTransaction(handle, db => {
    upsertStateDocOnDb(db, {
      storeId: ROUTE_INTENT_STORE_ID,
      docKey: ROUTE_LOCAL_OFF_DOC_KEY,
      payload: stored,
      updatedAtMs: nowMs,
      engine: options.engine ?? "ts",
    });
  });
  return stored;
}

export function loadLocalRouteIntentOffDoc(handle: OcxDbHandle): StoredLocalRouteIntentOffDoc | null {
  return readStateDoc<StoredLocalRouteIntentOffDoc>(handle, ROUTE_INTENT_STORE_ID, ROUTE_LOCAL_OFF_DOC_KEY)?.payload ?? null;
}

export function importLegacyLocalRouteIntentOffJson(
  handle: OcxDbHandle,
  rawJson: string,
  options: RouteIntentDaoWriteOptions = {},
): StoredLocalRouteIntentOffDoc {
  const parsed: unknown = JSON.parse(rawJson);
  if (!isPlainObject(parsed) || parsed.version !== 1 || !Array.isArray(parsed.clients)) {
    throw new Error("invalid local-off route intent JSON");
  }
  const clients: RouteClientId[] = [];
  for (const id of parsed.clients) {
    if (!isRouteClientId(id)) throw new Error("unknown client in local-off route intent JSON");
    clients.push(id);
  }
  const extraFields = extractExtraFields(parsed, LOCAL_OFF_KEYS);
  return saveLocalRouteIntentOffDoc(handle, clients, { ...options, extraFields });
}

export function serializeLocalRouteIntentOffForLegacyMirror(doc: StoredLocalRouteIntentOffDoc): string {
  return JSON.stringify({ version: 1, clients: [...new Set(doc.clients)].sort() });
}

export function saveRouteIntentUnappliedProofDoc(
  handle: OcxDbHandle,
  linkId: string,
  connectedAt: string,
  options: RouteIntentDaoWriteOptions & { readonly extraFields?: Record<string, unknown> } = {},
): StoredRouteIntentUnappliedDoc {
  if (!LINK_ID_RE.test(linkId) || !Number.isFinite(Date.parse(connectedAt))) {
    throw new RangeError("invalid route intent unapplied proof");
  }
  const extraFields = sanitizeOptionalExtra(options.extraFields);
  const stored: StoredRouteIntentUnappliedDoc = {
    version: 1,
    linkId,
    connectedAt,
    ...(extraFields ? { extraFields } : {}),
  };
  const nowMs = normalizeTimestampMs(options.nowMs ?? Date.now(), "nowMs");
  withWriteTransaction(handle, db => {
    upsertStateDocOnDb(db, {
      storeId: ROUTE_INTENT_STORE_ID,
      docKey: ROUTE_UNAPPLIED_DOC_KEY,
      payload: stored,
      updatedAtMs: nowMs,
      engine: options.engine ?? "ts",
    });
  });
  return stored;
}

export function loadRouteIntentUnappliedProofDoc(handle: OcxDbHandle): StoredRouteIntentUnappliedDoc | null {
  return readStateDoc<StoredRouteIntentUnappliedDoc>(handle, ROUTE_INTENT_STORE_ID, ROUTE_UNAPPLIED_DOC_KEY)?.payload ?? null;
}

export function importLegacyRouteIntentUnappliedProofJson(
  handle: OcxDbHandle,
  rawJson: string,
  options: RouteIntentDaoWriteOptions = {},
): StoredRouteIntentUnappliedDoc {
  const parsed: unknown = JSON.parse(rawJson);
  if (!isPlainObject(parsed) || parsed.version !== 1 || typeof parsed.linkId !== "string" || typeof parsed.connectedAt !== "string") {
    throw new Error("invalid route intent unapplied proof JSON");
  }
  const extraFields = extractExtraFields(parsed, UNAPPLIED_KEYS);
  return saveRouteIntentUnappliedProofDoc(handle, parsed.linkId, parsed.connectedAt, { ...options, extraFields });
}

export function serializeRouteIntentUnappliedProofForLegacyMirror(doc: StoredRouteIntentUnappliedDoc): string {
  return JSON.stringify({ version: 1, linkId: doc.linkId, connectedAt: doc.connectedAt });
}

export function clearRouteIntentUnappliedProofDoc(handle: OcxDbHandle): number {
  return withWriteTransaction(handle, db => deleteStateDocOnDb(db, ROUTE_INTENT_STORE_ID, ROUTE_UNAPPLIED_DOC_KEY));
}

function validateReceiptOutcomes(outcomes: unknown): RouteIntentReceipt["outcomes"] {
  if (!Array.isArray(outcomes) || outcomes.length !== ROUTE_CLIENT_IDS.length) {
    throw new Error("invalid route intent receipt outcomes");
  }
  const seen = new Set<string>();
  for (const row of outcomes) {
    if (!isPlainObject(row) || !isRouteClientId(row.client) || seen.has(row.client)) {
      throw new Error("invalid route intent receipt outcome client");
    }
    if (typeof row.outcome !== "string" || !VALID_RECEIPT_OUTCOMES.has(row.outcome)) {
      throw new Error("invalid route intent receipt outcome value");
    }
    seen.add(row.client);
  }
  return outcomes as RouteIntentReceipt["outcomes"];
}

function validateReceiptModels(models: unknown): RouteIntentReceipt["models"] {
  if (models === undefined) return undefined;
  if (!Array.isArray(models)) throw new Error("invalid route intent receipt models");
  for (const row of models) {
    if (
      !isPlainObject(row)
      || typeof row.namespaced !== "string"
      || typeof row.provider !== "string"
      || typeof row.id !== "string"
    ) {
      throw new Error("invalid route intent receipt model entry");
    }
  }
  return models as RouteIntentReceipt["models"];
}

function stripReceiptToStrictLegacy(raw: RouteIntentReceipt): RouteIntentReceipt {
  if (!isPlainObject(raw) || raw.version !== 1) throw new Error("invalid route intent receipt");
  const document = parseHomeRouteIntentDocument(raw.document, { allowNative: true });
  if (!document) throw new Error("invalid route intent receipt document");
  if (!isPlainObject(raw.clients) || !isPlainObject(raw.sources)) {
    throw new Error("invalid route intent receipt clients or sources");
  }
  const clients = {} as RouteIntentReceipt["clients"];
  const sources = {} as RouteIntentReceipt["sources"];
  for (const id of ROUTE_CLIENT_IDS) {
    const parsedClient = parseRouteClientIntent(raw.clients[id], id);
    const source = raw.sources[id];
    if (!parsedClient || typeof source !== "string" || !VALID_RECEIPT_SOURCES.has(source)) {
      throw new Error(`invalid route intent receipt client or source: ${id}`);
    }
    clients[id] = parsedClient;
    sources[id] = source as RouteIntentReceipt["sources"][RouteClientId];
  }
  const selectedClients = ROUTE_CLIENT_IDS.filter(id => clients[id].enabled);
  if (
    !Array.isArray(raw.selectedClients)
    || new Set(raw.selectedClients).size !== raw.selectedClients.length
    || raw.selectedClients.some(id => !isRouteClientId(id))
    || ROUTE_CLIENT_IDS.some(id => raw.selectedClients.includes(id) !== clients[id].enabled)
  ) {
    throw new Error("invalid route intent receipt selectedClients");
  }
  if (typeof raw.appliedAt !== "string" || !Number.isFinite(Date.parse(raw.appliedAt))) {
    throw new Error("invalid route intent receipt appliedAt");
  }
  if (raw.appliedRouteIntentDigest !== null && !isHex64(raw.appliedRouteIntentDigest)) {
    throw new Error("invalid route intent receipt appliedRouteIntentDigest");
  }
  if (raw.linkId !== undefined && (typeof raw.linkId !== "string" || !LINK_ID_RE.test(raw.linkId))) {
    throw new Error("invalid route intent receipt linkId");
  }
  const outcomes = validateReceiptOutcomes(raw.outcomes);
  const models = validateReceiptModels(raw.models);
  return {
    version: 1,
    document,
    clients,
    sources,
    selectedClients,
    outcomes,
    appliedAt: raw.appliedAt,
    appliedRouteIntentDigest: raw.appliedRouteIntentDigest,
    ...(raw.linkId !== undefined ? { linkId: raw.linkId } : {}),
    ...(models !== undefined ? { models } : {}),
  };
}

export function saveRouteIntentReceiptDoc(
  handle: OcxDbHandle,
  receipt: RouteIntentReceipt,
  options: RouteIntentDaoWriteOptions & { readonly extraFields?: Record<string, unknown> } = {},
): StoredRouteIntentReceiptDoc {
  const strict = stripReceiptToStrictLegacy(receipt);
  const extraFields = sanitizeOptionalExtra(options.extraFields);
  const stored: StoredRouteIntentReceiptDoc = {
    receipt: strict,
    ...(extraFields ? { extraFields } : {}),
  };
  const nowMs = normalizeTimestampMs(options.nowMs ?? Date.now(), "nowMs");
  withWriteTransaction(handle, db => {
    upsertStateDocOnDb(db, {
      storeId: ROUTE_INTENT_STORE_ID,
      docKey: ROUTE_RECEIPT_DOC_KEY,
      payload: stored,
      updatedAtMs: nowMs,
      engine: options.engine ?? "ts",
    });
  });
  return stored;
}

export function loadRouteIntentReceiptDoc(handle: OcxDbHandle): StoredRouteIntentReceiptDoc | null {
  return readStateDoc<StoredRouteIntentReceiptDoc>(handle, ROUTE_INTENT_STORE_ID, ROUTE_RECEIPT_DOC_KEY)?.payload ?? null;
}

export function importLegacyRouteIntentReceiptJson(
  handle: OcxDbHandle,
  rawJson: string,
  options: RouteIntentDaoWriteOptions = {},
): StoredRouteIntentReceiptDoc {
  const parsed: unknown = JSON.parse(rawJson);
  if (!isPlainObject(parsed) || parsed.version !== 1) throw new Error("invalid route intent receipt JSON");
  const extraFields = extractExtraFields(parsed, RECEIPT_TOP_KEYS);
  const known = pickKnownObject(parsed, RECEIPT_TOP_KEYS) as unknown as RouteIntentReceipt;
  return saveRouteIntentReceiptDoc(handle, known, { ...options, extraFields });
}

export function serializeRouteIntentReceiptForLegacyMirror(doc: StoredRouteIntentReceiptDoc): string {
  return JSON.stringify(stripReceiptToStrictLegacy(doc.receipt));
}

export function saveInitialRouteIntentDoc(
  handle: OcxDbHandle,
  linkId: string,
  clients: InitialRouteIntentSelection,
  options: RouteIntentDaoWriteOptions & { readonly extraFields?: Record<string, unknown> } = {},
): StoredInitialRouteIntentDoc {
  if (!LINK_ID_RE.test(linkId)) throw new RangeError("invalid initial route intent linkId");
  const strictClients: InitialRouteIntentSelection = {};
  for (const [id, entry] of Object.entries(clients)) {
    if (!isRouteClientId(id) || !entry || typeof entry.enabled !== "boolean") {
      throw new RangeError("invalid initial route intent client entry");
    }
    strictClients[id] = {
      enabled: entry.enabled,
      revision: normalizeNonNegativeInt(entry.revision, `initial.${id}.revision`),
    };
  }
  const extraFields = sanitizeOptionalExtra(options.extraFields);
  const stored: StoredInitialRouteIntentDoc = {
    version: 1,
    linkId,
    clients: strictClients,
    ...(extraFields ? { extraFields } : {}),
  };
  const nowMs = normalizeTimestampMs(options.nowMs ?? Date.now(), "nowMs");
  withWriteTransaction(handle, db => {
    upsertStateDocOnDb(db, {
      storeId: ROUTE_INTENT_STORE_ID,
      docKey: `${ROUTE_INITIAL_PREFIX}${linkId}`,
      payload: stored,
      updatedAtMs: nowMs,
      engine: options.engine ?? "ts",
    });
  });
  return stored;
}

export function loadInitialRouteIntentDoc(
  handle: OcxDbHandle,
  linkId: string,
): StoredInitialRouteIntentDoc | null {
  if (!LINK_ID_RE.test(linkId)) return null;
  return readStateDoc<StoredInitialRouteIntentDoc>(handle, ROUTE_INTENT_STORE_ID, `${ROUTE_INITIAL_PREFIX}${linkId}`)?.payload ?? null;
}

export function importLegacyInitialRouteIntentJson(
  handle: OcxDbHandle,
  rawJson: string,
  options: RouteIntentDaoWriteOptions = {},
): StoredInitialRouteIntentDoc {
  const parsed: unknown = JSON.parse(rawJson);
  if (!isPlainObject(parsed) || parsed.version !== 1 || typeof parsed.linkId !== "string" || !isPlainObject(parsed.clients)) {
    throw new Error("invalid initial route intent JSON");
  }
  const clients: InitialRouteIntentSelection = {};
  for (const [id, value] of Object.entries(parsed.clients)) {
    if (!isRouteClientId(id) || !isPlainObject(value) || typeof value.enabled !== "boolean" || typeof value.revision !== "number") {
      throw new Error("invalid initial route intent client");
    }
    clients[id] = { enabled: value.enabled, revision: normalizeNonNegativeInt(value.revision, "revision") };
  }
  const extraFields = extractExtraFields(parsed, INITIAL_TOP_KEYS);
  return saveInitialRouteIntentDoc(handle, parsed.linkId, clients, { ...options, extraFields });
}

export function serializeInitialRouteIntentForLegacyMirror(doc: StoredInitialRouteIntentDoc): string {
  const clients: InitialRouteIntentSelection = {};
  for (const [id, entry] of Object.entries(doc.clients)) {
    if (isRouteClientId(id) && entry) {
      clients[id] = { enabled: entry.enabled, revision: normalizeNonNegativeInt(entry.revision, "revision") };
    }
  }
  return JSON.stringify({ version: 1, linkId: doc.linkId, clients });
}
