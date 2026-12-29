/**
 * Antigravity CLI over the Agent Client Protocol (`agy acp`): one ACP session per turn (plan 080).
 *
 * The official binary owns its own sign-in; this adapter never reads, stores or forwards a Google
 * credential. The turn's account comes from ./pool.ts, and a quota refusal before any output moves the
 * turn to another signed-in account (./failover.ts). Gemini and Claude models only. An operator can
 * restrict it to local, interactive turns (see ./policy.ts). runTurn-only: a JSON-RPC session over a child process has no
 * fetch-shaped request, so buildRequest is an identity placeholder and parseStream is disabled.
 *
 * Boundary: the CLI starts in request-review, where every command and any file access outside the
 * workspace (an empty private directory) asks for permission, and this client refuses every ask.
 * `--sandbox` is passed as additional hardening of the agent's terminal commands; Google documents
 * that it has no effect where the sandbox is unavailable, so it is not promised. Allow rules the user
 * set in their own agy settings still apply.
 *
 * Errors carry fixed text only: the child's stderr is drained and only matched against fixed harness
 * failure patterns (./stderr.ts, nothing retained), and child-authored error messages, permission
 * titles and frames never reach a client or a log. Debug diagnostics carry fixed codes, fixed mode labels and numbers.
 */
import { debugProviderDiagnostic } from "../../lib/debug";
import { killTrackedAgyProcesses, trackAgyChild } from "./shutdown";
import { createHarnessFailureScanner, type AgyStderrFailureAction } from "./stderr";
import {
  clearRetiredSessionsForTests, isAgySessionRetired, retireAgySession, type AgyRecoveryPlan,
} from "./recovery";
import {
  AGY_IDLE_RESUME_CLARIFICATION, clearIdleReclaimedSessionsForTests,
  idleReclaimedAgySessions, isFalseServerRestartNotice,
} from "./idle-resume";
import { createHash } from "node:crypto";
import { didRunOptionalShutdownHooks, registerAsyncOptionalShutdownHook } from "../../lib/optional-shutdown-hooks";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { requiresToolCall, type AdapterEvent, type OcxParsedRequest, type OcxProviderConfig, type OcxUsage } from "../../types";
import type { IncomingMeta, ProviderAdapter } from "../base";
import { getConfigDir } from "../../config/paths";
import { SendBudgetExhaustedError } from "../../lib/upstream-retry";
import { agyAcpNetworkEnv, agyAcpProbeEnv, InvalidProviderEgressError } from "./env";
import {
  ACP_AUTH_REQUIRED, MAX_ACP_LINE_BYTES, MAX_ACP_TOTAL_BYTES, acpSystemText, acpTerminal, acpUpdateToEvents,
  acpPromptBlocks, UnsupportedAcpMedia, classifyFrame, detectAcpSystemPromptMode, initializeFrame, mapAcpUsage, methodNotFoundFrame, permissionCancelledFrame,
  sessionCancelFrame, sessionNewFrame, sessionPromptFrame, sessionResumeFrame, setConfigOptionFrame, type AcpFailureCode, type JsonRpcId,
} from "./acp";
import { mapAcpUsageUpdate, type AcpPromptStats } from "./acp";
import {
  currentSelection, effortLabels, findSelector, matchValue, parseConfigOptions, proveModel,
  type AcpConfigOption, type AcpSelectValue,
} from "./options";
import { AGY_ACP_MIN_VERSION, AGY_INSTALL_HINT, MAX_AGY_VERSION_OUTPUT_LENGTH, probeAgyVersion, readAgyExecutable, resolveAgyBinary, type AgyExecutable, type AgyVersionProbe } from "./binary";
import { AgyAcpCleanupError, AgyAcpTreeCleanupError, agySpawnCreatedNoProcess, createTurnWorkspace, defaultAgyAcpSpawn, reapProcessTree, type AgyAcpChild, type AgyAcpSpawn, type TurnWorkspace } from "./process";
import type { AttemptRecoveryKind } from "../../usage/telemetry-contract";
import { linuxDescendantObserver, type descendantReaper } from "./descendants";
import { agyLiveTimeout, toolContinuation } from "./tool-wait";
import { retryAgyPrompt, retryablePromptError, rememberQuotaReset, runAcrossAccounts, type PoolRefusal } from "./failover";
import {
  agyPoolAuthority, agyPoolLogin, chooseAgyAccount, noteAgyAccountServed, noteAgyQuotaRefusal, noteAgySignedOut, poolProvider, type AgyPoolContext,
} from "./pool";
import { launchForProfile, selectionRevision } from "./profiles";
import { AcpTurnOutput } from "./output-redaction";
import { AcpInvalidArgumentGate } from "./error-envelope";
import { AGY_ACP_QUOTA_EXHAUSTED_CODE, AGY_ACP_QUOTA_EXHAUSTED_MESSAGE, AcpQuotaBannerGate } from "./quota-banner";
import { AGY_FORCED_TOOL_CHOICE_MESSAGE, AgyToolCatalogError, stageClientTools } from "./client-tools";
import { createAcpImageWorkBudget, fitAcpImages, type AcpImageWorkBudget } from "./images";
import { agyAcpPolicyRefusal } from "./policy";
import { clientTranscriptTokens, floorTranscriptUsage } from "./transcript-usage";

/** Identity only: the transport is stdio. Never fetched. */
export const AGY_ACP_IDENTITY_URL = "https://antigravity.google/docs/cli/acp";
export const AGY_ACP_ARGS = ["acp", "--sandbox"] as const;

/** Model turns only capture client tools: agy's own file, command and subagent tools stay off in every session. */
const RESTRICT_LOCAL_BUILTINS = true;
const TURN_TIMEOUT_MS = 10 * 60 * 1000;
const VERSION_TIMEOUT_MS = 10_000;
const KILL_GRACE_MS = 2_000;
export const AGY_ACP_CANCEL_GRACE_MS = 1_500;
const REAP_TIMEOUT_MS = 5_000;

type ErrorEvent = Extract<AdapterEvent, { type: "error" }>;

const ACCOUNT_HINT = "Check the selected account with ocx account agy list and use agy 1.5.18+ for named accounts.";
const LOGIN_MESSAGE = "Antigravity CLI is not signed in. Run `agy acp --login` (or `agy`) and sign in.";
const FAILURE_MESSAGES: Record<Exclude<AcpFailureCode, "agy_login_required">, string> = {
  agy_acp_harness_failed: "The Antigravity CLI harness failed during the turn.",
  agy_acp_turn_limit: "The Antigravity CLI stopped at its turn request limit before finishing the answer.",
  agy_acp_cancelled: "The Antigravity CLI cancelled the turn (for example after a refused permission request).",
  agy_acp_protocol: "The Antigravity CLI ended the turn without a valid ACP answer.",
  agy_acp_model_unproven: "The Antigravity CLI did not confirm the selected model, so the turn was not sent.",
  agy_acp_model_switched: "The Antigravity CLI switched away from the selected model during the turn; the turn was cancelled.",
  agy_acp_unsupported_selection: "The Antigravity CLI did not advertise a single model selector, so a supported model cannot be selected.",
  agy_acp_unavailable: "The Antigravity CLI could not be started.",
};

function failure(code: AcpFailureCode, detail?: string): ErrorEvent {
  debugProviderDiagnostic("agy-acp", "failure", { code });
  if (code === "agy_login_required") return { type: "error", status: 401, errorType: "authentication_error", code, message: LOGIN_MESSAGE };
  const status = code === "agy_acp_unavailable" ? 503 : 502;
  const message = detail ? `${FAILURE_MESSAGES[code]} (${detail})` : FAILURE_MESSAGES[code];
  return { type: "error", status, errorType: status === 503 ? "api_error" : "upstream_error", code, message };
}

function emitVersionFailure(version: Exclude<AgyVersionProbe, { ok: true }>, emit: (event: AdapterEvent) => void): void {
  emit(failure("agy_acp_unavailable", version.reason === "too_old"
    ? `Antigravity CLI ${AGY_ACP_MIN_VERSION.join(".")} or newer is required for ACP; found ${version.version}`
    : "the Antigravity CLI version could not be read"));
}

function invalidRequest(code: "agy_acp_model_not_gemini" | "agy_acp_effort_not_offered" | "agy_acp_tool_catalog" | "agy_acp_invalid_proxy" | "unsupported_input_modality" | "agy_acp_model_not_offered" | "agy_acp_upstream_invalid_argument", message: string): ErrorEvent {
  debugProviderDiagnostic("agy-acp", "failure", { code });
  return { type: "error", status: 400, errorType: "invalid_request_error", code, message };
}

function quotaExhausted(resetAt?: string): ErrorEvent {
  debugProviderDiagnostic("agy-acp", "failure", { code: AGY_ACP_QUOTA_EXHAUSTED_CODE });
  return rememberQuotaReset({
    type: "error",
    status: 429,
    errorType: "rate_limit_error",
    code: AGY_ACP_QUOTA_EXHAUSTED_CODE,
    message: resetAt
      ? `${AGY_ACP_QUOTA_EXHAUSTED_MESSAGE} (resets at ${resetAt})`
      : AGY_ACP_QUOTA_EXHAUSTED_MESSAGE,
  }, resetAt);
}

/** Prompts sent for one request, across accounts. An account refused before its prompt adds none. */
interface PromptCount { count: number }

/** Fixed at account choice, including across transient retries on this login. */
interface AccountAttempt {
  account: string;
  toolOwner: { authority: string; login?: string; selection: string };
  sameLogin: () => boolean;
}

function changedLogin(): ErrorEvent {
  return { ...failure("agy_acp_unavailable", "the selected login changed before dispatch"), retryable: false };
}

/** No account can take the turn, and none was tried. */
function poolUnavailable(refusal: PoolRefusal): ErrorEvent {
  if (refusal.reason === "exhausted") {
    const event = quotaExhausted();
    const next = refusal.retryAt === undefined ? "" : ` The next one is retried after ${new Date(refusal.retryAt).toISOString()}.`;
    return { ...event, message: `Every signed-in Antigravity account is out of quota for this model.${next}` };
  }
  return refusal.reason === "not_eligible"
    ? failure("agy_acp_unavailable", "no signed-in account is eligible for Antigravity")
    : failure("agy_login_required");
}

export interface AgyAcpDeps {
  spawn?: AgyAcpSpawn;
  resolveBinary?: () => string | undefined;
  probeVersion?: (binary: string, signal?: AbortSignal) => Promise<AgyVersionProbe>;
  createWorkspace?: () => Promise<TurnWorkspace>;
  fitImages?: typeof fitAcpImages;
  clientVersion?: string;
  turnTimeoutMs?: number;
  reap?: (child: AgyAcpChild) => Promise<void>;
  /** Where the turn's accounts and their usage come from. */
  pool?: Omit<AgyPoolContext, "provider">;
}

