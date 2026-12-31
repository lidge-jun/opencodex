import { beginCodexWriteSection, publishCodexArtifact, publishCodexConfigIfUnchanged, replaceIfUnchanged, settleInterruptedCodexChange } from "./inject/config-write-section";
import { createHash } from "node:crypto";
import type { AtomicWriteHooks } from "../config/atomic-write";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFile, withConfigMutationLockSync } from "../config";
import { assertCodexHomeOwner, codexHomeIsAbsent, CODEX_HOME_JOURNAL_FILE, CodexHomeOwnerRefusal, opencodexHomeForInjection, readCodexHomeJournal, type CodexHomeOwnerRefusalReason } from "./codex-home-owner";
import { hasInjectedCodexRouting, REALTIME_WS_BASE_URL_KEY, rootTomlString } from "./injected-marker";
import { codexCoordinatorHasNoRow } from "./coordinator-doctor";
import { readBoundedCodexConfig } from "./inject/bounded-config-reader";
import { externalCodexModelProvider } from "./inject/config-toml";
import { CONFIG_WRITE_LOCKED_MESSAGE, ConfigWriteContentChanged, configWriteLockFailureMessage, ConfigWriteLockRefusal, recordPublishedCodexProfile, withConfigWriteLockHeld } from "./config-write-lock";
import type { LockHandle } from "./config-write-lock";
import { CODEX_HOME, CODEX_CONFIG_PATH, CODEX_PROFILE_PATH, resolveCodexCatalogPath } from "./paths";
import { holderPidMayBeAlive, observeRecordedHolder, selfHolderIdentity, type ProcessHolderIo } from "../lib/process-holder.mjs";
import { transformManagedSubagentDefaults, type WrittenSubagentDefaults } from "./subagent-defaults";
import { appendInjectedRootHistory, captureJournalConfigFields, ownedJournalCatalogBinding, parseInjectedRootHistory, restoreJournalConfigFields, snapshotDisconnectRecovery, type InjectedRootHistory, type InjectedRootKey, type JournalConfigFields } from "./journal-config-restore";
import { JOURNAL_PATH, journalCanBeRemoved, journalIsMissing, removeJournal } from "./journal-file";

import { automaticCodexWriteSkip, codexChangeRecorded, dropSettledCodexChange, interruptedCodexChange, settleCodexChange, stuckCodexEvidence, UNSETTLED_CODEX_CHANGE } from "./change-record";
import { dropCodexRestore, dropSupersededCodexRestore, interruptedCodexRestore, noteCarriedOnRestoreDone, noteCarriedOnRestoreUndone } from "./restore-record";
export { JOURNAL_PATH, removeJournal };

export type JournalOwner =
  /** `startTime` and `ownerScope`: the owner's identity (src/lib/process-holder.mjs); absent in older journals. */
  | { kind: "process"; pid: number; startTime?: string; ownerScope?: object }
  | { kind: "client"; apiKeyId: string };

/**
 * Whether a process owner of the journal may still be running: false only on positive evidence that it
 * is gone (its PID unused, or, for an owner that recorded its identity, naming another process in its
 * PID space). EPERM or any other probe failure is an owner that may be live. A PID that is not a positive
 * integer names no owner to wait for.
 */
export function journalProcessOwnerMayBeLive(owner: Extract<JournalOwner, { kind: "process" }>, holderIo?: ProcessHolderIo): boolean {
  if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) return false;
  if (owner.ownerScope === undefined) return holderPidMayBeAlive(owner.pid, holderIo);
  return observeRecordedHolder(owner, holderIo) !== "gone";
}

/** A journal's process owner with its identity fields, when they are well formed. */
export function journalProcessOwner(owner: unknown): Extract<JournalOwner, { kind: "process" }> | null {
  if (!owner || typeof owner !== "object") return null;
  const view = owner as Record<string, unknown>;
  if (view.kind !== "process" || typeof view.pid !== "number" || !Number.isSafeInteger(view.pid) || view.pid <= 0) return null;
  const startTime = typeof view.startTime === "string" && view.startTime.length <= 80 ? view.startTime : undefined;
  const scope = view.ownerScope;
  const ownerScope = scope && typeof scope === "object" && !Array.isArray(scope) ? scope : undefined;
  return { kind: "process", pid: view.pid, ...(startTime ? { startTime } : {}), ...(ownerScope ? { ownerScope } : {}) };
}

interface Journal {
  version: 1;
  originalConfig: string;
  originalProfile: string | null;
  injectedConfigHash?: string;
  injectedAgyTaskMcp?: boolean;
  injectedConfigFields?: JournalConfigFields;
  injectedProfileHash?: string | null;
  /**
   * The exact root `openai_base_url` this injection wrote, when it wrote one.
   *
   * #1798: ownership used to be inferred from a marker COMMENT on the preceding line,
   * which a reserializing Codex app deletes while keeping the value. Recording the value
   * we actually wrote makes ownership provable from evidence rather than from formatting,
   * and it is what lets restore tell OUR loopback URL apart from a gateway the user set.
   */
  injectedOpenaiBaseUrl?: string | null;
  /**
   * The root `experimental_realtime_ws_base_url` this injection wrote, when it wrote one.
   * Recorded on its own rather than inferred from `injectedOpenaiBaseUrl`: a user can own a
   * realtime override whose value happens to equal the proxy URL, and restore must not treat
   * that as ours. Null when the key was preserved or not injected.
   */
  injectedRealtimeWsBaseUrl?: string | null;
  /**
   * The root `web_search` value this injection wrote, when it wrote one.
   *
   * Same reasoning as {@link injectedOpenaiBaseUrl}, for the one other root key whose value is a
   * mode Codex reads: the marker comment above `web_search = "disabled"` does not survive a Codex
   * app reserialize, and without value evidence the next injection cannot tell our line from the
   * operator's. The failure that buys is quiet: a re-enabled sidecar whose client still has the
   * native tool switched off has nothing to intercept, which is the empty state the switch exists
   * to avoid.
   */
  injectedRootWebSearch?: string | null;
  /**
   * The user-owned root `web_search` line this injection REMOVED while the sidecar was off.
   *
   * Two root keys of the same name are invalid TOML, so the operator's mode has to leave the file
   * for as long as the switch is off. Recording the exact line is what puts it back when the
   * sidecar is switched on again — including for a line the snapshot predates, which is the case
   * `ocx restore` alone cannot cover.
   */
  replacedRootWebSearch?: string | null;
  /**
   * The resolved catalog path this injection actually wrote to. Older journals may store a
   * config-relative binding.
   *
   * #1798: restore re-resolves the catalog from the CURRENT config, so a Codex app rewrite
   * that dropped `model_catalog_json` sends restore to the default catalog while the
   * proxy-written one is left routed. The injected path is the only durable record of which
   * file we actually touched.
   */
  injectedCatalogPath?: string | null;
  /** The root binding we wrote. Null means config.toml retained user ownership or had no binding. */
  injectedCatalogBinding?: string | null;
  /**
   * The marker-owned `[agents]` default values this injection wrote, keyed by TOML key.
   *
   * #7425: the marker comment proves OpenCodex wrote a line once, not that the value is still
   * ours. A user (or a comment-preserving Codex settings writer) can change the value and keep
   * the comment, and the next sync used to revert it. The recorded value is what tells an
   * untouched managed line apart from an edited one. Null when no managed default was written.
   */
  injectedSubagentDefaults?: WrittenSubagentDefaults | null;
  /**
   * Every root routing URL injections under this journal wrote, newest last, bounded.
   *
   * The latest-value fields above prove only the most recent write. The Codex app can rewrite
   * config.toml from its own older copy, putting back an EARLIER injection's URL without the marker
   * comment; with only the latest value as evidence, sync took that URL for the user's, snapshotted
   * it as native and kept pointing Codex at a dead port that restore could never remove.
   */
  injectedRootHistory?: InjectedRootHistory;
  /** Injection binding survives native snapshot replacement and is released by native restore. */
  opencodexHome?: string;
  pid: number;
  owner?: JournalOwner;
  timestamp: string;
}

