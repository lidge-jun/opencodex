/**
 * Disconnect and revoke for a connected client.
 *
 * `connect.ts` still owns pairing, rotation, and sync. This file owns putting
 * the catalog, desktop store, and journal back, and revoking the client key.
 */
import type { CatalogSnapshot } from "./connect-catalog";
import {
  catalogMatchesFingerprint,
  catalogSnapshot,
  desktopOwner,
  requireDesktopResult,
  restoreCatalogSnapshot,
  sha256,
  validLocalCatalog,
} from "./connect-catalog";
import type { ClientConnectDeps } from "./connect";
import { existsSync, unlinkSync } from "node:fs";
import { atomicWriteFile, withConfigMutationLockSync } from "../config";
import { getConfigDir, withConfigDirHardeningSettled } from "../config/paths";
import { siblingOfLivePort, siblingSkipMessage } from "../codex/sibling-start";
import {
  finishRemoteDesktopCleanup,
  inspectRemoteDesktopStore,
  readDesktopDisconnectReceipt,
  removeDesktopDisconnectReceipt,
  restoreRemoteDesktopStore,
  writeDesktopDisconnectReceipt,
  type DesktopDisconnectReceipt,
  type DesktopRemoteOwner,
  type DesktopStoreResult,
} from "../claude/desktop-remote-store";
import {
  withClientDisconnectAttempt,
  withClientLifecycle,
  withClientLifecycleSync,
  type ClientLifecycleLockDeps,
} from "./lifecycle-lock";
import { desktopLifecycleRefusal } from "./desktop-refusal";
import { isCodexRoutingInjected, restoreNativeCodex } from "../codex/inject";
import { stuckCodexEvidence } from "../codex/change-record";
import { CONFIG_WRITE_LOCKED_MESSAGE } from "../codex/config-write-lock";
import { settleInterruptedCodexChange } from "../codex/inject/config-write-section";
import { interruptedCodexRestore } from "../codex/restore-record";
import { JOURNAL_PATH, journalOwner, restoreJournalState } from "../codex/journal";
import { readCodexHomeJournal } from "../codex/codex-home-owner";
import { DEFAULT_CATALOG_PATH } from "../codex/paths";
import {
  readServiceApiTokenState,
  removeServiceApiTokenFileIfOwned,
} from "../lib/service-secrets";
import { readHubCredential, removeHubCredential } from "./hub-session";
import type { OcxClientConnectionConfig } from "../types";
import { revokeClientKey, revokeHubRelayLease } from "./hub-client";
import {
  assertClientConnectionUnchanged,
  assertNoClientDisconnectPending,
  clearClientConnectPending,
  clearClientConnection,
  isLinkConnection,
  pendingClientConnectMayOwnToken,
  readClientConnectionState,
  sameClientConnectionOwner,
} from "./state";
import { assertDisconnectLinkExpectation, ClientSyncExpectationError } from "./sync-expectation";
import { hubStateCachePath } from "./hub-state";
import { clearClientLinkState, ClientLinkStateError, readChildLinkMarker, readClientLinkState } from "./link-state";
import { clearHomeCodexSettingsRecord, clearHomeRouteIntentRecord } from "./link-home";
import { clearInitialRouteIntent } from "../integrations/route-intent-initial";
import { cleanupConnectedRouteIntent } from "../integrations/route-intent-disconnect";
import { readNativeIntentOriginals, restoreNativeIntentOriginals, nativeIntentOriginalsPath } from "./route-intent-native-originals";
import { clearFileIntentOriginals } from "./route-intent-file-originals";
import { clearRouteIntentReceipt, clearRouteIntentUnappliedProof, readRouteIntentReceiptStrict } from "../integrations/route-intent-state";

/**
 * Put the catalog back the way connect found it.
 *
 * Not a delete. Connect overwrites whatever catalog was already there, so removing the
 * remote one leaves the user with nothing — and disconnect still reports that native Codex
 * state was restored. If the connection recorded a prior catalog, it is rewritten;
 * `priorCatalog: ""` means there genuinely was none and removal is the restoration.
 *
 * Still ownership-checked first: a catalog the user edited or replaced since connect is
 * theirs, and `changed` refuses rather than overwriting it.
 */
