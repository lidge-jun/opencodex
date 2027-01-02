import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, describe, expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoRoot } from "../helpers/repo-root";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";
import { createTestTranslatorBudget } from "../helpers/translator-budget";
import { createCodeBuddyAdapter } from "../../src/adapters/codebuddy/adapter";
import { clearCodeBuddyBinaryCache, CODEBUDDY_GLOBAL_PROFILE } from "../../src/adapters/codebuddy/profiles";
import { guardCodeBuddyScaffolding } from "../../src/adapters/codebuddy/scaffold-guard";
import { CODEBUDDY_TOOL_LIMITS } from "../../src/adapters/codebuddy/tool-bridge";
import { codeBuddyMcpInvocation } from "../../src/adapters/coding-agent/turn";
import type { AdapterEvent, OcxParsedRequest, OcxProviderConfig } from "../../src/types";

test("loading proxy adapters leaves the MCP SDK unloaded until first use", () => {
  // This test file imports the SDK itself, so inspect a fresh module cache.
  const child = Bun.spawnSync([process.execPath, "-e", `
    const sdkLoaded = () => Object.keys(require.cache).some(path =>
      path.replaceAll("\\\\", "/").includes("/@modelcontextprotocol/sdk/"));
    await import("./src/adapters/cursor/mcp-manager");
    await import("./src/adapters/codebuddy/mcp-server");
    const before = sdkLoaded();
    await import("@modelcontextprotocol/sdk/client/index.js");
    console.log(JSON.stringify([before, sdkLoaded()]));
  `], { cwd: repoRoot(), timeout: SPAWN_BUDGET_MS });
  expect(child.exitCode, child.stderr.toString()).toBe(0);
  expect(JSON.parse(child.stdout.toString())).toEqual([false, true]);
}, SPAWN_BUDGET_MS);

const tempDirs: string[] = [];
const serverPath = join(
  import.meta.dir,
  "..",
  "..",
  "src",
  "adapters",
  "codebuddy",
  "mcp-server.ts",
);

function definition(
  name: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    name,
    description: `Description for ${name}`,
    inputSchema: { type: "object" },
    ...overrides,
  };
}

async function rejectedCatalog(rawCatalog: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "opencodex-codebuddy-mcp-reject-"));
  tempDirs.push(dir);
  const catalogPath = join(dir, "tools.json");
  writeFileSync(catalogPath, rawCatalog, { mode: 0o600 });
  const child = Bun.spawn({
    cmd: [process.execPath, serverPath, catalogPath],
    stdout: "ignore",
    stderr: "pipe",
  });
  const stderrPromise = new Response(child.stderr).text();
  const exitCode = await child.exited;
  const stderr = await stderrPromise;
  expect(exitCode).not.toBe(0);
  return stderr;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    // Windows keeps the compiled ocx executable locked for a moment after its process exits, so
    // a plain rmSync fails with EBUSY; the shared helper waits on the same bounded schedule as
    // every other fixture teardown.
    removeTreeWithRetry(dir);
  }
});

