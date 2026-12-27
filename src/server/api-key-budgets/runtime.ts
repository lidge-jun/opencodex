/**
 * API-key budget runtime: records consumption, reports budget status, and turns exhausted
 * budgets into scope exclusions.
 *
 * The store is opened lazily. A process whose config carries no budget, and whose home never had
 * one, opens nothing: recording checks for the file once and then stops looking. The first key
 * that gets a budget creates the store and imports the history `usage.jsonl` still holds.
 * See structure/api-key-policies.md.
 */
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFile, isMissingPathError } from "../../config/atomic-write";
import { readConfigDiagnostics } from "../../config/diagnostics";
import { getConfigDir } from "../../config/paths";
import { OPENAI_CODEX_PROVIDER_ID } from "../../providers/openai-tiers";
import { resolveOpenAiVirtualModel, type OpenAiVirtualModelResolution } from "../../providers/openai-virtual-models";
import type { OcxApiKeyBudget, OcxApiKeyEntry, OcxConfig } from "../../types";
import { readJsonFile } from "./saved-state-file";
import { scanUsageLedgerCooperatively } from "../../usage/ledger-scanner";
import { currentUsageLogRevision, usageLogIdentityKey, type PersistedUsageEntry } from "../../usage/log";
import { computeEntryCost } from "../../usage/summary";
import { usageDisplayTotalTokens } from "../../usage/totals";
import { StateStoreForwardFormatError } from "../../state/format-guard";
import {
  budgetCoversDestination, budgetModelKey, budgetPeriodBounds, budgetProviderKey, sameBudgetProvider, utcDayKey, type BudgetExclusion,
} from "./policy";
import {
  API_KEY_BUDGETS_DB_FILENAME, ApiKeyBudgetStore, type BudgetImportState, type HeldRequestUsage, type KeyUsageAlias,
  type KeyUsageBucket, type KeyUsageIncrement, type KeyUsageTotals,
} from "./store";

/** A budget with its consumption over the current period. */
export interface ApiKeyBudgetStatus extends OcxApiKeyBudget {
  /** In the budget's own unit: dollars, tokens or requests. */
  used: number;
  /** Requests with usage but no known price; counted as zero dollars. */
  unpricedRequests: number;
  periodStart: string | null;
  resetsAt: string | null;
  exhausted: boolean;
  /**
   * Consumption cannot be counted yet, so `used` is no measurement: `importing` until the history
   * import commits or the requests a previous run held are replayed, `storage` while storage cannot
   * be read, a write is still held, that replay failed, or the saved budget state cannot be read,
   * `unrecovered` while requests a previous run held are missing from `usage.jsonl` and the operator
   * has not accepted the gap (`acceptMissingApiKeyBudgetUsage`). Until then the budget closes what it
   * covers with a refusal that never says it is exhausted.
   */
  unavailable?: "importing" | "storage" | "unrecovered";
  /**
   * Imported history this budget may or may not cover, in its own unit: rows logged as
   * `openai-<name>` before rows recorded their routed provider, while the config names a Codex
   * account namespace `<name>`. Each may be that namespace of `openai` or a provider of that name.
   * It is left out of `used` and of enforcement unless both readings fall in the budget.
   */
  ambiguous?: number;
}

const STATUS_CACHE_TTL_MS = 60_000;
const UNAVAILABLE_RETRY_MS = 5_000;
const IMPORT_BATCH_SIZE = 500;
/** Wait before a history import that met a locked database starts over. */
const IMPORT_RETRY_MS = 1_000;
/** Beside the store: what is held, so a restart replays it. See `saveUnwritten`. */
const UNWRITTEN_FILENAME = "api-key-budgets.unwritten.json";
/** Beside the store: the aliases a startup migration is about to carry. See `recordApiKeyBudgetMigrationIntent`. */
const MIGRATION_INTENT_FILENAME = "api-key-budgets.migration.json";

interface StoreSlot {
  home: string;
  store: ApiKeyBudgetStore | null;
  /** When opening failed; a later open is retried only after UNAVAILABLE_RETRY_MS. */
  failedAt?: number;
  /** The store is in a newer format than this build supports; said once, not at every retry. */
  refusal?: StateStoreForwardFormatError;
}

let slot: StoreSlot | null = null;
let importRun: Promise<void> | null = null;
/**
 * Consumption a failed write could not record, per request with its key, and migration aliases
 * likewise. They are written before anything newer, and until they are, the budgets of the keys
 * they belong to read as unavailable. Each request is written once (`addHeldOnce`), so a retried
 * write counts nothing twice. What is held is saved to the unwritten file, so a restart replays it.
 * A store created while requests are held records their ids as `import_skip`, and its history import
 * leaves those rows out: the held consumption counts them, whether their ledger append succeeded or
 * not, and wherever ledger retention moved them.
 */
const unwritten = new Map<string, { keyId: string; increments: readonly KeyUsageIncrement[] }>();
const unwrittenAliases: KeyUsageAlias[] = [];
/**
 * The requests a previous run still held when it stopped, request id to key id, read from the
 * unwritten file once per home (null until then); the aliases the file names join
 * `unwrittenAliases`. Their rows are replayed from `usage.jsonl` and written once each, and until
 * then the budgets of their keys read as unavailable.
 */
let heldBeforeRestart: Map<string, string> | null = null;
/**
 * Requests a previous run held whose rows the replay did not find in `usage.jsonl`, request id to
 * key id. Their consumption cannot be counted, so their keys' budgets read `unrecovered` until the
 * operator accepts the gap (`acceptMissingApiKeyBudgetUsage`). Saved with the held requests.
 */
const missingAfterRestart = new Map<string, string>();
/**
 * When the unwritten file or a migration intent last failed to load. Nothing then says which keys
 * it held, so every budget reads `storage`, neither file is overwritten, and the load is retried
 * after UNAVAILABLE_RETRY_MS: the operator repairs or removes the file.
 */
let savedStateUnreadableAt: number | undefined;
let replayRun: Promise<void> | null = null;
/** When the last replay failed; the next is tried only after UNAVAILABLE_RETRY_MS. */
let replayFailedAt: number | undefined;
/** Per key: its statuses, and the aliases they were read with so recorded rows can be folded in. */
const statusCache = new Map<string, {
  signature: string;
  validUntil: number;
  statuses: ApiKeyBudgetStatus[];
  aliases: readonly KeyUsageAlias[];
}>();