function restorePriorCatalog(connection: OcxClientConnectionConfig): "removed" | "restored" | "absent" | "changed" {
  if (!existsSync(DEFAULT_CATALOG_PATH)) return "absent";
  try {
    const body = validLocalCatalog();
    if (!catalogMatchesFingerprint(body, connection.catalogFingerprint)) return "changed";
    if (connection.priorCatalog) {
      atomicWriteFile(DEFAULT_CATALOG_PATH, Buffer.from(connection.priorCatalog, "base64").toString("utf8"));
      return "restored";
    }
    // Undefined means the connection predates this field: the pre-connect catalog was
    // never recorded, so removal is the only honest option and matches the old behavior.
    unlinkSync(DEFAULT_CATALOG_PATH);
    return "removed";
  } catch {
    return "changed";
  }
}

const DISCONNECT_PHASES: readonly DesktopDisconnectReceipt["phase"][] = [
  "prepared", "desktop_restored", "catalog_settled", "removing_token", "token_removed", "clearing_connection", "connection_cleared", "complete",
];

function disconnectAtLeast(receipt: DesktopDisconnectReceipt, phase: DesktopDisconnectReceipt["phase"]): boolean {
  return DISCONNECT_PHASES.indexOf(receipt.phase) >= DISCONNECT_PHASES.indexOf(phase);
}

export const FOREIGN_JOURNAL_WARNING = "Warning: the Codex journal belongs to an earlier connection, so the next OpenCodex restart restores native Codex routing. After that restart, run 'ocx sync --restart-codex' to point Codex at this connection again.";

function catalogIsRecordedPrior(connection: OcxClientConnectionConfig, snapshot: CatalogSnapshot): boolean {
  return snapshot.kind === "file" && !!connection.priorCatalog
    && snapshot.fingerprint === sha256(Buffer.from(connection.priorCatalog, "base64").toString("utf8"));
}

function preflightDisconnectCatalog(connection: OcxClientConnectionConfig, keepCatalog: boolean): void {
  const snapshot = catalogSnapshot();
  if (!keepCatalog && snapshot.kind === "file"
    && !catalogMatchesFingerprint(snapshot.body, connection.catalogFingerprint)
    && !catalogIsRecordedPrior(connection, snapshot)) throw new Error("client_catalog_ownership_changed");
}

export function catalogAfterState(): NonNullable<DesktopDisconnectReceipt["catalogAfter"]> {
  const snapshot = catalogSnapshot();
  return snapshot.kind === "absent" ? { kind: "absent" } : { kind: "file", fingerprint: snapshot.fingerprint };
}

function verifyDisconnectCatalog(receipt: DesktopDisconnectReceipt): void {
  if (!receipt.catalogAfter || JSON.stringify(catalogAfterState()) !== JSON.stringify(receipt.catalogAfter)) {
    throw new Error("client_catalog_changed_during_disconnect");
  }
}

