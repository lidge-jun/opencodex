import { fetchApiSessionValidation, fetchDesktopSession, isUnsentWrite } from "./api";
import { discardResponseBody, withFetchDeadline } from "./bounded-fetch";
import { PairingError } from "./connect-pairing-transport";
export type CertificateState = "missing" | "invalid" | "expired" | "renewal-required" | "prepared" | "trusted" | "unknown";
export interface CompatibilityCertificate {
  supported: boolean; state: CertificateState; fingerprint?: string; expiresAt?: number; renewalDue: boolean; busy: string | null; mutationAuthorized?: boolean;
}
export interface CompatibilityRuntime {
  supported: boolean; phase: "off" | "starting" | "running" | "stopping" | "cleanup-required"; running: boolean;
  contextFailure?: "build_unverified" | "native_routing_unverified" | null;
  buildAssessment?: CompatibilityBuildAssessment | null;
  usage?: { mode: "observe" | "apply" | "routed"; phase: string; outputs: number; appCacheConfirmed: false;
    observation?: { jsonSnapshots: number; streamSnapshots: number; validatedActiveStreams: number; lastSnapshotAt: number | null;
      sourceProcessVerified: false; composerRecoveryVerified: false } };
}
export interface CompatibilityBuildAssessment { assessedVersion: string; observedVersion: string | null; verified: boolean; completedAt: number }
export interface CompatibilitySnapshot { certificate: CompatibilityCertificate; runtime: CompatibilityRuntime }
export interface CompatibilityStartupSettings { startOnProxyStart: boolean; routedProviderUnlock: boolean; revision: string }
export type CompatibilityAction =
  | { target: "certificate"; action: "prepare" | "trust" | "remove-trust" | "renew"; fingerprint?: string }
  | { target: "runtime"; action: "start" | "stop" | "observe" | "apply" | "routed" | "launch" };
const ROOT = "/api/codex/desktop-compatibility/";
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
export class CompatibilityApiError extends Error {
  readonly code: string;
  /** The dashboard refused the action before sending any part of it, so nothing changed and nothing needs a readback. */
  readonly unsent: boolean;
  constructor(code: string, unsent = false) { super(code); this.code = code; this.unsent = unsent; }
}
/**
 * Setup stopped after the startup preferences were saved. They stay saved and apply at the next proxy
 * start, so they are reported apart from the status read once afterwards (null if it was unreadable).
 */