/**
 * The store for the current home. With `create`, a missing store is created and its history import
 * starts. Without it, a missing store answers null, and that answer is remembered for the home.
 * A store that exists but failed to open is retried after UNAVAILABLE_RETRY_MS either way, so
 * recording resumes once it can be read.
 */
function currentStore(create: boolean): ApiKeyBudgetStore | null {
  const home = getConfigDir();
  if (slot && slot.home !== home) resetApiKeyBudgetRuntime();
  loadSavedState();
  if (slot?.store) return slot.store;
  if (slot && slot.failedAt === undefined && !create) return null;
  if (slot?.failedAt !== undefined && Date.now() - slot.failedAt < UNAVAILABLE_RETRY_MS) return null;
  const path = join(home, API_KEY_BUDGETS_DB_FILENAME);
  let store: ApiKeyBudgetStore | null = null;
  try {
    store = ApiKeyBudgetStore.open(home, path, { create });
    slot = { home, store };
    if (!store) return null;
    const state = store.getMeta("import_state") as BudgetImportState | undefined;
    if (state === undefined) {
      // Captured in the same synchronous turn that created the store. Every row before this
      // offset is imported; every row after it reaches `recordApiKeyUsage`. Nothing is counted twice.
      const revision = currentUsageLogRevision();
      store.setMeta({
        import_state: "pending",
        import_offset: String(revision?.size ?? 0),
        import_identity: usageLogIdentityKey(revision),
        // Rows whose consumption is held are counted when it is written, and rows a previous run held
        // when they are replayed, never by the import.
        import_skip: JSON.stringify([...unwritten.keys(), ...(heldBeforeRestart?.keys() ?? [])]),
      });
      startImport(store);
    } else if (state === "pending") {
      // An import a previous process did not finish starts over from its staging table.
      startImport(store);
    }
    startReplay(store);
    return store;
  } catch (error) {
    const refusal = error instanceof StateStoreForwardFormatError ? error : undefined;
    if (refusal && !slot?.refusal) warnRefusal(refusal);
    // Opened, but not usable. Its own close leaves the WAL of a newer build alone; garbage collection would not.
    store?.close();
    slot = { home, store: null, failedAt: Date.now(), refusal };
    return null;
  }
}

function warnRefusal(refusal: StateStoreForwardFormatError): void {
  console.warn(`[api-key-budgets] ${refusal.message} Every budget is closed, and new consumption is held until the store can be written.`);
}

/** Let go of an open store that a newer build has upgraded since. Other failures stay with the caller. */
function releaseNewerStore(store: ApiKeyBudgetStore | null, error: unknown): void {
  if (!store || slot?.store !== store || !(error instanceof StateStoreForwardFormatError)) return;
  store.close();
  slot = { home: slot.home, store: null, failedAt: Date.now(), refusal: error };
  statusCache.clear();
  warnRefusal(error);
}

function startImport(store: ApiKeyBudgetStore): void {
  const run = (async () => {
    // A locked database (another writer holding it) is transient: the import starts over from the
    // same boundary once it is free, instead of giving up on history it can still read.
    for (;;) {
      try {
        return await importHistory(store);
      } catch (error) {
        if (!isSqliteBusy(error) || slot?.store !== store) throw error;
      }
      await new Promise(resolve => setTimeout(resolve, IMPORT_RETRY_MS));
    }
  })().catch(() => {
    try {
      store.clearImport();
      store.setMeta({ import_state: "incomplete" });
    } catch { /* the store itself is unavailable; statuses report it */ }
  }).finally(() => {
    if (importRun === run) importRun = null;
    statusCache.clear();
  });
  importRun = run;
}

function isSqliteBusy(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && (code.startsWith("SQLITE_BUSY") || code.startsWith("SQLITE_LOCKED"));
}

function unwrittenPath(): string {
  return join(getConfigDir(), UNWRITTEN_FILENAME);
}

