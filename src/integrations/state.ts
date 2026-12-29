/**
 * "What is on disk, and did we put it there?"
 *
 * The classifier is deliberately ordered, and the order is load-bearing: an
 * unreadable file can never be reported as absent, and an edit to a fragment
 * we own can never be reported as ordinary drift. Getting that wrong would let
 * `disable` delete a user's own edits.
 *
 * Design of record: devlog/_fin/260802_client_toggle_api/021 §3.
 */
import { createClineIO, listClineMarkers } from "./cline-io";
import { clientFileIO } from "./client-file-io";
import { parseClineDocument } from "./cline-document";
import { ClientPathError, EXPORT_CLIENTS, opencodeProxyBaseUrl, droidDefaultsFromOwnedRows, type ExportContext, type ExportModel, type ManagedContribution } from "../clients/config-export";
import { qoderLegacyCatalogCollision } from "../clients/config-export/qoder";
import { resolveModelNames, type ExportModelNames } from "../clients/config-export/model-names";
import { namedExportContext } from "../clients/config-export/alias-selectors";
import { shouldInjectApiAuthHeader } from "../codex/loopback-target";
import type { OcxConfig } from "../types";
import { PARSE_FAILED, loadTarget, parseConfig, type IntegrationIO } from "./config-io";
import { SNAPSHOT_RETENTION, type OperationKind } from "./journal";
import {
  AmbiguousSelectorError,
  InvalidSelectorError,
  UnrepresentableSelectorError,
  parseSegment,
  readPath,
  selectIndex,
  type PathSegment,
} from "./merge";
import { canonicalContribution, fingerprint, semanticContribution, type OwnershipRecord } from "./ownership";
import {
  droidNormalizedContributionMatchesRecord,
  droidNormalizedFileMatchesRecord,
  isHermesAffinityUpgrade,
  ownedRemainder,
  protectedContributionFingerprint,
  refreshablePathsOf,
  semanticProtectedContributionFingerprint,
  validRefreshablePaths,
} from "./ownership-policy";
import {
  INTEGRATION_CLIENTS,
  boundIntegrationConfigPath,
  assertDroidPathsUnambiguous,
  assertDroidRecordedSettingsUnambiguous,
  resolveIntegrationPaths,
  type ResolvedIntegrationPaths,
  unresolvedPathHintFor,
  type IntegrationClientId,
} from "./registry";
import { resolveIntegrationTarget, type IneffectiveWriteReason, type IntegrationTarget } from "./target";
import type { TargetFormat } from "./serialize";
import { inspectKiloCandidates } from "./kilo-candidates";
import { createIntegrationStateStore, type IntegrationStateStore } from "./store";
import { unifiedIntegrationState, type IntegrationSafetyState, type UnifiedIntegrationState } from "./unified-state";

/** Detailed classifier used by the writer and mutation planner. */
export type IntegrationState = IntegrationSafetyState;
export type StateReason =
  | "unparseable"
  | "not-regular-file"
  | "foreign-edit"
  | "unowned-key"
  /** A container we would have to write through holds a non-object value. */
  | "blocked-container"
  | "ambiguous-selector"
  | "candidate-conflict"
  /** A path selector we cannot resolve, e.g. a relative OPENCLAW_CONFIG_PATH. */
  | "unresolvable-path";

export interface PendingIntegrationOperation {
  kind: OperationKind;
  opId: string;
  /** An undo only: the operation it was undoing, when it recorded one. */
  restores?: string;
}

