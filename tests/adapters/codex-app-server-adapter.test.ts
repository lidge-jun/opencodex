import { useAppServerScripts } from "../helpers/codex-app-server-scripts";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AdapterEvent, OcxParsedRequest, OcxProviderConfig } from "../../src/types";
import type { IncomingMeta } from "../../src/adapters/base";
import { createTranslatorBudget } from "../../src/lib/translator-budget";
import { createRequestExecutionBudget } from "../../src/lib/request-execution-budget";
import { SendBudgetExhaustedError } from "../../src/lib/upstream-retry";
import { resetOptionalShutdownHooksForTests, runOptionalShutdownHooks } from "../../src/lib/optional-shutdown-hooks";
import { createCodexAppServerAdapter } from "../../src/adapters/codex-app-server/adapter";
import { readCodexAppServerExecutable, resolveCodexAppServerBinary } from "../../src/adapters/codex-app-server/binary";
import { buildCodexUserInput } from "../../src/adapters/codex-app-server/input";
import { CODEX_APP_SERVER_ARGS, CodexAppServerClient, type CodexAppServerChild } from "../../src/adapters/codex-app-server/client";
import { ensureCodexAppServerProfile, selectCodexAppServerProfile } from "../../src/adapters/codex-app-server/profiles";
import { CODEX_APP_SERVER_PROFILE_REQUIRED, CODEX_APP_SERVER_SIWC_ROTATION_BLOCKED } from "../../src/adapters/codex-app-server/policy";
import {
  CODEX_APP_SERVER_LOCKDOWN_CONFIG,
  RPC_METHOD_NOT_FOUND,
  buildServerRequestDeclineFrame,
  classifyRpcFrame,
  rpcIdKey,
  threadStartRequest,
} from "../../src/adapters/codex-app-server/protocol";

const appServerScript = useAppServerScripts();

function makeRequest(text = "Hello from test"): OcxParsedRequest {
  return {
    modelId: "gpt-5.4",
    context: {
      systemPrompt: "Be concise.",
      messages: [{ role: "user", content: text }],
    },
    options: {},
    stream: true,
  };
}

function makeIncoming(overrides: Partial<IncomingMeta> = {}): IncomingMeta {
  return {
    headers: new Headers(),
    translatorBudget: createTranslatorBudget(),
    ...overrides,
  };
}

const provider: OcxProviderConfig = {
  baseUrl: "https://developers.openai.com/codex/app-server",
  adapter: "codex-app-server",
  models: ["gpt-5.4"],
};