function migrationIntentPath(): string {
  return join(getConfigDir(), MIGRATION_INTENT_FILENAME);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** Remove a file that may already be gone. Returns whether it is gone. */
function removeFile(path: string): boolean {
  try {
    unlinkSync(path);
    return true;
  } catch (error) {
    return isMissingPathError(error);
  }
}

function isUsageAliasSide(value: unknown): value is KeyUsageAlias["from"] {
  if (typeof value !== "object" || value === null) return false;
  const { provider, model } = value as Record<string, unknown>;
  return (provider === undefined || typeof provider === "string") && (model === undefined || typeof model === "string");
}

function isUsageAlias(value: unknown): value is KeyUsageAlias {
  if (typeof value !== "object" || value === null) return false;
  const alias = value as Record<string, unknown>;
  return typeof alias.keyId === "string" && typeof alias.budgetId === "string" && isUsageAliasSide(alias.from) && isUsageAliasSide(alias.to);
}

interface SavedRequest {
  requestId: string;
  keyId: string;
  /** The replay did not find its row; see `missingAfterRestart`. */
  missing?: true;
}

function isSavedRequest(value: unknown): value is SavedRequest {
  const { requestId, keyId, missing } = asRecord(value);
  return typeof requestId === "string" && typeof keyId === "string" && (missing === undefined || missing === true);
}

/** The unwritten file's requests and aliases, none without it. Throws when it is not one. */
function readUnwrittenFile(): { requests: SavedRequest[]; aliases: KeyUsageAlias[] } {
  const saved = readJsonFile(unwrittenPath());
  if (saved === undefined) return { requests: [], aliases: [] };
  const { requests, aliases } = asRecord(saved);
  if (!Array.isArray(requests) || !requests.every(isSavedRequest) || !Array.isArray(aliases) || !aliases.every(isUsageAlias)) {
    throw new Error(UNWRITTEN_FILENAME + " does not hold budget state");
  }
  return { requests, aliases };
}

/** One re-pointed budget of a migration intent: the provider and model it moves to, and its aliases. */
interface MigratedBudget {
  keyId: string;
  budgetId: string;
  /** The provider and model the budget had before this migration. */
  from: BudgetTarget;
  provider?: string;
  model?: string;
  aliases: KeyUsageAlias[];
}

/** A budget's provider and model, either absent. */
interface BudgetTarget {
  provider?: string;
  model?: string;
}

function isBudgetTarget(value: unknown): value is BudgetTarget {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const { provider, model } = value as Record<string, unknown>;
  return (provider === undefined || typeof provider === "string") && (model === undefined || typeof model === "string");
}

function sameTarget(left: BudgetTarget, right: BudgetTarget): boolean {
  return left.provider === right.provider && left.model === right.model;
}

function isMigratedBudget(value: unknown): value is MigratedBudget {
  const { keyId, budgetId, from, aliases } = asRecord(value);
  return typeof keyId === "string" && typeof budgetId === "string" && isBudgetTarget(from) && isBudgetTarget(value)
    && Array.isArray(aliases) && aliases.every(isUsageAlias);
}

/** The budgets the migration intent holds, undefined without one. Throws when it is not an intent. */
function readIntentBudgets(): MigratedBudget[] | undefined {
  const saved = readJsonFile(migrationIntentPath());
  if (saved === undefined) return undefined;
  const { budgets } = asRecord(saved);
  if (!Array.isArray(budgets) || !budgets.every(isMigratedBudget)) throw new Error(MIGRATION_INTENT_FILENAME + " does not hold a migration intent");
  return budgets;
}

/** One re-pointed budget of an intent, as the text that tells it apart from the others. */
function intentBudgetKey(budget: MigratedBudget): string {
  return JSON.stringify([budget.keyId, budget.budgetId, budget.from.provider ?? null, budget.from.model ?? null, budget.provider ?? null, budget.model ?? null]);
}

/**
 * The aliases of a migration intent whose config change was published: those of each budget the
 * config now names with the provider and model the intent recorded, or with those a later migration
 * of the same run re-pointed it to from there (`intentReaches`). A change that was refused or never
 * saved left its budgets as they were, so their aliases are dropped. Undefined without an intent.
 * Throws when the intent or the config cannot be read.
 */
function readMigrationIntent(): KeyUsageAlias[] | undefined {
  const budgets = readIntentBudgets();
  if (budgets === undefined) return undefined;
  const diagnostics = readConfigDiagnostics({ passive: true });
  if (diagnostics.source === "fallback") throw new Error("the config cannot be read: " + (diagnostics.error ?? "unknown error"));
  return budgets.filter(intent => {
    const current = diagnostics.config.apiKeys?.find(entry => entry.id === intent.keyId)?.budgets?.find(budget => budget.id === intent.budgetId);
    return current !== undefined && intentReaches(intent, budgets, current);
  }).flatMap(intent => intent.aliases);
}

/**
 * Whether the config's budget `current` is where `intent` left it, or where the later re-pointings of
 * the same budget in `budgets` led from there, each starting from the target the previous one set.
 */
function intentReaches(intent: MigratedBudget, budgets: readonly MigratedBudget[], current: BudgetTarget): boolean {
  const followed = new Set<MigratedBudget>([intent]);
  let target: BudgetTarget = intent;
  for (;;) {
    if (sameTarget(target, current)) return true;
    const next = budgets.find(candidate => !followed.has(candidate) && candidate.keyId === intent.keyId
      && candidate.budgetId === intent.budgetId && sameTarget(candidate.from, target));
    if (next === undefined) return false;
    followed.add(next);
    target = next;
  }
}

/**
 * Load, once per home, what a previous run left: the requests and aliases of the unwritten file, and
 * the aliases of a migration intent whose config change was published, which are then saved with
 * the held ones before the intent is removed. A file that cannot be read fails every budget closed
 * (`savedStateUnreadableAt`) and is loaded again after UNAVAILABLE_RETRY_MS.
 */
function loadSavedState(): void {
  const retrying = savedStateUnreadableAt !== undefined;
  if (heldBeforeRestart && (!retrying || Date.now() - savedStateUnreadableAt! < UNAVAILABLE_RETRY_MS)) return;
  const held = heldBeforeRestart ?? new Map<string, string>();
  heldBeforeRestart = held;
  let saved: ReturnType<typeof readUnwrittenFile>;
  let migrated: KeyUsageAlias[] | undefined;
  try {
    saved = readUnwrittenFile();
    migrated = readMigrationIntent();
  } catch (error) {
    if (!retrying) console.warn("[api-key-budgets] saved budget state cannot be read, so every budget is closed until it can: " + errorText(error));
    savedStateUnreadableAt = Date.now();
    return;
  }
  savedStateUnreadableAt = undefined;
  for (const request of saved.requests) (request.missing ? missingAfterRestart : held).set(request.requestId, request.keyId);
  unwrittenAliases.push(...saved.aliases, ...(migrated ?? []));
  // What this run held while the file could not be read, and the intent's aliases, are saved now.
  if (!retrying && migrated === undefined) return;
  if (saveUnwritten() && migrated !== undefined) removeFile(migrationIntentPath());
}

/**
 * Save what is held to the unwritten file beside the store, or remove the file once nothing is.
 * Returns whether it was saved. Never throws: a file that cannot be saved leaves the held
 * consumption in memory only, and a warning says it will not survive a restart. A file that could
 * not be loaded is never overwritten.
 */
function saveUnwritten(): boolean {
  loadSavedState();
  if (savedStateUnreadableAt !== undefined) return false;
  const requests = [
    ...[...unwritten].map(([requestId, held]) => ({ requestId, keyId: held.keyId })),
    ...[...(heldBeforeRestart ?? [])].map(([requestId, keyId]) => ({ requestId, keyId })),
    ...[...missingAfterRestart].map(([requestId, keyId]) => ({ requestId, keyId, missing: true as const })),
  ];
  try {
    if (requests.length === 0 && unwrittenAliases.length === 0) {
      if (!removeFile(unwrittenPath())) throw new Error(UNWRITTEN_FILENAME + " could not be removed");
    } else {
      atomicWriteFile(unwrittenPath(), JSON.stringify({ requests, aliases: unwrittenAliases }) + "\n");
    }
  } catch (error) {
    console.warn("[api-key-budgets] held consumption could not be saved and will not survive a restart: " + errorText(error));
    return false;
  }
  return true;
}

/** Start replaying what a previous run held, unless it runs already or failed less than UNAVAILABLE_RETRY_MS ago. */
function startReplay(store: ApiKeyBudgetStore): void {
  const requests = new Map(heldBeforeRestart);
  if (replayRun || requests.size === 0) return;
  if (replayFailedAt !== undefined && Date.now() - replayFailedAt < UNAVAILABLE_RETRY_MS) return;
  const run = replayHeld(store, requests).then(
    () => { replayFailedAt = undefined; },
    () => { replayFailedAt = Date.now(); },
  ).finally(() => {
    if (replayRun === run) replayRun = null;
    statusCache.clear();
  });
  replayRun = run;
}

/**
 * Write the requests a previous run held, read again from `usage.jsonl` by request id, each once.
 * A request whose row the ledger no longer has (its append failed too, or retention dropped it)
 * cannot be counted: it moves to `missingAfterRestart`, and the store records that history is
 * missing (`held_lost`).
 */
async function replayHeld(store: ApiKeyBudgetStore, requests: ReadonlyMap<string, string>): Promise<void> {
  const found = new Map<string, KeyUsageIncrement[]>();
  await scanUsageLedgerCooperatively({
    onEntry: entry => {
      if (!requests.has(entry.requestId)) return;
      found.set(entry.requestId, [...(found.get(entry.requestId) ?? []), ...usageIncrements(entry)]);
    },
  });
  if (slot?.store !== store) return;
  const replayed: HeldRequestUsage[] = [...found].map(([requestId, increments]) => ({ requestId, increments }));
  store.addHeldOnce(replayed);
  if (found.size < requests.size) store.setMeta({ held_lost: "1" });
  for (const [requestId, keyId] of requests) {
    heldBeforeRestart?.delete(requestId);
    if (!found.has(requestId)) missingAfterRestart.set(requestId, keyId);
  }
  saveUnwritten();
}

/** The request ids a store's history import leaves out, as its creation recorded them. */
function importSkip(recorded: string | undefined): Set<string> {
  try {
    const ids: unknown = JSON.parse(recorded ?? "[]");
    return new Set(Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : []);
  } catch {
    return new Set();
  }
}

/** One attempt at the history import, from an empty staging table to its commit. */
async function importHistory(store: ApiKeyBudgetStore): Promise<void> {
  store.clearImport();
  const offset = Number(store.getMeta("import_offset") ?? "0");
  if (!Number.isSafeInteger(offset) || offset <= 0) {
    store.commitImport();
    return;
  }
  let pending: KeyUsageIncrement[] = [];
  let skippedBeforeOffset = false;
  const skip = importSkip(store.getMeta("import_skip"));
  const namespaces = configuredAccountNamespaces();
  const flush = () => {
    store.add(pending, "import_days");
    pending = [];
  };
  const scan = await scanUsageLedgerCooperatively({
    onEntry: (entry, rowStartBytes) => {
      if (rowStartBytes >= offset || skip.has(entry.requestId)) return;
      pending.push(...usageIncrements(entry, namespaces));
      if (pending.length >= IMPORT_BATCH_SIZE) flush();
    },
    onSkippedRow: rowStartBytes => {
      if (rowStartBytes < offset) skippedBeforeOffset = true;
    },
  });
  flush();
  if (slot?.store !== store) return;
  // A compacted or replaced ledger shifted its offsets: the rows below the recorded offset are no
  // longer the rows that predate the store, so the import cannot be trusted.
  if (usageLogIdentityKey(scan.revision) !== store.getMeta("import_identity")) {
    store.clearImport();
    store.setMeta({ import_state: "incomplete" });
    return;
  }
  // A row the scan could not read before the offset is missing from the history for good: keep
  // what was read, but say the history is incomplete.
  store.commitImport(skippedBeforeOffset ? "incomplete" : "complete");
}

/**
 * The Codex account namespaces the config names now. A history row logged as `openai-<one of
 * these>` without the provider it was routed to may be that namespace or a provider of that name.
 */
function configuredAccountNamespaces(): ReadonlySet<string> {
  try {
    return new Set(Object.keys(readConfigDiagnostics({ passive: true }).config.codexAccountNamespaces ?? {}));
  } catch {
    return new Set();
  }
}

/**
 * The bucket increments one finalized usage row contributes. A combo row is split per attempt so
 * each model's budget sees its own tokens and cost; the request itself counts on the attempt that
 * answered, and only when it succeeded.
 * An OpenAI virtual model (a Pro selector) is sent as its wire model, and its attempts record that
 * wire model. Budgets name the selector the client chose, so an attempt that sent the row's own
 * selector counts under the selector, and only there.
 * `ambiguousNamespaces` are the account namespaces a row without `routedProvider` may have been
 * logged under (`accountedIdentity`); live rows record it, so only the history import passes them.
 */
export function usageIncrements(entry: PersistedUsageEntry, ambiguousNamespaces: ReadonlySet<string> = new Set()): KeyUsageIncrement[] {
  if (entry.admissionKind !== "configured" || !entry.apiKeyId) return [];
  const timestamp = entry.timestamp;
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp) || Number.isNaN(new Date(timestamp).getTime())) return [];
  const keyId = entry.apiKeyId;
  const day = utcDayKey(timestamp);
  const cost = computeEntryCost(entry);
  const succeeded = entry.status < 400 ? 1 : 0;
  const attempts = entry.attempts ?? [];
  const virtualModel = rowVirtualModel(entry);
  const parts = attempts.length > 0
    ? attempts.map((attempt, index) => ({
      provider: attempt.provider,
      // A combo child records the selector it chose on its attempt; a direct row names it on the row.
      model: attempt.selectedModel
        ?? (virtualModel && attempt.provider === entry.provider && attempt.model === virtualModel.wireModelId
          ? virtualModel.selectedModelId
          : attempt.model),
      tokens: usageDisplayTotalTokens(attempt.usage, attempt.totalTokens) ?? 0,
      costUsd: cost.attemptEstimates?.[index]?.cost.total,
      hasUsage: attempt.usage !== undefined,
      requests: index === attempts.length - 1 ? succeeded : 0,
    }))
    : [{
      provider: entry.provider,
      model: rowModelId(entry),
      tokens: usageDisplayTotalTokens(entry.usage, entry.totalTokens) ?? 0,
      costUsd: cost.estimate?.cost.total,
      hasUsage: entry.usage !== undefined,
      requests: succeeded,
    }];
  return parts.map(part => {
    const identity = accountedIdentity(entry, part.provider, part.model, ambiguousNamespaces);
    return {
      keyId,
      day,
      provider: budgetProviderKey(identity.provider),
      model: budgetModelKey(identity.model),
      ...(identity.ambiguous ? { ambiguous: true as const } : {}),
      requests: part.requests,
      tokens: Number.isFinite(part.tokens) ? Math.max(0, Math.round(part.tokens)) : 0,
      costMicroUsd: part.costUsd !== undefined && Number.isFinite(part.costUsd) ? Math.max(0, Math.round(part.costUsd * 1e6)) : 0,
      unpricedRequests: part.costUsd === undefined && part.hasUsage ? 1 : 0,
    };
  });
}

