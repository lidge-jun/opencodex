/**
 * Shared test harness for Antigravity ACP adapter tests driven against a scripted fake ACP child.
 */
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createAgyAcpAdapter, type AgyAcpDeps } from "../../../src/adapters/agy-acp/adapter";
import type { AgyAcpChild } from "../../../src/adapters/agy-acp/process";
import type { IncomingMeta } from "../../../src/adapters/base";
import { runWithRequestPeer } from "../../../src/lib/request-peer-scope";
import type { AdapterEvent, OcxParsedRequest, OcxProviderConfig } from "../../../src/types";

export type Frame = Record<string, any>;
export interface AgentApi {
  reply(id: unknown, result: unknown): void;
  batch(frames: Frame[]): void;
  replyWithUpdate(id: unknown, result: unknown, update: Frame): void;
  endStdout(id?: unknown, result?: unknown): void;
  error(id: unknown, code: number, message: string): void;
  notify(update: Record<string, unknown>, sessionId?: string): void;
  request(id: unknown, method: string, params?: unknown): void;
  stderr(text: string): void;
  exit(code: number): void;
}

export class FakeChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid: number | undefined = 4242;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  kill(): boolean { return true; }
}

export const provider = { adapter: "agy-acp", baseUrl: "https://antigravity.google/docs/cli/acp" } as OcxProviderConfig;

export function modelOption(current: string, values: string[], extra: Record<string, unknown> = { category: "model" }): Frame {
  return { id: "model", name: "Model", type: "select", currentValue: current, options: values.map(value => ({ value, name: value })), ...extra };
}
export function thoughtOption(current: string, values = ["low", "medium", "high", "extra", "max"]): Frame {
  return { id: "thought_level", name: "Thinking", category: "thought_level", type: "select", currentValue: current, options: values.map(value => ({ value, name: value[0]!.toUpperCase() + value.slice(1) })) };
}
export const OFFERED = ["gemini-3.8-flash", "gemini-4-argon", "claude-opus-5-5"];
export const fixtureResumeOwner = { key: "admitted-test-conversation", signal: new AbortController().signal };

export function parsed(overrides: Partial<OcxParsedRequest> = {}, reasoning?: string): OcxParsedRequest {
  return {
    modelId: "gemini-3.8-flash", stream: true,
    _acpResumeOwner: fixtureResumeOwner,
    options: reasoning ? { reasoning } : {},
    context: { systemPrompt: ["be brief"], messages: [{ role: "user", content: "hi there" }] },
    ...overrides,
  } as unknown as OcxParsedRequest;
}

export interface Harness { events: AdapterEvent[]; sent: Frame[]; spawned: number; probed: number; args: string[]; env: Record<string, string>; cwd: string; removed: boolean }

