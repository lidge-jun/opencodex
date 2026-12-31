import { FOREIGN_JOURNAL_WARNING } from "./disconnect";
import {
  assertDisconnectExpectation,
  catalogAfterState,
  disconnectClient,
  revokeConnectedClientKey,
} from "./disconnect";
import { assertClientWritesAllowed } from "../features/kill-switches";
export {
  assertDisconnectExpectation,
  disconnectClient,
  revokeConnectedClientKey,
};
import {
  catalogSnapshot,
  desktopOwner,
  requireDesktopResult,
  restoreCatalogSnapshot,
  sha256,
  validLocalCatalog,
  type CatalogSnapshot,
} from "./connect-catalog";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
} from "node:fs";
import { hostname } from "node:os";
import { dirname } from "node:path";
import { atomicWriteFile, loadConfig, withConfigMutationLockSync } from "../config";
import { getConfigDir, withConfigDirHardeningSettled } from "../config/paths";
import { ConfigWritePublishedError } from "../config/persist-unlocked";
import { fileBackedConfigPath } from "../config/rebase-provenance";
import { claudeDesktopIntegrationEnabledNow } from "../codex/desired-state";
import { siblingOfLivePort, siblingSkipMessage } from "../codex/sibling-start";
import {
  inspectRemoteDesktopStore, readDesktopDisconnectReceipt, writeDesktopDisconnectReceipt, removeDesktopDisconnectReceipt,
  replaceRemoteDesktopCredential, restoreRemoteDesktopStore, finishRemoteDesktopCleanup,
  type DesktopDisconnectReceipt, type DesktopRemoteOwner, type DesktopStoreResult,
} from "../claude/desktop-remote-store";
import {
  withClientConnectAttempt, withClientDisconnectAttempt, withClientLifecycle, withClientLifecycleSync,
  type ClientLifecycleHeld, type ClientLifecycleLockDeps,
} from "./lifecycle-lock";
import { invalidateCodexModelsCache, invalidateCodexModelsCacheWithPermit } from "../codex/catalog/retained-sync";
import { desktopLifecycleRefusal } from "./desktop-refusal";
import { withCatalogWriteSerialization } from "../codex/catalog-write-serialization";
import {
  injectCodexConfig,
  currentExternalCodexModelProvider,
  isCodexRoutingInjected,
  standaloneCodexRoutingTarget,
  type CodexRoutingTarget,
} from "../codex/inject";
import {
  JOURNAL_PATH,
  adoptJournalForClient,
  journalHandoverIncomplete,
  journalOwner,
  restoreJournalState,
  finishInterruptedCodexConnection,
  finishInterruptedCodexWork,
} from "../codex/journal";
import { automaticCodexWriteSkip, stuckCodexEvidence } from "../codex/change-record";
import { ConfigWriteContentChanged } from "../codex/config-write-lock";
import { readCodexHomeJournal } from "../codex/codex-home-owner";
import { DEFAULT_CATALOG_PATH, getCodexHome } from "../codex/paths";
import type { RestoreRuntimeSelection } from "../codex/runtime";
import {
  readServiceApiTokenState,
  readTokenBackupState,
  removeServiceApiTokenFileIfOwned,
  removeOrphanTokenBackup,
  replaceServiceApiTokenFile,
  restoreTokenBackup,
  serviceApiTokenBackupPath,
  serviceApiTokenFingerprint,
  writeTokenBackup,
  writeServiceApiTokenFile,
} from "../lib/service-secrets";
import { MAX_REMOTE_CATALOG_BYTES } from "../server/catalog-download";
import { readHubCredential, removeHubCredential, writeHubCredential, type HubRelayCredential } from "./hub-session";
import type {
  OcxClientConnectionConfig,
  OcxConfig,
  OcxConnectedClientId,
} from "../types";
import {
  downloadClientCatalog,
  abortClientKeyRotation,
  commitClientKeyRotation,
  exchangeConnectPairingGrant,
  fetchHubReady,
  HubClientError,
  issueClientKey,
  normalizeHubOrigin,
  probeClientKeyId,
  requestHubRelayCredential,
  revokeClientKey,
  revokeHubRelayLease,
  startClientKeyRotation,
  type ConnectGuiSession,
  type IssuedClientKey,
  type OneTimeConnectCredential,
} from "./hub-client";
import {
  clearClientConnection,
  commitClientConnection,
  readClientConnectionState,
  isLinkConnection,
  clientConfigAbsent, markClientConnectPending, clearClientConnectPending, pendingClientConnectMayOwnToken,
  assertNoClientDisconnectPending, assertClientConnectionUnchanged, sameClientConnectionOwner,
} from "./state";
import { catalogAdjustmentNotice, type CatalogAdjustment } from "./catalog-adjustment";
import { assertClientCatalogCompatible, type CatalogCompatibilityDeps } from "./catalog-compatibility";
import {
  assertClientSyncExpectation, assertDisconnectLinkExpectation, ClientSyncExpectationError, isClientSyncLockBusy, type ClientSyncExpectation,
} from "./sync-expectation";
import { overlayHomeCodexSettings } from "../link/codex-settings";
import {
  clearHomeCodexSettingsRecord,
  fetchHomeCodexSettings,
  homeCodexSettingsReceipt,
  readHomeCodexSettingsRecord,
  resolveHomeCodexSettings,
  recordHomeCodexSettings,
  withLinkApply,
  withdrawChangingHomeCodexSettingsRecord,
  writeHomeCodexSettingsRecord,
  type HomeCodexSettingsRecord,
  type HomeCodexSettingsSource,
  type LinkHomeDeps,
} from "./link-home";
import { hubStateCachePath } from "./hub-state";
import { ClientLinkStateError, clearClientLinkState, readChildLinkMarker, readClientLinkState } from "./link-state";
import { isLinkPort } from "../link/ports";
import { assertRouteIntentPort, clientSyncRuntimeGuard, ClientSyncRuntimeError } from "./sync-runtime";
import { prepareConnectedRouteIntent, initialConnectRouteIntent, connectedRouteSelectedClients, applyConnectedRouteIntent, type PreparedConnectedRouteIntent } from "../integrations/route-intent-connected";
import { clearRouteIntentReceipt, clearRouteIntentUnappliedProof, readRouteIntentReceiptStrict, writeRouteIntentUnappliedProof } from "../integrations/route-intent-state";
import type { RouteIntentReceipt } from "../integrations/route-intent-contract";
import { clearHomeRouteIntentRecord } from "./link-home";
import { clearInitialRouteIntent, recordInitialRouteIntent } from "../integrations/route-intent-initial";
import { cleanupConnectedRouteIntent } from "../integrations/route-intent-disconnect";
import { nativeIntentOriginalsPath, readNativeIntentOriginals, restoreNativeIntentOriginals } from "./route-intent-native-originals";
import { clearFileIntentOriginals } from "./route-intent-file-originals";

class RotationRecoveryRequiredError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "RotationRecoveryRequiredError";
  }
}

export interface ConnectOptions {
  serverUrl: string;
  managementUrl?: string;
  credential: OneTimeConnectCredential | LinkClientCredential;
  selectedClients: OcxConnectedClientId[];
  /** Provisioning selection retained until Home revises that client's device policy. */
  selectedClientsExplicit?: boolean;
  managementTransport: "direct" | "relay";
  transport?: "hub" | "link";
  link?: { tunnelPort: number; linkId: string };
  noSync?: boolean;
  catalogTimeoutMs?: number;
}

export interface LinkClientCredential {
  kind: "link";
  apiKeyId: string;
  key: string;
}

export interface ClientConnectDeps {
  /** Abort enrollment network work and refuse subsequent writes; rollback still drains. */
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  lifecycleLockDeps?: ClientLifecycleLockDeps;
  catalogCompatibility?: CatalogCompatibilityDeps;
  /** Link mode: how the Home's Codex settings are read (#6957). */
  linkHome?: LinkHomeDeps;
  /** Link mode: the apply lock's path (OCX-6); defaults to `<configDir>/link/apply-lock.sqlite`. */
  linkApplyLockPath?: string;
}

export interface RotateClientOptions {
  credential: OneTimeConnectCredential;
}