/**
 * The provider and model one part of a row counts under. A Codex account namespace is logged as
 * `openai-<namespace>`, and a configured key's row records the provider it was routed to beside it
 * (`routedProvider`), so that label counts under the routed provider, its model without the
 * namespace's `<namespace>/` selector. A row without `routedProvider` predates it: a label naming a
 * namespace in `ambiguousNamespaces` may be that namespace or a provider of that name, so it is kept
 * as logged and marked ambiguous instead of guessed.
 */
function accountedIdentity(
  entry: PersistedUsageEntry,
  provider: string,
  model: string,
  ambiguousNamespaces: ReadonlySet<string>,
): { provider: string; model: string; ambiguous?: true } {
  if (entry.routedProvider === undefined) {
    const namespace = accountNamespaceOf(provider, OPENAI_CODEX_PROVIDER_ID);
    return namespace !== undefined && ambiguousNamespaces.has(namespace) ? { provider, model, ambiguous: true } : { provider, model };
  }
  const namespace = provider === entry.provider ? accountNamespaceOf(provider, entry.routedProvider) : undefined;
  return namespace === undefined ? { provider, model } : { provider: entry.routedProvider, model: withoutNamespace(model, namespace) };
}

/** The namespace a `<routed provider>-<namespace>` label names, or undefined for any other label. */
function accountNamespaceOf(label: string, routedProvider: string): string | undefined {
  return label.length > routedProvider.length + 1 && label.startsWith(routedProvider + "-")
    ? label.slice(routedProvider.length + 1)
    : undefined;
}

