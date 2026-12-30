import { existsSync, lstatSync, readFileSync, rmdirSync, statSync, unlinkSync } from "node:fs";
import { atomicWriteFileNoFollowUnclaimed, resolveWriteTarget } from "../../config/atomic-write";
import { catalogReadOnlyRepairFor } from "../../lib/codex-catalog-read-only";
import { restoreApprovedCodexProviders } from "../provider-routing";
import { settleCodexChange, settledCodexChange, stuckCodexEvidence } from "../change-record";
import { journalIsMissing } from "../journal-file";
import { beginCodexRestore, closeInterruptedCodexRestore, endCodexRestore, interruptedCodexRestore, interruptedCodexRestoreId, noteCodexConfigRestored, undoCodexRestore, type CodexRestoreOperation } from "../restore-record";
import { hasUnmarkedOcxProviderTable } from "./provider-table";
import { beginCodexWriteSection, cleanExternalProviderJournal, closeSettledCodexChange, publishCodexArtifact, removeJournalUnderOtherProvider, settleInterruptedCodexChange } from "./config-write-section";
import { assertCodexHomeOwner, codexHomeIsAbsent, codexHomeOwnerBlocksCompensation, CodexHomeOwnerRefusal, type CodexHomeOwnerRefusalReason } from "../codex-home-owner";
import { loadConfig, withConfigMutationLockSync } from "../../config";
import { StopRestoreOwnershipError } from "../../client/restore-ownership";
import { withHistoryWriteSerialization } from "../history-lock";
import { shouldSyncCodexOnStart } from "../desired-state";
import { siblingOfLivePort, siblingSkipMessage } from "../sibling-start";
import { withCatalogWriteSerialization } from "../catalog-write-serialization";
import { restoreCodexCatalogWithPermit } from "../catalog/sync";
import { readCodexCatalogPath } from "../catalog/parsing";
import { notifyCatalogPublication } from "../catalog/publication-observer";
import { withCodexWriteLock, CodexWriteLockSkipped } from "../codex-write-lock";
import { inspectNativeCodexOwnership } from "../../integrations/native/ownership-preflight";
import { resolveCodexHistoryTransition } from "../history-transition";
import {
  captureCodexPreImages,
  codexWriteCoordinationEligibility,
  CodexPartialWriteError,
  CodexWriteConflictError,
  DEFAULT_INJECT_LOCK_TIMEOUT_MS,
  recordCodexNativeTransactionProvenance,
  restoreCodexPreImages,
} from "../inject-coordination";
import { readIntegrationRecord } from "../integration-record";
import { classifyNativeRoutedResidue } from "../native-residue";
import {
  resolveCodexCoordinatorDatabasePath,
  resolveEffectiveUserIdentity,
} from "../user-identity";
import {
  finishBeforeExternalRestore,
  journaledInjectedCatalogPath,
  JOURNAL_PATH, removeJournal,
  releaseJournalHomeBinding,
  restoreJournalState,
} from "../journal";
import {
  preflightCodexHistoryInjection,
  syncCodexHistoryProvider,
  HISTORY_RELABEL_STANDS_DOWN,
  type CodexHistoryFailureReason,
} from "../history-provider";
import {
  describeHistoryJobFailure,
  deriveCodexHistoryOperation,
  resolveCodexHistoryJobTarget,
  runCodexHistoryJob,
  type CodexHistoryJobOutcome,
} from "../history-job";
import {
  CODEX_CONFIG_PATH,
  DEFAULT_CATALOG_PATH,
  activeCodexConfigPath,
  getCodexHome,
  defaultCodexCatalogPathForConfig,
  hasUnboundCodexCatalog,
  readCodexCatalogBinding,
  sameCodexCatalogPath,
  samePath,
  tomlString,
} from "../paths";
import {
  acquireConfigWriteLock,
  assertConfigWriteDestination,
  configDigest,
  releaseConfigWriteLock,
  configWriteLockFailureMessage,
  withConfigWriteLockHeld,
  ConfigWriteContentChanged, retryHint,
  CONFIG_WRITE_LOCKED_MESSAGE,
  CONFIG_WRITE_LOCK_WAIT_MS,
  ConfigWriteLockRefusal,
} from "../config-write-lock";
import type { LockHandle } from "../config-write-lock";
import { shouldInjectApiAuthHeader } from "../loopback-target";
import { currentExternalCodexModelProvider } from "./config-toml";
import {
  readOcxProviderTableBlock,
  removeCodexConfig,
  retainOcxProviderTableOnDisk,
} from "./remove";

class CodexRestoreRefusal extends Error {
  constructor(readonly config: CodexRestoreConfigResult) {
    super(config.message);
  }
}

let beforeRestoreConfigForTests: ((kind: string) => void) | undefined;
export function setBeforeRestoreConfigForTests(hook: typeof beforeRestoreConfigForTests): void {
  beforeRestoreConfigForTests = hook;
}

/**
 * `partial` means the artifact was restored as far as it safely could be and named what
 * it left behind. It is not a failure — the caller's obligation was discharged — but it
 * is not a plain `ok` either, because something on disk still needs a decision (#4812).
 */
export type CodexRestoreArtifactState = "ok" | "partial" | "skipped" | "failed";

/** What a degraded restore kept, why, and how to finish the job. */
export interface RetainedCodexProviderTable {
  reason: typeof HISTORY_RELABEL_STANDS_DOWN;
  /** The exact `config.toml` lines left on disk. */
  lines: string[];
  followUp: string;
}

const RETAINED_PROVIDER_TABLE_FOLLOW_UP =
  "Run 'ocx restore --remove-codex-provider-table' to remove it; conversations already tagged "
  + "opencodex will stop opening if you do.";

/**
 * The one sentence every teardown surface prints about retained residue.
 *
 * Shared rather than rewritten per caller: `restore`, `stop`, `uninstall`, the service
 * subcommands and the stop API all report this same outcome, and a user who runs two of
 * them should not have to work out whether two different descriptions mean the same state.
 */
export function describeRetainedCodexProviderTable(retained: RetainedCodexProviderTable): string {
  return "Kept [model_providers.opencodex] in $CODEX_HOME/config.toml because Codex owns this home's"
    + ` paginated history (${retained.reason}): conversations already tagged opencodex resolve only`
    + ` through that table. Plain \`codex\` is native again. ${retained.followUp}`;
}

export interface CodexRestoreConfigResult {
  state: CodexRestoreArtifactState;
  changed: boolean;
  action:
    | "journal-restored"
    | "owned-fields-stripped"
    | "routing-restored-provider-retained"
    | "external-provider-preserved"
    | "approved-provider-restored"
    | "failed";
  message: string;
  retained?: RetainedCodexProviderTable;
  restoredJournalCatalog?: { removed: number; kept: number; path: string };
  retryable?: boolean;
}

export interface CodexRestoreCatalogResult {
  state: CodexRestoreArtifactState;
  changed: boolean;
  removed: number;
  kept: number;
  path: string | null;
  message: string;
  /** Stop may retry contention only before the catalog callback starts. */
  retryable?: boolean;
}

export interface CodexRestoreHistoryResult {
  state: CodexRestoreArtifactState;
  changed: boolean;
  reason?: CodexHistoryFailureReason;
  rows: number;
  files: number;
  ejectedRows: number;
  message: string;
}

export interface CodexNativeRestoreResult {
  ownershipRefusal?: CodexHomeOwnerRefusalReason;
  success: boolean;
  message: string;
  externalProvider?: string;
  /**
   * Set when the restore refused at the Codex history preflight (#4718).
   *
   * The preflight runs before the config half, so a refusal leaves config, catalog,
   * history and provenance exactly as they were. That is a different outcome from a
   * restore that ran and failed, and callers that decide whether an obligation was
   * discharged need to tell them apart. Reading the artifact states alone cannot: a
   * refusal reports every artifact as `skipped`, which is also what an ownership refusal
   * and a desired-state skip report. Matching the human-readable message instead would
   * make a safety decision depend on prose.
   */
  historyPreflightRefusal?: string;
  /**
   * Set when routing came out but `[model_providers.opencodex]` stayed (#4812).
   *
   * Distinct from `historyPreflightRefusal`, which means nothing was attempted at all.
   * This one means the config obligation WAS discharged, so a stop receipt must be
   * released rather than preserved.
   */
  retainedCodexProviderTable?: RetainedCodexProviderTable;
  artifacts: {
    config: CodexRestoreConfigResult;
    catalog: CodexRestoreCatalogResult;
    history: CodexRestoreHistoryResult;
  };
}

