/**
 * Drives acp-core the way an ACP adapter does, one call per client request. Children are real
 * processes, see agent.ts.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  NdjsonLineDecoder,
  acpAgentSupportsHttpMcp,
  acpSessionUpdateToEvents,
  buildAcpPromptBlocks,
  buildInitializeFrame,
  buildSessionNewFrame,
  buildSessionPromptFrame,
  createAcpAccountSwitchGuard,
  createAcpSessionPool,
  createPrivateTurnWorkspace,
  defaultAcpSpawn,
  openAcpToolBridge,
  parkAcpTurn,
  reapAcpProcessTree,
  releaseAcpLiveChild,
  type AcpAccountSwitchGuard,
  type AcpAttachStdout,
  type AcpLiveChildHandle,
  type AcpParkTurnOptions,
  type AcpParkedCall,
  type AcpParkedResumption,
  type AcpParkedSessionHooks,
  type AcpParkedTurn,
  type AcpResumeOwner,
  type AcpSwitchDecision,
  type AcpToolBridge,
  type AcpToolBridgeOptions,
  type AcpTurnWorkspace,
  type ClassifiedAcpFrame,
  type JsonRpcFrame,
  type JsonRpcId,
} from "../../../src/adapters/acp-core";
import type { AdapterEvent, OcxMessage, OcxParsedRequest } from "../../../src/types";

export interface AgentCall { tool: string; args?: Record<string, unknown>; delayMs?: number; giveUpMs?: number }
export type AgentStep =
  | { text: string }
  | { think: string }
  | { waitMs: number }
  | { calls: AgentCall[] }
  | { startCall: AgentCall }
  | { flood: number }
  | { request: string }
  /** Refuse with a quota error, only when the prompt contains the given text if one is set. */
  | { refuse: true; lateText?: string; whenPromptHas?: string };

export interface AgentScript {
  name?: string;
  prompts: AgentStep[][];
  /** Confirm a cancellation at once (default), after the open calls returned, or never. */
  onCancel?: "ack" | "after_calls" | "ignore";
}

export interface AgentLogEntry {
  pid: number;
  agent?: string;
  method?: string;
  prompt?: string;
  reply?: unknown;
  callFailed?: string;
  result?: { tool: string; args: Record<string, unknown>; text: string; isError: boolean };
}

export interface RequestResult {
  events: AdapterEvent[];
  /** Accounts that ran an attempt, in order. */
  accounts: string[];
  decisions: AcpSwitchDecision[];
  resumption?: AcpParkedResumption["kind"];
  /** The turn this request left waiting. */
  parked?: AcpParkedTurn;
  bridge?: AcpToolBridge;
  pid?: number;
}

export const TOOLS = ["read", "shell"].map(name => ({ name, description: name, inputSchema: { type: "object" } }));
export const QUOTA_ERROR: AdapterEvent = { type: "error", status: 429, errorType: "rate_limit_error", code: "quota", message: "Out of quota." };
const SERVER = "opencodex";
const IDENTITY = { model: "m", systemKey: "sys", toolsKey: "tools", executableIdentity: "exe" };

export function newOwner(key = crypto.randomUUID()): { owner: AcpResumeOwner; abort: () => void } {
  const lifetime = new AbortController();
  return { owner: { key, signal: lifetime.signal }, abort: () => lifetime.abort() };
}

export function requestOf(messages: OcxMessage[]): OcxParsedRequest {
  return { modelId: "m", context: { messages }, options: {} } as unknown as OcxParsedRequest;
}

export const user = (text: string): OcxMessage => ({ role: "user", content: text, timestamp: 1 });

export function callsOf(events: readonly AdapterEvent[]): { id: string; name: string; args: Record<string, unknown> }[] {
  const calls: { id: string; name: string; args: Record<string, unknown> }[] = [];
  for (const event of events) {
    if (event.type === "tool_call_start") calls.push({ id: event.id, name: event.name, args: {} });
    else if (event.type === "tool_call_delta") calls.at(-1)!.args = JSON.parse(event.arguments);
  }
  return calls;
}

export const textOf = (events: readonly AdapterEvent[]): string =>
  events.map(event => event.type === "text_delta" ? event.text : "").join("");

