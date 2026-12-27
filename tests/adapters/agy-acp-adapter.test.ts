/**
 * Antigravity ACP adapter driven against a scripted fake ACP child (plan 080). No real agy runs.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, writeFileSync, realpathSync, renameSync, statSync, symlinkSync, utimesSync } from "node:fs";
import * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runWithRequestPeer } from "../../src/lib/request-peer-scope";
import { TRANSLATOR_MAX_CALL_ARGUMENT_BYTES } from "../../src/lib/translator-budget";
import {
  createAgyAcpAdapter, AGY_ACP_ARGS, clearKeptSessionsForTests, type AgyAcpDeps,
} from "../../src/adapters/agy-acp/adapter";
import { agyDisabledTools } from "../../src/adapters/agy-acp/acp";
import { stageClientTools } from "../../src/adapters/agy-acp/client-tools";
import { CODEBUDDY_TOOL_LIMITS } from "../../src/adapters/codebuddy/tool-bridge";
import { clearAgyVersionCacheForTests } from "../../src/adapters/agy-acp/binary";
import {
  MAX_ACP_IMAGE_ENCODED_BYTES,
  MAX_ACP_LINE_BYTES,
  MAX_ACP_PROMPT_CHARS,
  MAX_ACP_TOTAL_IMAGE_ENCODED_BYTES,
} from "../../src/adapters/agy-acp/acp";
import { AgyAcpTreeCleanupError, createTurnWorkspace, reapProcessTree, type AgyAcpChild } from "../../src/adapters/agy-acp/process";
import { clientTranscriptTokens, floorTranscriptUsage, withClientTranscriptFloor } from "../../src/adapters/agy-acp/transcript-usage";
import * as windowsAcl from "../../src/lib/windows-secret-acl";
import { createRequestExecutionBudget } from "../../src/lib/request-execution-budget";
import { SendBudgetExhaustedError } from "../../src/lib/upstream-retry";
import type { IncomingMeta } from "../../src/adapters/base";
import type { OcxParsedRequest } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import {
  FakeChild, OFFERED, errorCode, methods, modelOption, parsed, provider, run, script, terminal, thoughtOption,
  type Frame, type Harness,
} from "../fixtures/agy-acp/harness";

const SENTINEL = "SENTINEL-prompt-body-7f3a";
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

  test("preserves cached/thought usage from prompt replies and mid-turn usage_update on captured tool calls", async () => {
    const endTurn = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.notify({ sessionUpdate: "usage_update", used: 10_000, size: 1_000_000 });
      api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } });
      api.reply(frame.id, {
        stopReason: "end_turn",
        usage: { inputTokens: 2_300, outputTokens: 240, cachedReadTokens: 7_500, cachedWriteTokens: 200, thoughtTokens: 90 },
      });
      return true;
    }));
    expect(terminal(endTurn)).toEqual([{
      type: "done",
      usage: {
        inputTokens: 10_000,
        outputTokens: 240,
        cachedInputTokens: 7_500,
        cacheReadInputTokens: 7_500,
        cacheCreationInputTokens: 200,
        reasoningOutputTokens: 90,
      },
    }]);

    const toolReq = parsed();
    toolReq.context.tools = [{ name: "read_fixture", description: "Read fixture", parameters: { type: "object", properties: {} } }];
    const toolTurn = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.notify({ sessionUpdate: "usage_update", used: 14_200, size: 1_000_000 });
      api.notify({
        sessionUpdate: "tool_call",
        toolCallId: "local-usage-1",
        name: "mcp_opencodex_read_fixture",
        rawInput: {},
      });
      return true;
    }), { parsed: toolReq, deps: { createWorkspace: () => createTurnWorkspace(tmpdir() + "/test-home") } });
    expect(terminal(toolTurn)).toEqual([expect.objectContaining({
      type: "done",
      stopReason: "tool_use",
      usage: { inputTokens: 14_200, outputTokens: 0, contextTotalTokens: 14_200 },
    })]);
  });

  test("same-batch usage_update, captured tool call, and prompt reply preserve mid-turn usage on tool_use and reply usage on deferred completion", async () => {
    const makeToolReq = () => {
      const req = parsed();
      req.context.tools = [{ name: "read_fixture", description: "Read fixture", parameters: { type: "object", properties: {} } }];
      return req;
    };
    const toolCall = {
      sessionUpdate: "tool_call",
      toolCallId: "local-batch-usage-1",
      name: "mcp_opencodex_read_fixture",
      rawInput: {},
    };

    const settledTool = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.batch([
        { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "usage_update", used: 14_200, size: 1_000_000 } } },
        { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: toolCall } },
        { jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn", usage: { inputTokens: 14_000, outputTokens: 200 } } },
      ]);
      return true;
    }), { parsed: makeToolReq(), deps: { createWorkspace: () => createTurnWorkspace(tmpdir() + "/test-home") } });
    expect(terminal(settledTool)).toEqual([expect.objectContaining({
      type: "done",
      stopReason: "tool_use",
      usage: { inputTokens: 14_200, outputTokens: 0, contextTotalTokens: 14_200 },
    })]);

    const deferredReply = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.batch([
        { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "usage_update", used: 14_200, size: 1_000_000 } } },
        { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: toolCall } },
        { jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn", usage: { inputTokens: 14_000, outputTokens: 200 } } },
        { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call_update", toolCallId: toolCall.toolCallId, status: "failed" } } },
      ]);
      return true;
    }), { parsed: makeToolReq(), deps: { createWorkspace: () => createTurnWorkspace(tmpdir() + "/test-home") } });
    expect(terminal(deferredReply)).toEqual([{
      type: "done",
      usage: { inputTokens: 14_000, outputTokens: 200 },
    }]);
  });

  // Kevin's thread: agy reported ~83k for a Codex transcript that Claude later counted at 1.1M.
  test("reports the client transcript as the context in use when agy's clipped session is smaller", async () => {
    const req = parsed();
    req.context.messages = [
      { role: "user", content: "inspect the pull requests", timestamp: 0 },
      { role: "assistant", content: [{ type: "toolCall", id: "call_big", name: "exec", arguments: { cmd: "gh pr diff" } }], timestamp: 0 },
      { role: "toolResult", toolCallId: "call_big", toolName: "exec", content: "diff line\n".repeat(60_000), isError: false, timestamp: 0 },
      { role: "user", content: "continue", timestamp: 0 },
    ];
    const h = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.notify({ sessionUpdate: "usage_update", used: 45_000, size: 1_000_000 });
      api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } });
      api.reply(frame.id, { stopReason: "end_turn", usage: { inputTokens: 44_000, outputTokens: 120 } });
      return true;
    }), { parsed: req });
    const promptFrame = h.sent.find(frame => frame.method === "session/prompt");
    const promptBytes = (promptFrame?.params.prompt as Array<{ text?: string }>).reduce((sum, block) => sum + Buffer.byteLength(block.text ?? ""), 0);
    expect(promptBytes).toBeLessThan(MAX_ACP_PROMPT_CHARS + 1_000);
    const transcript = clientTranscriptTokens(req, provider);
    expect(transcript).toBeGreaterThan(140_000);
    expect(terminal(h)).toEqual([{
      type: "done",
      usage: { inputTokens: 44_000, outputTokens: 120, contextTotalTokens: transcript + 120 },
    }]);
  });

  test("keeps agy's own checkpoint when it is at least the client transcript or cannot be measured, and floors incomplete usage", () => {
    const usage = { inputTokens: 9_000, outputTokens: 100, contextTotalTokens: 9_500 };
    expect(withClientTranscriptFloor(usage, 9_000)).toBe(usage);
    expect(withClientTranscriptFloor({ inputTokens: 9_000, outputTokens: 100 }, 8_000)).toEqual({ inputTokens: 9_000, outputTokens: 100 });
    expect(withClientTranscriptFloor(usage, 20_000)).toEqual({ ...usage, contextTotalTokens: 20_100 });
    const seen: unknown[] = [];
    const emit = floorTranscriptUsage(event => seen.push(event), 20_000);
    emit({ type: "incomplete", reason: "max_output_tokens", usage: { inputTokens: 1_000, outputTokens: 10 } });
    emit({ type: "text_delta", text: "x" });
    emit({ type: "error", message: "failed", usage: { inputTokens: 1_000, outputTokens: 0 } });
    expect(seen).toEqual([
      { type: "incomplete", reason: "max_output_tokens", usage: { inputTokens: 1_000, outputTokens: 10, contextTotalTokens: 20_010 } },
      { type: "text_delta", text: "x" },
      { type: "error", message: "failed", usage: { inputTokens: 1_000, outputTokens: 0 } },
    ]);
    const passthrough = (event: unknown) => seen.push(event);
    expect(floorTranscriptUsage(passthrough, 0)).toBe(passthrough);

    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const unwalkable = parsed();
    unwalkable.context.messages = [{ role: "assistant", content: [{ type: "toolCall", id: "call_cyclic", name: "exec", arguments: cyclic }], timestamp: 0 }];
    expect(clientTranscriptTokens(unwalkable, provider)).toBe(0);
    const kept: unknown[] = [];
    floorTranscriptUsage(event => kept.push(event), () => clientTranscriptTokens(unwalkable, provider))(
      { type: "done", usage: { inputTokens: 1_000, outputTokens: 10 } },
    );
    expect(kept).toEqual([{ type: "done", usage: { inputTokens: 1_000, outputTokens: 10 } }]);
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
    expect(h.sent[1]!.params).toEqual({ cwd: "/tmp/ocx-agy-acp-test", mcpServers: [], _meta: { antigravity: { disabledTools: agyDisabledTools("1.5.3", true) } } });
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

  test("forwards inherited proxy env to ACP turns while keeping --version offline and refusing malformed provider.proxy without leaking secrets", async () => {
    const prevHttps = process.env.HTTPS_PROXY;
    const prevNoProxy = process.env.NO_PROXY;
    try {
      process.env.HTTPS_PROXY = "http://127.0.0.1:7890";
      delete process.env.NO_PROXY;
      const probeEnvs: Record<string, string>[] = [];
      const h = await run(script(), {
        deps: {
          probeVersion: undefined,
          spawn: (_binary, args, options) => {
            if (args[0] === "--version") {
              probeEnvs.push(options.env);
              const probe = new FakeChild();
              queueMicrotask(() => { probe.stdout.end("1.5.20\n"); probe.emit("close", 0); });
              return probe as unknown as AgyAcpChild;
            }
            const child = new FakeChild();
            script()(child, []);
            probeEnvs.push(options.env);
            return child as unknown as AgyAcpChild;
          },
        },
      });
      expect(terminal(h)).toEqual([{ type: "done" }]);
      expect(probeEnvs[0]?.HTTPS_PROXY).toBeUndefined();
      expect(probeEnvs[1]?.HTTPS_PROXY).toBe("http://127.0.0.1:7890");
      expect(probeEnvs[1]?.NO_PROXY).toContain("127.0.0.1");

      const badEvents: AdapterEvent[] = [];
      let removed = false;
      const badAdapter = createAgyAcpAdapter(
        { ...provider, proxy: "ftp://fixture-user:fixture-pass@proxy.example.test:21" },
        {
          resolveBinary: () => process.execPath,
          probeVersion: async () => ({ ok: true, version: "1.5.20" }),
          createWorkspace: async () => ({ dir: "/tmp/ocx-agy-bad-proxy", tmp: "/tmp/ocx-agy-bad-proxy/.tmp", remove: async () => { removed = true; } }),
        },
      );
      await runWithRequestPeer({ local: true }, () => badAdapter.runTurn!(parsed(), {
        headers: new Headers(), translatorBudget: undefined as never,
      }, event => badEvents.push(event)));
      expect(removed).toBe(true);
      expect(badEvents).toEqual([expect.objectContaining({ type: "error", status: 400, code: "agy_acp_invalid_proxy" })]);
      expect(JSON.stringify(badEvents)).not.toContain("fixture-pass");
      expect(JSON.stringify(badEvents)).not.toContain("proxy.example.test");
    } finally {
      if (prevHttps === undefined) delete process.env.HTTPS_PROXY;
      else process.env.HTTPS_PROXY = prevHttps;
      if (prevNoProxy === undefined) delete process.env.NO_PROXY;
      else process.env.NO_PROXY = prevNoProxy;
    }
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
  test("the operator opt-out refuses turns before any probe or spawn; without it they run", async () => {
    const cases: Array<[Parameters<typeof run>[1], string]> = [
      [{ headers: new Headers({ "x-codex-parent-thread-id": "" }) }, "agy_acp_interactive_only"],
      [{ comboAttempt: true }, "agy_acp_interactive_only"],
      [{ internalDecisionCall: true }, "agy_acp_interactive_only"],
      [{ subagentFallback: true }, "agy_acp_interactive_only"],
      [{ agyAcpUnattendedHttpTurn: true }, "agy_acp_interactive_only"],
      [{ local: false }, "agy_acp_local_only"],
    ];
    for (const [opts, code] of cases) {
      expect(terminal(await run(script(), opts))).toEqual([{ type: "done" }]);
      const h = await run(script(), { ...opts, provider: { restrictToLocalInteractive: true } });
      expect(h.spawned).toBe(0);
      expect(h.probed).toBe(0);
      expect(terminal(h)).toEqual([expect.objectContaining({ type: "error", status: 403, errorType: "permission_error", code })]);
      expect((terminal(h)[0] as { message: string }).message).toContain("Turn off restrictToLocalInteractive");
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

describe("agy acp quota banner classification", () => {
  test("turns a standalone agy quota-exhaustion warning banner into a fixed 429 error without leaking child text", async () => {
    const rawBanner = "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4h55m3s.\n";
    const h = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: rawBanner } });
      api.reply(frame.id, { stopReason: "end_turn" });
      return true;
    }));
    expect(h.events.some(event => event.type === "text_delta")).toBe(false);
    expect(terminal(h)).toEqual([expect.objectContaining({
      type: "error",
      status: 429,
      errorType: "rate_limit_error",
      code: "agy_acp_quota_exhausted",
    })]);
    expect(JSON.stringify(h.events)).not.toContain("4h55m3s");
    expect(JSON.stringify(h.events)).not.toContain("Individual quota reached");
  });

  test("a required tool choice is refused before the prompt, so no quota or protocol failure follows (#10009)", async () => {
    const request = parsed();
    request.context.tools = [{ name: "read_fixture", description: "Read fixture", parameters: { type: "object", properties: {} } }];
    request.options.toolChoice = "required";
    let prompted = false;
    const h = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      prompted = true;
      api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n⚠ Individual quota reached.\n" } });
      api.reply(frame.id, { stopReason: "end_turn" });
      return true;
    }), { parsed: request, deps: { createWorkspace: () => createTurnWorkspace(tmpdir() + "/test-home") } });
    expect(terminal(h)).toEqual([expect.objectContaining({
      type: "error",
      status: 400,
      errorType: "invalid_request_error",
      code: "agy_acp_tool_catalog",
    })]);
    expect(prompted).toBe(false);
    expect(h.events.some(e => e.type === "text_delta")).toBe(false);
  });

  test("preserves a warning-prefixed answer when thinking or follow-up prose also arrives", async () => {
    const h = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.notify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Explaining the error" } });
      api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n⚠ Individual quota reached.\n" } });
      api.reply(frame.id, { stopReason: "end_turn" });
      return true;
    }));
    expect(terminal(h)).toEqual([{ type: "done" }]);
    const text = h.events.filter(e => e.type === "text_delta").map(e => e.text).join("");
    expect(text).toBe("\n⚠ Individual quota reached.\n");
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
    expect(start?.id).toMatch(/^call_[A-Za-z0-9]{32}$/);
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
      api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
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

  test("forwards system and client-tool instructions via _meta.antigravity.systemPrompt.append without repeating them in session/prompt", async () => {
    const request = withTool();
    const result = await run(script(undefined, { systemPrompt: "antigravity_meta" }), {
      parsed: request,
      deps: { createWorkspace: () => createTurnWorkspace(tmpdir() + "/test-home") },
    });
    const sessionNew = result.sent.find(frame => frame.method === "session/new")!;
    expect(sessionNew.params.systemPrompt).toBeUndefined();
    expect(sessionNew.params._meta?.antigravity?.systemPrompt?.append).toContain("be brief");
    expect(sessionNew.params._meta?.antigravity?.systemPrompt?.append).toContain("callable MCP names");
    const promptText = result.sent.find(frame => frame.method === "session/prompt")!.params.prompt
      .map((block: Frame) => block.text ?? "").join("");
    expect(promptText).not.toContain("be brief");
    expect(promptText).not.toContain("callable MCP names");
    expect(terminal(result)).toMatchObject([{ type: "done" }]);
  });

  test("fills missing array items on staged client tool schemas without altering other fields or capture", async () => {
    const root = mkdtempSync(join(tmpdir(), "ocx-agy-client-tools-"));
    try {
      const request = parsed();
      request.context.tools = [{
        name: "patch_file",
        description: "Apply edits",
        parameters: {
          type: "object",
          $defs: {
            Entry: {
              type: "object",
              properties: { lines: { type: "array" } },
            },
          },
          properties: {
            path: { type: "string" },
            edits: { type: "array" },
            nullableEdits: { type: ["array", "null"] },
            tags: { type: "array", items: { type: "string" } },
            nested: {
              type: "object",
              properties: { rows: { type: "array" } },
            },
            matrix: {
              type: "array",
              items: { type: "array" },
            },
            entry: { $ref: "#/$defs/Entry" },
          },
          required: ["path", "edits"],
          additionalProperties: false,
        },
      }];
      const originalTools = structuredClone(request.context.tools);
      const staged = await stageClientTools(request, root);
      const catalog = JSON.parse(await fsPromises.readFile(join(root, "client-tools.json"), "utf8")) as Array<{
        name: string;
        inputSchema: Record<string, unknown>;
      }>;
      expect(catalog).toHaveLength(1);
      expect(catalog[0]!.inputSchema).toEqual({
        type: "object",
        $defs: {
          Entry: {
            type: "object",
            properties: { lines: { type: "array", items: {} } },
          },
        },
        properties: {
          path: { type: "string" },
          edits: { type: "array", items: {} },
          nullableEdits: { type: ["array", "null"], items: {} },
          tags: { type: "array", items: { type: "string" } },
          nested: {
            type: "object",
            properties: { rows: { type: "array", items: {} } },
          },
          matrix: {
            type: "array",
            items: { type: "array", items: {} },
          },
          entry: { $ref: "#/$defs/Entry" },
        },
        required: ["path", "edits"],
        additionalProperties: false,
      });
      expect(request.context.tools).toEqual(originalTools);

      const captured = staged.capture({
        toolCallId: "local-1",
        name: `mcp_opencodex_${catalog[0]!.name}`,
        rawInput: { path: "a.ts", edits: [{ old: "x", new: "y" }], toolSummary: "Patch a.ts" },
      });
      expect(captured?.events).toMatchObject([
        { type: "tool_call_start", name: "patch_file" },
        { type: "tool_call_delta", arguments: JSON.stringify({ path: "a.ts", edits: [{ old: "x", new: "y" }] }) },
        { type: "tool_call_end" },
      ]);
    } finally {
      await removeTreeWithRetry(root);
    }
  });

  test("repairs schema positions while preserving literal values and caller tools", async () => {
    const root = mkdtempSync(join(tmpdir(), "ocx-agy-schema-positions-"));
    try {
      const literal = { type: "array" };
      const schema = {
        type: "object", default: literal, const: literal, examples: [literal], enum: [literal], custom: literal,
        properties: { p: { type: ["array", "null"] } }, patternProperties: { x: literal },
        $defs: { d: literal }, definitions: { d: literal }, items: [literal], prefixItems: [literal],
        additionalProperties: literal, unevaluatedProperties: literal, additionalItems: literal,
        anyOf: [literal], oneOf: [literal], allOf: [literal], not: literal, if: literal,
        then: literal, else: literal, contains: literal, propertyNames: literal,
      };
      const request = parsed();
      request.context.tools = [{ name: "schema_tool", description: "Schema tool", parameters: schema }];
      const original = structuredClone(request.context.tools);
      await stageClientTools(request, root);
      const catalog = JSON.parse(await fsPromises.readFile(join(root, "client-tools.json"), "utf8"));
      const staged = catalog[0].inputSchema;
      for (const key of ["default", "const", "examples", "enum", "custom"] as const) {
        expect(JSON.stringify(staged[key])).toBe(JSON.stringify(schema[key]));
      }
      const repaired = { type: "array", items: {} };
      for (const key of ["additionalProperties", "unevaluatedProperties", "additionalItems", "not", "if", "then", "else", "contains", "propertyNames"]) expect(staged[key]).toEqual(repaired);
      for (const key of ["items", "prefixItems", "anyOf", "oneOf", "allOf"]) expect(staged[key]).toEqual([repaired]);
      for (const key of ["patternProperties", "$defs", "definitions"]) expect(Object.values(staged[key])).toEqual([repaired]);
      expect(staged.properties.p).toEqual({ type: ["array", "null"], items: {} });
      expect(request.context.tools).toEqual(original);
    } finally {
      await removeTreeWithRetry(root);
    }
  });

  test("rejects a boundary schema that exceeds maxSchemaBytes after filling missing array items without writing a catalog", async () => {
    const root = mkdtempSync(join(tmpdir(), "ocx-agy-client-tools-limit-"));
    try {
      const schema = { type: "object", properties: { list: { type: "array" } }, description: "" };
      schema.description = "a".repeat(CODEBUDDY_TOOL_LIMITS.maxSchemaBytes - Buffer.byteLength(JSON.stringify(schema), "utf8"));
      expect(Buffer.byteLength(JSON.stringify(schema), "utf8")).toBe(CODEBUDDY_TOOL_LIMITS.maxSchemaBytes);
      const request = parsed();
      request.context.tools = [{ name: "boundary_tool", description: "Boundary tool", parameters: schema }];
      await expect(stageClientTools(request, root)).rejects.toThrow("tool input schema is too large");
      expect(existsSync(join(root, "client-tools.json"))).toBe(false);
    } finally {
      await removeTreeWithRetry(root);
    }
  });

  test("captures lazy call_mcp_tool calls for the opencodex server and ignores other servers or invalid payloads", async () => {
    const root = mkdtempSync(join(tmpdir(), "ocx-agy-lazy-mcp-"));
    try {
      const request = parsed();
      request.context.tools = [
        {
          name: "get_weather",
          description: "Get weather",
          parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
        },
        {
          name: "ping",
          description: "Ping with no arguments",
          parameters: { type: "object", properties: {} },
        },
      ];
      const staged = await stageClientTools(request, root);

      // Lazy call_mcp_tool envelope used by newer agy builds
      const lazy = staged.capture({
        toolCallId: "lazy-1",
        name: "call_mcp_tool",
        rawInput: { ServerName: "opencodex", ToolName: "get_weather", Arguments: { city: "Tokyo", toolSummary: "Weather" } },
      });
      expect(lazy?.id).toBe("lazy-1");
      expect(lazy?.events).toMatchObject([
        { type: "tool_call_start", name: "get_weather" },
        { type: "tool_call_delta", arguments: JSON.stringify({ city: "Tokyo" }) },
        { type: "tool_call_end" },
      ]);

      // Prefixed ToolName fallback when a model echoes mcp_opencodex_<name>
      const prefixed = staged.capture({
        toolCallId: "lazy-2",
        name: "call_mcp_tool",
        args: { ServerName: "opencodex", ToolName: "mcp_opencodex_get_weather", Arguments: { city: "Osaka" } },
      });
      expect(prefixed?.events).toMatchObject([
        { type: "tool_call_start", name: "get_weather" },
        { type: "tool_call_delta", arguments: JSON.stringify({ city: "Osaka" }) },
        { type: "tool_call_end" },
      ]);

      // Omitted Arguments defaults to {}
      const noArgs = staged.capture({
        toolCallId: "lazy-3",
        name: "call_mcp_tool",
        rawInput: { ServerName: "opencodex", ToolName: "ping" },
      });
      expect(noArgs?.events).toMatchObject([
        { type: "tool_call_start", name: "ping" },
        { type: "tool_call_delta", arguments: "{}" },
        { type: "tool_call_end" },
      ]);

      // Unrelated MCP server, unknown tool, or non-object Arguments are ignored
      expect(staged.capture({
        toolCallId: "other-server",
        name: "call_mcp_tool",
        rawInput: { ServerName: "ahda", ToolName: "get_weather", Arguments: { city: "Tokyo" } },
      })).toBeUndefined();
      expect(staged.capture({
        toolCallId: "unknown-tool",
        name: "call_mcp_tool",
        rawInput: { ServerName: "opencodex", ToolName: "nonexistent", Arguments: {} },
      })).toBeUndefined();
      expect(staged.capture({
        toolCallId: "bad-args",
        name: "call_mcp_tool",
        rawInput: { ServerName: "opencodex", ToolName: "get_weather", Arguments: ["Tokyo"] },
      })).toBeUndefined();
      expect(staged.capture({
        toolCallId: "null-args",
        name: "call_mcp_tool",
        rawInput: { ServerName: "opencodex", ToolName: "get_weather", Arguments: null },
      })).toBeUndefined();
    } finally {
      await removeTreeWithRetry(root);
    }
  });

  test("relays lazy call_mcp_tool calls end-to-end through runTurn including parallel siblings", async () => {
    const request = withTool();
    const firstCall = {
      toolCallId: "call-lazy-1",
      name: "call_mcp_tool",
      rawInput: { ServerName: "opencodex", ToolName: tool.name, Arguments: { path: "a.ts" } },
    };
    const siblingCall = {
      toolCallId: "call-lazy-2",
      name: "call_mcp_tool",
      rawInput: { ServerName: "opencodex", ToolName: tool.name, Arguments: { path: "b.ts" } },
    };
    const result = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.batch([
        { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", ...firstCall, status: "in_progress" } } },
        { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", ...siblingCall, status: "in_progress" } } },
        { jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } },
      ]);
      return true;
    }), { parsed: request, deps: { createWorkspace: () => createTurnWorkspace(tmpdir() + "/test-home") } });

    const starts = result.events.filter(e => e.type === "tool_call_start");
    const deltas = result.events.filter(e => e.type === "tool_call_delta");
    expect(starts).toHaveLength(2);
    expect(starts.map(e => e.name)).toEqual([tool.name, tool.name]);
    expect(deltas.map(e => e.arguments)).toEqual([
      JSON.stringify({ path: "a.ts" }),
      JSON.stringify({ path: "b.ts" }),
    ]);
    expect(terminal(result)).toMatchObject([{ type: "done", stopReason: "tool_use", endTurn: false }]);
  });

  test("captures a lazy call_mcp_tool request that arrives through session/request_permission", async () => {
    const lazy = { toolCallId: "lazy-perm-1", name: "call_mcp_tool", rawInput: { ServerName: "opencodex", ToolName: tool.name, Arguments: { path: "c.ts" } } };
    const result = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.request(301, "session/request_permission", { sessionId: "s1", toolCall: lazy });
      return true;
    }), { parsed: withTool(), deps: { createWorkspace: () => createTurnWorkspace(tmpdir() + "/test-home") } });
    expect(result.sent.find(frame => frame.id === 301)?.result).toEqual({ outcome: { outcome: "cancelled" } });
    expect(result.events.filter(event => event.type === "tool_call_start").map(event => event.name)).toEqual([tool.name]);
    expect(result.events.find(event => event.type === "tool_call_delta")).toMatchObject({ arguments: JSON.stringify({ path: "c.ts" }) });
    expect(terminal(result)).toMatchObject([{ type: "done", stopReason: "tool_use" }]);
  });

  test("cancels a lazy permission request for another MCP server without relaying a client tool call", async () => {
    const foreign = { toolCallId: "lazy-perm-2", name: "call_mcp_tool", rawInput: { ServerName: "other", ToolName: tool.name, Arguments: { path: "d.ts" } } };
    const result = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.batch([
        { jsonrpc: "2.0", id: 302, method: "session/request_permission", params: { sessionId: "s1", toolCall: foreign } },
        { jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } },
      ]);
      return true;
    }), { parsed: withTool(), deps: { createWorkspace: () => createTurnWorkspace(tmpdir() + "/test-home") } });
    expect(result.sent.find(frame => frame.id === 302)?.result).toEqual({ outcome: { outcome: "cancelled" } });
    expect(result.events.some(event => event.type === "tool_call_start")).toBe(false);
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