function restoreConnectedCodex(connection: OcxClientConnectionConfig, receipt: DesktopDisconnectReceipt, recoverConfig = false): string | undefined {
  const beforeWrite = () => {
    const state = readClientConnectionState(), currentReceipt = readDesktopDisconnectReceipt();
    const token = readServiceApiTokenState();
    if (state.kind !== "connected" || JSON.stringify(state.value) !== JSON.stringify(connection)
      || currentReceipt.kind !== "valid" || JSON.stringify(currentReceipt.value) !== JSON.stringify(receipt)
      || token.kind !== "present" || token.fingerprint !== receipt.tokenFingerprint) throw new Error("client_disconnect_owner_changed");
  };
  // Settling can take the journal of a connection that never came to config.toml out, so the owner is read after it.
  const settled = settleInterruptedCodexChange(write => withConfigMutationLockSync(() => { beforeWrite(); return write(); }));
  if (settled === "busy") throw new Error(`disconnect refused: ${CONFIG_WRITE_LOCKED_MESSAGE}`);
  const stuck = stuckCodexEvidence();
  if (stuck) throw new Error(`disconnect refused: ${stuck} Then run ocx restore and disconnect again.`);
  const inspection = readCodexHomeJournal(JOURNAL_PATH);
  const owner = journalOwner({ readOnly: true });
  const explicitOwner = inspection.kind === "read" ? inspection.journal.owner as Record<string, unknown> | undefined : undefined;
  const invalidOwner = explicitOwner !== undefined && (!explicitOwner || typeof explicitOwner !== "object" || Array.isArray(explicitOwner)
    || !(explicitOwner.kind === "client" && typeof explicitOwner.apiKeyId === "string" && explicitOwner.apiKeyId.length > 0
      || explicitOwner.kind === "process" && typeof explicitOwner.pid === "number" && Number.isSafeInteger(explicitOwner.pid) && explicitOwner.pid > 0));
  if (inspection.kind === "unknown" || invalidOwner || (inspection.kind === "read" && owner === null)) {
    throw new Error("disconnect refused: Codex journal ownership is unknown; journal and connection credentials were retained");
  }
  // The journal of an interrupted restore can be gone already while its later steps are not done.
  // This disconnect puts the catalog from before the connection back itself, and checks first that nobody changed it.
  const finishInterruptedRestore = () => {
    if (!interruptedCodexRestore()) return;
    const finished = restoreNativeCodex({ leaveCatalog: true, withWriteGuard: write => { beforeWrite(); return write(); } });
    if (!finished.success) throw new Error(`disconnect refused: an interrupted Codex restore could not be finished: ${finished.message}`);
  };
  if (owner === null && inspection.kind === "missing" && !isCodexRoutingInjected() && interruptedCodexRestore()) {
    finishInterruptedRestore();
    return;
  }
  // Deselection records desired state, not completed cleanup. A failed off still leaves
  // this client's journal to drain; an unrelated process journal grants no such authority.
  if (!connection.selectedClients.includes("codex") && owner?.kind !== "client") {
    if (inspection.kind === "missing" && isCodexRoutingInjected()) {
      throw new Error("disconnect refused: Codex routing is injected but no journal records the original state");
    }
    return;
  }
  if (owner && owner.kind === "client" && owner.apiKeyId !== connection.apiKeyId) {
    throw new Error("disconnect refused: Codex journal ownership conflicts with the connected key");
  }
  if (owner !== null) {
    const restored = restoreJournalState({ preserveConfigEdits: true,
      ...(recoverConfig ? { recoverConfigForClient: connection.apiKeyId } : {}),
      beforeWrite,
    });
    if (!restored.complete) throw new Error(
      "disconnect refused: Codex journal restore was partial; journal and connection credentials were retained. "
      + "Retry 'ocx disconnect --recover-config --yes' to privately back up current Codex config/profile and restore only evidenced OCX-owned fields (retain --keep-catalog if originally requested). "
      + "Unknown ownership and edited or unverified profiles remain refused.",
    );
    // The catalog and history of an interrupted restore are still to do, and its record with them.
    finishInterruptedRestore();
    return restored.recoveryBackupDir;
  } else if (isCodexRoutingInjected()) {
    throw new Error("disconnect refused: Codex routing is injected but no journal records the original state");
  }
}

/**
 * Abort a disconnect that failed before its commit point.
 *
 * Until `desktop_restored` the receipt records intent only, so removing it returns the Child to a plain
 * connected state; left in place it made every client start refuse with client_disconnect_pending
 * until someone moved the folder aside by hand. A receipt this attempt wrote is removed outright:
 * D excludes other disconnects and every Desktop writer refuses while it exists. A receipt an
 * earlier run left (including one stuck by an older release) is removed only while the Desktop
 * store shows no restore has started; that run may have stopped inside the Desktop restore before
 * it could record desktop_restored, and then the receipt is the gate a retry needs.
 *
 * On a link Child the route-intent drain runs before the Codex restore, so by then the file
 * integrations the link routed may already be off. That is not undone here: the connection stays,
 * and the runtime's next route-intent apply turns them back on, as it does after any Home change.
 */