export class CompatibilitySetupError extends CompatibilityApiError {
  readonly settings: CompatibilityStartupSettings; readonly status: CompatibilitySnapshot | null;
  constructor(code: string, settings: CompatibilityStartupSettings, status: CompatibilitySnapshot | null) {
    super(code); this.settings = settings; this.status = status;
  }
}
async function reply(response: Response): Promise<Record<string, unknown>> {
  if (response.status === 401) { await response.body?.cancel(); throw new CompatibilityApiError("desktop_authorization_required"); }
  let value: unknown; try { value = await response.json(); } catch { throw new CompatibilityApiError("invalid_response"); }
  if (!object(value)) throw new CompatibilityApiError("invalid_response");
  if (!response.ok || value.ok !== true) {
    const unsent = isUnsentWrite(response);
    const candidate = (unsent ? value.code : undefined) ?? value.error ?? (object(value.activation) ? value.activation.reason : undefined)
      ?? (object(value.launch) ? value.launch.reason : undefined);
    throw new CompatibilityApiError(typeof candidate === "string" && /^[a-z][a-z_-]{0,79}$/.test(candidate) ? candidate : "operation_unconfirmed", unsent);
  }
  return value;
}
function parseStartupSettings(value: unknown): CompatibilityStartupSettings {
  if (!object(value) || typeof value.startOnProxyStart !== "boolean" || typeof value.revision !== "string" || !/^[a-f0-9]{64}$/.test(value.revision)
    || (value.routedProviderUnlock !== undefined && typeof value.routedProviderUnlock !== "boolean")) throw new CompatibilityApiError("invalid_startup_settings");
  return { startOnProxyStart: value.startOnProxyStart, routedProviderUnlock: value.routedProviderUnlock === true, revision: value.revision };
}
export async function readCompatibilityStartupSettings(apiBase: string, signal: AbortSignal): Promise<CompatibilityStartupSettings> {
  return parseStartupSettings((await reply(await fetch(apiBase + ROOT + "settings", { signal }))).settings);
}
export async function saveCompatibilityStartupSettings(apiBase: string, current: CompatibilityStartupSettings, enabled: boolean, signal: AbortSignal, routedProviderUnlock?: boolean): Promise<CompatibilityStartupSettings> {
  return parseStartupSettings((await reply(await fetchDesktopSession(apiBase + ROOT + "settings", { method: "POST", signal,
    headers: { "content-type": "application/json" }, body: JSON.stringify({ startOnProxyStart: enabled, revision: current.revision, confirmed: true,
      ...(routedProviderUnlock === undefined ? {} : { routedProviderUnlock }) }) }))).settings);
}
export function parseCompatibilityCertificate(value: unknown): CompatibilityCertificate {
  if (!object(value) || typeof value.supported !== "boolean" || typeof value.state !== "string" || !["missing", "invalid", "expired", "renewal-required", "prepared", "trusted", "unknown"].includes(value.state)
    || !(value.busy === null || typeof value.busy === "string" && ["prepare", "trust", "remove-trust", "renew"].includes(value.busy))) throw new CompatibilityApiError("invalid_certificate_status");
  if (value.fingerprint !== undefined && (typeof value.fingerprint !== "string" || !/^[A-F0-9]{64}$/.test(value.fingerprint))) throw new CompatibilityApiError("invalid_certificate_status");
  if (value.expiresAt !== undefined && (typeof value.expiresAt !== "number" || !Number.isFinite(value.expiresAt) || Math.abs(value.expiresAt) > 8.64e15)) throw new CompatibilityApiError("invalid_certificate_status");
  return { supported: value.supported, state: value.state as CertificateState, busy: value.busy,
    ...(typeof value.mutationAuthorized === "boolean" ? { mutationAuthorized: value.mutationAuthorized } : {}),
    ...(value.fingerprint === undefined ? {} : { fingerprint: value.fingerprint as string }),
    ...(value.expiresAt === undefined ? {} : { expiresAt: value.expiresAt as number }), renewalDue: value.renewalDue === true };
}
export function parseCompatibilityRuntime(value: unknown): CompatibilityRuntime {
  if (!object(value) || typeof value.supported !== "boolean" || typeof value.running !== "boolean"
    || typeof value.phase !== "string" || !["off", "starting", "running", "stopping", "cleanup-required"].includes(value.phase)
    || value.phase === "running" && !value.running || (value.phase === "off" || value.phase === "starting") && value.running) throw new CompatibilityApiError("invalid_runtime_status");
  const runtime: CompatibilityRuntime = { supported: value.supported, running: value.running, phase: value.phase as CompatibilityRuntime["phase"] };
  if (value.contextFailure !== undefined) {
    if (value.contextFailure !== null && value.contextFailure !== "build_unverified" && value.contextFailure !== "native_routing_unverified") throw new CompatibilityApiError("invalid_runtime_status");
    runtime.contextFailure = value.contextFailure;
  }
  if (value.buildAssessment !== undefined) {
    if (value.buildAssessment === null) runtime.buildAssessment = null;
    else {
      const assessment = value.buildAssessment;
      const version = (candidate: unknown) => typeof candidate === "string" && /^\d{1,5}(\.\d{1,5}){3}$/.test(candidate);
      if (!object(assessment) || !version(assessment.assessedVersion)
        || !(assessment.observedVersion === null || version(assessment.observedVersion))
        || typeof assessment.verified !== "boolean"
        || !Number.isSafeInteger(assessment.completedAt) || Number(assessment.completedAt) < 0 || Number(assessment.completedAt) > 8.64e15
        || assessment.verified === true && assessment.observedVersion === null) throw new CompatibilityApiError("invalid_runtime_status");
      runtime.buildAssessment = { assessedVersion: assessment.assessedVersion as string,
        observedVersion: assessment.observedVersion === null ? null : assessment.observedVersion as string,
        verified: assessment.verified as boolean, completedAt: assessment.completedAt as number };
    }
  }
  if (value.usage !== undefined) {
    if (!object(value.usage) || typeof value.usage.mode !== "string" || !["observe", "apply", "routed"].includes(value.usage.mode) || typeof value.usage.phase !== "string"
      || !/^[a-z-]{1,80}$/.test(value.usage.phase) || !Number.isSafeInteger(value.usage.outputs) || Number(value.usage.outputs) < 0
      || value.usage.appCacheConfirmed !== false) throw new CompatibilityApiError("invalid_runtime_status");
    runtime.usage = { mode: value.usage.mode as "observe" | "apply" | "routed", phase: value.usage.phase, outputs: value.usage.outputs as number, appCacheConfirmed: false };
    if (value.usage.observation !== undefined) {
      const observed = value.usage.observation;
      if (!object(observed) || ![observed.jsonSnapshots, observed.streamSnapshots, observed.validatedActiveStreams].every(n => Number.isSafeInteger(n) && Number(n) >= 0)
        || !(observed.lastSnapshotAt === null || typeof observed.lastSnapshotAt === "number" && Number.isSafeInteger(observed.lastSnapshotAt) && observed.lastSnapshotAt >= 0 && observed.lastSnapshotAt <= 8.64e15)
        || observed.sourceProcessVerified !== false || observed.composerRecoveryVerified !== false) throw new CompatibilityApiError("invalid_runtime_status");
      runtime.usage.observation = { jsonSnapshots: observed.jsonSnapshots as number, streamSnapshots: observed.streamSnapshots as number,
        validatedActiveStreams: observed.validatedActiveStreams as number, lastSnapshotAt: observed.lastSnapshotAt as number | null,
        sourceProcessVerified: false, composerRecoveryVerified: false };
    }
  }
  return runtime;
}
export async function readCompatibilityRuntime(apiBase: string, signal: AbortSignal): Promise<CompatibilityRuntime> {
  return parseCompatibilityRuntime((await reply(await fetch(apiBase + ROOT + "runtime", { signal }))).runtime);
}
export async function readCompatibilityCertificate(apiBase: string, signal: AbortSignal): Promise<CompatibilityCertificate> {
  return parseCompatibilityCertificate((await reply(await fetch(apiBase + ROOT + "certificate", { signal }))).certificate);
}
/** Read the candidate session's authority without automatic renewal or a mutation. */
export async function validateCompatibilityPairing(apiBase: string, signal: AbortSignal): Promise<void> {
  try {
    await withFetchDeadline(10000, signal, async deadline => {
      const response = await fetchApiSessionValidation("machine", apiBase + ROOT + "certificate", { signal: deadline });
      if (response.status === 401 || response.status === 403) { discardResponseBody(response); throw new PairingError("refused"); }
      const certificate = parseCompatibilityCertificate((await reply(response)).certificate);
      deadline.throwIfAborted();
      if (certificate.mutationAuthorized !== true) throw new PairingError("refused");
    });
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof PairingError) throw error;
    throw new PairingError(error instanceof CompatibilityApiError ? "invalid-response" : "unreachable");
  }
}
export async function readCompatibilitySnapshot(apiBase: string, signal: AbortSignal): Promise<CompatibilitySnapshot> {
  const [certificate, runtime] = await Promise.all([
    readCompatibilityCertificate(apiBase, signal),
    readCompatibilityRuntime(apiBase, signal),
  ]);
  return { certificate, runtime };
}
/** Exactly one POST. Network ambiguity is resolved by a later status read, never automatic replay. */
export async function runCompatibilityAction(apiBase: string, action: CompatibilityAction, signal: AbortSignal): Promise<void> {
  if (action.target === "certificate" && action.action !== "prepare" && (!action.fingerprint || !/^[A-F0-9]{64}$/.test(action.fingerprint))) throw new CompatibilityApiError("certificate_fingerprint_required");
  const routed = action.target === "runtime" && action.action === "routed";
  await reply(await fetchDesktopSession(apiBase + ROOT + action.target, { method: "POST", signal, headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: routed ? "apply" : action.action, confirmed: true,
      ...(action.target === "certificate" && action.action !== "prepare" ? { fingerprint: action.fingerprint } : {}),
      ...(action.target === "runtime" && (action.action === "apply" || routed) ? { accountWideConsent: true } : {}),
      ...(routed ? { scope: "routed-provider-capacity" } : {}) }),
  }));
}