/** What the client sends next: its history, the reply it received, and a result for each call. */
export function followUp(
  previous: OcxParsedRequest,
  events: readonly AdapterEvent[],
  results: (name: string, args: Record<string, unknown>) => string | undefined,
  extra: OcxMessage[] = [],
): OcxParsedRequest {
  const calls = callsOf(events);
  const text = textOf(events);
  return requestOf([
    ...previous.context.messages,
    {
      role: "assistant",
      content: [
        ...(text ? [{ type: "text" as const, text }] : []),
        ...calls.map(call => ({ type: "toolCall" as const, id: call.id, name: call.name, arguments: call.args })),
      ],
      timestamp: 2,
    } as OcxMessage,
    ...calls.flatMap(call => {
      const content = results(call.name, call.args);
      return content === undefined ? [] : [{ role: "toolResult" as const, toolCallId: call.id, toolName: call.name, content, isError: false, timestamp: 3 }];
    }),
    ...extra,
  ]);
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function until(check: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > end) throw new Error("Timed out waiting for " + label);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

export interface DriverOptions {
  /** One script per account, in the order in which the accounts are tried. */
  accounts: Record<string, AgentScript>;
  pool?: AcpParkedSessionHooks;
  park?: Partial<Pick<AcpParkTurnOptions, "clientTimeoutMs" | "maxParkMs" | "settleGraceMs" | "answerAgentRequest" | "now">>;
  bridge?: Partial<AcpToolBridgeOptions>;
}

export interface RequestOptions {
  signal?: AbortSignal;
  /** Ignore the pinned account and use this one. */
  account?: string;
  /** Runs after the parked turn was claimed and before the child is taken over. */
  beforeHandoff?: (resumption: AcpParkedResumption | undefined) => void | Promise<void>;
  /** Runs once the calls were emitted, before the turn is parked. */
  beforePark?: (bridge: AcpToolBridge, child: AcpLiveChildHandle["child"]) => void | Promise<void>;
}

export function createDriver(options: DriverOptions) {
  const scratch = mkdtempSync(join(tmpdir(), "ocx-acp-parked-"));
  const logFile = join(scratch, "agent.jsonl");
  const names = Object.keys(options.accounts);
  const pids: number[] = [];
  const parkedReleases: string[] = [];
  const newPool = () => createAcpSessionPool({ onParkedRelease: reason => parkedReleases.push(reason), ...options.pool });
  let pool = newPool();

  const entries = (): AgentLogEntry[] => {
    try {
      return readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as AgentLogEntry);
    } catch {
      return [];
    }
  };

  async function start(account: string): Promise<{ live: AcpLiveChildHandle; workspace: AcpTurnWorkspace }> {
    const workspace = await createPrivateTurnWorkspace({ home: join(scratch, "home"), prefix: "ocx-acp-parked-ws-", label: "Test ACP" });
    const child = defaultAcpSpawn(process.execPath, [join(import.meta.dir, "agent.ts")], {
      cwd: scratch,
      env: {
        ...process.env as Record<string, string>,
        NO_PROXY: "127.0.0.1",
        no_proxy: "127.0.0.1",
        ACP_AGENT_LOG: logFile,
        ACP_AGENT_SCRIPT: JSON.stringify({ name: account, ...options.accounts[account] }),
      },
    });
    child.on("error", () => {});
    child.stdin?.on("error", () => {});
    pids.push(child.pid!);
    return {
      workspace,
      live: {
        child, nextId: 1, modes: undefined, allowsImage: true, supportsResume: false, supportsLoad: false,
        toolsKey: IDENTITY.toolsKey, executableIdentity: IDENTITY.executableIdentity, profileKey: "profile:" + account,
        seenToolCalls: new Set(),
        claim: () => undefined,
        release: () => reapAcpProcessTree(child, { label: "Test ACP", graceMs: 100, reapTimeoutMs: 5_000 }),
      },
    };
  }

  async function attempt(
    owner: AcpResumeOwner, parsed: OcxParsedRequest, account: string, resumption: AcpParkedResumption | undefined,
    guard: AcpAccountSwitchGuard, result: RequestResult, requestOptions: RequestOptions,
  ): Promise<"done" | "rate_limited"> {
    const emit = guard.begin(account);
    result.accounts.push(account);
    let session = resumption?.kind === "in_place" || resumption?.kind === "rehydrate" ? resumption : undefined;
    let decoder = new NdjsonLineDecoder();
    let live!: AcpLiveChildHandle;
    let workspace!: AcpTurnWorkspace;
    let bridge: AcpToolBridge | undefined;
    let sessionId = "";
    let promptId: JsonRpcId | undefined;
    let finish!: (outcome: "done" | "rate_limited") => void;
    const finished = new Promise<"done" | "rate_limited">(resolve => { finish = resolve; });

    const write = (frame: JsonRpcFrame): void => void live.child.stdin?.write(JSON.stringify(frame) + "\n");
    const detach = (): void => {
      live.child.stdout?.off("data", onData);
      live.child.off("close", onClose);
      requestOptions.signal?.removeEventListener("abort", onAbort);
      bridge?.setBatchHandler(undefined);
    };
    let over = false;
    const stop = async (outcome: "done" | "rate_limited", event?: AdapterEvent): Promise<void> => {
      if (over) return;
      over = true;
      detach();
      await releaseAcpLiveChild(live).catch(() => {});
      await workspace.remove().catch(() => {});
      if (event) emit(event);
      finish(outcome);
    };
    const onClose = (): void => void stop("done", { type: "error", message: "agent exited" });
    const onAbort = (): void => void stop("done");

    const onCalls = async (calls: readonly AcpParkedCall[]): Promise<void> => {
      for (const call of calls) {
        emit({ type: "tool_call_start", id: call.callId, name: call.name });
        emit({ type: "tool_call_delta", arguments: JSON.stringify(call.arguments) });
        emit({ type: "tool_call_end" });
      }
      await requestOptions.beforePark?.(bridge!, live.child);
      if (over) return;
      over = true;
      detach();
      const turn = parkAcpTurn({ live, bridge: bridge!, guard, sessionId, promptId: promptId!, calls, decoder, ...options.park });
      result.parked = turn;
      result.decisions.push(guard.authorizeSwitch("rate_limited"));
      pool.park({ owner, turn, live, workspace, ...IDENTITY, profileKey: live.profileKey, historyMessages: parsed.context.messages });
      emit({ type: "done", stopReason: "tool_use" });
      finish("done");
    };

    const prompt = (request: OcxParsedRequest): void => {
      promptId = live.nextId++;
      write(buildSessionPromptFrame(promptId, sessionId, buildAcpPromptBlocks(request, { includeSystem: false })));
    };

    const onFrame = (frame: ClassifiedAcpFrame): void => {
      if (frame.kind === "notification") {
        for (const event of acpSessionUpdateToEvents((frame.params as { update: Record<string, unknown> }).update)) emit(event);
      } else if (frame.kind === "response" && frame.id === "init") {
        if (!acpAgentSupportsHttpMcp((frame.result as { agentCapabilities?: unknown }).agentCapabilities)) throw new Error("no http mcp");
        bridge = openAcpToolBridge({ serverName: SERVER, tools: TOOLS, batchQuietMs: 40, ...options.bridge });
        live.toolBridge = bridge;
        result.bridge = bridge;
        bridge.setBatchHandler(calls => void onCalls(calls));
        write(buildSessionNewFrame("new", workspace.dir, { mcpServers: [bridge.mcpServer] }));
      } else if (frame.kind === "response" && frame.id === "new") {
        sessionId = (frame.result as { sessionId: string }).sessionId;
        prompt(parsed);
      } else if (frame.kind === "response" && frame.id === promptId) {
        if (frame.error) void stop("rate_limited");
        else void stop("done", { type: "done" });
      }
    };
    function onData(chunk: Buffer | string): void {
      for (const frame of decoder.push(chunk).frames) if (!over) onFrame(frame);
    }
    const listen = (): void => {
      result.pid = live.child.pid;
      live.child.stdout?.on("data", onData);
      live.child.once("close", onClose);
      requestOptions.signal?.addEventListener("abort", onAbort, { once: true });
    };

    if (session) {
      ({ live, workspace, sessionId } = session);
      bridge = live.toolBridge!;
      result.bridge = bridge;
      const attach: AcpAttachStdout = handoff => {
        decoder = handoff.decoder;
        if (session?.kind === "in_place") promptId = session.promptId;
        listen();
        bridge!.setBatchHandler(calls => void onCalls(calls));
        for (const frame of handoff.frames) onFrame(frame);
      };
      const taken = session.kind === "in_place" ? session.deliver(attach) : session.claim(attach);
      if (taken && session.kind === "rehydrate") prompt(session.delta);
      if (!taken) session = undefined;
    }
    if (!session) {
      ({ live, workspace } = await start(account));
      listen();
      if (requestOptions.signal?.aborted) onAbort();
      else write(buildInitializeFrame("init", "test"));
    }
    return finished;
  }

  return {
    pids,
    parkedReleases,
    entries,
    pool: () => pool,
    /** Model a restarted proxy. The old pool and its children are gone. */
    async restart(): Promise<void> {
      await pool.clear();
      pool = newPool();
    },
    async request(owner: AcpResumeOwner, parsed: OcxParsedRequest, requestOptions: RequestOptions = {}): Promise<RequestResult> {
      const result: RequestResult = { events: [], accounts: [], decisions: [] };
      const guard = createAcpAccountSwitchGuard({ emit: event => result.events.push(event) });
      let account = requestOptions.account ?? pool.pinnedAccount({ owner, parsed }) ?? names[0]!;
      let resumption = await pool.resumeParked({
        owner, parsed, account, guard, signal: requestOptions.signal, ...IDENTITY, profileKey: "profile:" + account,
      });
      result.resumption = resumption?.kind;
      if (resumption?.kind === "account_mismatch") {
        guard.begin(account);
        return result;
      }
      await requestOptions.beforeHandoff?.(resumption);
      if (requestOptions.signal?.aborted) return result;
      const tried: string[] = [];
      for (;;) {
        if (await attempt(owner, parsed, account, resumption, guard, result, requestOptions) !== "rate_limited") return result;
        resumption = undefined;
        tried.push(account);
        const decision = guard.authorizeSwitch("rate_limited");
        result.decisions.push(decision);
        const next = names.find(name => !tried.includes(name));
        if (!decision.allowed || !next) {
          result.events.push(QUOTA_ERROR);
          return result;
        }
        account = next;
      }
    },
    async close(): Promise<void> {
      await pool.clear();
      rmSync(scratch, { recursive: true, force: true });
    },
  };
}