function abortPreparedDisconnect(
  prepared: { receipt: DesktopDisconnectReceipt; created: boolean; connection: OcxClientConnectionConfig | null },
  error: unknown,
  deps: Pick<ClientConnectDeps, "lifecycleLockDeps">,
): Error {
  const base = error instanceof Error ? error.message : String(error);
  let outcome: "removed" | "desktop_started";
  try {
    outcome = withClientLifecycleSync(held => withConfigMutationLockSync(() => {
      if (!prepared.created && !UNTOUCHED_DESKTOP.has(inspectRemoteDesktopStore(prepared.receipt.owner).kind)) return "desktop_started" as const;
      removeDesktopDisconnectReceipt(held, prepared.receipt);
      return "removed" as const;
    }), deps.lifecycleLockDeps);
  } catch {
    return new Error(`${base}. The disconnect receipt could not be rolled back; run ocx disconnect again to finish it or roll it back.`, { cause: error });
  }
  const drained = prepared.connection?.transport === "link"
    ? " File integrations this link routed may already be off; the runtime's next route-intent apply turns them back on." : "";
  return new Error(outcome === "removed"
    ? `${base}. The disconnect was rolled back: this Child is still connected and its runtime can start.${drained}`
    : `${base}. A Claude Desktop restore had already started under this disconnect, so its receipt was kept; once the cause above is fixed, run ocx disconnect again to finish it.`, { cause: error });
}

/** Desktop store states an interrupted disconnect cannot have produced: no restore has begun. */
const UNTOUCHED_DESKTOP: ReadonlySet<string> = new Set(["absent", "active", "legacy_current_connection"]);

/**
 * `ocx disconnect --expect-link <id>`: refuse unless this machine is connected to that link (the same
 * check `ocx sync --expect-link` makes), read-only under the client lifecycle and config locks. A Home's
 * delayed revoke of an old link then cannot disconnect a newer one. Throws ClientSyncExpectationError.
 */
export function assertDisconnectExpectation(linkId: string, deps: Pick<ClientConnectDeps, "lifecycleLockDeps"> = {}): void {
  withClientLifecycleSync(() => withConfigMutationLockSync(() => assertHomeInitiatedDisconnect(linkId)), deps.lifecycleLockDeps);
}

/**
 * The link expectation, then the Home-initiated check: a Home sends --expect-link only for Home-initiated links, and
 * a client-initiated one needs the client-link teardown that path skips. Its sidecar, or the marker that survives a
 * lost sidecar, naming this link refuses it (client_initiated_link); an unreadable sidecar or marker refuses too.
 * When this link's own unfinished disconnect is on record (the expectation let it resume), the refusal says
 * disconnect_pending instead: an earlier attempt may have cleaned part of the Child, and the Home must count the
 * cleanup as attempted. Read-only; the caller holds the client lifecycle and config mutation locks.
 */
function assertHomeInitiatedDisconnect(linkId: string): void {
  assertDisconnectLinkExpectation(linkId);
  let reason: "client_initiated_link" | "invalid_state" | null;
  // An unreadable sidecar or marker refuses as invalid_state: it proves nothing about who joined.
  try {
    const marker = readChildLinkMarker();
    reason = marker.kind === "unreadable" ? "invalid_state"
      : readClientLinkState()?.linkId === linkId || (marker.kind === "link" && marker.linkId === linkId) ? "client_initiated_link" : null;
  } catch { reason = "invalid_state"; }
  if (!reason) return;
  const receipt = readDesktopDisconnectReceipt();
  throw new ClientSyncExpectationError({ kind: "link", linkId }, receipt.kind === "valid" && receipt.value.phase !== "complete" ? "disconnect_pending" : reason);
}

/**
 * A disconnected machine with no unfinished disconnect can still hold the standalone native
 * switches an interrupted or failed enrollment displaced, and the token that enrollment kept
 * because it could not restore them. Plain `ocx disconnect` restores the switches, then removes
 * that token only while the pending-connect marker proves it is the enrollment's own.
 * `ocx disconnect --orphaned-token` never touches the record.
 */
