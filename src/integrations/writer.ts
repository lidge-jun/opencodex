/**
 * Apply, disable and restore an opencodex provider block in a client's config.
 *
 * Everything here exists to keep one promise: a toggle can always be undone.
 * That means every mutation snapshots first, writes atomically, and journals
 * what it did — and that a mutation refuses rather than guesses whenever the
 * file is not in a state we can reason about. A disable that deletes work the
 * user did after us would be worse than never shipping the feature.
 *
 * Design of record: devlog/_fin/260802_client_toggle_api/030 and 031.
 */
import { accessSync, constants, existsSync, rmdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { createClineIO, ClineTransactionError, listClineMarkers } from "./cline-io";
import { clientFileIO } from "./client-file-io";
import { serializeClineDocument, preserveClineSelection } from "./cline-document";
import { basename, dirname } from "node:path";
import { EXPORT_CLIENTS, type ExportModel, type ManagedContribution } from "../clients/config-export";
import { shouldInjectApiAuthHeader } from "../codex/inject";
import { detachedConfigSnapshot } from "../config/admitted-identity";
import { copyPlainData } from "../lib/plain-data";
import type { OcxConfig } from "../types";
import { IntegrationWriteSizeError, PARSE_FAILED, defaultIntegrationIO, loadTarget, parseConfig, type IntegrationIO } from "./config-io";
import { inspectKiloCandidates } from "./kilo-candidates";
import {
  fingerprint,
  canonicalContribution,
  fragmentPathsOf,
  semanticContribution,
  type OwnershipRecord,
} from "./ownership";
import {
  protectedContributionFingerprint,
  fragmentFingerprintsOf,
  refreshablePathsOf,
  semanticProtectedContributionFingerprint,
} from "./ownership-policy";
import { AmbiguousSelectorError, createdContainerPaths, mergeContribution, parseSegment, removeFragments } from "./merge";
import {
  INTEGRATION_CLIENTS,
  assertDroidPathsUnambiguous,
  isLoopbackOnly,
  resolveIntegrationPaths,
  type ResolvedIntegrationPaths,
  restoreOwnershipCollision,
  type IntegrationClientId,
} from "./registry";
import { declaredIntegrationTarget, type IntegrationTarget } from "./target";
import { buildIntegrationContribution, exportContextOf, qoderLegacyCatalogConflict } from "./state";
import type { IntegrationState } from "./state";
import { serializeDocument, UnserializableValueError, type TargetFormat } from "./serialize";
import { ClientPathError } from "../clients/config-export";
import { hermesRefreshRefusal } from "./hermes-refresh";
import { supportsAliasModelNames } from "../clients/config-export/model-names";
import { staleModelNameRefusal } from "./model-name-guard";
import { namesProxy } from "./moved-entry";
import { matchesOperationResult, newOpId, pendingOperationKey, type JournalEntry, type PendingOperationFile } from "./journal";
import { entriesElsewhereRefusal, observeIntegration, restoreStoreDirectoryRefusal, type IntegrationWriteInput, type RefusalReason } from "./mutation-plan";
import { createIntegrationStateStore, type IntegrationStateStore } from "./store";
import { settlePendingOperation } from "./recovery";
import {
  patchYamlFragmentSource,
  sourcePrunableYamlContainers,
  yamlFragmentUnsupportedStyle,
} from "./omp-yaml-source";
import { missingLineEndFingerprint, patchSource } from "./source-patch";

/**
 * "comments or formatting" used to be the only refusal this path could report.
 * For a flow-style container that names a cause which is not in the file, and
 * DSH writes that shape itself, so the misdirection was routine rather than
 * exotic: users went looking for a comment that was never there (#4260).
 */
function yamlRefusalReason(
  source: string,
  path: readonly string[],
  configPath: string,
  outcome: string,
): string {
  if (yamlFragmentUnsupportedStyle(source, path)) {
    return `${configPath} writes ${path.join(".")} as a flow mapping or sequence, a YAML style opencodex will not re-render, so ${outcome}`;
  }
  return `${configPath} uses YAML source opencodex cannot patch without risking unrelated comments or formatting, so ${outcome}`;
}
import {
  defaultIntegrationWriterLockSeams, IntegrationWriterLockBusyError, IntegrationWriterLockIOError, withIntegrationWriterLock,
  type IntegrationWriterLockSeams,
} from "./writer-lock";
import { isMissingPathError } from "../config/atomic-write";
import { withConfigDirHardeningSettled } from "../config/paths";
import { WindowsSecretAclSettleTimeoutError } from "../lib/windows-secret-acl";
import { clientWriteRefusal } from "../features/kill-switches";

/**
 * Owned by the planner so a plan can report a refusal without depending on the writer, and
 * re-exported here because this module was its original home and every caller imports it from
 * the writer.
 */
export type { IntegrationWriteInput, RefusalReason };

export interface WriteOk {
  ok: true;
  changed: boolean;
  state: IntegrationState;
  clientId: IntegrationClientId;
  opId?: string;
  message: string;
}

export interface WriteRefused {
  ok: false;
  reason: RefusalReason;
  state: IntegrationState;
  clientId: IntegrationClientId;
  message: string;
  /** Absolute path of a recoverable snapshot, when one exists. */
  snapshotPath?: string;
  /** True when compensation itself failed and the file is intermediate. */
  residual?: boolean;
}

export type WriteOutcome = WriteOk | WriteRefused;

export interface IntegrationRestoreInput extends IntegrationWriteInput {
  opId: string;
  confirmDrift?: boolean;
}

function refuse(
  clientId: IntegrationClientId,
  reason: RefusalReason,
  state: IntegrationState,
  message: string,
  snapshotPath?: string,
): WriteRefused {
  return { ok: false, reason, state, clientId, message, ...(snapshotPath ? { snapshotPath } : {}) };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface CommitArgs {
  io: IntegrationIO;
  store: IntegrationStateStore;
  clientId: IntegrationClientId;
  configPath: string;
  before: string | null;
  nextText: string | null;
  record: OwnershipRecord | null;
  priorRecord: OwnershipRecord | null;
  entry: JournalEntry;
  state: IntegrationState;
  snapshotPath?: string;
  /** For a change that only gives up the ownership: why it must not go after all, or null. */
  retirementRefusal?: () => string | null;
}

/** The client file stays as it is, and only its ownership is given up. */
const keepsClientFile = ({ before, nextText, record }: CommitArgs): boolean => before === nextText && record === null;

/**
 * Pending file, client file, ownership record, journal row, and the pending file goes again.
 *
 * The row is last on purpose: a record without a row is a thin history, while
 * a row without a record would advertise an operation the classifier cannot
 * corroborate. If either bookkeeping step fails we put the file back AND
 * restore the ownership the operation replaced.
 *
 * The pending file is for a process that dies between two of these steps:
 * whoever locks the client file next settles the change from it
 * (recovery.ts). Cline replaces two files and brings its own marker.
 */
function commit(args: CommitArgs): WriteOutcome {
  const { io, clientId, configPath } = args;
  if (!io.beginTransaction) {
    try {
      args.store.beginPendingOperation(args);
    } catch (error) {
      return refuseUnused(args, `${configPath} was left alone, because the change could not be recorded first: ${messageOf(error)}`);
    }
  }
  let transactionStarted = false;
  try {
    if (io.beginTransaction) {
      io.beginTransaction(args);
      transactionStarted = true;
    }
    if (keepsClientFile(args)) { /* No write, so nothing the person saves meanwhile can be lost. */ }
    else if (args.nextText === null) io.removeFile(configPath, args.before);
    else {
      io.mkdirp(dirname(configPath));
      io.writeText(configPath, args.nextText, args.before);
    }
  } catch (error) {
    if (transactionStarted) return compensate(args, error, "could not write both Cline files");
    if (!io.beginTransaction && !endUnwrittenOperation(args)) {
      return {
        ...refuse(clientId, "write_failed", args.state,
          `${messageOf(error)}; ${configPath} may already hold the change. The next change to ${clientId} settles it.`, args.snapshotPath),
        residual: true,
      };
    }
    if (error instanceof IntegrationWriteSizeError && args.snapshotPath) {
      return refuseUnused(args, messageOf(error));
    }
    return refuse(clientId, "write_failed", args.state, messageOf(error), args.snapshotPath);
  }
  try {
    const refusal = keepsClientFile(args) ? args.retirementRefusal?.() ?? null : null;
    if (refusal !== null) {
      finish(args);
      return refuseUnused({ ...args, state: "conflict" }, refusal, "conflict");
    }
    if (args.record) io.putRecord(args.record);
    else io.dropRecord(clientId);
  } catch (error) {
    return compensate(args, error, "could not record ownership");
  }
  try {
    io.appendJournal(args.entry);
  } catch (error) {
    return compensate(args, error, "could not append the journal row");
  }
  finish(args);
  return {
    ok: true,
    changed: true,
    state: args.state,
    clientId,
    opId: args.entry.opId,
    message: "ok",
  };
}

/** Refuse a change that never touched the client file, and drop the backup it does not need. */
function refuseUnused(args: CommitArgs, message: string, reason: RefusalReason = "write_failed"): WriteRefused {
  if (args.snapshotPath) {
    try {
      args.store.discardUncommittedSnapshot(args.clientId, args.entry.opId);
    } catch (cleanupError) {
      return refuse(args.clientId, "write_failed", args.state,
        `${message}; could not remove the unused backup: ${messageOf(cleanupError)}`, args.snapshotPath);
    }
  }
  return refuse(args.clientId, reason, args.state, message);
}

/** After a failed write: true when the client file still holds the old text, so nothing is left to recover. */
function endUnwrittenOperation(args: CommitArgs): boolean {
  try {
    const current = args.io.readText(args.configPath);
    if (current.kind === "failed" || (current.kind === "text" ? current.text : null) !== args.before) return false;
  } catch {
    // A guarded IO refuses a directory that was replaced meanwhile. What the file holds is unknown.
    return false;
  }
  finish(args);
  return true;
}

/** Nothing is left to recover. A pending file that cannot be removed is recognized as settled by its next reader. */
function finish(args: CommitArgs): void {
  if (args.io.beginTransaction) args.io.finishTransaction?.();
  else try { args.store.endPendingOperation(args.entry); } catch { /* see above */ }
}

function compensate(args: CommitArgs, cause: unknown, what: string): WriteRefused {
  const { io, clientId, configPath } = args;
  try {
    if (keepsClientFile(args)) { /* Never written. */ }
    else if (args.before === null) io.removeFile(configPath, args.nextText);
    else io.writeText(configPath, args.before, args.nextText);
    if (args.priorRecord) io.putRecord(args.priorRecord);
    else io.dropRecord(clientId);
  } catch {
    // Say so. A false "rolled back" is worse than the original error, because
    // the user would stop looking for the file we left half-written.
    return {
      ok: false,
      reason: "write_failed",
      state: args.state,
      clientId,
      residual: true,
      ...(args.snapshotPath ? { snapshotPath: args.snapshotPath } : {}),
      message: `${what}, and the change could not be rolled back. The file or its ownership record is in an intermediate state; the backup is at ${args.snapshotPath ?? "(none)"}.`,
    };
  }
  finish(args);
  return refuse(clientId, "write_failed", args.state, `${what}; the change was rolled back. Cause: ${messageOf(cause)}`, args.snapshotPath);
}

function snapshotAbsPath(store: IntegrationStateStore, entry: JournalEntry): string | undefined {
  const snapshot = store.readSnapshot(entry);
  return snapshot.kind === "stored" ? snapshot.path : undefined;
}

function sourceRefusalReason(format: TargetFormat, configPath: string, outcome: string): string {
  if (format === "toml") {
    return `${configPath} keeps opencodex's tables in a layout opencodex cannot edit without rewriting the whole file, so ${outcome}. `
      + "Move them back to their own [providers.opencodex] and [models.\"opencodex/…\"] tables, or remove them, and try again.";
  }
  return `${configPath} has a comment inside an opencodex entry, or an entry of the same name twice, so ${outcome}. `
    + "Move the comment out of the entry or remove the second entry, and try again.";
}

function sourcePreservingFragmentValue(
  contribution: ManagedContribution,
  path: readonly string[],
): unknown | undefined {
  const fragment = contribution.fragments.find(item => (
    item.path.length === path.length
    && item.path.every((key, index) => key === path[index])
  ));
  return fragment?.value;
}

/**
 * Mutation's view of the shared observation.
 *
 * The read, parse and classify live in the planner so a preview and the mutation it authorizes
 * cannot disagree. Mutation keeps the effects a preview must not have: pending-prune maintenance
 * and Cline transaction recovery both write. Translating the planner's refusal into WriteRefused
 * here keeps the planner free of any dependency on this module's result type.
 */
type Observed = Extract<ReturnType<typeof observeIntegration>, { failed: undefined }>;

function preflight(input: IntegrationWriteInput, operation: "apply" | "disable") {
  const observed = observeIntegration(input, { maintenance: true, recover: true }, operation);
  if (!observed.failed) return observed;
  const { reason, state, message, snapshotPath, residual } = observed.failed;
  const refused = refuse(input.clientId, reason, state, message, snapshotPath);
  return { failed: residual ? { ...refused, residual: true } : refused } as const;
}

/**
 * How a conflicted document is treated.
 *
 * `refuse` is the default and the only behavior that existed: a conflict means
 * something we did not write occupies our paths, or our own block was edited,
 * and guessing which one the user meant to keep is how a toggle deletes work.
 *
 * `overwrite` is the explicit escape hatch. It is never reached by a plain
 * apply -- the caller has to ask for it by name -- because the whole value of
 * the refusal is that it cannot be triggered by accident.
 */
type ConflictPolicy = "refuse" | "overwrite";

function applyOrRefreshIntegration(
  input: IntegrationWriteInput,
  allowAbsent: boolean,
  conflictPolicy: ConflictPolicy = "refuse",
): WriteOutcome {
  const pre = preflight(input, "apply");
  if (pre.failed) return pre.failed;
  const { store, io, clientId, exportSpec, target, configPath, detectDir, before, parsed, contribution, record, classified } = pre;
  const off = clientWriteRefusal();
  if (off) return refuse(clientId, "write_failed", classified.state, off);

  // The detect directory preflight already resolved, so it cannot name a
  // different account than the config path this operation is about to write.
  if (io.statKind(detectDir) !== "dir") {
    return refuse(clientId, "not_installed", "absent", `${clientId} is not installed`);
  }
  if (isLoopbackOnly(clientId) && shouldInjectApiAuthHeader(input.config)) {
    return refuse(clientId, "non_loopback", classified.state,
      `The generated ${clientId} integration is loopback-only and does not emit the admission header a non-loopback bind requires. Give it loopback access instead, through a tunnel or a local forwarder.`);
  }
  if (clientId === "droid" && contribution.fragments.length === 0) {
    return refuse(clientId, "unsafe", classified.state, "Factory Droid has no addressable models in the selected catalog");
  }
  /*
   * The write would land, and nothing would read it.
   *
   * This is deliberately a refusal rather than a warning attached to a success.
   * The file is writable, our block merges cleanly, and the ownership record
   * that follows would describe a real state of a real file — which is exactly
   * how the original defect stayed invisible: every check the integration runs
   * passed, the journal recorded a correct apply, and no model ever appeared in
   * the client (#5348). Reporting the operation as done is the part that is
   * wrong, so the operation does not report at all.
   *
   * Reached only when the store cannot be written: either this project's block
   * is still in the config file, where removing it is the way forward, or the
   * store is not a document whose shape has been observed. Where the store can
   * be written the operation targets it and never arrives here.
   *
   * Apply, overwrite and refresh only. Disable removes bytes this project put
   * in this file, and that removal is as effective as it ever was.
   */
  if (target.ineffective !== null) {
    const readsFrom = target.ineffective.store;
    const fallback = `Add the proxy as a provider in ${clientId}'s own settings instead; \`ocx export --client ${clientId}\` prints the model list to copy.`;
    return refuse(clientId, "superseded_store", classified.state,
      target.ineffective.why === "owned-config-file"
        ? `${clientId} now reads its providers from ${readsFrom}, and opencodex still has a block in ${configPath}, which it no longer reads. Disable the ${clientId} integration to remove that block, then enable it again to write ${readsFrom}.`
        : target.ineffective.why === "missing-store"
          ? `${clientId} reads its providers from ${readsFrom}, which does not exist. ${clientId} renames ${configPath} away and imports it on its next start, so opencodex will not write there. ${target.ineffective.remedy ?? fallback}`
        : readsFrom === configPath
          ? `opencodex does not recognise the schema of ${readsFrom}, the file ${clientId} reads its providers from, so it will not merge into it. ${fallback}`
          : `${clientId} now reads its providers from ${readsFrom}, whose schema opencodex does not recognise, so writing ${configPath} would change nothing it loads. ${fallback}`);
  }
  if (classified.state === "conflict") {
    if (qoderLegacyCatalogConflict(parsed, record, contribution)) {
      return refuse(clientId, "conflict", "conflict",
        `${configPath} lists an opencodex model in modelConfigs.customModels that opencodex did not write; Qoder rejects the opencodex provider while that row exists, so remove or rename it first`);
    }
    if (conflictPolicy === "refuse") {
      return refuse(clientId, "conflict", "conflict",
        classified.reason === "foreign-edit"
          ? `${configPath} changed after opencodex wrote it`
          : clientId === "gemini-cli"
            ? `Gemini CLI already has an endpoint of its own in ${configPath}, or another sign-in mode in settings.json beside it`
            : `${configPath} already contains an opencodex block we did not write`);
    }
    /*
     * The caller asked for the overwrite explicitly, so the merge below runs
     * against the document as it stands and our block replaces whatever holds
     * our paths. Everything that makes it recoverable is shared with apply --
     * the snapshot, the atomic write, the compare-before-commit recheck and the
     * journal row all come from the same commit() call -- which is why this is a
     * policy flag on one code path rather than a second implementation.
     */
  }
  /*
   * `unsafe` from the classifier means the document is not one we may write
   * through — today that is a container on our fragment path holding a
   * non-object value the merge would replace with `{}`. Unreadable and
   * unparseable files are caught earlier in preflight; this branch exists
   * because the classifier can also refuse a file it CAN read.
   */
  if (classified.state === "unsafe") {
    return refuse(clientId, "unsafe", "unsafe",
      classified.reason === "blocked-container"
        ? `${configPath} holds a value where opencodex would have to write a section, so applying would replace it`
        : classified.reason === "ambiguous-selector"
          ? `${configPath} has more than one entry matching a managed selector`
          : `${configPath} cannot be changed safely`);
  }
  /*
   * An implicit catalog sync is refresh-only. Keeping this decision inside the
   * writer's one preflight closes the read-then-apply race where a user could
   * remove the managed block after a caller classified it as stale and a
   * normal apply would silently recreate it.
   */
  if (classified.state === "absent" && !allowAbsent) {
    return {
      ok: true,
      changed: false,
      state: "absent",
      clientId,
      message: "managed block is absent; refresh did not reconnect it",
    };
  }
  if (classified.state === "current" && pre.modelNames === (record?.modelNames ?? "routed")) {
    return { ok: true, changed: false, state: "current", clientId, message: "already applied" };
  }
  const hermesRefusal = hermesRefreshRefusal(pre, allowAbsent);
  if (hermesRefusal) return hermesRefusal;

  // A stale refresh drops what the PREVIOUS record owned before merging: a
  // model that left the catalog would otherwise stay behind as an orphan the
  // new record no longer covers, and disable could never remove it.
  /*
   * The previous record's `createdContainers` has to travel with this removal.
   * Without it the refresh leaves our own empty scaffolding behind in `base`,
   * `createdContainerPaths` then sees the container already present and
   * concludes the user owns it, and the replacement record forgets we made it
   * — so a later disable strands it forever.
   */
  /*
   * A document can hold a value its own format cannot round-trip through our
   * renderers. That used to throw straight out of the writer and reach the
   * user as a 500 with no path and no advice; it is a refusal like any other,
   * and the file is untouched because this happens before any write. The
   * removal and merge sit inside the same guard: a sequence holding two
   * entries our selector matches is equally unwritable, and equally untouched.
   */
  let created: string[];
  let text: string;
  try {
    if (classified.state === "current") {
      // A policy-only transaction retains exact bytes and container provenance.
      text = before!;
      created = [...(record?.createdContainers ?? [])];
    } else {
      // The source patcher updates this selected row in place. Keep it in the
      // semantic merge too, even when we originally created it, and retain that
      // provenance so disable can still remove the row when it becomes empty.
      const sourceRoot = target.sourcePreservingYaml?.path[0];
      const retainedRow = sourceRoot && parseSegment(sourceRoot).kind === "select" ? sourceRoot : null;
      const priorCreated = record?.createdContainers ?? [];
      const prunable = new Set(priorCreated.filter(path => path !== retainedRow));
      const base = classified.state === "stale" && record
        ? removeFragments(parsed, record.fragmentPaths, prunable).doc
        : classified.state === "conflict" && record
          /*
           * A forced overwrite of a `foreign-edit` conflict drops what the previous
           * record owned for the same reason a stale refresh does: the replacement
           * record covers the paths we are about to write, so a path the old record
           * owned and the new one does not would be stranded forever, unremovable by
           * any later disable.
           *
           * With NO record -- an `unowned-key` conflict -- there is nothing to drop and
           * the merge runs against the user's document directly. That is correct:
           * createdContainerPaths then attributes every container they already had to
           * them, so a later disable removes our leaves and leaves their structure
           * standing.
           */
          ? removeFragments(parsed, record.fragmentPaths, prunable).doc
          : parsed;
      // Computed against the document as it stands BEFORE the merge: afterwards
      // every container exists and "did we create this?" is unanswerable.
      created = createdContainerPaths(base, contribution);
      if (retainedRow && priorCreated.includes(retainedRow)) created = [...new Set([retainedRow, ...created])];
      const nextDocument = mergeContribution(base, contribution);
      if (clientId === "cline") preserveClineSelection(parsed, nextDocument);
      if (target.sourcePreservingYaml && before !== null) {
        const value = sourcePreservingFragmentValue(contribution, target.sourcePreservingYaml.path);
        const patched = value === undefined
          ? null
          : patchYamlFragmentSource(
              before,
              target.sourcePreservingYaml.path,
              { kind: "upsert", value },
              nextDocument,
            );
        if (patched === null) {
          return refuse(clientId, "unsafe", "unsafe",
            yamlRefusalReason(before, target.sourcePreservingYaml.path, configPath, "it was left alone"));
        }
        text = patched;
      } else if (target.sourcePreserving) {
        const patched = patchSource({
          format: target.format, jsonc: exportSpec.jsonc ?? false, before,
          remove: base === parsed ? [] : record!.fragmentPaths, upsert: contribution.fragments, expected: nextDocument,
        });
        // Our entries are in it, so the text is never the one of a file that can go.
        if (!patched || patched.text === null) return refuse(clientId, "unsafe", "unsafe", sourceRefusalReason(target.format, configPath, "it was left alone"));
        text = patched.text;
      } else {
        text = clientId === "cline" ? serializeClineDocument(nextDocument) : serializeDocument(nextDocument, target.format);
      }
    }
  } catch (error) {
    if (error instanceof AmbiguousSelectorError) {
      return refuse(clientId, "unsafe", "unsafe",
        `${configPath} holds more than one entry matching ours, so it was left alone`);
    }
    if (!(error instanceof UnserializableValueError)) throw error;
    return refuse(clientId, "unsafe", "unsafe",
      `${configPath} contains something opencodex cannot rewrite safely (${error.message}), so it was left alone`);
  }

  // Compare-before-commit: someone may have written between classify and now.
  const recheck = io.readText(configPath);
  const rechecked = recheck.kind === "text" ? recheck.text : recheck.kind === "missing" ? null : undefined;
  if (rechecked === undefined || rechecked !== before) {
    return refuse(clientId, "conflict", "conflict", `${configPath} changed while applying`);
  }
  if (clientId === "kilo") {
    const candidates = inspectKiloCandidates({ io, selectedPath: configPath, env: input.env, home: input.home });
    if (candidates.kind === "conflict") return refuse(clientId, "conflict", "conflict",
      `${configPath} cannot be managed while ${candidates.paths.join(", ")} also defines provider.opencodex`);
    if (candidates.kind === "unsafe") return refuse(clientId, "unsafe", "unsafe",
      `${candidates.path} cannot be inspected safely (${candidates.why})`);
  }
  if (clientId === "droid") {
    try {
      assertDroidPathsUnambiguous(detectDir, exportContextOf(input));
    } catch (error) {
      if (!(error instanceof ClientPathError)) throw error;
      return refuse(clientId, "unsafe", "unsafe", messageOf(error));
    }
  }

  const writeRefusal = io.validateWrite?.(before, text);
  if (writeRefusal) return refuse(clientId, writeRefusal.reason, "unsafe", writeRefusal.message);
  const opId = newOpId();
  const snapshot = store.captureSnapshot(clientId, opId, before);
  const at = new Date(io.now()).toISOString();
  const entry: JournalEntry = {
    /*
     * `overwrite` is its own kind rather than reusing `apply`. The rollback list
     * is the one place a user goes after a mistake, and "applied" is a lie about
     * an operation that replaced a block somebody else wrote.
     */
    opId, clientId,
    kind: classified.state === "conflict"
      ? "overwrite"
      : classified.state === "stale" ? "refresh" : "apply",
    at, configPath,
    snapshot, resultFingerprint: fingerprint(text), resultAbsent: false, priorRecord: record,
  };
  const refreshablePaths = refreshablePathsOf(contribution);
  const sourceMissingTrailingNewlineFingerprint = classified.state === "absent"
    ? (target.sourcePreserving ? missingLineEndFingerprint(target.format, before) : undefined)
    : record?.sourceMissingTrailingNewlineFingerprint;
  return commit({
    io, store, clientId, configPath, before, nextText: text, state: "current",
    priorRecord: record,
    record: {
      ...(supportsAliasModelNames(clientId) ? { modelNames: pre.modelNames } : {}),
      clientId, configPath, fileFingerprint: fingerprint(text),
      blockFingerprint: fingerprint(canonicalContribution(contribution)),
      semanticBlockFingerprint: fingerprint(semanticContribution(contribution)),
      ...(refreshablePaths.length > 0 ? {
        protectedBlockFingerprint: protectedContributionFingerprint(contribution, refreshablePaths),
        semanticProtectedBlockFingerprint: semanticProtectedContributionFingerprint(
          contribution,
          refreshablePaths,
        ),
        refreshablePaths,
      } : {}),
      fragmentPaths: fragmentPathsOf(contribution), ...fragmentFingerprintsOf(contribution), createdContainers: created,
      ...(sourceMissingTrailingNewlineFingerprint !== undefined
        ? { sourceMissingTrailingNewlineFingerprint } : {}),
      appliedAt: at, opId,
    },
    entry,
    snapshotPath: snapshotAbsPath(store, entry),
  });
}

export function applyIntegration(input: IntegrationWriteInput): WriteOutcome {
  return applyOrRefreshIntegration(input, true);
}

/**
 * Apply over a conflicted config, replacing whatever holds our paths.
 *
 * Separate from `applyIntegration` and never a flag on it: a caller has to name
 * this function to get the behavior, so no existing call site can acquire it by
 * passing a default through.
 *
 * What it does NOT relax. `unsafe` still refuses -- a blocked container means the
 * merge would replace a value it cannot reason about, and a snapshot is not a
 * licence for that. `not_installed` and `non_loopback` still refuse; neither is a
 * conflict. And a non-conflict state behaves exactly as apply does, so calling
 * this on a clean file is not a way to skip any other check.
 */
export function overwriteIntegration(input: IntegrationWriteInput): WriteOutcome {
  return applyOrRefreshIntegration(input, true, "overwrite");
}

/** Refresh an owned stale block, but never create or reconnect an absent one. */
export function refreshIntegration(input: IntegrationWriteInput): WriteOutcome {
  return applyOrRefreshIntegration(input, false);
}

/** The client file without our entries, or why nothing can be removed. */
function withoutOwnedEntries(pre: Observed): { text: string | null } | WriteOutcome {
  const { clientId, exportSpec, target, configPath, before, parsed, record, retiresOwnership } = pre;
  // Nothing of ours is left in the file. Only the ownership goes.
  if (retiresOwnership) return { text: before };
  /*
   * current | stale only. What makes the removal safe is the BLOCK
   * fingerprint, not the file fingerprint: the classifier verified the values
   * at the recorded paths are byte-for-byte what we wrote, so removing them
   * cannot take a user edit with them. The file itself may have drifted — a
   * json client classifies a sibling edit as stale (#1631) — which is why the
   * removal runs against the document as parsed NOW, and the re-serialize is
   * value-safe because non-round-tripping numbers were refused at parse time.
   * Source-preserving YAML clients additionally compute which recorded
   * containers are still source-empty before pruning, so a later sibling or
   * comment makes its ancestor user-owned without protecting our leaf.
   */
  const recordedCreated = record!.createdContainers ?? [];
  const prunableCreated = target.sourcePreservingYaml && before !== null
    ? sourcePrunableYamlContainers(before, target.sourcePreservingYaml.path, recordedCreated)
    : recordedCreated;
  if (prunableCreated === null) {
    return refuse(clientId, "unsafe", "unsafe",
      yamlRefusalReason(before ?? "", target.sourcePreservingYaml!.path, configPath, "nothing was removed"));
  }
  let doc: unknown;
  let removed: boolean;
  try {
    ({ doc, removed } = removeFragments(parsed, record!.fragmentPaths, new Set(prunableCreated)));
  } catch (error) {
    if (!(error instanceof AmbiguousSelectorError)) throw error;
    return refuse(clientId, "unsafe", "unsafe",
      `${configPath} holds more than one entry matching ours, so nothing was removed`);
  }
  if (!removed) {
    return { ok: true, changed: false, state: "absent", clientId, message: "nothing to remove" };
  }
  try {
    if (target.sourcePreservingYaml && before !== null) {
      const patched = patchYamlFragmentSource(before, target.sourcePreservingYaml.path, {
        kind: "remove",
        createdContainers: prunableCreated,
      }, doc);
      if (patched === null) {
        return refuse(clientId, "unsafe", "unsafe",
          yamlRefusalReason(before, target.sourcePreservingYaml.path, configPath, "nothing was removed"));
      }
      return { text: patched };
    }
    if (target.sourcePreserving) {
      return patchSource({
        format: target.format, jsonc: exportSpec.jsonc ?? false, before, remove: record!.fragmentPaths, upsert: [], expected: doc,
        ...(record!.sourceMissingTrailingNewlineFingerprint === undefined ? {} : { missingLineEnd: record!.sourceMissingTrailingNewlineFingerprint }),
      }) ?? refuse(clientId, "unsafe", "unsafe", sourceRefusalReason(target.format, configPath, "nothing was removed"));
    }
    // The Copilot projection contains only our rows, including when adopted.
    return { text: clientId === "github-copilot-app" ? "{}\n"
      : clientId === "cline" ? serializeClineDocument(doc) : serializeDocument(doc, target.format) };
  } catch (error) {
    if (!(error instanceof UnserializableValueError)) throw error;
    return refuse(clientId, "unsafe", "unsafe",
      `${configPath} contains something opencodex cannot rewrite safely (${error.message}), so nothing was removed`);
  }
}

export function disableIntegration(input: IntegrationWriteInput): WriteOutcome {
  const pre = preflight(input, "disable");
  if (pre.failed) return pre.failed;
  const { store, io, clientId, configPath, before, parsed, record, classified, contribution } = pre;

  if (classified.state === "absent") {
    return { ok: true, changed: false, state: "absent", clientId, message: "not applied" };
  }
  if (classified.state === "conflict") {
    return refuse(clientId, "conflict", "conflict",
      classified.reason === "foreign-edit"
        ? `${configPath} changed after opencodex wrote it; disabling would discard that edit`
        : qoderLegacyCatalogConflict(parsed, record, contribution)
          ? `${configPath} lists an opencodex model in modelConfigs.customModels that opencodex did not write; remove or rename that row, then disable again`
          : `${configPath} contains an opencodex block we did not write`);
  }
  /*
   * `unsafe` reaches here the same way it reaches apply, and the code below
   * dereferences `record` on the assumption that anything past this point is
   * `current` or `stale`. A blocked container has no record, so disable threw
   * a TypeError and the route answered 500 — the GUI locks the switch, but the
   * CLI and direct API callers do not.
   */
  if (classified.state === "unsafe") {
    return refuse(clientId, "unsafe", "unsafe",
      classified.reason === "blocked-container"
        ? `${configPath} holds a value where opencodex would have to read a section, so nothing can be removed safely`
        : classified.reason === "ambiguous-selector"
          ? `${configPath} has more than one entry matching a managed selector`
          : `${configPath} cannot be changed safely`);
  }

  const next = withoutOwnedEntries(pre);
  if ("ok" in next) return next;
  const { text } = next;

  const recheck = io.readText(configPath);
  const rechecked = recheck.kind === "text" ? recheck.text : recheck.kind === "missing" ? null : undefined;
  if (rechecked === undefined || rechecked !== before) {
    return refuse(clientId, "conflict", "conflict", `${configPath} changed while disabling`);
  }

  const writeRefusal = pre.retiresOwnership ? null : io.validateWrite?.(before, text);
  if (writeRefusal) return refuse(clientId, writeRefusal.reason, "unsafe", writeRefusal.message);
  const opId = newOpId();
  const snapshot = store.captureSnapshot(clientId, opId, before);
  const at = new Date(io.now()).toISOString();
  const entry: JournalEntry = {
    opId, clientId, kind: "disable", at, configPath, snapshot,
    resultFingerprint: text === null ? "" : fingerprint(text), resultAbsent: text === null,
    // An undo gives back what was still ours, and never a setting the user had changed.
    priorRecord: record,
  };
  return commit({
    io, store, clientId, configPath, before, nextText: text, state: "absent",
    record: null, priorRecord: pre.storedRecord, entry,
    snapshotPath: snapshotAbsPath(store, entry), retirementRefusal: pre.retirementRefusal,
  });
}

export function restoreIntegration(input: IntegrationRestoreInput): WriteOutcome {
  const store = input.store ?? createIntegrationStateStore();
  let io = input.io ?? defaultIntegrationIO(store);
  const entry = store.findOperation(input.opId);
  if (!entry) throw new Error(`unknown operation ${input.opId}`);
  if (entry.clientId !== input.clientId) throw new Error("restore input names a different client than the operation");

  const clientId = entry.clientId;
  let resolvedPath: string;
  try {
    resolvedPath = clientId === "zcode" || !input.resolvedPaths
      ? resolveIntegrationPaths(clientId, input.env, input.home, undefined, io).configPath
      : input.resolvedPaths.configPath;
  } catch (error) {
    if (!(error instanceof ClientPathError)) throw error;
    return refuse(clientId, "unsafe", "unsafe", error.message);
  }
  const configPath = entry.configPath;
  /*
   * Restore acts on the path the operation was journaled against. Resolving a
   * different path here would let an operation recorded for one home delete a
   * file in another — but a client may legally have written more than one file,
   * so the question is whether this client still names that location, not
   * whether it is the config file. The answer also carries the contribution
   * shape those bytes are in, which is what the state below is measured against.
   */
  const rowTarget = declaredIntegrationTarget({
    clientId, configPath, resolvedConfigPath: resolvedPath, env: input.env, home: input.home, io,
  });
  if (rowTarget === null) {
    return refuse(clientId, "conflict", "conflict",
      `that operation was recorded for ${configPath}, which this client no longer writes; it now resolves to ${resolvedPath}`);
  }
  const directoryRefusal = restoreStoreDirectoryRefusal(input, configPath, io);
  if (directoryRefusal !== null) {
    return refuse(clientId, "unsafe", "unsafe", directoryRefusal);
  }
  /*
   * Preview refuses this in observeRestore. Refusing here too is what keeps an
   * undo of an older candidate from replacing the record a newer candidate owns.
   */
  const currentOwner = store.readRecords()[clientId] ?? null;
  const collision = restoreOwnershipCollision({
    clientId,
    journaledPath: configPath,
    currentPath: currentOwner && currentOwner.clientId === clientId ? currentOwner.configPath : null,
    env: input.env,
    home: input.home,
  });
  if (collision !== null) {
    return refuse(clientId, "conflict", "conflict", collision);
  }
  if (clientId === "cline") {
    try { io = createClineIO(io, configPath, store, true); }
    catch (error) {
      if (!(error instanceof ClineTransactionError)) throw error;
      return { ...refuse(clientId, "unsafe", "unsafe", error.message, error.snapshotPath), residual: true };
    }
  }
  io = clientFileIO(clientId, io, configPath, input.env);
  const snapshot = store.readSnapshot(entry);
  if (snapshot.kind === "expired") {
    return refuse(clientId, "snapshot_expired", "absent", "that backup has expired");
  }
  const backupHint = snapshot.kind === "stored" ? snapshot.path : undefined;

  const target = loadTarget(io, configPath);
  if (!target.ok) {
    return refuse(clientId, "unsafe", "unsafe",
      target.why === "read-failed"
        ? `${configPath} exists but could not be read; the backup is at ${backupHint ?? "(none)"}`
        : `${configPath} is not a regular file; the backup is at ${backupHint ?? "(none)"}`,
      backupHint);
  }
  const current = target.before;

  /*
   * Drift: the file changed after the operation we are undoing.
   *
   * Through the shared matcher, because `fingerprint(current ?? "")` treated a
   * MISSING file as an empty one — so restoring an operation whose result was
   * absence, with the file still absent, read as drift and demanded a
   * confirmation for edits nobody had made. The journal meanwhile offered the
   * same row as Undo.
   */
  if (!matchesOperationResult(entry, current) && !input.confirmDrift) {
    return refuse(clientId, "drift_requires_confirm", "conflict",
      "this file changed after that operation; confirm to replace it (the current version is backed up first)");
  }

  // Restore is itself journaled and itself undoable: snapshot the CURRENT file
  // first, so a confirmed drift-restore never destroys the newer edits.
  const restoredText = snapshot.kind === "none" ? null : snapshot.text;
  const writeRefusal = io.validateWrite?.(current, restoredText);
  if (writeRefusal) return refuse(clientId, writeRefusal.reason, "unsafe", writeRefusal.message);
  const opId = newOpId();
  const preSnapshot = store.captureSnapshot(clientId, opId, current);

  // Provenance is RESTORED, never re-derived: `priorRecord` described these
  // exact bytes when the snapshot was taken. Re-deriving it from the file would
  // mean guessing which entries are ours, and a wrong guess deletes a user's.
  const restoredRecord = entry.priorRecord;
  let restoredDocument = (clientId === "droid" || clientId === "github-copilot-app") && restoredText !== null
    ? parseConfig(restoredText, "json") : undefined;
  // Which entries these two want depends on what the file holds.
  if ((clientId === "commandcode" || clientId === "gemini-cli") && restoredText !== null) {
    const parsed = parseConfig(restoredText, rowTarget.format);
    // Restoring raw snapshot bytes must remain possible even when they are not parseable.
    restoredDocument = parsed === PARSE_FAILED ? undefined : parsed;
  }
  const fresh = buildIntegrationContribution(
    { ...input, droidReasoningDefaults: undefined }, rowTarget,
    restoredDocument,
    restoredRecord,
    io,
  );
  /*
   * Does the restored record actually describe the restored bytes?
   *
   * It usually does — `priorRecord` was written for exactly this snapshot. But
   * a CONFIRMED drift-restore snapshots the user's edited file first, and
   * undoing that restore puts those edited bytes back while carrying a record
   * that describes what opencodex had written. Overwriting the record's
   * fingerprint with the restored bytes then laundered a foreign edit into
   * owned content: the state read `current`, and a later disable deleted
   * fields the user had added by hand.
   */
  const restoredFingerprint = restoredText === null ? "" : fingerprint(restoredText);
  const recordDescribesBytes = restoredRecord !== null
    && restoredRecord.fileFingerprint === restoredFingerprint;
  const state: IntegrationState = restoredRecord === null
    ? (restoredText === null || (clientId === "github-copilot-app" && restoredText === "{}\n") ? "absent" : "conflict")
    : !recordDescribesBytes
      ? "conflict"
      : (
        restoredRecord.semanticBlockFingerprint === fingerprint(semanticContribution(fresh))
        || restoredRecord.blockFingerprint === fingerprint(canonicalContribution(fresh))
      )
        ? "current"
        : "stale";

  const at = new Date(io.now()).toISOString();
  const priorRecord = store.readRecords()[clientId] ?? null;
  const restoreEntry: JournalEntry = {
    opId, clientId, kind: "restore", at, configPath, snapshot: preSnapshot,
    resultFingerprint: restoredText === null ? "" : fingerprint(restoredText),
    resultAbsent: restoredText === null,
    priorRecord, restores: entry.opId,
  };
  return commit({
    io, store, clientId, configPath, before: current, nextText: restoredText, state,
    priorRecord,
    /*
     * Keep the record's ORIGINAL `fileFingerprint`. Restoring bytes it does not
     * describe leaves the classifier reading `conflict`, which is the honest
     * answer — we are no longer sure the block on disk is ours, and refusing
     * is what stops a disable from deleting the user's edit.
     */
    record: restoredRecord === null ? null : {
      ...restoredRecord,
      appliedAt: at,
      opId,
    },
    entry: restoreEntry,
    snapshotPath: snapshotAbsPath(store, restoreEntry),
  });
}

export interface CoordinatedIntegrationOptions {
  lockSeams?: IntegrationWriterLockSeams;
  /**
   * Checked after the input is frozen and the writer lock is held, before any side effect.
   *
   * A confirmation is a statement about state the operator was shown. Checking it out here, where
   * the lock already excludes cooperating writers, is what makes it a decision about the same
   * state the mutation is about to change rather than about state from a moment earlier. A
   * non-null result refuses without writing anything.
   */
  revalidate?: (frozen: IntegrationWriteInput) => Promise<WriteOutcome | null>;
  /**
   * Synchronous last word, evaluated with no await between it and the transaction (after
   * `revalidate` and any lock acquisition). A non-null result refuses without writing.
   */
  guard?: (frozen: IntegrationWriteInput) => WriteOutcome | null;
  /**
   * Restore's own synchronous last word, evaluated immediately before the restore transaction
   * with no await in between. Restore deliberately ignores `guard` (the background-refresh
   * admission hook), so a caller that must re-prove a boundary at restore time uses this one.
   */
  restoreGuard?: (frozen: IntegrationWriteInput) => WriteOutcome | null;
  /** Told of every interrupted change that recovery undid, because it never took effect. */
  undone?: (entry: JournalEntry) => void;
}

/** Freeze all mutable resolution seams before the first lock await. */
type FrozenIntegrationInput = IntegrationWriteInput & {
  store: IntegrationStateStore;
  io: IntegrationIO;
  env: NodeJS.ProcessEnv;
  home: string;
  resolvedPaths: ResolvedIntegrationPaths;
};

/**
 * An input this write cannot hold still.
 *
 * A coordinated write checks a plan and then writes a document from the same input, with an await
 * in between. Anything it cannot copy would have to be read from the caller's object twice, and
 * the second read is not the one that was checked. Refusing is bounded and says so; carrying the
 * reference and calling it a frozen input would not be.
 */
class UncopyableIntegrationInputError extends Error {}

function freezeIntegrationInput(input: IntegrationWriteInput): FrozenIntegrationInput {
  const env = { ...(input.env ?? process.env) };
  const home = input.home ?? homedir();
  const store = input.store ?? createIntegrationStateStore();
  const io = input.io ?? defaultIntegrationIO(store);
  const spec = INTEGRATION_CLIENTS[input.clientId];
  const config = detachedConfigSnapshot(input.config);
  if (config === null) {
    throw new UncopyableIntegrationInputError("the proxy configuration could not be captured for this write");
  }
  const models = copyPlainData(input.models);
  if (!models.ok) {
    throw new UncopyableIntegrationInputError("the model roster could not be captured for this write");
  }
  const droidReasoningDefaults = input.droidReasoningDefaults === undefined
    ? undefined
    : copyPlainData(input.droidReasoningDefaults);
  if (droidReasoningDefaults !== undefined && !droidReasoningDefaults.ok) {
    throw new UncopyableIntegrationInputError("Droid reasoning defaults could not be captured for this write");
  }
  /*
   * One resolution for both paths. Aside derives them from the account id in
   * its manifest, so two independent calls could verify one account's install
   * and then write another account's catalog if a switch landed between them.
   */
  const resolvedPaths = input.resolvedPaths
    ? { ...input.resolvedPaths }
    : resolveIntegrationPaths(input.clientId, env, home, exportContextOf({ ...input, config, models: models.value }), io);
  /*
   * The configuration and the roster are seams like the others, and they were the two still held
   * by reference. A coordinated write plans from this input, awaits the writer lock and a
   * revalidation, and only then serializes the document from it. A management route editing the
   * live configuration, or a caller editing the model objects it passed in, would have been
   * checked in one state and written from another, which is the substitution the fingerprint
   * exists to prevent. Copying both here gives the plan and the document one input.
   */
  return {
    ...input, config, models: models.value,
    ...(droidReasoningDefaults === undefined ? {} : { droidReasoningDefaults: droidReasoningDefaults.value }),
    env, home, store, io, resolvedPaths,
  };
}

function tryFreezeIntegrationInput(input: IntegrationWriteInput):
  | { ok: true; value: FrozenIntegrationInput }
  | { ok: false; refusal: WriteRefused } {
  try {
    return { ok: true, value: freezeIntegrationInput(input) };
  } catch (error) {
    if (error instanceof UncopyableIntegrationInputError) {
      return { ok: false, refusal: refuse(input.clientId, "unsafe", "unsafe", error.message) };
    }
    if (!(error instanceof ClientPathError)) throw error;
    return {
      ok: false,
      refusal: refuse(input.clientId, "unsafe", "unsafe", error.message),
    };
  }
}

/** Whether a lock can be created in "directory". Where this process cannot create a file, it cannot commit one either. */
function canHoldLock(io: IntegrationIO, directory: string): boolean {
  if (io.statKind(directory) !== "dir") return false;
  if (process.platform === "win32") return true;
  try {
    accessSync(directory, constants.W_OK);
    return true;
  } catch (error) {
    return !["EACCES", "EPERM", "EROFS"].includes((error as NodeJS.ErrnoException).code ?? "");
  }
}

/**
 * The paths a mutation would use right now. The planner and the undo read ZCode's data root again after every wait,
 * so the locks have to follow the same answer. Every other client keeps the paths its input was frozen with.
 */
function currentPaths(frozen: FrozenIntegrationInput): ResolvedIntegrationPaths {
  if (frozen.clientId !== "zcode") return frozen.resolvedPaths;
  try {
    return resolveIntegrationPaths(frozen.clientId, frozen.env, frozen.home, undefined, frozen.io);
  } catch (error) {
    // The mutation reports an unresolvable path itself, and writes nothing.
    if (error instanceof ClientPathError) return frozen.resolvedPaths;
    throw error;
  }
}

/** What "path", taken from an ownership record or a journal row, means to this client. Null when it may not write it. */
function declaredTarget(frozen: FrozenIntegrationInput, path: string): IntegrationTarget | null {
  try {
    return declaredIntegrationTarget({
      clientId: frozen.clientId, configPath: path, resolvedConfigPath: currentPaths(frozen).configPath,
      env: frozen.env, home: frozen.home, io: frozen.io,
    });
  } catch (error) {
    if (error instanceof ClientPathError) return null;
    throw error;
  }
}

/** The client's current provider store, where it has one. */
function currentStorePath(frozen: FrozenIntegrationInput): string | undefined {
  try {
    return currentPaths(frozen).storePath
      ?? INTEGRATION_CLIENTS[frozen.clientId].currentStore?.path(frozen.env, frozen.home, frozen.io);
  } catch (error) {
    // A store path that cannot be resolved names nothing to lock; target resolution reports it on its own.
    if (!(error instanceof ClientPathError)) throw error;
    return undefined;
  }
}

/** Interrupted changes to files this client may still write: what each of them is about, and the file whose lock covers it. */
function pendingFiles(
  frozen: FrozenIntegrationInput,
): Array<{ file: PendingOperationFile; target: IntegrationTarget; lock: string }> {
  const pending = frozen.store.listPendingOperations().filter(file => file.clientId === frozen.clientId);
  if (pending.length === 0) return [];
  const storePath = currentStorePath(frozen);
  const known = [currentPaths(frozen).configPath, storePath, frozen.store.readRecords()[frozen.clientId]?.configPath];
  return pending.flatMap(file => {
    const path = file.content.kind === "operation" ? file.content.operation.entry.configPath
      : known.find(candidate => candidate !== undefined && pendingOperationKey(candidate) === file.key);
    const target = path === undefined ? null : declaredTarget(frozen, path);
    return target === null ? [] : [{ file, target, lock: target.configPath === storePath ? storeLockFile(frozen, storePath) : target.configPath }];
  });
}

/**
 * Cline's unfinished pairs, each with the settings file it was written for.
 *
 * Cline's directory can have changed since, so that file is taken from the marker and not from the current resolution.
 * It is locked and settled there. A damaged marker names its file only by a hash, which tells whether it is the current one.
 */
function clinePairs(frozen: FrozenIntegrationInput): Array<{ marker: string; configPath: string | null; entry?: JournalEntry }> {
  if (frozen.clientId !== "cline") return [];
  const current = frozen.resolvedPaths.configPath;
  return listClineMarkers(frozen.store).map(({ path, configPath, key, entry }) => ({
    marker: path, configPath: configPath ?? (key === pendingOperationKey(current) ? current : null), ...(entry ? { entry } : {}),
  }));
}

/** The file whose lock the writer of the client's store takes for it. */
function storeLockFile(frozen: FrozenIntegrationInput, storePath: string): string {
  return INTEGRATION_CLIENTS[frozen.clientId].currentStore?.lockFile?.(storePath) ?? storePath;
}

/**
 * Every file whose sibling lock this mutation needs, in the one order all operations take them.
 *
 * The resolved config file comes first. The recorded file follows when it is another one this client may still write
 * (Kilo, ZCode), or the journaled file for an undo, and then the file of an interrupted change. The client's current
 * store comes last, under the lock its own writer uses where the registry declares one. A file whose directory does
 * not exist, or accepts no new file, has no lock. The client's writer only ever holds one of these. With an unfinished
 * Cline pair the order is that of the keys, because "resolved" differs between two processes with different directories.
 *
 * Keyed by the directory's identity and the file name: two spellings of one file, for example through a linked home,
 * are one lock, and a mutation that took both would wait for itself.
 */
function lockFiles(frozen: FrozenIntegrationInput, journaledPath?: string): Map<string, string> {
  const { configPath } = currentPaths(frozen);
  const storePath = currentStorePath(frozen);
  const named = journaledPath ?? frozen.store.readRecords()[frozen.clientId]?.configPath;
  const files = [configPath];
  if (named !== undefined && named !== configPath && named !== storePath && declaredTarget(frozen, named) !== null) files.push(named);
  const storeLock = storePath === undefined ? undefined : storeLockFile(frozen, storePath);
  files.push(...pendingFiles(frozen).map(({ lock }) => lock).filter(lock => lock !== storeLock));
  const pairs = clinePairs(frozen).flatMap(({ configPath: path }) => path === null ? [] : [path]);
  files.push(...pairs);
  if (storeLock !== undefined) files.push(storeLock);
  const locks = new Map<string, string>();
  for (const file of new Set(files)) {
    if (!canHoldLock(frozen.io, dirname(file))) continue;
    const key = lockKey(file);
    if (!locks.has(key)) locks.set(key, file);
  }
  // One process can use the directory another one has left a pair in, and the other way round. Neither may wait for the other.
  return pairs.length === 0 ? locks : new Map([...locks].sort(([left], [right]) => left < right ? -1 : 1));
}

/** The same key means the same file, also when two paths lead to its directory. */
export function lockKey(file: string): string {
  try {
    const { dev, ino } = statSync(dirname(file), { bigint: true });
    return `${dev}:${ino}:${basename(file)}`;
  } catch {
    return file;
  }
}

/**
 * Finish or undo what a dead process left of its last change. Null when nothing is left to settle.
 *
 * Runs before the confirmation is validated, so an operator never confirms a state that recovery is about to correct.
 *
 * "held" are the lock keys this mutation holds. Which files are in question is read again here, and ZCode's data root
 * can have changed since the last look at what to lock. A change whose own lock is not held may be somebody's work in
 * progress, so it waits: the caller looks for missing locks again before it writes, and then starts over. A directory
 * that accepts no lock accepts no commit either.
 */
function settleInterruptedChanges(
  frozen: FrozenIntegrationInput,
  held: readonly string[],
  undone?: CoordinatedIntegrationOptions["undone"],
): WriteRefused | null {
  const { clientId, store } = frozen;
  for (const { file, target, lock } of pendingFiles(frozen)) {
    if (!held.includes(lockKey(lock))) continue;
    const path = target.configPath;
    const unsettled = (why: string): WriteRefused => ({
      ...refuse(clientId, "unsafe", "unsafe",
        `An earlier change to ${path} was interrupted and could not be settled: ${why}. Nothing was written. Its record is ${file.path}.`),
      residual: true,
    });
    const { content } = file;
    if (content.kind === "newer") return unsettled("a newer opencodex version wrote it; run that version once to finish it");
    if (content.kind === "unreadable") return unsettled("its record cannot be read");
    try {
      if (content.kind === "damaged") {
        // Nothing in it can be trusted. The client file is whole either way, and the classifier judges it as it is.
        store.setAsidePendingOperation(file);
        console.warn(`[integrations] ${file.path} is damaged and was kept as ${file.path}.corrupt`);
      } else {
        const { baseUrl } = exportContextOf(frozen);
        const wasUndone = settlePendingOperation({
          operation: content.operation, store,
          io: clientFileIO(clientId, frozen.io, path, frozen.env),
          format: target.format, jsonc: EXPORT_CLIENTS[clientId].jsonc,
          entriesElsewhere: record => entriesElsewhereRefusal({
            record, configPath: path, resolvedConfigPath: currentPaths(frozen).configPath, files: frozen.io, input: frozen, baseUrl,
          }),
          namesProxy: document => namesProxy(document, baseUrl),
        });
        if (wasUndone) undone?.(content.operation.entry);
      }
    } catch (error) {
      return unsettled(messageOf(error));
    }
  }
  for (const { configPath, entry } of clinePairs(frozen)) {
    if (configPath === null) return strandedClinePair(frozen);
    if (!held.includes(lockKey(configPath))) continue;
    try {
      createClineIO(frozen.io, configPath, store, true);
      if (entry && store.findCommittedOperation(entry.opId) === null) undone?.(entry);
    } catch (error) {
      if (!(error instanceof ClineTransactionError)) throw error;
      return { ...refuse(clientId, "unsafe", "unsafe", error.message, error.snapshotPath), residual: true };
    }
  }
  return null;
}

/**
 * A Cline pair recovery cannot reach: its record is damaged and names no file, or no lock can be taken in its directory.
 * Another change to Cline would report success while the integration still waits for this one.
 */
function strandedClinePair(frozen: FrozenIntegrationInput): WriteRefused | null {
  for (const { marker, configPath } of clinePairs(frozen)) {
    if (configPath !== null && canHoldLock(frozen.io, dirname(configPath))) continue;
    const why = configPath === null
      ? "its damaged record no longer names the files. Nothing was written. Check the two Cline files of the directory it was for, then delete the record."
      : `${dirname(configPath)} is missing or accepts no new file. Nothing was written. Make that directory available again, or delete the record if it is gone for good.`;
    return { ...refuse(frozen.clientId, "unsafe", "unsafe", `An earlier change to Cline was interrupted, and ${why}`, marker), residual: true };
  }
  return null;
}

/** How often one mutation starts over because the directory it was about to lock in came or went. */
const MAX_DIRECTORY_RETRIES = 3;

/** Run one transaction while holding every lock in {@link lockFiles}. It is told the keys of the locks it holds. */
function withClientLocks(
  frozen: FrozenIntegrationInput,
  operation: (held: readonly string[]) => WriteOutcome,
  options?: CoordinatedIntegrationOptions,
  journaledPath?: string,
): Promise<WriteOutcome> {
  const seams = options?.lockSeams ?? defaultIntegrationWriterLockSeams;
  let vanishedDirectories = 0;
  const hold = async (held: readonly string[]): Promise<WriteOutcome> => {
    const missing = () => [...lockFiles(frozen, journaledPath)].find(([key]) => !held.includes(key));
    const acquire = async ([key, file]: readonly [string, string]): Promise<WriteOutcome> => {
      let crossed: { error: unknown } | undefined;
      // An Aside IO and a Hermes profile store refuse once their directory was replaced, for example by a link.
      // Ask both before every lock file change, so no lock is created or removed in another directory.
      const checkBoundary = () => {
        try {
          frozen.io.statKind(dirname(file));
          frozen.store.readRecords();
        } catch (error) {
          crossed = { error };
          throw error;
        }
      };
      try {
        return await withIntegrationWriterLock(file, `integration:${frozen.clientId}`, () => hold([...held, key]), {
          ...seams,
          writeFile: async (...args) => { checkBoundary(); await seams.writeFile(...args); },
          removeFile: async path => { checkBoundary(); await seams.removeFile(path); },
        });
      } catch (error) {
        if (!(error instanceof IntegrationWriterLockIOError)) throw error;
        // The refusal keeps its own type and status instead of reading as a lock IO failure.
        if (crossed) throw crossed.error;
        // Another mutation removed the empty directory it had created here. Look again at what there is to lock.
        if (error.operation === "acquire" && error.lockPath === `${file}.lock` && isMissingPathError(error.cause)
          && vanishedDirectories++ < MAX_DIRECTORY_RETRIES) return hold(held);
        throw error;
      }
    };
    const next = missing();
    if (next !== undefined) return acquire(next);
    if (pendingFiles(frozen).length > 0 || clinePairs(frozen).length > 0) {
      const unsettled = await settledTransaction(frozen, () =>
        // A file that appeared while this waited is locked below, and everything starts over from there.
        missing() ? null : (journaledPath === undefined ? options?.guard : options?.restoreGuard)?.(frozen)
          ?? settleInterruptedChanges(frozen, held, options?.undone));
      if (unsettled) return unsettled;
    }
    const refused = await options?.revalidate?.(frozen);
    if (refused) return refused;
    let appeared: [string, string] | undefined;
    const outcome = await settledTransaction(frozen, () => {
      // A profile can appear while revalidation or ACL admission awaits. Acquire its lock and
      // repeat the validation before observing or mutating its document. The probe sits inside
      // the admitted callback: no await between the last probe and the transaction.
      appeared = missing();
      return appeared === undefined ? operation(held) : null;
    });
    if (outcome !== null) return outcome;
    if (appeared === undefined) throw new Error("integration lock probe returned no lock to acquire");
    return acquire(appeared);
  };
  return hold([]);
}

/**
 * Run a mutation that may create the document's directory, holding the lock inside that directory.
 *
 * The commit would create the directory anyway, but by then another process could already be reading the document
 * as missing. It is created before the lock and removed again when the mutation leaves it empty.
 */
async function withClientLocksCreatingDirectory(
  frozen: FrozenIntegrationInput,
  operation: () => WriteOutcome,
  options?: CoordinatedIntegrationOptions,
  journaledPath?: string,
): Promise<WriteOutcome> {
  const { io } = frozen;
  const { restoreRequiresHome } = INTEGRATION_CLIENTS[frozen.clientId];
  const target = () => journaledPath ?? currentPaths(frozen).configPath;
  const installed = () => io.statKind(currentPaths(frozen).detectDir) === "dir";
  // Only an undo may bring back an absent client home, and only for a file this client may still write.
  const mayCreate = () => journaledPath === undefined ? installed()
    : (!restoreRequiresHome || installed())
      && declaredTarget(frozen, target()) !== null && restoreStoreDirectoryRefusal(frozen, target(), io) === null;
  const needsDirectory = () => mayCreate() && io.statKind(dirname(target())) === "missing";
  const created = new Set<string>();
  try {
    for (let attempt = 0; ; attempt += 1) {
      let lockedOptions = options;
      if (needsDirectory()) {
        const directory = dirname(target());
        const { revalidate } = options ?? {};
        if (!installed() && revalidate) {
          // The confirmation described an absent home. This mutation creates it only to hold the lock, so the check
          // made under the lock is still told that it is absent, for as long as the document is.
          const { detectDir } = currentPaths(frozen);
          const statKind: IntegrationIO["statKind"] = path => path === detectDir && io.statKind(target()) === "missing"
            ? "missing" : io.statKind(path);
          lockedOptions = { ...options, revalidate: bound => revalidate({ ...bound, io: { ...io, statKind } }) };
        }
        for (let path = directory; !existsSync(path) && dirname(path) !== path; path = dirname(path)) created.add(path);
        try {
          io.mkdirp(directory);
        } catch (error) {
          // The write may go to a store elsewhere, so go on. One that does need this directory would be unlocked:
          // it gets this same error from its commit, even when a later attempt could succeed or the target moved.
          frozen.io = { ...io, mkdirp: path => {
            if (path === dirname(target()) && io.statKind(path) === "missing") throw error;
            io.mkdirp(path);
          } };
        }
      }
      let startOver = false;
      const outcome = await withClientLocks(frozen, () => {
        // While this mutation waited, the client was installed, or another one removed the empty directory.
        startOver = frozen.io === io && needsDirectory();
        return startOver ? refuse(frozen.clientId, "not_installed", "absent", "the config directory is missing") : operation();
      }, lockedOptions, journaledPath);
      if (!startOver) return outcome;
      if (attempt >= MAX_DIRECTORY_RETRIES) throw new IntegrationWriterLockBusyError(`${target()}.lock`);
    }
  } finally {
    for (const path of created) {
      // Not empty means the document, or another process, is in there.
      try { rmdirSync(path); } catch { break; }
    }
  }
}

/**
 * Run one synchronous integration transaction after overlapping config-root ACL work (#7815).
 *
 * The transaction writes ownership records, the journal and snapshots under the integrations
 * store with required ACLs. On Windows a config load can leave the optional config-root harden
 * in flight, and its inheritance work can drop a grant this transaction just applied. The store
 * root is the admission directory: settlement covers its ancestors, so the config-root flight is
 * waited for. An admission that times out never entered the transaction and is refused without a
 * write; a timeout thrown from inside the transaction keeps the transaction's own handling.
 */
async function settledTransaction<T>(frozen: FrozenIntegrationInput, transaction: () => T): Promise<T | WriteRefused> {
  let entered = false;
  try {
    return await withConfigDirHardeningSettled(frozen.store.root, () => {
      entered = true;
      return transaction();
    });
  } catch (error) {
    if (entered || !(error instanceof WindowsSecretAclSettleTimeoutError)) throw error;
    return refuse(frozen.clientId, "write_failed", "unsafe",
      "The opencodex config directory was still being secured, so nothing was written. Try again in a moment.");
  }
}

async function coordinatedWrite(
  input: IntegrationWriteInput,
  operation: (frozen: IntegrationWriteInput) => WriteOutcome,
  options?: CoordinatedIntegrationOptions,
  operationKind: "apply" | "overwrite" | "disable" = "apply",
  createsDocument = operationKind !== "disable",
): Promise<WriteOutcome> {
  const prepared = tryFreezeIntegrationInput(input);
  if (!prepared.ok) return prepared.refusal;
  const frozen = prepared.value;
  const guarded = (bound: IntegrationWriteInput) => options?.guard?.(bound) ?? strandedClinePair(frozen)
    ?? staleModelNameRefusal(bound, input.config, operationKind) ?? operation(bound);
  const run = () => guarded(frozen);
  // A refresh or a disable never writes a document that is not there.
  return createsDocument ? withClientLocksCreatingDirectory(frozen, run, options) : withClientLocks(frozen, run, options);
}

export function applyIntegrationCoordinated(
  input: IntegrationWriteInput,
  options?: CoordinatedIntegrationOptions,
): Promise<WriteOutcome> {
  return coordinatedWrite(input, applyIntegration, options);
}

export function refreshIntegrationCoordinated(
  input: IntegrationWriteInput,
  options?: CoordinatedIntegrationOptions,
): Promise<WriteOutcome> {
  return coordinatedWrite(input, refreshIntegration, options, "apply", false);
}

export function overwriteIntegrationCoordinated(
  input: IntegrationWriteInput,
  options?: CoordinatedIntegrationOptions,
): Promise<WriteOutcome> {
  return coordinatedWrite(input, overwriteIntegration, options, "overwrite");
}

export function disableIntegrationCoordinated(
  input: IntegrationWriteInput,
  options?: CoordinatedIntegrationOptions,
): Promise<WriteOutcome> {
  return coordinatedWrite(input, disableIntegration, options, "disable");
}

/**
 * Settle what a dead process left of its last change to this client, without making another one.
 *
 * Null when nothing is left. A client file whose directory is gone or accepts no new file keeps its pending change.
 */
export async function recoverIntegrationCoordinated(
  input: IntegrationWriteInput,
  options?: CoordinatedIntegrationOptions,
): Promise<WriteRefused | null> {
  const prepared = tryFreezeIntegrationInput(input);
  if (!prepared.ok) return prepared.refusal;
  const frozen = prepared.value;
  const outcome = await withClientLocks(frozen, () =>
    ({ ok: true, changed: false, state: "current", clientId: frozen.clientId, message: "nothing left to recover" }), options);
  return outcome.ok ? null : outcome;
}

export async function restoreIntegrationCoordinated(
  input: IntegrationRestoreInput,
  options?: CoordinatedIntegrationOptions,
): Promise<WriteOutcome> {
  const prepared = tryFreezeIntegrationInput(input);
  if (!prepared.ok) return prepared.refusal;
  const frozen = prepared.value;
  const spec = INTEGRATION_CLIENTS[frozen.clientId];
  const homeRefusal = () => spec.restoreRequiresHome && frozen.io.statKind(frozen.resolvedPaths.detectDir) !== "dir"
    ? refuse(frozen.clientId, "unsafe", "unsafe",
      `${frozen.resolvedPaths.detectDir} is missing; restore will not create the client home`)
    : null;
  // Nothing awaits between restoreGuard and the restore transaction. The home can go while the lock is awaited.
  const run = () => options?.restoreGuard?.(frozen) ?? homeRefusal() ?? strandedClinePair(frozen)
    ?? restoreIntegration({ ...frozen, opId: input.opId, confirmDrift: input.confirmDrift });
  // Before the home: a client home that comes back does not settle a pair of another directory.
  const refused = strandedClinePair(frozen) ?? homeRefusal();
  if (refused) return refused;
  const journaledPath = frozen.store.findOperation(input.opId)?.configPath ?? frozen.resolvedPaths.configPath;
  return withClientLocksCreatingDirectory(frozen, run, options, journaledPath);
}
