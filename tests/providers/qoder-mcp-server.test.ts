import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { buildQoderChildEnv, createQoderAdapter, guardQoderScaffolding } from "../../src/adapters/qoder/adapter";
import { clearQoderBinaryCache, QODER_CN_PROFILE, QODER_GLOBAL_PROFILE } from "../../src/adapters/qoder/profiles";
import { QODER_SCAFFOLD_ERROR_CODE } from "../../src/adapters/qoder/scaffold-guard";
import type { AdapterEvent, OcxParsedRequest, OcxProviderConfig } from "../../src/types";
import { createTestTranslatorBudget } from "../helpers/translator-budget";

const serverPath = join(import.meta.dir, "../../src/adapters/coding-agent/mcp-server.ts");

describe("Qoder isolated MCP catalog", () => {
  test("lists the selected client tool name and unchanged schema", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ocx-qoder-tools-"));
    const schema = { type: "object", properties: { value: { type: "string" } }, required: ["value"] };
    const catalogPath = join(dir, "catalog.json");
    writeFileSync(catalogPath, JSON.stringify([{ name: "probe_echo", description: "Return a marker", inputSchema: schema }]));
    const transport = new StdioClientTransport({ command: process.execPath, args: [serverPath, catalogPath] });
    const client = new Client({ name: "qoder-catalog-test", version: "1.0.0" });
    try {
      await client.connect(transport);
      expect((await client.listTools()).tools).toEqual([
        { name: "probe_echo", description: "Return a marker", inputSchema: schema },
      ]);
    } finally {
      await client.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("qoder prompt budget, empty required tools, and scaffold child termination", () => {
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

  const provider = (overrides: Partial<OcxProviderConfig> = {}): OcxProviderConfig => ({
    adapter: "qoder",
    baseUrl: "https://qoder.com",
    apiKey: "qoder-pat",
    reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
    ...overrides,
  } as OcxProviderConfig);

  const parsed = (overrides: Partial<OcxParsedRequest> = {}): OcxParsedRequest => ({
    modelId: "Qwen3.8-Max",
    stream: true,
    options: {},
    context: { messages: [{ role: "user", content: "hello", timestamp: 0 }] },
    ...overrides,
  } as OcxParsedRequest);

  async function run(adapter: ReturnType<typeof createQoderAdapter>, req: OcxParsedRequest): Promise<AdapterEvent[]> {
    const events: AdapterEvent[] = [];
    await adapter.runTurn!(req, { headers: new Headers(), translatorBudget: createTestTranslatorBudget() }, e => events.push(e));
    return events;
  }

  test("bounds huge system prompts out of env into stdin and returns 400 when required tool catalog is empty", async () => {
    clearQoderBinaryCache();
    const exact64k = "a".repeat(64 * 1024);
    const over64kAscii = "b".repeat(64 * 1024 + 1);
    const over64kMultibyte = "한".repeat(22_000);
    for (const profile of [QODER_GLOBAL_PROFILE, QODER_CN_PROFILE]) {
      const envKey = profile.region === "cn" ? "QODERCN_APPEND_SYSTEM_PROMPT" : "QODER_APPEND_SYSTEM_PROMPT";
      expect(buildQoderChildEnv(profile, "pat", exact64k)[envKey]).toBe(exact64k);
      expect(Buffer.byteLength(buildQoderChildEnv(profile, "pat", over64kAscii)[envKey] ?? "", "utf8")).toBeLessThanOrEqual(64 * 1024);
      expect(Buffer.byteLength(buildQoderChildEnv(profile, "pat", over64kMultibyte)[envKey] ?? "", "utf8")).toBeLessThanOrEqual(64 * 1024);
    }

    const hugePrompt = `START-MARKER\n${"한".repeat(50_000)}\nEND-MARKER`;
    for (const [baseUrl, envKey] of [
      ["https://qoder.com", "QODER_APPEND_SYSTEM_PROMPT"],
      ["https://qoder.cn", "QODERCN_APPEND_SYSTEM_PROMPT"],
    ] as const) {
      let seenArgs: readonly string[] = [];
      let seenEnv: NodeJS.ProcessEnv = {};
      const child = fakeChild(['{"type":"result","subtype":"success","is_error":false}\n']);
      const adapter = createQoderAdapter(provider({ baseUrl }), {
        which: () => "/bin/qoder",
        spawn: (_cmd, args, options) => {
          seenArgs = args;
          seenEnv = options.env ?? {};
          return child as unknown as ChildProcess;
        },
      });
      const events = await run(adapter, parsed({
        context: { systemPrompt: [hugePrompt], messages: [{ role: "user", content: "user question", timestamp: 0 }] },
      }));
      expect(events.at(-1)).toMatchObject({ type: "done" });
      expect(seenArgs.join(" ")).not.toContain("START-MARKER");
      expect(Buffer.byteLength(seenEnv[envKey] ?? "", "utf8")).toBeLessThanOrEqual(64 * 1024);
      expect(seenEnv[envKey] ?? "").not.toContain("END-MARKER");
      const wire = JSON.parse(child.written.join("").trim());
      const combinedText = wire.message.content
        .filter((part: { type: string }) => part.type === "text")
        .map((part: { text: string }) => part.text)
        .join("\n");
      expect(combinedText.split(hugePrompt)).toHaveLength(2);
      expect(combinedText).toContain("END-MARKER");
      expect(combinedText.indexOf("START-MARKER")).toBeLessThan(combinedText.indexOf("user question"));
    }

    for (const [toolChoice, tools] of [
      ["required" as const, []],
      [{ type: "function" as const, name: "missing" }, []],
      [{ allowedTools: ["missing"], mode: "required" as const }, [{ name: "probe_echo", description: "Echo", parameters: { type: "object" } }]],
    ] as const) {
      let discoveries = 0;
      let spawns = 0;
      const adapter = createQoderAdapter(provider(), {
        which: () => { discoveries++; return "/bin/qoder"; },
        spawn: () => { spawns++; return fakeChild([]) as unknown as ChildProcess; },
      });
      const events = await run(adapter, parsed({
        options: { toolChoice },
        context: { messages: [{ role: "user", content: "call tool", timestamp: 0 }], tools: [...tools] },
      }));
      expect(discoveries).toBe(0);
      expect(spawns).toBe(0);
      expect(events).toEqual([expect.objectContaining({
        type: "error", status: 400, errorType: "invalid_request_error", code: "tool_catalog_invalid", retryable: false,
      })]);
    }
  });

  test("scaffold guard invokes onRefuse once and kills a parked child immediately on refusal", async () => {
    clearQoderBinaryCache();
    const directEvents: AdapterEvent[] = [];
    let refused = 0;
    const guarded = guardQoderScaffolding(e => directEvents.push(e), () => { refused++; });
    guarded({ type: "text_delta", text: "Safe.\n<functions.exec>\ncmd</invoke>" });
    guarded({ type: "text_delta", text: "more" });
    guarded({ type: "done", stopReason: "stop" });
    expect(refused).toBe(1);
    expect(directEvents).toEqual([
      { type: "text_delta", text: "Safe.\n" },
      expect.objectContaining({ type: "error", code: QODER_SCAFFOLD_ERROR_CODE, status: 502, retryable: false }),
    ]);

    const child = fakeChild([
      `${JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Safe.\n<functions.exec>secret" } } })}\n`,
    ], { parked: true });
    const startedAt = Date.now();
    const events = await run(createQoderAdapter(provider(), {
      which: () => "/bin/qoder",
      spawn: () => child as unknown as ChildProcess,
      timeoutMs: 2_000,
      killGraceMs: 20,
    }), parsed());
    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(child.killed).toBe(true);
    expect(child.killSignals).toContain("SIGTERM");
    expect(child.stdout.destroyed).toBe(true);
    expect(events).toEqual([
      { type: "text_delta", text: "Safe.\n" },
      expect.objectContaining({ type: "error", code: QODER_SCAFFOLD_ERROR_CODE, status: 502, retryable: false }),
    ]);
  });
});