/** Run `agy --version` with no shell, a scoped env, a private cwd, bounded output and a timeout. */
async function runVersion(
  binary: string,
  makeWorkspace: () => Promise<TurnWorkspace>,
  spawnChild: AgyAcpSpawn,
  cleanup: (workspace: TurnWorkspace, child?: AgyAcpChild) => Promise<void>,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const executable = readAgyExecutable(binary);
  if (!executable) return undefined;
  let workspace: TurnWorkspace | undefined;
  let child: AgyAcpChild | undefined;
  let spawnFailed = false;
  let version: string | undefined;
  try {
    workspace = await makeWorkspace();
    if (signal?.aborted || readAgyExecutable(binary)?.identity !== executable.identity) throw new Error("Version probe cancelled before spawn");
    const probe = spawnChild(executable.path, ["--version"], { cwd: workspace.dir, env: agyAcpProbeEnv(workspace) });
    child = probe;
    let out: string | undefined = "";
    const exitCode = await new Promise<number | null | undefined>(resolve => {
      const finish = (code?: number | null): void => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(code);
      };
      const onAbort = (): void => finish();
      const timer = setTimeout(onAbort, VERSION_TIMEOUT_MS);
      probe.on("error", (error: NodeJS.ErrnoException) => {
        spawnFailed = agySpawnCreatedNoProcess(probe, error);
        finish();
      });
      probe.once("close", finish);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) return onAbort();
      const { stdin, stdout, stderr } = probe;
      if (!stdin || !stdout || !stderr) {
        out = undefined;
        return; // Wait for the deferred spawn error or closure.
      }
      stdout.setEncoding("utf8");
      stdout.on("data", (chunk: string) => {
        if (out !== undefined) out = out.length + chunk.length <= MAX_AGY_VERSION_OUTPUT_LENGTH ? out + chunk : undefined;
      });
      stderr.on("data", () => {});
      stdin.on("error", () => {});
      stdin.end();
    });
    if (exitCode === 0 && !signal?.aborted) version = out;
  } catch { /* probe failed */ }
  if (workspace) {
    try { await cleanup(workspace, spawnFailed ? undefined : child); } catch (error) {
      if (!(error instanceof AgyAcpCleanupError)) throw error;
      // A natural Windows exit can supply a valid version even though taskkill can no
      // longer confirm its tree. The reaper warns and the workspace stays in place.
      if (!(error instanceof AgyAcpTreeCleanupError) || error.platform !== "win32") return undefined;
    } finally {
      child?.stdout?.destroy();
      child?.stderr?.destroy();
    }
  }
  return signal?.aborted ? undefined : version;
}

function wireModelId(modelId: string): string {
  return modelId.includes("/") ? modelId.slice(modelId.lastIndexOf("/") + 1) : modelId;
}

// shortcut: kept sessions live in process memory only; an OpenCodex restart drops them and the next turn replays in full.
const RESUME_TTL_MS = 30 * 60 * 1000;
const CANCEL_SETTLE_MS = 3_000;
const MAX_KEPT_SESSIONS = 64;
const MAX_LIVE = 8;
type LiveAgy = {
  child: AgyAcpChild;
  nextId: number;
  configOptions: unknown;
  allowsImage: boolean;
  toolsKey: string;
  executableIdentity: string;
  profileKey: string;
  /** Tool call ids of earlier turns: late frames for them must never be captured again. */
  seen: Set<string>;
  timer?: ReturnType<typeof setTimeout>;
  /** Stop draining and hand over any partial stdout line; undefined when the process is gone. */
  stderrState: StderrState;
  claim(): string | undefined;
  release(): Promise<void>;
};
type StderrState = { onFailure: (action: AgyStderrFailureAction) => void; failed: boolean };
type KeptSession = {
  lifetime: AbortSignal;
  sessionId: string;
  workspace: TurnWorkspace;
  model: string;
  systemKey: string;
  profileKey: string;
  prefixHash?: string;
  toolWait?: AccountAttempt["toolOwner"] & { ids: string[] };
  /** Label of the account that owns the session. */
  account: string;
  timer: ReturnType<typeof setTimeout>;
  live?: LiveAgy;
  reaping?: Promise<void>;
};
type ResumeFrom = { sessionId: string; profileKey: string; delta: OcxParsedRequest; live?: LiveAgy; liveTail?: string };
type CanonicalMessage = { role: string; text: string };
const keptSessions = new Map<string, KeptSession>();
const observedLifetimes = new WeakSet<AbortSignal>();
type ResumeOwner = NonNullable<OcxParsedRequest["_acpResumeOwner"]>;

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

const DEFAULT_SYSTEM_KEY = sha256("");
const DEFAULT_PROFILE_KEY = JSON.stringify([[], {}]);

function canonicalToolChoice(choice: OcxParsedRequest["options"]["toolChoice"]): unknown {
  if (!choice || typeof choice !== "object") return choice ?? null;
  const copy: Record<string, unknown> = { ...(choice as unknown as Record<string, unknown>) };
  if (Array.isArray(copy.allowedTools)) copy.allowedTools = [...copy.allowedTools].sort();
  if (Array.isArray(copy.qualifiedToolNames)) copy.qualifiedToolNames = [...copy.qualifiedToolNames].sort();
  return copy;
}

function toolsKeyOf(parsed: OcxParsedRequest): string {
  const tools = Array.isArray(parsed.context.tools)
    ? [...parsed.context.tools].sort((a, b) => {
        const aKey = a && typeof a === "object" && typeof a.name === "string" ? `${a.namespace ?? ""}\0${a.name}` : "";
        const bKey = b && typeof b === "object" && typeof b.name === "string" ? `${b.namespace ?? ""}\0${b.name}` : "";
        return aKey < bKey ? -1 : aKey > bKey ? 1 : 0;
      })
    : [];
  return sha256(JSON.stringify([tools, canonicalToolChoice(parsed.options.toolChoice)]));
}

function systemKeyOf(parsed: OcxParsedRequest): string {
  return sha256(acpSystemText(parsed));
}

function dropLive(entry: KeptSession, plannedIdleReclaim = false): Promise<void> {
  const live = entry.live;
  entry.live = undefined;
  if (!live) return entry.reaping ?? Promise.resolve();
  clearTimeout(live.timer);
  const canRecordIdleReclaim = plannedIdleReclaim
    && !live.stderrState.failed
    && live.child.exitCode === null
    && live.child.signalCode === null;
  if (canRecordIdleReclaim) {
    idleReclaimedAgySessions.record(entry.profileKey, entry.sessionId);
  } else {
    idleReclaimedAgySessions.remove(entry.profileKey, entry.sessionId);
  }
  const reaping = live.release();
  entry.reaping = reaping;
  // Avoid unhandled rejections while idle; callers still observe the rejection on `reaping`.
  reaping.catch(() => {
    idleReclaimedAgySessions.remove(entry.profileKey, entry.sessionId);
  });
  return reaping;
}

function retireKept(entry: KeptSession, removeWorkspace = true): void {
  clearTimeout(entry.timer);
  idleReclaimedAgySessions.remove(entry.profileKey, entry.sessionId);
  void dropLive(entry).then(
    () => { if (removeWorkspace) void entry.workspace.remove().catch(() => { /* best-effort workspace removal */ }); },
    () => { /* reaper retains workspace when cleanup fails */ },
  );
}

function extractMessageText(message: OcxParsedRequest["context"]["messages"][number] | undefined): string {
  if (!message) return "";
  if (message.role === "toolResult") {
    const output = typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "");
    return JSON.stringify([message.toolCallId, message.isError, output]);
  }
  if (typeof message.content === "string") return message.content;
  return message.content
    .map(part => {
      if (part.type === "text") return part.text;
      if (part.type === "thinking") return "";
      return `\u0000${part.type}:${sha256(JSON.stringify(part))}`;
    })
    .join("");
}

function canonicalMessages(messages: readonly OcxParsedRequest["context"]["messages"][number][]): CanonicalMessage[] {
  return messages.map(message => ({ role: message.role, text: extractMessageText(message) }));
}

function prefixHashOf(messages: readonly OcxParsedRequest["context"]["messages"][number][]): string {
  const stable = messages.map(message => message.role === "assistant" && typeof message.content !== "string"
    ? { ...message, content: message.content.map(part => part.type === "toolCall"
      ? { type: part.type, id: part.id, name: part.name, arguments: part.arguments }
      : part) }
    : message);
  return sha256(JSON.stringify(canonicalMessages(stable).map(entry => [entry.role, entry.text.trim()])));
}

function endTurnSessionKey(model: string, history: readonly CanonicalMessage[]): string | undefined {
  const last = history.at(-1);
  if (!last || last.role !== "assistant" || !last.text.trim()) return undefined;
  const digest = sha256(JSON.stringify([model, history.map(entry => [entry.role, entry.text.trim()])]));
  return `end_turn:${digest}`;
}

function keepSession(
  owner: ResumeOwner,
  continuation: string,
  sessionId: string,
  workspace: TurnWorkspace,
  model: string,
  systemKey: string,
  profileKey: string,
  live?: LiveAgy,
  prefixHash?: string,
  account = "default",
  toolWait?: KeptSession["toolWait"],
): void {
  if (owner.signal.aborted) {
    const released = live?.release() ?? Promise.resolve();
    void released.then(() => workspace.remove()).catch(() => { /* retain on failed cleanup */ });
    return;
  }
  if (!observedLifetimes.has(owner.signal)) {
    const lifetime = owner.signal;
    observedLifetimes.add(lifetime);
    lifetime.addEventListener("abort", () => {
      for (const [key, entry] of keptSessions) {
        if (entry.lifetime !== lifetime) continue;
        keptSessions.delete(key);
        retireKept(entry);
      }
    }, { once: true });
  }
  const key = JSON.stringify([owner.key, continuation]);
  const existing = keptSessions.get(key);
  if (existing) {
    keptSessions.delete(key);
    retireKept(existing, existing.workspace.dir !== workspace.dir);
  }
  while (keptSessions.size >= MAX_KEPT_SESSIONS) {
    const oldestKey = keptSessions.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = keptSessions.get(oldestKey);
    keptSessions.delete(oldestKey);
    if (oldest) retireKept(oldest);
  }
  const timer = setTimeout(() => {
    const entry = keptSessions.get(key);
    keptSessions.delete(key);
    if (entry) retireKept(entry);
    else void workspace.remove().catch(() => { /* best-effort workspace removal */ });
  }, RESUME_TTL_MS);
  timer.unref?.();
  const entry: KeptSession = { lifetime: owner.signal, sessionId, workspace, model, systemKey, profileKey, prefixHash, account, timer, toolWait };
  if (live) {
    const lives = [...keptSessions.values()].filter(other => other.live);
    for (let i = 0; i <= lives.length - MAX_LIVE; i++) void dropLive(lives[i]!, true);
    entry.live = live;
    live.timer = setTimeout(() => void dropLive(entry, true), agyLiveTimeout(prefixHash !== undefined));
    live.timer.unref?.();
  }
  keptSessions.set(key, entry);
  if (didRunOptionalShutdownHooks()) {
    keptSessions.delete(key);
    retireKept(entry);
    return;
  }
  // killTrackedAgyProcesses is the synchronous fallback when this cleanup is cut short.
  registerAsyncOptionalShutdownHook("agy-acp-sessions", async () => {
    const entries = [...keptSessions.values()];
    keptSessions.clear();
    await Promise.all(entries.map(async kept => {
      clearTimeout(kept.timer);
      await dropLive(kept);
      await kept.workspace.remove();
    }));
  }, killTrackedAgyProcesses);
}

