/**
 * Held Cursor runs (#8986): keep a Grok 4.6/4.7 run open across a client tool round trip and answer
 * the pending exec with a real `mcpResult` on the same stream, instead of ending the run and opening a
 * new one whose continuation reads to the model like a new user turn.
 *
 * Off by default (`OPENCODEX_CURSOR_HELD_RUN=1` enables it). A held run is matched to the next request
 * only when that request carries a text result for every pending call of the same account,
 * conversation and model; anything else closes the held run and replays history as before.
 */
import { createHash } from "node:crypto";
import { create } from "@bufbuild/protobuf";
import { parseCursorVariantId } from "./catalog";
import { decodeCursorCallId } from "./call-id";
import { McpResultSchema, type ExecServerMessage, type McpResult } from "./gen/agent_pb";
import { activePromptText, cursorToolResultPart } from "./protobuf-request";
import { cursorToolsForActivePrompt } from "./tool-guidance";
import { cursorRequestAdvertisesApplyPatch, cursorRequestUsesCodeMode } from "./tool-naming";
import { effectiveCursorNativeExecAllow } from "./exec-policy";
import { resolveMcpServers } from "./mcp-config";
import { registerAsyncOptionalShutdownHook } from "../../lib/optional-shutdown-hooks";
import { isPinnedHttp1 } from "../../lib/upstream-http-version";
import type { CursorRunRequest } from "./types";
import type { OcxProviderConfig, OcxToolResultMessage } from "../../types";
import type { CursorTransport, CursorTransportFactoryInput } from "./transport";
import type { HeldCursorResume } from "./held-run-transport";

export const CURSOR_HELD_RUN_ENV = "OPENCODEX_CURSOR_HELD_RUN";
export const HELD_RUN_IDLE_LEASE_MS = 10 * 60_000;
export const HELD_RUN_MAX = 24;
const HELD_RUN_BASES = new Set(["grok-4.6", "grok-4.7"]);

/** A client tool exec Cursor is waiting on: both exec ids are echoed, `callId` is the id the client saw. */
export interface HeldCursorExec {
  id: number;
  execId: string;
  callId: string;
}

/** The pending exec for a bridged client tool call, keyed by the call id the client was given. */
export function heldCursorExecFrom(execMsg: ExecServerMessage): HeldCursorExec {
  const toolCallId = execMsg.message.case === "mcpArgs" ? execMsg.message.value.toolCallId : "";
  return { id: execMsg.id, execId: execMsg.execId, callId: toolCallId || `exec_${execMsg.id}` };
}

/** Whether this wire model may hold its run: the switch is on and the catalog base is Grok 4.6 or 4.7. */
export function cursorHeldRunEnabled(modelId: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env[CURSOR_HELD_RUN_ENV] !== "1") return false;
  const parsed = parseCursorVariantId(modelId);
  return parsed.known && HELD_RUN_BASES.has(parsed.baseId);
}

/** Account, conversation and credential together: another account or conversation never resumes a run. */
export function cursorHeldRunKey(identityScope: string, conversationId: string, token: string): string {
  const credential = createHash("sha256").update(token).digest("hex").slice(0, 16);
  return `${identityScope}\u0000${conversationId}\u0000${credential}`;
}

function textOnlyResult(message: OcxToolResultMessage): boolean {
  if (message.containsEncryptedContent) return false;
  if (typeof message.content === "string") return true;
  return message.content.every(part => part.type === "text");
}

/**
 * The `mcpResult` for every pending exec, in parked exec order, or undefined when the request is not an
 * exact continuation: its trailing tool results must answer exactly the pending call ids (any order),
 * follow the assistant message that made those calls, and carry text only.
 */