/** An earlier step was sent, so refusing this one does not prove that the action changed nothing. */
async function laterStep<T>(step: Promise<T>): Promise<T> {
  try { return await step; } catch (cause) {
    throw cause instanceof CompatibilityApiError && cause.unsent ? new CompatibilityApiError(cause.code) : cause;
  }
}

/** Puts the runtime in the routed policy (or back to observation) when it is running in the other mode. */
export async function syncRoutedRuntime(apiBase: string, routed: boolean, signal: AbortSignal): Promise<CompatibilityRuntime> {
  const runtime = await readCompatibilityRuntime(apiBase, signal);
  if (runtime.phase !== "running") return runtime;
  const mode = runtime.usage?.mode;
  // Activation is accepted only from observation, so a running 3-minute trial is ended first.
  if (routed && mode !== "routed") {
    if (mode === "apply") await runCompatibilityAction(apiBase, { target: "runtime", action: "observe" }, signal);
    const activation = runCompatibilityAction(apiBase, { target: "runtime", action: "routed" }, signal);
    await (mode === "apply" ? laterStep(activation) : activation);
  } else if (!routed && mode === "routed") await runCompatibilityAction(apiBase, { target: "runtime", action: "observe" }, signal);
  else return runtime;
  return readCompatibilityRuntime(apiBase, signal);
}