// A concurrent publisher may already depend on the new runtime. Undo only while
// the pre-publication catalog is still in place (or enrollment put it back).
function restoreCatalogSelection(prior: ReturnType<typeof catalogAfterState>, restore: RestoreRuntimeSelection): void {
  try {
    const current = catalogAfterState();
    if (prior.kind === "absent" ? current.kind !== "absent"
      : current.kind !== "file" || current.fingerprint !== prior.fingerprint) return;
    restore(); // A newer runtime selection wins its own compare-and-swap.
  } catch {
    console.warn("Warning: could not restore the previous Codex runtime selection. Check 'ocx doctor' before retrying.");
  }
}


/**
 * Codex routing for a connected client. A hub client points Codex at the hub with the admission
 * token in `env_key`. A link Child (`localPort` given) keeps exactly the standalone loopback form,
 * root `openai_base_url = "http://127.0.0.1:<port>/v1"` with no provider table and no `env_key`:
 * its own listener relays to the Home and attaches the link key itself, so a GUI-launched Codex
 * that never saw the key's environment variable still works, and joining changes no Codex bytes.
 */

export function routingTarget(
  serverUrl: string,
  localPort?: number,
  config?: Pick<OcxConfig, "codexDesktopAuthless" | "codexClientCompaction">,
): CodexRoutingTarget & { link?: true } {
  if (localPort === undefined) {
    return { baseUrl: `${serverUrl}/v1`, requiresAdmissionToken: true, tokenEnv: "OPENCODEX_API_AUTH_TOKEN" };
  }
  if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) {
    throw new Error("link mode requires a valid local config port");
  }
  return {
    ...standaloneCodexRoutingTarget(localPort, {
      hostname: "127.0.0.1",
      codexDesktopAuthless: config?.codexDesktopAuthless,
      codexClientCompaction: config?.codexClientCompaction,
    }),
    link: true as const,
  };
}

function localGuiOrigin(): string {
  const port = loadConfig().port;
  return `http://localhost:${Number.isInteger(port) && port > 0 ? port : 10100}`;
}

type ConnectCredential = { kind: "admin"; value: Uint8Array } | { kind: "gui-session"; value: ConnectGuiSession };

async function provisionHubRelay(
  connection: OcxClientConnectionConfig, authority: ConnectCredential, key: string, fetchImpl?: typeof fetch,
): Promise<HubRelayCredential | null> {
  try {
    return await requestHubRelayCredential(connection.managementUrl, authority, connection.apiKeyId, key, fetchImpl);
  } catch {
    console.warn("Warning: Hub relay credential unavailable. Local management reads require a current Hub relay credential.");
    return null;
  }
}

/** The caller holds the configuration mutation lock for this connection generation. */
function persistHubRelay(connection: OcxClientConnectionConfig, credential: HubRelayCredential | null): void {
  try {
    if (credential) writeHubCredential(credential, connection);
    else removeHubCredential();
  } catch {
    console.warn("Warning: could not update the local Hub relay credential.");
  }
}

function clientKeyName(): string {
  const raw = `ocx connect ${hostname() || "client"}`;
  return raw.slice(0, 80);
}

function releaseCredential(credential: OneTimeConnectCredential): void {
  credential.value.fill(0);
}

function releaseConnectCredential(credential: ConnectOptions["credential"]): void {
  if (credential.kind !== "link") releaseCredential(credential);
}

async function rotationAuthority(
  connection: OcxClientConnectionConfig,
  options: RotateClientOptions,
  deps: ClientConnectDeps,
): Promise<ConnectCredential> {
  if (options.credential.kind === "admin") return { kind: "admin", value: options.credential.value };
  const session = await exchangeConnectPairingGrant(
    connection.managementUrl,
    localGuiOrigin(),
    options.credential.value,
    { fetchImpl: deps.fetchImpl },
  );
  return { kind: "gui-session", value: session };
}

async function replaceHubRelayCredential(
  connection: ClientRotationResult, authority: ConnectCredential, key: string, deps: ClientConnectDeps,
): Promise<ClientRotationResult> {
  const credential = await provisionHubRelay(connection, authority, key, deps.fetchImpl);
  const { rotationOutcome: _rotationOutcome, ...committed } = connection;
  try {
    withConfigMutationLockSync(() => {
      assertClientConnectionUnchanged(committed);
      persistHubRelay(committed, credential);
    });
  } catch {
    console.warn("Warning: the Hub key rotated but the local relay credential could not be published.");
  }
  return connection;
}

export type ClientRotationResult = OcxClientConnectionConfig & {
  rotationOutcome: "committed" | "rolled_back";
};


function assertRotationCandidates(
  connection: OcxClientConnectionConfig,
  currentFingerprint: string,
  backupFingerprint: string,
): void {
  assertClientConnectionUnchanged(connection);
  const current = readServiceApiTokenState();
  const backup = readTokenBackupState();
  if (current.kind !== "present" || backup.kind !== "present"
    || current.fingerprint !== currentFingerprint || backup.fingerprint !== backupFingerprint) {
    throw new RotationRecoveryRequiredError("rotation token generations changed; preserve recovery files");
  }
}

function alignDesktopCredential(
  held: ClientLifecycleHeld,
  connection: OcxClientConnectionConfig,
  previousFingerprint: string,
  token: { token: string; fingerprint: string },
): void {
  withConfigMutationLockSync(() => {
    assertClientConnectionUnchanged(connection);
    const current = readServiceApiTokenState();
    if (current.kind !== "present" || current.fingerprint !== token.fingerprint) {
      throw new Error("client_token_changed");
    }
    if (inspectRemoteDesktopStore(desktopOwner(connection)).kind === "absent") return;
    let result: DesktopStoreResult;
    if (!claudeDesktopIntegrationEnabledNow()) {
      result = restoreRemoteDesktopStore(held, {
        owner: desktopOwner(connection), knownTokenFingerprints: [connection.tokenFingerprint, current.fingerprint],
      });
    } else {
      result = replaceRemoteDesktopCredential(held, {
        owner: desktopOwner(connection), expectedTokenFingerprint: previousFingerprint, replacementKey: current.token,
      });
      if (!result.ok && !result.changed && result.reason === "conflict" && previousFingerprint !== current.fingerprint) {
        // Recovery may find Desktop already on the chosen generation while only
        // service-api-token needed rollback. Retry that exact, freshly proven
        // current generation; never retry a partial write or an unsafe artifact.
        result = replaceRemoteDesktopCredential(held, {
          owner: desktopOwner(connection), expectedTokenFingerprint: current.fingerprint, replacementKey: current.token,
        });
      }
    }
    requireDesktopResult(result);
  });
}

function finalizeRotation(
  held: ClientLifecycleHeld,
  connection: OcxClientConnectionConfig,
  previousFingerprint: string,
  token: { token: string; fingerprint: string },
  rotationOutcome: ClientRotationResult["rotationOutcome"],
): ClientRotationResult {
  try {
    alignDesktopCredential(held, connection, previousFingerprint, token);
    return withConfigMutationLockSync(() => {
      assertClientConnectionUnchanged(connection);
      const current = readServiceApiTokenState();
      if (current.kind !== "present" || current.fingerprint !== token.fingerprint) throw new Error("client_token_changed");
      const next = { ...connection, tokenFingerprint: token.fingerprint };
      delete next.pendingOperation;
      commitClientConnection(next);
      removeOrphanTokenBackup();
      // Outcome is an API result only, never a persisted client configuration field.
      return { ...next, rotationOutcome };
    });
  } catch {
    throw new RotationRecoveryRequiredError("rotation local finalization is incomplete; preserve recovery files");
  }
}