export interface RestoreJournalResult {
  recoveryBackupDir?: string;
  /** The shared config write lock was held by another opencodex writer; restore did not run. */
  lockBusy?: true;
  lockUnsafe?: string;
  /** An unchanged generated profile could not be restored; distinct from a preserved user edit. */
  profileRestoreFailed?: true;
  ownershipRefusal?: CodexHomeOwnerRefusalReason;
  /** The journal cannot be removed. Asked before the first write, so usually nothing was written. */
  journalRetained?: true;
  configRestored: boolean;
  profileRestored: boolean;
  /** True only when restore rewrote or removed a file (not when state was already original). */
  configRewritten: boolean;
  profileRewritten: boolean;
  configChanged: boolean;
  profileChanged: boolean;
  complete: boolean;
  /** A changed artifact has no recorded injected hash, so snapshot ownership is unknown. */
  unverified: boolean;
}

function sha256(content: string | null): string | null {
  return content === null ? null : createHash("sha256").update(content).digest("hex");
}

function defaultOwnershipAllowsSnapshot(journal: Journal, config: string | null): boolean {
  const written = parseInjectedSubagentDefaults(journal.injectedSubagentDefaults);
  if (!written || config === null) return true;
  // A first-injection hash may match after a later managed write. If the newer ownership
  // evidence preserves a value that bare markers would remove, use field-level restore.
  // An ambiguous transform likewise cannot authorize replaying the whole snapshot.
  const byRecord = transformManagedSubagentDefaults(config, null, written);
  const byMarker = transformManagedSubagentDefaults(config, null);
  return byRecord.ok && byMarker.ok && byRecord.content === byMarker.content;
}

function compareJournalState(journal: Journal, config: string | null, profile: string | null) {
  const originalConfig = Buffer.from(journal.originalConfig, "base64").toString("utf-8");
  const originalProfile = journal.originalProfile === null
    ? null
    : Buffer.from(journal.originalProfile, "base64").toString("utf-8");
  const configHashKnown = typeof journal.injectedConfigHash === "string" && journal.injectedConfigHash.length > 0;
  // A first connection makes the missing file, and its original is empty. Without the hash nothing proves that it was one.
  const configAlreadyOriginal = config === originalConfig || (config === null && originalConfig === "" && configHashKnown);
  const profileAlreadyOriginal = profile === originalProfile;
  const profileHashKnown = journal.injectedProfileHash !== undefined;
  return {
    originalConfig,
    originalProfile,
    configAlreadyOriginal,
    profileAlreadyOriginal,
    configHashKnown,
    profileHashKnown,
    configUnchanged: configAlreadyOriginal || (
      configHashKnown && sha256(config) === journal.injectedConfigHash
      && defaultOwnershipAllowsSnapshot(journal, config)
    ),
    profileUnchanged: profileAlreadyOriginal || (profileHashKnown && sha256(profile) === (journal.injectedProfileHash ?? null)),
    unverified: (!configHashKnown && !configAlreadyOriginal) || (!profileHashKnown && !profileAlreadyOriginal),
  };
}

/** Read-only check of the pre-injection snapshot input, never the newly injected bytes. */
export function hasUnverifiedJournalBaseline(config: string | null, profile: string | null): boolean {
  const journal = readJournal(false);
  return journal !== null && compareJournalState(journal, config, profile).unverified;
}

/** Offline doctor evidence. Print only fixed file names and comparison results. */
export function describeUnverifiedJournal(home: string): string[] {
  const read = readCodexHomeJournal(join(home, CODEX_HOME_JOURNAL_FILE));
  if (read.kind === "missing") return [];
  if (read.kind === "unknown") return ["Codex journal could not be read safely."];
  const journal = read.journal as unknown as Journal;
  const validHash = (value: unknown) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
  if (journal.injectedConfigHash !== undefined && !validHash(journal.injectedConfigHash)
    || journal.injectedProfileHash != null && !validHash(journal.injectedProfileHash)) {
    return ["Codex journal contains invalid injected-state evidence."];
  }
  if (journal.injectedConfigHash !== undefined && journal.injectedProfileHash !== undefined) return [];
  for (const original of [journal.originalConfig, journal.originalProfile]) {
    if (original !== null && Buffer.from(original, "base64").toString("base64") !== original) {
      return ["Codex journal contains an unreadable original snapshot."];
    }
  }
  try {
    assertCodexHomeOwner(home);
    const unreadable: string[] = [];
    const inspect = (name: "config.toml" | "opencodex.config.toml") => {
      const path = join(home, name);
      try {
        const content = readBoundedCodexConfig(path);
        if (content !== null || codexHomeIsAbsent(path)) return content;
      } catch {
        // Report only the fixed filename, including when the filesystem error contains a path.
      }
      unreadable.push(`${name} could not be read safely.`);
    };
    const config = inspect("config.toml");
    const profile = inspect("opencodex.config.toml");
    if (config === undefined || profile === undefined) return unreadable;
    const comparison = compareJournalState(journal, config, profile);
    if (!comparison.unverified) return [];
    const describe = (file: string, current: string | null, original: string | null, recorded: boolean) => {
      let state = current === original ? "matches original" : "differs from original";
      if (current === null) state = original === null ? "absent in both states" : "now absent";
      else if (original === null) state = "created since original";
      return `${file}: ${state}. Injected state ${recorded ? "recorded" : "not recorded"}.`;
    };
    return [
      describe("config.toml", config, comparison.originalConfig, comparison.configHashKnown),
      describe("opencodex.config.toml", profile, comparison.originalProfile, comparison.profileHashKnown),
      "Keep the current files and opencodex-journal.json. Compare the saved originals with the current files before choosing a recovery baseline.",
    ];
  } catch (error) {
    if (error instanceof CodexHomeOwnerRefusal) return [error.message];
    return ["Codex journal comparison unavailable."];
  }
}