describe("CodeBuddy capture-only MCP server", () => {
  test("compiled ocx exposes the same capture-only catalog", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ocx-compiled-codebuddy-mcp-"));
    tempDirs.push(dir);
    const binary = join(dir, "ocx");
    const compiled = Bun.spawnSync([process.execPath, "build", "--compile", join(import.meta.dir, "../../src/cli/index.ts"), "--outfile", binary]);
    expect(compiled.exitCode).toBe(0);
    if (process.platform === "darwin") {
      const signed = Bun.spawnSync(["codesign", "--force", "--sign", "-", binary]);
      expect(signed.exitCode).toBe(0);
    }
    const version = Bun.spawnSync([binary, "--version"]);
    expect(version.exitCode).toBe(0);
    expect(version.stderr.toString()).toBe("");
    expect(version.stdout.toString()).toContain("opencodex");
    const catalogPath = join(dir, "catalog.json");
    writeFileSync(catalogPath, JSON.stringify([definition("lookup")]), { mode: 0o600 });
    const probe = Bun.spawn({ cmd: [binary, ...codeBuddyMcpInvocation(serverPath, catalogPath, true)], stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    probe.stdin.end();
    const probeError = await new Response(probe.stderr).text();
    const probeOutput = await new Response(probe.stdout).text();
    expect({ exit: await probe.exited, stderr: probeError, stdout: probeOutput }).toEqual({ exit: 0, stderr: "", stdout: "" });
    const transport = new StdioClientTransport({
      command: binary,
      args: codeBuddyMcpInvocation(serverPath, catalogPath, true),
      stderr: "pipe",
    });
    const client = new Client({ name: "compiled-codebuddy-test", version: "1.0.0" });
    let bridgeStderr = "";
    transport.stderr?.on("data", chunk => { bridgeStderr += String(chunk); });
    try {
      await client.connect(transport).catch(error => { throw new Error(`compiled bridge failed: ${String(error)}; stderr: ${bridgeStderr}`); });
      expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(["lookup"]);
    } finally {
      await client.close();
    }
  }, SPAWN_BUDGET_MS);

  test("advertises only the private catalog, rejects unknown tools, and never executes known tools", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opencodex-codebuddy-mcp-test-"));
    tempDirs.push(dir);
    const catalogPath = join(dir, "tools.json");
    writeFileSync(catalogPath, JSON.stringify([{
      name: "lookup",
      description: "Look up an item.",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    }]), { mode: 0o600 });

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverPath, catalogPath],
      stderr: "pipe",
    });
    const client = new Client({ name: "codebuddy-capture-test", version: "1.0.0" });

    try {
      await client.connect(transport);
      const listed = await client.listTools();
      expect(listed.tools).toEqual([{
        name: "lookup",
        description: "Look up an item.",
        inputSchema: {
          type: "object",
          properties: { id: { type: "number" } },
          required: ["id"],
        },
      }]);

      // Settle the real stdio exchange before asserting: Bun 1.4.0's rejection
      // matcher stalls this SDK response when it waits on the pending call itself.
      const unknownError = await client.callTool({
        name: "not-advertised",
        arguments: {},
      }).catch((error: unknown) => error);
      expect(unknownError).toBeInstanceOf(Error);
      expect((unknownError as Error).message).toContain("unknown isolated tool");

      const abort = new AbortController();
      let settled = false;
      const pending = client.callTool({
        name: "lookup",
        arguments: { id: 7 },
      }, undefined, { signal: abort.signal });
      void pending.finally(() => { settled = true; }).catch(() => {});
      await Bun.sleep(50);
      expect(settled).toBe(false);
      abort.abort();
      await expect(pending).rejects.toThrow();
    } finally {
      await client.close();
    }
  });

  test("reads at most the catalog limit plus one byte", async () => {
    const stderr = await rejectedCatalog(
      " ".repeat(CODEBUDDY_TOOL_LIMITS.maxCatalogBytes + 1),
    );
    expect(stderr).toContain("tool catalog is too large");
  });

  test("revalidates count, unique names, text, and schema boundaries in the helper", async () => {
    let deeplyNested: Record<string, unknown> = { type: "object" };
    for (let depth = 0; depth <= CODEBUDDY_TOOL_LIMITS.maxSchemaDepth; depth++) {
      deeplyNested = { type: "object", nested: deeplyNested };
    }

    const cases: Array<{ expected: string; value: unknown }> = [
      {
        expected: "too many definitions",
        value: Array.from(
          { length: CODEBUDDY_TOOL_LIMITS.maxTools + 1 },
          (_, index) => definition(`tool_${index}`),
        ),
      },
      {
        expected: "duplicate names",
        value: [definition("same"), definition("same")],
      },
      {
        expected: "invalid definition",
        value: [definition("invalid name")],
      },
      {
        expected: "invalid definition",
        value: [definition("description", {
          description: "d".repeat(CODEBUDDY_TOOL_LIMITS.maxDescriptionBytes + 1),
        })],
      },
      {
        expected: "object type",
        value: [definition("wrong_root", { inputSchema: { type: "array" } })],
      },
      {
        expected: "too deeply nested",
        value: [definition("deep", { inputSchema: deeplyNested })],
      },
    ];

    for (const { expected, value } of cases) {
      const stderr = await rejectedCatalog(JSON.stringify(value));
      expect(stderr).toContain(expected);
    }
  });

  test("exits when stdin closes instead of outliving the CLI", async () => {
    // The pinned MCP SDK (1.30.0) does not detect stdin EOF itself. Without the explicit
    // end/close handlers, this capture server would linger as an orphaned bun process
    // whenever the parent terminates the CLI it serves.
    const dir = mkdtempSync(join(tmpdir(), "opencodex-codebuddy-mcp-eof-"));
    tempDirs.push(dir);
    const catalogPath = join(dir, "tools.json");
    writeFileSync(catalogPath, JSON.stringify([definition("lookup")]), { mode: 0o600 });
    const child = Bun.spawn({
      cmd: [process.execPath, serverPath, catalogPath],
      stdin: "pipe",
      stdout: "ignore",
      stderr: "ignore",
    });
    child.stdin.end();
    const exit = await Promise.race([
      child.exited,
      Bun.sleep(4_000).then(() => "timeout" as const),
    ]);
    if (exit === "timeout") child.kill();
    expect(exit).toBe(0);
  });
});