export function matchHeldRunResults(
  request: CursorRunRequest,
  pending: readonly HeldCursorExec[],
): Array<{ exec: HeldCursorExec; result: McpResult }> | undefined {
  const raw = request.rawMessages ?? [];
  let start = raw.length;
  while (start > 0 && raw[start - 1]!.role === "toolResult") start--;
  const results = raw.slice(start) as OcxToolResultMessage[];
  if (pending.length === 0 || results.length !== pending.length) return undefined;
  const byId = new Map(results.map(result => [decodeCursorCallId(result.toolCallId), result]));
  if (byId.size !== results.length) return undefined;
  const assistant = raw[start - 1];
  if (!assistant || assistant.role !== "assistant") return undefined;
  const calls = new Set(assistant.content.flatMap(part => part.type === "toolCall" ? [decodeCursorCallId(part.id)] : []));
  if (calls.size !== pending.length || pending.some(exec => !calls.has(exec.callId))) return undefined;
  const codeMode = cursorRequestUsesCodeMode(
    cursorToolsForActivePrompt(request.tools, activePromptText(request), request.toolChoice),
    request.toolChoice,
  );
  const matched: Array<{ exec: HeldCursorExec; result: McpResult }> = [];
  for (const exec of pending) {
    const message = byId.get(exec.callId);
    if (!message || !textOnlyResult(message)) return undefined;
    // The same McpSuccess the replay path builds: normalized text and the tool's own isError.
    const part = cursorToolResultPart(message, codeMode);
    if (part.result.case !== "success") return undefined;
    matched.push({ exec, result: create(McpResultSchema, { result: { case: "success", value: part.result.value } }) });
  }
  return matched;
}

/** A held run whose stream was gone before any `mcpResult` byte left; the request is replayed. */
export class HeldCursorRunGoneError extends Error {
  readonly code = "cursor_held_run_gone";
  constructor() {
    super("The held Cursor run was gone before the tool results were sent");
    this.name = "HeldCursorRunGoneError";
  }
}

/** What the registry and the request factory need from a parked transport. */
export interface HeldCursorRunOwner extends CursorTransport {
  closeHeld(): Promise<void>;
  armHeldRun(key: string, modelId: string, policy: string): void;
  adoptHeldRun(input: CursorTransportFactoryInput, resume: HeldCursorResume): CursorTransport;
}

function isHeldRunCapable(transport: CursorTransport): transport is HeldCursorRunOwner {
  return typeof (transport as Partial<HeldCursorRunOwner>).armHeldRun === "function";
}

function heldRunTools(request: CursorRunRequest) {
  if (!request.tools?.length) return [];
  return cursorToolsForActivePrompt(request.tools, activePromptText(request), request.toolChoice) ?? [];
}

/** Image preparation can rewrite prompt text; both requests share the same tool objects. */
export function sameHeldRunToolSelection(before: CursorRunRequest, prepared: CursorRunRequest): boolean {
  const initial = heldRunTools(before);
  const actual = heldRunTools(prepared);
  return initial === actual || (initial.length === actual.length && initial.every((tool, index) => tool === actual[index]));
}

// The live connection owns its original executors, MCP manager and advertised catalog.
// Retain only a digest: server definitions can contain private headers and environment values.
function heldRunPolicy(input: CursorTransportFactoryInput, request: CursorRunRequest): string | undefined {
  const { provider } = input;
  try {
    const servers = resolveMcpServers(provider);
    const desktop = provider.desktopExecutor;
    const hash = createHash("sha256").update(JSON.stringify([
      provider.baseUrl || null,
      effectiveCursorNativeExecAllow(provider, input.requestDeclaresFullAccess === true),
      desktop?.computerUseCommand || desktop?.recordScreenCommand ? desktop : null,
      servers,
      servers.length ? [provider.mcpMaxTools, provider.mcpMaxSchemaBytes, provider.mcpMaxResultBytes] : null,
      request.toolChoice ?? "auto", request.parallelToolCalls === true, request.suppressDefaultCursorToolCatalog === true,
      cursorRequestAdvertisesApplyPatch(request.tools, request.toolChoice),
    ]));
    // Hash one definition at a time rather than materializing another copy of the complete catalog.
    for (const tool of heldRunTools(request)) hash.update("\0").update(JSON.stringify(tool));
    return hash.digest("hex");
  } catch {
    // If this input cannot be compared, keep it on the ordinary fresh-transport path.
    return undefined;
  }
}

/**
 * The transport factory for one request. With held runs off, for an ineligible model or a pinned
 * HTTP/1.1 provider it is the factory unchanged. Otherwise every new transport is armed to park, and
 * the first attempt continues the parked run this request answers; a parked run it does not answer
 * exactly is closed and the request replays history as before.
 */