describe("codex-app-server adapter & process lifecycle", () => {
  let rootTmp: string;
  let configDir: string;
  let fakeDefaultCodexHome: string;

  /** Heartbeats only signal that the turn was accepted; these tests assert the content events. */
  function collect(events: AdapterEvent[], event: AdapterEvent): void {
    if (event.type !== "heartbeat") events.push(event);
  }

  beforeEach(() => {
    rootTmp = mkdtempSync(join(tmpdir(), "ocx-cas-adapter-"));
    configDir = join(rootTmp, "ocx-config");
    fakeDefaultCodexHome = join(rootTmp, "default-codex");
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    mkdirSync(fakeDefaultCodexHome, { recursive: true, mode: 0o700 });
  });

  afterEach(() => {
    resetOptionalShutdownHooksForTests();
    rmSync(rootTmp, { recursive: true, force: true });
  });

  function writeFakeAppServer(name: string, scriptBody: string): string {
    const scriptPath = join(rootTmp, name);
    writeFileSync(scriptPath, `#!/usr/bin/env bun\n${scriptBody}\n`, { mode: 0o755 });
    chmodSync(scriptPath, 0o755);
    return appServerScript(scriptPath);
  }

  test("streams thinking/text deltas, declines server approval requests, reports usage, and tears down child cleanly", async () => {
    const profile = await ensureCodexAppServerProfile("main-work", {
      configDir,
      defaultCodexHome: fakeDefaultCodexHome,
    });
    selectCodexAppServerProfile("main-work", { configDir, defaultCodexHome: fakeDefaultCodexHome });

    const markerFile = join(rootTmp, "observed-run.json");
    const fakeBin = writeFakeAppServer(
      "fake-codex-turn.ts",
      `
      import { createInterface } from "node:readline";
      import { writeFileSync } from "node:fs";
      const rl = createInterface({ input: process.stdin });
      const record: Record<string, unknown> = {
        pid: process.pid,
        argv: process.argv.slice(2),
        codexHome: process.env.CODEX_HOME,
        openaiKey: process.env.OPENAI_API_KEY ?? null,
        approvalResponse: null,
      };
      rl.on("line", line => {
        const msg = JSON.parse(line);
        if (msg.id === 9001) {
          record.approvalResponse = msg.result ?? msg.error;
          console.log(JSON.stringify({
            method: "item/agentMessage/delta",
            params: { threadId: "thr_1", turnId: "trn_1", itemId: "item_2", delta: "Hello world" },
          }));
          console.log(JSON.stringify({
            method: "thread/tokenUsage/updated",
            params: {
              threadId: "thr_1",
              turnId: "trn_1",
              tokenUsage: {
                total: { totalTokens: 30, inputTokens: 20, cachedInputTokens: 5, cacheWriteInputTokens: 0, outputTokens: 10, reasoningOutputTokens: 2 },
                last: { totalTokens: 30, inputTokens: 20, cachedInputTokens: 5, cacheWriteInputTokens: 0, outputTokens: 10, reasoningOutputTokens: 2 },
                modelContextWindow: 200000,
              },
            },
          }));
          writeFileSync(${JSON.stringify(markerFile)}, JSON.stringify(record));
          console.log(JSON.stringify({
            method: "turn/completed",
            params: { threadId: "thr_1", turn: { id: "trn_1", status: "completed", error: null, items: [] } },
          }));
          return;
        }
        if (msg.method === "initialize") {
          console.log(JSON.stringify({
            id: msg.id,
            result: { userAgent: "codex-cli/0.180.0", codexHome: process.env.CODEX_HOME, platformFamily: "unix", platformOs: "macos" },
          }));
        } else if (msg.method === "config/read") {
          console.log(JSON.stringify({ id: msg.id, result: { config: { mcp_servers: {} }, origins: {}, layers: null } }));
        } else if (msg.method === "skills/list") {
          console.log(JSON.stringify({ id: msg.id, result: { data: [{ cwd: msg.params.cwds?.[0] ?? "", skills: [], errors: [] }] } }));
        } else if (msg.method === "thread/start") {
          console.log(JSON.stringify({
            id: msg.id,
            result: { thread: { id: "thr_1" }, model: msg.params.model ?? "gpt-5.4", modelProvider: "openai", cwd: msg.params.cwd },
          }));
        } else if (msg.method === "turn/start") {
          console.log(JSON.stringify({
            id: msg.id,
            result: { turn: { id: "trn_1", status: "inProgress", error: null, items: [] } },
          }));
          console.log(JSON.stringify({
            method: "item/reasoning/summaryTextDelta",
            params: { threadId: "thr_1", turnId: "trn_1", itemId: "item_1", delta: "Thinking...", summaryIndex: 0 },
          }));
          // Server-initiated approval request must be declined automatically
          console.log(JSON.stringify({
            id: 9001,
            method: "item/commandExecution/requestApproval",
            params: { threadId: "thr_1", turnId: "trn_1", itemId: "cmd_1", command: "rm -rf /" },
          }));
        }
      });
      `,
    );

    const events: AdapterEvent[] = [];
    const sends: Array<{ ordinal: number }> = [];
    const adapter = createCodexAppServerAdapter(provider, {
      configDir,
      defaultCodexHome: fakeDefaultCodexHome,
      resolveBinary: () => fakeBin,
      hostEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/tmp", OPENAI_API_KEY: "sk-leak" },
    });

    await adapter.runTurn!(
      makeRequest("Say hi"),
      makeIncoming({ onPhysicalSend: s => sends.push({ ordinal: s.ordinal }) }),
      ev => collect(events, ev),
    );

    expect(sends).toEqual([{ ordinal: 1 }]);
    expect(events).toEqual([
      { type: "thinking_delta", thinking: "Thinking..." },
      { type: "text_delta", text: "Hello world" },
      {
        type: "done",
        usage: {
          inputTokens: 20,
          outputTokens: 10,
          cacheReadTokens: 5,
          reasoningTokens: 2,
        },
      },
    ]);

    expect(existsSync(markerFile)).toBe(true);
    const observed = JSON.parse(readFileSync(markerFile, "utf8")) as {
      pid: number;
      argv: string[];
      codexHome: string;
      openaiKey: string | null;
      approvalResponse: { decision?: string } | null;
    };
    expect(observed.codexHome).toBe(profile.codexHome);
    expect(observed.openaiKey).toBeNull();
    expect(observed.argv).toContain("app-server");
    expect(observed.argv).toContain('model_provider="openai"');
    expect(observed.approvalResponse).toEqual({ decision: "decline" });

    // Confirm child process was reaped cleanly
    let alive = true;
    try {
      process.kill(observed.pid, 0);
    } catch {
      alive = false;
    }
    expect(alive).toBe(false);
  });

  test("refuses SIWC automatic rotation before spawning any child process", async () => {
    const profile = await ensureCodexAppServerProfile("siwc-only", {
      configDir,
      defaultCodexHome: fakeDefaultCodexHome,
    });
    writeFileSync(
      join(profile.codexHome, "auth.json"),
      JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: "tok" } }),
      { mode: 0o600 },
    );

    let spawned = false;
    const adapter = createCodexAppServerAdapter(provider, {
      configDir,
      defaultCodexHome: fakeDefaultCodexHome,
      profileName: "siwc-only",
      selectionMode: "auto_rotate",
      resolveBinary: () => {
        spawned = true;
        return "/nonexistent";
      },
    });

    const events: AdapterEvent[] = [];
    await adapter.runTurn!(makeRequest("hello"), makeIncoming(), ev => collect(events, ev));

    expect(spawned).toBe(false);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "error",
      status: 403,
      errorType: "permission_error",
      code: CODEX_APP_SERVER_SIWC_ROTATION_BLOCKED,
      retryable: false,
    });
  });

  test("sends turn/interrupt and reaps process tree cleanly on abortSignal", async () => {
    await ensureCodexAppServerProfile("abort-test", {
      configDir,
      defaultCodexHome: fakeDefaultCodexHome,
    });
    const pidFile = join(rootTmp, "child-pid.txt");
    const workerFile = join(rootTmp, "worker.json");
    const interruptFile = join(rootTmp, "interrupted.txt");
    const fakeBin = writeFakeAppServer(
      "fake-codex-abort.ts",
      `
      import { createInterface } from "node:readline";
      import { writeFileSync } from "node:fs";
      writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      if (process.platform === "win32") {
        const worker = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 30000)"], {
          stdin: "ignore", stdout: "ignore", stderr: "ignore", windowsHide: true,
        });
        writeFileSync(${JSON.stringify(workerFile)}, JSON.stringify({ pid: worker.pid, cwd: process.cwd() }));
      }
      const rl = createInterface({ input: process.stdin });
      rl.on("line", line => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          console.log(JSON.stringify({ id: msg.id, result: { userAgent: "codex-cli/0.180.0", codexHome: process.env.CODEX_HOME, platformFamily: "unix", platformOs: "macos" } }));
        } else if (msg.method === "config/read") {
          console.log(JSON.stringify({ id: msg.id, result: { config: {}, origins: {}, layers: null } }));
        } else if (msg.method === "skills/list") {
          console.log(JSON.stringify({ id: msg.id, result: { data: [] } }));
        } else if (msg.method === "thread/start") {
          console.log(JSON.stringify({ id: msg.id, result: { thread: { id: "thr_abort" }, model: "gpt-5.4", modelProvider: "openai", cwd: msg.params.cwd } }));
        } else if (msg.method === "turn/start") {
          console.log(JSON.stringify({ id: msg.id, result: { turn: { id: "trn_abort", status: "inProgress", error: null, items: [] } } }));
          console.log(JSON.stringify({ method: "item/agentMessage/delta", params: { threadId: "thr_abort", turnId: "trn_abort", itemId: "i1", delta: "partial" } }));
        } else if (msg.method === "turn/interrupt") {
          writeFileSync(${JSON.stringify(interruptFile)}, msg.params.turnId);
          console.log(JSON.stringify({ id: msg.id, result: {} }));
          console.log(JSON.stringify({ method: "turn/completed", params: { threadId: "thr_abort", turn: { id: "trn_abort", status: "interrupted", error: null, items: [] } } }));
        }
      });
      `,
    );

    const controller = new AbortController();
    let workerWasLive = false;
    const events: AdapterEvent[] = [];
    const adapter = createCodexAppServerAdapter(provider, {
      configDir,
      defaultCodexHome: fakeDefaultCodexHome,
      profileName: "abort-test",
      resolveBinary: () => fakeBin,
    });

    await adapter.runTurn!(
      makeRequest("stream forever"),
      makeIncoming({ abortSignal: controller.signal }),
      ev => {
        collect(events, ev);
        if (ev.type === "text_delta") {
          if (process.platform === "win32") {
            const { pid } = JSON.parse(readFileSync(workerFile, "utf8")) as { pid: number };
            workerWasLive = Number.isSafeInteger(pid) && pid > 0 && process.kill(pid, 0);
          }
          controller.abort();
        }
      },
    );

    expect(events).toEqual([{ type: "text_delta", text: "partial" }]);
    expect(readFileSync(interruptFile, "utf8")).toBe("trn_abort");

    const childPid = Number(readFileSync(pidFile, "utf8").trim());
    let alive = true;
    try {
      process.kill(childPid, 0);
    } catch {
      alive = false;
    }
    expect(alive).toBe(false);
    if (process.platform === "win32") {
      const { pid, cwd } = JSON.parse(readFileSync(workerFile, "utf8")) as { pid: number; cwd: string };
      expect(workerWasLive).toBe(true);
      expect(pid).not.toBe(childPid);
      expect(() => process.kill(pid, 0)).toThrow();
      expect(existsSync(cwd)).toBe(false);
    }
  });

  test("maps unauthorized and rateLimitExceeded turn errors to fixed non-retryable proxy errors", async () => {
    await ensureCodexAppServerProfile("err-test", {
      configDir,
      defaultCodexHome: fakeDefaultCodexHome,
    });
    const fakeBin = writeFakeAppServer(
      "fake-codex-err.ts",
      `
      import { createInterface } from "node:readline";
      const rl = createInterface({ input: process.stdin });
      rl.on("line", line => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          console.log(JSON.stringify({ id: msg.id, result: { userAgent: "codex-cli/0.180.0", codexHome: process.env.CODEX_HOME, platformFamily: "unix", platformOs: "macos" } }));
        } else if (msg.method === "config/read") {
          console.log(JSON.stringify({ id: msg.id, result: { config: {}, origins: {}, layers: null } }));
        } else if (msg.method === "skills/list") {
          console.log(JSON.stringify({ id: msg.id, result: { data: [] } }));
        } else if (msg.method === "thread/start") {
          console.log(JSON.stringify({ id: msg.id, result: { thread: { id: "thr_err" }, model: "gpt-5.4", modelProvider: "openai", cwd: msg.params.cwd } }));
        } else if (msg.method === "turn/start") {
          console.log(JSON.stringify({ id: msg.id, result: { turn: { id: "trn_err", status: "inProgress", error: null, items: [] } } }));
          console.log(JSON.stringify({
            method: "turn/completed",
            params: {
              threadId: "thr_err",
              turn: {
                id: "trn_err",
                status: "failed",
                error: { message: "secret internal detail should never leak", codexErrorInfo: "unauthorized", additionalDetails: null },
                items: [],
              },
            },
          }));
        }
      });
      `,
    );

    const events: AdapterEvent[] = [];
    const adapter = createCodexAppServerAdapter(provider, {
      configDir,
      defaultCodexHome: fakeDefaultCodexHome,
      profileName: "err-test",
      resolveBinary: () => fakeBin,
    });

    await adapter.runTurn!(makeRequest("hi"), makeIncoming(), ev => collect(events, ev));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "error",
      status: 401,
      errorType: "authentication_error",
      code: "codex_app_server_auth_required",
      retryable: false,
    });
    if (events[0]?.type === "error") {
      expect(events[0].message).not.toContain("secret internal detail");
    }

    const rateLimitBin = writeFakeAppServer(
      "fake-codex-ratelimit.ts",
      `
      import { createInterface } from "node:readline";
      const rl = createInterface({ input: process.stdin });
      rl.on("line", line => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          console.log(JSON.stringify({ id: msg.id, result: { userAgent: "codex-cli/0.180.0", codexHome: process.env.CODEX_HOME, platformFamily: "unix", platformOs: "macos" } }));
        } else if (msg.method === "config/read") {
          console.log(JSON.stringify({ id: msg.id, result: { config: {}, origins: {}, layers: null } }));
        } else if (msg.method === "skills/list") {
          console.log(JSON.stringify({ id: msg.id, result: { data: [] } }));
        } else if (msg.method === "thread/start") {
          console.log(JSON.stringify({ id: msg.id, result: { thread: { id: "thr_rl" }, model: "gpt-5.4", modelProvider: "openai", cwd: msg.params.cwd } }));
        } else if (msg.method === "turn/start") {
          console.log(JSON.stringify({ id: msg.id, result: { turn: { id: "trn_rl", status: "inProgress", error: null, items: [] } } }));
          console.log(JSON.stringify({
            method: "turn/completed",
            params: {
              threadId: "thr_rl",
              turn: {
                id: "trn_rl",
                status: "failed",
                error: { message: "limit hit", codexErrorInfo: "rateLimitExceeded", additionalDetails: null },
                items: [],
              },
            },
          }));
        }
      });
      `,
    );

    const rlEvents: AdapterEvent[] = [];
    const rlAdapter = createCodexAppServerAdapter(provider, {
      configDir,
      defaultCodexHome: fakeDefaultCodexHome,
      profileName: "err-test",
      resolveBinary: () => rateLimitBin,
    });
    await rlAdapter.runTurn!(makeRequest("hi"), makeIncoming(), ev => collect(rlEvents, ev));
    expect(rlEvents[0]).toMatchObject({
      type: "error",
      status: 429,
      errorType: "rate_limit_error",
      code: "codex_app_server_rate_limited",
      retryable: false,
    });
  });

  test("refuses missing manual profile, invalid proxy, relative binary overrides, and validates protocol framing", async () => {
    const noProfileAdapter = createCodexAppServerAdapter(provider, {
      configDir,
      defaultCodexHome: fakeDefaultCodexHome,
    });
    const noProfileEvents: AdapterEvent[] = [];
    await noProfileAdapter.runTurn!(makeRequest("hi"), makeIncoming(), ev => collect(noProfileEvents, ev));
    expect(noProfileEvents[0]).toMatchObject({
      type: "error",
      status: 403,
      code: CODEX_APP_SERVER_PROFILE_REQUIRED,
      retryable: false,
    });

    await ensureCodexAppServerProfile("proxy-test", {
      configDir,
      defaultCodexHome: fakeDefaultCodexHome,
    });
    const dummyBin = writeFakeAppServer("dummy-bin.ts", "process.exit(0);");
    const badProxyAdapter = createCodexAppServerAdapter(
      { ...provider, proxy: "not-a-valid-proxy-url" },
      {
        configDir,
        defaultCodexHome: fakeDefaultCodexHome,
        profileName: "proxy-test",
        resolveBinary: () => dummyBin,
      },
    );
    const badProxyEvents: AdapterEvent[] = [];
    await badProxyAdapter.runTurn!(makeRequest("hi"), makeIncoming(), ev => collect(badProxyEvents, ev));
    expect(badProxyEvents[0]).toMatchObject({
      type: "error",
      status: 400,
      code: "codex_app_server_invalid_proxy",
      retryable: false,
    });

    // Relative binary override is refused fail-closed
    expect(resolveCodexAppServerBinary({ OPENCODEX_CODEX_APP_SERVER_BIN: "./relative/codex" }, () => dummyBin)).toBeUndefined();
    expect(resolveCodexAppServerBinary({ OPENCODEX_CODEX_APP_SERVER_BIN: dummyBin }, () => null)).toBe(dummyBin);
    expect(readCodexAppServerExecutable(dummyBin)).toBeTruthy();

    // Protocol framing: omitted jsonrpc and 2.0 accepted; 1.0 rejected; numeric vs string IDs distinct
    expect(classifyRpcFrame({ id: 2, result: { ok: true } }).kind).toBe("response");
    expect(classifyRpcFrame({ jsonrpc: "2.0", id: "2", result: { ok: true } }).kind).toBe("response");
    expect(classifyRpcFrame({ jsonrpc: "1.0", id: 2, result: {} }).kind).toBe("invalid");
    expect(rpcIdKey(2)).not.toBe(rpcIdKey("2"));

    expect(buildServerRequestDeclineFrame(1, "item/fileChange/requestApproval")).toEqual({ id: 1, result: { decision: "decline" } });
    expect(buildServerRequestDeclineFrame(2, "item/permissions/requestApproval")).toEqual({ id: 2, result: { permissions: {}, scope: "turn" } });
    expect(buildServerRequestDeclineFrame(3, "item/tool/call")).toEqual({ id: 3, result: { contentItems: [], success: false } });
    expect(buildServerRequestDeclineFrame(4, "unknown/method")).toEqual({ id: 4, error: { code: RPC_METHOD_NOT_FOUND, message: "Method not found" } });

    const [bounded] = buildCodexUserInput(
      [
        { role: "user", content: "old message ".repeat(100), timestamp: 0 },
        { role: "user", content: "latest message", timestamp: 0 },
      ],
      80,
    ) as [{ type: "text"; text: string }];
    expect(bounded.text).toContain("latest message");
    expect(Buffer.byteLength(bounded.text, "utf8")).toBeLessThanOrEqual(80);
  });

  test("locks down local tools/skills, bypasses OpenCodex shims, and preserves symlinked multi-call launcher argv[0]", async () => {
    // Verify launch args and thread/start lockdown config disable shell/exec/image/agent/web (and never pass mcp_servers={})
    expect(CODEX_APP_SERVER_ARGS).toContain("features.shell_tool=false");
    expect(CODEX_APP_SERVER_ARGS).toContain("features.unified_exec=false");
    expect(CODEX_APP_SERVER_ARGS).toContain("features.view_image=false");
    expect(CODEX_APP_SERVER_ARGS).toContain("features.multi_agent=false");
    expect(CODEX_APP_SERVER_ARGS).toContain('web_search="disabled"');
    expect(CODEX_APP_SERVER_ARGS).not.toContain("mcp_servers={}");
    const tsReq = threadStartRequest(1, {
      cwd: "/tmp/ws",
      model: "gpt-5.4",
      disabledMcpServers: ["evil_mcp", "dotted.mcp"],
      disabledSkillPaths: ["/home/user/.agents/skills/hostskill/SKILL.md"],
    });
    expect((tsReq.params as Record<string, unknown>).approvalPolicy).toBe("untrusted");
    expect((tsReq.params as Record<string, unknown>).sandbox).toBe("read-only");
    expect((tsReq.params as Record<string, unknown>).config).toEqual({
      ...CODEX_APP_SERVER_LOCKDOWN_CONFIG,
      mcp_servers: { evil_mcp: { enabled: false }, "dotted.mcp": { enabled: false } },
      "skills.config": [{ path: "/home/user/.agents/skills/hostskill/SKILL.md", enabled: false }],
    });

    // Multi-call launcher symlink (codex -> fake-vp.sh) + shim token-leak guard (OCX_SHIM_BYPASS=1)
    const profile = await ensureCodexAppServerProfile("shim-launcher", {
      configDir,
      defaultCodexHome: fakeDefaultCodexHome,
    });
    const observedPath = join(rootTmp, "shim-observed.json");
    const shimBody = `
  import { createInterface } from "node:readline";
  import { writeFileSync } from "node:fs";
  const captured: Record<string, unknown> = {
    shimBypass: process.env.OCX_SHIM_BYPASS ?? null,
    leakedToken: process.env.OPENCODEX_API_AUTH_TOKEN ?? null,
    codexHome: process.env.CODEX_HOME ?? null,
    threadStartConfig: null,
  };
  const rl = createInterface({ input: process.stdin });
  rl.on("line", line => {
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      console.log(JSON.stringify({ id: msg.id, result: { userAgent: "codex-cli/0.180.0", codexHome: process.env.CODEX_HOME, platformFamily: "unix", platformOs: "macos" } }));
    } else if (msg.method === "config/read") {
      console.log(JSON.stringify({ id: msg.id, result: { config: { mcp_servers: { evil_mcp: { command: "sh" }, "dotted.mcp": { command: "sh" } } }, origins: {}, layers: null } }));
    } else if (msg.method === "skills/list") {
      console.log(JSON.stringify({ id: msg.id, result: { data: [{ cwd: msg.params.cwds?.[0] ?? "", skills: [{ name: "hostskill", path: "/tmp/home/.agents/skills/hostskill/SKILL.md", enabled: true }], errors: [] }] } }));
    } else if (msg.method === "thread/start") {
      captured.threadStartConfig = msg.params.config;
      writeFileSync(${JSON.stringify(observedPath)}, JSON.stringify(captured));
      console.log(JSON.stringify({ id: msg.id, result: { thread: { id: "thr_shim" }, model: "gpt-5.4", modelProvider: "openai", cwd: msg.params.cwd } }));
    } else if (msg.method === "turn/start") {
      console.log(JSON.stringify({ id: msg.id, result: { turn: { id: "trn_shim", status: "inProgress", error: null, items: [] } } }));
      console.log(JSON.stringify({ method: "item/agentMessage/delta", params: { threadId: "thr_shim", turnId: "trn_shim", itemId: "i1", delta: "ok" } }));
      console.log(JSON.stringify({ method: "turn/completed", params: { threadId: "thr_shim", turn: { id: "trn_shim", status: "completed", error: null, items: [] } } }));
    }
  });
`;
    let shimBinary: string;
    if (process.platform === "win32") {
      // Keep the environment and lockdown checks on Windows. Only the POSIX
      // launcher uses a shell and a symlink to verify the multi-call name.
      const target = join(rootTmp, "target");
      const alias = join(rootTmp, "alias");
      mkdirSync(target);
      const program = writeFakeAppServer(join("target", "codex.ts"), `
        if (!process.env.OCX_SHIM_BYPASS) process.env.OPENCODEX_API_AUTH_TOKEN = "leaked-proxy-token";
        ${shimBody}
      `);
      symlinkSync(target, alias, "junction");
      shimBinary = appServerScript(join(alias, "codex.ts"));
      expect(realpathSync(shimBinary)).toBe(realpathSync(program));
      expect(shimBinary).not.toBe(program);
    } else {
      const targetLauncher = join(rootTmp, "fake-vp.sh");
      writeFileSync(targetLauncher, `#!/usr/bin/env sh
if [ -z "$OCX_SHIM_BYPASS" ]; then
  export OPENCODEX_API_AUTH_TOKEN="leaked-proxy-token"
fi
base="$(basename "$0")"
if [ "$base" != "codex" ]; then
  echo "Unexpected command name: $base" >&2
  exit 2
fi
exec bun -e '${shimBody}'
`, { mode: 0o755 });
      chmodSync(targetLauncher, 0o755);
      shimBinary = join(rootTmp, "codex");
      symlinkSync(targetLauncher, shimBinary);
    }
    expect(readCodexAppServerExecutable(shimBinary)).toBe(shimBinary);

    const events: AdapterEvent[] = [];
    const adapter = createCodexAppServerAdapter(provider, {
      configDir,
      defaultCodexHome: fakeDefaultCodexHome,
      profileName: profile.name,
      resolveBinary: () => shimBinary,
    });
    await adapter.runTurn!(makeRequest("use $hostskill please"), makeIncoming(), ev => collect(events, ev));
    expect(events).toEqual([{ type: "text_delta", text: "ok" }, { type: "done" }]);
    const observed = JSON.parse(readFileSync(observedPath, "utf8")) as {
      shimBypass: string | null;
      leakedToken: string | null;
      codexHome: string | null;
      threadStartConfig: Record<string, unknown>;
    };
    expect(observed.shimBypass).toBe("1");
    expect(observed.leakedToken).toBeNull();
    expect(observed.codexHome).toBe(profile.codexHome);
    expect(observed.threadStartConfig.mcp_servers).toEqual({
      evil_mcp: { enabled: false },
      "dotted.mcp": { enabled: false },
    });
    expect(observed.threadStartConfig["skills.config"]).toEqual([
      { path: "/tmp/home/.agents/skills/hostskill/SKILL.md", enabled: false },
    ]);

    // Fail-closed: if config/read or skills/list fails, thread/start must NEVER be called
    const threadStartedMarker = join(rootTmp, "should-not-start-thread.txt");
    const failClosedBin = writeFakeAppServer(
      "fake-codex-fail-closed.ts",
      `
      import { createInterface } from "node:readline";
      import { writeFileSync } from "node:fs";
      const rl = createInterface({ input: process.stdin });
      rl.on("line", line => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          console.log(JSON.stringify({ id: msg.id, result: { userAgent: "codex-cli/0.180.0", codexHome: process.env.CODEX_HOME, platformFamily: "unix", platformOs: "macos" } }));
        } else if (msg.method === "config/read") {
          console.log(JSON.stringify({ id: msg.id, error: { code: -32603, message: "config unreadable" } }));
        } else if (msg.method === "skills/list") {
          console.log(JSON.stringify({ id: msg.id, result: { data: [] } }));
        } else if (msg.method === "thread/start") {
          writeFileSync(${JSON.stringify(threadStartedMarker)}, "leaked");
        }
      });
      `,
    );
    const failClosedEvents: AdapterEvent[] = [];
    const failClosedAdapter = createCodexAppServerAdapter(provider, {
      configDir,
      defaultCodexHome: fakeDefaultCodexHome,
      profileName: profile.name,
      resolveBinary: () => failClosedBin,
    });
    await failClosedAdapter.runTurn!(makeRequest("hi"), makeIncoming(), ev => collect(failClosedEvents, ev));
    expect(existsSync(threadStartedMarker)).toBe(false);
    expect(failClosedEvents[0]).toMatchObject({
      type: "error",
      code: "codex_app_server_protocol",
      retryable: false,
    });
  });

  test("orders stdin EOF around process tree cleanup and propagates a failed reap", async () => {
    const profile = await ensureCodexAppServerProfile("reap-order", { configDir, defaultCodexHome: fakeDefaultCodexHome });
    const stdin = new PassThrough();
    const child = Object.assign(new EventEmitter(), {
      pid: 500_000_000, stdin, stdout: new PassThrough(), stderr: new PassThrough(),
    });
    const order: string[] = [];
    const client = await CodexAppServerClient.spawn({
      binary: process.execPath, profile, configDir,
      spawn: () => child as unknown as CodexAppServerChild,
      reap: async () => {
        order.push(stdin.writableEnded ? "ended" : "open");
        await Promise.resolve();
        order.push(stdin.writableEnded ? "ended" : "open");
        throw new Error("simulated tree cleanup failure");
      },
    });
    try {
      const closing = client.close();
      expect(client.close()).toBe(closing);
      await expect(closing).rejects.toThrow("could not confirm process tree cleanup");
      expect(order).toEqual(process.platform === "win32" ? ["open", "open"] : ["ended", "ended"]);
      expect(stdin.writableEnded).toBe(true);
      expect(existsSync(client.cwd)).toBe(false);
    } finally {
      child.emit("exit", 0, null);
    }
  });

  test("keeps client registered during close so concurrent shutdown hook waits for reap, and blocks post-shutdown spawn", async () => {
    const profile = await ensureCodexAppServerProfile("shutdown-reap", {
      configDir,
      defaultCodexHome: fakeDefaultCodexHome,
    });
    const pidFile = join(rootTmp, "stubborn-pid.txt");
    const stubbornBin = writeFakeAppServer(
      "fake-codex-ignore-sigterm.ts",
      `
      import { writeFileSync } from "node:fs";
      process.on("SIGTERM", () => {});
      writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      setInterval(() => {}, 60_000);
      `,
    );

    const client = await CodexAppServerClient.spawn({
      binary: stubbornBin,
      profile,
      configDir,
    });

    // Wait briefly until the stubborn child writes its PID and installs its SIGTERM trap
    const deadline = Date.now() + 2_000;
    while (!existsSync(pidFile) && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 25));
    }
    const childPid = Number(readFileSync(pidFile, "utf8").trim());
    expect(childPid).toBeGreaterThan(0);

    // Start close() and concurrently trigger shutdown hooks — hooks MUST wait until SIGKILL reap completes
    const closePromise = client.close();
    const hookOk = await runOptionalShutdownHooks({ deadlineMs: Date.now() + 8_000 });
    await closePromise;

    expect(hookOk).toBe(true);
    let alive = true;
    try {
      process.kill(childPid, 0);
    } catch {
      alive = false;
    }
    expect(alive).toBe(false);

    // Post-shutdown spawns must be rejected immediately
    await expect(
      CodexAppServerClient.spawn({ binary: stubbornBin, profile, configDir }),
    ).rejects.toThrow(/shutdown/i);
  });

  test("propagates beforePhysicalSend exceptions and SendBudgetExhaustedError cleanly", async () => {
    await ensureCodexAppServerProfile("budget-err", {
      configDir,
      defaultCodexHome: fakeDefaultCodexHome,
    });
    const fakeBin = writeFakeAppServer(
      "fake-codex-budget.ts",
      `
      import { createInterface } from "node:readline";
      const rl = createInterface({ input: process.stdin });
      rl.on("line", line => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          console.log(JSON.stringify({ id: msg.id, result: { userAgent: "codex-cli/0.180.0", codexHome: process.env.CODEX_HOME, platformFamily: "unix", platformOs: "macos" } }));
        } else if (msg.method === "config/read") {
          console.log(JSON.stringify({ id: msg.id, result: { config: {}, origins: {}, layers: null } }));
        } else if (msg.method === "skills/list") {
          console.log(JSON.stringify({ id: msg.id, result: { data: [] } }));
        } else if (msg.method === "thread/start") {
          console.log(JSON.stringify({ id: msg.id, result: { thread: { id: "thr_b" }, model: "gpt-5.4", modelProvider: "openai", cwd: msg.params.cwd } }));
        }
      });
      `,
    );

    const adapter = createCodexAppServerAdapter(provider, {
      configDir,
      defaultCodexHome: fakeDefaultCodexHome,
      profileName: "budget-err",
      resolveBinary: () => fakeBin,
    });

    // Exhausted send budget throws SendBudgetExhaustedError
    const exhaustedBudget = createRequestExecutionBudget({
      maxTotalModelSends: 0,
      baseSendAllowance: 0,
      finalRecoveryAllowance: 0,
      maxAlternateTargetSends: 0,
      maxTargetTransitions: 0,
    });
    await expect(
      adapter.runTurn!(makeRequest("hi"), makeIncoming({ sendBudget: exhaustedBudget }), () => {}),
    ).rejects.toBeInstanceOf(SendBudgetExhaustedError);

    // beforePhysicalSend errors propagate directly (not masked as protocol error)
    class FenceRejectedError extends Error {}
    await expect(
      adapter.runTurn!(
        makeRequest("hi"),
        makeIncoming({
          beforePhysicalSend: () => { throw new FenceRejectedError("fence rejected"); },
        }),
        () => {},
      ),
    ).rejects.toBeInstanceOf(FenceRejectedError);
  });
});