/** A model a namespace route logged as `<namespace>/<model>`, without that selector. */
function withoutNamespace(model: string, namespace: string): string {
  return model.toLowerCase().startsWith(namespace.toLowerCase() + "/") ? model.slice(namespace.length + 1) : model;
}

/** The virtual model a row selected, when its model is one. A combo row names the combo instead. */
/**
 * The row's model without a `<row provider>/` prefix. A row without attempts (standalone search)
 * can record the selector the client sent, `devin/swe-2`; admission judged the routed `swe-2`, so
 * that is what a bare model budget has to see. A model id that only contains a slash is left as is.
 */
function rowModelId(entry: PersistedUsageEntry): string {
  const prefix = entry.provider + "/";
  return entry.model.startsWith(prefix) ? entry.model.slice(prefix.length) : entry.model;
}

function rowVirtualModel(entry: PersistedUsageEntry): OpenAiVirtualModelResolution | undefined {
  try {
    return resolveOpenAiVirtualModel(entry.provider, rowModelId(entry));
  } catch {
    // An invalid registry definition is refused at routing; the row keeps its recorded models.
    return undefined;
  }
}

/**
 * Record one finalized usage row. Called by `persistUsageRow` (src/server/request-log-usage-row.ts)
 * before the row is appended to usage.jsonl, so consumption counts even when the append fails.
 * Never throws: budget accounting must not fail the request it accounts for, nor skip the append.
 * A write that fails is held and retried, and the key's budgets fail closed until it lands.
 */
export function recordApiKeyUsage(entry: PersistedUsageEntry): void {
  if (entry.admissionKind !== "configured" || !entry.apiKeyId) return;
  const store = currentStore(false);
  // No store in this home: nothing records until a budget creates one.
  if (!store && slot?.failedAt === undefined) return;
  let increments: KeyUsageIncrement[] = [];
  try {
    increments = usageIncrements(entry);
    if (!store || !writeUnwritten(store)) throw new Error("api-key budget storage unavailable");
    store.add(increments);
  } catch (error) {
    releaseNewerStore(store, error);
    holdUnwritten(entry.requestId, entry.apiKeyId, increments);
    statusCache.delete(entry.apiKeyId);
    return;
  }
  try {
    addToCachedStatuses(entry.apiKeyId, increments);
  } catch {
    statusCache.delete(entry.apiKeyId);
  }
}

function holdUnwritten(requestId: string, keyId: string, increments: readonly KeyUsageIncrement[]): void {
  if (increments.length === 0) return;
  unwritten.set(requestId, { keyId, increments: [...(unwritten.get(requestId)?.increments ?? []), ...increments] });
  saveUnwritten();
}

/** Write the held aliases, then the held consumption. Returns whether nothing is left. */
function writeUnwritten(store: ApiKeyBudgetStore | null): boolean {
  if (unwritten.size === 0 && unwrittenAliases.length === 0) return true;
  if (!store) return false;
  try {
    if (unwrittenAliases.length > 0) {
      store.addAliases(unwrittenAliases);
      unwrittenAliases.length = 0;
    }
    store.addHeldOnce([...unwritten].map(([requestId, held]) => ({ requestId, increments: held.increments })));
  } catch (error) {
    releaseNewerStore(store, error);
    return false;
  }
  unwritten.clear();
  saveUnwritten();
  return true;
}

/** Whether a key has consumption or aliases still waiting to be written. */
function hasUnwritten(keyId: string): boolean {
  return unwrittenAliases.some(alias => alias.keyId === keyId)
    || [...unwritten.values()].some(held => held.keyId === keyId);
}

/**
 * Every identity a bucket recorded under `provider` and `model` counts as through these aliases,
 * its own first. An alias applies to an identity its `from` fields match, an absent field matching
 * any value, and replaces the fields its `to` names. Aliases therefore chain, so a provider renamed
 * and then a model renamed on the new provider reach the identity both name. An identity already
 * reached is not added again, which also ends a cycle.
 */
