/**
 * Antigravity ACP adapter driven against a scripted fake ACP child (plan 080). No real agy runs.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readdirSync, writeFileSync, realpathSync, renameSync, statSync, symlinkSync, utimesSync } from "node:fs";
import * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { TRANSLATOR_MAX_CALL_ARGUMENT_BYTES } from "../../src/lib/translator-budget";
import {
  createAgyAcpAdapter, AGY_ACP_ARGS, clearKeptSessionsForTests, keepSessionForTests, type AgyAcpDeps,
} from "../../src/adapters/agy-acp/adapter";
import * as agyProfiles from "../../src/adapters/agy-acp/profiles";
import { clearAgyVersionCacheForTests } from "../../src/adapters/agy-acp/binary";
import {
  MAX_ACP_IMAGE_ENCODED_BYTES,
  MAX_ACP_LINE_BYTES,
  MAX_ACP_PROMPT_CHARS,
  MAX_ACP_TOTAL_IMAGE_ENCODED_BYTES,
} from "../../src/adapters/agy-acp/acp";
import { AgyAcpTreeCleanupError, createTurnWorkspace, reapProcessTree, type AgyAcpChild } from "../../src/adapters/agy-acp/process";
import * as windowsAcl from "../../src/lib/windows-secret-acl";
import { runWithRequestPeer } from "../../src/lib/request-peer-scope";
import { createRequestExecutionBudget } from "../../src/lib/request-execution-budget";
import { SendBudgetExhaustedError } from "../../src/lib/upstream-retry";
import type { IncomingMeta } from "../../src/adapters/base";
import type { AdapterEvent, OcxParsedRequest, OcxProviderConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

type Frame = Record<string, any>;
interface AgentApi {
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

class FakeChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid: number | undefined = 4242;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  kill(): boolean { return true; }
}

const SENTINEL = "SENTINEL-prompt-body-7f3a";
const provider = { adapter: "agy-acp", baseUrl: "https://antigravity.google/docs/cli/acp" } as OcxProviderConfig;

function modelOption(current: string, values: string[], extra: Record<string, unknown> = { category: "model" }): Frame {
  return { id: "model", name: "Model", type: "select", currentValue: current, options: values.map(value => ({ value, name: value })), ...extra };
}
function thoughtOption(current: string, values = ["low", "medium", "high", "extra", "max"]): Frame {
  return { id: "thought_level", name: "Thinking", category: "thought_level", type: "select", currentValue: current, options: values.map(value => ({ value, name: value[0]!.toUpperCase() + value.slice(1) })) };
}
const OFFERED = ["gemini-3.8-flash", "gemini-4-argon", "claude-opus-5-5"];

function parsed(overrides: Partial<OcxParsedRequest> = {}, reasoning?: string): OcxParsedRequest {
  return {
    modelId: "gemini-3.8-flash", stream: true,
    options: reasoning ? { reasoning } : {},
    context: { systemPrompt: ["be brief"], messages: [{ role: "user", content: "hi there" }] },
    ...overrides,
  } as unknown as OcxParsedRequest;
}

interface Harness { events: AdapterEvent[]; sent: Frame[]; spawned: number; probed: number; args: string[]; env: Record<string, string>; cwd: string; removed: boolean }

/** The default agent: answers every phase; `onFrame` may intercept a frame first. */
function script(onFrame?: (frame: Frame, api: AgentApi, state: { config: Frame[] }) => boolean | void, options: { initial?: Frame[]; systemPrompt?: boolean; image?: boolean; resume?: boolean; stopReason?: string } = {}) {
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
            ...(options.systemPrompt ? { systemPrompt: {} } : {}),
            ...(options.resume ? { resume: {} } : {}),
          };
          api.reply(frame.id, {
            protocolVersion: 1,
            agentCapabilities: {
              ...(Object.keys(sessionCapabilities).length ? { sessionCapabilities } : {}),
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

async function run(agent: ReturnType<typeof script>, opts: {
  parsed?: OcxParsedRequest; headers?: Headers; comboAttempt?: boolean; subagentFallback?: boolean; internalDecisionCall?: boolean; local?: boolean;
  agyAcpUnattendedHttpTurn?: boolean;
  deps?: Partial<AgyAcpDeps>; abort?: AbortController; beforeRun?: (child: FakeChild) => void;
  sendAccounting?: Pick<IncomingMeta, "sendBudget" | "beforePhysicalSend" | "onPhysicalSend">;
} = {}): Promise<Harness> {
  const h: Harness = { events: [], sent: [], spawned: 0, probed: 0, args: [], env: {}, cwd: "", removed: false };
  const adapter = createAgyAcpAdapter(provider, {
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

const terminal = (h: Harness) => h.events.filter(e => e.type === "done" || e.type === "incomplete" || e.type === "error");
const methods = (h: Harness) => h.sent.filter(f => typeof f.method === "string").map(f => f.method as string);
const errorCode = (h: Harness) => (terminal(h)[0] as { code?: string } | undefined)?.code;
const adminShape = "ocx_admin_" + "a_".repeat(21) + "A";
const sessionShape = "ocx_session_" + "b".repeat(43);
const dataKeyShape = "ocx_data_" + "c".repeat(40);
const workspaceTokenShape = "ocxrw_" + "w".repeat(43);
const catalogShape = "ocx_catalog_" + "k".repeat(43);

afterEach(() => {
  clearAgyVersionCacheForTests();
  clearKeptSessionsForTests();
});

describe("agy acp turn", () => {
  test("aborting an uncached version probe reaps it without caching a verdict or spawning ACP", async () => {
    const abort = new AbortController();
    const probe = new FakeChild();
    const calls: string[] = [];
    const deps: Partial<AgyAcpDeps> = {
      probeVersion: undefined,
      spawn: (_binary, args) => {
        calls.push(args[0]!);
        if (args[0] !== "--version") throw new Error("unexpected ACP spawn");
        if (calls.length === 1) {
          queueMicrotask(() => abort.abort());
          // Allow a broken implementation to finish without waiting for the probe timeout.
          setImmediate(() => {
            probe.stdout.write("1.5.3\n");
            probe.emit("close", 0);
          });
          return probe as unknown as AgyAcpChild;
        }
        const next = new FakeChild();
        queueMicrotask(() => next.emit("close", 1));
        return next as unknown as AgyAcpChild;
      },
      reap: async () => { calls.push("reap"); },
    };
    const stopped = await run(script(), { abort, deps });
    expect(stopped.events).toEqual([]);
    expect(stopped.removed).toBe(true);
    expect(calls).toEqual(["--version", "reap"]);
    const next = await run(script(), { deps });
    expect(errorCode(next)).toBe("agy_acp_unavailable");
    expect(calls).toEqual(["--version", "reap", "--version", "reap"]);
  });

  test.each([false, true])("validates all decoded stdout frames before writing a prompt (model changed: %s)", async changed => {
    let sends = 0;
    const h = await run(script((frame, api, state) => {
      if (frame.method !== "session/new") return;
      const model = changed ? "gemini-4-argon" : "gemini-3.8-flash";
      api.replyWithUpdate(frame.id, { sessionId: "s1", configOptions: state.config }, {
        sessionUpdate: "config_option_update", configOptions: [modelOption(model, OFFERED)],
      });
      return true;
    }), { sendAccounting: { onPhysicalSend: () => { sends++; } } });
    expect(methods(h).filter(method => method === "session/prompt")).toHaveLength(changed ? 0 : 1);
    expect(sends).toBe(changed ? 0 : 1);
    expect(terminal(h)).toEqual(changed ? [expect.objectContaining({ code: "agy_acp_model_unproven" })] : [{ type: "done" }]);
  });

  test.each([false, true])("settles when stdout ends with the child still open (valid tail: %s)", async valid => {
    let reaped = false;
    const h = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      if (valid) api.endStdout(frame.id, { stopReason: "end_turn" });
      else api.endStdout();
      return true;
    }), { deps: { turnTimeoutMs: 1_000, reap: async () => { reaped = true; } } });
    expect(reaped).toBe(true);
    expect(h.removed).toBe(true);
    expect(terminal(h)).toEqual(valid ? [{ type: "done" }] : [expect.objectContaining({
      code: "agy_acp_protocol", message: expect.stringContaining("stdout ended before answering"),
    })]);
  });

  test.each([
    ["gemini-3.8-flash", "GPT-5", "gemini-3.8-flash", false],
    ["gpt-5", "Gemini 3.8 Flash", "gemini-3.8-flash", false],
    ["openai/gpt-4o", "Claude Opus 5.5", "claude-opus-5-5", false],
    ["gemini-a/claude-x", "Gemini A", "gemini-a", false],
    ["provider/gpt-5/claude-x", "Claude X", "claude-x", false],
    ["gemini-3.8-flash", "Claude Opus 5.5", "claude-opus-5-5", false],
    ["claude-opus-5-5", "Gemini 3.8 Flash", "claude-opus-5-5", false],
    ["claude-opus-5-5", "Claude Opus 5.5", "claude-opus-5-5", true],
    ["opaque-claude", "Claude Opus 5.5", "claude-opus-5-5", true],
    ["gemini-3.8-flash", "Recommended", "gemini-3.8-flash", true],
    ["opaque", "Gemini 3.8 Flash", "gemini-3.8-flash", true],
  ] as const)("requires consistent Gemini/Claude evidence for %s / %s (%s)", async (value, name, modelId, allowed) => {
    const h = await run(script(undefined, { initial: [modelOption(value, [], { options: [{ value, name }] })] }), { parsed: parsed({ modelId }) });
    expect(methods(h).includes("session/prompt")).toBe(allowed);
    expect(terminal(h)).toEqual(allowed ? [{ type: "done" }] : [expect.objectContaining({ code: "agy_acp_model_not_offered" })]);
  });

  test.each(["success", "failure"])("Windows requires a private workspace ACL before spawning (%s)", async outcome => {
    const root = mkdtempSync(join(tmpdir(), "ocx-agy-acl-test-"));
    const calls: string[] = [];
    const platform = spyOn(windowsAcl, "windowsSecretAclApplies").mockReturnValue(true);
    const harden = spyOn(windowsAcl, "hardenSecretDirAsync").mockImplementation(async (dir, options) => {
      calls.push("acl");
      expect(options.required).toBe(true);
      expect(existsSync(dir)).toBe(true);
      expect(existsSync(join(dir, ".tmp"))).toBe(false);
      if (outcome === "failure") throw new Error("mock icacls failure");
      return { ok: true };
    });
    const forget = spyOn(windowsAcl, "forgetEphemeralSecretDir").mockImplementation(dir => {
      expect(existsSync(dir)).toBe(false);
      calls.push("forget");
    });
    try {
      const h = await run(script(), {
        deps: { createWorkspace: () => createTurnWorkspace(join(root, "home"), root) },
        beforeRun: () => { calls.push("spawn"); },
      });
      expect(calls).toEqual(outcome === "success" ? ["acl", "spawn", "forget"] : ["acl", "forget"]);
      if (outcome === "success") {
        expect(terminal(h)).toEqual([{ type: "done" }]);
      } else {
        expect(h.spawned).toBe(0);
        expect(errorCode(h)).toBe("agy_acp_unavailable");
      }
      expect(readdirSync(root)).toEqual([]);
    } finally {
      harden.mockRestore();
      forget.mockRestore();
      platform.mockRestore();
      removeTreeWithRetry(root);
    }
  });

  test("workspace removal failure is reported with fixed text after reaping", async () => {
    const root = mkdtempSync(join(tmpdir(), "ocx-agy-acp-remove-failed-"));
    const workspace = await createTurnWorkspace(join(root, "home"), root);
    const remove = spyOn(fsPromises, "rm").mockRejectedValue(new Error("fixture-private-path"));
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    let reaped = false;
    try {
      const h = await run(script(), { deps: {
        createWorkspace: async () => workspace, reap: async () => { reaped = true; },
      } });
      expect(reaped).toBe(true);
      expect(terminal(h)).toEqual([expect.objectContaining({
        type: "error", status: 502, message: "Antigravity ACP could not remove its private workspace.",
      })]);
      expect(existsSync(workspace.dir)).toBe(true);
      expect(warn.mock.calls).toEqual([["Antigravity ACP could not remove its private workspace."]]);
    } finally {
      warn.mockRestore();
      remove.mockRestore();
      await workspace.remove();
      removeTreeWithRetry(root);
    }
  });

  const identityChanges = process.platform === "win32" ? ["unchanged", "replacement"] : ["unchanged", "replacement", "symlink retarget"];
  test.each(identityChanges)("checks the executable again after workspace setup (%s)", async change => {
    const root = mkdtempSync(join(tmpdir(), "ocx-agy-turn-identity-"));
    const bin = join(root, "agy");
    const replacement = join(root, "replacement");
    const stamp = new Date("2025-01-01T00:00:00Z");
    for (const file of [bin, replacement]) {
      writeFileSync(file, "fixture");
      utimesSync(file, stamp, stamp);
    }
    const original = statSync(bin);
    const originalPath = realpathSync(bin);
    const replacementPath = realpathSync(replacement);
    const link = join(root, "override");
    let workspaces = 0;
    let removed = 0;
    const spawns: [string, string][] = [];
    try {
      if (change === "symlink retarget") symlinkSync(bin, link);
      const h = await run(script(), { deps: {
        resolveBinary: () => change === "symlink retarget" ? link : bin, probeVersion: undefined,
        createWorkspace: async () => {
          if (++workspaces === 2) {
            if (change === "replacement") renameSync(replacement, bin);
            if (change === "symlink retarget") {
              const newLink = join(root, "override-next");
              symlinkSync(replacement, newLink);
              renameSync(newLink, link);
            }
          }
          return { dir: root, tmp: root, remove: async () => { removed++; } };
        },
        spawn: (target, args) => {
          spawns.push([target, args[0]!]);
          const child = new FakeChild();
          if (args[0] === "--version") {
            queueMicrotask(() => {
              child.stdout.end(statSync(target).ino === original.ino ? "1.5.3" : "1.5.2");
              child.emit("close", 0);
            });
          } else script()(child, []);
          return child;
        },
      } });
      expect(spawns).toEqual([
        [originalPath, "--version"],
        [change === "symlink retarget" ? replacementPath : originalPath, change === "unchanged" ? "acp" : "--version"],
      ]);
      expect(removed).toBe(workspaces);
      expect(terminal(h)).toEqual(change === "unchanged"
        ? [{ type: "done" }]
        : [expect.objectContaining({ code: "agy_acp_unavailable", message: expect.stringContaining("1.5.2") })]);
    } finally {
      removeTreeWithRetry(root);
    }
  });

  test("abort during workspace creation removes it without starting the turn", async () => {
    const abort = new AbortController();
    let removed = false;
    const h = await run(script(), { abort, deps: {
      createWorkspace: async () => {
        abort.abort();
        return { dir: tmpdir(), tmp: tmpdir(), remove: async () => { removed = true; } };
      },
    } });
    expect(h.spawned).toBe(0);
    expect(h.events).toEqual([]);
    expect(removed).toBe(true);
  });

  test.each([true, false])("nonzero version probe exit uses tree confirmation before workspace removal (%s)", async confirmed => {
    const calls: string[] = [];
    const h = await run(script(), {
      deps: {
        probeVersion: undefined,
        spawn: (_binary, args) => {
          expect(args).toEqual(["--version"]);
          const child = new FakeChild();
          queueMicrotask(() => {
            child.stdout.end("1.5.3\n");
            child.exitCode = 7;
            child.emit("close", 7);
          });
          return child as unknown as AgyAcpChild;
        },
        reap: async child => {
          expect(child.exitCode).toBe(7);
          calls.push("reap");
          if (!confirmed) throw new AgyAcpTreeCleanupError();
        },
        createWorkspace: async () => ({
          dir: "/tmp/probe-test", tmp: "/tmp/probe-test/.tmp", remove: async () => { calls.push("remove"); },
        }),
      },
    });
    expect(errorCode(h)).toBe("agy_acp_unavailable");
    expect(calls).toEqual(confirmed ? ["reap", "remove"] : ["reap"]);
  });

  test.each([
    ["probe", "ENOENT", false], ["turn", "ENOENT", false],
    ["probe", "EACCES", false], ["turn", "EACCES", false],
    ["probe", "EMFILE", true], ["turn", "EMFILE", true],
  ] as const)("deferred %s spawn error %s removes the unused workspace", async (phase, code, noPipes) => {
    let warned = false;
    let observedHandler = false;
    const h = await run(script(), {
      deps: {
        ...(phase === "probe" ? { probeVersion: undefined } : {}),
        spawn: () => {
          const child = new FakeChild();
          child.pid = undefined;
          // Catch an otherwise unhandled event on the old implementation and assert listener ownership below.
          child.on("error", () => {});
          if (noPipes) Object.assign(child, { stdin: null, stdout: null, stderr: null });
          queueMicrotask(() => {
            observedHandler = child.listenerCount("error") > 1;
            child.emit("error", Object.assign(new Error("fixture spawn failure"), { code }));
          });
          return child as unknown as AgyAcpChild;
        },
        reap: child => reapProcessTree(child, {
          graceMs: 0, reapTimeoutMs: 1000, platform: "win32", warnTreeFailure: () => { warned = true; },
        }),
      },
    });
    expect(h.removed).toBe(true);
    expect(observedHandler).toBe(true);
    expect(warned).toBe(false);
    expect(errorCode(h)).toBe("agy_acp_unavailable");
  });

  test.each(["win32", "linux"] as const)("a valid version probe retains its workspace when cleanup is unconfirmed on %s", async platform => {
    const calls: string[] = [];
    const h = await run(script(), {
      deps: {
        probeVersion: undefined,
        spawn: (_binary, args) => {
          const child = new FakeChild();
          if (args[0] === "--version") {
            queueMicrotask(() => {
              child.stdout.end("1.5.3\n");
              child.exitCode = 0;
              child.emit("close", 0);
            });
          } else {
            calls.push("turn");
            script()(child, []);
          }
          return child as unknown as AgyAcpChild;
        },
        reap: child => reapProcessTree(child, {
          graceMs: 0, reapTimeoutMs: 1_000, platform,
          signalGroup: () => { throw Object.assign(new Error("fixture group permission denied"), { code: "EPERM" }); },
          warnTreeFailure: () => { calls.push("warning"); },
          killWindowsTree: (_pid, done) => {
            (child as unknown as FakeChild).emit("close", 1);
            done(true);
          },
        }),
        createWorkspace: async () => {
          const name = calls.length ? "turn" : "probe";
          return { dir: "/tmp/" + name, tmp: "/tmp/" + name + "/.tmp", remove: async () => { calls.push("remove " + name); } };
        },
      },
    });
    expect(calls).toEqual(platform === "win32" ? ["warning", "turn", "remove turn"] : ["warning"]);
    if (platform === "win32") expect(terminal(h)).toEqual([{ type: "done" }]);
    else expect(errorCode(h)).toBe("agy_acp_unavailable");
  });

  test.each(["signal failure", "deadline"])("POSIX retains the workspace when tree cleanup is unconfirmed (%s)", async outcome => {
    const signals: (NodeJS.Signals | 0)[] = [];
    let warnings = 0;
    const h = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.exit(1);
      return true;
    }), {
      deps: {
        reap: child => reapProcessTree(child, {
          graceMs: 0, reapTimeoutMs: 30, platform: "linux",
          warnTreeFailure: () => { warnings++; },
          signalGroup: (_pid, signal) => {
            signals.push(signal);
            if (signal === "SIGKILL" && outcome === "signal failure") throw Object.assign(new Error(), { code: "EPERM" });
          },
        }),
      },
    });
    expect(signals).toContain("SIGKILL");
    if (outcome === "deadline") expect(signals).toContain(0);
    expect(warnings).toBe(1);
    expect(h.removed).toBe(false);
    expect(terminal(h)).toEqual([expect.objectContaining({
      type: "error", status: 502, message: "Antigravity ACP could not confirm POSIX process tree cleanup.",
    })]);
  });

  test("redacts whole credentials in answer deltas and flushes the final tail", async () => {
    const h = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      for (const text of [adminShape, sessionShape, dataKeyShape, workspaceTokenShape, catalogShape, "sk-" + "d".repeat(20)]) {
        api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: text + " " } });
      }
      api.reply(frame.id, { stopReason: "end_turn" });
      return true;
    }));
    expect(h.events.flatMap(event => event.type === "text_delta" ? [event.text] : []).join("") === "[REDACTED] ".repeat(6)).toBe(true);
    expect(h.events.at(-1)).toEqual({ type: "done" });
  });

  test("redacts split credentials independently in answer and reasoning deltas", async () => {
    const answerPrefix = "ordinary output ".repeat(100);
    const h = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      const answer = (text: string) => api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
      const thought = (text: string) => api.notify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text } });
      answer(answerPrefix + adminShape.slice(0, 5));
      thought(dataKeyShape.slice(0, -3));
      answer(adminShape.slice(5) + " " + catalogShape.slice(0, 20));
      answer(catalogShape.slice(20) + " done.");
      thought(dataKeyShape.slice(-3) + " " + "sk-" + "e".repeat(2));
      thought("e".repeat(20) + " " + workspaceTokenShape.slice(0, 4));
      thought(workspaceTokenShape.slice(4) + " done.");
      api.reply(frame.id, { stopReason: "end_turn" });
      return true;
    }));
    expect(h.events.flatMap(event => event.type === "text_delta" ? [event.text] : []).join("")).toBe(answerPrefix + "[REDACTED] [REDACTED] done.");
    expect(h.events.flatMap(event => event.type === "thinking_delta" ? [event.thinking] : []).join("") === "[REDACTED] [REDACTED] [REDACTED] done.").toBe(true);
  });

  test("preserves ordinary code and prose across the buffering boundary", async () => {
    const example = 'Authorization: required for write requests.\nconst headers = { "Authorization": "run the setup first" };\n'
      + 'About refresh_token:\nCreate one in settings.\n'
      + 'const token = process.env.OPENAI_API_KEY; // ocx_admin_…\n' + "x".repeat(1500) + "😺";
    const h = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      for (const text of [example.slice(0, -1), example.slice(-1), "\nordinary prose"]) {
        api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
      }
      api.reply(frame.id, { stopReason: "end_turn" });
      return true;
    }));
    expect(h.events.flatMap(event => event.type === "text_delta" ? [event.text] : []).join("")).toBe(example + "\nordinary prose");
  });

  test.each([
    ["answer", "single LF frame", ["\n"]],
    ["answer", "split CRLF frames", [" \r", "\n\t"]],
    ["thought", "single LF frame", ["\n"]],
    ["thought", "split CRLF frames", [" \r", "\n\t"]],
    ["answer", "long separator", ["\n", " ".repeat(1300)]],
  ] as const)("redacts multiline JSON credentials in %s (%s)", async (channel, framing, separator) => {
    const key = '{"refresh_token":';
    const value = '"fixture.opaque-value"}';
    const sessionUpdate = channel === "answer" ? "agent_message_chunk" : "agent_thought_chunk";
    const h = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      const parts = [key, ...separator, value];
      for (const text of framing === "single LF frame" ? [parts.join("")] : parts) {
        api.notify({ sessionUpdate, content: { type: "text", text } });
      }
      api.reply(frame.id, { stopReason: "end_turn" });
      return true;
    }));
    const output = h.events.flatMap(event => {
      if (channel === "answer" && event.type === "text_delta") return [event.text];
      if (channel === "thought" && event.type === "thinking_delta") return [event.thinking];
      return [];
    }).join("");
    expect(output === key + separator.join("") + '"[REDACTED]"}').toBe(true);
    expect(h.events.at(-1)).toEqual({ type: "done" });
  });

  test.each(["agent_message_chunk", "agent_thought_chunk"] as const)(
    "redacts a split JSON OAuth key and separator in %s",
    async sessionUpdate => {
      const key = '{"refresh_token"';
      const whitespace = " ".repeat(65);
      const h = await run(script((frame, api) => {
        if (frame.method !== "session/prompt") return;
        for (const text of [key, " \r", "\n", whitespace, "\t", ":", "\r", '\n "fixture.', 'opaque-value"}']) {
          api.notify({ sessionUpdate, content: { type: "text", text } });
        }
        api.reply(frame.id, { stopReason: "end_turn" });
        return true;
      }));
      const output = h.events.flatMap(event => {
        if (sessionUpdate === "agent_message_chunk" && event.type === "text_delta") return [event.text];
        if (sessionUpdate === "agent_thought_chunk" && event.type === "thinking_delta") return [event.thinking];
        return [];
      }).join("");
      expect(output === key + " \r\n" + whitespace + '\t:\r\n "[REDACTED]"}').toBe(true);
      expect(h.events).toContainEqual({ type: "heartbeat" });
      expect(h.events.at(-1)).toEqual({ type: "done" });
    },
  );

  test.each([
    ["answer", "single frame"],
    ["answer", "split frames"],
    ["thought", "single frame"],
    ["thought", "split frames"],
  ] as const)("redacts overlapping OAuth and Bearer credentials in %s (%s)", async (channel, framing) => {
    const sessionUpdate = channel === "answer" ? "agent_message_chunk" : "agent_thought_chunk";
    const parts = [
      "Authorization: Bearer ", `${adminShape}; access_token=${sessionShape}; `,
      ...[adminShape, sessionShape, catalogShape].flatMap(credential => ["access_to", `ken=Bearer ${credential}; `]),
      "done.",
    ];
    const h = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      for (const text of framing === "single frame" ? [parts.join("")] : parts) {
        api.notify({ sessionUpdate, content: { type: "text", text } });
      }
      api.reply(frame.id, { stopReason: "end_turn" });
      return true;
    }));
    const output = h.events.flatMap(event => {
      if (channel === "answer" && event.type === "text_delta") return [event.text];
      if (channel === "thought" && event.type === "thinking_delta") return [event.thinking];
      return [];
    }).join("");
    const expected = "Authorization: Bearer [REDACTED]; access_token=[REDACTED]; "
      + "access_token=[REDACTED] [REDACTED]; ".repeat(3) + "done.";
    expect(output === expected).toBe(true);
    expect(h.events.at(-1)).toEqual({ type: "done" });
  });

  test.each([100, 7_000])("masks long JWT and Bearer values across batches with ACP chunks of %d characters", async chunkSize => {
    const jwtShape = "eyJ" + "h".repeat(12) + "." + "p".repeat(2500) + "." + "s".repeat(20);
    const bearerShape = "Authorization: Bearer " + "z".repeat(2500) + "==";
    const input = jwtShape + "\n" + bearerShape + "\nfinished.";
    const h = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      for (let offset = 0; offset < input.length; offset += chunkSize) {
        api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: input.slice(offset, offset + chunkSize) } });
      }
      api.reply(frame.id, { stopReason: "end_turn" });
      return true;
    }));
    const output = h.events.flatMap(event => event.type === "text_delta" ? [event.text] : []).join("");
    expect(output === "[REDACTED]\nAuthorization: Bearer [REDACTED]\nfinished.").toBe(true);
  });

  test.each(["embedded", "standalone"])("redaction retains lexical context at the drain boundary (%s)", async mode => {
    const prefix = "x".repeat(511) + (mode === "embedded" ? "_" : " ");
    const key = "sk-" + "m".repeat(20);
    const suffix = " " + "z".repeat(1024 - 512 - key.length - 1);
    const h = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: prefix + key + suffix } });
      api.reply(frame.id, { stopReason: "end_turn" });
      return true;
    }));
    const text = h.events.flatMap(event => event.type === "text_delta" ? [event.text] : []).join("");
    expect(text === prefix + (mode === "embedded" ? key : "[REDACTED]") + suffix).toBe(true);
  });

  test("selection errors never interpolate credential-shaped option identifiers", async () => {
    const model = modelOption("gemini-3.8-flash", ["gemini-3.8-flash", "gemini-" + dataKeyShape]);
    const thought = thoughtOption("low", ["low", sessionShape]);
    const agent = script(undefined, { initial: [model, thought] });
    const modelError = await run(agent, { parsed: parsed({ modelId: "gemini-" + adminShape }) });
    const thoughtError = await run(agent, { parsed: parsed({}, "max") });
    expect(terminal(modelError)[0]).toMatchObject({ message: "The requested model is not offered by this Antigravity CLI." });
    expect(terminal(thoughtError)[0]).toMatchObject({ message: "The requested reasoning effort is not offered by this Antigravity CLI." });
  });

  test.each(["leader exited", "taskkill failed", "taskkill timed out"])(
    "Windows retains the workspace and fails the turn when %s",
    async outcome => {
      let treeKills = 0;
      let warnings = 0;
      const h = await run(script((frame, api) => {
        if (frame.method !== "session/prompt" || outcome !== "leader exited") return;
        api.exit(0);
        return true;
      }), {
        deps: {
          reap: child => reapProcessTree(child, {
            graceMs: 0, reapTimeoutMs: 10, platform: "win32",
            killWindowsTree: (_pid, complete) => {
              treeKills++;
              if (outcome === "taskkill failed") complete(false);
            },
            warnTreeFailure: () => { warnings++; },
          }),
        },
      });
      expect(h.removed).toBe(false);
      expect(terminal(h)).toEqual([expect.objectContaining({
        type: "error", status: 502, message: expect.stringContaining("could not confirm Windows process tree cleanup"),
      })]);
      expect(treeKills).toBe(outcome === "leader exited" ? 0 : 1);
      expect(warnings).toBe(1);
    },
  );

  test("Windows removes the workspace and completes the turn after taskkill and leader closure", async () => {
    const h = await run(script(), {
      deps: {
        reap: child => reapProcessTree(child, {
          graceMs: 0, reapTimeoutMs: 1_000, platform: "win32",
          killWindowsTree: (_pid, complete) => {
            (child as unknown as FakeChild).emit("close", 1);
            complete(true);
          },
        }),
      },
    });
    expect(h.removed).toBe(true);
    expect(terminal(h)).toEqual([expect.objectContaining({ type: "done" })]);
  });

  test("one shared send allowance admits exactly one prompt across attempts", async () => {
    const budget = createRequestExecutionBudget({
      maxTotalModelSends: 1, baseSendAllowance: 1, finalRecoveryAllowance: 0,
      maxAlternateTargetSends: 0, maxTargetTransitions: 0,
    });
    const steps: string[] = [];
    const agent = script(frame => {
      if (frame.method === "session/prompt") steps.push("prompt");
    });
    const sendAccounting: Pick<IncomingMeta, "sendBudget" | "beforePhysicalSend" | "onPhysicalSend"> = {
      sendBudget: budget,
      beforePhysicalSend: () => { steps.push("fence"); },
      onPhysicalSend: ({ ordinal }) => { steps.push(`reported ${ordinal}`); },
    };

    const first = await run(agent, { sendAccounting });
    expect(terminal(first)[0]?.type).toBe("done");
    expect(steps).toEqual(["fence", "reported 1", "prompt"]);
    await expect(run(agent, { sendAccounting })).rejects.toBeInstanceOf(SendBudgetExhaustedError);
    expect(steps).toEqual(["fence", "reported 1", "prompt"]);
    expect(budget.used).toBe(1);
    expect(createAgyAcpAdapter(provider).reportsPhysicalSends).toBe(true);
  });

  test("a denied prompt owns the terminal before another ACP frame in the chunk", async () => {
    const budget = createRequestExecutionBudget({
      maxTotalModelSends: 1, baseSendAllowance: 1, finalRecoveryAllowance: 0,
      maxAlternateTargetSends: 0, maxTargetTransitions: 0,
    });
    const reserved = budget.reserveDispatch({ sendClass: "initial", targetKey: "agy" });
    if (!reserved.allowed || !reserved.permit.use()) throw new Error("test must spend the allowance");

    const sent: string[] = [];
    const sendAccounting = { sendBudget: budget, onPhysicalSend: () => { sent.push("reported"); } };
    await expect(run(script((frame, _api, state) => {
      if (frame.method === "session/prompt") sent.push("prompt");
      if (frame.method !== "session/new") return;
      return true;
    }), {
      sendAccounting,
      beforeRun: child => {
        child.stdin.on("data", (chunk: Buffer) => {
          const frame = JSON.parse(chunk.toString()) as Frame;
          if (frame.method !== "session/new") return;
          child.stdout.write([
            JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "s1", configOptions: [modelOption("gemini-3.8-flash", OFFERED)] } }),
            JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "config_option_update", configOptions: [] } } }),
            "",
          ].join("\n"));
        });
      },
    })).rejects.toBeInstanceOf(SendBudgetExhaustedError);
    expect(sent).toEqual([]);
  });

  test("failed Windows cleanup preserves send-budget refusal and retains the workspace", async () => {
    const budget = createRequestExecutionBudget({
      maxTotalModelSends: 1, baseSendAllowance: 1, finalRecoveryAllowance: 0,
      maxAlternateTargetSends: 0, maxTargetTransitions: 0,
    });
    const spent = budget.reserveDispatch({ sendClass: "initial", targetKey: "agy" });
    if (!spent.allowed || !spent.permit.use()) throw new Error("test must spend the allowance");
    const removed = { value: false };
    const sent: string[] = [];
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(run(script(frame => { if (frame.method === "session/prompt") sent.push("prompt"); }), {
        sendAccounting: { sendBudget: budget, onPhysicalSend: () => { sent.push("reported"); } },
        deps: {
          createWorkspace: async () => ({
            dir: "/fixture/workspace", tmp: "/fixture/workspace/.tmp", remove: async () => { removed.value = true; },
          }),
          reap: child => reapProcessTree(child, {
            graceMs: 0, reapTimeoutMs: 1000, platform: "win32", killWindowsTree: (_pid, done) => done(false),
          }),
        },
      })).rejects.toBeInstanceOf(SendBudgetExhaustedError);
      expect(removed.value).toBe(false);
      expect(sent).toEqual([]);
      expect(warn.mock.calls).toEqual([["Antigravity ACP could not confirm Windows process tree cleanup."]]);
    } finally {
      warn.mockRestore();
    }
  });

  test("a permit that refuses dispatch is released without a prompt or a send report", async () => {
    const budget = createRequestExecutionBudget();
    let released = false;
    budget.reserveDispatch = () => ({
      allowed: true,
      permit: { sendClass: "transient", use: () => false, assumeCharge: () => false, release: () => { released = true; } },
    });
    const sent: string[] = [];
    const agent = script(frame => { if (frame.method === "session/prompt") sent.push("prompt"); });
    await expect(run(agent, { sendAccounting: {
      sendBudget: budget,
      onPhysicalSend: () => { sent.push("reported"); },
    } })).rejects.toBeInstanceOf(SendBudgetExhaustedError);
    expect(released).toBe(true);
    expect(sent).toEqual([]);
  });
  test("prompt serialization errors reap the child from the stdout callback", async () => {
    let nested: Record<string, unknown> = {};
    for (let depth = 0; depth < 50_000; depth++) nested = { nested };
    let escaped = false;
    let reaped = false;
    let sentPrompt = false;
    const agent = script((frame, api, state) => {
      if (frame.method === "session/prompt") sentPrompt = true;
      if (frame.method !== "session/new") return;
      queueMicrotask(() => {
        try {
          api.reply(frame.id, { sessionId: "s1", configOptions: state.config });
        } catch {
          escaped = true;
          api.exit(1);
        }
      });
      return true;
    });
    await expect(run(agent, {
      parsed: parsed({ context: { messages: [{
        role: "assistant", content: [{ type: "toolCall", id: "call-1", name: "fixture", arguments: nested }],
      }] } }),
      deps: { reap: async () => { reaped = true; } },
    })).rejects.toBeInstanceOf(RangeError);
    expect({ escaped, reaped, sentPrompt }).toEqual({ escaped: false, reaped: true, sentPrompt: false });
  });

  test.each([0, 1])("completed lines respect the frame byte limit across reads (+%d)", async extra => {
    let child!: FakeChild;
    const h = await run(script((frame, _api) => {
      if (frame.method !== "session/prompt") return;
      const reply = JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } });
      const line = reply.padStart(MAX_ACP_LINE_BYTES + extra);
      child.stdout.write(line.slice(0, -1));
      child.stdout.write(line.slice(-1) + "\n");
      return true;
    }), { beforeRun: spawned => { child = spawned; } });
    expect(terminal(h)).toEqual(extra
      ? [expect.objectContaining({ type: "error", code: "agy_acp_protocol", message: expect.stringContaining("frame over the line limit") })]
      : [{ type: "done" }]);
  });

  test("a local interactive turn: initialize, session/new in the private workspace, prompt, one done", async () => {
    const original = process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
    let h: Harness;
    try {
      process.env.OPENCODEX_ADMIN_AUTH_TOKEN = "admin-secret-should-not-leak";
      h = await run(script());
    } finally {
      if (original === undefined) delete process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
      else process.env.OPENCODEX_ADMIN_AUTH_TOKEN = original;
    }
    expect(methods(h)).toEqual(["initialize", "session/new", "session/prompt"]);
    expect(h.sent[0]!.params).toMatchObject({ protocolVersion: 1, clientCapabilities: {} });
    expect(h.sent[1]!.params).toEqual({ cwd: "/tmp/ocx-agy-acp-test", mcpServers: [] });
    // Safe thinking text precedes the answer, and the pending suffix flushes before done.
    expect(h.events).toEqual([
      { type: "thinking_delta", thinking: "thinking" },
      { type: "text_delta", text: "hell" },
      { type: "text_delta", text: "o" },
      { type: "done" },
    ]);
    expect(h.args).toEqual([...AGY_ACP_ARGS]);
    expect(h.args).toContain("--sandbox");
    expect(h.args.join(" ")).not.toMatch(/dangerously|add-dir|--agent|--login/);
    expect(h.cwd).toBe("/tmp/ocx-agy-acp-test");
    expect(h.env.TMPDIR).toBe("/tmp/ocx-agy-acp-test/.tmp");
    expect(Object.values(h.env).join("\n")).not.toContain("admin-secret-should-not-leak");
    expect(h.removed).toBe(true);
  });

  test("refuses an unsupported effort before starting ACP", async () => {
    const h = await run(script(), { parsed: parsed({}, "constructor") });
    expect(h.spawned).toBe(0);
    expect(errorCode(h)).toBe("agy_acp_effort_not_offered");
  });

  test.each(["Low", "High"])("checks the label for an opaque thinking selector in the replacement snapshot (%s)", async label => {
    const initial = [modelOption("gemini-3.8-flash", OFFERED), {
      ...thoughtOption("t2"), options: [{ value: "t1", name: "Low" }, { value: "t2", name: "High" }],
    }];
    const h = await run(script((frame, api) => {
      if (frame.method !== "session/set_config_option") return;
      api.reply(frame.id, { configOptions: [initial[0], {
        ...initial[1], currentValue: "t1", options: [{ value: "t1", name: label }],
      }] });
      return true;
    }, { initial }), { parsed: parsed({}, "low") });
    expect(methods(h).includes("session/prompt")).toBe(label === "Low");
    expect(terminal(h)).toEqual(label === "Low"
      ? [{ type: "done" }]
      : [expect.objectContaining({ code: "agy_acp_protocol" })]);
  });

  test("updates from other sessions cannot replace the active model or contribute text", async () => {
    const h = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "unrelated" } }, "other");
      api.notify({ sessionUpdate: "config_option_update", configOptions: [] }, "other");
      api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "active" } });
      api.reply(frame.id, { stopReason: "end_turn" });
      return true;
    }));
    expect(h.events.filter(event => event.type === "text_delta")).toEqual([{ type: "text_delta", text: "active" }]);
    expect(terminal(h)).toEqual([{ type: "done" }]);
  });

  test("system text travels on session/new only when the CLI advertises it, never twice", async () => {
    const withCap = await run(script(undefined, { systemPrompt: true }));
    expect(withCap.sent[1]!.params.systemPrompt).toEqual({ mode: "append", content: [{ type: "text", text: "be brief" }] });
    expect(withCap.sent.find(f => f.method === "session/prompt")!.params.prompt[0].text).not.toContain("[System]");
    const without = await run(script());
    expect(without.sent[1]!.params.systemPrompt).toBeUndefined();
    expect(without.sent.find(f => f.method === "session/prompt")!.params.prompt[0].text).toContain("[System]\nbe brief");
  });

  test("a different requested Gemini model is set first, acknowledged, then exactly one prompt", async () => {
    const h = await run(script(), { parsed: parsed({ modelId: "antigravity-acp/gemini-4-argon" }) });
    expect(methods(h)).toEqual(["initialize", "session/new", "session/set_config_option", "session/prompt"]);
    expect(h.sent[2]!.params).toEqual({ sessionId: "s1", configId: "model", value: "gemini-4-argon" });
    expect(terminal(h)).toEqual([{ type: "done" }]);
  });

  test("a wrong-model acknowledgement fails closed before any prompt", async () => {
    const h = await run(script((frame, api, state) => {
      if (frame.method !== "session/set_config_option") return;
      api.reply(frame.id, { configOptions: state.config });
      return true;
    }), { parsed: parsed({ modelId: "gemini-4-argon" }) });
    expect(methods(h)).not.toContain("session/prompt");
    expect(errorCode(h)).toBe("agy_acp_model_unproven");
  });

  test("a thinking-level reply cannot reuse the opaque model ID for another Gemini model", async () => {
    const initial = [{ ...modelOption("g1", []), options: [{ value: "g1", name: "Gemini 3.8 Flash" }] }, thoughtOption("high")];
    const h = await run(script((frame, api) => {
      if (frame.method !== "session/set_config_option") return;
      api.reply(frame.id, { configOptions: [
        { ...initial[0], options: [{ value: "g1", name: "Gemini 4 Argon" }] }, thoughtOption("low"),
      ] });
      return true;
    }, { initial }), { parsed: parsed({}, "low") });
    expect(methods(h)).not.toContain("session/prompt");
    expect(errorCode(h)).toBe("agy_acp_model_unproven");
  });

  test("grouped values and a category-less model selector are matched by value", async () => {
    const grouped = { id: "model", name: "Model", type: "select", currentValue: "g-flash", options: [
      { group: "fast", name: "Fast", options: [{ value: "g-flash", name: "Gemini 3.8 Flash" }] },
      { group: "deep", name: "Deep", options: [{ value: "g-argon", name: "Gemini 4 Argon" }] },
    ] };
    const h = await run(script(undefined, { initial: [grouped] }), { parsed: parsed({ modelId: "gemini-4-argon" }) });
    expect(h.sent[2]!.params).toEqual({ sessionId: "s1", configId: "model", value: "g-argon" });
    expect(terminal(h)).toEqual([{ type: "done" }]);
  });

  test("Gemini and Claude only: an unsupported model request never spawns, Claude succeeds, and an unoffered model returns a fixed error", async () => {
    const gpt = await run(script(), { parsed: parsed({ modelId: "gpt-5" }) });
    expect(gpt.spawned).toBe(0);
    expect(errorCode(gpt)).toBe("agy_acp_model_not_gemini");
    const claude = await run(
      script(undefined, { initial: [modelOption("gemini-3.8-flash", OFFERED)] }),
      { parsed: parsed({ modelId: "claude-opus-5-5" }) },
    );
    expect(claude.sent[2]!.params).toEqual({ sessionId: "s1", configId: "model", value: "claude-opus-5-5" });
    expect(terminal(claude)).toEqual([{ type: "done" }]);
    const missing = await run(script(), { parsed: parsed({ modelId: "gemini-9-ultra" }) });
    const error = terminal(missing)[0] as { status: number; code: string; message: string };
    expect(error).toMatchObject({ status: 400, code: "agy_acp_model_not_offered" });
    expect(error.message).toBe("The requested model is not offered by this Antigravity CLI.");
    expect(methods(missing)).not.toContain("session/prompt");
  });

  test("the CLI's default is never used when another model is requested", async () => {
    const h = await run(script(undefined, { initial: [modelOption("claude-opus-5-5", OFFERED)] }));
    // The requested Gemini model is selected instead, then proved.
    expect(h.sent[2]!.params.value).toBe("gemini-3.8-flash");
    expect(terminal(h)).toEqual([{ type: "done" }]);
  });

  test("thinking level: xhigh selects extra after the model; an unoffered level is a 400", async () => {
    const h = await run(script(), { parsed: parsed({ modelId: "gemini-4-argon" }, "xhigh") });
    expect(methods(h)).toEqual(["initialize", "session/new", "session/set_config_option", "session/set_config_option", "session/prompt"]);
    expect(h.sent[2]!.params.configId).toBe("model");
    expect(h.sent[3]!.params).toMatchObject({ configId: "thought_level", value: "extra" });
    const narrow = await run(script(undefined, { initial: [modelOption("gemini-3.8-flash", OFFERED), thoughtOption("low", ["low", "high"])] }), { parsed: parsed({}, "max") });
    expect(errorCode(narrow)).toBe("agy_acp_effort_not_offered");
    expect(methods(narrow)).not.toContain("session/prompt");
  });

  test("model proof: unknown current value and a missing selector fail closed before prompting", async () => {
    const unknown = await run(script(undefined, { initial: [modelOption("mystery", OFFERED)] }));
    expect(errorCode(unknown)).toBe("agy_acp_model_unproven");
    const none = await run(script(undefined, { initial: [thoughtOption("high")] }));
    expect(errorCode(none)).toBe("agy_acp_unsupported_selection");
    for (const h of [unknown, none]) expect(methods(h)).not.toContain("session/prompt");
  });

  test("a mid-turn switch to a different model, or a removed selector, cancels the turn", async () => {
    for (const replacement of [[modelOption("claude-opus-5-5", OFFERED)], [thoughtOption("high")]]) {
      const h = await run(script((frame, api) => {
        if (frame.method !== "session/prompt") return;
        api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "part" } });
        api.notify({ sessionUpdate: "config_option_update", configOptions: replacement });
        return true;
      }));
      expect(errorCode(h)).toBe("agy_acp_model_switched");
      expect(methods(h)).toContain("session/cancel");
    }
  });

  test("terminal table", async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ["end_turn", { type: "done" }],
      ["max_tokens", { type: "done", stopReason: "max_tokens" }],
      ["refusal", { type: "incomplete", reason: "content_filter", retryable: false }],
      ["max_turn_requests", { type: "error", code: "agy_acp_turn_limit", status: 502 }],
      ["cancelled", { type: "error", code: "agy_acp_cancelled", status: 502 }],
      ["something_new", { type: "error", code: "agy_acp_protocol", status: 502 }],
    ];
    for (const [stopReason, expected] of cases) {
      const h = await run(script(undefined, { stopReason }));
      expect(terminal(h)).toHaveLength(1);
      expect(terminal(h)[0]).toMatchObject(expected);
    }
  });

  test("Authentication required at any phase is a 401 with the login hint", async () => {
    for (const method of ["initialize", "session/new", "session/set_config_option", "session/prompt"]) {
      const h = await run(script((frame, api) => {
        if (frame.method !== method) return;
        api.error(frame.id, -32000, `Authentication required ${SENTINEL}`);
        return true;
      }), { parsed: parsed({ modelId: "gemini-4-argon" }) });
      const error = terminal(h)[0] as { status: number; code: string; message: string };
      expect(error).toMatchObject({ status: 401, errorType: "authentication_error", code: "agy_login_required" });
      expect(error.message).toContain("agy acp --login");
      expect(error.message).not.toContain(SENTINEL);
    }
  });

  test("permission requests are refused with the exact cancelled outcome; other client requests are not executed", async () => {
    const h = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.request(7, "session/request_permission", { sessionId: "s1", toolCall: { title: SENTINEL }, options: [{ optionId: "allow", kind: "allow_once", name: "Allow" }] });
      api.request("perm-2", "session/request_permission", { sessionId: "s1", options: [] });
      api.request(9, "fs/read_text_file", { path: "/etc/passwd" });
      api.reply(frame.id, { stopReason: "end_turn" });
      return true;
    }));
    const answers = h.sent.filter(f => f.method === undefined);
    expect(answers).toEqual([
      { jsonrpc: "2.0", id: 7, result: { outcome: { outcome: "cancelled" } } },
      { jsonrpc: "2.0", id: "perm-2", result: { outcome: { outcome: "cancelled" } } },
      { jsonrpc: "2.0", id: 9, error: { code: -32601, message: "Method not found" } },
    ]);
    expect(JSON.stringify(h.events)).not.toContain(SENTINEL);
  });

  test("child-authored text never reaches an error: stderr, error messages and early exit", async () => {
    const crashed = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.stderr(`stack trace with ${SENTINEL}`);
      api.exit(3);
      return true;
    }));
    const error = terminal(crashed)[0] as { code: string; message: string };
    expect(error.code).toBe("agy_acp_protocol");
    expect(error.message).toContain("exit code 3");
    const failed = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.error(frame.id, -32603, `internal: ${SENTINEL}`);
      return true;
    }));
    for (const h of [crashed, failed]) expect(JSON.stringify(h.events)).not.toContain(SENTINEL);
  });

  test("a caller abort during the prompt sends session/cancel and emits no terminal", async () => {
    const abort = new AbortController();
    const h = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial" } });
      queueMicrotask(() => abort.abort());
      return true;
    }), { abort });
    expect(methods(h)).toContain("session/cancel");
    expect(terminal(h)).toEqual([]);
  });
});