/** What a plain native restore's journal step would do to config.toml and the profile. */
export type JournalRestorePreview =
  | { kind: "none" }
  | { kind: "unverified" }
  | { kind: "profile-symlink" }
  | {
      kind: "planned";
      /** Bytes the journal replay writes to config.toml, or null when it writes none. */
      configWrite: string | null;
      configRestored: boolean;
      profileRestored: boolean;
      profileChanged: boolean;
      /** Profile after the step: bytes, null for removed, undefined for untouched. */
      profileAfter: string | null | undefined;
    };

/**
 * Read-only twin of {@link restoreJournalState} for the plain restore path (no field-level
 * recovery, no client disconnect recovery): the same journal read and the same comparison,
 * and no lock, write or journal cleanup. Used by the Connections restore preview.
 */
export function previewJournalRestore(currentConfig: string | null, currentProfile: string | null): JournalRestorePreview {
  const journal = readJournal(false);
  if (!journal) return { kind: "none" };
  const comparison = compareJournalState(journal, currentConfig, currentProfile);
  if (comparison.unverified) return { kind: "unverified" };
  const { configUnchanged, profileUnchanged } = comparison;
  if (profileUnchanged && (!comparison.profileAlreadyOriginal || comparison.originalProfile === null)) {
    try { if (lstatSync(CODEX_PROFILE_PATH).isSymbolicLink()) return { kind: "profile-symlink" }; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return { kind: "profile-symlink" }; }
  }
  const replay = configUnchanged && !comparison.configAlreadyOriginal;
  const profileReplay = profileUnchanged && !comparison.profileAlreadyOriginal;
  return {
    kind: "planned",
    configWrite: replay && comparison.originalConfig !== currentConfig ? comparison.originalConfig : null,
    configRestored: comparison.configAlreadyOriginal || configUnchanged,
    profileRestored: comparison.profileAlreadyOriginal || profileUnchanged,
    profileChanged: !profileUnchanged,
    profileAfter: profileReplay ? comparison.originalProfile : undefined,
  };
}

export interface WriteJournalOptions {
  /**
   * The caller's verdict on the config it is about to transform: false when
   * `hasInjectedCodexRouting` matched. This does NOT decide whether the content
   * may be journaled — that is checked below, from the bytes themselves. It only
   * authorizes REPLACING an existing snapshot, which is why omitting it still
   * allows a first snapshot but never an overwrite.
   */
  currentStateIsNative?: boolean;
  /**
   * The exact bytes the caller classified. Journaling these rather than re-reading
   * the file keeps the snapshot and the verdict describing the same content when
   * another process rewrites config.toml mid-flight.
   */
  configContent?: string;
  owner?: { kind: "process" } | { kind: "client"; apiKeyId: string };
}

/** Whether a connection takes this config.toml for the original and replaces the journal with a new snapshot. */
export function journalBaselineIsNative(nativeInput: string): boolean {
  // Value evidence survives an app rewrite that drops the ownership comments, including one that
  // puts back an EARLIER injection's URL from the app's own copy of the file.
  const ownsRoot = (key: Parameters<typeof journaledInjectedRootValues>[0]) => {
    const value = rootTomlString(nativeInput, key);
    return value !== null && journaledInjectedRootValues(key, { readOnly: true }).includes(value);
  };
  return !hasInjectedCodexRouting(nativeInput) && !ownsRoot("openai_base_url") && !ownsRoot(REALTIME_WS_BASE_URL_KEY);
}

/**
 * Snapshot the pre-injection Codex state.
 *
 * Only native (non-opencodex-owned) config may be journaled, and native config
 * always supersedes an older snapshot. The first half stops a re-inject from
 * recording opencodex's own routing as the user's original — which would survive
 * `ocx stop` and make the injection unremovable. The second half is the #477 fix:
 * without it the first snapshot a machine ever takes is the only one it ever has,
 * so an unclean shutdown days later replays a day-one config over the user's
 * plugins, model choice, and trusted projects.
 */
export function writeJournal(options: WriteJournalOptions = {}, hooks: AtomicWriteHooks = {}): void {
  assertCodexHomeOwner(CODEX_HOME);
  if (!existsSync(CODEX_CONFIG_PATH)) return;
  const config = options.configContent ?? readFileSync(CODEX_CONFIG_PATH, "utf-8");
  // Ownership is decided HERE, from the bytes about to be journaled — never taken
  // on the caller's word. A caller that says "native" about injected content would
  // otherwise make opencodex's own routing the user's permanent "original".
  if (hasInjectedCodexRouting(config)) return;
  // The caller's verdict only authorizes REPLACEMENT. It is weaker evidence than
  // the check above (it may describe bytes read a moment earlier), so an
  // unclassified call creates a first snapshot but never overwrites one.
  const inspection = readCodexHomeJournal(JOURNAL_PATH);
  if (inspection.kind === "unknown") {
    throw new CodexHomeOwnerRefusal("owner-unknown");
  }
  const previous = inspection.kind === "read" ? inspection.journal as unknown as Journal : null;
  if (previous && options.currentStateIsNative !== true) return;
  const profile = existsSync(CODEX_PROFILE_PATH)
    ? readFileSync(CODEX_PROFILE_PATH, "utf-8")
    : null;
  const journal: Journal = {
    version: 1,
    originalConfig: Buffer.from(config).toString("base64"),
    originalProfile: profile !== null ? Buffer.from(profile).toString("base64") : null,
    opencodexHome: opencodexHomeForInjection(previous?.opencodexHome),
    ...(previous ? { injectedRootHistory: appendInjectedRootHistory(previous.injectedRootHistory, {
      openai_base_url: previous.injectedOpenaiBaseUrl,
      experimental_realtime_ws_base_url: previous.injectedRealtimeWsBaseUrl,
    }) } : {}),
    pid: process.pid,
    owner: options.owner?.kind === "client"
      ? { kind: "client", apiKeyId: options.owner.apiKeyId }
      : { kind: "process", pid: process.pid, ...selfHolderIdentity() },
    timestamp: new Date().toISOString(),
  };
  atomicWriteFile(JOURNAL_PATH, JSON.stringify(journal), undefined, { ...hooks, syncBeforeRename: true });
}

export interface InjectedJournalOwnership {
  injectedOpenaiBaseUrl: string | null;
  injectedRealtimeWsBaseUrl: string | null;
  injectedCatalogPath: string | null;
  injectedCatalogBinding?: string | null;
  /** Omitted by callers that inject no `web_search` line, which is the value it then records. */
  injectedRootWebSearch?: string | null;
  /** Omitted by callers that removed no user `web_search` line. */
  replacedRootWebSearch?: string | null;
  /** Omitted by callers that wrote no managed `[agents]` default, which is the value it then records. */
  injectedSubagentDefaults?: WrittenSubagentDefaults | null;
  injectedAgyTaskMcp?: boolean;
}