function drainLoneNativeIntentOriginals(lifecycleLockDeps?: ClientLifecycleLockDeps): {
  restored: true; tokenRemoved: boolean; catalogRemoved: false; catalogRestored: false; apiKeyId: string; restartRequired: false; nativeIntentOnly: true;
} | null {
  const refused = (error: unknown) => new Error(`disconnect refused: the standalone native switches recorded in ${nativeIntentOriginalsPath()} were not restored (${error instanceof Error ? error.message : String(error)}). Repair the config or that record (remove it only after setting the switches by hand), then rerun ocx disconnect.`);
  return withClientLifecycleSync(() => withConfigMutationLockSync(() => {
    const read = readDesktopDisconnectReceipt();
    if (read.kind === "unsafe" || (read.kind === "valid" && read.value.phase !== "complete")) return null;
    if (readClientConnectionState().kind !== "disconnected") return null;
    let present: boolean;
    try { present = readNativeIntentOriginals() !== null; } catch (error) { throw refused(error); }
    if (!present) return null;
    try {
      restoreNativeIntentOriginals(() => {
        assertNoClientDisconnectPending();
        if (readClientConnectionState().kind !== "disconnected") throw new Error("client_connection_changed");
      });
    } catch (error) { throw refused(error); }
    const token = readServiceApiTokenState();
    let tokenRemoved = false;
    if (token.kind === "present" && pendingClientConnectMayOwnToken(token.fingerprint)) {
      const removed = removeServiceApiTokenFileIfOwned(token.fingerprint);
      if (removed === "changed") throw new Error("client_token_changed");
      tokenRemoved = removed === "removed";
      clearClientConnectPending(token.fingerprint);
    }
    return { restored: true, tokenRemoved, catalogRemoved: false, catalogRestored: false, apiKeyId: "", restartRequired: false, nativeIntentOnly: true };
  }), lifecycleLockDeps);
}

export async function disconnectClient(
  options: Parameters<typeof disconnectClientAttempt>[0] = {},
  deps: Pick<ClientConnectDeps, "lifecycleLockDeps" | "fetchImpl"> = {},
): ReturnType<typeof disconnectClientAttempt> {
  // The attempt lock is a file under the config directory: wait for parent ACL admission first,
  // as every other phase does, so nothing is created under a directory still being hardened.
  await withConfigDirHardeningSettled(getConfigDir(), () => undefined);
  return withClientDisconnectAttempt(() => disconnectClientAttempt(options, deps), deps.lifecycleLockDeps);
}