async function recoverRotationWithAuthority(
  held: ClientLifecycleHeld,
  connection: OcxClientConnectionConfig,
  authority: ConnectCredential,
  deps: ClientConnectDeps,
): Promise<ClientRotationResult> {
  try {
    const pending = connection.pendingOperation;
    if (!pending || pending.oldKeyBackupPath !== serviceApiTokenBackupPath()) throw new Error("invalid rotation marker");
    const current = readServiceApiTokenState();
    const backup = readTokenBackupState();
    if (current.kind !== "present" || backup.kind !== "present" || backup.fingerprint !== connection.tokenFingerprint) {
      throw new Error("rotation recovery generations are unavailable");
    }
    const assertFresh = () => withConfigMutationLockSync(() => assertRotationCandidates(connection, current.fingerprint, backup.fingerprint));
    assertFresh();
    if (current.fingerprint === backup.fingerprint) {
      // A crash after the marker but before replacement leaves two copies of OLD.
      // Their equal successful probes must never commit an uninstalled new hub key.
      if (!await probeClientKeyId(connection.serverUrl, backup.token, connection.apiKeyId, { fetchImpl: deps.fetchImpl })) {
        throw new Error("old generation not admitted");
      }
      assertFresh();
      await abortClientKeyRotation(connection.managementUrl, authority, connection.apiKeyId, pending.rotationId, { fetchImpl: deps.fetchImpl });
      if (!await probeClientKeyId(connection.serverUrl, backup.token, connection.apiKeyId, { fetchImpl: deps.fetchImpl })) {
        throw new Error("old generation not admitted after abort");
      }
      assertFresh();
      return finalizeRotation(held, connection, backup.fingerprint, backup, "rolled_back");
    }
    const [currentAccepted, backupAccepted] = await Promise.all([
      probeClientKeyId(connection.serverUrl, current.token, connection.apiKeyId, { fetchImpl: deps.fetchImpl }),
      probeClientKeyId(connection.serverUrl, backup.token, connection.apiKeyId, { fetchImpl: deps.fetchImpl }),
    ]);
    assertFresh();
    if (currentAccepted && backupAccepted) {
      alignDesktopCredential(held, connection, backup.fingerprint, current);
      await commitClientKeyRotation(connection.managementUrl, authority, connection.apiKeyId, pending.rotationId, { fetchImpl: deps.fetchImpl });
      assertFresh();
      return await replaceHubRelayCredential(finalizeRotation(held, connection, backup.fingerprint, current, "committed"), authority, current.token, deps);
    }
    if (currentAccepted && !backupAccepted) {
      return await replaceHubRelayCredential(finalizeRotation(held, connection, backup.fingerprint, current, "committed"), authority, current.token, deps);
    }
    if (!currentAccepted && backupAccepted) {
      // Remote abort is confirmed before either local credential is rolled back.
      await abortClientKeyRotation(connection.managementUrl, authority, connection.apiKeyId, pending.rotationId, { fetchImpl: deps.fetchImpl });
      assertFresh();
      const restored = withConfigMutationLockSync(() => restoreTokenBackup(pending.oldKeyBackupPath));
      return finalizeRotation(held, connection, current.fingerprint, { token: backup.token, fingerprint: restored.fingerprint }, "rolled_back");
    }
    throw new Error("both generations rejected");
  } catch (error) {
    if (error instanceof RotationRecoveryRequiredError) throw error;
    throw new RotationRecoveryRequiredError("rotation recovery could not settle admission and Desktop state; preserve current and backup tokens");
  }
}

export async function recoverPendingClientRotation(
  options: RotateClientOptions,
  deps: ClientConnectDeps = {},
): Promise<ClientRotationResult> {
  try {
    return await withClientLifecycle(async held => {
      assertNoClientDisconnectPending();
      const state = readClientConnectionState();
      if (state.kind !== "connected" || !state.value.pendingOperation) throw new Error("no pending client key rotation to recover");
      if (isLinkConnection(state.value)) throw new Error("connect rotate is unavailable in link mode");
      const authority = await rotationAuthority(state.value, options, deps);
      return recoverRotationWithAuthority(held, state.value, authority, deps);
    }, deps.lifecycleLockDeps);
  } finally { releaseCredential(options.credential); }
}

export async function rotateConnectedClientKey(
  options: RotateClientOptions,
  deps: ClientConnectDeps = {},
): Promise<ClientRotationResult> {
  try {
    return await withClientLifecycle(held => rotateConnectedClientKeyHeld(held, options, deps), deps.lifecycleLockDeps);
  } finally { releaseCredential(options.credential); }
}

async function rotateConnectedClientKeyHeld(
  held: ClientLifecycleHeld,
  options: RotateClientOptions,
  deps: ClientConnectDeps,
): Promise<ClientRotationResult> {
  let connection: OcxClientConnectionConfig | null = null;
  let authority: ConnectCredential | null = null;
  let started: { rotationId: string; key: string; createdAt: string } | null = null;
  let markerPersisted = false;
  let backupCreated = false;
  let hubCommitted = false;
  try {
    assertNoClientDisconnectPending();
    const state = readClientConnectionState();
    if (state.kind !== "connected") throw new Error("connect rotate is available only while connected");
    connection = state.value;
    if (isLinkConnection(connection)) throw new Error("connect rotate is unavailable in link mode");
    const current = readServiceApiTokenState();
    if (current.kind !== "present") throw new Error("connected service token unavailable");
    if (!connection.pendingOperation) {
      if (current.fingerprint !== connection.tokenFingerprint) throw new Error("connected service token ownership changed");
      const desktop = inspectRemoteDesktopStore(desktopOwner(connection));
      if (["conflict", "unsafe", "pending"].includes(desktop.kind)) throw new Error("desktop_lifecycle_recovery_required");
      // Establish legacy fallback ownership and reject edited projections BEFORE hub issuance.
      // The remote Desktop store writes under the config root with required ACLs, so it admits
      // after overlapping config-root ACL work (#7815); a timeout here refuses before the hub.
      const unchanged = connection;
      await withConfigDirHardeningSettled(getConfigDir(), () => alignDesktopCredential(held, unchanged, current.fingerprint, current));
      withConfigMutationLockSync(() => {
        assertClientConnectionUnchanged(connection!);
        const orphan = readTokenBackupState();
        if (orphan.kind === "unsafe") throw new Error("service token backup is unsafe");
        if (orphan.kind === "present") removeOrphanTokenBackup();
      });
    }
    authority = await rotationAuthority(connection, options, deps);
    if (connection.pendingOperation) return recoverRotationWithAuthority(held, connection, authority, deps);
    withConfigMutationLockSync(() => {
      assertClientConnectionUnchanged(connection!);
      writeTokenBackup(current.fingerprint);
    });
    backupCreated = true;
    const rotation = await startClientKeyRotation(connection.managementUrl, authority, connection.apiKeyId, { fetchImpl: deps.fetchImpl });
    started = { rotationId: rotation.rotationId, key: rotation.key, createdAt: rotation.createdAt };
    const marked: OcxClientConnectionConfig = {
      ...connection,
      pendingOperation: { kind: "rotate", rotationId: rotation.rotationId, newKeyIssuedAt: rotation.createdAt, oldKeyBackupPath: serviceApiTokenBackupPath() },
    };
    withConfigMutationLockSync(() => {
      assertClientConnectionUnchanged(connection!);
      commitClientConnection(marked);
    });
    connection = marked;
    markerPersisted = true;
    const replacement = withConfigMutationLockSync(() => {
      assertRotationCandidates(connection!, current.fingerprint, current.fingerprint);
      return replaceServiceApiTokenFile(rotation.key);
    });
    // Still before the hub commit: an admission timeout takes the ordinary rollback below.
    const marking = connection;
    await withConfigDirHardeningSettled(getConfigDir(), () =>
      alignDesktopCredential(held, marking, current.fingerprint, { token: rotation.key, fingerprint: replacement.fingerprint }));
    if (!await probeClientKeyId(connection.serverUrl, rotation.key, connection.apiKeyId, { fetchImpl: deps.fetchImpl })) {
      throw new Error("new client key admission probe was refused");
    }
    withConfigMutationLockSync(() => assertRotationCandidates(connection!, replacement.fingerprint, current.fingerprint));
    try {
      await commitClientKeyRotation(connection.managementUrl, authority, connection.apiKeyId, rotation.rotationId, { fetchImpl: deps.fetchImpl });
    } catch {
      return await recoverRotationWithAuthority(held, connection, authority, deps);
    }
    hubCommitted = true;
    const finalized = finalizeRotation(held, connection, current.fingerprint, { token: rotation.key, fingerprint: replacement.fingerprint }, "committed");
    return await replaceHubRelayCredential(finalized, authority, rotation.key, deps);
  } catch (error) {
    if (error instanceof RotationRecoveryRequiredError || hubCommitted) {
      throw error instanceof RotationRecoveryRequiredError ? error : new RotationRecoveryRequiredError("committed rotation requires local recovery");
    }
    if (connection && authority && started) {
      try {
        await abortClientKeyRotation(connection.managementUrl, authority, connection.apiKeyId, started.rotationId, { fetchImpl: deps.fetchImpl });
        if (markerPersisted && connection.pendingOperation) {
          const beforeRestore = readServiceApiTokenState();
          const backup = readTokenBackupState();
          if (beforeRestore.kind !== "present" || backup.kind !== "present") throw new Error("rotation rollback token unavailable");
          withConfigMutationLockSync(() => {
            assertRotationCandidates(connection!, beforeRestore.fingerprint, backup.fingerprint);
            restoreTokenBackup(connection!.pendingOperation!.oldKeyBackupPath);
          });
          finalizeRotation(held, connection, beforeRestore.fingerprint, backup, "rolled_back");
        } else {
          withConfigMutationLockSync(() => {
            assertClientConnectionUnchanged(connection!);
            if (backupCreated) removeOrphanTokenBackup();
          });
        }
      } catch {
        throw new RotationRecoveryRequiredError("rotation rollback was incomplete; preserve current and backup tokens");
      }
    } else if (backupCreated && connection) {
      withConfigMutationLockSync(() => {
        assertClientConnectionUnchanged(connection!);
        removeOrphanTokenBackup();
      });
    }
    throw error;
  } finally {
    if (started) started.key = "";
    authority = null;
  }
}