export function markJournalInjectedState(
  config: string,
  profile: string | null,
  ownership: InjectedJournalOwnership,
  hooks: AtomicWriteHooks = {},
): void {
  const text = injectedJournalText(config, profile, ownership);
  if (text !== null) atomicWriteFile(JOURNAL_PATH, text, undefined, { ...hooks, syncBeforeRename: true });
}

/**
 * The journal once `config` and `profile` are written, or null without a journal. An injection computes it before it
 * replaces config.toml, so that a process that dies in between leaves the evidence in its change record.
 */
export function injectedJournalText(config: string, profile: string | null, ownership: InjectedJournalOwnership): string | null {
  assertCodexHomeOwner(CODEX_HOME);
  const inspection = readCodexHomeJournal(JOURNAL_PATH);
  if (inspection.kind === "unknown") throw new CodexHomeOwnerRefusal("owner-unknown");
  const journal = inspection.kind === "read" ? inspection.journal as unknown as Journal : null;
  if (!journal) return null;
  // The first exact injected config is the only safe whole-snapshot restore boundary for
  // the first native snapshot. A later reinjection may preserve user edits made while routed;
  // hashing those newer bytes and restoring the first snapshot would delete those edits.
  // Keep the first hash so changed/reinjected configs take the owned-field fallback path.
  journal.injectedConfigHash ??= sha256(config) ?? undefined;
  journal.injectedConfigFields = captureJournalConfigFields(config, ownership);
  // Codex can write back a stale, comment-free copy after delegation was disabled.
  journal.injectedAgyTaskMcp ||= ownership.injectedAgyTaskMcp === true;
  // The profile file is wholly generated by OpenCodex, so its latest exact hash remains safe
  // to refresh and lets restore remove the latest generated profile after a port change.
  journal.injectedProfileHash = sha256(profile);
  // The values about to be replaced were ours too. A journal written before this history existed
  // carries them only in the latest-value fields, so record them before the overwrite below.
  journal.injectedRootHistory = appendInjectedRootHistory(journal.injectedRootHistory, {
    openai_base_url: journal.injectedOpenaiBaseUrl,
    experimental_realtime_ws_base_url: journal.injectedRealtimeWsBaseUrl,
  });
  // Only the caller knows which values it actually owns. Deriving these from the final TOML
  // would mistake a preserved user override for injected routing.
  journal.injectedOpenaiBaseUrl = ownership.injectedOpenaiBaseUrl;
  journal.injectedRealtimeWsBaseUrl = ownership.injectedRealtimeWsBaseUrl;
  journal.injectedRootWebSearch = ownership.injectedRootWebSearch ?? null;
  journal.replacedRootWebSearch = ownership.replacedRootWebSearch ?? null;
  journal.injectedSubagentDefaults = ownership.injectedSubagentDefaults ?? null;
  journal.injectedCatalogPath = ownership.injectedCatalogPath;
  journal.injectedCatalogBinding = ownership.injectedCatalogBinding;
  journal.injectedRootHistory = appendInjectedRootHistory(journal.injectedRootHistory, {
    openai_base_url: ownership.injectedOpenaiBaseUrl,
    experimental_realtime_ws_base_url: ownership.injectedRealtimeWsBaseUrl,
  });
  journal.opencodexHome = opencodexHomeForInjection(journal.opencodexHome);
  return JSON.stringify(journal);
}

/**
 * The root `openai_base_url` the last injection wrote, or null when it wrote none.
 *
 * #1798: the fallback strip recognizes an injected URL by the marker COMMENT above it,
 * and a Codex app rewrite keeps values while dropping comments. This is the evidence that
 * survives such a rewrite, so restore can still prove the URL is ours -- and, just as
 * importantly, prove that a DIFFERENT URL is not.
 */
export function journaledInjectedOpenaiBaseUrl(options: { readOnly?: boolean } = {}): string | null {
  return readJournal(options.readOnly !== true)?.injectedOpenaiBaseUrl ?? null;
}

/** The root `experimental_realtime_ws_base_url` the last injection wrote, or null. */
export function journaledInjectedRealtimeWsBaseUrl(options: { readOnly?: boolean } = {}): string | null {
  return readJournal(options.readOnly !== true)?.injectedRealtimeWsBaseUrl ?? null;
}

/** Every value injections under this journal wrote for a root routing URL, latest first. */
export function journaledInjectedRootValues(key: InjectedRootKey, options: { readOnly?: boolean } = {}): string[] {
  const journal = readJournal(options.readOnly !== true);
  if (!journal) return [];
  const latest = key === "openai_base_url" ? journal.injectedOpenaiBaseUrl : journal.injectedRealtimeWsBaseUrl;
  const values = [latest, ...[...(parseInjectedRootHistory(journal.injectedRootHistory)[key] ?? [])].reverse()];
  return [...new Set(values.filter((value): value is string => typeof value === "string" && value.length > 0))];
}

/** The root `web_search` value the last injection wrote, or null when it wrote none. */
export function journaledInjectedRootWebSearch(options: { readOnly?: boolean } = {}): string | null {
  return readJournal(options.readOnly !== true)?.injectedRootWebSearch ?? null;
}

/** The user-owned root `web_search` line the last injection removed, or null when there was none. */
export function journaledReplacedRootWebSearch(options: { readOnly?: boolean } = {}): string | null {
  return readJournal(options.readOnly !== true)?.replacedRootWebSearch ?? null;
}

/** The catalog path the last injection wrote to, or null when none was recorded. */
export function journaledInjectedCatalogPath(): string | null {
  const path = readJournal()?.injectedCatalogPath;
  return typeof path === "string" && path ? resolveCodexCatalogPath(CODEX_CONFIG_PATH, path) : null;
}

/** Config ownership is distinct from the catalog file selected for an injection. */
export function journaledOwnedCatalogBinding(options: { readOnly?: boolean } = {}): string | null {
  const journal = readJournal(options.readOnly !== true);
  return journal ? ownedJournalCatalogBinding(journal) : null;
}

/**
 * The managed `[agents]` default values the last injection wrote, or null when there is no
 * record. The journal is read from disk, so only string values for the two known keys count.
 */
export function journaledInjectedSubagentDefaults(options: { readOnly?: boolean } = {}): WrittenSubagentDefaults | null {
  return parseInjectedSubagentDefaults(readJournal(options.readOnly !== true)?.injectedSubagentDefaults);
}

export function journaledAgyTaskMcp(readOnly = false): boolean {
  return readJournal(!readOnly)?.injectedAgyTaskMcp === true;
}

function parseInjectedSubagentDefaults(recorded: unknown): WrittenSubagentDefaults | null {
  if (typeof recorded !== "object" || recorded === null) return null;
  const written: WrittenSubagentDefaults = {};
  for (const key of ["default_subagent_model", "default_subagent_reasoning_effort"] as const) {
    const value = (recorded as Record<string, unknown>)[key];
    if (typeof value === "string") written[key] = value;
  }
  return Object.keys(written).length > 0 ? written : null;
}