async function disconnectClientAttempt(
  options: { keepCatalog?: boolean; expectedOwner?: DesktopRemoteOwner; expectLink?: string; recoverConfig?: boolean } = {},
  deps: Pick<ClientConnectDeps, "lifecycleLockDeps" | "fetchImpl"> = {},
): Promise<{
  restored: boolean; tokenRemoved: boolean; catalogRemoved: boolean; catalogRestored: boolean; apiKeyId: string;
  desktopRestoration?: "owned_projection" | "standard_fallback" | "selection_preserved";
  restartRequired: boolean;
  recoveryBackupDir?: string;
  /** Only standalone native switches an interrupted enrollment displaced were restored. */
  nativeIntentOnly?: true;
}> {
  if (siblingOfLivePort() !== null) throw new Error(siblingSkipMessage());
  // A link-bound disconnect changes nothing on a machine that is not connected to that link, so it never drains here.
  if (!options.expectedOwner && options.expectLink === undefined) {
    // It restores config-root switches under the lifecycle lock, so it admits after overlapping
    // config-root ACL work like both phases below (#7815).
    const drained = await withConfigDirHardeningSettled(getConfigDir(), () => drainLoneNativeIntentOriginals(deps.lifecycleLockDeps));
    if (drained) return drained;
  }
  const keepCatalog = options.keepCatalog === true;
  // Both phases write the disconnect receipt and the remote Desktop store under the config root
  // with required ACLs, so each admits after overlapping config-root ACL work (#7815). A timeout
  // before phase 1 writes nothing; one before phase 2 leaves the prepared receipt it resumes from.
  const prepared = await withConfigDirHardeningSettled(getConfigDir(), () => withClientLifecycleSync(held => withConfigMutationLockSync(() => {
    // Checked first, under the same locks, before anything is read for writing or written.
    if (options.expectLink !== undefined) assertHomeInitiatedDisconnect(options.expectLink);
    const read = readDesktopDisconnectReceipt();
    if (read.kind === "unsafe") throw new Error("client_disconnect_receipt_unsafe");
    const state = readClientConnectionState();
    const previous = read.kind === "valid" ? read.value : null;
    const observedOwner = state.kind === "connected" ? desktopOwner(state.value) : previous?.owner;
    if (options.expectedOwner && (!observedOwner || !sameClientConnectionOwner(observedOwner, options.expectedOwner))) {
      throw new Error("client_disconnect_expected_owner_changed");
    }
    let receipt = previous;
    let created = false;
    let connection: OcxClientConnectionConfig | null = null;
    if (state.kind === "connected") {
      connection = state.value;
      if (connection.pendingOperation) throw new Error("client_rotation_recovery_required");
      if (receipt?.phase === "complete" && !sameClientConnectionOwner(receipt.owner, connection)) receipt = null;
      if (receipt && !sameClientConnectionOwner(receipt.owner, connection)) throw new Error("client_disconnect_owner_changed");
      if (receipt?.phase === "complete") throw new Error("client_disconnect_completed_owner_reappeared");
      const token = readServiceApiTokenState();
      const expectedFingerprint = receipt?.tokenFingerprint ?? connection.tokenFingerprint;
      if (connection.tokenFingerprint !== expectedFingerprint
        || (token.kind === "present" ? token.fingerprint !== expectedFingerprint
          : token.kind !== "absent" || !receipt || !disconnectAtLeast(receipt, "removing_token"))) {
        throw new Error("client_token_changed");
      }
      if (!receipt) {
        const desktop = inspectRemoteDesktopStore(desktopOwner(connection));
        if (desktop.kind === "unsafe" || desktop.kind === "conflict") throw new Error(desktopLifecycleRefusal(desktop));
        preflightDisconnectCatalog(connection, keepCatalog);
        receipt = { version: 1, owner: desktopOwner(connection), tokenFingerprint: connection.tokenFingerprint, keepCatalog, phase: "prepared" };
        writeDesktopDisconnectReceipt(held, previous, receipt);
        created = true;
      }
    } else if (state.kind !== "disconnected" || !receipt || !disconnectAtLeast(receipt, "clearing_connection")) {
      throw new Error("disconnect refused: no recoverable connected state; if this is not a Hub and no admission secret or installed service uses the token, inspect it and use ocx disconnect --orphaned-token --yes");
    }
    if (!receipt || receipt.keepCatalog !== keepCatalog) throw new Error("client_disconnect_options_changed");
    return { receipt, connection, created };
  }), deps.lifecycleLockDeps));

  // This sibling step owns only file integrations; failures retain the prepared receipt/token.
  if (prepared.connection?.transport === "link" && !disconnectAtLeast(prepared.receipt, "desktop_restored")) {
    // It writes the route receipt and file integrations under the config root, so it admits after
    // overlapping config-root ACL work like both disconnect phases (#7815).
    const connection = prepared.connection;
    await withConfigDirHardeningSettled(getConfigDir(), () => cleanupConnectedRouteIntent(connection, prepared.receipt, deps.lifecycleLockDeps, options.recoverConfig === true));
  }
  // The prepared receipt blocks even a sync queued for its actual N/C injection commit.
  // Codex-only restore MUST stay outside L; it never invokes Desktop cleanup.
  let recoveryBackupDir: string | undefined;
  if (prepared.connection && !disconnectAtLeast(prepared.receipt, "desktop_restored")) {
    try { recoveryBackupDir = restoreConnectedCodex(prepared.connection, prepared.receipt, options.recoverConfig === true); }
    catch (error) { throw abortPreparedDisconnect(prepared, error, deps); }
  }

  let revokeRelay: (() => Promise<void>) | undefined;
  const result = await withConfigDirHardeningSettled(getConfigDir(), () => withClientLifecycleSync(held => withConfigMutationLockSync(() => {
    const read = readDesktopDisconnectReceipt();
    if (read.kind !== "valid" || JSON.stringify(read.value) !== JSON.stringify(prepared.receipt)) {
      throw new Error("client_disconnect_receipt_changed");
    }
    let receipt = read.value;
    const state = readClientConnectionState();
    let connection: OcxClientConnectionConfig | null = null;
    if (state.kind === "connected") {
      if (!sameClientConnectionOwner(state.value, receipt.owner) || state.value.pendingOperation
        || state.value.tokenFingerprint !== receipt.tokenFingerprint) throw new Error("client_disconnect_owner_changed");
      connection = state.value;
    } else if (state.kind !== "disconnected" || !disconnectAtLeast(receipt, "clearing_connection")) {
      throw new Error("client_disconnect_owner_changed");
    }
    const token = readServiceApiTokenState();
    if (token.kind === "present" ? token.fingerprint !== receipt.tokenFingerprint
      : token.kind !== "absent" || !disconnectAtLeast(receipt, "removing_token")) throw new Error("client_token_changed");
    const advance = (phase: DesktopDisconnectReceipt["phase"], fields: Partial<DesktopDisconnectReceipt> = {}) => {
      const next = { ...receipt, ...fields, phase };
      writeDesktopDisconnectReceipt(held, receipt, next);
      receipt = next;
    };
    let desktop: Extract<DesktopStoreResult, { ok: true }>;
    if (!disconnectAtLeast(receipt, "desktop_restored")) {
      desktop = requireDesktopResult(restoreRemoteDesktopStore(held, {
        owner: receipt.owner, knownTokenFingerprints: [receipt.tokenFingerprint],
      }));
      advance("desktop_restored", desktop.fingerprint ? { desktopAfterFingerprint: desktop.fingerprint } : {});
    } else {
      // A retry after token/config removal must verify the completed projection,
      // not invoke a mutator that needs the now-removed connection credential.
      const inspected = inspectRemoteDesktopStore(receipt.owner);
      if (inspected.kind !== "restored" && !(inspected.kind === "absent"
        && (!receipt.desktopAfterFingerprint || receipt.phase === "complete"))) {
        throw new Error("desktop_disconnect_after_state_changed");
      }
      desktop = { ok: true, changed: false, status: inspected.kind === "absent" ? "absent" : "restored",
        restartRequired: receipt.desktopAfterFingerprint !== undefined };
    }
    if (!disconnectAtLeast(receipt, "catalog_settled")) {
      if (!connection) throw new Error("client_disconnect_catalog_context_missing");
      preflightDisconnectCatalog(connection, keepCatalog);
      const snapshot = catalogSnapshot();
      if (!keepCatalog && snapshot.kind !== "absent" && !catalogIsRecordedPrior(connection, snapshot)) {
        if (restorePriorCatalog(connection) === "changed") throw new Error("client_catalog_ownership_changed");
      }
      advance("catalog_settled", { catalogAfter: catalogAfterState() });
    } else verifyDisconnectCatalog(receipt);
    if (connection?.transport === "link" && !disconnectAtLeast(receipt, "removing_token")) {
      if (connection.link) clearInitialRouteIntent(connection.link.linkId);
      clearHomeRouteIntentRecord();
      // Its clients were restored by the route cleanup above, which phase gating never reruns.
      clearFileIntentOriginals();
      if (readRouteIntentReceiptStrict()?.linkId === connection.link?.linkId) clearRouteIntentReceipt();
      clearRouteIntentUnappliedProof();
    }
    // Standalone native switches come back before the token that displaced them is removed.
    // The record is machine-scoped, so any transport drains one a crashed enrollment left.
    // The locks and the receipt checked above already fence this; a retry is idempotent.
    if (!disconnectAtLeast(receipt, "removing_token")) restoreNativeIntentOriginals(() => {});
    if (!disconnectAtLeast(receipt, "removing_token")) advance("removing_token");
    if (connection && !isLinkConnection(connection) && token.kind === "present") {
      const stored = readHubCredential(connection);
      if (stored.kind === "present") {
        const { managementUrl, apiKeyId } = connection;
        revokeRelay = () => revokeHubRelayLease(managementUrl, apiKeyId, token.token, stored.credential, deps.fetchImpl);
      }
    }
    const tokenRemoval = removeServiceApiTokenFileIfOwned(receipt.tokenFingerprint);
    if (tokenRemoval === "changed") throw new Error("client_token_changed");
    if (!disconnectAtLeast(receipt, "token_removed")) advance("token_removed");
    if (!disconnectAtLeast(receipt, "clearing_connection")) advance("clearing_connection");
    if (clearClientConnection(receipt.owner) === "conflict") throw new Error("client_disconnect_owner_changed");
    if (!disconnectAtLeast(receipt, "connection_cleared")) advance("connection_cleared");
    removeHubCredential();
    if (connection?.transport === "link" && connection.link) {
      // A corrupt sidecar is left in place: the connection is already cleared, the client runtime
      // will not start a tunnel for a disconnected client, and the next join overwrites the file.
      let sidecarLinkId: string | null = null;
      try {
        sidecarLinkId = readClientLinkState()?.linkId ?? null;
      } catch (error) {
        if (!(error instanceof ClientLinkStateError)) throw error;
      }
      if (sidecarLinkId === connection.link.linkId) clearClientLinkState(connection.link.linkId);
      try { clearHomeCodexSettingsRecord(); } catch { /* derived data; never fails a disconnect */ }
    }
    removeHubStateCache();
    requireDesktopResult(finishRemoteDesktopCleanup(held, receipt.owner));
    if (receipt.phase !== "complete") advance("complete");
    return {
      ...(recoveryBackupDir ? { recoveryBackupDir } : {}),
      restored: true, tokenRemoved: tokenRemoval === "removed",
      catalogRemoved: !keepCatalog, catalogRestored: !keepCatalog && receipt.catalogAfter?.kind === "file",
      apiKeyId: receipt.owner.apiKeyId, restartRequired: desktop.restartRequired,
      ...(desktop.restoration ? { desktopRestoration: desktop.restoration } : {}),
    };
  }), deps.lifecycleLockDeps));
  if (revokeRelay) {
    try { await revokeRelay(); }
    catch { console.warn("Warning: Hub relay revocation was not confirmed. Its credential expires after the Hub's idle timeout."); }
  }
  return result;
}

