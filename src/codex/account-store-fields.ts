import { extensions, isFields, type CredentialDocument, type Fields, type OwnedFields } from "../local-credentials/store-document";
import type { CodexAccountCredentials, CodexAccountCredentialRecord, SameBearer401State } from "../types/accounts";

const tokenFields = {
  accessToken: true, refreshToken: true, expiresAt: true, chatgptAccountId: true,
  sourceAuthPath: true, sourceSubject: true,
} satisfies OwnedFields<CodexAccountCredentials>;

const recordFields = {
  credential: true, generation: true, refreshGrantFingerprint: true, quotaHistoryIdentity: true,
  accessTokenGeneration: true, deletedAt: true, replacedAt: true, lastCodexValidatedAt: true,
  lastCodexValidationStatus: true, lastCodexValidationError: true, codexValidationPending: true,
  lastCodexValidationTerminal: true, codexValidation: true, lastCodexValidationCode: true,
  refreshGrantFailedFingerprint: true, refreshGrantFailedCode: true, refreshGrantFailedAt: true,
  sameBearer401State: true,
} satisfies OwnedFields<CodexAccountCredentialRecord>;

const bearerFields = {
  bearerFingerprint: true, count: true, rounds: true, rejected: true, activeClaim: true,
} satisfies OwnedFields<SameBearer401State>;
const claimFields = {
  claimId: true, ownerPid: true, processStartTimeMs: true, leasePath: true, claimedAtMs: true, accepted: true,
} satisfies OwnedFields<NonNullable<SameBearer401State["activeClaim"]>>;

type Store = Record<string, CodexAccountCredentialRecord>;

// Keep the extensions out of the working records. A same-grant alias can
// borrow a token from another account but never borrows its private fields.
function owned<T extends object>(value: T, fields: OwnedFields<T>): T {
  return Object.fromEntries(Object.entries(value).filter(([key]) => Object.hasOwn(fields, key))) as T;
}

interface DiskFields {
  document: CredentialDocument;
  rows: Map<string, { accountId: string; record: Fields; token: Fields } | null>;
}

// Keep the exact store identity used for applying and acknowledging pending mutations.
const snapshots = new WeakMap<Store, DiskFields>();

export function normalizePoolStore(
  document: CredentialDocument,
  normalize: (value: unknown) => CodexAccountCredentialRecord | undefined,
  writable: boolean,
): Store {
  const store: Store = Object.create(null);
  const rows: DiskFields["rows"] = new Map();
  for (const [id, value] of Object.entries(document.raw)) {
    const record = normalize(value);
    if (!record) continue;
    const current = owned(record, recordFields);
    if (record.credential) current.credential = owned(record.credential, tokenFields);
    const state = record.sameBearer401State;
    if (isFields(state)) {
      current.sameBearer401State = owned(state, bearerFields);
      if (isFields(state.activeClaim)) current.sameBearer401State.activeClaim = owned(state.activeClaim, claimFields);
    }
    store[id] = current;
    if (writable && record.deletedAt === undefined && record.credential) {
      rows.set(id, {
        accountId: record.credential.chatgptAccountId,
        record: extensions(record, recordFields),
        token: extensions(record.credential, tokenFields),
      });
    } else if (writable) {
      // A new login at a retired id must never inherit old extensions.
      rows.set(id, null);
    }
  }
  if (writable) snapshots.set(store, { document, rows });
  return store;
}

/** Even an unreadable credential may have a generation held by an older writer. */
export function nextDeletedGeneration(store: Store, id: string): number {
  const raw = snapshots.get(store)?.document.raw;
  const row = raw && Object.hasOwn(raw, id) ? raw[id] : undefined;
  const previous = store[id]?.generation ?? (isFields(row) ? row.generation : undefined);
  const next = typeof previous === "number" && previous >= 0 ? previous + 1 : 1;
  if (!Number.isSafeInteger(next)) throw new Error("Invalid Codex account generation");
  return next;
}

export function poolPublication(store: Store) {
  const snapshot = snapshots.get(store);
  if (!snapshot) throw new Error("Codex credential write requires a writable snapshot");
  const { document, rows } = snapshot;
  // The root is both the account collection and the map of any future sections.
  const disk: Fields = Object.assign(Object.create(null), document.raw);
  for (const [id, record] of Object.entries(store)) {
    if (record.deletedAt !== undefined) {
      // Explicit logout creates a bare tombstone. Leave pre-existing
      // tombstones untouched when publishing a different account.
      const original = document.raw[id];
      if (!isFields(original) || original.deletedAt !== record.deletedAt || original.generation !== record.generation) {
        disk[id] = record;
      }
      continue;
    }
    if (!rows.has(id) && Object.hasOwn(disk, id)) throw new Error("Unrecognized Codex credential already occupies this account");
    const original = rows.get(id);
    const prior = original?.accountId === record.credential?.chatgptAccountId ? original : undefined;
    const row: Fields = {
      ...prior?.record, ...record,
      ...(record.credential ? { credential: { ...prior?.token, ...record.credential } } : {}),
    };
    // Claims can be shared by aliases, but their extensions belong to one
    // disk row and expire with that exact bearer or claim.
    const raw = document.raw[id];
    const previous = prior && isFields(raw) ? raw.sameBearer401State : undefined;
    const state = record.sameBearer401State;
    if (state && isFields(previous) && previous.bearerFingerprint === state.bearerFingerprint) {
      const next: Fields = { ...extensions(previous, bearerFields), ...state };
      if (state.activeClaim && isFields(previous.activeClaim) && previous.activeClaim.claimId === state.activeClaim.claimId) {
        next.activeClaim = { ...extensions(previous.activeClaim, claimFields), ...state.activeClaim };
      }
      row.sameBearer401State = next;
    }
    disk[id] = row;
  }
  return { disk, validateBeforeRename: document.validateBeforeRename };
}