export interface IntegrationStatus {
  clientId: IntegrationClientId;
  /** The one six-state status contract exposed to integration callers. */
  state: IntegrationState;
  unifiedState: UnifiedIntegrationState;
  /** Internal safety evidence retained for mutation/refusal decisions. */
  safetyState: IntegrationState;
  installed: boolean;
  /** The coordinated operation that left a pending file, when it is readable. */
  pendingOperation?: PendingIntegrationOperation;
  configPath: string;
  appliedAt?: string;
  lastOpId?: string;
  reason?: StateReason;
  /** A conflict that disconnect can still resolve, because it takes out what is ours and leaves the user's changes. */
  canDisconnect?: true;
  /** Other Kilo global candidates defining provider.opencodex. */
  conflictPaths?: string[];
  /** Kilo candidate that could not be inspected; may differ from the owned target. */
  candidateFailurePath?: string;
  /**
   * The store this client reads instead of `configPath`.
   *
   * Present only when the integration is NOT writing that store: either our
   * block is still in the config file, or the store is not a document whose
   * shape has been observed. Where the store is written, `configPath` names it
   * and there is nothing to report beside the state.
   *
   * Orthogonal to `state`, which answers "what is on disk, and did we put it
   * there?" — and answers it correctly here: the block can be byte-for-byte
   * current in a file the client stopped opening. That pair is not a
   * contradiction, it is the whole of #5348, so the surface that reports
   * `current` has to be able to report this beside it.
   */
  supersededBy?: string;
  /** Why `supersededBy` is not written; present exactly when it is. */
  supersededReason?: IneffectiveWriteReason;
  /**
   * `missing-store` only: the document that recreates the store. A surface that localizes the
   * remedy needs the content to name, not the writer's English sentence.
   */
  missingStoreDocument?: string;
  /** Snapshot files retained for this client; -1 when they cannot be inspected. */
  snapshotCount: number;
  /** Pruning is behind, so older (possibly credential-bearing) snapshots remain. */
  retentionDegraded: boolean;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertNever(segment: never): never {
  throw new Error(`unknown path segment ${JSON.stringify(segment)}`);
}

/**
 * The path reader lives with the path grammar, in `merge`, and is re-exported
 * here because the classifier was its original home and every caller imports
 * it from this module. One implementation is the point: a reader that resolved
 * a selector differently from the writer would report one element as ours and
 * then rewrite another.
 */
export { readPath };

/** Does the document carry any fragment we would write? */
export function hasOurFragments(doc: unknown, contribution: ManagedContribution): boolean {
  return contribution.fragments.some(fragment => readPath(doc, fragment.path) !== undefined);
}

/**
 * A hand-written Qoder legacy row for one of our models makes Qoder reject the
 * provider we would add. Rows a record still names are ours for refresh to
 * drop. Overwrite cannot resolve this either, because the row is not on a path
 * we write, so the writer and planner ask the same question before overwriting.
 */
export function qoderLegacyCatalogConflict(
  parsed: unknown,
  record: OwnershipRecord | null,
  contribution: ManagedContribution | null,
): boolean {
  if (contribution?.clientId !== "qoder" && contribution?.clientId !== "qoder-cn") return false;
  const owned = new Set((record?.fragmentPaths ?? [])
    .filter(path => Array.isArray(path) && path.every(key => typeof key === "string"))
    .map(path => readPath(parsed, path)));
  return qoderLegacyCatalogCollision(parsed, contribution, owned);
}

/**
 * A container on one of our fragment paths that exists but is NOT an object.
 *
 * `setPath` replaces such a value with `{}` on the way to writing our leaf, so
 * a user whose config held `providers: ["something"]` — legal in their schema,
 * just not ours — lost it to an apply that reported success. The classifier
 * called that document `absent` because our leaf was missing, which authorized
 * the write. Detecting it here turns a silent overwrite into a refusal the
 * user can act on; the snapshot exists, but "we backed up the thing we should
 * not have destroyed" is not the promise this feature makes.
 */
export function blockedContainerPath(
  doc: unknown,
  contribution: ManagedContribution,
): readonly string[] | null {
  /*
   * What a segment needs the value it walks through to BE: a record for a key,
   * an array for a selector. `typeof null === "object"`, so null is excluded
   * by both checks rather than walking straight into the dereference below.
   */
  const holds = (segment: PathSegment, value: unknown): boolean => {
    switch (segment.kind) {
      case "key":
        return isPlainRecord(value);
      case "select":
        return Array.isArray(value);
      default:
        return assertNever(segment);
    }
  };
  const step = (segment: PathSegment, value: unknown): unknown => {
    switch (segment.kind) {
      case "key":
        return (value as Record<string, unknown>)[segment.key];
      case "select":
        return (value as readonly unknown[])[selectIndex(value as readonly unknown[], segment.criteria)];
      default:
        return assertNever(segment);
    }
  };
  for (const fragment of contribution.fragments) {
    let cursor: unknown = doc;
    for (let depth = 0; depth < fragment.path.length - 1; depth += 1) {
      const segment = parseSegment(fragment.path[depth]!);
      /*
       * ONLY `undefined` means absent. A missing file parses as `{}`, so an
       * absent prefix reads `undefined` — but a parsed `null` is a value the
       * user's file actually contains, and treating it as absent let a
       * document that is literally `null` be replaced wholesale by a
       * "successful" apply.
       */
      if (cursor === undefined) break;
      if (!holds(segment, cursor)) return fragment.path.slice(0, depth);
      const next = step(segment, cursor);
      if (next === undefined) break;
      if (!holds(parseSegment(fragment.path[depth + 1]!), next)) {
        return fragment.path.slice(0, depth + 1);
      }
      cursor = next;
    }
  }
  return null;
}

/**
 * Fingerprint the recorded fragments as they appear in the document now.
 *
 * The record intentionally names every path we own. Comparing just those
 * values lets another integration or a user add a sibling without blocking a
 * later refresh, while a change inside our block still fails closed.
 */
function recordedContribution(
  doc: unknown,
  record: OwnershipRecord,
): ManagedContribution | null {
  if (
    !Array.isArray(record.fragmentPaths)
    || record.fragmentPaths.length === 0
    || !record.fragmentPaths.every(path => (
      Array.isArray(path)
      && path.length > 0
      && path.every(key => typeof key === "string")
    ))
  ) return null;
  const fragments = [];
  for (const path of record.fragmentPaths) {
    const value = readPath(doc, path);
    if (value === undefined) return null;
    fragments.push({ path, value });
  }
  return {
    clientId: record.clientId,
    fragments,
  };
}

function observedContributionMatchesRecord(
  observed: ManagedContribution,
  record: OwnershipRecord,
): boolean {
  if (fingerprint(canonicalContribution(observed)) === record.blockFingerprint) return true;
  if (
    typeof record.semanticBlockFingerprint === "string"
    && fingerprint(semanticContribution(observed)) === record.semanticBlockFingerprint
  ) return true;
  return droidNormalizedContributionMatchesRecord(observed, record);
}

/**
 * Prove that every protected field still matches what OpenCodex wrote.
 *
 * New records carry an operation-scoped protected fingerprint and the exact
 * paths excluded from it. Legacy records can recover only when the desired
 * contribution has not moved since apply; otherwise catalog drift and a
 * foreign edit are indistinguishable, so the classifier keeps failing closed.
 */
function recordedBlockIsOwned(
  doc: unknown,
  record: OwnershipRecord,
  desired: ManagedContribution,
): boolean {
  const observed = recordedContribution(doc, record);
  if (!observed) return false;
  if (observedContributionMatchesRecord(observed, record)) return true;
  const observedSemanticFingerprint = fingerprint(semanticContribution(observed));

  const desiredFingerprint = fingerprint(canonicalContribution(desired));
  if (
    desiredFingerprint === record.blockFingerprint
    && observedSemanticFingerprint === fingerprint(semanticContribution(desired))
  ) return true;

  if (
    typeof record.protectedBlockFingerprint === "string"
    && validRefreshablePaths(observed, record.refreshablePaths)
    && record.refreshablePaths.length > 0
  ) {
    const observedProtectedFingerprint = protectedContributionFingerprint(
      observed,
      record.refreshablePaths,
    );
    if (observedProtectedFingerprint === record.protectedBlockFingerprint) return true;

    const observedSemanticProtectedFingerprint = semanticProtectedContributionFingerprint(
      observed,
      record.refreshablePaths,
    );
    if (
      typeof record.semanticProtectedBlockFingerprint === "string"
      && observedSemanticProtectedFingerprint === record.semanticProtectedBlockFingerprint
    ) return true;

    return protectedContributionFingerprint(desired, record.refreshablePaths)
        === record.protectedBlockFingerprint
      && observedSemanticProtectedFingerprint
        === semanticProtectedContributionFingerprint(desired, record.refreshablePaths);
  }

  if (desiredFingerprint !== record.blockFingerprint) return false;
  const legacyPaths = refreshablePathsOf(desired);
  return legacyPaths.length > 0
    && semanticProtectedContributionFingerprint(observed, legacyPaths)
      === semanticProtectedContributionFingerprint(desired, legacyPaths);
}

/**
 * The two-axis rule: the recorded bytes or fragments prove nobody changed
 * what we may rewrite, and the contribution hash proves our catalog has not
 * moved on. Three classes of client (revising the unconditional whole-file
 * rule of devlog 260802_client_toggle_api/021 §3 for json — #1631):
 * registry-declared source-preserving YAML clients are fragment-scoped because
 * their writers patch only the owned leaf, so the whole-file check is skipped;
 * strict-json clients keep the whole-file check but downgrade a drift with
 * intact owned fragments to `stale`, because a rewrite there can lose only
 * formatting (comments cannot parse, non-round-tripping numbers are refused
 * by the serializer); every comment-capable whole-document serializer (yaml,
 * json5, toml) retains the whole-file fingerprint guard as a hard conflict.
 */
export function classifyIntegration(input: {
  fileText: string | null;
  fileIsRegular: boolean;
  parsed: unknown | typeof PARSE_FAILED;
  record: OwnershipRecord | null;
  contribution: ManagedContribution;
  /**
   * The file being classified. A record only describes the file it was written
   * for, so this is compared against `record.configPath` before any
   * fingerprint is trusted.
   */
  configPath?: string;
  clientId?: IntegrationClientId;
  /**
   * Text format of the file being classified, which is not always the client's
   * config format: a client that moved its providers keeps a second document
   * whose format is declared with the store. Only the comment-capability of the
   * format is read here, and reading the wrong one would decide a sibling edit
   * the wrong way.
   */
  format?: TargetFormat;
  /**
   * Whether the file being classified is patched in place, which makes a
   * sibling edit harmless. Like `format`, it belongs to the target; omitted, the
   * client's config-file declaration answers.
   */
  sourcePreserving?: boolean;
}): { state: IntegrationState; reason?: StateReason } {
  if (input.fileText !== null && !input.fileIsRegular) {
    return { state: "unsafe", reason: "not-regular-file" };
  }
  if (input.parsed === PARSE_FAILED) return { state: "unsafe", reason: "unparseable" };
  /*
   * Checked BEFORE `absent`: our leaf is missing in exactly this case, so the
   * absent branch would authorize an apply that replaces the user's value.
   */
  try {
    if (blockedContainerPath(input.parsed, input.contribution)) {
      return { state: "unsafe", reason: "blocked-container" };
    }
    // Check every selector before presence/fingerprint short-circuits, including
    // paths an older ownership record may remove during refresh or disable.
    const paths = [
      ...input.contribution.fragments.map(fragment => fragment.path),
      ...(input.record?.fragmentPaths ?? []),
    ];
    for (const path of paths) {
      if (Array.isArray(path) && path.every(key => typeof key === "string")) {
        readPath(input.parsed, path);
      }
    }
  } catch (error) {
    if (error instanceof AmbiguousSelectorError) {
      return { state: "unsafe", reason: "ambiguous-selector" };
    }
    if (error instanceof InvalidSelectorError) {
      return { state: "unsafe", reason: "unparseable" };
    }
    throw error;
  }
  // Before `absent`: none of our paths is occupied, yet Qoder would reject the provider.
  if (qoderLegacyCatalogConflict(input.parsed, input.record, input.contribution)) {
    return { state: "conflict", reason: "unowned-key" };
  }
  // A catalog can shrink to zero while the record still owns earlier rows.
  // Presence for disable must include those recorded paths, independent of the
  // current export roster; the ownership fingerprint is checked below.
  if (!hasOurFragments(input.parsed, input.contribution)
    && !(input.record?.fragmentPaths.some(path => readPath(input.parsed, path) !== undefined))) {
    return { state: "absent" };
  }

  /*
   * Fragments the desired contribution carries beyond the paths this record names. Both
   * states appear whenever a client gains a second owned block:
   *
   *   - occupied by a value we did not write -> refuse. A refresh merges the WHOLE
   *     contribution, so without this check applying would replace a block the user wrote
   *     themselves and report success.
   *   - empty -> our own block is missing, because the record predates it. Report drift so
   *     a refresh adds it. Without this the file reads `current` forever and the second
   *     block never arrives, which is exactly what an older installation hits on upgrade.
   *
   * A byte-identical value is ours in substance: adopt it instead of dead-ending a
   * hand-merged config on a conflict the user can only resolve by deleting our own block.
   */
  const recordedPaths = new Set((input.record?.fragmentPaths ?? []).map(path => path.join("\u0000")));
  let addedPathMissing = false;
  for (const fragment of input.contribution.fragments) {
    if (recordedPaths.has(fragment.path.join("\u0000"))) continue;
    const observed = readPath(input.parsed, fragment.path);
    if (observed === undefined) {
      addedPathMissing = true;
      continue;
    }
    const one = (value: unknown): string => fingerprint(canonicalContribution({
      clientId: (input.clientId ?? input.record?.clientId) as IntegrationClientId,
      fragments: [{ path: fragment.path, value }],
    }));
    if (one(observed) !== one(fragment.value)) return { state: "conflict", reason: "unowned-key" };
  }
  /*
   * No record: whatever occupies our paths is not ours to touch. A byte-identical value
   * would be ours in substance, but `stale` without a record is not actionable — the writer
   * reads `createdContainers` off the record to decide what it may prune, so adopting a
   * hand-merged block needs an apply path that creates one first. Refuse, exactly as before.
   */
  if (!input.record) return { state: "conflict", reason: "unowned-key" };
  /*
   * A record proves ownership of ONE file. Change HOME, XDG_CONFIG_HOME,
   * HERMES_HOME or KIMI_CODE_HOME and the same client resolves to a different
   * path — whose contents may hash identically because we generate the same
   * bytes. Trusting the fingerprint alone would let a record for path A grant
   * `current` on path B, and the writer resolves the CURRENT path, so disable
   * would then delete fragments from a file this record never owned.
   */
  if (input.clientId !== undefined && input.record.clientId !== input.clientId) {
    return { state: "conflict", reason: "unowned-key" };
  }
  if (input.configPath !== undefined && input.record.configPath !== input.configPath) {
    return { state: "conflict", reason: "unowned-key" };
  }
  const clientId = input.clientId ?? input.record.clientId;
  /*
   * Checked BEFORE file-level drift: an edit INSIDE an owned fragment is a
   * conflict no matter what the rest of the file looks like, so the sibling-
   * edit exemption below can never mask it.
   */
  if (!recordedBlockIsOwned(input.parsed, input.record, input.contribution)
    && !isHermesAffinityUpgrade(input.parsed, input.record, input.contribution)) {
    return { state: "conflict", reason: "foreign-edit" };
  }
  if (!(input.sourcePreserving ?? (INTEGRATION_CLIENTS[clientId].sourcePreservingYaml !== undefined
      || INTEGRATION_CLIENTS[clientId].sourcePreserving === true))
    && fingerprint(input.fileText ?? "") !== input.record.fileFingerprint
    && !droidNormalizedFileMatchesRecord(input.parsed, input.record)) {
    /*
     * The file changed since we wrote it. Every fragment we own is still
     * byte-for-byte what we put there, so this is a sibling edit rather than
     * tampering. Known Droid row normalization is accepted before this branch
     * only when removing its two client fields reproduces the recorded file.
     * Other drift reaches this branch. Apply rewrites the WHOLE document, so
     * for comment-capable formats (yaml,
     * json5, toml) it would drop comments the user wrote next to us: fail
     * closed there. Strict JSON cannot carry comments — a commented file
     * never reaches this branch because parsing already failed — so the only
     * possible loss is formatting normalization: everything a rewrite would
     * actually change (numbers that would not round-trip, duplicate members
     * a rewrite would delete) is PARSE_FAILED in parseConfig and classifies
     * as unsafe long before this branch, exactly like comments. Refusing
     * forever over formatting
     * dead-ends the integration on the user's first own config edit (#1631).
     * Report drift instead; a re-apply merges into the parsed document as it
     * stands and re-owns the file. This also lets disable proceed on a
     * drifted file — removal still touches only the recorded fragment paths.
     */
    if ((input.format ?? EXPORT_CLIENTS[clientId].format) !== "json") {
      return { state: "conflict", reason: "foreign-edit" };
    }
    return { state: "stale" };
  }
  /*
   * Checked after everything else that could refuse: an owned fragment that no longer
   * matches, or a sibling edit in a format that cannot be rewritten safely, still wins.
   * What is left is a block we own on paper and are merely missing on disk.
   */
  if (addedPathMissing) return { state: "stale" };
  const desiredFingerprint = typeof input.record.semanticBlockFingerprint === "string"
    ? fingerprint(semanticContribution(input.contribution))
    : fingerprint(canonicalContribution(input.contribution));
  const recordedFingerprint = input.record.semanticBlockFingerprint ?? input.record.blockFingerprint;
  return recordedFingerprint === desiredFingerprint
    ? { state: "current" }
    : { state: "stale" };
}

export interface IntegrationStateInput {
  modelNames?: ExportModelNames;
  clientId: IntegrationClientId;
  models: readonly ExportModel[];
  config: OcxConfig;
  port: number;
  droidReasoningDefaults?: Record<string, string>;
  env?: NodeJS.ProcessEnv;
  home?: string;
  /** The whole integration state store, bound to one root. */
  store?: IntegrationStateStore;
  io?: IntegrationIO;
  /** Internal explicit profile target; never accepted as a caller-provided path. */
  resolvedPaths?: ResolvedIntegrationPaths;
}

export function exportContextOf(input: {
  models: readonly ExportModel[];
  config: OcxConfig;
  port: number;
  droidReasoningDefaults?: Record<string, string>;
  document?: unknown;
}): { baseUrl: string; models: readonly ExportModel[]; config: OcxConfig; keylessInference?: boolean; droidReasoningDefaults?: Record<string, string>; document?: unknown } {
  // No admission on this bind: the enabled keyless listener, or a plain loopback bind (#9293).
  const keylessDestination = !shouldInjectApiAuthHeader(input.config);
  return {
    /*
     * Composed through the SAME helper `ocx export` uses. Interpolating the
     * hostname by hand looked equivalent and was not: `::1` produced
     * `http://::1:10100/v1` and `::` produced `http://:::10100/v1`, neither of
     * which is a URL, and a `0.0.0.0` bind wrote a wildcard address no client
     * can dial. `opencodeProxyBaseUrl` brackets IPv6 and maps wildcards to
     * loopback, and every client we write into deserves the same answer the
     * export command already gives.
     */
    baseUrl: opencodeProxyBaseUrl(input.port, input.config.hostname, input.config),
    models: input.models,
    config: input.config,
    // `opencodeProxyBaseUrl` above dials the keyless listener whenever it is enabled, and
    // otherwise this loopback bind, which checks no admission key either.
    ...(keylessDestination ? { keylessInference: true } : {}),
    ...(input.droidReasoningDefaults === undefined ? {} : { droidReasoningDefaults: input.droidReasoningDefaults }),
    // Forwarded only when the caller parsed a target: a client that resolves
    // between two document roots (Command Code) needs the bytes on disk.
    ...(input.document === undefined ? {} : { document: input.document }),
  };
}

export function buildIntegrationContribution(
  input: IntegrationStateInput,
  effective: IntegrationTarget,
  parsed: unknown,
  record: OwnershipRecord | null,
  io?: IntegrationIO,
): ManagedContribution {
  // The parsed target travels with the context: a client whose reader picks
  // between two document roots (Command Code) must see the bytes on disk, and
  // routing it through this one builder keeps classify, plan and write agreeing.
  const context: ExportContext = exportContextOf({ ...input, document: parsed });
  const activeModels = io?.readActiveModels?.();
  if (activeModels && activeModels.length > 0) context.activeSessionModels = activeModels;
  const mode = resolveModelNames(input.clientId, input.modelNames,
    record?.configPath === effective.configPath ? record.modelNames : undefined);
  context.models = namedExportContext(input.clientId, { ...context, modelNames: mode }).models;
  if (record?.configPath === effective.configPath) {
    // A single setting the user changed is theirs, and what they chose can serve as well as ours.
    context.ownedPaths = record.fragmentFingerprints ? ownedRemainder(record, parsed)?.fragmentPaths ?? [] : record.fragmentPaths;
  }
  if (input.clientId === "droid" && input.droidReasoningDefaults === undefined && record?.configPath === effective.configPath) {
    const inherited = recordedDroidContributionMatches(parsed, record)
      ? droidDefaultsFromOwnedRows(context, parsed, record.fragmentPaths)
      : {};
    if (Object.keys(inherited).length > 0) context.droidReasoningDefaults = inherited;
  }
  return effective.buildContribution(context);
}

function recordedDroidContributionMatches(document: unknown, record: OwnershipRecord): boolean {
  try {
    const observed = recordedContribution(document, record);
    return observed !== null && observedContributionMatchesRecord(observed, record);
  } catch {
    return false;
  }
}

let retriedThisProcess = false;

/**
 * Retry pending prunes once per process for the default store, and always for
 * an explicitly supplied one so tests stay order-independent. Never throws: a
 * retry failure is a logged no-op, not a failed read.
 */
export function retryPendingPrunesOnce(store: IntegrationStateStore): void {
  if (store.root === createIntegrationStateStore().root) {
    if (retriedThisProcess) return;
    retriedThisProcess = true;
  }
  try {
    store.retryPendingPrunes();
  } catch (error) {
    console.error(`[integrations] prune retry failed: ${String(error)}`);
  }
}

/**
 * Retention is derived from what is ON DISK, not from the maintenance marker.
 * The marker schedules retries and can itself fail to write; a promise about
 * the user's credential-bearing backups must not depend on that.
 */
function retentionOf(
  clientId: IntegrationClientId,
  store: IntegrationStateStore,
): { snapshotCount: number; retentionDegraded: boolean } {
  const counted = store.countSnapshots(clientId);
  if (counted === null) {
    // Cannot inspect: report degraded with -1 rather than a reassuring zero.
    return { snapshotCount: -1, retentionDegraded: true };
  }
  const marked = store.readMaintenance().pruneFailures[clientId] !== undefined;
  return { snapshotCount: counted, retentionDegraded: marked || counted > SNAPSHOT_RETENTION };
}

/** The ONE reader every surface uses. */
interface LegacyIntegrationStatus extends Omit<IntegrationStatus, "state" | "unifiedState" | "safetyState"> {
  state: IntegrationState;
}

function pendingState(
  store: IntegrationStateStore,
  clientId: IntegrationClientId,
): { pending: boolean; unreadable: boolean; pendingOperation?: PendingIntegrationOperation } {
  try {
    const changes = [
      ...store.listPendingOperations().filter(row => row.clientId === clientId)
        .map(({ content }) => content.kind === "operation" ? content.operation.entry : undefined),
      ...(clientId === "cline" ? listClineMarkers(store).map(marker => marker.entry) : []),
    ];
    const entry = changes.find(change => change !== undefined);
    return {
      pending: changes.length > 0,
      unreadable: false,
      ...(entry ? { pendingOperation: {
        kind: entry.kind, opId: entry.opId, ...(entry.restores === undefined ? {} : { restores: entry.restores }),
      } } : {}),
    };
  } catch {
    return { pending: false, unreadable: true };
  }
}

function readLegacyIntegrationState(input: IntegrationStateInput): LegacyIntegrationStatus {
  const store = input.store ?? createIntegrationStateStore();
  retryPendingPrunesOnce(store);
  let io = input.io ?? store.io();
  const spec = INTEGRATION_CLIENTS[input.clientId];
  const retention = retentionOf(input.clientId, store);
  /*
   * Resolution can refuse — a relative OPENCLAW_* selector names a file whose
   * meaning depends on a working directory we cannot know. The LIST route asks
   * every client for its state, so letting that escape would answer 500 for
   * the whole Integrations page because one client is misconfigured.
   */
  let installed: boolean;
  let effective: IntegrationTarget;
  let record: OwnershipRecord | null = null;
  try {
    // One resolution for both, so a client whose paths come from mutable state
    // cannot report one account's install beside another account's config path.
    const paths = resolveStatePaths(input, io);
    installed = io.statKind(paths.detectDir) === "dir";
    if (input.clientId === "cline") io = createClineIO(io, paths.configPath, store);
    /*
     * The record is one of the inputs the target is chosen from, so it is read
     * here rather than after the file. The status this function reports is about
     * whichever file the next mutation would act on; reading a different one
     * would let the badge and the switch disagree.
     */
    record = store.readRecords()[input.clientId] ?? null;
    const recordedPath = boundIntegrationConfigPath({
      clientId: input.clientId, record, resolvedPath: paths.configPath,
      statKind: io.statKind, env: input.env, home: input.home,
    });
    effective = resolveIntegrationTarget({
      clientId: input.clientId, configPath: recordedPath, io, record, env: input.env, home: input.home, resolvedPaths: paths,
    });
  } catch (error) {
    if (!(error instanceof ClientPathError)) throw error;
    /*
     * Two different situations reach here and they are not the same answer.
     *
     * A relative `OPENCLAW_CONFIG_PATH` is a misconfiguration: there is nothing
     * to name, and "cannot verify" is correct. Aside's absent account manifest
     * is the ORDINARY state of an Aside that has been installed and never
     * signed into, and answering that with a red danger badge and an empty path
     * told the user their config was suspect when in fact there is no account
     * yet. A client that can name where its config would go gets `installed:
     * false` and that location, which reads as "not installed" in the UI.
     */
    if (input.clientId === "zcode" && record) return {
      clientId: input.clientId, state: "unsafe", installed: false, configPath: record.configPath,
      reason: "unresolvable-path", appliedAt: record.appliedAt, lastOpId: record.opId, ...retention,
    };
    const hint = unresolvedPathHintFor(input.clientId, input.env, input.home);
    return {
      clientId: input.clientId,
      state: hint ? "absent" : "unsafe",
      installed: false,
      configPath: hint,
      reason: "unresolvable-path",
      ...retention,
    };
  }

  const configPath = effective.configPath;
  io = clientFileIO(input.clientId, io, configPath, input.env);
  if (input.clientId === "github-copilot-app") installed = io.statKind(configPath) === "file";
  if (effective.pathError) return {
    clientId: input.clientId, state: "unsafe", installed, configPath,
    reason: "unresolvable-path",
    ...(record?.configPath === configPath ? { appliedAt: record.appliedAt, lastOpId: record.opId } : {}),
    ...retention,
  };
  if (input.clientId === "kilo") {
    const candidates = inspectKiloCandidates({ io, selectedPath: configPath, env: input.env, home: input.home });
    if (candidates.kind !== "ok") return {
      clientId: input.clientId,
      state: candidates.kind === "conflict" ? "conflict" : "unsafe",
      installed,
      configPath,
      reason: candidates.kind === "conflict" ? "candidate-conflict" : candidates.why,
      ...(candidates.kind === "conflict" ? { conflictPaths: candidates.paths } : {}),
      ...(candidates.kind === "unsafe" ? { candidateFailurePath: candidates.path } : {}),
      ...(record && record.configPath === configPath ? { appliedAt: record.appliedAt, lastOpId: record.opId } : {}),
      ...retention,
    };
  }
  const loaded = loadTarget(io, configPath);
  if (!loaded.ok) {
    return {
      clientId: input.clientId,
      state: "unsafe",
      installed,
      configPath,
      reason: loaded.why === "read-failed" ? "unparseable" : "not-regular-file",
      ...retention,
    };
  }

  const parsed = input.clientId === "cline"
    ? parseClineDocument(loaded.before)
    : parseConfig(loaded.before, effective.format, EXPORT_CLIENTS[input.clientId].jsonc ? { jsonc: true } : undefined);
  let contribution: ManagedContribution;
  try {
    contribution = buildIntegrationContribution(input, effective, parsed, record, io);
  } catch (error) {
    // One catalog row can make this client's ownership unaddressable. Keep its
    // refusal visible without hiding every other client in a collection read.
    if (!(error instanceof UnrepresentableSelectorError)) throw error;
    return { clientId: input.clientId, state: "unsafe", installed, configPath,
      reason: "unresolvable-path",
      ...(record?.configPath === configPath ? { appliedAt: record.appliedAt, lastOpId: record.opId } : {}),
      ...retention };
  }
  if (input.clientId === "droid" && input.models.length > 0 && contribution.fragments.length === 0
    && (!record || record.configPath !== configPath)) {
    return { clientId: input.clientId, state: "unsafe", installed, configPath,
      reason: "unresolvable-path", ...retention };
  }
  const { state, reason } = classifyIntegration({
    fileText: loaded.before,
    fileIsRegular: true,
    parsed,
    record,
    contribution,
    configPath,
    clientId: input.clientId,
    format: effective.format,
    sourcePreserving: effective.sourcePreservingYaml !== null || effective.sourcePreserving,
  });
  if (input.clientId === "droid" && record && (state === "current" || state === "stale")) {
    try { assertDroidRecordedSettingsUnambiguous(spec.detectDir(input.env, input.home), parsed, record); }
    catch (error) {
      if (!(error instanceof ClientPathError)) throw error;
      return { clientId: input.clientId, state: "unsafe", installed, configPath,
        reason: "unresolvable-path", ...retention };
    }
  }

  return {
    clientId: input.clientId,
    state,
    installed,
    configPath,
    ...(reason ? { reason } : {}),
    // The settings the user did not change can still be taken out (ownership-policy.ts).
    ...(state === "conflict" && record?.configPath === configPath && record.fragmentFingerprints ? { canDisconnect: true as const } : {}),
    /*
     * Only when the client reads a DIFFERENT file than the one this status is
     * about. A store we are writing needs no notice; the path already names it.
     */
    ...(effective.ineffective && effective.ineffective.store !== configPath
      ? {
          supersededBy: effective.ineffective.store,
          supersededReason: effective.ineffective.why,
          ...(effective.ineffective.emptyDocument === undefined ? {} : { missingStoreDocument: effective.ineffective.emptyDocument }),
        }
      : {}),
    ...(record ? { appliedAt: record.appliedAt, lastOpId: record.opId } : {}),
    ...retention,
  };
}

/** Read one client and project its detailed evidence into the shared status contract. */
export function readIntegrationState(input: IntegrationStateInput): IntegrationStatus {
  const legacy = readLegacyIntegrationState(input);
  const store = input.store ?? createIntegrationStateStore();
  const pending = pendingState(store, input.clientId);
  return {
    ...legacy,
    ...(pending.pendingOperation ? { pendingOperation: pending.pendingOperation } : {}),
    safetyState: legacy.state,
    unifiedState: pending.unreadable
      ? "unavailable"
      : unifiedIntegrationState({ safetyState: legacy.state, installed: legacy.installed, pending: pending.pending }),
  };
}

function resolveStatePaths(input: IntegrationStateInput, io: IntegrationIO): ResolvedIntegrationPaths {
  const context = exportContextOf(input);
  const paths = input.clientId === "zcode" || !input.resolvedPaths
    ? resolveIntegrationPaths(input.clientId, input.env, input.home, context, io) : input.resolvedPaths;
  if (input.clientId === "droid" && input.resolvedPaths) assertDroidPathsUnambiguous(paths.detectDir, context);
  return paths;
}

export function readOwnedDroidReasoningDefaults(input: IntegrationStateInput): Record<string, string> {
  if (input.clientId !== "droid") return {};
  const store = input.store ?? createIntegrationStateStore();
  const io = input.io ?? store.io();
  try {
    const paths = resolveStatePaths(input, io);
    const record = store.readRecords().droid;
    if (!record || record.clientId !== "droid" || record.configPath !== paths.configPath) return {};
    const effective = resolveIntegrationTarget({
      clientId: "droid", configPath: paths.configPath, io, record, env: input.env, home: input.home,
    });
    const loaded = loadTarget(io, effective.configPath);
    if (!loaded.ok) return {};
    const parsed = parseConfig(loaded.before, "json");
    if (parsed === PARSE_FAILED) return {};
    if (!recordedDroidContributionMatches(parsed, record)) return {};
    return droidDefaultsFromOwnedRows(exportContextOf(input), parsed, record.fragmentPaths);
  } catch (error) {
    if (error instanceof ClientPathError) return {};
    throw error;
  }
}