function aliasedIdentities(aliases: readonly KeyUsageAlias[], provider: string, model: string): Array<{ provider: string; model: string }> {
  const identities = [{ provider, model }];
  for (let index = 0; index < identities.length; index++) {
    const identity = identities[index]!;
    for (const alias of aliases) {
      if (alias.from.provider !== undefined && !sameBudgetProvider(alias.from.provider, identity.provider)) continue;
      if (alias.from.model !== undefined && alias.from.model !== identity.model) continue;
      const next = { provider: alias.to.provider ?? identity.provider, model: alias.to.model ?? identity.model };
      if (identities.some(known => sameBudgetProvider(known.provider, next.provider) && known.model === next.model)) continue;
      identities.push(next);
    }
  }
  return identities;
}

/**
 * Whether a budget covers consumption recorded under `provider` and `model`, or an identity that
 * the budget's own aliases among the key's `aliases` map it to. Fresh statuses and the cached
 * update both decide through here, so they agree.
 */
function budgetCountsBucket(budget: OcxApiKeyBudget, aliases: readonly KeyUsageAlias[], provider: string, model: string): boolean {
  const budgetAliases = aliases.filter(alias => alias.budgetId === budget.id);
  return aliasedIdentities(budgetAliases, provider, model)
    .some(identity => budgetCoversDestination(budget, identity.provider, identity.model));
}

/**
 * How a budget counts one bucket: in `used`, as `ambiguous`, or not at all. An ambiguous bucket
 * is read both as logged and as the account namespace of `openai` its label may name, and counts
 * in `used` only when both readings fall in the budget.
 */
function bucketShare(
  budget: OcxApiKeyBudget,
  aliases: readonly KeyUsageAlias[],
  bucket: { provider: string; model: string; ambiguous?: boolean },
): "used" | "ambiguous" | undefined {
  const asLogged = budgetCountsBucket(budget, aliases, bucket.provider, bucket.model);
  const namespace = bucket.ambiguous ? accountNamespaceOf(bucket.provider, OPENAI_CODEX_PROVIDER_ID) : undefined;
  if (namespace === undefined) return asLogged ? "used" : undefined;
  const asNamespace = budgetCountsBucket(budget, aliases, OPENAI_CODEX_PROVIDER_ID, withoutNamespace(bucket.model, namespace));
  if (asLogged && asNamespace) return "used";
  return asLogged || asNamespace ? "ambiguous" : undefined;
}

/** A budget's measure of some consumption, in its own unit. Dollars are summed in micro-dollars, as the store keeps them. */
function budgetAmount(metric: OcxApiKeyBudget["metric"], totals: readonly KeyUsageTotals[]): number {
  const sum = (field: keyof KeyUsageTotals) => totals.reduce((total, bucket) => total + bucket[field], 0);
  return metric === "usd" ? sum("costMicroUsd") / 1e6 : sum(metric === "tokens" ? "tokens" : "requests");
}

/**
 * Fold increments just written into a key's cached statuses, so a busy key's next admission does
 * not read the store again. Matches what a fresh read would now return.
 */
function addToCachedStatuses(keyId: string, increments: readonly KeyUsageIncrement[]): void {
  const cached = statusCache.get(keyId);
  if (!cached) return;
  // Statuses cached while consumption could not be counted hold none to add to.
  if (cached.statuses.some(status => status.unavailable !== undefined)) {
    statusCache.delete(keyId);
    return;
  }
  cached.statuses = cached.statuses.map(status => {
    const sinceDay = status.periodStart === null ? "" : utcDayKey(Date.parse(status.periodStart));
    // Dollars are summed in micro-dollars, as the store does, so the cached value equals a fresh read.
    const add = (total: number, increment: KeyUsageIncrement) => status.metric === "usd"
      ? (Math.round(total * 1e6) + increment.costMicroUsd) / 1e6
      : total + (status.metric === "tokens" ? increment.tokens : increment.requests);
    let { used, unpricedRequests } = status;
    let ambiguous = status.ambiguous ?? 0;
    for (const increment of increments) {
      if (increment.day < sinceDay) continue;
      const share = bucketShare(status, cached.aliases, increment);
      if (share === "ambiguous") ambiguous = add(ambiguous, increment);
      if (share !== "used") continue;
      used = add(used, increment);
      unpricedRequests += increment.unpricedRequests;
    }
    return { ...status, used, unpricedRequests, exhausted: used >= status.limit, ...(ambiguous > 0 ? { ambiguous } : {}) };
  });
}

function isoOrNull(value: number | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}

/**
 * Every budget of a key with its consumption over the current period. Creates the store if needed.
 * The key's buckets are read once per distinct period start, grouped by provider and model, and
 * each budget sums the groups it counts.
 */