/** Successful field-level native restore releases ownership while retaining recovery evidence. */
export function releaseJournalHomeBinding(hooks: AtomicWriteHooks = {}): void {
  assertCodexHomeOwner(CODEX_HOME);
  const inspection = readCodexHomeJournal(JOURNAL_PATH);
  if (inspection.kind === "unknown") throw new CodexHomeOwnerRefusal("owner-unknown");
  if (inspection.kind === "missing" || inspection.journal.opencodexHome === undefined) return;
  delete inspection.journal.opencodexHome;
  atomicWriteFile(JOURNAL_PATH, JSON.stringify(inspection.journal), undefined, { ...hooks, syncBeforeRename: true });
}

// Kept compatible with existing read-only callers; invalid evidence is never cleanup authority.
function readJournal(_cleanInvalid = true): Journal | null {
  const inspected = readCodexHomeJournal(JOURNAL_PATH);
  return inspected.kind === "read" ? inspected.journal as unknown as Journal : null;
}

/**
 * Who owns the journal. `readOnly` never deletes an unreadable journal: a background reader (the
 * routing healer, `routing-healer.ts`) must not destroy recovery evidence it only looked at.
 */
export function journalOwner(options: { readOnly?: boolean } = {}): JournalOwner | null {
  const journal = readJournal(options.readOnly !== true);
  if (!journal) return null;
  if (journal.owner?.kind === "client" && typeof journal.owner.apiKeyId === "string" && journal.owner.apiKeyId) {
    return { kind: "client", apiKeyId: journal.owner.apiKeyId };
  }
  const processOwner = journalProcessOwner(journal.owner);
  if (processOwner) return processOwner;
  return Number.isSafeInteger(journal.pid) && journal.pid > 0
    ? { kind: "process", pid: journal.pid }
    : null;
}