async function cleanupIssuedKey(
  managementUrl: string,
  credential: ConnectCredential,
  issuedId: string,
  deps: ClientConnectDeps,
): Promise<string | null> {
  try {
    await revokeClientKey(managementUrl, credential, issuedId, { fetchImpl: deps.fetchImpl });
    return null;
  } catch {
    return `Hub cleanup could not revoke client key ${issuedId}; revoke it from Integrations → API Keys.`;
  }
}

function assertConnectingState(expectedTokenFingerprint?: string): void {
  assertNoClientDisconnectPending();
  if (readClientConnectionState().kind !== "disconnected") throw new Error("client_connection_changed");
  const token = readServiceApiTokenState();
  if (expectedTokenFingerprint === undefined ? token.kind !== "absent"
    : token.kind !== "present" || token.fingerprint !== expectedTokenFingerprint) {
    if (expectedTokenFingerprint === undefined && token.kind === "present") {
      throw new Error("client_token_changed: if this is not a Hub and no admission secret or installed service uses the token, inspect it and use ocx disconnect --orphaned-token --yes before retrying");
    }
    throw new Error("client_token_changed");
  }
}

/** Enroll a client key, keeping its pending ownership visible until commit or rollback. */
/**
 * Connect this machine to a hub or, with `transport: "link"`, to a Remote Link Home. A link
 * connect holds the apply lock throughout (OCX-6), because it applies the Home's Codex settings
 * and records that apply exactly as `ocx sync` does.
 */
export async function connectClient(
  options: ConnectOptions,
  deps: ClientConnectDeps = {},
): Promise<OcxClientConnectionConfig> {
  // A spans the whole attempt so orphan recovery can tell a live pending marker from a dead one.
  return withClientConnectAttempt(() => (options.transport ?? "hub") !== "link"
    ? connectClientUnlocked(options, deps)
    : withLinkApply(() => connectClientUnlocked(options, deps), deps.linkApplyLockPath), deps.lifecycleLockDeps);
}