export function cursorHeldRunTransportFactory(
  makeTransport: (input: CursorTransportFactoryInput) => CursorTransport,
  request: CursorRunRequest,
  provider: OcxProviderConfig,
  token: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): (input: CursorTransportFactoryInput) => CursorTransport {
  if (!token || !cursorHeldRunEnabled(request.modelId, env) || isPinnedHttp1(provider.upstreamHttpVersion)) return makeTransport;
  const key = cursorHeldRunKey(request._cursorIdentityScope?.trim() || "local", request.conversationId, token);
  // The parked run is taken only when the first attempt actually builds its transport: an attempt the
  // retry wrapper refuses first (abort, exhausted send budget) leaves it parked under its lease.
  let firstAttempt = true;
  return input => {
    const policy = heldRunPolicy(input, request);
    if (firstAttempt) {
      firstAttempt = false;
      const entry = takeHeldCursorRun(key);
      if (entry) {
        let results: ReturnType<typeof matchHeldRunResults>;
        try {
          results = policy !== undefined && entry.policy === policy && entry.modelId === request.modelId
            ? matchHeldRunResults(request, entry.pending) : undefined;
        } catch {
          results = undefined;
        }
        if (results) {
          return entry.owner.adoptHeldRun(input, { results });
        }
        void entry.owner.closeHeld().catch(() => undefined);
      }
    }
    const transport = makeTransport(input);
    if (policy !== undefined && isHeldRunCapable(transport)) transport.armHeldRun(key, request.modelId, policy);
    return transport;
  };
}

export interface HeldCursorRunEntry {
  owner: HeldCursorRunOwner;
  pending: HeldCursorExec[];
  modelId: string;
  policy: string;
}

interface Slot extends HeldCursorRunEntry {
  timer: ReturnType<typeof setTimeout>;
  parkedAt: number;
}

const held = new Map<string, Slot>();
let shutdownRegistered = false;

function closeSlot(slot: Slot): Promise<void> {
  clearTimeout(slot.timer);
  return slot.owner.closeHeld().catch(() => undefined);
}

function registerShutdown(): void {
  if (shutdownRegistered) return;
  shutdownRegistered = true;
  registerAsyncOptionalShutdownHook(
    "cursor-held-runs",
    async () => {
      const slots = [...held.values()];
      held.clear();
      await Promise.all(slots.map(closeSlot));
    },
    () => {
      for (const slot of held.values()) void closeSlot(slot);
      held.clear();
    },
  );
}

/** Park a run; an older run for the key and, past the cap, the oldest run are closed. */
export function parkHeldCursorRun(key: string, entry: HeldCursorRunEntry, now = Date.now()): void {
  registerShutdown();
  const previous = held.get(key);
  if (previous) {
    held.delete(key);
    void closeSlot(previous);
  }
  while (held.size >= HELD_RUN_MAX) {
    let oldestKey: string | undefined;
    let oldest = Infinity;
    for (const [candidate, slot] of held) {
      if (slot.parkedAt < oldest) { oldest = slot.parkedAt; oldestKey = candidate; }
    }
    if (oldestKey === undefined) break;
    const slot = held.get(oldestKey)!;
    held.delete(oldestKey);
    void closeSlot(slot);
  }
  const timer = setTimeout(() => {
    const slot = held.get(key);
    if (slot?.owner !== entry.owner) return;
    held.delete(key);
    void closeSlot(slot);
  }, HELD_RUN_IDLE_LEASE_MS);
  (timer as { unref?: () => void }).unref?.();
  held.set(key, { ...entry, timer, parkedAt: now });
}

/** Remove and return the held run for a key; a second or concurrent continuation finds nothing. */
export function takeHeldCursorRun(key: string): HeldCursorRunEntry | undefined {
  const slot = held.get(key);
  if (!slot) return undefined;
  held.delete(key);
  clearTimeout(slot.timer);
  return { owner: slot.owner, pending: slot.pending, modelId: slot.modelId, policy: slot.policy };
}

/** Drop a parked run the stream itself ended (the owner already tears down). */
export function forgetHeldCursorRun(owner: HeldCursorRunOwner): void {
  for (const [key, slot] of held) {
    if (slot.owner !== owner) continue;
    held.delete(key);
    clearTimeout(slot.timer);
  }
}

export function heldCursorRunCountForTests(): number {
  return held.size;
}

export async function resetHeldCursorRunsForTests(): Promise<void> {
  const slots = [...held.values()];
  held.clear();
  await Promise.all(slots.map(closeSlot));
}