function failedHistoryRestore(
  reason?: CodexHistoryFailureReason,
  detail?: string,
  progress: { rows?: number; files?: number } = {},
): CodexRestoreHistoryResult {
  const rows = progress.rows ?? 0;
  const files = progress.files ?? 0;
  const changed = rows > 0 || files > 0;
  return {
    state: "failed",
    changed,
    ...(reason ? { reason } : {}),
    rows,
    files,
    ejectedRows: 0,
    message: reason === "permission"
      ? changed
        ? "Codex resume history changed but did NOT converge because permission was denied while finalizing the backup manifest; the manifest was retained for review and safe retry."
        : "Codex resume history could NOT be restored because permission was denied."
      : reason === "busy"
        ? changed
          ? "Codex resume history changed but did NOT converge because backup-manifest finalization remained busy; the manifest was retained for review and safe retry."
          : detail ?? "Codex resume history could NOT be restored — the Codex app appears to be holding the history database."
        : reason === "integrity"
          ? changed
            ? "Codex resume history changed but did NOT converge because the backup or target changed; the manifest was retained for review and safe retry."
            : "Codex resume history could NOT be restored because the backup or restore target failed integrity checks; unverified provider metadata was left unchanged."
        : detail
          ? `Codex resume history could NOT be restored: ${detail}`
          : "Codex resume history could NOT be restored; the reason was not recorded. Run 'ocx doctor'.",
  };
}

/**
 * Restore failure wording for a Worker outcome.
 *
 * Only a genuine busy result blames the Codex app. An unsafe-path refusal, an
 * unavailable coordinator database, a permission denial, or a dead/timed-out
 * worker is a different problem; the old collapse made every one of those read
 * as "the Codex app is holding the database" (issue #1191). `busy` and
 * `permission` keep the restore-specific sentence built by
 * `failedHistoryRestore`; every other reason reuses the single formatter so
 * the two modules cannot drift apart.
 */
export function failedHistoryRestoreFromOutcome(
  outcome: Extract<CodexHistoryJobOutcome, { kind: "blocked" | "failed" }>,
): CodexRestoreHistoryResult {
  if (outcome.kind === "blocked" && outcome.reason === "busy") return failedHistoryRestore("busy");
  if (outcome.kind === "failed" && outcome.historyFailureReason === "busy") {
    return failedHistoryRestore(
      "busy",
      describeHistoryJobFailure(outcome, "restore"),
      { rows: outcome.rows, files: outcome.files },
    );
  }
  if (outcome.kind === "failed" && outcome.historyFailureReason === "permission") {
    return failedHistoryRestore("permission", undefined, { rows: outcome.rows, files: outcome.files });
  }
  if (outcome.kind === "failed" && outcome.historyFailureReason === "integrity") {
    return failedHistoryRestore("integrity", undefined, { rows: outcome.rows, files: outcome.files });
  }
  return failedHistoryRestore(undefined, describeHistoryJobFailure(outcome, "restore"));
}

export function finishApprovedProviderRestore(result: CodexNativeRestoreResult, revalidateDesiredState = false): CodexNativeRestoreResult {
  const externalCatalogFailed = result.externalProvider && result.artifacts.catalog.state === "failed"
    && result.artifacts.config.state !== "failed";
  if ((!result.success && !externalCatalogFailed) || revalidateDesiredState && shouldSyncCodexOnStart(loadConfig())) return result;
  try {
    if (!restoreApprovedCodexProviders()) return result;
  } catch (error) {
    if (error instanceof CodexHomeOwnerRefusal) throw error;
    const message = `Approved Codex provider URL restoration failed: ${error instanceof Error ? error.message : String(error)}`;
    return { ...result, success: false, message: `${result.message} ${message}`, artifacts: {
      ...result.artifacts, config: { ...result.artifacts.config, state: "failed", action: "failed", message, ...retryHint(error) },
    } };
  }
  const message = "Approved Codex provider URLs restored; identity, other settings and history preserved.";
  return { ...result, message: result.externalProvider && result.success ? message : `${result.message} ${message}`, artifacts: {
    ...result.artifacts,
    config: { ...result.artifacts.config, state: result.artifacts.config.state === "partial" ? "partial" : "ok", changed: true,
      action: result.artifacts.config.changed ? result.artifacts.config.action : "approved-provider-restored",
      message: result.artifacts.config.state === "partial" ? `${result.artifacts.config.message} ${message}` : message },
  } };
}

/** "heldLock" is the config lock of a caller that waited for it. Without one every step here tries the lock once. */
function externalProviderRestoreResult(activeProvider: string, options: RestoreConfigOptions & { revalidateDesiredState?: boolean }, heldLock?: LockHandle): CodexNativeRestoreResult {
  const message = `External Codex provider ${tomlString(activeProvider)} preserved; no native restore was needed.`;
  const marker = defaultCodexCatalogPathForConfig(activeCodexConfigPath()) + ".preserved-hub";
  let catalog: CodexRestoreCatalogResult | undefined;
  let journalFailure: string | undefined;
  // A restore can have died while this waited for the lock, and what is finished below is that one.
  if (heldLock) options.settlesRestore = interruptedCodexRestoreId();
  try {
    // The journal can hold the only copy of what an interrupted connection or restore was replacing, so that goes back first.
    journalFailure = finishBeforeExternalRestore(() => guardedRestoreWrite(options, () => {}), heldLock) ?? undefined;
    if (heldLock) options.finishes = settledCodexChange();
    if (options.stopping) {
      if (!journalFailure) journalFailure = guardedRestoreWrite(options, () => cleanExternalProviderJournal(undefined, heldLock)) ?? undefined;
    } else if (!journalFailure) {
      const locked = withConfigWriteLockHeld(CODEX_CONFIG_PATH, heldLock, held => {
        beginCodexWriteSection(held);
        if (currentExternalCodexModelProvider() !== activeProvider) throw new Error("Codex provider changed during restore.");
        if (existsSync(marker)) catalog = restoreCodexCatalogArtifact(options.revalidateDesiredState === true, null, undefined, options, true);
        if (catalog?.state !== "failed" && !existsSync(marker)) guardedRestoreWrite(options, () => {
          const needed = removeJournalUnderOtherProvider(held);
          if (needed) throw new Error(needed);
          if (!journalIsMissing()) throw new Error("Journal removal did not complete.");
        });
      });
      if (!locked.ok) journalFailure = configWriteLockFailureMessage(locked);
    }
  } catch (error) {
    if (error instanceof CodexHomeOwnerRefusal || error instanceof StopRestoreOwnershipError
      || (options.stopping && !(error instanceof ConfigWriteContentChanged))) throw error;
    journalFailure = error instanceof Error ? error.message : String(error);
  }
  if (options.stopping && journalFailure) {
    // A stop does not fail over it. The evidence stays, and so does the report.
    options.finishes = options.settlesRestore = null;
    journalFailure = undefined;
  }
  return {
    success: !journalFailure && catalog?.state !== "failed",
    message: [message, catalog?.message, journalFailure].filter(Boolean).join(" "),
    externalProvider: activeProvider,
    artifacts: {
      config: journalFailure ? { state: "failed", changed: false, action: "failed", message: journalFailure, retryable: true }
        : { state: "skipped", changed: false, action: "external-provider-preserved", message },
      catalog: catalog ?? { state: "skipped", changed: false, removed: 0, kept: 0, path: null, message },
      history: { state: "skipped", changed: false, rows: 0, files: 0, ejectedRows: 0, message },
    },
  };
}

/** A foreign service claim is an authority boundary, including explicit CLI restore. */
function foreignOwnershipRestoreRefusal(message: string): CodexNativeRestoreResult {
  return {
    success: false,
    message: `Codex native restore refused: ${message}`,
    artifacts: {
      config: { state: "skipped", changed: false, action: "failed", message },
      catalog: { state: "skipped", changed: false, removed: 0, kept: 0, path: null, message },
      history: { state: "skipped", changed: false, rows: 0, files: 0, ejectedRows: 0, message },
    },
  };
}

function desiredEnabledRestoreSkip(): CodexNativeRestoreResult {
  const message = "Codex integration was re-enabled; native restore was skipped.";
  return skippedRestoreEnvelope(true, message);
}