export function apiKeyBudgetStatuses(
  entry: Pick<OcxApiKeyEntry, "id" | "budgets">,
  now = Date.now(),
): ApiKeyBudgetStatus[] {
  const budgets = entry.budgets ?? [];
  if (budgets.length === 0) return [];
  const signature = JSON.stringify(budgets);
  const cached = statusCache.get(entry.id);
  if (cached && cached.signature === signature && now < cached.validUntil) return cached.statuses;
  const store = currentStore(true);
  let unavailable = unavailableReason(store, entry.id);
  let aliases: readonly KeyUsageAlias[] | undefined;
  const bucketsBySinceDay = new Map<string | null, readonly KeyUsageBucket[]>();
  const uncountedStatus = (budget: typeof budgets[number], bounds = budgetPeriodBounds(budget.period, now)) => ({
    ...budget, used: 0, unpricedRequests: 0, periodStart: isoOrNull(bounds.start), resetsAt: isoOrNull(bounds.resetsAt), exhausted: false,
  });
  let statuses = budgets.map((budget): ApiKeyBudgetStatus => {
    const bounds = budgetPeriodBounds(budget.period, now);
    const uncounted = uncountedStatus(budget, bounds);
    if (unavailable || !store) return { ...uncounted, unavailable: unavailable ?? "storage" };
    try {
      const keyAliases = aliases ??= store.aliases(entry.id);
      const sinceDay = bounds.start === null ? null : utcDayKey(bounds.start);
      let buckets = bucketsBySinceDay.get(sinceDay);
      if (!buckets) {
        buckets = store.buckets(entry.id, sinceDay);
        bucketsBySinceDay.set(sinceDay, buckets);
      }
      const counted = buckets.filter(bucket => bucketShare(budget, keyAliases, bucket) === "used");
      const used = budgetAmount(budget.metric, counted);
      const ambiguous = budgetAmount(budget.metric, buckets.filter(bucket => bucketShare(budget, keyAliases, bucket) === "ambiguous"));
      return {
        ...uncounted,
        used,
        unpricedRequests: counted.reduce((total, bucket) => total + bucket.unpricedRequests, 0),
        exhausted: used >= budget.limit,
        ...(ambiguous > 0 ? { ambiguous } : {}),
      };
    } catch (error) {
      releaseNewerStore(store, error);
      unavailable = "storage";
      return { ...uncounted, unavailable };
    }
  });
  // A newer build upgraded the store between two of these reads, so none of them counts any more.
  if (store && slot?.store !== store) statuses = budgets.map(budget => ({ ...uncountedStatus(budget), unavailable: "storage" }));
  const nextReset = Math.min(...statuses.map(status => status.resetsAt === null ? Infinity : Date.parse(status.resetsAt)));
  const ttl = unavailable ? UNAVAILABLE_RETRY_MS : STATUS_CACHE_TTL_MS;
  statusCache.set(entry.id, { signature, validUntil: Math.min(now + ttl, nextReset), statuses, aliases: aliases ?? [] });
  return statuses;
}

/**
 * Why a key's budgets cannot be counted now, if they cannot. Consumption or aliases still held after
 * a failed write are missing from the store, so are the requests a previous run held until their
 * replay lands, and a pending history import has not added the key's earlier consumption yet.
 */
function unavailableReason(store: ApiKeyBudgetStore | null, keyId: string): ApiKeyBudgetStatus["unavailable"] {
  if (savedStateUnreadableAt !== undefined) return "storage";
  if (!writeUnwritten(store) && hasUnwritten(keyId)) return "storage";
  if (!store) return "storage";
  if ([...missingAfterRestart.values()].includes(keyId)) return "unrecovered";
  if ([...(heldBeforeRestart?.values() ?? [])].includes(keyId)) {
    startReplay(store);
    return replayFailedAt === undefined ? "importing" : "storage";
  }
  try {
    return store.getMeta("import_state") === "pending" ? "importing" : undefined;
  } catch (error) {
    releaseNewerStore(store, error);
    return "storage";
  }
}

/**
 * Destinations this key's budgets close, or undefined when nothing is closed: each exhausted budget,
 * and each budget whose consumption cannot be counted yet, marked so the refusal says it is temporary.
 */
export function apiKeyBudgetExclusions(
  entry: Pick<OcxApiKeyEntry, "id" | "budgets">,
  now = Date.now(),
): readonly BudgetExclusion[] | undefined {
  if (!entry.budgets?.length) return undefined;
  const closing = apiKeyBudgetStatuses(entry, now).filter(status => status.exhausted || status.unavailable !== undefined);
  if (closing.length === 0) return undefined;
  return closing.map(status => ({
    budgetId: status.id,
    ...(status.provider !== undefined ? { provider: budgetProviderKey(status.provider) } : {}),
    ...(status.model !== undefined ? { model: budgetModelKey(status.model) } : {}),
    resetsAt: status.resetsAt === null ? null : Date.parse(status.resetsAt),
    ...(status.unavailable !== undefined ? { unavailable: true as const } : {}),
  }));
}

/**
 * The aliases that keep one re-pointed budget's consumption. A changed provider, or a changed
 * `provider/` prefix of its model, aliases the key's buckets on the old provider. A changed model
 * id aliases the key's buckets of the old id, on the budget's provider when it names one.
 */
function budgetUsageAliases(keyId: string, before: OcxApiKeyBudget, after: OcxApiKeyBudget): KeyUsageAlias[] {
  const aliases: KeyUsageAlias[] = [];
  const budgetId = after.id;
  const aliasProvider = (from: string, to: string) => {
    if (!sameBudgetProvider(from, to)) aliases.push({ keyId, budgetId, from: { provider: from }, to: { provider: to } });
  };
  if (before.provider !== undefined && after.provider !== undefined) {
    aliasProvider(budgetProviderKey(before.provider), budgetProviderKey(after.provider));
  }
  if (before.model === undefined || after.model === undefined) return aliases;
  const from = budgetModelKey(before.model);
  const to = budgetModelKey(after.model);
  if (from === to) return aliases;
  const fromSlash = from.indexOf("/");
  const toSlash = to.indexOf("/");
  if (fromSlash > 0 && toSlash > 0) {
    const provider = to.slice(0, toSlash);
    aliasProvider(from.slice(0, fromSlash), provider);
    const fromId = from.slice(fromSlash + 1);
    const toId = to.slice(toSlash + 1);
    if (fromId !== toId) aliases.push({ keyId, budgetId, from: { provider, model: fromId }, to: { model: toId } });
    return aliases;
  }
  const provider = after.provider === undefined ? {} : { provider: budgetProviderKey(after.provider) };
  aliases.push({ keyId, budgetId, from: { ...provider, model: from }, to: { model: to } });
  return aliases;
}

/**
 * Accept that the consumption of a key's requests the replay could not find is lost, so its budgets
 * count again from what the store holds. Returns whether the key had any. Throws when the saved
 * state cannot be updated, so an acceptance never lives in memory only.
 */
export function acceptMissingApiKeyBudgetUsage(keyId: string): boolean {
  currentStore(false);
  const accepted = [...missingAfterRestart].filter(([, owner]) => owner === keyId);
  if (accepted.length === 0) return false;
  for (const [requestId] of accepted) missingAfterRestart.delete(requestId);
  if (!saveUnwritten()) {
    for (const [requestId, owner] of accepted) missingAfterRestart.set(requestId, owner);
    throw new Error("api-key budget state could not be saved");
  }
  statusCache.delete(keyId);
  return true;
}