export function restoreJournalState(
  options: { heldConfigWriteLock?: LockHandle; preserveConfigEdits?: boolean; recoverConfigForClient?: string; deferRemoval?: boolean; beforeWrite?: () => void;
    /** Called as soon as config.toml was written, because a later step can still throw. */
    configWritten?: (written: boolean) => void;
    /** The caller can still put the journal back, so it drops the record of an interrupted connection itself at the end. */
    undoable?: boolean } = {},
): RestoreJournalResult {
  if (codexHomeIsAbsent(CODEX_HOME)) return {
    configRestored: false, profileRestored: false, configRewritten: false, profileRewritten: false,
    configChanged: false, profileChanged: false, complete: false, unverified: false,
  };
  const locked = withConfigWriteLockHeld(CODEX_CONFIG_PATH, options.heldConfigWriteLock, held => {
  try { assertCodexHomeOwner(CODEX_HOME); }
  catch (error) {
    if (!(error instanceof CodexHomeOwnerRefusal)) throw error;
    return { configRestored: false, profileRestored: false, configRewritten: false, profileRewritten: false,
      configChanged: false, profileChanged: false, complete: false, unverified: true, ownershipRefusal: error.reason };
  }
  beginCodexWriteSection(held);
  // Settling can replace the journal, so it belongs behind the caller's check like every other write.
  const { beforeWrite } = options;
  const change = beforeWrite
    ? withConfigMutationLockSync(() => { beforeWrite(); return settleCodexChange(held); }) : settleCodexChange(held);
  if (change === "ambiguous" || change === "unreadable" || interruptedCodexRestore()?.unreadable) return { configRestored: false, profileRestored: false, configRewritten: false, profileRewritten: false,
    configChanged: false, profileChanged: false, complete: false, unverified: true };
  dropSupersededCodexRestore();
  const journal = readJournal();
  if (!journal) {
    return { configRestored: false, profileRestored: false, configRewritten: false, profileRewritten: false,
      configChanged: false, profileChanged: false, complete: false, unverified: false };
  }
  const currentConfig = existsSync(CODEX_CONFIG_PATH) ? readFileSync(CODEX_CONFIG_PATH, "utf-8") : null;
  const currentProfile = existsSync(CODEX_PROFILE_PATH) ? readFileSync(CODEX_PROFILE_PATH, "utf-8") : null;
  const comparison = compareJournalState(journal, currentConfig, currentProfile);
  const { configUnchanged, profileUnchanged } = comparison;
  const recovery = options.recoverConfigForClient !== undefined;
  if (recovery && (!options.recoverConfigForClient || journal.owner?.kind !== "client"
    || journal.owner.apiKeyId !== options.recoverConfigForClient)) throw new Error("disconnect recovery refused: Codex journal must belong to the connected client key");
  // A legacy record or interruption before markJournalInjectedState is not proof that
  // later bytes belong to OpenCodex. Keep the whole pair and its recovery evidence intact.
  if ((!recovery && comparison.unverified) || (recovery && !profileUnchanged)) {
    return {
      configRestored: comparison.configAlreadyOriginal,
      profileRestored: comparison.profileAlreadyOriginal,
      configRewritten: false,
      profileRewritten: false,
      configChanged: !configUnchanged,
      profileChanged: !profileUnchanged,
      complete: false,
      unverified: comparison.unverified,
    };
  }

  const fieldRestore = (recovery || options.preserveConfigEdits && !configUnchanged) && currentConfig !== null
    ? restoreJournalConfigFields(currentConfig, comparison.originalConfig, journal, recovery) : null;
  if ((recovery || options.preserveConfigEdits && !configUnchanged) && fieldRestore === null) {
    return { configRestored: false, profileRestored: comparison.profileAlreadyOriginal,
      configRewritten: false, profileRewritten: false, configChanged: true,
      profileChanged: !profileUnchanged, complete: false, unverified: false };
  }

  // A matching byte hash does not authorize following a newly substituted profile link.
  // Refuse the complete pair before restoring config or deleting its recovery journal.
  let profileIsSymlink = false;
  if (profileUnchanged && (!comparison.profileAlreadyOriginal || comparison.originalProfile === null)) {
    try { profileIsSymlink = lstatSync(CODEX_PROFILE_PATH).isSymbolicLink(); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  if (profileIsSymlink) {
    return {
      configRestored: comparison.configAlreadyOriginal, profileRestored: false,
      configRewritten: false, profileRewritten: false,
      configChanged: !configUnchanged, profileChanged: false,
      complete: false, unverified: false, profileRestoreFailed: true as const,
    };
  }
  const writes = (configUnchanged || fieldRestore !== null) && !comparison.configAlreadyOriginal || profileUnchanged && !comparison.profileAlreadyOriginal;
  if (writes && !journalCanBeRemoved()) {
    return {
      configRestored: comparison.configAlreadyOriginal, profileRestored: comparison.profileAlreadyOriginal,
      configRewritten: false, profileRewritten: false,
      configChanged: !configUnchanged, profileChanged: !profileUnchanged,
      complete: false, unverified: false, journalRetained: true as const,
    };
  }
  assertCodexHomeOwner(CODEX_HOME);
  options.beforeWrite?.();
  const recoveryBackupDir = recovery
    ? snapshotDisconnectRecovery(CODEX_HOME, currentConfig, currentProfile, journal) : undefined;
  let configRestored = comparison.configAlreadyOriginal;
  let profileRestored = comparison.profileAlreadyOriginal;
  let configRewritten = false;
  let profileRewritten = false;
  const wasUnclear = interruptedCodexRestore()?.unclear === true;
  const restoredConfig = fieldRestore ?? comparison.originalConfig;
  if ((configUnchanged || fieldRestore !== null) && !configRestored) {
    // Published only over the bytes this decision was computed from; a write that landed since
    // is refused rather than replaced, and the journal stays for a retry.
    if (restoredConfig !== currentConfig) {
      options.beforeWrite?.();
      publishCodexConfigIfUnchanged(held, "journal", currentConfig, restoredConfig, () => { configRewritten = true; options.configWritten?.(true); });
    }
    configRestored = true;
  }
  if (profileUnchanged && !profileRestored) {
    const publish = replaceIfUnchanged(currentProfile, comparison.originalProfile, {
      site: "profile", published: () => recordPublishedCodexProfile(held, comparison.originalProfile),
    });
    if (comparison.originalProfile !== null) {
      publishCodexArtifact(CODEX_PROFILE_PATH, held, publish);
      profileRestored = true;
      profileRewritten = true;
    } else if (existsSync(CODEX_PROFILE_PATH)) {
      // "There was no profile before, so remove the one we generated." Claiming success
      // without checking is how a caller ends up deleting the journal, reporting a clean
      // restore, and leaving our profile on disk with nothing left that records it should
      // not be there. ENOENT is the one benign outcome: the file is already gone, which is
      // the state we wanted.
      try {
        publishCodexArtifact(CODEX_PROFILE_PATH, held, publish);
        profileRestored = true;
        profileRewritten = true;
      } catch (error) {
        // An edit since the comparison is refused like one of config.toml, and can be retried.
        if (error instanceof ConfigWriteContentChanged) throw error;
        profileRestored = (error as NodeJS.ErrnoException).code === "ENOENT";
      }
    } else {
      profileRestored = true;
    }
  }
  let complete = configRestored && profileRestored, journalRetained = false;
  if (complete && !options.deferRemoval) {
    try { publishCodexArtifact(JOURNAL_PATH, held, (_path, hooks) => removeJournal(hooks)); }
    catch { complete = false; }
    // removeJournal() does not say when it failed, and what the journal describes is not over while it is there.
    if (!journalIsMissing()) {
      complete = false;
      journalRetained = true;
      // Left behind it would be replayed over a later edit. So the files go back to what it describes, and a later try does all
      // of it. A restore that can undo everything does that itself.
      if (!options.undoable && (configRewritten || profileRewritten)) {
        // Each file on its own: one that somebody changed meanwhile stays, and must not keep the other from going back.
        const back = (takeBack: () => void): void => {
          try { takeBack(); } catch (error) {
            console.error(`⚠️ A Codex file could not be taken back after its recovery failed, and was left as it is (${error instanceof Error ? error.message : String(error)}).`);
          }
        };
        if (configRewritten && currentConfig !== null) back(() => publishCodexConfigIfUnchanged(held, "compensate", restoredConfig, currentConfig, () => {
          configRewritten = false;
          configRestored = comparison.configAlreadyOriginal;
          options.configWritten?.(false);
        }));
        if (profileRewritten) back(() => publishCodexArtifact(CODEX_PROFILE_PATH, held, replaceIfUnchanged(comparison.originalProfile, currentProfile, {
          site: "compensate", published: () => {
            recordPublishedCodexProfile(held, currentProfile);
            profileRewritten = false;
            profileRestored = comparison.profileAlreadyOriginal;
          },
        })));
        if (!wasUnclear && !configRewritten) back(() => noteCarriedOnRestoreUndone(held));
      }
    }
    if (complete && !options.undoable) { dropSettledCodexChange(held); noteCarriedOnRestoreDone(held); }
  }
  return {
    ...(recoveryBackupDir ? { recoveryBackupDir } : {}),
    configRestored,
    profileRestored,
    configRewritten,
    profileRewritten,
    configChanged: !configUnchanged,
    profileChanged: !profileUnchanged,
    complete,
    unverified: false,
    ...(journalRetained ? { journalRetained: true as const } : {}),
    ...(profileUnchanged && !profileRestored ? { profileRestoreFailed: true as const } : {}),
  };
  });
  if (!locked.ok) {
    // Busy is not a verdict on the journal — report it as its own fact so a
    // caller cannot mistake it for a failed or unneeded restore. Nothing was
    // read yet, so the changed-file fields cannot be computed.
    return {
      configRestored: false,
      profileRestored: false,
      configRewritten: false,
      profileRewritten: false,
      configChanged: false,
      profileChanged: false,
      complete: false,
      unverified: false,
      ...(locked.error === "unsafe" ? { lockUnsafe: configWriteLockFailureMessage(locked) } : { lockBusy: true as const }),
    };
  }
  return locked.value;
}

export function restoreJournal(): boolean {
  return restoreJournalState().complete;
}

function warnIncomplete(restored: RestoreJournalResult): void {
  const nothingToRestore = restored.journalRetained && restored.configRestored && restored.profileRestored && !restored.configRewritten && !restored.profileRewritten;
  console.error(nothingToRestore
    ? "⚠️ Codex journal recovery found nothing to restore, but the journal could not be removed; it will be retried on the next start."
    : restored.journalRetained ? `⚠️ Codex journal recovery was incomplete, because the journal could not be removed (${JOURNAL_PATH}); check who may write there, then run ocx restore.`
      : "⚠️ Codex journal recovery was incomplete; the journal was preserved — check the Codex files.");
}

export interface ReconcileJournalOptions {
  activeClientApiKeyId?: string;
  /**
   * #7423: an update stopped the previous proxy and handed its Codex routing to this one.
   * A process-owned journal whose owner is gone is then adopted rather than replayed, so
   * startup does not restore native config in the seconds before its own sync re-injects.
   */
  adoptUpdateHandover?: boolean;
}

/**
 * Called by `connectClient` right after its connection commits, when its injection ran: the
 * client takes over a journal another owner wrote (a standalone proxy's injection it re-injected
 * over), keeping the original snapshot. Before the commit the journal stays its writer's, so a
 * runtime starting mid-connect sees a live process owner and leaves it alone. Without the takeover
 * the first start after that process exited (a supervisor relaunch after `ocx connect --link` and
 * `ocx restart`) read it as a crashed session and restored native Codex under the new link.
 * Only a process-written journal is taken: another client's journal belongs to a later connection
 * (a stale sync must never claim it), and `beforeWrite` re-runs the caller's connection guard under
 * the Codex config lock and the config mutation lock together with the write, so a connection that
 * changed since its injection writes nothing and none can change before the write lands.
 * Outcomes: `adopted`, `owned` (already this client's), `missing` (no journal), `foreign` (another
 * client's journal, left alone; see {@link journalHandoverIncomplete}).
 */
export type JournalAdoption = "adopted" | "owned" | "missing" | "foreign";

/**
 * Whether routing is still at risk after a handover. No journal (external providers leave none)
 * gives startup recovery nothing to restore; only another client's journal is restored over this
 * connection on the next start.
 */
export function journalHandoverIncomplete(adoption: JournalAdoption): boolean {
  return adoption === "foreign";
}

export function adoptJournalForClient(apiKeyId: string, beforeWrite: () => void = () => {}): JournalAdoption {
  if (codexHomeIsAbsent(CODEX_HOME)) return "missing";
  const locked = withConfigWriteLockHeld(CODEX_CONFIG_PATH, undefined, (handle): JournalAdoption => {
    assertCodexHomeOwner(CODEX_HOME);
    beginCodexWriteSection(handle);
    if (codexChangeRecorded()) {
      const change = withConfigMutationLockSync(() => { beforeWrite(); return settleCodexChange(handle); });
      if (change === "ambiguous" || change === "unreadable") throw new Error(UNSETTLED_CODEX_CHANGE);
    }
    // Only a confirmed absence is safe; an unreadable journal may still hold a restorable owner.
    const inspection = readCodexHomeJournal(JOURNAL_PATH);
    if (inspection.kind === "unknown") throw new CodexHomeOwnerRefusal("owner-unknown");
    if (inspection.kind === "missing") return "missing";
    const journal = inspection.journal as unknown as Journal;
    if (journal.owner?.kind === "client") return journal.owner.apiKeyId === apiKeyId ? "owned" : "foreign";
    // Codex lock, then the mutation lock (the injection's order): guard and write as one step.
    return withConfigMutationLockSync(() => {
      beforeWrite();
      const adopted = JSON.stringify({ ...journal, owner: { kind: "client", apiKeyId } });
      publishCodexArtifact(JOURNAL_PATH, handle, (path, hooks) => atomicWriteFile(path, adopted, undefined, { ...hooks, syncBeforeRename: true }));
      return "adopted" as const;
    });
  });
  if (!locked.ok) throw new Error(locked.error === "unsafe" ? configWriteLockFailureMessage(locked) : "the Codex config lock is busy");
  return locked.value;
}

const FINISH_WAIT_MS = 1_000;

/**
 * What a connection does before it decides anything. An injection that died before its coordinator commit left routing
 * without a row, which no later one may adopt, so its routing goes out first, as at every start. An unfinished restore is
 * taken to its end, so nothing half restored becomes the new original. Returns why nothing may be written, or null.
 * "automatic" is for a sync nobody asked for: it asks again under the lock whether a restore became unclear since it began.
 * "changed" is called with true when config.toml was written, and with false when that write was taken back.
 */
export async function finishInterruptedCodexWork(allowed?: () => void, automatic = false, changed?: (written: boolean) => void): Promise<string | null> {
  try {
    const left = await finishInterrupted("connecting", !automatic ? allowed : () => {
      allowed?.();
      const skip = automaticCodexWriteSkip();
      if (skip) throw new AutomaticWriteHeldBack(skip.message);
    }, changed);
    if (left === null || left.kind !== "routing") return left?.reason ?? null;
    // With a row a connection goes over what is left. Without one it is refused, and that has to be known before the catalog.
    return codexCoordinatorHasNoRow() ? left.reason : null;
  } catch (error) {
    if (error instanceof AutomaticWriteHeldBack) return error.message;
    throw error;
  }
}

class AutomaticWriteHeldBack extends Error {}

const notTakenOut = (reason: string): string =>
  `${reason} It could not be taken out completely now. Check config.toml and opencodex.config.toml, then run ocx restore, or ocx restore --set-aside-interrupted to keep your files as they are with a backup.`;

/**
 * The same for a person's sync that does not connect Codex, because it is off, not selected, or owned by another provider.
 * An unclear restore is not a sync's business, so that is a reason to write nothing.
 */
export async function finishInterruptedCodexConnection(beforeWrite?: () => void, changed?: (written: boolean) => void): Promise<string | null> {
  return (await finishInterrupted("syncing", beforeWrite, changed))?.reason ?? null;
}

/** The same for a person's restore under another provider, which finishes an interrupted restore as well. It does not wait for the lock: a caller that can has it already. */
export function finishBeforeExternalRestore(beforeWrite?: () => void, held?: LockHandle): string | null {
  return finishOnce("restoring", beforeWrite, undefined, held)?.reason ?? null;
}

/**
 * "routing": it is still in the files, under the built-in provider, and the journal stays with it. "busy": somebody else has the
 * lock. "refused": nothing may be built on what is there.
 */
type Unfinished = { kind: "routing" | "busy" | "refused"; reason: string };
type FinishPurpose = "connecting" | "syncing" | "restoring";

/** The lock can be held by this process, by an operation that waits for something. So this waits without blocking it. */
async function finishInterrupted(purpose: FinishPurpose, beforeWrite?: () => void, changed?: (written: boolean) => void): Promise<Unfinished | null> {
  const deadline = performance.now() + FINISH_WAIT_MS;
  for (;;) {
    const left = finishOnce(purpose, beforeWrite, changed);
    if (left?.kind !== "busy" || performance.now() >= deadline) return left;
    await Bun.sleep(25);
  }
}

/**
 * Settle what was interrupted and take it out. Judging and writing are one step under the config lock: another writer can
 * finish it while this waits, and connect again, and that connection is not ours to undo.
 */
function finishOnce(purpose: FinishPurpose, beforeWrite?: () => void, changed?: (written: boolean) => void, heldLock?: LockHandle): Unfinished | null {
  if (!codexChangeRecorded() && !interruptedCodexRestore()) return null;
  const refused = (reason: string): Unfinished => ({ kind: "refused", reason });
  const locked = withConfigWriteLockHeld(CODEX_CONFIG_PATH, heldLock, (held): Unfinished | null => {
    assertCodexHomeOwner(CODEX_HOME);
    beginCodexWriteSection(held);
    if (beforeWrite) withConfigMutationLockSync(() => { beforeWrite(); settleCodexChange(held); });
    else settleCodexChange(held);
    const stuck = stuckCodexEvidence(true);
    if (stuck) return refused(stuck);
    const change = interruptedCodexChange(true), restore = interruptedCodexRestore();
    if (purpose === "syncing" && restore?.unclear) return refused(restore.reason);
    const unfinished = change ?? (purpose === "connecting" || (purpose === "restoring" && !restore?.configDone) ? restore : null);
    if (!unfinished) return null;
    const { complete } = restoreJournalState({ heldConfigWriteLock: held, preserveConfigEdits: true, beforeWrite, configWritten: changed });
    if (complete) return null;
    const text = existsSync(CODEX_CONFIG_PATH) ? readFileSync(CODEX_CONFIG_PATH, "utf8") : "";
    if (journalIsMissing()) {
      // There is nothing left to take out of a file that another provider owns. What a restore still has to do is the rest.
      if (purpose === "connecting" && externalCodexModelProvider(text)) noteCarriedOnRestoreDone(held);
      return null;
    }
    // What was just tried can have changed what there is to say.
    const reason = (interruptedCodexChange(true) ?? interruptedCodexRestore())?.reason ?? unfinished.reason;
    const late = stuckCodexEvidence(true);
    if (late) return refused(late);
    if (purpose !== "connecting") return refused(notTakenOut(reason));
    if (!change && restore?.configDone) return null;
    // The journal can hold the only copy of what was replaced. A connection keeps it only while something of ours is still in
    // config.toml: it takes the files of a native home for the original, and under another provider the journal goes.
    const kept = !journalBaselineIsNative(text) && !externalCodexModelProvider(text);
    return { kind: kept ? "routing" : "refused", reason: notTakenOut(reason) };
  });
  if (locked.ok) return locked.value;
  // Another writer has the files. What was interrupted is still open, so nothing may be built on it.
  if (locked.error === "locked") return { kind: "busy", reason: CONFIG_WRITE_LOCKED_MESSAGE };
  throw new ConfigWriteLockRefusal(locked);
}

/**
 * Routing without a coordinator row, and without a record that says so: an older version died while connecting. It goes out
 * as at a start, and then a row can be made. A row that is there by now belongs to a connection that went through meanwhile.
 */
export function takeOutRoutingWithoutRow(beforeWrite: () => void, changed?: (written: boolean) => void): boolean {
  try {
    return restoreJournalState({ preserveConfigEdits: true, configWritten: changed, beforeWrite: () => {
      beforeWrite();
      if (!codexCoordinatorHasNoRow()) throw new ConnectedMeanwhile();
    } }).complete;
  } catch (error) {
    if (error instanceof ConnectedMeanwhile) return false;
    throw error;
  }
}

class ConnectedMeanwhile extends Error {}

/**
 * A recovery that found a file changed after it read it left that file alone and kept the journal.
 * That is a reason to retry on a later start, not to abort this one.
 */
function deferOnConcurrentWrite(restore: () => RestoreJournalResult): RestoreJournalResult | null {
  try { return restore(); }
  catch (error) {
    if (!(error instanceof ConfigWriteContentChanged)) throw error;
    console.error("⚠️ A Codex configuration file changed during journal recovery; the change was not overwritten and the journal was kept for the next start.");
    return null;
  }
}

export function reconcileJournal(options: ReconcileJournalOptions = {}): boolean {
  if (codexHomeIsAbsent(CODEX_HOME)) return false;
  const locked = withConfigWriteLockHeld(CODEX_CONFIG_PATH, undefined, handle => {
  try { assertCodexHomeOwner(CODEX_HOME); }
  catch (error) {
    if (!(error instanceof CodexHomeOwnerRefusal)) throw error;
    console.error(error.message);
    return false;
  }
  beginCodexWriteSection(handle);
  const change = settleCodexChange(handle);
  if (change === "ambiguous" || change === "unreadable") {
    console.error(`⚠️  ${interruptedCodexChange()?.reason ?? UNSETTLED_CODEX_CHANGE}`);
    return false;
  }
  const journal = readJournal();
  if (!journal) return false;
  const unfinished = interruptedCodexRestore();
  if (unfinished?.unclear) { console.error(`⚠️  ${unfinished.reason}`); return false; }
  const owner = journal.owner ?? (Number.isSafeInteger(journal.pid) && journal.pid > 0 ? { kind: "process" as const, pid: journal.pid } : null);
  if (owner?.kind === "client") {
    if (options.activeClientApiKeyId === owner.apiKeyId) return false;
    const restored = deferOnConcurrentWrite(() => restoreJournalState({ heldConfigWriteLock: handle, preserveConfigEdits: true }));
    if (!restored) return false;
    if (restored.unverified) {
      console.error("⚠️ Codex journal recovery was not verified; current configuration files and the journal were preserved.");
      return false;
    }
    if (!restored.complete) { warnIncomplete(restored); return false; }
    if (unfinished && !unfinished.configDone) dropCodexRestore();
    // Warn only when restore actually rewrote state; an already-original
    // snapshot still cleans itself up but has nothing to report.
    if (!restored.configRewritten && !restored.profileRewritten) return false;
    console.error(`⚠️  Uncommitted or mismatched client routing (${owner.apiKeyId}) was restored from the Codex journal.`);
    return true;
  }
  // Only positive evidence proves the owner gone; EPERM or any other probe failure may be a live owner. A
  // journal that names no valid PID has no owner to wait for, as before.
  const processOwner = journalProcessOwner(owner) ?? { kind: "process" as const, pid: journal.pid };
  if (journalProcessOwnerMayBeLive(processOwner)) return false;
  if (options.adoptUpdateHandover) {
    // The original baseline and injected-state hashes stay as written; only ownership moves.
    // Published like every other journal write, so a replaced Codex home is refused rather
    // than overwritten; a refusal preserves both the journal and the config.
    const adopted = JSON.stringify({ ...journal, pid: process.pid, owner: { kind: "process", pid: process.pid, ...selfHolderIdentity() } });
    try { publishCodexArtifact(JOURNAL_PATH, handle, (path, hooks) => atomicWriteFile(path, adopted, undefined, { ...hooks, syncBeforeRename: true })); }
    catch { console.error("⚠️ The Codex journal handed over by an update could not be adopted; the journal and configuration were preserved."); }
    return false;
  }
  // Key-level like disconnect: a config changed since injection keeps every later edit and loses
  // only OpenCodex's own fields; only the byte-identical injected file is replayed whole.
  const restored = deferOnConcurrentWrite(() => restoreJournalState({ heldConfigWriteLock: handle, preserveConfigEdits: true }));
  if (!restored) return false;
  if (restored.unverified) {
    console.error("⚠️ Codex journal recovery was not verified; current configuration files and the journal were preserved.");
    return false;
  }
  if (!restored.complete) { warnIncomplete(restored); return false; }
  if (unfinished && !unfinished.configDone) dropCodexRestore();
  // Warn only when restore actually rewrote state. A stale journal whose
  // artifacts are already original still cleans itself up (complete removes
  // it) but has nothing to report — claiming a restore then cries wolf.
  if (!restored.configRewritten && !restored.profileRewritten) return false;
  console.error(`⚠️  Previous session (PID ${processOwner.pid}) did not shut down cleanly. Codex state restored from journal.`);
  return true;
  });
  if (!locked.ok && locked.error === "unsafe") console.error(configWriteLockFailureMessage(locked));
  return locked.ok ? locked.value : false;
}