/** Take a kept entry: its live process when still usable, else only the session for a cold resume. */
function claimKept(kept: KeptSession): { live?: LiveAgy; liveTail?: string; reaping?: Promise<void> } {
  clearTimeout(kept.timer);
  const live = kept.live;
  kept.live = undefined;
  if (!live) return kept.reaping ? { reaping: kept.reaping } : {};
  clearTimeout(live.timer);
  const liveTail = live.claim();
  if (liveTail === undefined) {
    const reaping = live.release();
    reaping.catch(() => { /* observed by runTurn */ });
    return { reaping };
  }
  return { live, liveTail };
}

/** Match only a still-owned tool turn, before consuming its one-shot session. */
function waitingForTools(parsed: OcxParsedRequest, model: string): KeptSession | undefined {
  const owner = parsed._acpResumeOwner;
  if (!owner || owner.signal.aborted) return;
  const messages = parsed.context.messages;
  const at = messages.findLastIndex(m => m.role === "assistant");
  const last = messages[at];
  if (last?.role !== "assistant" || typeof last.content === "string") return;
  for (const part of last.content) {
    if (part.type !== "toolCall") continue;
    const entry = keptSessions.get(JSON.stringify([owner.key, part.id])) ?? [...keptSessions.values()].find(
      kept => kept.toolWait?.ids.includes(part.id) && keptSessions.get(JSON.stringify([owner.key, kept.toolWait.ids[0]])) === kept,
    );
    if (entry?.toolWait && entry.model === model && entry.systemKey === systemKeyOf(parsed)
      && !isAgySessionRetired(entry.sessionId) && entry.prefixHash === prefixHashOf(messages.slice(0, at))) return entry;
  }
}

// An opaque default login can prefer the same account for a fresh request. Keep
// only bounded, expiring digests per admitted lifetime, never a resumable session.
let defaultRoutes = new WeakMap<AbortSignal, Map<string, number>>();

function routeDigest(owner: ResumeOwner, model: string, system: string, authority: string, selection: string, key: string, prefix?: string): string {
  return sha256(JSON.stringify([owner.key, model, system, authority, selection, key, prefix]));
}

function rememberDefaultRoute(
  parsed: OcxParsedRequest, model: string, system: string, selected: AccountAttempt["toolOwner"], text: string, call?: string,
): void {
  const owner = parsed._acpResumeOwner;
  if (!owner || owner.signal.aborted) return;
  const history = parsed.context.messages;
  const key = call ?? endTurnSessionKey(model, [...canonicalMessages(history), { role: "assistant", text }]);
  if (!key) return;
  const digest = routeDigest(owner, model, system, selected.authority, selected.selection, key, call ? prefixHashOf(history) : undefined);
  const entries = defaultRoutes.get(owner.signal) ?? new Map<string, number>();
  entries.delete(digest);
  if (entries.size >= MAX_KEPT_SESSIONS) entries.delete(entries.keys().next().value!);
  entries.set(digest, Date.now() + RESUME_TTL_MS);
  defaultRoutes.set(owner.signal, entries);
}

/** A routing preference goes through the selector's normal eligibility and cooldown checks. */
function conversationAccount(parsed: OcxParsedRequest, model: string, pool: AgyPoolContext, selection: string): string | undefined {
  const owner = parsed._acpResumeOwner;
  const messages = parsed.context.messages;
  const at = messages.findLastIndex(message => message.role === "assistant");
  const last = messages[at];
  if (!owner || owner.signal.aborted || !last || last.role !== "assistant") return undefined;
  const calls = typeof last.content === "string" ? [] : last.content.flatMap(part => part.type === "toolCall" ? [part.id] : []);
  const keys = calls.length ? calls : [endTurnSessionKey(model, canonicalMessages(messages.slice(0, at + 1)))];
  for (const key of keys) {
    const kept = key === undefined ? undefined : keptSessions.get(JSON.stringify([owner.key, key]));
    if (kept?.model === model) return kept.account;
  }
  const routes = defaultRoutes.get(owner.signal);
  if (!routes) return;
  const authority = agyPoolAuthority(pool, "default");
  if (!authority) return;
  const system = systemKeyOf(parsed);
  const prefix = calls.length ? prefixHashOf(messages.slice(0, at)) : undefined;
  for (const key of keys) {
    if (!key) continue;
    const until = routes.get(routeDigest(owner, model, system, authority, selection, key, prefix));
    if (until && until > Date.now()) return "default";
  }
  return undefined;
}

/** The kept session that produced the latest assistant tool call or end_turn reply, plus the messages that came after it. */
export function takeKeptSession(
  parsed: OcxParsedRequest,
  model: string,
): (ResumeFrom & { workspace: TurnWorkspace; reaping?: Promise<void> }) | undefined {
  const owner = parsed._acpResumeOwner;
  if (!owner || owner.signal.aborted) return undefined;
  const messages = parsed.context.messages;
  const at = messages.findLastIndex(message => message.role === "assistant");
  const last = messages[at];
  if (!last || last.role !== "assistant" || at === messages.length - 1) return undefined;
  const systemKey = systemKeyOf(parsed);
  let hasToolCall = false;
  if (typeof last.content !== "string") {
    for (const part of last.content) {
      if (part.type !== "toolCall") continue;
      hasToolCall = true;
      const key = JSON.stringify([owner.key, part.id]);
      const kept = keptSessions.get(key);
      if (!kept || kept.model !== model || kept.systemKey !== systemKey) continue;
      keptSessions.delete(key);
      if (isAgySessionRetired(kept.sessionId) || kept.prefixHash !== prefixHashOf(messages.slice(0, at))) {
        retireKept(kept);
        return undefined;
      }
      const calls = { ...last, content: last.content.filter(p => p.type === "toolCall") };
      const delta = { ...parsed, context: { ...parsed.context, messages: [calls, ...messages.slice(at + 1)] } };
      return { sessionId: kept.sessionId, profileKey: kept.profileKey, workspace: kept.workspace, delta, ...claimKept(kept) };
    }
  }
  if (!hasToolCall) {
    const endKey = endTurnSessionKey(model, canonicalMessages(messages.slice(0, at + 1)));
    if (!endKey) return undefined;
    const key = JSON.stringify([owner.key, endKey]);
    const kept = keptSessions.get(key);
    if (kept && kept.model === model && kept.systemKey === systemKey) {
      keptSessions.delete(key);
      if (isAgySessionRetired(kept.sessionId)) {
        retireKept(kept);
        return undefined;
      }
      const delta = { ...parsed, context: { ...parsed.context, messages: messages.slice(at + 1) } };
      return { sessionId: kept.sessionId, profileKey: kept.profileKey, workspace: kept.workspace, delta, ...claimKept(kept) };
    }
  }
  return undefined;
}

/** Test hook: register a kept session without a live turn. */
export function keepSessionForTests(
  owner: ResumeOwner,
  callId: string,
  sessionId: string,
  workspace: TurnWorkspace,
  model: string,
  prefix: readonly OcxParsedRequest["context"]["messages"][number][] = [],
  systemKey = DEFAULT_SYSTEM_KEY,
  profileKey = DEFAULT_PROFILE_KEY,
): void {
  keepSession(owner, callId, sessionId, workspace, model, systemKey, profileKey, undefined, prefixHashOf(prefix));
}

/** Test hook: drop all kept sessions and cancel their expiry timers. */
export function clearKeptSessionsForTests(): void {
  for (const kept of keptSessions.values()) retireKept(kept);
  keptSessions.clear();
  defaultRoutes = new WeakMap();
  clearRetiredSessionsForTests();
  clearIdleReclaimedSessionsForTests();
}

// A later request can claim a live process through a new adapter instance.
const descendants = new WeakMap<AgyAcpChild, ReturnType<typeof descendantReaper>>();