/** Each budget a migration re-points, with the aliases that keep its consumption. */
function migratedBudgets(before: Pick<OcxConfig, "apiKeys">, after: Pick<OcxConfig, "apiKeys">): MigratedBudget[] {
  const migrated: MigratedBudget[] = [];
  for (const entry of after.apiKeys ?? []) {
    const previous = before.apiKeys?.find(candidate => candidate.id === entry.id)?.budgets ?? [];
    for (const budget of entry.budgets ?? []) {
      const old = previous.find(candidate => candidate.id === budget.id);
      const aliases = old ? budgetUsageAliases(entry.id, old, budget) : [];
      if (old && aliases.length > 0) {
        migrated.push({
          keyId: entry.id, budgetId: budget.id, from: { provider: old.provider, model: old.model },
          provider: budget.provider, model: budget.model, aliases,
        });
      }
    }
  }
  return migrated;
}

/**
 * Record, before a startup migration publishes its config, the aliases `carryApiKeyBudgetUsage` writes
 * once it has, in `api-key-budgets.migration.json`. A run that stops between the two finds the intent
 * at its next start and keeps the aliases of each budget the published config names as recorded; a
 * change that was never published left its budgets as they were, so its aliases are dropped. An
 * earlier run's intent is judged first, against the config that run left. Budgets this run recorded
 * and has not carried yet stay in the intent beside the new ones. Throws when the intent cannot be
 * recorded, so the migration does not publish a config whose aliases a stop could lose.
 */
export function recordApiKeyBudgetMigrationIntent(before: Pick<OcxConfig, "apiKeys">, after: Pick<OcxConfig, "apiKeys">): void {
  const budgets = migratedBudgets(before, after);
  if (budgets.length === 0) return;
  currentStore(false);
  if (savedStateUnreadableAt !== undefined) throw new Error("api-key budget state cannot be read, so the budgets this migration re-points cannot be protected");
  const pending = readIntentBudgets() ?? [];
  const recorded = new Set(pending.map(intentBudgetKey));
  const next = [...pending, ...budgets.filter(budget => !recorded.has(intentBudgetKey(budget)))];
  atomicWriteFile(migrationIntentPath(), JSON.stringify({ budgets: next }) + "\n");
}

/**
 * Remove from the migration intent the budgets a carry made durable, and the intent once none is
 * left. Budgets of another migration of this run stay until their own carry, and a carried budget
 * stays while an earlier re-pointing of it still waits. Never throws: an intent left as it was is
 * judged again at the next start.
 */
function forgetMigrationIntent(carried: readonly MigratedBudget[]): void {
  try {
    const pending = readIntentBudgets();
    if (pending === undefined) return;
    const done = new Set(carried.map(intentBudgetKey));
    const waiting = pending.filter(budget => !done.has(intentBudgetKey(budget)));
    // A carried re-pointing stays while an earlier one of the same budget waits: it is the link
    // from where that one left the budget to where the config names it now (`intentReaches`).
    const left = pending.filter(budget => !done.has(intentBudgetKey(budget))
      || waiting.some(other => other.keyId === budget.keyId && other.budgetId === budget.budgetId));
    if (left.length === pending.length) return;
    if (left.length === 0) removeFile(migrationIntentPath());
    else atomicWriteFile(migrationIntentPath(), JSON.stringify({ budgets: left }) + "\n");
  } catch (error) {
    console.warn("[api-key-budgets] the migration intent could not be updated and is judged again at the next start: " + errorText(error));
  }
}

/**
 * Carry recorded consumption across a migration that re-pointed budgets (a provider-id migration
 * through `rewriteProviderReferences`, a registry model rename) by recording, for each re-pointed
 * budget, an alias of its changed provider or model. That budget keeps counting what it counted
 * before, on top of anything already recorded under its new provider or model. A budget the
 * migration left alone, including one that already named the new identity, reports the same `used`
 * before and after. `before` and `after` are the config on either side of the migration. Call it
 * once `after` is committed, or adopted for the run when the config cannot be persisted, and never
 * for a projection that may be discarded.
 * A missing store is created, so the aliases apply to the history its import then reads. Never
 * throws: when the store cannot be written, the aliases are held and retried like unwritten
 * consumption, their keys' budgets read as unavailable meanwhile, and a warning says so.
 * The migration intent (`recordApiKeyBudgetMigrationIntent`) is removed once the aliases are written
 * or saved as held.
 */
export function carryApiKeyBudgetUsage(before: Pick<OcxConfig, "apiKeys">, after: Pick<OcxConfig, "apiKeys">): void {
  const migrated = migratedBudgets(before, after);
  const aliases = migrated.flatMap(budget => budget.aliases);
  if (aliases.length === 0) return;
  statusCache.clear();
  const store = currentStore(true);
  let kept: boolean;
  try {
    if (!store) throw new Error("api-key budget storage unavailable");
    store.addAliases(aliases);
    kept = true;
  } catch (error) {
    releaseNewerStore(store, error);
    unwrittenAliases.push(...aliases);
    kept = saveUnwritten();
    console.warn(
      "[api-key-budgets] re-pointed budgets read as unavailable until the consumption recorded under their previous provider or model can be carried over: "
      + errorText(error),
    );
  }
  if (kept) forgetMigrationIntent(migrated);
}

/**
 * Whether the history import is done, running, or could not be trusted. Undefined without a store.
 * A request a previous run held whose row could not be replayed also makes the history incomplete.
 */
export function apiKeyBudgetHistoryState(): "complete" | "importing" | "incomplete" | undefined {
  try {
    const store = currentStore(false);
    const state = store?.getMeta("import_state");
    if (state === "pending") return "importing";
    if (state === "complete" && store?.getMeta("held_lost") === "1") return "incomplete";
    return state === "complete" || state === "incomplete" ? state : undefined;
  } catch {
    return "incomplete";
  }
}

/** Close the store and forget cached state. Also used when the config home changes. */
export function resetApiKeyBudgetRuntime(): void {
  slot?.store?.close();
  slot = null;
  statusCache.clear();
  unwritten.clear();
  unwrittenAliases.length = 0;
  heldBeforeRestart = null;
  missingAfterRestart.clear();
  savedStateUnreadableAt = undefined;
  replayFailedAt = undefined;
}

/** Test seam: resolves once the running history import, if any, has finished. */
export async function waitForApiKeyBudgetImportForTests(): Promise<void> {
  await importRun;
  await replayRun;
}