/** The default agent: answers every phase; `onFrame` may intercept a frame first. */
export function script(onFrame?: (frame: Frame, api: AgentApi, state: { config: Frame[] }) => boolean | void, options: { initial?: Frame[]; systemPrompt?: boolean | "antigravity_meta"; image?: boolean; resume?: boolean; stopReason?: string } = {}) {
  return (child: FakeChild, sent: Frame[]) => {
    const state = { config: options.initial ?? [modelOption("gemini-3.8-flash", OFFERED), thoughtOption("high")] };
    const encode = (frame: Frame) => `${JSON.stringify(frame)}\n`;
    const write = (frame: Frame) => child.stdout.write(encode(frame));
    const updateFrame = (update: Frame, sessionId = "s1") => ({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
    const api: AgentApi = {
      reply: (id, result) => write({ jsonrpc: "2.0", id, result }),
      batch: frames => child.stdout.write(frames.map(encode).join("")),
      replyWithUpdate: (id, result, update) => child.stdout.write(encode({ jsonrpc: "2.0", id, result }) + encode(updateFrame(update))),
      endStdout: (id, result) => child.stdout.end(id === undefined ? "" : JSON.stringify({ jsonrpc: "2.0", id, result })),
      error: (id, code, message) => write({ jsonrpc: "2.0", id, error: { code, message } }),
      notify: (update, sessionId) => write(updateFrame(update, sessionId)),
      request: (id, method, params) => write({ jsonrpc: "2.0", id, method, params }),
      stderr: text => child.stderr.write(text),
      exit: code => { child.exitCode = code; child.stdout.end(); child.emit("close", code); },
    };
    let buffer = "";
    child.stdin.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let index: number;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const frame = JSON.parse(buffer.slice(0, index)) as Frame;
        buffer = buffer.slice(index + 1);
        sent.push(frame);
        if (onFrame?.(frame, api, state)) continue;
        if (frame.method === "initialize") {
          const sessionCapabilities = {
            ...(options.systemPrompt === true ? { systemPrompt: {} } : {}),
            ...(options.resume ? { resume: {} } : {}),
          };
          api.reply(frame.id, {
            protocolVersion: 1,
            agentCapabilities: {
          ...(options.systemPrompt === "antigravity_meta" ? { _meta: { antigravity: { systemPrompt: { append: true } } } } : {}),              ...(Object.keys(sessionCapabilities).length ? { sessionCapabilities } : {}),
              ...(options.image ? { promptCapabilities: { image: true } } : {}),
            },
          });
        } else if (frame.method === "session/new") api.reply(frame.id, { sessionId: "s1", configOptions: state.config });
        else if (frame.method === "session/resume") api.reply(frame.id, { sessionId: frame.params.sessionId, configOptions: state.config });
        else if (frame.method === "session/set_config_option") {
          state.config = state.config.map(option => option.id === frame.params.configId ? { ...option, currentValue: frame.params.value } : option);
          api.reply(frame.id, { configOptions: state.config });
        } else if (frame.method === "session/prompt") {
          api.notify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } });
          api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } });
          api.reply(frame.id, { stopReason: options.stopReason ?? "end_turn" });
        }
      }
    });
  };
}

export async function run(agent: ReturnType<typeof script>, opts: {
  parsed?: OcxParsedRequest; headers?: Headers; comboAttempt?: boolean; subagentFallback?: boolean; internalDecisionCall?: boolean; local?: boolean;
  agyAcpUnattendedHttpTurn?: boolean;
  provider?: Partial<OcxProviderConfig>;
  deps?: Partial<AgyAcpDeps>; abort?: AbortController; beforeRun?: (child: FakeChild) => void;
  sendAccounting?: Pick<IncomingMeta, "sendBudget" | "beforePhysicalSend" | "onPhysicalSend" | "onReasoningLog">;
} = {}): Promise<Harness> {
  const h: Harness = { events: [], sent: [], spawned: 0, probed: 0, args: [], env: {}, cwd: "", removed: false };
  const adapter = createAgyAcpAdapter({ ...provider, ...opts.provider }, {
    resolveBinary: () => process.execPath,
    probeVersion: async () => { h.probed++; return { ok: true, version: "1.5.3" }; },
    createWorkspace: async () => ({ dir: "/tmp/ocx-agy-acp-test", tmp: "/tmp/ocx-agy-acp-test/.tmp", remove: async () => { h.removed = true; } }),
    reap: async () => {},
    spawn: (_binary, args, options) => {
      h.spawned++; h.args = args; h.env = options.env; h.cwd = options.cwd;
      const child = new FakeChild();
      agent(child, h.sent);
      opts.beforeRun?.(child);
      return child as unknown as AgyAcpChild;
    },
    ...opts.deps,
  });
  const go = () => adapter.runTurn!(opts.parsed ?? parsed(), {
    headers: opts.headers ?? new Headers(),
    agyAcpUnattendedHttpTurn: opts.agyAcpUnattendedHttpTurn,
    translatorBudget: undefined as never,
    ...(opts.comboAttempt ? { comboAttempt: true } : {}),
    ...(opts.subagentFallback ? { subagentFallback: true } : {}),
    ...(opts.internalDecisionCall ? { internalDecisionCall: true } : {}),
    ...(opts.abort ? { abortSignal: opts.abort.signal } : {}),
    ...opts.sendAccounting,
  }, event => h.events.push(event));
  await runWithRequestPeer(opts.local === false ? undefined : { local: true }, go);
  return h;
}

export const terminal = (h: Harness) => h.events.filter(e => e.type === "done" || e.type === "incomplete" || e.type === "error");
export const methods = (h: Harness) => h.sent.filter(f => typeof f.method === "string").map(f => f.method as string);
export const errorCode = (h: Harness) => (terminal(h)[0] as { code?: string } | undefined)?.code;