describe("codebuddy tool bridge wire names and scaffold guard child termination", () => {
  const enc = new TextEncoder();

  interface FakeChild extends EventEmitter {
    stdout: PassThrough;
    stderr: Readable;
    stdin: Writable;
    killed: boolean;
    exitCode: number | null;
    killSignals: string[];
    kill: (signal?: string) => boolean;
    written: string[];
  }

  function fakeChild(frames: string[], options: { parked?: boolean; exitCode?: number } = {}): FakeChild {
    const child = new EventEmitter() as FakeChild;
    const stdout = new PassThrough();
    for (const frame of frames) stdout.write(enc.encode(frame));
    if (!options.parked) stdout.end();
    child.stdout = stdout;
    child.stderr = Readable.from([]);
    child.written = [];
    child.stdin = new Writable({ write(chunk, _encoding, cb) { child.written.push(String(chunk)); cb(); } });
    child.killed = false;
    child.exitCode = null;
    child.killSignals = [];
    child.kill = (signal?: string) => {
      child.killed = true;
      child.killSignals.push(signal ?? "SIGTERM");
      child.exitCode = 143;
      queueMicrotask(() => {
        stdout.destroy();
        child.emit("close", 143);
      });
      return true;
    };
    if (!options.parked) {
      child.stdout.once("end", () => {
        if (child.exitCode === null) {
          child.exitCode = options.exitCode ?? 0;
          child.emit("close", child.exitCode);
        }
      });
    }
    return child;
  }

  const provider = (): OcxProviderConfig => ({
    adapter: "codebuddy",
    baseUrl: CODEBUDDY_GLOBAL_PROFILE.canonicalBaseUrl,
    apiKey: "cb-global-key",
    reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
  } as OcxProviderConfig);

  const parsed = (overrides: Partial<OcxParsedRequest> = {}): OcxParsedRequest => ({
    modelId: "glm-5.3",
    stream: true,
    options: {},
    context: { messages: [{ role: "user", content: "hello", timestamp: 0 }] },
    ...overrides,
  } as OcxParsedRequest);

  async function run(adapter: ReturnType<typeof createCodeBuddyAdapter>, req: OcxParsedRequest): Promise<AdapterEvent[]> {
    const events: AdapterEvent[] = [];
    await adapter.runTurn!(req, { headers: new Headers(), translatorBudget: createTestTranslatorBudget() }, e => events.push(e));
    return events;
  }

  test("projects tool history to MCP names, accepts declared wire names, and rejects undeclared or ambiguous tools", async () => {
    clearCodeBuddyBinaryCache();
    const request = parsed({
      context: {
        messages: [
          { role: "user", content: "Run the next command", timestamp: 0 },
          { role: "assistant", content: [{ type: "toolCall", id: "prior_1", name: "bash", arguments: { command: "echo hi" } }], timestamp: 1 },
          { role: "toolResult", toolCallId: "prior_1", toolName: "bash", content: "hi", isError: false, timestamp: 2 },
        ],
        tools: [{
          name: "bash",
          description: "Run shell command",
          parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
        }],
      },
    });
    const okFrames = [
      { type: "system", subtype: "init", mcp_servers: [{ name: "opencodex", status: "connected" }] },
      { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "next_1", name: "bash" } } },
      { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"command":"ls"}' } } },
      { type: "stream_event", event: { type: "content_block_stop", index: 0 } },
      { type: "stream_event", event: { type: "message_stop" } },
    ].map(frame => JSON.stringify(frame) + "\n");
    const child = fakeChild(okFrames, { parked: true });
    let promptText = "";
    const adapter = createCodeBuddyAdapter(provider(), {
      which: () => "/usr/bin/codebuddy",
      spawn: (_cmd, args) => {
        promptText = readFileSync(args[args.indexOf("--system-prompt-file") + 1]!, "utf8");
        return child as unknown as ChildProcess;
      },
      killGraceMs: 20,
    });
    const events = await run(adapter, request);
    expect(events[0]).toMatchObject({ type: "tool_call_start", id: "next_1", name: "bash" });
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "tool_use", endTurn: false });
    expect(events.some(e => e.type === "error")).toBe(false);
    expect(promptText).toContain('"bash":"mcp__opencodex__bash"');
    expect(child.written.join("")).toContain("[Tool call: mcp__opencodex__bash (call_id: prior_1)");
    expect(child.written.join("")).not.toContain("[Tool call: bash (call_id: prior_1)");

    const undeclaredChild = fakeChild([
      { type: "system", subtype: "init", mcp_servers: [{ name: "opencodex", status: "connected" }] },
      { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "bad_1", name: "write_file" } } },
      { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } } },
      { type: "stream_event", event: { type: "content_block_stop", index: 0 } },
      { type: "stream_event", event: { type: "message_stop" } },
    ].map(frame => JSON.stringify(frame) + "\n"), { parked: true });
    const undeclaredEvents = await run(createCodeBuddyAdapter(provider(), {
      which: () => "/usr/bin/codebuddy",
      spawn: () => undeclaredChild as unknown as ChildProcess,
      killGraceMs: 20,
    }), parsed({
      options: { toolChoice: { type: "function", name: "read_file" } },
      context: {
        messages: [{ role: "user", content: "Read only", timestamp: 0 }],
        tools: [
          { name: "read_file", description: "Read", parameters: { type: "object" } },
          { name: "write_file", description: "Write", parameters: { type: "object" } },
        ],
      },
    }));
    expect(undeclaredEvents).toEqual([expect.objectContaining({ type: "error", code: "undeclared_tool_call", status: 502 })]);
    expect(undeclaredChild.killed).toBe(true);

    let spawns = 0;
    const ambiguousEvents = await run(createCodeBuddyAdapter(provider(), {
      which: () => "/usr/bin/codebuddy",
      spawn: () => { spawns++; return fakeChild([]) as unknown as ChildProcess; },
    }), parsed({
      context: {
        messages: [{ role: "user", content: "hello", timestamp: 0 }],
        tools: [
          { name: "bash", description: "Bash", parameters: { type: "object" } },
          { name: "mcp__opencodex__bash", description: "Prefixed bash", parameters: { type: "object" } },
        ],
      },
    }));
    expect(spawns).toBe(0);
    expect(ambiguousEvents).toEqual([expect.objectContaining({
      type: "error", status: 400, errorType: "invalid_request_error", code: "tool_catalog_invalid", retryable: false,
    })]);
  });

  test("scaffold guard invokes onRefuse once and kills a parked child immediately on refusal", async () => {
    clearCodeBuddyBinaryCache();
    const directEvents: AdapterEvent[] = [];
    let refused = 0;
    const guarded = guardCodeBuddyScaffolding(e => directEvents.push(e), () => { refused++; });
    guarded({ type: "text_delta", text: "Prefix.\n<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name=\"exec\">secret" });
    guarded({ type: "text_delta", text: "ignored" });
    guarded({ type: "done", stopReason: "stop" });
    expect(refused).toBe(1);
    expect(directEvents).toEqual([
      { type: "text_delta", text: "Prefix.\n" },
      expect.objectContaining({ type: "error", code: "vendor_scaffold_detected", status: 502, retryable: false }),
    ]);

    const leaked = "Safe prefix.\n<｜tool▁calls｜>\n<｜tool▁invoke name=\"Read\">/etc/shadow";
    const child = fakeChild([
      `${JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: leaked } } })}\n`,
    ], { parked: true });
    const startedAt = Date.now();
    const events = await run(createCodeBuddyAdapter(provider(), {
      which: () => "/usr/bin/codebuddy",
      spawn: () => child as unknown as ChildProcess,
      timeoutMs: 2_000,
      killGraceMs: 20,
    }), parsed());
    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(child.killed).toBe(true);
    expect(child.killSignals).toContain("SIGTERM");
    expect(child.stdout.destroyed).toBe(true);
    expect(events).toEqual([
      { type: "text_delta", text: "Safe prefix.\n" },
      expect.objectContaining({ type: "error", code: "vendor_scaffold_detected", status: 502, retryable: false }),
    ]);
  });

  test("codebuddy adapter emits mappedReasoningLogForNewLevel on physical send", async () => {
    clearCodeBuddyBinaryCache();
    const { createTranslatorBudget } = await import("../../src/lib/translator-budget");
    const runCase = async (extra: Partial<ReturnType<typeof provider>>) => {
      const logs: unknown[] = [];
      let sends = 0;
      const child = fakeChild([
        `${JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "ok" } } })}\n`,
        `${JSON.stringify({ type: "stream_event", event: { type: "message_stop" } })}\n`,
        `${JSON.stringify({ type: "result", subtype: "success", is_error: false })}\n`,
      ]);
      const adapter = createCodeBuddyAdapter({ ...provider(), ...extra }, {
        which: () => "/usr/bin/codebuddy",
        spawn: () => child as unknown as ChildProcess,
        timeoutMs: 2_000,
        killGraceMs: 20,
      });
      await adapter.runTurn!({
        modelId: "glm-5.3", stream: true, options: { reasoning: "future" },
        context: { messages: [{ role: "user", content: "hi", timestamp: 0 }] },
      }, {
        headers: new Headers(), translatorBudget: createTranslatorBudget(),
        onPhysicalSend: () => { sends++; },
        onReasoningLog: log => logs.push(log),
      }, () => {});
      return { logs, sends };
    };
    expect(await runCase({ modelReasoningEfforts: { "glm-5.3": ["low"] } })).toEqual({ logs: [{ effectiveEffort: "default" }], sends: 1 });
    expect(await runCase({ modelReasoningEffortMap: { "glm-5.3": { future: "high" } } })).toEqual({
      logs: [{ effectiveEffort: "high", wireField: "effort", wireValue: "high" }], sends: 1,
    });
    expect(await runCase({ modelReasoningEfforts: { "glm-5.3": ["low", "future"] } })).toEqual({ logs: [undefined], sends: 1 });
  });
});