/**
 * One confirmed click for the whole Windows setup: certificate, trust, observation, both startup
 * preferences and the routed policy. Each step is the same single POST its own button sends, skipped
 * when status shows it is already done, so a partial failure can be resumed after a status refresh.
 * An existing prepared certificate is trusted only when it still has the fingerprint the user
 * confirmed; one prepared by this run binds the fingerprint read right after preparation.
 * A failure after the settings step throws CompatibilitySetupError with the saved preferences and
 * the certificate and runtime status read afterwards (GETs only); no POST is repeated.
 */
export async function runCompatibilitySetup(apiBase: string, signal: AbortSignal, confirmedFingerprint?: string): Promise<CompatibilityStartupSettings> {
  let certificate = await readCompatibilityCertificate(apiBase, signal);
  let expected = confirmedFingerprint;
  let sent = false;
  const step = async <T,>(work: Promise<T>): Promise<T> => {
    const result = await (sent ? laterStep(work) : work);
    sent = true;
    return result;
  };
  if (certificate.state === "missing") {
    await step(runCompatibilityAction(apiBase, { target: "certificate", action: "prepare" }, signal));
    certificate = await readCompatibilityCertificate(apiBase, signal);
    expected = certificate.fingerprint;
  }
  if (certificate.state === "prepared") {
    if (!expected || certificate.fingerprint !== expected) throw new CompatibilityApiError("certificate_changed");
    await step(runCompatibilityAction(apiBase, { target: "certificate", action: "trust", fingerprint: expected }, signal));
  }
  const runtime = await readCompatibilityRuntime(apiBase, signal);
  if (runtime.phase === "running" && runtime.contextFailure) throw new CompatibilityApiError(runtime.contextFailure);
  if (runtime.phase === "off") await step(runCompatibilityAction(apiBase, { target: "runtime", action: "start" }, signal));
  let settings = await readCompatibilityStartupSettings(apiBase, signal);
  if (!settings.startOnProxyStart || !settings.routedProviderUnlock) settings = await step(saveCompatibilityStartupSettings(apiBase, settings, true, signal, true));
  let code: string | null;
  try {
    const final = await syncRoutedRuntime(apiBase, true, signal);
    code = final.contextFailure ?? (final.phase !== "running" || final.usage?.mode !== "routed" ? "setup_incomplete" : null);
  } catch (cause) {
    if (!sent && cause instanceof CompatibilityApiError && cause.unsent) throw cause;
    code = cause instanceof CompatibilityApiError ? cause.code : "connection_unconfirmed";
  }
  // A rejected or unconfirmed activation leaves the runtime in whatever mode it reached: read it, never replay.
  if (code) throw new CompatibilitySetupError(code, settings, await readCompatibilitySnapshot(apiBase, signal).catch(() => null));
  return settings;
}

export interface DesktopAuthorization { supported: boolean; authorized: boolean; rememberedSession?: boolean }
export async function readDesktopAuthorization(apiBase: string, signal: AbortSignal): Promise<DesktopAuthorization> {
  const value = await reply(await fetchDesktopSession(apiBase + ROOT + "authorization", { signal, cache: "no-store" }));
  if (typeof value.authorized !== "boolean" || typeof value.supported !== "boolean") throw new CompatibilityApiError("invalid_response");
  return { supported: value.supported, authorized: value.authorized, rememberedSession: value.rememberedSession === true };
}
/** Consumes a fresh code once, then checks Desktop scope; it never repeats the user's old action. */
export async function authorizeDesktop(apiBase: string, grant: string, signal: AbortSignal): Promise<DesktopAuthorization> {
  if (!/^ocx_pair_[A-Za-z0-9_-]{43}$/.test(grant)) throw new CompatibilityApiError("invalid_request");
  await reply(await fetchDesktopSession(apiBase + ROOT + "authorization", { method: "POST", signal,
    headers: { "content-type": "application/json" }, body: JSON.stringify({ grant }) }));
  const actual = await readDesktopAuthorization(apiBase, signal);
  if (!actual.authorized) throw new CompatibilityApiError("desktop_authorization_required");
  return actual;
}