describe("agy acp use policy at runTurn", () => {
  test("disallowed turns are refused before any probe or spawn", async () => {
    const cases: Array<[Parameters<typeof run>[1], string]> = [
      [{ headers: new Headers({ "x-codex-parent-thread-id": "" }) }, "agy_acp_interactive_only"],
      [{ comboAttempt: true }, "agy_acp_interactive_only"],
      [{ internalDecisionCall: true }, "agy_acp_interactive_only"],
      [{ subagentFallback: true }, "agy_acp_interactive_only"],
      [{ agyAcpUnattendedHttpTurn: true }, "agy_acp_interactive_only"],
      [{ local: false }, "agy_acp_local_only"],
    ];
    for (const [opts, code] of cases) {
      const h = await run(script(), opts);
      expect(h.spawned).toBe(0);
      expect(h.probed).toBe(0);
      expect(terminal(h)).toEqual([expect.objectContaining({ type: "error", status: 403, errorType: "permission_error", code })]);
      expect((terminal(h)[0] as { message: string }).message).toMatch(/Gemini API key or Vertex AI/);
    }
  });

  test("a missing or old CLI fails closed with the install hint", async () => {
    const missing = await run(script(), { deps: { resolveBinary: () => undefined } });
    expect(terminal(missing)[0]).toMatchObject({ status: 503, code: "agy_acp_unavailable" });
    const old = await run(script(), { deps: { probeVersion: async () => ({ ok: false, reason: "too_old", version: "1.3.3" }) } });
    expect((terminal(old)[0] as { message: string }).message).toContain("found 1.3.3");
    expect(old.spawned).toBe(0);
  });
});