/**
 * A sibling instance restores nothing: the journal, config and catalog are the live owner's.
 *
 * It has to be checked before anything else, not left to the desired-state re-reads below. Those
 * skip a restore when `shouldSyncCodexOnStart` says ON, and the sibling mark makes that gate
 * answer OFF, so without this the gate would read as "the user turned Codex off" and the restore
 * would replay the owner's journal.
 */
function siblingRestoreSkip(): CodexNativeRestoreResult | null {
  return siblingOfLivePort() === null ? null : skippedRestoreEnvelope(true, siblingSkipMessage());
}

/**
 * A schema-complete all-skipped envelope for outcomes decided before any
 * restore machinery runs. Every `restore --json` path must stay shape-stable
 * with `CodexNativeRestoreResult`; consumers never special-case early exits.
 */
export function skippedRestoreEnvelope(success: boolean, message: string): CodexNativeRestoreResult {
  return {
    success,
    message,
    artifacts: {
      config: { state: "skipped", changed: false, action: "owned-fields-stripped", message },
      catalog: { state: "skipped", changed: false, removed: 0, kept: 0, path: null, message },
      history: { state: "skipped", changed: false, rows: 0, files: 0, ejectedRows: 0, message },
    },
  };
}

/** Config was attempted and failed; downstream artifacts were never attempted. */
function failedConfigRestoreEnvelope(config: CodexRestoreConfigResult): CodexNativeRestoreResult {
  const result = skippedRestoreEnvelope(false, config.message);
  result.artifacts.config = config;
  if (config.restoredJournalCatalog) {
    const restored = config.restoredJournalCatalog;
    result.artifacts.catalog = { ...restored, state: "failed", changed: restored.removed > 0,
      path: restored.path, message: config.message };
  }
  return result;
}

/** Catalog recovery must finish before history can be touched; leave the evidence for retry. */
function failedCatalogRestoreEnvelope(
  config: CodexRestoreConfigResult,
  catalog: CodexRestoreCatalogResult,
): CodexNativeRestoreResult {
  const history: CodexRestoreHistoryResult = {
    state: "skipped", changed: false, rows: 0, files: 0, ejectedRows: 0,
    message: "Codex resume history restoration was skipped because catalog restoration failed; repair the catalog and retry.",
  };
  return {
    success: false,
    message: `${config.message} ${catalog.message} ${history.message}`,
    ...(config.retained ? { retainedCodexProviderTable: config.retained } : {}),
    artifacts: { config, catalog, history },
  };
}

/**
 * The history preflight refused, so nothing was attempted at all (#4718).
 *
 * The message is unchanged from what this path has always printed; the structured reason
 * is added beside it so a caller can act on the refusal without reading the prose.
 */
function historyPreflightRefusalEnvelope(historyError: string): CodexNativeRestoreResult {
  const result = skippedRestoreEnvelope(
    false,
    `Native restore refused: ${historyError}. Config, catalog, history and provenance were preserved.`,
  );
  result.historyPreflightRefusal = historyError;
  return result;
}

/**
 * How a restore may proceed given what the history preflight says.
 *
 * The preflight answers one question — may conversation history be rewritten — and this
 * translates it into the separate question the restore actually needs answered: may
 * OpenCodex routing come out of `config.toml`, and what has to stay if it does.
 */
export type RestoreHistoryDisposition =
  | { kind: "proceed" }
  | { kind: "stand-down"; retainProviderTable: boolean }
  | { kind: "refuse"; reason: string };

export function resolveRestoreHistoryDisposition(
  removeProviderTable: boolean | undefined,
  reason: string | null = preflightCodexHistoryInjection(false, false),
): RestoreHistoryDisposition {
  if (!reason) return { kind: "proceed" };
  // Every other reason still means the history state itself is wrong — a missing store, an
  // unreadable rollout, an integrity failure. Those keep the hard refusal and the
  // compensating rollback they have always had.
  if (reason !== HISTORY_RELABEL_STANDS_DOWN) return { kind: "refuse", reason };
  // The rows stay tagged `opencodex` either way, because the native writer owns them.
  // Retaining the table is what keeps those conversations openable; the explicit flag is
  // the user accepting that they will not be.
  return { kind: "stand-down", retainProviderTable: removeProviderTable !== true };
}

export interface RestoreConfigOptions {
  /** A stop restores local routing while preserving the catalog served to remote hub clients. */
  stopping?: boolean;
  /** Async stop shares one delay budget between config and catalog lock contention. */
  waitForCatalogRetry?: () => Promise<boolean>;
  /** Strip `[model_providers.opencodex]` too, accepting that tagged threads stop opening. */
  removeProviderTable?: boolean;
  /** Synchronous caller policy and exclusion, repeated at every async restore write boundary. */
  withWriteGuard?: <T>(write: () => T) => T;
  /** The caller settles the catalog itself, as a client disconnect does with the one from before the connection. */
  leaveCatalog?: boolean;
  /** An interrupted connection was undone before it replaced the profile, or its evidence was set aside. */
  keepProfile?: boolean;
  /** The interrupted connection this restore takes out. One that dies while it waits for its later steps is not its own. */
  finishes?: string | null;
  /** The same for an interrupted restore that a home of another provider needs no restore for. */
  settlesRestore?: string | null;
  /** The catalog to restore, read under the config lock once an interrupted connection was settled. */
  catalogPath?: string;
  /** Set by the entry points below, so overlapping restores keep their records apart. */
  operation?: CodexRestoreOperation;
}

function guardedRestoreWrite<T>(options: RestoreConfigOptions, write: () => T): T {
  return options.withWriteGuard ? options.withWriteGuard(write) : write();
}