async function connectClientUnlocked(
  options: ConnectOptions,
  deps: ClientConnectDeps = {},
): Promise<OcxClientConnectionConfig> {
  deps.signal?.throwIfAborted();
  const rawFetch = deps.fetchImpl ?? fetch;
  const fetchImpl: typeof fetch = deps.signal ? Object.assign(async (...[input, init = {}]: Parameters<typeof fetch>) => {
    deps.signal!.throwIfAborted();
    const signals = [deps.signal, init.signal, input instanceof Request ? input.signal : undefined]
      .filter((signal): signal is AbortSignal => signal != null);
    return rawFetch(input, { ...init, signal: AbortSignal.any(signals), redirect: "manual" });
  }, { preconnect: rawFetch.preconnect }) : rawFetch;
  // Absent throughout is a fresh Child, seeded at the final commit. A config this attempt saw at any
  // step, and that is gone now, was lost: defaults must not take its place.
  let configSeen = !clientConfigAbsent();
  const assertActiveConnectingState = (fingerprint?: string) => {
    deps.signal?.throwIfAborted();
    if (!clientConfigAbsent()) configSeen = true;
    else if (configSeen) throw new Error("config.json disappeared during connect; restore it and retry");
    assertConnectingState(fingerprint);
  };
  let serverUrl = "";
  let managementUrl = "";
  let linkAdmissionToken: string | null = null;
  let linkMode = false;
  let linkMetadata: { tunnelPort: number; linkId: string } | undefined;
  let issued: IssuedClientKey | null = null;
  let cleanupCredential: ConnectCredential | null = null;
  let tokenFingerprint: string | null = null;
  let pendingConnectFingerprint: string | null = null;
  let priorCatalog: CatalogSnapshot | null = null;
  let writtenCatalogFingerprint: string | null = null;
  let restoreSelection: RestoreRuntimeSelection | undefined;
  let injectionCommitted = false;
  let restoreNativeIntent = false;
  let committed = false;
  let commitStarted = false;
  let initialSelectionWritten = false;
  // Before any catalog, journal, client-state or credential write: `CODEX_HOME` is shared with the
  // live proxy a sibling instance runs beside, and connecting re-points it (`sibling-start.ts`).
  if (siblingOfLivePort() !== null) throw new Error(siblingSkipMessage());
  assertClientWritesAllowed();
  // The catalog is a Codex file, whichever clients are selected, and a disconnect would be refused as well.
  const stuck = stuckCodexEvidence();
  if (stuck) throw new Error(stuck);
  // Without a sync nothing here finishes an interrupted restore either.
  const unclear = options.noSync ? automaticCodexWriteSkip() : null;
  if (unclear) throw new Error(unclear.message);
  try {
    linkMode = (options.transport ?? "hub") === "link";
    if (linkMode) {
      if (options.credential.kind !== "link" || !options.link
        || !isLinkPort(options.link.tunnelPort)
        || !/^lnk_[0-9a-f]{16}$/.test(options.link.linkId)
        || !/^ocx_data_[0-9a-f]{40}$/.test(options.credential.key)
        || !options.credential.apiKeyId.trim() || options.credential.apiKeyId.length > 256) {
        throw new Error("invalid link credential");
      }
      linkMetadata = { ...options.link };
      serverUrl = `http://127.0.0.1:${linkMetadata.tunnelPort}`;
      if ((options.managementUrl && options.managementUrl !== serverUrl) || options.managementTransport !== "direct") {
        throw new Error("link mode requires direct management on the tunnel origin");
      }
      managementUrl = serverUrl;
    } else {
      if (options.credential.kind === "link" || options.link) throw new Error("link credential requires link transport");
      serverUrl = normalizeHubOrigin(options.serverUrl);
      if (options.managementUrl) managementUrl = normalizeHubOrigin(options.managementUrl);
    }
    if (options.selectedClients.length < 1 || new Set(options.selectedClients).size !== options.selectedClients.length) {
      throw new Error("at least one unique connected client is required");
    }
    // Only link mode needs the local port before the hub is contacted; hub mode keeps reading config
    // after the catalog download, so its stderr order (catalog refusal first) is unchanged.
    const earlyConfig = linkMode ? loadConfig() : undefined;
    if (earlyConfig) assertRouteIntentPort(earlyConfig.port);
    if (earlyConfig && (!Number.isInteger(earlyConfig.port) || earlyConfig.port < 1 || earlyConfig.port > 65535)) {
      throw new Error("link mode requires a valid local config port");
    }
    withClientLifecycleSync(() => withConfigMutationLockSync(() => {
      assertActiveConnectingState();
      const externalProvider = currentExternalCodexModelProvider();
      if (externalProvider) throw new Error("connect refused: an external Codex provider owns config.toml");
      if (linkMode) {
        const credential = options.credential;
        if (credential.kind !== "link") throw new Error("invalid link credential");
        const persisted = writeServiceApiTokenFile(credential.key);
        pendingConnectFingerprint = persisted.fingerprint;
        const reread = readServiceApiTokenState();
        if (reread.kind !== "present" || reread.fingerprint !== persisted.fingerprint) {
          throw new Error("invalid link credential");
        }
        markClientConnectPending(persisted.fingerprint);
        linkAdmissionToken = reread.token;
      }
    }), deps.lifecycleLockDeps);

    const upstreamFetch = fetchImpl;
    const readinessFetch = linkMode
      ? (async (input, init = {}) => {
        const url = input instanceof Request ? input.url : String(input);
        if (!url.endsWith("/readyz")) return upstreamFetch(input, init);
        const headers = new Headers(init.headers);
        headers.set("x-opencodex-api-key", linkAdmissionToken!);
        return upstreamFetch(input, { ...init, headers });
      }) as typeof fetch
      : upstreamFetch;
    const ready = await fetchHubReady(serverUrl, { fetchImpl: readinessFetch });
    if (ready.status !== "ready") throw new Error(`hub is not ready (${ready.status})`);
    if (!linkMode) managementUrl = managementUrl || ready.metadata.managementUrl;

    if (!linkMode && options.credential.kind === "pairing-grant") {
      const session = await exchangeConnectPairingGrant(
        managementUrl,
        localGuiOrigin(),
        options.credential.value,
        { fetchImpl },
      );
      cleanupCredential = { kind: "gui-session", value: session };
    } else if (!linkMode && options.credential.kind === "admin") {
      cleanupCredential = { kind: "admin", value: options.credential.value };
    }
    if (!linkMode) {
      issued = await issueClientKey(managementUrl, cleanupCredential!, clientKeyName(), { fetchImpl });
    }

    const initialFiles = withClientLifecycleSync(() => withConfigMutationLockSync(() => {
      assertActiveConnectingState(linkMode ? pendingConnectFingerprint! : undefined);
      const persisted = linkMode
        ? (() => {
          const current = readServiceApiTokenState();
          if (current.kind !== "present") throw new Error("invalid link credential");
          return { fingerprint: current.fingerprint };
        })()
        : writeServiceApiTokenFile(issued!.key);
      const fingerprint = persisted.fingerprint;
      if (!pendingConnectFingerprint) {
        markClientConnectPending(fingerprint);
        pendingConnectFingerprint = fingerprint;
      }
      return { prior: catalogSnapshot(), persisted };
    }), deps.lifecycleLockDeps);
    priorCatalog = initialFiles.prior;
    const persisted = initialFiles.persisted;
    tokenFingerprint = persisted.fingerprint;

    const admissionToken = linkMode ? linkAdmissionToken : issued?.key;
    if (!admissionToken) throw new Error("client admission credential unavailable");
    const apiKeyId = linkMode ? (options.credential as LinkClientCredential).apiKeyId : issued!.id;
    const catalog = await downloadClientCatalog(serverUrl, admissionToken, {
      fetchImpl,
      timeoutMs: options.catalogTimeoutMs,
    });
    // Fail closed BEFORE the write (#4207). The hub being reachable and the credential working
    // does not mean the selected local Codex runtime can consume what arrived: an older CLI
    // exits on an unknown reasoning level before making a single request, while connect
    // reports success. Refusing here leaves the previous catalog in place untouched, rather
    // than writing one and restoring it afterwards. Reasoning levels it cannot use are removed from
    // the bytes written here, and the user is told (#10018).
    let adjustment: CatalogAdjustment | undefined;
    restoreSelection = assertClientCatalogCompatible(catalog.body, deps.catalogCompatibility,
      (body, change) => { catalog.body = body; adjustment = change; });
    const config = earlyConfig ?? loadConfig();
    const routeIntent = initialConnectRouteIntent(linkMode && linkMetadata
      ? await prepareConnectedRouteIntent({ transport: "link", link: linkMetadata, apiKeyId }, admissionToken, deps.linkHome,
        () => assertActiveConnectingState(persisted.fingerprint)) : undefined,
      options.selectedClients, options.selectedClientsExplicit);
    const selectedClients = connectedRouteSelectedClients(routeIntent, options.selectedClients);
    const target = routingTarget(serverUrl, linkMode ? config.port : undefined, config);
    // A link Child writes the Home's OpenCodex-owned Codex settings, not its own (#6957). A read
    // that fails here keeps the local values; the next `ocx sync` applies the Home's.
    // Read only: the record is written after the connection commits, so a rollback leaves none.
    const homeSettings = linkMode && linkMetadata && selectedClients.includes("codex")
      ? await fetchHomeCodexSettings({ transport: "link", link: linkMetadata, apiKeyId }, admissionToken, deps.linkHome)
      : undefined;
    const injectConfig = {
      ...(homeSettings?.kind === "fresh" ? overlayHomeCodexSettings(config, homeSettings.document.settings) : config),
      syncResumeHistory: false,
    };
    if (fileBackedConfigPath(config) !== undefined) configSeen = true;
    const beforeCodexWrite = () => {
      assertActiveConnectingState(persisted.fingerprint);
      if (routeIntent && (!connectedRouteSelectedClients(routeIntent, options.selectedClients).includes("codex")
        || loadConfig().port !== config.port)) throw new Error("Codex route intent or runtime changed; retry connect");
    };
    // The catalog is a Codex file, so what was interrupted is finished before it is replaced.
    if (!options.noSync && existsSync(getCodexHome())) {
      const unfinished = selectedClients.includes("codex") ? await finishInterruptedCodexWork(beforeCodexWrite)
        : await finishInterruptedCodexConnection(() => assertActiveConnectingState(persisted.fingerprint));
      if (unfinished !== null) throw new Error(unfinished);
    }
    writtenCatalogFingerprint = withClientLifecycleSync(() => withConfigMutationLockSync(() => {
      assertActiveConnectingState(persisted.fingerprint);
      assertClientWritesAllowed();
      // A restore can have died since the checks above, or be left without a journal. Connecting Codex below finishes that.
      const heldBack = !options.noSync && selectedClients.includes("codex") ? stuckCodexEvidence() : automaticCodexWriteSkip()?.message ?? null;
      if (heldBack !== null) throw new Error(heldBack);
      mkdirSync(dirname(DEFAULT_CATALOG_PATH), { recursive: true });
      const notice = catalogAdjustmentNotice(adjustment);
      atomicWriteFile(DEFAULT_CATALOG_PATH, catalog.body);
      if (notice) console.warn(notice);
      return sha256(catalog.body);
    }), deps.lifecycleLockDeps);

    if (!options.noSync && routeIntent && selectedClients.includes("codex") && existsSync(getCodexHome())) {
      const { persistNativeRouteIntent } = await import("./route-intent-apply");
      // Armed before publication: the write-ahead originals record can exist even when the
      // config write or its bookkeeping throws, and rollback must still put the field back.
      restoreNativeIntent = true;
      withClientLifecycleSync(() => withConfigMutationLockSync(() => {
        beforeCodexWrite();
        // Home intent owns a selected installed client, including a standalone OFF. Keep
        // compensation field-scoped: a failed enrollment restores the recorded standalone
        // value, keeps a later edit by the person, and keeps disjoint config changes.
        persistNativeRouteIntent("codex", true, beforeCodexWrite, injectConfig, true, !configSeen);
        // A config that appeared during that write counts as seen before the lock is released.
        beforeCodexWrite();
      }), deps.lifecycleLockDeps);
    }
    const preflight = !selectedClients.includes("codex") || (routeIntent && !existsSync(getCodexHome()))
      ? { success: true, message: "Codex is not selected or installed" } : await injectCodexConfig(config.port, injectConfig, {
      validateOnly: true,
      explicitConnect: true,
      routingTarget: target,
      catalogPath: DEFAULT_CATALOG_PATH,
      journalOwner: { kind: "client", apiKeyId },
      beforeClientWrite: beforeCodexWrite,
    });
    if (!preflight.success) throw new Error(preflight.message);

    if (!options.noSync && selectedClients.includes("codex") && (!routeIntent || existsSync(getCodexHome()))) {
      const injected = await injectCodexConfig(config.port, injectConfig, {
        explicitConnect: true,
        routingTarget: target,
        catalogPath: DEFAULT_CATALOG_PATH,
        journalOwner: { kind: "client", apiKeyId },
        beforeClientWrite: beforeCodexWrite,
      });
      if (!injected.success || injected.status === "skipped") throw new Error(injected.message);
      injectionCommitted = true;
      if (!isCodexRoutingInjected()) throw new Error("Codex routing target was not committed");
    }

    const now = (deps.now ?? (() => new Date()))().toISOString();
    const connection: OcxClientConnectionConfig = {
      serverUrl,
      managementUrl,
      managementTransport: options.managementTransport,
      selectedClients: [...selectedClients],
      tokenEnv: "OPENCODEX_API_AUTH_TOKEN",
      apiKeyId,
      tokenFingerprint: persisted.fingerprint,
      protocolVersion: 1,
      connectedAt: now,
      catalogFingerprint: createHash("sha256").update(catalog.body).digest("base64url"),
      // Durable so disconnect — a different process — can put back whatever was here
      // before. The in-memory `priorCatalog` only covers a connect that fails and rolls
      // back in the same run.
      priorCatalog: priorCatalog.kind === "file" ? Buffer.from(priorCatalog.body, "utf8").toString("base64") : "",
      catalogSyncedAt: now,
      ...(linkMode ? { transport: "link" as const, link: linkMetadata } : {}),
    };
    const relayCredential = cleanupCredential && issued
      ? await provisionHubRelay(connection, cleanupCredential, issued.key, fetchImpl)
      : null;
    withClientLifecycleSync(() => withConfigMutationLockSync(() => {
      // Also refuses a lost config, before the pending marker that lets disconnect remove the token goes.
      assertActiveConnectingState(persisted.fingerprint);
      if (linkMetadata && options.selectedClientsExplicit) {
        recordInitialRouteIntent(linkMetadata.linkId, routeIntent?.document, options.selectedClients);
        initialSelectionWritten = true;
      }
      // No route apply has begun for this connection; the first one removes this proof.
      if (linkMetadata) writeRouteIntentUnappliedProof(linkMetadata.linkId, connection.connectedAt);
      commitStarted = true;
      clearClientConnectPending(persisted.fingerprint);
      commitClientConnection(connection, { seedMissing: !configSeen });
      committed = true;
      if (!linkMode) persistHubRelay(connection, relayCredential);
    }), deps.lifecycleLockDeps);
    // Only now does the routing belong to this connection: take over a journal another owner wrote
    // (src/codex/journal.ts adoptJournalForClient). A failure keeps the connection; sync retries.
    if (injectionCommitted) {
      try {
        const adoption = adoptJournalForClient(apiKeyId, () => {
          // Under the Codex lock: still this committed connection (same owner and link) and its
          // token, or write nothing. The stored record is normalized, so identity is compared.
          assertNoClientDisconnectPending();
          const current = readClientConnectionState();
          if (current.kind !== "connected" || !sameClientConnectionOwner(current.value, connection)
            || current.value.link?.linkId !== connection.link?.linkId) throw new Error("client_connection_changed");
          const token = readServiceApiTokenState();
          if (token.kind !== "present" || token.fingerprint !== connection.tokenFingerprint) throw new Error("client_token_changed");
        });
        if (journalHandoverIncomplete(adoption)) console.warn(FOREIGN_JOURNAL_WARNING);
      }
      catch { console.warn("Warning: the Codex journal could not be handed to this connection; run 'ocx sync' so a supervised restart keeps Codex routing."); }
    }
    // Recorded only when the injection that applied it ran (not with --no-sync). The connection is
    // already committed, so a failed record write must not reach the rollback below: it is a
    // warning, and `ocx status` reports no recorded apply until `ocx sync` writes one.
    if (homeSettings?.kind === "fresh" && linkMetadata && injectionCommitted) {
      try {
        writeHomeCodexSettingsRecord(homeCodexSettingsReceipt(
          linkMetadata.linkId, homeSettings.document, now, (deps.now ?? (() => new Date()))().toISOString(), null,
        ));
      } catch {
        console.warn("Warning: the Home's Codex settings were applied, but the apply record was not written; run 'ocx sync' to record it.");
      }
    }
    if (!options.noSync && routeIntent) {
      // The connection is committed: nothing from here on may reach the enrollment rollback below,
      // including a lifecycle lock another operation holds now or a connection it already changed.
      // Either one leaves the route apply to the next sync, which reconciles the current connection.
      try {
        const appliedConnection = withClientLifecycleSync(() => {
          const current = readClientConnectionState();
          if (current.kind !== "connected" || !Bun.deepEquals(current.value, connection, true)) throw new Error("client_connection_changed");
          return current.value;
        }, deps.lifecycleLockDeps);
        await applyConnectedRouteIntent(connection, admissionToken, routeIntent, {
        codexApplied: injectionCommitted, lifecycleLockDeps: deps.lifecycleLockDeps, beforeWrite: () => {
          deps.signal?.throwIfAborted(); assertClientConnectionUnchanged(appliedConnection);
          const token = readServiceApiTokenState();
          if (token.kind !== "present" || token.fingerprint !== connection.tokenFingerprint) throw new Error("client_token_changed");
        },
        }, deps.linkHome);
      } catch { console.warn("Warning: local route intent needs reconciliation; run 'ocx route to sync'."); }
    }
    return connection;
  } catch (error) {
    if (committed) throw error;
    const rollbackFailures: string[] = [];
    if (injectionCommitted) {
      try {
        const restored = restoreJournalState();
        if (!restored.complete) rollbackFailures.push("Codex journal restore was partial");
      } catch (restoreError) {
        // A concurrent config.toml write refuses the restore and keeps the journal; report it as a
        // partial rollback instead of abandoning the rest of the rollback.
        if (!(restoreError instanceof ConfigWriteContentChanged)) throw restoreError;
        rollbackFailures.push("Codex journal restore deferred: config.toml changed during rollback");
      }
    }
    try {
      withClientLifecycleSync(() => withConfigMutationLockSync(() => {
        assertNoClientDisconnectPending();
        if (initialSelectionWritten && !committed && linkMetadata) {
          try { clearInitialRouteIntent(linkMetadata.linkId); }
          catch { rollbackFailures.push("initial route selection rollback unavailable"); }
        }
        // Bound to a connection that never committed, so it could never match; remove it anyway.
        if (!committed && linkMetadata) { try { clearRouteIntentUnappliedProof(); } catch { /* matches nothing */ } }
        let nativeRestoreFailed = false;
        if (restoreNativeIntent && !committed && pendingConnectFingerprint) {
          const fingerprint = pendingConnectFingerprint;
          try { restoreNativeIntentOriginals(() => assertConnectingState(fingerprint)); }
          catch {
            // The restore also refuses when the config is unreadable, so the state alone cannot say whether the
            // connection was published. Proof that it was not: the commit never started, the state reads as
            // disconnected, or the commit was changing an existing config and did not report a published write.
            let unpublished = !commitStarted;
            try { unpublished ||= readClientConnectionState().kind === "disconnected" || (configSeen && !(error instanceof ConfigWritePublishedError)); }
            catch { /* not proven */ }
            // Unpublished and no record: no switch was displaced, so there is nothing for ocx disconnect to
            // finish and the token goes below. Otherwise it stays, as a published connection needs it.
            try { nativeRestoreFailed = !unpublished || readNativeIntentOriginals() !== null; }
            catch { nativeRestoreFailed = true; }
            // The final commit clears the marker before it can refuse. The kept token of an unpublished
            // connection needs it back; beside a live connection it would block the runtime.
            if (nativeRestoreFailed && unpublished) {
              try {
                const token = readServiceApiTokenState();
                if (token.kind === "present" && token.fingerprint === fingerprint && !pendingClientConnectMayOwnToken()) markClientConnectPending(fingerprint);
              } catch { rollbackFailures.push("the enrollment token's pending marker could not be restored"); }
            }
          }
          if (nativeRestoreFailed) {
            // Like disconnect, keep the token (and the marker proving it is this attempt's) until the
            // standalone switches are back; ocx disconnect finishes this rollback.
            rollbackFailures.push(`Standalone native switches were not restored, so the enrollment token was kept. Repair the config or ${nativeIntentOriginalsPath()}, then run ocx disconnect to finish the rollback.`);
          }
        }
        if (priorCatalog && writtenCatalogFingerprint) {
          if (restoreCatalogSnapshot(priorCatalog, writtenCatalogFingerprint)) writtenCatalogFingerprint = null;
          else rollbackFailures.push("catalog rollback did not match the written artifact");
        }
        if (pendingConnectFingerprint && !nativeRestoreFailed) {
          const removed = removeServiceApiTokenFileIfOwned(pendingConnectFingerprint);
          if (removed === "changed") rollbackFailures.push("service token changed during rollback");
          // Final commit may fail after this attempt already cleared its marker under the same lock.
          else if (pendingClientConnectMayOwnToken(pendingConnectFingerprint)) clearClientConnectPending(pendingConnectFingerprint);
        }
      }), deps.lifecycleLockDeps);
    } catch { rollbackFailures.push("client cleanup ownership unavailable"); }
    if (restoreSelection && priorCatalog && !writtenCatalogFingerprint) restoreCatalogSelection(priorCatalog, restoreSelection);
    let remoteCleanup: string | null = null;
    if (issued && cleanupCredential && managementUrl) {
      remoteCleanup = await cleanupIssuedKey(managementUrl, cleanupCredential, issued.id, deps);
    }
    const base = error instanceof Error ? error.message : String(error);
    const details = [
      ...rollbackFailures,
      ...(remoteCleanup ? [remoteCleanup] : []),
    ];
    throw new Error(details.length > 0 ? `${base}. ${details.join(" ")}` : base, { cause: error });
  } finally {
    releaseConnectCredential(options.credential);
    cleanupCredential = null;
    issued = null;
    if (!committed) {
      tokenFingerprint = null;
      priorCatalog = null;
      writtenCatalogFingerprint = null;
    }
  }
}