describe("host tools and multimodal replay", () => {
  const tool = { name: "read_fixture", description: "Read a test fixture", parameters: { type: "object", properties: {} } };
  function withTool(): OcxParsedRequest {
    const request = parsed();
    request.context.tools = [tool];
    return request;
  }
  const call = { toolCallId: "local-1", name: "mcp_opencodex_read_fixture", rawInput: { toolSummary: "Read fixture" } };

  test("enforces the host argument limits on both ACP call paths and cleans up the turn", async () => {
    let nested: unknown = null;
    for (let depth = 0; depth < 64; depth++) nested = [nested];
    const cases = [
      { rawInput: { items: nested } },
      { rawInput: { items: Array(10_000).fill(null) } },
      { args: { text: "x".repeat(TRANSLATOR_MAX_CALL_ARGUMENT_BYTES) } },
    ];
    for (const args of cases) {
      const result = await run(script((frame, api) => {
        if (frame.method !== "session/prompt") return;
        const toolCall = { toolCallId: call.toolCallId, name: call.name, ...args };
        if ("args" in args) api.request(101, "session/request_permission", { sessionId: "s1", toolCall });
        else api.notify({ sessionUpdate: "tool_call", ...toolCall });
        return true;
      }), { parsed: withTool(), deps: { createWorkspace: () => createTurnWorkspace(tmpdir() + "/test-home") } });
      expect(terminal(result)).toMatchObject([{ type: "error", code: "agy_acp_protocol" }]);
      expect(result.events.some(event => event.type === "tool_call_start")).toBe(false);
      expect(existsSync(result.cwd)).toBe(false);
    }
  });

  test("returns a declared call to the host after cleanup and replays its image result alongside the attachment", async () => {
    const request = withTool();
    const first = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.request(101, "session/request_permission", { sessionId: "s1", toolCall: {
        ...call, rawInput: { ...call.rawInput, rows: [{ text: "café", ready: false }, null] },
      } });
      return true;
    }), { parsed: request, deps: { createWorkspace: () => createTurnWorkspace(tmpdir() + "/test-home") } });
    expect(existsSync(first.cwd)).toBe(false);
    expect(first.sent.find(frame => frame.id === 101)?.result).toEqual({ outcome: { outcome: "cancelled" } });
    const start = first.events.find(event => event.type === "tool_call_start");
    expect(start?.name).toBe(tool.name);
    expect(first.events.find(event => event.type === "tool_call_delta")).toMatchObject({
      arguments: JSON.stringify({ rows: [{ text: "café", ready: false }, null] }),
    });
    expect(terminal(first)).toMatchObject([{ type: "done", stopReason: "tool_use" }]);

    const image = (data: string) => ({ type: "image" as const, imageUrl: "data:image/png;base64," + data });
    request.context.messages = [
      { role: "user", content: [image("AQ==")], timestamp: 0 },
      { role: "assistant", content: [{ type: "toolCall", name: tool.name, id: start!.id, arguments: {} }], timestamp: 0 },
      { role: "toolResult", toolName: tool.name, toolCallId: start!.id, content: [image("Ag==")], timestamp: 0, isError: false },
    ];
    request.options.toolChoice = "none";
    const second = await run(script(frame => {
      if (frame.method === "session/new") expect(frame.params.mcpServers).toEqual([]);
    }, { image: true }), { parsed: request });
    const blocks = second.sent.find(frame => frame.method === "session/prompt")?.params.prompt;
    expect(blocks.filter((block: Frame) => block.type === "image").map((block: Frame) => block.data)).toEqual(["AQ==", "Ag=="]);
    expect(terminal(second)).toMatchObject([{ type: "done" }]);
    const unsupported = await run(script(), { parsed: request });
    expect(errorCode(unsupported)).toBe("unsupported_input_modality");
    expect(methods(unsupported)).not.toContain("session/prompt");
  });

  test("captures a permission request followed by its cancellation in one stdout read", async () => {
    const result = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.batch([
        { jsonrpc: "2.0", id: 101, method: "session/request_permission", params: { sessionId: "s1", toolCall: call } },
        { jsonrpc: "2.0", id: frame.id, result: { stopReason: "cancelled" } },
      ]);
      return true;
    }), { parsed: withTool(), deps: { createWorkspace: () => createTurnWorkspace(tmpdir() + "/test-home") } });
    expect(terminal(result)).toMatchObject([{ type: "done", stopReason: "tool_use" }]);
    expect(result.events.filter(event => event.type === "tool_call_start")).toHaveLength(1);
    expect(result.sent.find(frame => frame.id === 101)?.result.outcome.outcome).toBe("cancelled");
  });

  test("long latest user input keeps its inline images in order and checks vision capability", async () => {
    const request = parsed();
    const large = { type: "text" as const, text: "x".repeat(MAX_ACP_PROMPT_CHARS) };
    const images = ["AQ==", "Ag=="].map(data => ({ type: "image" as const, imageUrl: "data:image/png;base64," + data }));
    request.context.messages = [{ role: "user", timestamp: 0, content: [large, ...images, large] }];
    const result = await run(script(undefined, { image: true }), { parsed: request });
    const blocks = result.sent.find(frame => frame.method === "session/prompt")!.params.prompt as Frame[];
    expect(blocks.filter(block => block.type === "image").map(block => block.data)).toEqual(["AQ==", "Ag=="]);
    expect(blocks.map(block => block.text ?? "").join("").length).toBeLessThanOrEqual(MAX_ACP_PROMPT_CHARS);
    const unsupported = await run(script(), { parsed: request });
    expect(errorCode(unsupported)).toBe("unsupported_input_modality");
    expect(methods(unsupported)).not.toContain("session/prompt");
  });

  test("a session can request only the exact tool names advertised for this turn", async () => {
    const result = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.request(201, "session/request_permission", { sessionId: "s1", toolCall: { ...call, name: "shell" } });
      api.request(202, "session/request_permission", { sessionId: "another-session", toolCall: call });
      api.notify({ sessionUpdate: "tool_call", ...call, status: "failed" });
      api.reply(frame.id, { stopReason: "end_turn" });
      return true;
    }), { parsed: withTool(), deps: { createWorkspace: () => createTurnWorkspace(tmpdir() + "/test-home") } });
    for (const id of [201, 202]) {
      expect(result.sent.find(frame => frame.id === id)?.result.outcome.outcome).toBe("cancelled");
    }
    expect(result.events.some(event => event.type === "tool_call_start")).toBe(false);
    expect(terminal(result)).toMatchObject([{ type: "done" }]);
  });

  test("discards a captured call when the model changes in the same stdout batch", async () => {
    const result = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.request(201, "session/request_permission", { sessionId: "s1", toolCall: { ...call, name: "shell" } });
      api.notify({ sessionUpdate: "tool_call", ...call });
      api.notify({ sessionUpdate: "config_option_update", configOptions: [modelOption("claude-opus-5-5", OFFERED)] });
      return true;
    }), { parsed: withTool(), deps: { createWorkspace: () => createTurnWorkspace(tmpdir() + "/test-home") } });
    expect(errorCode(result)).toBe("agy_acp_model_switched");
    expect(result.events.some(event => event.type === "tool_call_start")).toBe(false);
  });

  test("large tool output retains the scope, confirmation, call identity and final result", async () => {
    const request = parsed();
    request.context.messages = [
      { role: "user", content: "Fix delta.", timestamp: 0 },
      { role: "assistant", content: [{ type: "text", text: "I will edit and test." }], timestamp: 0 },
      { role: "user", content: "Go ahead.", timestamp: 0 },
      { role: "assistant", content: [{ type: "toolCall", name: "test_delta", id: "result-1", arguments: {} }], timestamp: 0 },
      { role: "toolResult", toolName: "test_delta", toolCallId: "result-1", isError: false, timestamp: 0,
        content: "start of output\n" + "a".repeat(MAX_ACP_PROMPT_CHARS * 2) + "\n3 tests passed" },
    ];
    const result = await run(script(), { parsed: request });
    const text = result.sent.find(frame => frame.method === "session/prompt")?.params.prompt[0].text;
    expect(text.length).toBeLessThanOrEqual(MAX_ACP_PROMPT_CHARS);
    const markers = ["Fix delta.", "I will edit and test.", "Go ahead.", "[call test_delta id=result-1]", "[result id=result-1]", "3 tests passed"];
    let end = 0;
    for (const marker of markers) {
      const index = text.indexOf(marker, end);
      expect(index).toBeGreaterThanOrEqual(end);
      end = index + marker.length;
    }
  });

  test("drops a pending tool call when the same stdout batch reports it failed or non-permission cancelled", async () => {
    for (const status of ["failed", "cancelled"] as const) {
      const result = await run(script((frame, api) => {
        if (frame.method !== "session/prompt") return;
        api.batch([
          { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", ...call } } },
          // ACP tool_call_update frequently carries only toolCallId + status.
          { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call_update", toolCallId: call.toolCallId, status } } },
          { jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } },
        ]);
        return true;
      }), { parsed: withTool(), deps: { createWorkspace: () => createTurnWorkspace(tmpdir() + "/test-home") } });
      expect(result.events.some(event => event.type === "tool_call_start")).toBe(false);
      expect(terminal(result)).toMatchObject([{ type: "done" }]);
    }
  });

  test("drops a permission-captured call on same-batch failure, but preserves it on adapter-triggered cancellation", async () => {
    const failed = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.batch([
        { jsonrpc: "2.0", id: 101, method: "session/request_permission", params: { sessionId: "s1", toolCall: call } },
        { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call_update", toolCallId: call.toolCallId, status: "failed" } } },
        { jsonrpc: "2.0", id: frame.id, result: { stopReason: "cancelled" } },
      ]);
      return true;
    }), { parsed: withTool(), deps: { createWorkspace: () => createTurnWorkspace(tmpdir() + "/test-home") } });
    expect(failed.events.some(event => event.type === "tool_call_start")).toBe(false);
    expect(errorCode(failed)).toBe("agy_acp_cancelled");

    const cancelledAfterPermission = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.batch([
        { jsonrpc: "2.0", id: 102, method: "session/request_permission", params: { sessionId: "s1", toolCall: call } },
        { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call_update", toolCallId: call.toolCallId, status: "cancelled" } } },
        { jsonrpc: "2.0", id: frame.id, result: { stopReason: "cancelled" } },
      ]);
      return true;
    }), { parsed: withTool(), deps: { createWorkspace: () => createTurnWorkspace(tmpdir() + "/test-home") } });
    expect(cancelledAfterPermission.events.filter(event => event.type === "tool_call_start")).toHaveLength(1);
    expect(terminal(cancelledAfterPermission)).toMatchObject([{ type: "done", stopReason: "tool_use" }]);
  });

  test("bounds per-image and aggregate encoded image bytes before sending session/prompt", async () => {
    const oversizedSingle = parsed();
    oversizedSingle.context.messages = [{
      role: "user",
      timestamp: 0,
      content: [{ type: "image", imageUrl: "data:image/png;base64," + "A".repeat(MAX_ACP_IMAGE_ENCODED_BYTES + 4) }],
    }];
    const singleResult = await run(script(undefined, { image: true }), { parsed: oversizedSingle });
    expect(errorCode(singleResult)).toBe("unsupported_input_modality");
    expect(methods(singleResult)).not.toContain("session/prompt");

    const halfOverAggregate = Math.floor(MAX_ACP_TOTAL_IMAGE_ENCODED_BYTES / 2) + 4;
    expect(halfOverAggregate).toBeLessThanOrEqual(MAX_ACP_IMAGE_ENCODED_BYTES);
    const oversizedTotal = parsed();
    oversizedTotal.context.messages = [{
      role: "user",
      timestamp: 0,
      content: [
        { type: "image", imageUrl: "data:image/png;base64," + "A".repeat(halfOverAggregate) },
        { type: "image", imageUrl: "data:image/png;base64," + "B".repeat(halfOverAggregate) },
      ],
    }];
    const totalResult = await run(script(undefined, { image: true }), { parsed: oversizedTotal });
    expect(errorCode(totalResult)).toBe("unsupported_input_modality");
    expect(methods(totalResult)).not.toContain("session/prompt");

    for (const badUrl of [
      "data:image/png;base64," + "\\".repeat(128),
      `data:image/${"a".repeat(100)};base64,AQ==`,
    ]) {
      const invalid = parsed();
      invalid.context.messages = [{ role: "user", timestamp: 0, content: [{ type: "image", imageUrl: badUrl }] }];
      const res = await run(script(undefined, { image: true }), { parsed: invalid });
      expect(errorCode(res)).toBe("unsupported_input_modality");
      expect(methods(res)).not.toContain("session/prompt");
    }
  });

  test("ignores a new tool call after a deferred prompt reply when the first pending call fails in the same batch", async () => {
    const secondCall = { ...call, toolCallId: "local-2" };
    const result = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.batch([
        { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", ...call } } },
        { jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } },
        { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call_update", toolCallId: call.toolCallId, status: "failed" } } },
        { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", ...secondCall } } },
      ]);
      return true;
    }), { parsed: withTool(), deps: { createWorkspace: () => createTurnWorkspace(tmpdir() + "/test-home") } });
    expect(result.events.some(event => event.type === "tool_call_start")).toBe(false);
    expect(terminal(result)).toMatchObject([{ type: "done" }]);
  });
});