/** After the files were put back. A record that cannot be written now must not hide why the restore failed. */
function undoRestoreRecord(options: RestoreConfigOptions): void {
  if (!options.operation) return;
  try { undoCodexRestore(options.operation); } catch (error) {
    console.warn(`[codex] the record of a restore that was taken back could not be closed yet: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Settle an interrupted connection before the restore decides anything, and refuse when nobody can tell what it wrote.
 * False: somebody else has the config lock. The journal is not settled then, so nothing may be read from it yet.
 */
function settleBeforeRestore(options: RestoreConfigOptions, held?: LockHandle): boolean {
  // Under another provider a stop leaves what it cannot finish, and does not fail over it. See externalProviderRestoreResult.
  if (options.stopping && !held && currentExternalCodexModelProvider()) { options.settlesRestore = interruptedCodexRestoreId(); return true; }
  let state: ReturnType<typeof settleInterruptedCodexChange>;
  try {
    state = held ? settleCodexChange(held) : settleInterruptedCodexChange(write => guardedRestoreWrite(options, write));
  } catch (error) {
    if (!(error instanceof ConfigWriteLockRefusal)) throw error;
    throw new CodexRestoreRefusal({ state: "failed", changed: false, action: "failed", retryable: error.retryable, message: error.message });
  }
  const stuck = stuckCodexEvidence(held !== undefined);
  if (stuck) throw new CodexRestoreRefusal({ state: "failed", changed: false, action: "failed", message: stuck });
  if (state === "busy") return false;
  if (state === "settled" && journalIsMissing()) options.keepProfile = true;
  options.finishes = settledCodexChange();
  if (held) options.catalogPath = catalogToRestore();
  else options.settlesRestore = interruptedCodexRestoreId();
  return true;
}

const configLockBusy = (): CodexRestoreRefusal =>
  new CodexRestoreRefusal({ state: "failed", changed: false, action: "failed", retryable: true, message: CONFIG_WRITE_LOCKED_MESSAGE });

/** The same for a caller that can wait. The lock can be held by this process, so waiting must not block it. */
async function settleBeforeRestoreAsync(options: RestoreConfigOptions): Promise<void> {
  const deadline = performance.now() + CONFIG_WRITE_LOCK_WAIT_MS;
  while (!settleBeforeRestore(options)) {
    if (performance.now() >= deadline) throw configLockBusy();
    await Bun.sleep(25);
  }
}

/**
 * Read before the config half: a successful journal restore DELETES the journal, and restoring the config can drop
 * `model_catalog_json`. Either one would hide the routed catalog we actually wrote (#1798).
 */
function catalogToRestore(): string {
  return journaledInjectedCatalogPath() ?? interruptedCodexRestore()?.catalogPath ?? readCodexCatalogPath();
}

interface PendingCatalogRestore {
  path: string;
  completeJournal?: boolean;
  progress?: CodexRestoreConfigResult["restoredJournalCatalog"];
}

/** Compared under catalog serialization so another Hub publication cannot replace the file mid-restore. */
function catalogVersion(path: string, mode: "marker" | "retry" | "repair" = "marker"): string | undefined {
  const file = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (mode !== "marker" && file && !file.isFile()) throw new Error("Cannot verify the catalog retry target.");
  if (!file?.isFile()) return;
  // Clearing the Windows read-only attribute advances ctime before the second rename.
  // For this one repair path, compare the exact bytes as well as identity, size and mtime.
  const revision = mode === "repair" ? Bun.SHA256.hash(readFileSync(path), "hex") : file.ctimeNs;
  return [file.dev, file.ino, file.birthtimeNs, revision, file.mtimeNs, file.size].join("/");
}

/** A field-level restore retains its unbound journal. Only the same post-restore state can retry. */
function captureCatalogRetryGuard(path: string): ((held: LockHandle) => void) | undefined {
  const stamp = (file: string) => {
    const version = catalogVersion(file, "retry");
    return version && version + "/" + configDigest(readFileSync(file, "utf8"));
  };
  try {
    const home = getCodexHome();
    const configPath = activeCodexConfigPath();
    const configTarget = resolveWriteTarget(configPath);
    const config = stamp(configTarget);
    const journal = stamp(JOURNAL_PATH);
    const repair = catalogReadOnlyRepairFor(path);
    const mode = repair?.platform === "win32" && repair.isReadOnly(path) ? "repair" : "retry";
    const catalog = catalogVersion(path, mode);
    return held => {
      const currentTarget = assertConfigWriteDestination(CODEX_CONFIG_PATH, held);
      assertCodexHomeOwner(home);
      if (getCodexHome() !== home || activeCodexConfigPath() !== configPath ||
          !samePath(currentTarget, configTarget) || catalogVersion(path, mode) !== catalog ||
          stamp(JOURNAL_PATH) !== journal || currentExternalCodexModelProvider() || stamp(currentTarget) !== config) {
        throw new Error("Codex routing or catalog changed while waiting. Catalog restoration was stopped.");
      }
    };
  } catch {
    // Missing evidence must not turn a transient lock into authorization to write later.
    return undefined;
  }
}

function removePreservationMarker(path: string): void {
  // Older builds wrote an empty directory without version evidence.
  if (lstatSync(path).isDirectory()) rmdirSync(path);
  else unlinkSync(path);
}

function pendingCatalogRestore(options: RestoreConfigOptions): PendingCatalogRestore | undefined {
  const configPath = activeCodexConfigPath();
  const defaultPath = defaultCodexCatalogPathForConfig(configPath);
  const path = !options.stopping && existsSync(defaultPath + ".preserved-hub") ? journaledInjectedCatalogPath() : null;
  return path && !sameCodexCatalogPath(configPath, path, defaultPath) ? { path } : undefined;
}

class CatalogRestoreReenabled extends Error {
  constructor(readonly config: CodexRestoreConfigResult) {
    super("Codex integration was re-enabled after configuration restore; catalog cleanup and history restoration were skipped.");
  }

  result(): CodexNativeRestoreResult {
    const result = skippedRestoreEnvelope(true, this.message);
    result.artifacts.config = this.config;
    if (this.config.retained) result.retainedCodexProviderTable = this.config.retained;
    return result;
  }
}

/** Caller holds the config lock. Publish the catalog under K, then retire its recovery evidence. */
function finishPendingCatalog(pending: PendingCatalogRestore, options: RestoreConfigOptions & { revalidateDesiredState?: boolean }, held: LockHandle, config: CodexRestoreConfigResult): void {
  const result = withCatalogWriteSerialization(getCodexHome(), permit => guardedRestoreWrite(options, () => {
    const clean = () => { pending.progress = restoreCodexCatalogWithPermit(permit, getCodexHome(), pending.path, true); };
    if (!options.revalidateDesiredState) return clean();
    withConfigMutationLockSync(() => {
      if (shouldSyncCodexOnStart(loadConfig())) throw new CatalogRestoreReenabled(config);
      clean();
    });
  }), { intent: "restore", writer: "codex-restore" });
  if (result.kind !== "completed") throw new Error(result.reason);
  guardedRestoreWrite(options, () => publishCodexArtifact(JOURNAL_PATH, held, (_path, hooks) => {
    if (!pending.completeJournal) return releaseJournalHomeBinding(hooks);
    removeJournal(hooks);
    if (!journalIsMissing()) throw new Error("Journal removal did not complete.");
  }));
}

function pendingCatalogFailure(error: unknown, pending: PendingCatalogRestore, config?: CodexRestoreConfigResult): CodexRestoreConfigResult {
  if (error instanceof CodexHomeOwnerRefusal || error instanceof StopRestoreOwnershipError || error instanceof CatalogRestoreReenabled) throw error;
  return { state: "failed", action: "failed", changed: config?.changed ?? false, retained: config?.retained, retryable: true, restoredJournalCatalog: pending.progress,
    message: `Could not finish journal-owned catalog restore: ${error instanceof Error ? error.message : String(error)}` };
}

/** The config/profile half of a native restore, reported as one artifact. */
function restoreCodexConfigInline(
  kind = "sync",
  options: RestoreConfigOptions = {},
  heldConfigWriteLock?: LockHandle,
  coordinatedCleanup?: PendingCatalogRestore,
): CodexRestoreConfigResult {
  /*
   * The whole config half — preimage capture, journal replay, removal, the
   * provider-table re-attach, and failure compensation — is ONE section of the
   * shared write lock. Splitting it let a foreign write land between the pieces
   * and left preimage compensation replaying over bytes that writer committed.
   */
  const execute = (held: LockHandle) => {
    const { result, preImages, cleanup } = guardedRestoreWrite(options, () => {
      beginCodexWriteSection(held);
      assertCodexHomeOwner(getCodexHome());
      beforeRestoreConfigForTests?.(kind);
      assertCodexHomeOwner(getCodexHome());
      settleBeforeRestore(options, held);
      const cleanup = heldConfigWriteLock ? coordinatedCleanup : pendingCatalogRestore(options);
      const preImages = captureCodexPreImages();
      return { preImages, cleanup, result: restoreCodexConfigInlineImpl(kind, options, held, cleanup) };
    });
    let outcome = result;
    if (!heldConfigWriteLock && cleanup && result.state !== "failed") {
      try {
        finishPendingCatalog(cleanup, options, held, result);
        result.restoredJournalCatalog = cleanup.progress;
      } catch (error) {
        // Once the catalog is published, restoring the old config would point it at
        // a cleaned catalog. Keep the matching config and journal for an explicit retry.
        if (cleanup.progress) return pendingCatalogFailure(error, cleanup, result);
        outcome = pendingCatalogFailure(error, cleanup);
      }
    }
    if (!heldConfigWriteLock && outcome.state !== "failed" && options.operation) noteCodexConfigRestored(options.operation);
    if (outcome.state === "failed") guardedRestoreWrite(options, () => {
      const compensated = restoreCodexPreImages(preImages, held);
      if (!compensated.complete) throw new CodexPartialWriteError(compensated.unrestored);
      undoRestoreRecord(options);
    });
    return outcome;
  };
  const locked = withConfigWriteLockHeld(CODEX_CONFIG_PATH, heldConfigWriteLock, execute);
  if (!locked.ok) {
    // Nothing was captured or written — there is nothing to compensate.
    return {
      state: "failed", changed: false, action: "failed",
      retryable: locked.error === "locked", message: configWriteLockFailureMessage(locked),
    };
  }
  return locked.value;
}

function restoreCodexConfigInlineImpl(
  kind: string,
  options: RestoreConfigOptions,
  heldConfigWriteLock: LockHandle,
  pending?: PendingCatalogRestore,
): CodexRestoreConfigResult {
  try {
    const disposition = resolveRestoreHistoryDisposition(options.removeProviderTable);
    if (disposition.kind === "refuse") {
      return { state: "failed", changed: false, action: "failed", message: `Codex configuration and journal preserved: ${disposition.reason}.` };
    }
    // Captured unconditionally, not only when the stand-down is already known.
    //
    // Two different paths need bytes that only exist before the write. The journal restore
    // replays the pre-injection config, which never contained our table, and then deletes
    // the journal. And Codex can paginate DURING the write: the post-write re-check below
    // then sees a stand-down that the pre-write check did not, at which point the table has
    // already been stripped and there is nothing left to read. Both are cheap to prevent
    // and impossible to repair afterwards, so the read happens once, here.
    //
    // The one caller that must not capture is the explicit removal flag: it is the user
    // accepting that tagged conversations stop opening.
    const capturedBlock = options.removeProviderTable === true ? null : readOcxProviderTableBlock();
    const unfinished = beginCodexRestore(heldConfigWriteLock, options.operation ?? {}, { catalogPath: journaledInjectedCatalogPath(), providerTable: capturedBlock });
    const keepUnmarkedTable = unfinished !== null && options.removeProviderTable !== true
      && existsSync(CODEX_CONFIG_PATH) && hasUnmarkedOcxProviderTable(readFileSync(CODEX_CONFIG_PATH, "utf-8"));
    const journal = restoreJournalState({ heldConfigWriteLock, deferRemoval: !!pending, undoable: true });
    if (journal.ownershipRefusal) throw new CodexHomeOwnerRefusal(journal.ownershipRefusal);
    if (journal.lockUnsafe) return { state: "failed", changed: false, action: "failed", retryable: false, message: journal.lockUnsafe };
    if (journal.lockBusy) {
      // Only reachable when this impl ran without a live held handle — the
      // outer section takes the file lock before anything else runs.
      return {
        state: "failed", changed: false, action: "failed",
        retryable: true, message: "Another process is writing Codex configuration right now. Retry shortly.",
      };
    }
    if (journal.unverified) {
      return {
        state: "failed", changed: false, action: "failed",
        message: "Codex journal recovery was not verified; current configuration files and the journal were preserved. Run ocx doctor to compare each file with its journal baseline.",
      };
    }
    if (journal.journalRetained) {
      // Whatever was written is put back like after every other failure here.
      return {
        state: "failed", changed: false, action: "failed", retryable: true,
        message: `Codex was not restored, because its journal could not be removed (${JOURNAL_PATH}). Check who may write there and which program has it open, then run ocx restore again.`,
      };
    }
    if (journal.profileRestoreFailed) {
      return {
        state: "failed", changed: false, action: "failed",
        message: "Codex profile could not be restored; native files and the journal binding were preserved.",
      };
    }
    assertCodexHomeOwner(getCodexHome());
    const restored = journal.configRestored
      ? { success: true, message: "Codex config restored from opencodex journal.", retainedProviderTable: undefined as string[] | undefined }
      : removeCodexConfig({
          preserveProfile: journal.profileRestored || journal.profileChanged || unfinished?.keepProfile === true || options.keepProfile === true,
          // The history question was resolved above; hand the answer down rather than making
          // the transform re-derive it, which refused the explicit-removal path outright.
          historyDisposition: keepUnmarkedTable ? "stand-down-retain" : disposition.kind === "stand-down"
            ? disposition.retainProviderTable ? "stand-down-retain" : "stand-down-remove"
            : "refuse-on-any",
          heldConfigWriteLock,
        });
    let retainedLines = restored.retainedProviderTable ?? null;
    if (restored.success) {
      // A successful journal/fallback write can race native history migration too.
      // Refuse here while preimage compensation and the remove transaction can roll back.
      // A stand-down observed now is the same stand-down that was already accounted for —
      // it must not undo a routing removal that has already reached disk.
      const settled = resolveRestoreHistoryDisposition(options.removeProviderTable);
      if (settled.kind === "refuse") {
        return { state: "failed", changed: false, action: "failed", message: `Codex configuration and journal preserved: ${settled.reason}.` };
      }
      // One re-attach covers three cases that all need the same bytes on disk: the journal
      // path, which wrote a config without our table; the migration race, where the strip ran
      // before anyone knew a table was needed; and the ordinary planned retention, where
      // `removeCodexConfig` already put it back and this is a no-op. Re-attaching is
      // idempotent — it checks for the table before appending — so the three do not have to
      // be told apart here.
      if (settled.kind === "stand-down" && settled.retainProviderTable && capturedBlock !== null) {
        retainedLines = retainOcxProviderTableOnDisk(capturedBlock, heldConfigWriteLock) ?? retainedLines;
      }
      // All native work and the final migration check succeeded. A field-level
      // fallback retains its snapshot, but no longer owns this Codex home.
      if (pending) pending.completeJournal = journal.complete;
      else {
        publishCodexArtifact(JOURNAL_PATH, heldConfigWriteLock, (_path, hooks) => releaseJournalHomeBinding(hooks));
      }
    }
    // Printed and not put back: without the earlier process nobody knows whether a person deleted it.
    if (restored.success && retainedLines === null && unfinished?.providerTable && disposition.kind === "stand-down" && disposition.retainProviderTable) {
      restored.message += ` Conversations tagged opencodex need this table, which the interrupted restore did not leave in config.toml. Add it yourself to open them:\n${unfinished.providerTable}`;
    }
    if (restored.success && retainedLines !== null) {
      return {
        state: "partial",
        changed: true,
        action: "routing-restored-provider-retained",
        message: journal.configRestored
          ? "Codex config restored from opencodex journal. Kept [model_providers.opencodex] so conversations already"
            + " tagged opencodex still open; remove it with 'ocx restore --remove-codex-provider-table'"
            + " (those conversations stop opening)."
          : restored.message,
        retained: {
          reason: HISTORY_RELABEL_STANDS_DOWN,
          lines: retainedLines,
          followUp: RETAINED_PROVIDER_TABLE_FOLLOW_UP,
        },
      };
    }
    return restored.success
      ? {
          state: "ok",
          changed: journal.configRestored || journal.profileRestored || journal.profileChanged || restored.message.startsWith("Removed"),
          action: journal.configRestored ? "journal-restored" : "owned-fields-stripped",
          message: restored.message,
        }
      : { state: "failed", changed: false, action: "failed", message: restored.message };
  } catch (error) {
    if (error instanceof CodexHomeOwnerRefusal) throw error;
    return {
      state: "failed", changed: false, action: "failed", message: error instanceof Error ? error.message : String(error),
      ...(error instanceof ConfigWriteContentChanged ? retryHint(error) : {}),
    };
  }
}

/**
 * The catalog half, always inside its own K acquisition.
 *
 * `journaledCatalogPath` must be captured by the CALLER, before the config half runs: a
 * successful journal restore deletes the journal, and a config restore can remove
 * `model_catalog_json`. Reading it here would be too late in both cases (#1798).
 */
function restoreCodexCatalogArtifact(
  revalidateDesiredState: boolean,
  journaledCatalogPath: string | null,
  additional: CodexRestoreConfigResult["restoredJournalCatalog"],
  options: RestoreConfigOptions = {},
  markerOnly = false,
  validateRetry?: () => void,
): CodexRestoreCatalogResult {
  if (options.leaveCatalog) {
    return { state: "skipped", changed: false, removed: 0, kept: 0, path: null, message: "The Codex catalog was left to the caller." };
  }
  const owningCodexHome = getCodexHome();
  const failurePath = options.stopping ? journaledCatalogPath ?? DEFAULT_CATALOG_PATH : DEFAULT_CATALOG_PATH;
  let cleanupStarted = false;
  let progress = { changed: (additional?.removed ?? 0) > 0, removed: additional?.removed ?? 0, kept: additional?.kept ?? 0 };
  try {
    const restored = withCatalogWriteSerialization(owningCodexHome, permit => guardedRestoreWrite(options, () => {
      // SQLite can report busy at COMMIT, after the file changes have taken effect.
      cleanupStarted = true;
      validateRetry?.();
      // A retained model_catalog_json still feeds native Codex after routing is removed.
      // Preserve only the unbound hub catalog that /v1/catalog needs across restarts.
      const defaultPath = defaultCodexCatalogPathForConfig(activeCodexConfigPath());
      const preserved = defaultPath + ".preserved-hub";
      if (options.stopping && loadConfig().runtimeRole === "hub" && journaledCatalogPath) {
        const path = activeCodexConfigPath();
        if (hasUnboundCodexCatalog(path) && sameCodexCatalogPath(path, journaledCatalogPath, defaultCodexCatalogPathForConfig(path))) {
          if (lstatSync(preserved, { throwIfNoEntry: false })?.isDirectory()) rmdirSync(preserved);
          atomicWriteFileNoFollowUnclaimed(preserved, catalogVersion(defaultPath) ?? "absent");
          return "hub" as const;
        }
      }
      if (revalidateDesiredState && shouldSyncCodexOnStart(loadConfig())) return null;
      if (!options.stopping && existsSync(preserved)) {
        const external = markerOnly || currentExternalCodexModelProvider() !== null;
        if (external) {
          const configPath = activeCodexConfigPath();
          const binding = readCodexCatalogBinding(configPath);
          if (!binding && !hasUnboundCodexCatalog(configPath)) throw new Error("Cannot verify the external provider's catalog binding.");
          // External handoff: a historical custom path identifies no particular file version.
          // Only the default marker can prove ownership. Follow the consumer's binding for
          // identity comparison only; never use it as a write destination.
          const boundFile = binding && statSync(binding, { bigint: true, throwIfNoEntry: false });
          const preservedFile = lstatSync(defaultPath, { bigint: true, throwIfNoEntry: false });
          if (binding && (sameCodexCatalogPath(configPath, binding, defaultPath)
              || (boundFile && preservedFile && boundFile.ino === preservedFile.ino && boundFile.dev === preservedFile.dev))) {
            removePreservationMarker(preserved);
            return additional ?? "adopted";
          }
        }
        const defaultSelected = !external && journaledCatalogPath && sameCodexCatalogPath(activeCodexConfigPath(), journaledCatalogPath, defaultPath);
        if (!defaultSelected) {
          const marker = lstatSync(preserved);
          const version = catalogVersion(defaultPath);
          if (!version || !marker.isFile() || marker.size > 256 || readFileSync(preserved, "utf8") !== version) {
            removePreservationMarker(preserved);
            return additional ?? "superseded";
          }
        }
        const result = restoreCodexCatalogWithPermit(permit, owningCodexHome, defaultPath, true);
        progress = { changed: progress.changed || result.removed > 0,
          removed: progress.removed + result.removed, kept: progress.kept + result.kept };
        removePreservationMarker(preserved);
        return additional ? { ...result, removed: result.removed + additional.removed, kept: result.kept + additional.kept } : result;
      }
      if (markerOnly) return "superseded" as const;
      const result = restoreCodexCatalogWithPermit(permit, owningCodexHome, journaledCatalogPath, false, validateRetry);
      progress = { changed: result.removed > 0, removed: result.removed, kept: result.kept };
      return result;
    }), { intent: "restore", writer: "codex-restore" });
    if (restored.kind === "unavailable") {
      return {
        state: "failed", ...progress, path: failurePath,
        ...(options.stopping && restored.reason === "busy" ? { retryable: !cleanupStarted } : {}),
        message: `Codex catalog could not be restored: ${restored.reason}.`,
      };
    }
    if (restored.value === "adopted") {
      return { state: "skipped", ...progress, path: DEFAULT_CATALOG_PATH, message: "External provider adopted the preserved catalog." };
    }
    if (restored.value === "superseded") {
      return { state: "skipped", ...progress, path: DEFAULT_CATALOG_PATH,
        message: "Preserved catalog version no longer matches; left the current default catalog alone." };
    }
    if (restored.value === "hub" || restored.value === null) {
      return {
        state: additional ? "ok" : "skipped", ...progress,
        path: additional?.path ?? (restored.value === "hub" ? journaledCatalogPath : null),
        message: restored.value === "hub"
          ? "Hub catalog preserved for remote clients."
          : "Codex integration was re-enabled; remaining catalog restoration was skipped.",
      };
    }
    return { state: "ok", changed: restored.value.removed > 0, ...restored.value, message: "Codex catalog restored." };
  } catch (error) {
    if (error instanceof CodexHomeOwnerRefusal || error instanceof StopRestoreOwnershipError) throw error;
    return {
      state: "failed", ...progress, path: failurePath,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Restore native Codex, running history in a Worker under H.
 *
 * On a coordinated home the config/profile restore happens INSIDE the Codex
 * write lock, publishing a `remove` transition — the same serialization inject
 * uses. Without it, an older restore could overwrite a config a concurrent
 * enable had just written under the lock, and then honestly report success
 * while desired intent said ON. The desired-state re-read under the lock turns
 * that lost race into the discriminated `desired_enabled` skip.
 */
export async function restoreNativeCodexAsync(
  options: RestoreConfigOptions & { revalidateDesiredState?: boolean } = {},
): Promise<CodexNativeRestoreResult> {
  if (codexHomeIsAbsent(getCodexHome())) return skippedRestoreEnvelope(true, "Codex config not found; no native restore was needed.");
  const sibling = siblingRestoreSkip();
  if (sibling) return sibling;
  let success = false;
  const operation: CodexRestoreOperation = {};
  options = { ...options, operation };
  try {
    assertCodexHomeOwner(getCodexHome());
    await settleBeforeRestoreAsync(options);
    const result = await restoreNativeCodexAsyncImpl(options);
    const finished = guardedRestoreWrite(options, () => finishApprovedProviderRestore(result, options.revalidateDesiredState));
    success = finished.success;
    if (success && finished.externalProvider) closeInterruptedCodexRestore(options.settlesRestore ?? null);
    if (success && (finished.externalProvider || finished.artifacts.config.state !== "skipped")) closeSettledCodexChange(options.finishes);
    return finished;
  } catch (error) {
    if (error instanceof CatalogRestoreReenabled) {
      success = true; // the files are done, and what is left of it is not wanted any more
      closeSettledCodexChange(options.finishes);
      return error.result();
    }
    if (error instanceof CodexHomeOwnerRefusal) return homeOwnerRestoreRefusal(error);
    if (!(error instanceof CodexRestoreRefusal)) throw error;
    return failedConfigRestoreEnvelope(error.config);
  } finally { endCodexRestore(operation, success); }
}

async function restoreNativeCodexAsyncImpl(
  options: RestoreConfigOptions & { revalidateDesiredState?: boolean },
): Promise<CodexNativeRestoreResult> {
  const activeProvider = currentExternalCodexModelProvider();
  if (activeProvider) {
    // External-provider courtesy: only the stale journal is removed. The
    // history worker must not launch — it would turn a read-mostly courtesy
    // result into a history mutation on a home we do not own.
    // The lock is waited for once, here. When it stays taken, the steps below find that out and say so.
    const configLock = await acquireConfigWriteLock(CODEX_CONFIG_PATH);
    try {
      // Another provider, or none, can have been chosen while this waited. With none the restore goes on below.
      const provider = configLock.ok ? currentExternalCodexModelProvider() : activeProvider;
      if (provider) return externalProviderRestoreResult(provider, options, configLock.ok ? configLock.handle : undefined);
    } finally { if (configLock.ok) releaseConfigWriteLock(configLock.handle); }
  }

  // `restore` normally honours a human request even when an unrelated
  // service-manager probe is unavailable. A recorded FOREIGN home is not an
  // unrelated probe: it is positive evidence another installation owns these
  // native artifacts, so do not create profile/claim locks before refusing.
  if (options.revalidateDesiredState) {
    const ownership = inspectNativeCodexOwnership();
    if (ownership.ownership === "foreign") return foreignOwnershipRestoreRefusal(ownership.reason);
    if (shouldSyncCodexOnStart(loadConfig())) return desiredEnabledRestoreSkip();
  }

  const disposition = resolveRestoreHistoryDisposition(options.removeProviderTable);
  if (disposition.kind === "refuse") return historyPreflightRefusalEnvelope(disposition.reason);
  // A stand-down spawns no history Worker. The preflight the Worker would run first has
  // already answered, and the rows stay tagged `opencodex` on purpose — which is exactly
  // why the provider table has to survive the config half.
  const historyStandsDown = disposition.kind === "stand-down";

  const eligibility = codexWriteCoordinationEligibility({
    coordinatorPath: () =>
      resolveCodexCoordinatorDatabasePath(resolveEffectiveUserIdentity(), getCodexHome()),
    residue: () => classifyNativeRoutedResidue(),
    integrationRecord: () => readIntegrationRecord(),
  });

  const catalogBefore = catalogToRestore();
  // The same for a coordinator without a row, which an interrupted first connection leaves: it cannot get one over the
  // routing that is about to go. The config lock alone still excludes every writer, as in the synchronous restore.
  const restoreUncoordinated = () => restoreCodexConfigInline("legacy-uncoordinated", options);
  let routedWithoutRow = false;
  let config: CodexRestoreConfigResult;
  let transitionReceipt: { nativeGeneration: number; currentTxId: string } | undefined;

  if (eligibility.kind === "coordinated" || eligibility.kind === "adopt") {
    /*
     * File lock BEFORE N — the same order injection takes. With the config
     * writes living inside the journal replay under the file lock, a restore
     * that took N first while a sibling held the file lock was the one
     * deliberate inversion; acquiring here first removes it.
     */
    const configLock = await acquireConfigWriteLock(CODEX_CONFIG_PATH);
    if (!configLock.ok) {
      config = {
        state: "failed",
        changed: false,
        action: "failed",
        retryable: configLock.error === "locked", message: configWriteLockFailureMessage(configLock),
      };
    } else try {
    beginCodexWriteSection(configLock.handle);
    // The restore has no candidate bytes to witness; freshness comes from the
    // filesystem reads and the desired-state re-read performed under the lock.
    const witness = { authoritySnapshotId: "codex-native-restore" };
    let rollback: ReturnType<typeof captureCodexPreImages> | undefined;
    const coordinated = await withCodexWriteLock(
      {
        timeoutMs: DEFAULT_INJECT_LOCK_TIMEOUT_MS,
        ...(eligibility.kind === "adopt" ? { adoption: { direction: "remove" as const } } : {}),
        onPostCallbackFailure: error => {
          if (!rollback || codexHomeOwnerBlocksCompensation(getCodexHome(), error)) return;
          const compensated = restoreCodexPreImages(rollback, configLock.handle);
          if (!compensated.complete) throw new CodexPartialWriteError(compensated.unrestored);
          undoRestoreRecord(options);
        },
        admitted: witness,
        readAdmissionUnderLock: () => witness,
      },
      (ctx) => guardedRestoreWrite(options, () => {
        assertCodexHomeOwner(getCodexHome());
        if (options.revalidateDesiredState && shouldSyncCodexOnStart(loadConfig())) {
          throw new CodexWriteLockSkipped("desired_enabled");
        }
        const published = ctx.coordinator.beginTransition(
          {
            nativeGeneration: ctx.expectation.nativeBefore,
            currentTxId: ctx.currentTxId,
          },
          {
            txId: ctx.expectation.txId,
            direction: "remove",
            authoritySnapshotId: ctx.admission.authoritySnapshotId,
            nextRetryAt: new Date().toISOString(),
          },
        );
        if (published.kind !== "updated") {
          throw new CodexWriteConflictError(
            `The Codex transition could not be published: ${published.kind}.`,
          );
        }
        settleBeforeRestore(options, configLock.handle);
        const pending = pendingCatalogRestore(options);
        const preImages = captureCodexPreImages();
        rollback = preImages;
        let restored: CodexRestoreConfigResult;
        try {
          restored = restoreCodexConfigInline(eligibility.kind, options, configLock.handle, pending);
          // Throw inside N so the published remove transition rolls back too.
          if (restored.state === "failed") throw new CodexRestoreRefusal(restored);
        } catch (error) {
          if (codexHomeOwnerBlocksCompensation(getCodexHome(), error)) throw error;
          const compensated = restoreCodexPreImages(preImages, configLock.handle);
          if (!compensated.complete) throw new CodexPartialWriteError(compensated.unrestored);
          undoRestoreRecord(options);
          throw error;
        }
        return {
          config: restored,
          pending,
          preImages,
          receipt: {
            nativeGeneration: ctx.expectation.nativeAfter,
            currentTxId: ctx.expectation.txId,
          },
        };
      }),
    );
    if (coordinated.status === "skipped") return desiredEnabledRestoreSkip();
    if (coordinated.status !== "acquired") {
      routedWithoutRow = coordinated.status === "refused" && coordinated.routedWithoutRow === true;
      config = {
        state: "failed",
        changed: false,
        action: "failed",
        message: coordinated.status === "busy"
          ? `Another process is writing Codex configuration right now (waited ${coordinated.waitedMs}ms). Retry shortly.`
          : `Codex configuration was not restored: ${coordinated.message}`,
      };
    } else {
      guardedRestoreWrite(options, () => recordCodexNativeTransactionProvenance(
        coordinated.value.preImages,
        coordinated.value.receipt.currentTxId,
      ));
      config = coordinated.value.config;
      const { pending } = coordinated.value;
      transitionReceipt = coordinated.value.receipt;
      if (pending) {
        try {
          finishPendingCatalog(pending, options, configLock.handle, config);
          config.restoredJournalCatalog = pending.progress;
        } catch (error) {
          config = pendingCatalogFailure(error, pending, config);
        }
      }
      if (config.state !== "failed" && options.operation) noteCodexConfigRestored(options.operation);
    }
    } finally {
      releaseConfigWriteLock(configLock.handle);
    }
    if (routedWithoutRow) {
      if (options.revalidateDesiredState && shouldSyncCodexOnStart(loadConfig())) return desiredEnabledRestoreSkip();
      config = restoreUncoordinated();
    }
  } else {
    // Legacy-uncoordinated (or unresolvable) homes keep the unserialized path
    // they have always had; restore is the escape hatch and must not strand
    // them. The plain re-read still honors an intervening re-enable.
    if (options.revalidateDesiredState && shouldSyncCodexOnStart(loadConfig())) {
      return desiredEnabledRestoreSkip();
    }
    config = restoreUncoordinated();
  }

  if (config.state === "failed") return failedConfigRestoreEnvelope(config);
  const journaledCatalogPath = options.catalogPath ?? catalogBefore;
  // A competing writer can replace the file before the first busy result reaches us.
  const validateRetry = options.stopping && options.waitForCatalogRetry
    ? captureCatalogRetryGuard(journaledCatalogPath) : undefined;
  guardedRestoreWrite(options, () => notifyCatalogPublication({ kind: "native-released", path: journaledCatalogPath }));
  const restoreHome = getCodexHome();
  const restoreCatalog = (validate?: () => void) => restoreCodexCatalogArtifact(
    options.revalidateDesiredState === true, journaledCatalogPath, config.restoredJournalCatalog, options, false, validate,
  );
  let catalog = restoreCatalog();
  while (catalog.retryable && validateRetry && await options.waitForCatalogRetry?.()) {
    if (getCodexHome() !== restoreHome || codexHomeIsAbsent(restoreHome) || siblingRestoreSkip()) break;
    guardedRestoreWrite(options, () => assertCodexHomeOwner(restoreHome));
    // Reacquire in config -> catalog order. Do not hold either lock over a delay.
    const retry = withConfigWriteLockHeld(CODEX_CONFIG_PATH, undefined, held =>
      restoreCatalog(() => validateRetry(held)));
    if (!retry.ok) {
      if (retry.error === "locked") continue;
      catalog = { ...catalog, retryable: false, message: configWriteLockFailureMessage(retry) };
      break;
    }
    catalog = retry.value;
  }
  if (catalog.state === "failed") return failedCatalogRestoreEnvelope(config, catalog);
  // Catalog failures are artifact results; a caller-policy refusal must also stop later work.
  guardedRestoreWrite(options, () => {});
  // Re-asked after the config half, because the store can paginate mid-transaction. Deciding
  // the history job from the pre-write answer alone would spawn a Worker whose own preflight
  // is now guaranteed to refuse, and report that refusal as a restore failure on a home that
  // was in fact restored.
  const historyStoodDown = historyStandsDown
    || resolveRestoreHistoryDisposition(options.removeProviderTable).kind === "stand-down";
  const outcome: CodexHistoryJobOutcome = historyStoodDown
    ? { kind: "skipped" }
    : await runCodexHistoryJob({
      ...resolveCodexHistoryJobTarget(),
      ...(options.revalidateDesiredState ? { expectedDesiredEnabled: false } : {}),
      ...(options.withWriteGuard ? { guardStopOwnership: true } : {}),
      operation: deriveCodexHistoryOperation({ direction: "restore", resumeHistory: true, legacyMode: false }),
    });
  if (outcome.kind === "failed" && outcome.restoreBoundary) {
    // Preserve the Worker's observed refusal even if the connection changes again
    // before the parent resumes. The parent guard latches this typed boundary.
    const boundary = outcome.restoreBoundary;
    guardedRestoreWrite(options, () => { throw new StopRestoreOwnershipError(boundary); });
  }
  if (transitionReceipt) {
    resolveCodexHistoryTransition(transitionReceipt, outcome);
  }
  const history: CodexRestoreHistoryResult = historyStoodDown
    ? {
        state: "skipped", changed: false, rows: 0, files: 0, ejectedRows: 0,
        message: `Codex resume history was left to Codex's native writer (${HISTORY_RELABEL_STANDS_DOWN});`
          + " existing threads keep the provider they are tagged with and no rollout byte was read or written.",
      }
    : outcome.kind === "converged"
    ? {
        state: "ok", changed: outcome.rows > 0 || outcome.files > 0, rows: outcome.rows, files: outcome.files, ejectedRows: 0,
        message: outcome.rows > 0
          ? `Resume history metadata restored from opencodex backup (${outcome.rows} thread(s)); original providers preserved.`
          : "No backed-up resume-history metadata was pending; untracked routed history was left unchanged.",
      }
    : outcome.kind === "skipped"
      ? { state: "skipped", changed: false, rows: 0, files: 0, ejectedRows: 0, message: "Codex resume history was skipped." }
      : outcome.kind === "blocked" && (outcome.reason === "desired_disabled" || outcome.reason === "desired_enabled")
        ? {
            state: "skipped", changed: false, rows: 0, files: 0, ejectedRows: 0,
            message: outcome.reason === "desired_disabled"
              ? "Codex integration was disabled; history restoration was skipped."
              : "Codex integration was enabled; history restoration was skipped.",
          }
      : outcome.kind === "blocked" || outcome.kind === "failed"
        ? failedHistoryRestoreFromOutcome(outcome)
        : failedHistoryRestore();
  const base = catalog.removed > 0
    ? `${config.message} Catalog restored to ${catalog.kept} native model(s) (dropped ${catalog.removed} proxy-routed).`
    : config.message;
  const success = history.state !== "failed";
  // A stood-down relabel is not a failure, but it is something the operator has to be told:
  // their existing conversations keep the provider they are tagged with, and nothing will
  // ever change that from this side. Printing only the config half would be the same
  // partial-success-reported-as-success problem this change exists to end.
  const historyNote = history.state === "failed"
    ? ` ⚠️ ${history.message}`
    : historyStoodDown ? ` ${history.message}` : "";
  return {
    success,
    message: `${base}${historyNote}`,
    ...(config.retained ? { retainedCodexProviderTable: config.retained } : {}),
    artifacts: { config, catalog, history },
  };
}

function homeOwnerRestoreRefusal(error: CodexHomeOwnerRefusal): CodexNativeRestoreResult {
  return { ...skippedRestoreEnvelope(false, error.message), ownershipRefusal: error.reason };
}

export function restoreNativeCodex(
  options: RestoreConfigOptions & { skipHistory?: boolean; revalidateDesiredState?: boolean } = {},
): CodexNativeRestoreResult {
  if (codexHomeIsAbsent(getCodexHome())) return skippedRestoreEnvelope(true, "Codex config not found; no native restore was needed.");
  const sibling = siblingRestoreSkip();
  if (sibling) return sibling;
  let success = false;
  const operation: CodexRestoreOperation = {};
  options = { ...options, operation };
  try {
    assertCodexHomeOwner(getCodexHome());
    if (!settleBeforeRestore(options)) throw configLockBusy();
    const result = restoreNativeCodexImpl(options);
    const finished = guardedRestoreWrite(options, () => finishApprovedProviderRestore(result, options.revalidateDesiredState));
    success = finished.success;
    if (success && finished.externalProvider) closeInterruptedCodexRestore(options.settlesRestore ?? null);
    if (success && (finished.externalProvider || finished.artifacts.config.state !== "skipped")) closeSettledCodexChange(options.finishes);
    return finished;
  } catch (error) {
    if (error instanceof CodexRestoreRefusal) return failedConfigRestoreEnvelope(error.config);
    if (error instanceof CatalogRestoreReenabled) {
      success = true; // the files are done, and what is left of it is not wanted any more
      closeSettledCodexChange(options.finishes);
      return error.result();
    }
    if (error instanceof CodexHomeOwnerRefusal) return homeOwnerRestoreRefusal(error);
    throw error;
  } finally { endCodexRestore(operation, success); }
}

function restoreNativeCodexImpl(
  options: RestoreConfigOptions & { skipHistory?: boolean; revalidateDesiredState?: boolean } = {},
): CodexNativeRestoreResult {
  const activeProvider = currentExternalCodexModelProvider();
  if (activeProvider) {
    return externalProviderRestoreResult(activeProvider, options);
  }
  if (options.revalidateDesiredState && shouldSyncCodexOnStart(loadConfig())) {
    return desiredEnabledRestoreSkip();
  }
  const disposition = resolveRestoreHistoryDisposition(options.removeProviderTable);
  if (disposition.kind === "refuse") return historyPreflightRefusalEnvelope(disposition.reason);
  const historyStandsDown = disposition.kind === "stand-down";
  const catalogBefore = catalogToRestore();
  const config = restoreCodexConfigInline("sync", options);
  if (config.state === "failed") return failedConfigRestoreEnvelope(config);
  const journaledCatalogPath = options.catalogPath ?? catalogBefore;
  guardedRestoreWrite(options, () => notifyCatalogPublication({ kind: "native-released", path: journaledCatalogPath }));
  // Same mid-transaction pagination re-check as the async path.
  const historyStoodDown = historyStandsDown
    || resolveRestoreHistoryDisposition(options.removeProviderTable).kind === "stand-down";
  const catalog = restoreCodexCatalogArtifact(options.revalidateDesiredState === true, journaledCatalogPath, config.restoredJournalCatalog, options);
  if (catalog.state === "failed") return failedCatalogRestoreEnvelope(config, catalog);
  guardedRestoreWrite(options, () => {});
  // Design B (loopback) steady state: threads are already tagged openai, so prove the
  // no-op with a readonly probe instead of write-opening a DB the Codex app may hold
  // (Windows: WAL writer lock -> seconds of stalling + a false warning on every stop).
  // Legacy (non-loopback) installs keep the unconditional write-open restore.
  let skipWhenProvablyNoop = false;
  try {
    skipWhenProvablyNoop = !shouldInjectApiAuthHeader(loadConfig());
  } catch {
    /* unreadable config: keep the conservative write-open restore */
  }
  // `skipHistory` is how the async wrapper takes this work for itself: the
  // native files come down here, and history runs in the Worker under H.
  let historyLockFailure: CodexRestoreHistoryResult | undefined;
  const rawHistory = options.skipHistory || historyStoodDown
    ? { rows: 0, files: 0 }
    : (() => {
        const target = resolveCodexHistoryJobTarget();
        const restore = () => syncCodexHistoryProvider("openai", target.canonicalStateDbPath, target.canonicalBackupPath, {
          skipWhenProvablyNoop, withWriteGuard: options.withWriteGuard,
        });
        if (!options.withWriteGuard) return restore();
        const locked = withHistoryWriteSerialization(target.canonicalCodexHome, target.canonicalStateDbPath, () =>
          restore());
        if (locked.kind === "completed") return locked.value;
        // H availability says nothing about connection ownership; Grok must still clean up.
        historyLockFailure = failedHistoryRestoreFromOutcome({ kind: "blocked", reason: locked.reason });
        return { rows: 0, files: 0 };
      })();
  const history: CodexRestoreHistoryResult = historyStoodDown
    ? {
        state: "skipped", changed: false, rows: 0, files: 0, ejectedRows: 0,
        message: `Codex resume history was left to Codex's native writer (${HISTORY_RELABEL_STANDS_DOWN});`
          + " existing threads keep the provider they are tagged with and no rollout byte was read or written.",
      }
    : options.skipHistory
    ? { state: "skipped", changed: false, rows: 0, files: 0, ejectedRows: 0, message: "History restoration runs asynchronously." }
    : historyLockFailure ?? (rawHistory.failed
      ? failedHistoryRestore(rawHistory.failureReason, undefined, rawHistory)
      : {
          state: "ok",
          changed: rawHistory.rows > 0 || rawHistory.files > 0 || (rawHistory.ejectedRows ?? 0) > 0,
          rows: rawHistory.rows,
          files: rawHistory.files,
          ejectedRows: rawHistory.ejectedRows ?? 0,
          message: rawHistory.rows > 0
            ? `Resume history metadata restored from opencodex backup (${rawHistory.rows} thread(s)); original providers preserved.`
            : "No backed-up resume-history metadata was pending; untracked routed history was left unchanged.",
        });
  const message = catalog.removed > 0
    ? `${config.message} Catalog restored to ${catalog.kept} native model(s) (dropped ${catalog.removed} proxy-routed).`
    : config.message;
  return {
    success: history.state !== "failed",
    message: historyStoodDown ? `${message} ${history.message}` : message,
    ...(config.retained ? { retainedCodexProviderTable: config.retained } : {}),
    artifacts: { config, catalog, history },
  };
}