export function createAgyAcpAdapter(provider: OcxProviderConfig, deps: AgyAcpDeps = {}): ProviderAdapter {
  let observeLinux: Awaited<ReturnType<typeof linuxDescendantObserver>> | undefined;
  const tracked = new WeakMap<AgyAcpChild, () => void>();
  const spawnChild: AgyAcpSpawn = (binary, args, options) => {
    const child = (deps.spawn ?? defaultAgyAcpSpawn)(binary, args, options);
    if (!deps.spawn && child.pid !== undefined) tracked.set(child, trackAgyChild(child));
    return child;
  };
  const resolveBinary = deps.resolveBinary ?? (() => resolveAgyBinary());
  const makeWorkspace = deps.createWorkspace ?? (() => createTurnWorkspace(getConfigDir()));
  const reap = async (child: AgyAcpChild, immediate = false): Promise<void> => {
    // An unconfirmed reap stays tracked until the leader's exit releases it (./shutdown.ts).
    const group = () => deps.reap ? deps.reap(child) : reapProcessTree(child, { graceMs: immediate ? 0 : KILL_GRACE_MS, reapTimeoutMs: REAP_TIMEOUT_MS });
    const observe = descendants.get(child);
    await (observe ? observe(group) : group());
    tracked.get(child)?.();
    tracked.delete(child);
  };
  async function cleanup(workspace: TurnWorkspace, child?: AgyAcpChild): Promise<void> {
    if (child) await reap(child);
    await workspace.remove();
  }
  const probeVersion = deps.probeVersion ?? ((binary, signal) =>
    probeAgyVersion(binary, target => runVersion(target, makeWorkspace, spawnChild, cleanup, signal)));
  const fitImages = deps.fitImages ?? fitAcpImages;
  const turnTimeoutMs = deps.turnTimeoutMs ?? TURN_TIMEOUT_MS;

  return {
    name: "agy-acp",
    reportsPhysicalSends: true,

    buildRequest() {
      return { url: provider.baseUrl || AGY_ACP_IDENTITY_URL, method: "POST", headers: {}, body: "" };
    },

    async *parseStream(): AsyncGenerator<AdapterEvent> {
      yield failure("agy_acp_protocol", "runTurn only");
    },

    async runTurn(parsed: OcxParsedRequest, incoming: IncomingMeta, emitToClient: (event: AdapterEvent) => void) {
      // agy reports its own (resumed or clipped) session; the client must see its full transcript (./transcript-usage.ts).
      const emit = floorTranscriptUsage(emitToClient, () => clientTranscriptTokens(parsed, provider));
      // First, before any probe or spawn: the use policy (defense in depth behind the pipeline preflight).
      const refusal = agyAcpPolicyRefusal({
        headers: incoming.headers, body: parsed._rawBody, comboAttempt: incoming.comboAttempt,
        internalDecisionCall: incoming.internalDecisionCall, subagentFallback: incoming.subagentFallback,
        inboundTransport: incoming.inboundTransport, unattendedHttpTurn: incoming.agyAcpUnattendedHttpTurn,
      }, provider);
      if (refusal) { debugProviderDiagnostic("agy-acp", "failure", { code: refusal.code }); emit({ type: "error", ...refusal }); return; }
      if (incoming.abortSignal?.aborted) return;

      const requested = wireModelId(parsed.modelId);
      if (!/^(?:gemini|claude)[-.]/i.test(requested)) {
        emit(invalidRequest("agy_acp_model_not_gemini", "The Antigravity CLI (ACP) provider serves Gemini and Claude models only."));
        return;
      }
      const effort = parsed.options.reasoning;
      const thoughtWanted = effort && effort !== "none" ? effortLabels(effort) : undefined;
      if (effort && effort !== "none" && !thoughtWanted) {
        emit(invalidRequest("agy_acp_effort_not_offered", "This reasoning effort has no Antigravity CLI thinking level."));
        return;
      }
      // Before a kept session is claimed: the client's retry with "auto" must still find it (#10028).
      if (requiresToolCall(parsed.options.toolChoice)) {
        emit(invalidRequest("agy_acp_tool_catalog", AGY_FORCED_TOOL_CHOICE_MESSAGE));
        return;
      }

      const held = waitingForTools(parsed, requested);
      if (held?.toolWait) {
        const complete = toolContinuation(parsed, held.toolWait.ids);
        if (!complete) {
          emit(invalidRequest("agy_acp_tool_catalog", "Send each outstanding tool result with the complete call batch."));
          return;
        }
        parsed = complete;
      }
      const binary = resolveBinary();
      if (!binary) { emit(failure("agy_acp_unavailable", AGY_INSTALL_HINT)); return; }
      // Load the Linux binding before executable verification, never between verification and spawn.
      if (!deps.spawn && process.platform === "linux") observeLinux ??= await linuxDescendantObserver();
      const initial = readAgyExecutable(binary);
      if (!initial) { emit(failure("agy_acp_unavailable", AGY_INSTALL_HINT)); return; }
      const version = await probeVersion(initial.path, incoming.abortSignal);
      if (incoming.abortSignal?.aborted) return;
      if (!version.ok) { emitVersionFailure(version, emit); return; }
      const pool: AgyPoolContext = { provider: poolProvider(provider), ...deps.pool };
      let unusable = false;
      const owners = new Map<string, AccountAttempt["toolOwner"]>();
      const choose = (tried: readonly string[]) => {
        try {
          const waiting = !tried.length && held?.toolWait?.login && waitingForTools(parsed, requested) === held
            ? { account: held.account, login: held.toolWait.login, selection: held.toolWait.selection } : undefined;
          const selection = selectionRevision(pool.configDir);
          const choice = chooseAgyAccount(pool, {
            model: requested, tried, held: waiting, conversation: () => conversationAccount(parsed, requested, pool, selection),
          });
          if (choice.ok) {
            const authority = agyPoolAuthority(pool, choice.id);
            const login = agyPoolLogin(pool, choice.id);
            if (authority && (login || choice.id === "default")) owners.set(choice.id, { authority, login, selection });
          }
          return choice;
        } catch {
          unusable = true;
          return { ok: false, reason: "none" } as const;
        }
      };
      // Token refresh does not change the account that earned the outcome.
      // Compare the captured authority at the point where the pool records it.
      const record = (account: string, apply: (authority: string) => void) => {
        const owner = owners.get(account);
        if (owner) apply(owner.authority);
      };
      const sent = { count: 0 };
      await runAcrossAccounts({
        emit, signal: incoming.abortSignal, choose,
        attempt: async (account, recovery, emitAttempt) => {
          const toolOwner = owners.get(account);
          if (!toolOwner) return emitAttempt({ ...failure("agy_acp_unavailable", ACCOUNT_HINT), retryable: false });
          // The CLI may use an opaque keychain for a fresh default turn. Absence
          // of a file never authorizes a retry or a retained session.
          const current = () => toolOwner.authority === agyPoolAuthority(pool, account)
            && toolOwner.login === agyPoolLogin(pool, account);
          return retryAgyPrompt((publish, retry) => runOnAccount({
            account, toolOwner, sameLogin: current, recovery: retry ?? recovery, sent, binary, initial,
            version: version.version, parsed, incoming, requested, thoughtWanted, emit: publish,
          }), emitAttempt, {
            allowed: () => !!incoming.sendBudget && !incoming.abortSignal?.aborted,
            loginRefusal: () => toolOwner.login && current() ? undefined : changedLogin(),
          });
        },
        refused: (account, resetAt) => record(account, authority => noteAgyQuotaRefusal(pool, account, requested, resetAt, Date.now(), authority)),
        signedOut: account => record(account, authority => noteAgySignedOut(pool, account, requested, Date.now(), authority)),
        served: account => record(account, authority => noteAgyAccountServed(pool, account, requested, authority)),
        unavailable: refusal => unusable ? failure("agy_acp_unavailable", ACCOUNT_HINT) : poolUnavailable(refusal),
        withheld: () => incoming.onRecoveryWithheld?.({ reason: "rotation-send-budget" }),
      });
    },
  };

  /** One attempt at the turn on one account. */
  async function runOnAccount(turn: AccountAttempt & {
    recovery: AttemptRecoveryKind | undefined; sent: PromptCount; binary: string; initial: AgyExecutable; version: string; parsed: OcxParsedRequest;
    incoming: IncomingMeta; requested: string; thoughtWanted: readonly string[] | undefined; emit: (event: AdapterEvent) => void;
  }): Promise<void> {
    const { account, recovery, sent, binary, initial, parsed, incoming, requested, thoughtWanted, emit } = turn;
    let { version } = turn;
    let kept = takeKeptSession(parsed, requested);
    if (kept?.reaping) {
      try { await kept.reaping; } catch {
        // Retain the workspace and fall back to a fresh session when the prior child could not be reaped.
        kept = undefined;
      }
    }
    const toolsKey = toolsKeyOf(parsed);
    // The live process's MCP bridge serves the catalog and binary it started with; a change needs a fresh process.
    if (kept?.live && (kept.live.toolsKey !== toolsKey || kept.live.executableIdentity !== initial.identity)) {
      const reaping = kept.live.release();
      kept.live = undefined;
      kept.liveTail = undefined;
      try { await reaping; } catch {
        // Retain the workspace and fall back to a fresh session when the prior child could not be reaped.
        kept = undefined;
      }
    }
    let workspace: TurnWorkspace;
    try { workspace = kept?.workspace ?? await makeWorkspace(); } catch {
      emit(failure("agy_acp_unavailable", "no private workspace could be created outside the OpenCodex home"));
      return;
    }

    try {
      let tools: Awaited<ReturnType<typeof stageClientTools>>;
      try {
        // A resumed workspace already holds the previous turn's catalog (written with flag "wx").
        const toolDir = kept && parsed.context.tools?.length ? await mkdtemp(join(workspace.tmp, "turn-")) : workspace.tmp;
        tools = await stageClientTools(parsed, toolDir);
      } catch (error) {
        if (kept?.live) await kept.live.release();
        await cleanup(workspace);
        emit(invalidRequest("agy_acp_tool_catalog", error instanceof AgyToolCatalogError ? error.message : "The client tool catalog could not be prepared."));
        return;
      }
      // Fit retained images to the ACP caps for the prompt only; session keys keep using the raw request.
      const imageWorkBudget = createAcpImageWorkBudget();
      let prompt: OcxParsedRequest | undefined;
      let promptDelta: OcxParsedRequest | undefined;
      try {
        if (kept) promptDelta = await fitImages(kept.delta, incoming.abortSignal, { workBudget: imageWorkBudget });
        else prompt = await fitImages(parsed, incoming.abortSignal, { workBudget: imageWorkBudget });
      } catch (error) {
        if (kept?.live) await kept.live.release();
        await cleanup(workspace);
        if (!incoming.abortSignal?.aborted) {
          emit(invalidRequest("unsupported_input_modality", error instanceof UnsupportedAcpMedia ? error.message : "The inline images could not be prepared for the ACP prompt."));
        }
        return;
      }
      const executable = readAgyExecutable(binary);
      if (incoming.abortSignal?.aborted || !executable) {
        if (kept?.live) await kept.live.release();
        await cleanup(workspace);
        if (!incoming.abortSignal?.aborted) emit(failure("agy_acp_unavailable", AGY_INSTALL_HINT));
        return;
      }
      if (executable.identity !== initial.identity) {
        if (kept?.live) {
          await kept.live.release();
          kept.live = undefined;
          kept.liveTail = undefined;
        }
        const refreshed = await probeVersion(executable.path, incoming.abortSignal);
        if (incoming.abortSignal?.aborted || !refreshed.ok || readAgyExecutable(binary)?.identity !== executable.identity) {
          await cleanup(workspace);
          if (!incoming.abortSignal?.aborted) {
            if (!refreshed.ok) emitVersionFailure(refreshed, emit);
            else emit(failure("agy_acp_unavailable", "the Antigravity CLI changed during startup"));
          }
          return;
        }
        version = refreshed.version;
      }
      const resumeFrom = kept && promptDelta ? { ...kept, delta: promptDelta } : kept;
      await driveTurn({
        account, toolOwner: turn.toolOwner, sameLogin: turn.sameLogin, recovery, sent, version,
        binary: executable.path, executableIdentity: executable.identity, tools, workspace, parsed, prompt,
        imageWorkBudget, incoming, emit, requested, thoughtWanted, resumeFrom, toolsKey,
      });
    } catch (error) {
      if (!(error instanceof AgyAcpCleanupError)) throw error;
      emit({ type: "error", status: 502, errorType: "upstream_error", code: "agy_acp_protocol", message: error.message });
    }
  }

  async function driveTurn(turn: AccountAttempt & {
    recovery: AttemptRecoveryKind | undefined; sent: PromptCount; version: string; tools: Awaited<ReturnType<typeof stageClientTools>>; binary: string; executableIdentity: string;
    workspace: TurnWorkspace; parsed: OcxParsedRequest; prompt?: OcxParsedRequest; imageWorkBudget: AcpImageWorkBudget; incoming: IncomingMeta;
    emit: (event: AdapterEvent) => void; requested: string; thoughtWanted: readonly string[] | undefined;
    resumeFrom?: ResumeFrom; toolsKey: string;
  }): Promise<void> {
    const { tools, workspace, parsed, incoming, emit, requested, thoughtWanted } = turn;
    const owner = turn.toolOwner.login ? parsed._acpResumeOwner : undefined;
    let resumeFrom = turn.resumeFrom;
    let profile: ReturnType<typeof launchForProfile>;
    try {
      profile = launchForProfile(turn.account, turn.version, deps.pool?.profiles);
    } catch {
      if (resumeFrom?.live) await resumeFrom.live.release();
      await cleanup(workspace);
      emit(turn.sameLogin() ? failure("agy_acp_unavailable", ACCOUNT_HINT) : changedLogin());
      return;
    }
    let baseEnv: Record<string, string>;
    try {
      baseEnv = agyAcpNetworkEnv(workspace, provider);
    } catch (error) {
      if (resumeFrom?.live) await resumeFrom.live.release();
      await cleanup(workspace);
      if (error instanceof InvalidProviderEgressError) {
        emit(invalidRequest("agy_acp_invalid_proxy", "The Antigravity CLI (ACP) provider proxy configuration is invalid."));
        return;
      }
      throw error;
    }
    // A kept process still holds the login it started with, so a new sign-in to the label must not continue on it.
    const profileKey = JSON.stringify([profile.args, profile.env, baseEnv, turn.toolOwner.login]);
    const systemKey = systemKeyOf(parsed);
    if (resumeFrom && (resumeFrom.profileKey !== profileKey || (resumeFrom.live && resumeFrom.live.profileKey !== profileKey))) {
      // The new child reuses this workspace, so the old one must be gone first; a failed reap retains it via the caller.
      const previous = resumeFrom.live;
      resumeFrom = undefined;
      await previous?.release();
    }
    if (!resumeFrom && !turn.prompt) {
      try {
        turn.prompt = await fitImages(parsed, incoming.abortSignal, { workBudget: turn.imageWorkBudget });
      } catch (error) {
        await cleanup(workspace);
        if (!incoming.abortSignal?.aborted) {
          emit(invalidRequest("unsupported_input_modality", error instanceof UnsupportedAcpMedia ? error.message : "The inline images could not be prepared for the ACP prompt."));
        }
        return;
      }
      if (incoming.abortSignal?.aborted || readAgyExecutable(turn.binary)?.identity !== turn.executableIdentity) {
        await cleanup(workspace);
        if (!incoming.abortSignal?.aborted) emit(failure("agy_acp_unavailable", "the Antigravity CLI changed during startup"));
        return;
      }
    }
    const live = resumeFrom?.live;
    if (!turn.sameLogin()) {
      await live?.release();
      await cleanup(workspace);
      emit(changedLogin());
      return;
    }
    let child: AgyAcpChild;
    try {
      child = live?.child ?? spawnChild(turn.binary, [...AGY_ACP_ARGS, ...profile.args], { cwd: workspace.dir, env: { ...baseEnv, ...profile.env } });
      if (!live && observeLinux && child.pid !== undefined) descendants.set(child, observeLinux(child.pid));
    } catch {
      await cleanup(workspace);
      emit(failure("agy_acp_unavailable", AGY_INSTALL_HINT));
      return;
    }

    type Pending = "initialize" | "session/new" | "session/resume" | "set_model" | "set_thought" | "prompt";
    let supportsResume = Boolean(live);
    let promptIdSent: JsonRpcId | undefined;
    let promptReplied = false;
    let startNewSession = (): void => {};
    const outstanding = new Map<JsonRpcId, Pending>();
    let nextId = live?.nextId ?? 1;
    let detachTurn = (): void => {};
    let settled = false;
    const replayAbort = new AbortController();
    let spawnFailed = false;
    const stderrState: StderrState = live?.stderrState ?? { onFailure: () => {}, failed: false };
    let sessionId: string | undefined;
    let systemOnSession = false;
    let allowsImage = live?.allowsImage ?? false;
    let lastConfigOptions: unknown = live?.configOptions;
    let state: AcpConfigOption[] = [];
    let target: AcpSelectValue | undefined;
    const { stdin, stdout, stderr } = child;
    let modelSetterPending = false;
    let prompting = false;
    let provisionalUsage: OcxUsage | undefined;
    let promptReplyUsage: OcxUsage | undefined;
    let pendingTool: ReturnType<typeof tools.capture>;
    let pendingToolSettleScheduled = false;
    const batchTools: NonNullable<ReturnType<typeof tools.capture>>[] = [];
    const batchIds = new Set<string>();
    const permissionCancelledCalls = new Set<string>();
    const rejectedToolCalls = new Set<string>(live?.seen ?? []);
    type DeferredPromptOutcome =
      | { kind: "done"; stopReason?: Extract<ReturnType<typeof acpTerminal>, { kind: "done" }>["stopReason"]; usage?: OcxUsage }
      | { kind: "cancelled" };
    let deferredPromptOutcome: DeferredPromptOutcome | undefined;
    let sawFrame = false;
    let buffer = resumeFrom?.liveTail ?? "";
    let totalBytes = 0;
    let emittedText = "";
    let sawNonWhitespaceText = false;
    let refusedBuiltinPermission = false;
    let suppressFalseRestartNotice = false;
    let idleResumeClarification: string | undefined;
    const retireCurrentSession = (id?: string): void => {
      const targetId = id ?? sessionId ?? resumeFrom?.sessionId;
      if (!targetId) return;
      retireAgySession(targetId);
      idleReclaimedAgySessions.remove(profileKey, targetId);
    };
    const output = new AcpTurnOutput(emitOutput);
    const quotaBanner = new AcpQuotaBannerGate(text => output.push("text_delta", text));
    const invalidEnvelope = new AcpInvalidArgumentGate(text => quotaBanner.pushText(text));
    let resolveTurn!: () => void;
    let rejectTurn!: (error: unknown) => void;
    const finished = new Promise<void>((resolve, reject) => { resolveTurn = resolve; rejectTurn = reject; });

    const send = (frame: Record<string, unknown>): void => {
      if (stdin && !stdin.destroyed) stdin.write(`${JSON.stringify(frame)}\n`);
    };
    const request = (kind: Pending, build: (id: JsonRpcId) => Record<string, unknown>): void => {
      const id = nextId++;
      outstanding.set(id, kind);
      send(build(id));
    };

    let cancelWaitCleanup = (): void => {};
    const turnTimer = setTimeout(() => finish(failure("agy_acp_protocol", "timed out")), turnTimeoutMs);
    const onAbort = (): void => {
      if (settled) return;
      if (!sessionId || !prompting || promptReplied || !stdout) return finish(undefined, true);
      incoming.abortSignal?.removeEventListener("abort", onAbort);
      clearTimeout(turnTimer);
      detachTurn();
      let tail = buffer;
      let done = false;
      const settle = (): void => {
        if (done) return;
        done = true;
        cancelWaitCleanup();
        finish(undefined, true);
      };
      const onData = (chunk: string): void => {
        tail += chunk;
        for (let end = tail.indexOf("\n"); end >= 0; end = tail.indexOf("\n")) {
          const line = tail.slice(0, end);
          tail = tail.slice(end + 1);
          try {
            const frame = classifyFrame(JSON.parse(line));
            if (frame.kind === "response" && frame.id === promptIdSent) return settle();
          } catch { /* ignore incomplete or malformed cancellation output */ }
        }
        if (tail.length > MAX_ACP_LINE_BYTES) tail = "";
      };
      const timer = setTimeout(settle, AGY_ACP_CANCEL_GRACE_MS);
      cancelWaitCleanup = () => { clearTimeout(timer); stdout.off("data", onData); child.off("close", settle); };
      stdout.on("data", onData);
      child.once("close", settle);
      send(sessionCancelFrame(sessionId));
    };

    /** Settle once: reap the child before publishing the terminal event. */
    function finish(terminal: AdapterEvent | undefined, aborted = false, refusal?: { error: unknown }): void {
      if (settled) return;
      settled = true;
      replayAbort.abort();
      cancelWaitCleanup();
      clearTimeout(turnTimer);
      incoming.abortSignal?.removeEventListener("abort", onAbort);
      const first = supportsResume && terminal?.type === "done" && terminal.stopReason === "tool_use" && sessionId && !aborted && !incoming.abortSignal?.aborted
        ? pendingTool?.events[0]
        : undefined;
      const keepFor = first?.type === "tool_call_start" ? first.id : undefined;
      const keepEndTurn = owner && supportsResume && !keepFor && terminal?.type === "done" && !terminal.stopReason && promptReplied && !!sessionId && !aborted && !incoming.abortSignal?.aborted;
      let endTurnReapedOk = false;
      let endLive: LiveAgy | undefined;
      const reaped = (
        keepFor ? keepAfterCancel(keepFor, terminal!)
          : keepEndTurn ? keepAfterEndTurn().then(lv => { endLive = lv; endTurnReapedOk = true; })
          : aborted && !spawnFailed ? reap(child, true).then(() => workspace.remove())
          : cleanup(workspace, spawnFailed ? undefined : child)
      ).catch(error => {
        // The reaper warns and retains the workspace. Keep an existing dispatch refusal.
        if (!refusal || !(error instanceof AgyAcpCleanupError)) throw error;
      });
      if (!keepFor && !keepEndTurn) try { stdout?.destroy(); } catch { /* already closed */ }
      void reaped.finally(() => {
        if (!aborted && !incoming.abortSignal?.aborted && terminal) {
          if (terminal.type !== "error" || terminal.code !== AGY_ACP_QUOTA_EXHAUSTED_CODE) {
            invalidEnvelope.flush();
            quotaBanner.flush();
          }
          output.flush();
        }
      }).then(() => {
        if (stderrState.failed && !aborted) {
          terminal = failure("agy_acp_harness_failed");
          if (endLive) void endLive.release().then(() => workspace.remove()).catch(() => {});
        }
        if (keepEndTurn && endTurnReapedOk && !stderrState.failed) {
          const endKey = !aborted && !incoming.abortSignal?.aborted
            ? endTurnSessionKey(requested, [...canonicalMessages(parsed.context.messages), { role: "assistant", text: emittedText }])
            : undefined;
          if (endKey) keepSession(owner, endKey, sessionId!, workspace, requested, systemKey, profileKey, endLive, undefined, turn.account);
          else if (endLive) void endLive.release().then(() => workspace.remove().catch(() => { /* best-effort workspace removal */ }), () => { /* reaper retains workspace */ });
          else void workspace.remove().catch(() => { /* best-effort workspace removal */ });
        }
        if (!aborted && !incoming.abortSignal?.aborted && terminal) {
          if (terminal.type === "done" && turn.account === "default" && !turn.toolOwner.login) {
            const firstCall = pendingTool?.events[0];
            if (terminal.stopReason === "tool_use" && firstCall?.type === "tool_call_start") {
              rememberDefaultRoute(parsed, requested, systemKey, turn.toolOwner, "", firstCall.id);
            } else if (!terminal.stopReason && promptReplied) {
              rememberDefaultRoute(parsed, requested, systemKey, turn.toolOwner, emittedText);
            }
          }
          if (terminal.type === "done" && terminal.stopReason === "tool_use") {
            for (const event of pendingTool?.events ?? []) emit(event);
            for (const sib of batchTools) for (const event of sib.events) emit(event);
          }
          emit(terminal);
        }
        if (refusal) rejectTurn(refusal.error);
        else resolveTurn();
      }).catch(rejectTurn);
    }
    const fail = (code: AcpFailureCode, detail?: string): void => finish(failure(code, detail));
    let stopCancelSettlement = (): void => {};
    let cancelSettleAbortCleanup = (): void => {};
    stderrState.onFailure = action => {
      const targetId = sessionId ?? resumeFrom?.sessionId;
      if (action === "fail_and_retire") {
        retireCurrentSession();
      } else if (targetId) {
        idleReclaimedAgySessions.remove(profileKey, targetId);
      }
      if (settled) stopCancelSettlement();
      else fail("agy_acp_harness_failed");
    };

    /** After a completed end_turn reply keep the child alive when possible, else stop it; the workspace stays for resume. */
    async function keepAfterEndTurn(): Promise<LiveAgy | undefined> {
      const lv = goLive(buffer);
      if (lv) return lv;
      try { stdout?.destroy(); } catch { /* already closed */ }
      try { await reap(child); } catch (error) {
        if (!(error instanceof AgyAcpCleanupError)) await workspace.remove().catch(() => {});
        throw error;
      }
      return undefined;
    }

    /** Detach this turn and keep the process for the session's next turn; undefined when it cannot serve one. */
    function goLive(pending: string): LiveAgy | undefined {
      if (stderrState.failed || !stdin || !stdout || stdin.destroyed || stdin.writableEnded || stdout.destroyed || stdout.readableEnded
        || child.exitCode !== null || child.signalCode !== null) return undefined;
      if (!parseConfigOptions(lastConfigOptions)) return undefined;
      detachTurn();
      buffer = "";
      const seen = new Set<string>([...rejectedToolCalls, ...batchIds, ...permissionCancelledCalls]);
      if (pendingTool) seen.add(pendingTool.id);
      let tail = "";
      let gone = false;
      let released: Promise<void> | undefined;
      const detach = (): void => { stdout.off("data", onIdle); child.off("close", onGone); };
      const liveHandle: LiveAgy = {
        child, stderrState, nextId, configOptions: lastConfigOptions, allowsImage, toolsKey: turn.toolsKey,
        executableIdentity: turn.executableIdentity, profileKey, seen,
        claim: () => {
          detach();
          if (gone || child.exitCode !== null || child.signalCode !== null
            || stdin.destroyed || stdin.writableEnded || stdout.destroyed || stdout.readableEnded) return undefined;
          const handed = tail;
          tail = "";
          return handed;
        },
        release: () => {
          if (!released) {
            detach();
            // Snapshot detached helpers before EOF lets the leader exit.
            released = reap(child);
            const endInput = (): void => { try { stdin.end(); } catch { /* already closed */ } };
            // Windows confirms a tree only while its leader lives, so there EOF waits for the kill.
            if (process.platform === "win32") void released.then(endInput, endInput);
            else endInput();
            try { stdout.destroy(); } catch { /* already closed */ }
          }
          return released;
        },
      };
      stderrState.onFailure = action => {
        gone = true;
        if (action === "fail_and_retire" && sessionId) retireAgySession(sessionId);
        if (sessionId) idleReclaimedAgySessions.remove(profileKey, sessionId);
        void liveHandle.release().catch(() => {});
      };
      // Idle: keep draining so the pipe never blocks, remember late tool call ids, and track config updates.
      const onIdle = (chunk: string): void => {
        tail += chunk;
        for (let i = tail.indexOf("\n"); i >= 0; i = tail.indexOf("\n")) {
          const line = tail.slice(0, i);
          tail = tail.slice(i + 1);
          try {
            const frame = JSON.parse(line) as {
              method?: unknown;
              params?: { sessionId?: unknown; update?: { sessionUpdate?: unknown; toolCallId?: unknown; configOptions?: unknown } };
            };
            const update = frame.params?.update;
            if (typeof update?.toolCallId === "string") seen.add(update.toolCallId);
            if (frame.method === "session/update"
              && (frame.params?.sessionId === undefined || frame.params.sessionId === sessionId)
              && update?.sessionUpdate === "config_option_update") {
              liveHandle.configOptions = update.configOptions;
              if (!parseConfigOptions(update.configOptions)) gone = true;
            }
          } catch { /* not a frame */ }
        }
        if (tail.length > MAX_ACP_LINE_BYTES) tail = "";
      };
      const onGone = (): void => {
        gone = true;
        if (sessionId) idleReclaimedAgySessions.remove(profileKey, sessionId);
      };
      if (pending) onIdle(pending);
      stdout.on("data", onIdle);
      child.on("close", onGone);
      return liveHandle;
    }

    /** End agy's open turn so it persists the history, collect sibling calls, take its usage, and keep the session (and child when live). */
    async function keepAfterCancel(callId: string, terminal: AdapterEvent): Promise<void> {
      let tail = buffer;
      buffer = "";
      let replied = promptReplied;
      const reply = promptReplied ? undefined : await new Promise<Record<string, unknown> | undefined>(resolve => {
        const onEnd = (): void => done();
        const done = (value?: Record<string, unknown>): void => {
          stopCancelSettlement = () => {};
          cancelSettleAbortCleanup();
          clearTimeout(timer);
          stdout?.off("data", onData);
          stdout?.off("end", onEnd);
          stdout?.off("close", onEnd);
          if (value) replied = true;
          resolve(value);
        };
        const timer = setTimeout(done, CANCEL_SETTLE_MS);
        stopCancelSettlement = () => done();
        // finish() already detached the turn's abort listener; a caller abort here ends the wait at once.
        const onCallerAbort = (): void => done();
        incoming.abortSignal?.addEventListener("abort", onCallerAbort, { once: true });
        cancelSettleAbortCleanup = () => incoming.abortSignal?.removeEventListener("abort", onCallerAbort);
        const onData = (chunk: string): void => {
          tail += chunk;
          for (let i = tail.indexOf("\n"); i >= 0; i = tail.indexOf("\n")) {
            const line = tail.slice(0, i);
            tail = tail.slice(i + 1);
            try {
              const frame = JSON.parse(line) as { id?: unknown; result?: unknown; params?: { sessionId?: unknown; update?: Record<string, unknown> } };
              const u = frame.params?.sessionId === sessionId ? frame.params?.update : undefined;
              if (u?.sessionUpdate === "config_option_update") lastConfigOptions = u.configOptions;
              // Calls planned in the same model step: agy announces them (as failed) once we cancel.
              // shortcut: a sibling arriving after the cancelled prompt's reply is dropped; upgrade if agy emits siblings post-reply.
              if (u && (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update") && typeof u.toolCallId === "string"
                && u.toolCallId !== pendingTool?.id && !batchIds.has(u.toolCallId) && !rejectedToolCalls.has(u.toolCallId)) {
                const sib = tools.capture(u, true);
                if (sib) { batchIds.add(u.toolCallId); batchTools.push(sib); }
              }
              if (frame.id === promptIdSent && frame.result && typeof frame.result === "object") return done(frame.result as Record<string, unknown>);
            } catch { /* banner or partial line */ }
          }
        };
        stdout?.on("data", onData);
        stdout?.once("end", onEnd);
        stdout?.once("close", onEnd);
        send(sessionCancelFrame(sessionId!));
      });
      const replyUsage = reply ? mapAcpUsage(reply.usage) : undefined;
      if (replyUsage && terminal.type === "done") terminal.usage = replyUsage;
      if (incoming.abortSignal?.aborted || stderrState.failed) {
        try { stdout?.destroy(); } catch { /* already closed */ }
        // session/cancel was already sent: an aborted or harness-failed child is torn down without grace.
        try { await reap(child, true); } catch (error) {
          if (!(error instanceof AgyAcpCleanupError)) await workspace.remove().catch(() => {});
          throw error;
        }
        await workspace.remove().catch(() => {});
        return;
      }
      // Only a process that answered the cancelled prompt is in a known state for the next one.
      if (!owner || owner.signal.aborted) return cleanup(workspace, child);
      const lv = replied ? goLive(tail) : undefined;
      const prefixHash = prefixHashOf(parsed.context.messages);
      const ids = [callId];
      for (const sibling of batchTools) {
        const first = sibling.events[0];
        if (first?.type === "tool_call_start") ids.push(first.id);
      }
      const toolWait = { ids, ...turn.toolOwner };
      if (lv) return keepSession(owner, callId, sessionId!, workspace, requested, systemKey, profileKey, lv, prefixHash, turn.account, toolWait);
      try { stdout?.destroy(); } catch { /* already closed */ }
      try { await reap(child); } catch (error) {
        if (!(error instanceof AgyAcpCleanupError)) await workspace.remove().catch(() => { /* best-effort workspace removal */ });
        throw error;
      }
      keepSession(owner, callId, sessionId!, workspace, requested, systemKey, profileKey, undefined, prefixHash, turn.account, toolWait);
    }

    function emitOutput(type: "text_delta" | "thinking_delta", text: string): void {
      if (!text) return;
      if (type === "text_delta") emittedText += text;
      emit(type === "text_delta" ? { type, text } : { type, thinking: text });
    }

    /** During generation a lost proof cancels the prompt; before it, the prompt is never sent. */
    function checkSelectedModel(): boolean {
      const proof = proveModel(state, modelSetterPending ? "pending" : "selected", requested);
      if (proof.ok) return true;
      if (prompting) {
        if (sessionId) send(sessionCancelFrame(sessionId));
        fail("agy_acp_model_switched");
      } else {
        fail("agy_acp_model_unproven");
      }
      return false;
    }

    function adoptState(raw: unknown): boolean {
      const parsedState = parseConfigOptions(raw);
      if (!parsedState) { fail(prompting ? "agy_acp_model_switched" : "agy_acp_model_unproven"); return false; }
      state = parsedState;
      lastConfigOptions = raw;
      return true;
    }

    let fixedThinking = false;
    const hasThoughtOption = () => state.some(option => option.id === "thought_level" || option.category === "thought_level");

    function afterModelSelected(): void {
      if (!checkSelectedModel()) return;
      if (thoughtWanted) {
        const found = findSelector(state, "thought_level");
        if (!found.ok) {
          // Codex can send its global effort even when model/list has an empty ladder.
          if (!hasThoughtOption()) {
            fixedThinking = true;
            sendPrompt();
            return;
          }
          finish(invalidRequest("agy_acp_effort_not_offered", "This Antigravity CLI offers no thinking level selector."));
          return;
        }
        const match = matchValue(found.selector.values, thoughtWanted);
        if (!match.ok) {
          finish(invalidRequest("agy_acp_effort_not_offered", "The requested reasoning effort is not offered by this Antigravity CLI."));
          return;
        }
        if (currentSelection(found.selector)?.value !== match.value.value) {
          request("set_thought", id => setConfigOptionFrame(id, sessionId!, found.selector.id, match.value.value));
          return;
        }
      }
      sendPrompt();
    }

    function checkSelectedThinking(): boolean {
      if (!thoughtWanted || (fixedThinking && !hasThoughtOption())) return true;
      const thought = findSelector(state, "thought_level");
      if (thought.ok) {
        const desired = matchValue(thought.selector.values, thoughtWanted);
        if (desired.ok && currentSelection(thought.selector)?.value === desired.value.value) return true;
      }
      fail("agy_acp_protocol", "thinking level not acknowledged");
      return false;
    }

    function sendPrompt(): void {
      if (settled) return;
      if (!checkSelectedModel() || !checkSelectedThinking()) return;
      const refuse = (error: unknown): void => finish(undefined, false, { error });
      try {
        // A resumed session already holds the system text, tool instruction and history: send only what is new.
        const mode = resumeFrom ? "resume-delta" : "full-replay";
        const logBudget = (stats: AcpPromptStats) => debugProviderDiagnostic("agy-acp", "prompt-budget", { ...stats });
        const logDelivery = (stats: AcpPromptStats) => debugProviderDiagnostic("agy-acp", "prompt-delivery", { mode, ...stats });
        const resumePrefix = resumeFrom ? idleResumeClarification : undefined;
        idleResumeClarification = undefined;
        const prompt = resumeFrom
          ? acpPromptBlocks(resumeFrom.delta, false, resumePrefix, logBudget, logDelivery)
          : acpPromptBlocks(turn.prompt!, !systemOnSession, systemOnSession ? undefined : tools.instruction, logBudget, logDelivery);
        if (!allowsImage && prompt.some(block => block.type === "image")) {
          return finish(invalidRequest("unsupported_input_modality", "This ACP session did not advertise image input."));
        }
        const promptId = nextId++;
        promptIdSent = promptId;
        const promptLine = `${JSON.stringify(sessionPromptFrame(promptId, sessionId!, prompt))}\n`;
        if (Buffer.byteLength(promptLine, "utf8") > MAX_ACP_LINE_BYTES) {
          return finish(invalidRequest("unsupported_input_modality", "The ACP prompt exceeds the maximum frame size."));
        }
        const rotating = turn.sent.count > 0 && (turn.recovery === "rate-limit-429" || turn.recovery === "oauth-401");
        const decision = incoming.sendBudget?.reserveDispatch({ sendClass: rotating ? "auth-recovery" : "transient", targetKey: AGY_ACP_IDENTITY_URL });
        if (decision && !decision.allowed) return refuse(new SendBudgetExhaustedError());
        const permit = decision?.permit;
        const dispatch = async (): Promise<void> => {
          try {
            // Let the current stdout callback apply all decoded config updates before spending the permit.
            await Promise.resolve();
            if (settled) return;
            if (incoming.abortSignal?.aborted) return onAbort();
            if (!checkSelectedModel() || !checkSelectedThinking()) return;
            if (!stdin || stdin.destroyed || stdin.writableEnded) return fail("agy_acp_protocol", "prompt pipe closed");
            incoming.beforePhysicalSend?.();
            // Final login fence after pacing. Permit use, reporting and the pipe write
            // form one synchronous dispatch. Refusing after charging would count an unsent prompt.
            if (!turn.sameLogin()) return finish(changedLogin());
            if (permit && !permit.use()) return refuse(new SendBudgetExhaustedError());
            prompting = true;
            const ordinal = ++turn.sent.count;
            incoming.onPhysicalSend?.(ordinal > 1 && turn.recovery ? { ordinal, recovery: turn.recovery } : { ordinal });
            outstanding.set(promptId, "prompt");
            stdin.write(promptLine);
          } catch (error) {
            refuse(error);
          }
        };
        const sending = permit?.execute ? permit.execute(dispatch) : dispatch();
        void sending.catch(refuse).finally(() => permit?.release());
      } catch (error) {
        if (error instanceof UnsupportedAcpMedia) return finish(invalidRequest("unsupported_input_modality", error.message));
        refuse(error);
      }
    }

    let replayPreparing = false;
    function startFullReplay(): void {
      if (settled || replayPreparing) return;
      if (resumeFrom?.sessionId) idleReclaimedAgySessions.remove(profileKey, resumeFrom.sessionId);
      resumeFrom = undefined;
      suppressFalseRestartNotice = false;
      idleResumeClarification = undefined;
      sessionId = undefined;
      state = [];
      lastConfigOptions = undefined;
      target = undefined;
      modelSetterPending = false;
      replayPreparing = true;
      void (async () => {
        if (!turn.prompt) {
          turn.prompt = await fitImages(parsed, replayAbort.signal, { workBudget: turn.imageWorkBudget });
        }
        replayPreparing = false;
        if (settled) return;
        if (incoming.abortSignal?.aborted) return onAbort();
        startNewSession();
      })().catch(error => {
        replayPreparing = false;
        if (settled) return;
        if (incoming.abortSignal?.aborted) return onAbort();
        finish(invalidRequest("unsupported_input_modality", error instanceof UnsupportedAcpMedia ? error.message : "The inline images could not be prepared for the ACP prompt."));
      });
    }

    function settleCleanEndTurn(
      stopReason: Extract<ReturnType<typeof acpTerminal>, { kind: "done" }>["stopReason"],
      finalUsage: OcxUsage | undefined,
    ): void {
      if (!stopReason && invalidEnvelope.finish()) return finish(invalidRequest("agy_acp_upstream_invalid_argument", "Antigravity CLI (ACP) reported an invalid upstream request."));
      if (!stopReason && quotaBanner.finishAsQuotaExhausted()) return finish(quotaExhausted());
      if (tools.required) return fail("agy_acp_protocol", "required client tool was not called");
      if (!stopReason && refusedBuiltinPermission && !sawNonWhitespaceText) {
        return fail("agy_acp_cancelled", "built-in tool permission refused");
      }
      finish({ type: "done", ...(finalUsage ? { usage: finalUsage } : {}), ...(stopReason ? { stopReason } : {}) });
    }

    function onReply(
      kind: Pending,
      result: unknown,
      error: { code?: unknown; signInRequired?: boolean; recovery?: AgyRecoveryPlan } | undefined,
    ): void {
      if (error) {
        // Sign-in required always takes priority so auth recovery is never shadowed.
        if (error.code === ACP_AUTH_REQUIRED || error.signInRequired) return fail("agy_login_required");
        // A session agy no longer knows (or a corrupted resumed session) falls back to full replay in a new session.
        if (kind === "session/resume") {
          if (error.recovery?.retireSession) retireCurrentSession(resumeFrom?.sessionId);
          return startFullReplay();
        }
        const recovery = error.recovery;
        if (recovery) {
          if (recovery.kind === "corrupted_thinking_signature") {
            retireCurrentSession();
            return finish({ ...failure("agy_acp_protocol", "corrupted thinking signature; session retired"), retryable: true });
          }
          if (recovery.kind === "quota_exhausted") {
            return finish(quotaExhausted(recovery.resetAt));
          }
          if (recovery.kind === "transient_transport_drop" || recovery.kind === "overloaded") {
            const overloaded = recovery.kind === "overloaded";
            const event = { ...failure("agy_acp_protocol", overloaded ? "upstream overloaded" : "transient transport drop"), retryable: true };
            return finish(kind === "prompt" ? retryablePromptError(event, overloaded ? "transient-5xx" : "connection-reset") : event);
          }
        }
        const code = typeof error.code === "number" && Number.isSafeInteger(error.code) ? error.code : undefined;
        return fail("agy_acp_protocol", `${kind} failed${code !== undefined ? `, code ${code}` : ""}`);
      }
      const r = result && typeof result === "object" ? result as Record<string, unknown> : {};
      if (kind === "initialize") {
        if (r.protocolVersion !== 1) return fail("agy_acp_protocol", "initialize: unsupported protocol version");
        const caps = r.agentCapabilities as {
          promptCapabilities?: { image?: boolean };
          sessionCapabilities?: { systemPrompt?: unknown; resume?: unknown };
        } | undefined;
        allowsImage = caps?.promptCapabilities?.image === true;
        const systemMode = detectAcpSystemPromptMode(r.agentCapabilities);
        const system = [acpSystemText(parsed), tools.instruction].filter(Boolean).join("\n\n");
        systemOnSession = !!system && systemMode !== undefined;
        const resumeCap = caps?.sessionCapabilities?.resume;
        supportsResume = resumeCap === true || (!!resumeCap && typeof resumeCap === "object" && !Array.isArray(resumeCap));
        // A turn may carry no client tools, so every routed session drops agy's local built-ins. No setting changes this.
        startNewSession = () => request("session/new", id => sessionNewFrame(id, workspace.dir, systemOnSession ? system : undefined, tools.servers, systemMode, turn.version, RESTRICT_LOCAL_BUILTINS));
        if (resumeFrom && supportsResume) {
          request("session/resume", id => sessionResumeFrame(id, resumeFrom!.sessionId, workspace.dir, tools.servers, turn.version, RESTRICT_LOCAL_BUILTINS));
        } else if (resumeFrom) {
          startFullReplay();
        } else {
          startNewSession();
        }
        return;
      }
      if (kind === "session/new" || kind === "session/resume") {
        const returnedSessionId = typeof r.sessionId === "string" && r.sessionId ? r.sessionId : undefined;
        const fallbackResume = kind === "session/resume" && !live;
        // A cold resume that opened a different or unusable session did not restore the kept
        // conversation; replay the full request into a fresh session so earlier context survives.
        if (fallbackResume && returnedSessionId && returnedSessionId !== resumeFrom?.sessionId) {
          return startFullReplay();
        }
        const resolvedSessionId = returnedSessionId ?? (kind === "session/resume" ? resumeFrom?.sessionId : undefined);
        if (!resolvedSessionId) return fail("agy_acp_protocol", `${kind}: no session`);
        const initialState = parseConfigOptions(r.configOptions);
        if (!initialState || (fallbackResume && initialState.length === 0)) {
          if (fallbackResume) return startFullReplay();
          return fail("agy_acp_unsupported_selection");
        }
        const proof = proveModel(initialState, "initial", requested);
        if (!proof.ok) {
          if (proof.reason === "no_selector" || proof.reason === "ambiguous_selector") {
            if (fallbackResume) return startFullReplay();
            return fail("agy_acp_unsupported_selection");
          }
          if (proof.reason === "unknown_current") {
            if (fallbackResume) return startFullReplay();
            return fail("agy_acp_model_unproven");
          }
          if (proof.reason === "requested_not_offered" || proof.reason === "requested_ambiguous") {
            return finish(invalidRequest("agy_acp_model_not_offered", "The requested model is not offered by this Antigravity CLI."));
          }
          return fail("agy_acp_model_unproven");
        }
        sessionId = resolvedSessionId;
        if (
          kind === "session/resume"
          && !live
          && resumeFrom?.sessionId === resolvedSessionId
          && idleReclaimedAgySessions.take(profileKey, resolvedSessionId)
        ) {
          suppressFalseRestartNotice = true;
          idleResumeClarification = AGY_IDLE_RESUME_CLARIFICATION;
        }
        state = initialState;
        lastConfigOptions = r.configOptions;
        target = proof.target;
        if (currentSelection(proof.selector)?.value !== target!.value) {
          modelSetterPending = true;
          request("set_model", id => setConfigOptionFrame(id, sessionId!, proof.selector.id, target!.value));
          return;
        }
        return afterModelSelected();
      }
      if (kind === "set_model") {
        modelSetterPending = false;
        if (!adoptState(r.configOptions)) return;
        return afterModelSelected();
      }
      if (kind === "set_thought") {
        if (!adoptState(r.configOptions)) return;
        return sendPrompt();
      }
      // prompt
      promptReplied = true;
      promptReplyUsage = mapAcpUsage(r.usage) ?? promptReplyUsage;
      const finalUsage = promptReplyUsage ?? provisionalUsage;
      const terminal = acpTerminal(r.stopReason, incoming.abortSignal?.aborted === true);
      if (terminal.kind === "aborted") return finish(undefined, true);
      if (terminal.kind === "error") {
        // agy can acknowledge our cancelled permission in the same read as its captured call.
        if (terminal.code === "agy_acp_cancelled" && pendingTool && permissionCancelledCalls.has(pendingTool.id)) {
          deferredPromptOutcome = { kind: "cancelled" };
          return;
        }
        return fail(terminal.code);
      }
      if (terminal.kind === "refusal") return finish({ type: "incomplete", reason: "content_filter", retryable: false, usage: finalUsage });
      if (pendingTool) {
        deferredPromptOutcome = { kind: "done", stopReason: terminal.stopReason, usage: promptReplyUsage };
        return; // The captured call settles after this batch of frames.
      }
      settleCleanEndTurn(terminal.stopReason, finalUsage);
    }

    function schedulePendingToolSettle(): void {
      if (pendingToolSettleScheduled) return;
      pendingToolSettleScheduled = true;
      queueMicrotask(() => {
        pendingToolSettleScheduled = false;
        if (settled || incoming.abortSignal?.aborted) return;
        if (pendingTool) {
          if (!checkSelectedModel() || !checkSelectedThinking()) return;
          const toolUsage = provisionalUsage ?? promptReplyUsage;
          finish({ type: "done", stopReason: "tool_use", endTurn: false, usage: toolUsage });
          return;
        }
        const deferred = deferredPromptOutcome;
        deferredPromptOutcome = undefined;
        if (!deferred) return;
        if (deferred.kind === "cancelled") return fail("agy_acp_cancelled");
        settleCleanEndTurn(deferred.stopReason, deferred.usage ?? provisionalUsage);
      });
    }

    function captureClientCall(call: unknown, permission = false): boolean {
      if (!prompting || settled || incoming.abortSignal?.aborted) return false;
      const record = call && typeof call === "object" ? call as Record<string, unknown> : undefined;
      const id = typeof record?.toolCallId === "string" ? record.toolCallId : undefined;
      const status = record?.status;
      if (id && rejectedToolCalls.has(id)) return true;
      if (id && pendingTool && id !== pendingTool.id) {
        if (status === "failed" || (status === "cancelled" && !permissionCancelledCalls.has(id))) {
          rejectedToolCalls.add(id);
          permissionCancelledCalls.delete(id);
          if (batchIds.delete(id)) {
            const idx = batchTools.findIndex(item => item.id === id);
            if (idx >= 0) batchTools.splice(idx, 1);
          }
          return true;
        }
        if (batchIds.has(id)) {
          if (permission) permissionCancelledCalls.add(id);
          return true;
        }
        if (promptReplied) return true;
        // A sibling call from the same model step, possibly in the same stdout chunk as the first.
        const sib = tools.capture(call, true);
        if (sib) {
          if (permission) permissionCancelledCalls.add(id);
          batchIds.add(id);
          batchTools.push(sib);
        }
        return true;
      }
      if (id) {
        if (status === "failed" || (status === "cancelled" && !permissionCancelledCalls.has(id))) {
          rejectedToolCalls.add(id);
          permissionCancelledCalls.delete(id);
          if (pendingTool?.id === id) {
            pendingTool = batchTools.shift();
            if (pendingTool) {
              batchIds.delete(pendingTool.id);
              schedulePendingToolSettle();
            }
          }
          return true;
        }
      }
      if (deferredPromptOutcome) return false;
      const captured = tools.capture(call);
      if (!captured || !checkSelectedModel()) return false;
      if (permission && (!pendingTool || pendingTool.id === captured.id)) {
        permissionCancelledCalls.add(captured.id);
      }
      if (pendingTool) return true;
      invalidEnvelope.flush();
      quotaBanner.onNonTextActivity();
      pendingTool = captured;
      schedulePendingToolSettle();
      return true;
    }

    function handle(raw: unknown): void {
      const frame = classifyFrame(raw);
      if (frame.kind === "invalid") return fail("agy_acp_protocol", "malformed frame");
      if (frame.kind === "request") {
        const params = frame.params as { sessionId?: unknown; toolCall?: unknown } | undefined;
        send(frame.method === "session/request_permission" ? permissionCancelledFrame(frame.id) : methodNotFoundFrame(frame.id));
        if (frame.method === "session/request_permission" && sessionId && params?.sessionId === sessionId) {
          if (!captureClientCall(params.toolCall, true) && prompting) {
            refusedBuiltinPermission = true;
          }
        }
        return;
      }
      if (frame.kind === "response") {
        const kind = outstanding.get(frame.id);
        if (!kind) return fail("agy_acp_protocol", "unexpected reply");
        outstanding.delete(frame.id);
        return onReply(kind, frame.result, frame.error);
      }
      if (frame.method !== "session/update") return;
      const params = frame.params as { sessionId?: unknown; update?: Record<string, unknown> } | undefined;
      if (!sessionId || params?.sessionId !== sessionId) return;
      const update = params.update;
      if (!update || typeof update !== "object") return;
      if (update.sessionUpdate === "config_option_update") {
        if (!adoptState(update.configOptions)) return;
        if (target && !checkSelectedModel()) return;
        if (prompting) emit({ type: "heartbeat" });
        return;
      }
      if (!prompting) return;
      if (update.sessionUpdate === "usage_update") {
        const nextUsage = mapAcpUsageUpdate(update, provisionalUsage);
        if (nextUsage) provisionalUsage = nextUsage;
        emit({ type: "heartbeat" });
        return;
      }
      if (suppressFalseRestartNotice && isFalseServerRestartNotice(update)) {
        return;
      }
      if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") invalidEnvelope.flush();
      if ((update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")
        && captureClientCall(update)) return;
      for (const event of acpUpdateToEvents(update)) {
        if (event.type !== "text_delta" && event.type !== "thinking_delta") {
          emit(event);
          continue;
        }
        if (event.type === "text_delta") {
          if (event.text.trim()) sawNonWhitespaceText = true;
          if (!invalidEnvelope.pushText(event.text)) emit({ type: "heartbeat" });
          continue;
        }
        invalidEnvelope.flush();
        quotaBanner.onNonTextActivity();
        if (!output.push("thinking_delta", event.thinking)) emit({ type: "heartbeat" });
      }
    }

    function flush(rawLine: string): void {
      if (Buffer.byteLength(rawLine, "utf8") > MAX_ACP_LINE_BYTES) return fail("agy_acp_protocol", "frame over the line limit");
      const line = rawLine.trim();
      if (!line || settled) return;
      let parsedFrame: unknown;
      try { parsedFrame = JSON.parse(line); } catch {
        // Banner text before the first frame is tolerated; after it, a bad line is corruption.
        if (sawFrame || line.startsWith("{")) fail("agy_acp_protocol", "malformed frame");
        return;
      }
      sawFrame = true;
      try {
        handle(parsedFrame);
      } catch {
        fail("agy_acp_protocol", "malformed frame");
      }
    }

    incoming.abortSignal?.addEventListener("abort", onAbort, { once: true });
    // Per-turn listeners are named so a kept-alive process can drop them and serve the next turn.
    const onChildError = (error: NodeJS.ErrnoException): void => {
      spawnFailed = agySpawnCreatedNoProcess(child, error);
      fail("agy_acp_unavailable", AGY_INSTALL_HINT);
    };
    const onChildClose = (code: number | null): void => {
      if (settled) return;
      flush(buffer);
      buffer = "";
      if (settled) return;
      if (!stdin || !stdout || !stderr) return fail("agy_acp_unavailable", AGY_INSTALL_HINT);
      fail("agy_acp_protocol", `exited before answering${typeof code === "number" ? `, exit code ${code}` : ""}`);
    };
    const onStdoutData = (chunk: string): void => {
      if (settled) return;
      totalBytes += Buffer.byteLength(chunk, "utf8");
      if (totalBytes > MAX_ACP_TOTAL_BYTES) return fail("agy_acp_protocol", "output over the turn limit");
      buffer += chunk;
      let index: number;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        flush(line);
        if (settled) return;
      }
      if (Buffer.byteLength(buffer, "utf8") > MAX_ACP_LINE_BYTES) fail("agy_acp_protocol", "frame over the line limit");
    };
    const onStdoutEnd = (): void => {
      const tail = buffer;
      buffer = "";
      flush(tail);
      if (!settled) fail("agy_acp_protocol", "stdout ended before answering");
    };
    detachTurn = () => {
      child.off("error", onChildError);
      child.off("close", onChildClose);
      stdout?.off("data", onStdoutData);
      stdout?.off("end", onStdoutEnd);
    };
    child.on("error", onChildError);
    child.on("close", onChildClose);
    if (!stdin || !stdout || !stderr) return finished; // Bun can report spawn errors asynchronously.
    if (!live) {
      // Once per process: these outlive the turn when the process is kept alive.
      child.on("error", () => {});
      stdin.on("error", () => {});
      const scanStderr = createHarnessFailureScanner(action => { stderrState.failed = true; stderrState.onFailure(action); });
      stderr.on("data", scanStderr);
      stdout.setEncoding("utf8");
    }
    stdout.on("data", onStdoutData);
    stdout.on("end", onStdoutEnd);

    if (incoming.abortSignal?.aborted) onAbort();
    // A live process already holds this session: continue as if session/resume had just answered.
    else if (live && resumeFrom) onReply("session/resume", { sessionId: resumeFrom.sessionId, configOptions: live.configOptions }, undefined);
    else request("initialize", id => initializeFrame(id, deps.clientVersion ?? process.env.OPENCODEX_VERSION ?? "0.0.0"));
    await finished;
  }
}