export interface ConnectedSyncResult {
  routeIntent?: RouteIntentReceipt;
  catalogWritten: boolean;
  /** Present when this Codex cannot use every reasoning level, so the written catalog differs from the Hub's. */
  catalogAdjustment?: CatalogAdjustment;
  cacheSynced: boolean;
  injected: boolean;
  stale: boolean;
  homeSettings?: HomeCodexSettingsSource;
  /** The apply record this sync committed or kept (link Child with Home settings only). */
  appliedRecord?: HomeCodexSettingsRecord;
  /** The Home's settings were injected but their record could not be written (OCX-6). */
  applyRecordFailed?: true;
  /** Routing was injected but the Codex journal stayed with its previous owner; sync again. */
  journalHandoverFailed?: true;
  /**
   * The connection this sync ran under, read inside its lock and compare-and-swapped on every
   * write. Callers decide link-vs-hub wording and restart ownership from this, never from a read
   * they made before the lock.
   */
  connection: OcxClientConnectionConfig;
}

export interface ConnectedSyncOptions {
  /** A person on this machine asked for it. A periodic or Home-requested sync leaves an interrupted Codex restore alone. */
  explicitConnect?: boolean;
  restartCodex?: boolean;
  overwriteConflict?: boolean;
  overwriteClient?: import("../link/route-intent").RouteClientId;
  /**
   * #7694: refuse unless this is the connection found under the lock. A mismatch throws
   * `ClientSyncExpectationError` before any request or write.
   */
  expect?: ClientSyncExpectation;
}