describe.skipIf(process.platform === "win32")("manually selected agy accounts", () => {
  test("add, select and reset keep each CLI-owned login separate", async () => {
    const { mkdirSync } = await import("node:fs");
    const { addProfile } = await import("../../src/cli/account-agy");
    const { agyCatalogSelection, profileNames, removeProfile, selectedLaunch, selectProfile } = await import("../../src/adapters/agy-acp/profiles");
    const root = mkdtempSync(join(tmpdir(), "ocx-agy-account-test-"));
    const config = join(root, "config");
    const profiles = join(root, "profiles");
    const signIn = (dir: string) => {
      const data = join(dir, "antigravity-cli");
      mkdirSync(data, { mode: 0o700 });
      writeFileSync(join(data, "antigravity-oauth-token"), "fixture", { mode: 0o600 });
    };
    try {
      expect(selectedLaunch("1.5.3", config, profiles).args).toEqual([]);
      addProfile(profiles, "work", signIn);
      addProfile(profiles, "personal", signIn);
      expect(() => addProfile(profiles, "work", signIn)).toThrow();
      expect(() => addProfile(profiles, "../escape", signIn)).toThrow();
      expect(() => addProfile(profiles, "pending", () => {})).toThrow();
      expect(profileNames(profiles)).toEqual(["personal", "work"]);
      for (const name of ["work", "personal", "work"]) {
        selectProfile(name, config, profiles);
        const launch = selectedLaunch("1.5.18", config, profiles);
        expect(launch.args).toContain(join(profiles, name));
        expect(launch.env).toMatchObject({ GEMINI_HOME: join(profiles, name), AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true" });
      }
      const previousCatalog = agyCatalogSelection(config, profiles)?.authority;
      expect(previousCatalog).toBeDefined();
      removeProfile("work", config, profiles);
      addProfile(profiles, "work", signIn);
      selectProfile("work", config, profiles);
      expect(agyCatalogSelection(config, profiles)?.authority).not.toBe(previousCatalog);
      expect(() => selectProfile("missing", config, profiles)).toThrow();
      expect(() => selectedLaunch("1.5.3", config, profiles)).toThrow();
      renameSync(join(profiles, "work"), join(profiles, ".away"));
      expect(() => selectedLaunch("1.5.18", config, profiles)).toThrow();
      selectProfile("default", config, profiles);
      expect(selectedLaunch("1.5.3", config, profiles)).toEqual({ args: [], env: {} });
    } finally {
      await removeTreeWithRetry(root);
    }
  });
});

describe("session resume", () => {
  const tool = { name: "read_fixture", description: "Read a test fixture", parameters: { type: "object", properties: {} } };
  const call = { toolCallId: "local-1", name: "mcp_opencodex_read_fixture", rawInput: { toolSummary: "Read fixture" } };

  test("tool-call round followed by tool result sends session/resume when the first child exited and prompts with calls before results", async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "ocx-agy-resume-home-"));
    try {
      let promptId: unknown;
      const firstRequest = parsed();
      firstRequest.context.tools = [tool];
      firstRequest.context.messages = [{ role: "user", content: "ORIGINAL-USER-ASK" }];
      const first = await run(script((frame, api) => {
        if (frame.method === "session/prompt") {
          promptId = frame.id;
          api.notify({ sessionUpdate: "tool_call", ...call });
          return true;
        }
        if (frame.method === "session/cancel") {
          api.reply(promptId, { stopReason: "cancelled", usage: { inputTokens: 12, outputTokens: 4 } });
          api.exit(0);
          return true;
        }
      }, { resume: true }), {
        parsed: firstRequest,
        deps: { createWorkspace: () => createTurnWorkspace(fakeHome) },
      });
      const startEvent = first.events.find((e): e is Extract<AdapterEvent, { type: "tool_call_start" }> => e.type === "tool_call_start");
      expect(startEvent).toBeDefined();
      expect(terminal(first)).toMatchObject([{ type: "done", stopReason: "tool_use", usage: { inputTokens: 12, outputTokens: 4 } }]);
      expect(existsSync(first.cwd)).toBe(true);

      const secondRequest = parsed();
      secondRequest.context.tools = [tool];
      secondRequest.context.messages = [
        { role: "user", content: "ORIGINAL-USER-ASK" },
        { role: "assistant", content: [{ type: "toolCall", id: startEvent!.id, name: "read_fixture", arguments: {} }] },
        { role: "toolResult", toolCallId: startEvent!.id, toolName: "read_fixture", content: "TOOL-RESULT-PAYLOAD", isError: false },
      ];
      const second = await run(script(undefined, { resume: true }), {
        parsed: secondRequest,
        deps: { createWorkspace: () => createTurnWorkspace(fakeHome) },
      });
      expect(methods(second)).toContain("session/resume");
      expect(methods(second)).not.toContain("session/new");
      const resumeFrame = second.sent.find(f => f.method === "session/resume");
      expect(resumeFrame?.params.sessionId).toBe("s1");
      expect(second.cwd).toBe(first.cwd);
      const promptFrame = second.sent.find(f => f.method === "session/prompt");
      const promptText = promptFrame?.params.prompt.map((b: { text?: string }) => b.text ?? "").join("") ?? "";
      expect(promptText).toContain(`[call read_fixture id=${startEvent!.id}]`);
      expect(promptText).toContain("TOOL-RESULT-PAYLOAD");
      expect(promptText.indexOf(`[call read_fixture id=${startEvent!.id}]`)).toBeLessThan(promptText.indexOf("TOOL-RESULT-PAYLOAD"));
      expect(promptText).not.toContain("ORIGINAL-USER-ASK");
      expect(promptText).not.toContain("be brief");
      expect(terminal(second)).toMatchObject([{ type: "done" }]);
    } finally {
      clearKeptSessionsForTests();
      await removeTreeWithRetry(fakeHome);
    }
  });

  test("end_turn reply resumes for matching history and does not resume when earlier history differs", async () => {
    const firstRequest = parsed();
    firstRequest.context.messages = [
      { role: "user", content: "topic alpha" },
      { role: "assistant", content: [{ type: "text", text: "ack alpha" }] },
      { role: "user", content: "continue" },
    ];
    const first = await run(script(undefined, { resume: true }), { parsed: firstRequest });
    expect(terminal(first)).toMatchObject([{ type: "done" }]);
    expect(first.removed).toBe(false);

    // Different earlier history sharing the same last user text ("continue") and assistant reply ("hello").
    const otherConversation = parsed();
    otherConversation.context.messages = [
      { role: "user", content: "topic beta" },
      { role: "assistant", content: [{ type: "text", text: "ack beta" }] },
      { role: "user", content: "continue" },
      { role: "assistant", content: [{ type: "text", text: "hello" }] },
      { role: "user", content: "next step" },
    ];
    const mismatched = await run(script(undefined, { resume: true }), { parsed: otherConversation });
    expect(methods(mismatched)).toContain("session/new");
    expect(methods(mismatched)).not.toContain("session/resume");

    // Matching full history consumes the kept session and reuses its live child directly.
    const sameConversation = parsed();
    sameConversation.context.messages = [
      { role: "user", content: "topic alpha" },
      { role: "assistant", content: [{ type: "text", text: "ack alpha" }] },
      { role: "user", content: "continue" },
      { role: "assistant", content: [{ type: "text", text: "hello" }] },
      { role: "user", content: "next step" },
    ];
    const resumed = await run(script(undefined, { resume: true }), { parsed: sameConversation });
    expect(resumed.spawned).toBe(0);
    expect(methods(first)).toEqual(["initialize", "session/new", "session/prompt", "session/prompt"]);
    const promptFrame = first.sent.filter(f => f.method === "session/prompt")[1];
    const promptText = promptFrame?.params.prompt.map((b: { text?: string }) => b.text ?? "").join("") ?? "";
    expect(promptText).toContain("next step");
    expect(promptText).not.toContain("topic alpha");

    // Replaying the same request a second time does not reuse the consumed entry.
    const replay = await run(script(undefined, { resume: true }), { parsed: sameConversation });
    expect(methods(replay)).toContain("session/new");
    expect(methods(replay)).not.toContain("session/resume");
  });

  test("session/resume error falls back to session/new with full replay", async () => {
    const firstRequest = parsed();
    firstRequest.context.messages = [{ role: "user", content: "FIRST-TURN-HISTORY" }];
    await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } });
      api.reply(frame.id, { stopReason: "end_turn" });
      api.exit(0);
      return true;
    }, { resume: true }), { parsed: firstRequest });

    const followUp = parsed();
    followUp.context.messages = [
      { role: "user", content: "FIRST-TURN-HISTORY" },
      { role: "assistant", content: [{ type: "text", text: "hello" }] },
      { role: "user", content: "FOLLOW-UP-QUESTION" },
    ];
    const fallback = await run(script((frame, api) => {
      if (frame.method === "session/resume") {
        api.error(frame.id, -32002, "session not found");
        return true;
      }
    }, { resume: true }), { parsed: followUp });
    expect(methods(fallback)).toContain("session/resume");
    expect(methods(fallback)).toContain("session/new");
    const promptFrame = fallback.sent.find(f => f.method === "session/prompt");
    const promptText = promptFrame?.params.prompt.map((b: { text?: string }) => b.text ?? "").join("") ?? "";
    expect(promptText).toContain("FIRST-TURN-HISTORY");
    expect(promptText).toContain("FOLLOW-UP-QUESTION");
    expect(promptText).toContain("be brief");
    expect(terminal(fallback)).toMatchObject([{ type: "done" }]);
  });

  test("does not send session/resume when sessionCapabilities.resume is not advertised", async () => {
    let removed = false;
    keepSessionForTests("call_kept_1", "s-kept", {
      dir: "/tmp/ocx-agy-acp-kept",
      tmp: "/tmp/ocx-agy-acp-kept/.tmp",
      remove: async () => { removed = true; },
    }, "gemini-3.8-flash");

    const followUp = parsed();
    followUp.context.systemPrompt = [];
    followUp.context.messages = [
      { role: "user", content: "ORIGINAL-ASK" },
      { role: "assistant", content: [{ type: "toolCall", id: "call_kept_1", name: "read_fixture", arguments: {} }] },
      { role: "toolResult", toolCallId: "call_kept_1", toolName: "read_fixture", content: "RESULT", isError: false },
    ];
    const result = await run(script(undefined, { resume: false }), { parsed: followUp });
    expect(methods(result)).not.toContain("session/resume");
    expect(methods(result)).toContain("session/new");
    const promptFrame = result.sent.find(f => f.method === "session/prompt");
    const promptText = promptFrame?.params.prompt.map((b: { text?: string }) => b.text ?? "").join("") ?? "";
    expect(promptText).toContain("ORIGINAL-ASK");
    expect(promptText).toContain("RESULT");
    expect(removed).toBe(true);
    expect(terminal(result)).toMatchObject([{ type: "done" }]);
  });

  test("captures sibling tool calls (failed after cancel) in order, reuses the live child, and sends calls before results", async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "ocx-agy-live-parallel-"));
    try {
      let spawns = 0;
      let reaped = 0;
      const sent: Frame[] = [];
      let promptCount = 0;
      let firstPromptId: unknown;
      const adapter = createAgyAcpAdapter(provider, {
        resolveBinary: () => process.execPath,
        probeVersion: async () => ({ ok: true, version: "1.5.3" }),
        createWorkspace: () => createTurnWorkspace(fakeHome),
        reap: async () => { reaped++; },
        spawn: () => {
          spawns++;
          const child = new FakeChild();
          script((frame, api) => {
            if (frame.method === "session/prompt") {
              promptCount++;
              if (promptCount === 1) {
                firstPromptId = frame.id;
                api.notify({ sessionUpdate: "tool_call", toolCallId: "local-1", status: "in_progress", name: call.name, rawInput: { path: "a" } });
                return true;
              }
              api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "all three read" } });
              api.reply(frame.id, { stopReason: "end_turn" });
              return true;
            }
            if (frame.method === "session/cancel") {
              api.batch([
                { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: "local-2", status: "failed", name: call.name, rawInput: { path: "b" } } } },
                { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: "local-3", status: "failed", name: call.name, rawInput: { path: "c" } } } },
                { jsonrpc: "2.0", id: firstPromptId, result: { stopReason: "cancelled", usage: { inputTokens: 20, outputTokens: 5 } } },
              ]);
              return true;
            }
          }, { resume: true })(child, sent);
          return child as unknown as AgyAcpChild;
        },
      });

      const firstRequest = parsed();
      firstRequest.context.tools = [tool];
      firstRequest.context.messages = [{ role: "user", content: "ORIGINAL-ASK" }];
      const firstEvents: AdapterEvent[] = [];
      await runWithRequestPeer({ local: true }, () =>
        adapter.runTurn!(firstRequest, { headers: new Headers(), translatorBudget: undefined as never }, e => firstEvents.push(e)),
      );

      expect(spawns).toBe(1);
      expect(reaped).toBe(0);
      const starts = firstEvents.filter((e): e is Extract<AdapterEvent, { type: "tool_call_start" }> => e.type === "tool_call_start");
      const deltas = firstEvents.filter((e): e is Extract<AdapterEvent, { type: "tool_call_delta" }> => e.type === "tool_call_delta");
      expect(starts).toHaveLength(3);
      expect(deltas.map(d => JSON.parse(d.arguments).path)).toEqual(["a", "b", "c"]);
      expect(firstEvents.at(-1)).toMatchObject({ type: "done", stopReason: "tool_use", usage: { inputTokens: 20, outputTokens: 5 } });

      const secondRequest = parsed();
      secondRequest.context.tools = [tool];
      secondRequest.context.messages = [
        { role: "user", content: "ORIGINAL-ASK" },
        { role: "assistant", content: starts.map((s, i) => ({ type: "toolCall", id: s.id, name: "read_fixture", arguments: { path: ["a", "b", "c"][i] } })) },
        { role: "toolResult", toolCallId: starts[0]!.id, toolName: "read_fixture", content: "RESULT-A", isError: false },
        { role: "toolResult", toolCallId: starts[1]!.id, toolName: "read_fixture", content: "RESULT-B", isError: false },
        { role: "toolResult", toolCallId: starts[2]!.id, toolName: "read_fixture", content: "RESULT-C", isError: false },
      ];
      const secondEvents: AdapterEvent[] = [];
      await runWithRequestPeer({ local: true }, () =>
        adapter.runTurn!(secondRequest, { headers: new Headers(), translatorBudget: undefined as never }, e => secondEvents.push(e)),
      );

      expect(spawns).toBe(1);
      expect(sent.filter(f => typeof f.method === "string").map(f => f.method)).toEqual([
        "initialize", "session/new", "session/prompt", "session/cancel", "session/prompt",
      ]);
      const secondPrompt = sent.filter(f => f.method === "session/prompt")[1];
      const promptText = secondPrompt?.params.prompt.map((b: { text?: string }) => b.text ?? "").join("") ?? "";
      expect(promptText).not.toContain("ORIGINAL-ASK");
      for (const s of starts) expect(promptText).toContain(`[call read_fixture id=${s.id}]`);
      expect(promptText.indexOf(`[call read_fixture id=${starts[2]!.id}]`)).toBeLessThan(promptText.indexOf("RESULT-A"));
      expect(promptText).toContain("RESULT-B");
      expect(promptText).toContain("RESULT-C");
      expect(secondEvents.at(-1)).toEqual({ type: "done" });
    } finally {
      clearKeptSessionsForTests();
      await removeTreeWithRetry(fakeHome);
    }
  });

  test("ignores a sibling tool call id already reported earlier in the session", async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "ocx-agy-live-seen-"));
    try {
      let promptCount = 0;
      let activePromptId: unknown;
      const adapter = createAgyAcpAdapter(provider, {
        resolveBinary: () => process.execPath,
        probeVersion: async () => ({ ok: true, version: "1.5.3" }),
        createWorkspace: () => createTurnWorkspace(fakeHome),
        reap: async () => {},
        spawn: () => {
          const child = new FakeChild();
          script((frame, api) => {
            if (frame.method === "session/prompt") {
              promptCount++;
              activePromptId = frame.id;
              if (promptCount === 1) {
                api.notify({ sessionUpdate: "tool_call", toolCallId: "local-1", status: "in_progress", name: call.name, rawInput: { step: 1 } });
              } else {
                // Re-announce local-2 from turn 1 alongside a genuinely new local-3.
                api.batch([
                  { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: "local-2", status: "in_progress", name: call.name, rawInput: { step: 2 } } } },
                  { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: "local-3", status: "in_progress", name: call.name, rawInput: { step: 3 } } } },
                ]);
              }
              return true;
            }
            if (frame.method === "session/cancel") {
              if (promptCount === 1) {
                api.batch([
                  { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: "local-2", status: "failed", name: call.name, rawInput: { step: 2 } } } },
                  { jsonrpc: "2.0", id: activePromptId, result: { stopReason: "cancelled" } },
                ]);
              } else {
                api.batch([
                  { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: "local-1", status: "failed", name: call.name, rawInput: { step: 1 } } } },
                  { jsonrpc: "2.0", id: activePromptId, result: { stopReason: "cancelled" } },
                ]);
              }
              return true;
            }
          }, { resume: true })(child, []);
          return child as unknown as AgyAcpChild;
        },
      });

      const firstRequest = parsed();
      firstRequest.context.tools = [tool];
      const firstEvents: AdapterEvent[] = [];
      await runWithRequestPeer({ local: true }, () =>
        adapter.runTurn!(firstRequest, { headers: new Headers(), translatorBudget: undefined as never }, e => firstEvents.push(e)),
      );
      const firstStarts = firstEvents.filter((e): e is Extract<AdapterEvent, { type: "tool_call_start" }> => e.type === "tool_call_start");
      expect(firstStarts).toHaveLength(2);

      const secondRequest = parsed();
      secondRequest.context.tools = [tool];
      secondRequest.context.messages = [
        { role: "user", content: "hi there" },
        { role: "assistant", content: firstStarts.map(s => ({ type: "toolCall", id: s.id, name: "read_fixture", arguments: {} })) },
        { role: "toolResult", toolCallId: firstStarts[0]!.id, toolName: "read_fixture", content: "ok1", isError: false },
        { role: "toolResult", toolCallId: firstStarts[1]!.id, toolName: "read_fixture", content: "ok2", isError: false },
      ];
      const secondEvents: AdapterEvent[] = [];
      await runWithRequestPeer({ local: true }, () =>
        adapter.runTurn!(secondRequest, { headers: new Headers(), translatorBudget: undefined as never }, e => secondEvents.push(e)),
      );
      const secondDeltas = secondEvents.filter((e): e is Extract<AdapterEvent, { type: "tool_call_delta" }> => e.type === "tool_call_delta");
      expect(secondDeltas.map(d => JSON.parse(d.arguments).step)).toEqual([3]);
    } finally {
      clearKeptSessionsForTests();
      await removeTreeWithRetry(fakeHome);
    }
  });

  test("takes the cold path with a new spawn when the client tool catalog changes", async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "ocx-agy-live-tools-change-"));
    try {
      let spawns = 0;
      let reaped = 0;
      const sentPerSpawn: Frame[][] = [];
      const adapter = createAgyAcpAdapter(provider, {
        resolveBinary: () => process.execPath,
        probeVersion: async () => ({ ok: true, version: "1.5.3" }),
        createWorkspace: () => createTurnWorkspace(fakeHome),
        reap: async () => { reaped++; },
        spawn: () => {
          spawns++;
          const sent: Frame[] = [];
          sentPerSpawn.push(sent);
          const child = new FakeChild();
          script(undefined, { resume: true })(child, sent);
          return child as unknown as AgyAcpChild;
        },
      });

      const firstRequest = parsed();
      firstRequest.context.tools = [tool];
      firstRequest.context.messages = [{ role: "user", content: "first turn" }];
      await runWithRequestPeer({ local: true }, () =>
        adapter.runTurn!(firstRequest, { headers: new Headers(), translatorBudget: undefined as never }, () => {}),
      );
      expect(spawns).toBe(1);
      expect(reaped).toBe(0);

      const secondRequest = parsed();
      secondRequest.context.tools = [tool, { name: "write_fixture", description: "Write a fixture", parameters: { type: "object", properties: {} } }];
      secondRequest.context.messages = [
        { role: "user", content: "first turn" },
        { role: "assistant", content: [{ type: "text", text: "hello" }] },
        { role: "user", content: "second turn" },
      ];
      await runWithRequestPeer({ local: true }, () =>
        adapter.runTurn!(secondRequest, { headers: new Headers(), translatorBudget: undefined as never }, () => {}),
      );
      expect(spawns).toBe(2);
      expect(reaped).toBe(1);
      expect(sentPerSpawn[1]!.filter(f => typeof f.method === "string").map(f => f.method)).toEqual([
        "initialize", "session/resume", "session/prompt",
      ]);
    } finally {
      clearKeptSessionsForTests();
      await removeTreeWithRetry(fakeHome);
    }
  });

  test("client tool instruction encourages parallel independent calls instead of one at a time", async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "ocx-agy-tool-instr-"));
    try {
      const request = parsed();
      request.context.tools = [tool];
      const h = await run(script(), {
        parsed: request,
        deps: { createWorkspace: () => createTurnWorkspace(fakeHome) },
      });
      const promptFrame = h.sent.find(f => f.method === "session/prompt");
      const promptText = promptFrame?.params.prompt.map((b: { text?: string }) => b.text ?? "").join("") ?? "";
      expect(promptText).not.toContain("one client tool at a time");
      expect(promptText).toContain("Call independent client tools together in one step");
    } finally {
      clearKeptSessionsForTests();
      await removeTreeWithRetry(fakeHome);
    }
  });

  test("takes the cold path with a new spawn when toolChoice changes", async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "ocx-agy-live-toolchoice-"));
    try {
      let spawns = 0;
      let reaped = 0;
      const sentPerSpawn: Frame[][] = [];
      const adapter = createAgyAcpAdapter(provider, {
        resolveBinary: () => process.execPath,
        probeVersion: async () => ({ ok: true, version: "1.5.3" }),
        createWorkspace: () => createTurnWorkspace(fakeHome),
        reap: async () => { reaped++; },
        spawn: () => {
          spawns++;
          const sent: Frame[] = [];
          sentPerSpawn.push(sent);
          const child = new FakeChild();
          script(undefined, { resume: true })(child, sent);
          return child as unknown as AgyAcpChild;
        },
      });

      const firstRequest = parsed();
      firstRequest.context.tools = [tool];
      firstRequest.options.toolChoice = "auto";
      firstRequest.context.messages = [{ role: "user", content: "first turn" }];
      await runWithRequestPeer({ local: true }, () =>
        adapter.runTurn!(firstRequest, { headers: new Headers(), translatorBudget: undefined as never }, () => {}),
      );
      expect(spawns).toBe(1);
      expect(reaped).toBe(0);

      const secondRequest = parsed();
      secondRequest.context.tools = [tool];
      secondRequest.options.toolChoice = "none";
      secondRequest.context.messages = [
        { role: "user", content: "first turn" },
        { role: "assistant", content: [{ type: "text", text: "hello" }] },
        { role: "user", content: "second turn" },
      ];
      await runWithRequestPeer({ local: true }, () =>
        adapter.runTurn!(secondRequest, { headers: new Headers(), translatorBudget: undefined as never }, () => {}),
      );
      expect(spawns).toBe(2);
      expect(reaped).toBe(1);
      expect(sentPerSpawn[1]!.filter(f => typeof f.method === "string").map(f => f.method)).toEqual([
        "initialize", "session/resume", "session/prompt",
      ]);
    } finally {
      clearKeptSessionsForTests();
      await removeTreeWithRetry(fakeHome);
    }
  });

  test("end_turn key distinguishes non-text parts while ignoring thinking parts", async () => {
    const imgA = { type: "image" as const, imageUrl: "data:image/png;base64,AAAA" };
    const imgB = { type: "image" as const, imageUrl: "data:image/png;base64,BBBB" };
    const firstRequest = parsed();
    firstRequest.context.messages = [{ role: "user", timestamp: 0, content: [{ type: "text", text: "describe" }, imgA] }];
    const first = await run(script(undefined, { resume: true, image: true }), { parsed: firstRequest });
    expect(terminal(first)).toMatchObject([{ type: "done" }]);

    // Same text but a different inline image must not reuse the kept session.
    const changedImage = parsed();
    changedImage.context.messages = [
      { role: "user", timestamp: 0, content: [{ type: "text", text: "describe" }, imgB] },
      { role: "assistant", content: [{ type: "text", text: "hello" }] },
      { role: "user", content: "follow up" },
    ];
    const mismatched = await run(script(undefined, { resume: true, image: true }), { parsed: changedImage });
    expect(methods(mismatched)).toContain("session/new");
    expect(methods(mismatched)).not.toContain("session/resume");

    // Same image with a thinking block in the assistant message still matches and reuses the live child.
    const sameImage = parsed();
    sameImage.context.messages = [
      { role: "user", timestamp: 0, content: [{ type: "text", text: "describe" }, imgA] },
      { role: "assistant", content: [{ type: "thinking", thinking: "ignored" }, { type: "text", text: "hello" }] },
      { role: "user", content: "follow up" },
    ];
    const resumed = await run(script(undefined, { resume: true, image: true }), { parsed: sameImage });
    expect(resumed.spawned).toBe(0);
    expect(methods(first)).toEqual(["initialize", "session/new", "session/prompt", "session/prompt"]);
  });

  test("drops kept session and live child when selected agy account changes", async () => {
    let launch = { args: ["--gemini-dir", "/tmp/acct-a"], env: { GEMINI_HOME: "/tmp/acct-a" } };
    const launchSpy = spyOn(agyProfiles, "selectedLaunch").mockImplementation(() => launch);
    try {
      let spawns = 0;
      let reaped = 0;
      const sentPerSpawn: Frame[][] = [];
      const adapter = createAgyAcpAdapter(provider, {
        resolveBinary: () => process.execPath,
        probeVersion: async () => ({ ok: true, version: "1.5.18" }),
        createWorkspace: async () => ({ dir: "/tmp/ocx-agy-acp-acct", tmp: "/tmp/ocx-agy-acp-acct/.tmp", remove: async () => {} }),
        reap: async () => { reaped++; },
        spawn: () => {
          spawns++;
          const sent: Frame[] = [];
          sentPerSpawn.push(sent);
          const child = new FakeChild();
          script(undefined, { resume: true })(child, sent);
          return child as unknown as AgyAcpChild;
        },
      });

      const firstRequest = parsed();
      firstRequest.context.messages = [{ role: "user", content: "ACCOUNT-A-HISTORY" }];
      await runWithRequestPeer({ local: true }, () =>
        adapter.runTurn!(firstRequest, { headers: new Headers(), translatorBudget: undefined as never }, () => {}),
      );
      expect(spawns).toBe(1);
      expect(reaped).toBe(0);

      launch = { args: ["--gemini-dir", "/tmp/acct-b"], env: { GEMINI_HOME: "/tmp/acct-b" } };
      const secondRequest = parsed();
      secondRequest.context.messages = [
        { role: "user", content: "ACCOUNT-A-HISTORY" },
        { role: "assistant", content: [{ type: "text", text: "hello" }] },
        { role: "user", content: "second turn" },
      ];
      await runWithRequestPeer({ local: true }, () =>
        adapter.runTurn!(secondRequest, { headers: new Headers(), translatorBudget: undefined as never }, () => {}),
      );
      expect(spawns).toBe(2);
      expect(reaped).toBe(1);
      const secondMethods = sentPerSpawn[1]!.filter(f => typeof f.method === "string").map(f => f.method);
      expect(secondMethods).toContain("session/new");
      expect(secondMethods).not.toContain("session/resume");
      const promptFrame = sentPerSpawn[1]!.find(f => f.method === "session/prompt");
      const promptText = promptFrame?.params.prompt.map((b: { text?: string }) => b.text ?? "").join("") ?? "";
      expect(promptText).toContain("ACCOUNT-A-HISTORY");
    } finally {
      launchSpy.mockRestore();
      clearKeptSessionsForTests();
    }
  });

  test("does not reuse or delete kept sessions when system text changes", async () => {
    const firstRequest = parsed();
    firstRequest.context.systemPrompt = ["sys-alpha"];
    firstRequest.context.messages = [{ role: "user", content: "hello alpha" }];
    const first = await run(script(undefined, { resume: true }), { parsed: firstRequest });
    expect(terminal(first)).toMatchObject([{ type: "done" }]);

    // Different system text must miss without deleting the kept entry.
    const differentSystem = parsed();
    differentSystem.context.systemPrompt = ["sys-beta"];
    differentSystem.context.messages = [
      { role: "user", content: "hello alpha" },
      { role: "assistant", content: [{ type: "text", text: "hello" }] },
      { role: "user", content: "next" },
    ];
    const missed = await run(script(undefined, { resume: true }), { parsed: differentSystem });
    expect(methods(missed)).toContain("session/new");
    expect(methods(missed)).not.toContain("session/resume");

    // Original system text still finds and reuses the live kept session.
    const sameSystem = parsed();
    sameSystem.context.systemPrompt = ["sys-alpha"];
    sameSystem.context.messages = differentSystem.context.messages;
    const resumed = await run(script(undefined, { resume: true }), { parsed: sameSystem });
    expect(resumed.spawned).toBe(0);
    expect(methods(first)).toEqual(["initialize", "session/new", "session/prompt", "session/prompt"]);
  });

  test("tracks idle config_option_update so the next turn re-selects the requested model", async () => {
    let liveChild: FakeChild | undefined;
    const sent: Frame[] = [];
    const adapter = createAgyAcpAdapter(provider, {
      resolveBinary: () => process.execPath,
      probeVersion: async () => ({ ok: true, version: "1.5.3" }),
      createWorkspace: async () => ({ dir: "/tmp/ocx-agy-idle-cfg", tmp: "/tmp/ocx-agy-idle-cfg/.tmp", remove: async () => {} }),
      reap: async () => {},
      spawn: () => {
        const child = new FakeChild();
        liveChild = child;
        script(undefined, { resume: true })(child, sent);
        return child as unknown as AgyAcpChild;
      },
    });

    const firstRequest = parsed();
    firstRequest.context.messages = [{ role: "user", content: "turn 1" }];
    await runWithRequestPeer({ local: true }, () =>
      adapter.runTurn!(firstRequest, { headers: new Headers(), translatorBudget: undefined as never }, () => {}),
    );

    // Emit a config_option_update while the child sits idle between turns.
    liveChild!.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s1",
        update: {
          sessionUpdate: "config_option_update",
          configOptions: [modelOption("gemini-4-argon", OFFERED), thoughtOption("high")],
        },
      },
    }) + "\n");

    const secondRequest = parsed();
    secondRequest.context.messages = [
      { role: "user", content: "turn 1" },
      { role: "assistant", content: [{ type: "text", text: "hello" }] },
      { role: "user", content: "turn 2" },
    ];
    await runWithRequestPeer({ local: true }, () =>
      adapter.runTurn!(secondRequest, { headers: new Headers(), translatorBudget: undefined as never }, () => {}),
    );
    expect(sent.filter(f => typeof f.method === "string").map(f => f.method)).toEqual([
      "initialize", "session/new", "session/prompt", "session/set_config_option", "session/prompt",
    ]);
  });

  test("drains complete late lines after a cancelled reply so they cannot leak into the next turn", async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "ocx-agy-late-line-"));
    try {
      let promptCount = 0;
      let firstPromptId: unknown;
      const adapter = createAgyAcpAdapter(provider, {
        resolveBinary: () => process.execPath,
        probeVersion: async () => ({ ok: true, version: "1.5.3" }),
        createWorkspace: () => createTurnWorkspace(fakeHome),
        reap: async () => {},
        spawn: () => {
          const child = new FakeChild();
          script((frame, api) => {
            if (frame.method === "session/prompt") {
              promptCount++;
              if (promptCount === 1) {
                firstPromptId = frame.id;
                api.notify({ sessionUpdate: "tool_call", toolCallId: "local-1", status: "in_progress", name: call.name, rawInput: { step: 1 } });
                return true;
              }
              api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "clean answer" } });
              api.reply(frame.id, { stopReason: "end_turn" });
              return true;
            }
            if (frame.method === "session/cancel") {
              api.batch([
                { jsonrpc: "2.0", id: firstPromptId, result: { stopReason: "cancelled" } },
                // Complete line arriving in the same chunk AFTER the cancelled prompt reply.
                { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: "local-late", status: "in_progress", name: call.name, rawInput: { step: 99 } } } },
              ]);
              return true;
            }
          }, { resume: true })(child, []);
          return child as unknown as AgyAcpChild;
        },
      });

      const firstRequest = parsed();
      firstRequest.context.tools = [tool];
      const firstEvents: AdapterEvent[] = [];
      await runWithRequestPeer({ local: true }, () =>
        adapter.runTurn!(firstRequest, { headers: new Headers(), translatorBudget: undefined as never }, e => firstEvents.push(e)),
      );
      const start = firstEvents.find((e): e is Extract<AdapterEvent, { type: "tool_call_start" }> => e.type === "tool_call_start");
      expect(start).toBeDefined();

      const secondRequest = parsed();
      secondRequest.context.tools = [tool];
      secondRequest.context.messages = [
        { role: "user", content: "hi there" },
        { role: "assistant", content: [{ type: "toolCall", id: start!.id, name: "read_fixture", arguments: {} }] },
        { role: "toolResult", toolCallId: start!.id, toolName: "read_fixture", content: "ok", isError: false },
      ];
      const secondEvents: AdapterEvent[] = [];
      await runWithRequestPeer({ local: true }, () =>
        adapter.runTurn!(secondRequest, { headers: new Headers(), translatorBudget: undefined as never }, e => secondEvents.push(e)),
      );
      expect(secondEvents.some(e => e.type === "tool_call_start")).toBe(false);
      expect(secondEvents.at(-1)).toEqual({ type: "done" });
    } finally {
      clearKeptSessionsForTests();
      await removeTreeWithRetry(fakeHome);
    }
  });

  test("waits for reap before removing a replaced workspace and retains it when reap rejects", async () => {
    let wsIndex = 0;
    const removedFlags: boolean[] = [];
    let releaseReap!: () => void;
    let rejectNextReap = false;
    const adapter = createAgyAcpAdapter(provider, {
      resolveBinary: () => process.execPath,
      probeVersion: async () => ({ ok: true, version: "1.5.3" }),
      createWorkspace: async () => {
        const idx = wsIndex++;
        removedFlags.push(false);
        return { dir: `/tmp/ocx-agy-reap-${idx}`, tmp: `/tmp/ocx-agy-reap-${idx}/.tmp`, remove: async () => { removedFlags[idx] = true; } };
      },
      reap: () => rejectNextReap
        ? Promise.reject(new AgyAcpTreeCleanupError("retained", "darwin"))
        : new Promise<void>(resolve => { releaseReap = resolve; }),
      spawn: () => {
        const child = new FakeChild();
        script(undefined, { resume: true })(child, []);
        return child as unknown as AgyAcpChild;
      },
    });

    const req = parsed();
    req.context.messages = [{ role: "user", content: "same-prompt-replace" }];
    await runWithRequestPeer({ local: true }, () =>
      adapter.runTurn!(req, { headers: new Headers(), translatorBudget: undefined as never }, () => {}),
    );
    // Second identical request produces the same end_turn key and replaces entry 0.
    await runWithRequestPeer({ local: true }, () =>
      adapter.runTurn!(req, { headers: new Headers(), translatorBudget: undefined as never }, () => {}),
    );
    expect(removedFlags[0]).toBe(false);
    releaseReap();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(removedFlags[0]).toBe(true);

    // Replacing entry 1 while reap rejects must retain workspace 1.
    rejectNextReap = true;
    await runWithRequestPeer({ local: true }, () =>
      adapter.runTurn!(req, { headers: new Headers(), translatorBudget: undefined as never }, () => {}),
    );
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(removedFlags[1]).toBe(false);
  });

  test("falls back to a fresh workspace when claiming a dead live child whose reap rejects", async () => {
    let wsIndex = 0;
    const liveChildren: FakeChild[] = [];
    const cwds: string[] = [];
    const sentPerSpawn: Frame[][] = [];
    const adapter = createAgyAcpAdapter(provider, {
      resolveBinary: () => process.execPath,
      probeVersion: async () => ({ ok: true, version: "1.5.3" }),
      createWorkspace: async () => {
        const idx = wsIndex++;
        return { dir: `/tmp/ocx-agy-dead-reap-${idx}`, tmp: `/tmp/ocx-agy-dead-reap-${idx}/.tmp`, remove: async () => {} };
      },
      reap: async () => { throw new AgyAcpTreeCleanupError("still alive", "darwin"); },
      spawn: (_binary, _args, options) => {
        cwds.push(options.cwd);
        const sent: Frame[] = [];
        sentPerSpawn.push(sent);
        const child = new FakeChild();
        liveChildren.push(child);
        script(undefined, { resume: true })(child, sent);
        return child as unknown as AgyAcpChild;
      },
    });

    const firstRequest = parsed();
    firstRequest.context.messages = [{ role: "user", content: "DEAD-REAP-HISTORY" }];
    await runWithRequestPeer({ local: true }, () =>
      adapter.runTurn!(firstRequest, { headers: new Headers(), translatorBudget: undefined as never }, () => {}),
    );
    // Simulate the idle child dying before the next turn claims it.
    liveChildren[0]!.exitCode = 1;
    liveChildren[0]!.emit("close", 1);

    const secondRequest = parsed();
    secondRequest.context.messages = [
      { role: "user", content: "DEAD-REAP-HISTORY" },
      { role: "assistant", content: [{ type: "text", text: "hello" }] },
      { role: "user", content: "next" },
    ];
    await runWithRequestPeer({ local: true }, () =>
      adapter.runTurn!(secondRequest, { headers: new Headers(), translatorBudget: undefined as never }, () => {}),
    );
    expect(cwds).toEqual(["/tmp/ocx-agy-dead-reap-0", "/tmp/ocx-agy-dead-reap-1"]);
    const secondMethods = sentPerSpawn[1]!.filter(f => typeof f.method === "string").map(f => f.method);
    expect(secondMethods).toContain("session/new");
    expect(secondMethods).not.toContain("session/resume");
  });

  test("falls back to session/new when cold session/resume replies without configOptions", async () => {
    const firstRequest = parsed();
    firstRequest.context.messages = [{ role: "user", content: "NO-CONFIG-HISTORY" }];
    await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } });
      api.reply(frame.id, { stopReason: "end_turn" });
      api.exit(0);
      return true;
    }, { resume: true }), { parsed: firstRequest });

    const followUp = parsed();
    followUp.context.messages = [
      { role: "user", content: "NO-CONFIG-HISTORY" },
      { role: "assistant", content: [{ type: "text", text: "hello" }] },
      { role: "user", content: "FOLLOW-UP" },
    ];
    const fallback = await run(script((frame, api) => {
      if (frame.method === "session/resume") {
        api.reply(frame.id, { sessionId: frame.params.sessionId });
        return true;
      }
    }, { resume: true }), { parsed: followUp });
    expect(methods(fallback)).toContain("session/resume");
    expect(methods(fallback)).toContain("session/new");
    const promptFrame = fallback.sent.find(f => f.method === "session/prompt");
    const promptText = promptFrame?.params.prompt.map((b: { text?: string }) => b.text ?? "").join("") ?? "";
    expect(promptText).toContain("NO-CONFIG-HISTORY");
    expect(terminal(fallback)).toMatchObject([{ type: "done" }]);
  });

  test("reconciles pre-cancel sibling failures, blocks post-reply siblings, and promotes surviving permission sibling", async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "ocx-agy-sib-reconcile-"));
    try {
      // 9a & 9b: failed/non-permission-cancelled siblings and post-reply siblings are excluded.
      const firstRequest = parsed();
      firstRequest.context.tools = [tool];
      const filtered = await run(script((frame, api) => {
        if (frame.method !== "session/prompt") return;
        api.batch([
          { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: "local-1", status: "in_progress", name: call.name, rawInput: { n: 1 } } } },
          { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: "local-2", status: "in_progress", name: call.name, rawInput: { n: 2 } } } },
          { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: "local-3", status: "failed", name: call.name, rawInput: { n: 3 } } } },
          { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call_update", toolCallId: "local-2", status: "cancelled" } } },
          { jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } },
          { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: "local-4", status: "in_progress", name: call.name, rawInput: { n: 4 } } } },
        ]);
        return true;
      }), { parsed: firstRequest, deps: { createWorkspace: () => createTurnWorkspace(fakeHome) } });
      const filteredDeltas = filtered.events.filter((e): e is Extract<AdapterEvent, { type: "tool_call_delta" }> => e.type === "tool_call_delta");
      expect(filteredDeltas.map(d => JSON.parse(d.arguments).n)).toEqual([1]);
      expect(terminal(filtered)).toMatchObject([{ type: "done", stopReason: "tool_use" }]);

      // 9c & 9d: permission-captured sibling survives permission cancel and is promoted when pendingTool fails.
      const secondRequest = parsed();
      secondRequest.context.tools = [tool];
      const promoted = await run(script((frame, api) => {
        if (frame.method !== "session/prompt") return;
        api.batch([
          { jsonrpc: "2.0", id: 201, method: "session/request_permission", params: { sessionId: "s1", toolCall: { toolCallId: "local-1", name: call.name, rawInput: { n: 1 } } } },
          { jsonrpc: "2.0", id: 202, method: "session/request_permission", params: { sessionId: "s1", toolCall: { toolCallId: "local-2", name: call.name, rawInput: { n: 2 } } } },
          { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call_update", toolCallId: "local-2", status: "cancelled" } } },
          { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call_update", toolCallId: "local-1", status: "failed" } } },
          { jsonrpc: "2.0", id: frame.id, result: { stopReason: "cancelled" } },
        ]);
        return true;
      }), { parsed: secondRequest, deps: { createWorkspace: () => createTurnWorkspace(fakeHome) } });
      const promotedDeltas = promoted.events.filter((e): e is Extract<AdapterEvent, { type: "tool_call_delta" }> => e.type === "tool_call_delta");
      expect(promotedDeltas.map(d => JSON.parse(d.arguments).n)).toEqual([2]);
      expect(terminal(promoted)).toMatchObject([{ type: "done", stopReason: "tool_use" }]);
    } finally {
      clearKeptSessionsForTests();
      await removeTreeWithRetry(fakeHome);
    }
  });
});