/**
 * Drop the cached hub-state document (#4236).
 *
 * It is derived data from a connection that no longer exists, and it is owner-stamped, so a
 * reader would reject it anyway — but leaving it behind means `<OPENCODEX_HOME>/hub-state.json`
 * keeps naming the previous hub's providers and logins on a machine that is no longer connected
 * to anything, which is exactly the wrong artifact to leave where someone might read it.
 *
 * Best effort and unconditional on the phase: the disconnect has already succeeded by this point,
 * and a cache file that cannot be removed must not fail it or block a retry.
 */
function removeHubStateCache(): void {
  try {
    unlinkSync(hubStateCachePath());
  } catch { /* absent, or not ours to remove */ }
}

export async function revokeConnectedClientKey(
  credential: { kind: "admin"; value: Uint8Array },
  deps: ClientConnectDeps = {},
): Promise<{ apiKeyId: string }> {
  try {
    return await withClientLifecycle(async () => {
      assertNoClientDisconnectPending();
      const state = readClientConnectionState();
      if (state.kind !== "connected" || state.value.pendingOperation) throw new Error("connect revoke requires a settled connection");
      if (isLinkConnection(state.value)) throw new Error("connect revoke is unavailable in link mode");
      await revokeClientKey(state.value.managementUrl, credential, state.value.apiKeyId, { fetchImpl: deps.fetchImpl });
      assertClientConnectionUnchanged(state.value);
      return { apiKeyId: state.value.apiKeyId };
    }, deps.lifecycleLockDeps);
  } finally { credential.value.fill(0); }
}