/**
 * Refresh the catalog and Codex config from the hub or Home. Every sync holds the apply lock
 * (OCX-6), so a sync that finds a link connection inside, whatever an earlier unlocked read said,
 * never interleaves with another apply, and its record names what its own injection wrote.
 */
export async function syncConnectedClient(
  options: ConnectedSyncOptions = {},
  deps: ClientConnectDeps = {},
): Promise<ConnectedSyncResult> {
  let checked = false;
  try {
    return await withLinkApply(() => syncConnectedClientUnlocked(options, deps, () => { checked = true; }), deps.linkApplyLockPath);
  } catch (error) {
    // #7694: a pinned sync that cannot take a lock its check needs (a link connect holds the apply
    // lock across its network reads) is refused as pending, with nothing written; it never surfaces
    // as a generic failure the caller cannot tell from a broken sync.
    if (options.expect && !checked && isClientSyncLockBusy(error)) {
      throw new ClientSyncExpectationError(options.expect, "pending_operation");
    }
    throw error;
  }
}

async function syncConnectedClientUnlocked(
  options: ConnectedSyncOptions = {},
  deps: ClientConnectDeps = {},
  markChecked: () => void = () => {},
): Promise<ConnectedSyncResult> {
  if (siblingOfLivePort() !== null) throw new Error(siblingSkipMessage());
  assertClientWritesAllowed();
  const initial = withClientLifecycleSync(() => withConfigMutationLockSync(() => {
    // The expectation is checked by the read that selects this path; everything after is
    // compare-and-swapped against the connection it passed (#7694).
    if (options.expect) {
      assertClientSyncExpectation(options.expect);
      markChecked();
    }
    assertNoClientDisconnectPending();
    const state = readClientConnectionState();
    if (state.kind !== "connected" || state.value.pendingOperation) throw new Error("client_sync_unavailable");
    const token = readServiceApiTokenState();
    if (token.kind !== "present" || token.fingerprint !== state.value.tokenFingerprint) throw new Error("client_token_changed");
    let assertRuntimeCurrent = () => {};
    try { if (isLinkConnection(state.value)) assertRuntimeCurrent = clientSyncRuntimeGuard(); }
    catch (error) {
      if (options.expect && error instanceof ClientSyncRuntimeError && error.code === "client_runtime_stopping") {
        throw new ClientSyncExpectationError(options.expect, "pending_operation");
      }
      throw error;
    }
    return { connection: state.value, token, assertRuntimeCurrent };
  }), deps.lifecycleLockDeps);
  const interrupted = options.explicitConnect ? null : automaticCodexWriteSkip();
  if (interrupted) throw new Error(interrupted.message);
  // The injector would refuse this as well, but only after the catalog and the connection were written.
  const stuck = stuckCodexEvidence();
  if (stuck) throw new Error(stuck);
  let downloaded: Awaited<ReturnType<typeof downloadClientCatalog>> | undefined;
  let stale = false;
  try {
    downloaded = await downloadClientCatalog(initial.connection.serverUrl, initial.token.token, { fetchImpl: deps.fetchImpl });
  } catch (error) {
    const transient = error instanceof HubClientError
      && (error.code === "unreachable" || (error.status !== undefined && error.status >= 500));
    if (!transient) throw error;
    stale = true;
  }
  // Same gate as connect (#4207): a sync must never replace a catalog the local CLI can parse
  // with one it cannot. Refusing leaves the connection and the existing catalog exactly as
  // they were, which is the known-good state.
  let adjustment: CatalogAdjustment | undefined;
  let restoreSelection = downloaded && assertClientCatalogCompatible(downloaded.body, deps.catalogCompatibility,
    (body, change) => { downloaded!.body = body; adjustment = change; });
  let prior: ReturnType<typeof catalogAfterState> | undefined;
  if (restoreSelection) {
    try { prior = catalogAfterState(); } catch { /* unverified prior catalog cannot authorize undo */ }
  }
  let routeIntent: PreparedConnectedRouteIntent | undefined;
  let next: OcxClientConnectionConfig;
  /** What this sync read at its start still holds, so it may write. */
  const assertInitialCurrent = () => {
    initial.assertRuntimeCurrent();
    assertClientConnectionUnchanged(initial.connection);
    const token = readServiceApiTokenState();
    if (token.kind !== "present" || token.fingerprint !== initial.token.fingerprint) throw new Error("client_token_changed");
  };
  try {
    routeIntent = await prepareConnectedRouteIntent(initial.connection, initial.token.token, deps.linkHome, () => {
      initial.assertRuntimeCurrent(); assertClientConnectionUnchanged(initial.connection);
    });
    // The injector would do this too, but only after the catalog and the connection were written.
    const connectsCodex = connectedRouteSelectedClients(routeIntent, initial.connection.selectedClients).includes("codex");
    const unfinished = connectsCodex ? await finishInterruptedCodexWork(assertInitialCurrent, !options.explicitConnect)
      : await finishInterruptedCodexConnection(assertInitialCurrent);
    // Leftovers that need a person do not keep the other clients from their background sync. Unclear ones do, below.
    if (unfinished !== null && (connectsCodex || options.explicitConnect)) throw new Error(unfinished);
    next = withClientLifecycleSync(() => withConfigMutationLockSync(() => {
      assertInitialCurrent();
      // The catalog is a Codex file, whichever clients are selected, and the download took a while.
      const late = options.explicitConnect ? null : automaticCodexWriteSkip();
      if (late) throw new Error(late.message);
      if (!downloaded) validLocalCatalog();
      else {
        assertClientWritesAllowed();
        const notice = catalogAdjustmentNotice(adjustment);
        atomicWriteFile(DEFAULT_CATALOG_PATH, downloaded.body);
        if (notice) console.warn(notice);
        // Sync retains these bytes even if committing the connection later fails.
        restoreSelection = undefined;
      }
      const updated = {
        ...initial.connection,
        selectedClients: [...connectedRouteSelectedClients(routeIntent, initial.connection.selectedClients)],
        ...(downloaded ? { catalogFingerprint: createHash("sha256").update(downloaded.body).digest("base64url"),
          catalogSyncedAt: (deps.now ?? (() => new Date()))().toISOString() } : {}),
      };
      commitClientConnection(updated);
      return updated;
    }), deps.lifecycleLockDeps);
  } catch (error) {
    if (restoreSelection && prior) restoreCatalogSelection(prior, restoreSelection);
    throw error;
  }
  // Read-only: injection invokes this while N/C are held. Acquiring L here would invert C→L.
  const beforeClientWrite = () => {
    initial.assertRuntimeCurrent();
    if (isLinkConnection(next)) assertRouteIntentPort(loadConfig().port);
    assertClientConnectionUnchanged(next);
    const token = readServiceApiTokenState();
    if (next.pendingOperation || token.kind !== "present" || token.fingerprint !== next.tokenFingerprint) throw new Error("client_token_changed");
  };
  const withClientWrite = <T>(write: () => T): T => withConfigMutationLockSync(() => { beforeClientWrite(); return write(); });
  let injected = false;
  let homeSettings: HomeCodexSettingsSource | undefined;
  let appliedRecord: HomeCodexSettingsRecord | undefined;
  let applyRecordFailed = false;
  let journalHandoverFailed = false;
  if (next.selectedClients.includes("codex") && (!routeIntent || existsSync(getCodexHome()))) {
    const beforeCodexWrite = () => {
      beforeClientWrite();
      if (routeIntent && !connectedRouteSelectedClients(routeIntent, next.selectedClients).includes("codex")) {
        throw new Error("Codex route intent changed; retry sync");
      }
    };
    let config = loadConfig();
    // #6957: a link Child applies the Home's OpenCodex-owned Codex settings with the catalog.
    if (isLinkConnection(next)) {
      homeSettings = await resolveHomeCodexSettings(next, initial.token.token, { ...deps.linkHome, withWriteGuard: withClientWrite });
      if (homeSettings.source !== "local") config = overlayHomeCodexSettings(config, homeSettings.document.settings);
      // About to write different settings: until their record commits, report no applied digest
      // rather than the previous one (OCX-6). A failed injection then reads "unknown", never a
      // digest of values Codex no longer has or never got.
      if (homeSettings.source === "home" && next.link) {
        const { linkId } = next.link, { document } = homeSettings;
        withClientWrite(() => withdrawChangingHomeCodexSettingsRecord(linkId, document));
      }
    }
    // Off persisted false. Reconcile the effective Home intent before the injector rereads
    // that durable gate, retaining local opt-outs and the owner/runtime/token commit fences.
    if (routeIntent) {
      const { persistNativeRouteIntent } = await import("./route-intent-apply");
      withClientLifecycleSync(() => persistNativeRouteIntent("codex", true, beforeCodexWrite, config, true), deps.lifecycleLockDeps);
    }
    const result = await injectCodexConfig(config.port, { ...config, syncResumeHistory: false }, {
      ...(options.explicitConnect ? { explicitConnect: true } : {}),
      routingTarget: routingTarget(next.serverUrl, isLinkConnection(next) ? config.port : undefined, config), catalogPath: DEFAULT_CATALOG_PATH,
      journalOwner: { kind: "client", apiKeyId: next.apiKeyId }, beforeClientWrite: beforeCodexWrite,
    });
    if (!result.success || result.status === "skipped") throw new Error(result.message);
    injected = result.configApplied !== false;
    // An external provider can preserve config.toml without applying even the same Home digest.
    // Withdraw any previous receipt under the current connection fence before reporting parity.
    if (!injected && next.link) withClientWrite(clearHomeCodexSettingsRecord);
    if (injected) {
      // A committed connection re-injected: own the journal too (retries a takeover connect missed),
      // under the same connection guard as the injection, so a stale sync claims nothing.
      try {
        const adoption = adoptJournalForClient(next.apiKeyId, beforeCodexWrite);
        // No journal or another client's means the routing is not this connection's to keep.
        if (journalHandoverIncomplete(adoption)) journalHandoverFailed = true;
      } catch { journalHandoverFailed = true; }
    }
    if (injected && homeSettings && next.link) {
      const linkId = next.link.linkId;
      const settings = homeSettings;
      try {
        appliedRecord = withClientLifecycleSync(() => withClientWrite(() =>
          recordHomeCodexSettings(linkId, settings, deps.now) ?? readHomeCodexSettingsRecord(linkId) ?? undefined), deps.lifecycleLockDeps);
      } catch (error) {
        // An ownership change is not a disk problem: report it as itself.
        if (error instanceof ClientSyncRuntimeError || (error instanceof Error && (error.message === "client_token_changed" || error.message === "client_connection_changed"))) throw error;
        // The injection committed, so the cache refresh below still runs; the caller reports this.
        try { withClientWrite(clearHomeCodexSettingsRecord); } catch { /* status already reads no recorded apply or reports the write */ }
        applyRecordFailed = true;
      }
    }
  }
  const routeReceipt = await applyConnectedRouteIntent(next, initial.token.token, routeIntent,
    { beforeWrite: beforeClientWrite, codexApplied: injected, lifecycleLockDeps: deps.lifecycleLockDeps,
      overwriteConflict: options.overwriteConflict, overwriteClient: options.overwriteClient }, deps.linkHome);
  const cacheSynced = withClientLifecycleSync(() => {
    // Acquire K before the guarded C commit; never acquire K from inside C.
    const owningHome = getCodexHome();
    const result = withCatalogWriteSerialization(owningHome, permit => withClientWrite(() =>
      invalidateCodexModelsCacheWithPermit(permit, owningHome, { allowWhenDesiredDisabled: true, automatic: !options.explicitConnect })),
    { intent: "cache", writer: "cache-invalidate" });
    return result.kind === "completed" && result.value;
  }, deps.lifecycleLockDeps);
  return {
    catalogWritten: downloaded !== undefined, cacheSynced, injected, stale: stale || routeReceipt?.catalogPending === true || routeIntent?.stale === true,
    ...(adjustment ? { catalogAdjustment: adjustment } : {}),
    ...(homeSettings ? { homeSettings } : {}),
    ...(appliedRecord ? { appliedRecord } : {}),
    ...(applyRecordFailed ? { applyRecordFailed } : {}),
    ...(routeReceipt ? { routeIntent: routeReceipt } : {}),
    ...(journalHandoverFailed ? { journalHandoverFailed: true as const } : {}),
    connection: next,
  };
}
