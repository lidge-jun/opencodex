import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMeta } from "../../src/adapters/base";
import { MAX_HELD_OUTPUT_CODE_UNITS, MAX_HELD_OUTPUT_EVENTS, createCodexAppServerAdapter } from "../../src/adapters/codex-app-server/adapter";
import {
  CODEX_THREAD_ID_PLACEHOLDER_BYTES, MAX_CODEX_AUDIO_BYTES, MAX_CODEX_IMAGE_BYTES, MAX_CODEX_PRE_SPAWN_FRAME_BYTES,
  buildCodexTurnPlan, buildCodexUserInput, codexTurnFrameBytes,
} from "../../src/adapters/codex-app-server/input";
import { CODEX_APP_SERVER_SIWC_ROTATION_BLOCKED } from "../../src/adapters/codex-app-server/policy";
import { ensureCodexAppServerProfile, selectCodexAppServerProfile } from "../../src/adapters/codex-app-server/profiles";
import {
  MAX_APP_SERVER_FRAME_BYTES, buildServerRequestDeclineFrame, parseModelListPage, type CodexUserInput,
} from "../../src/adapters/codex-app-server/protocol";
import { codexTurnDeclaresTools, codexTurnRawMediaRefusal } from "../../src/adapters/codex-app-server/raw-media";
import { createRegisteredAdapter } from "../../src/adapters/registry";
import { chatCompletionsToResponsesBody } from "../../src/chat/inbound";
import { saveConfig } from "../../src/config";
import { acquireSpendLedgerOwner } from "../../src/lib/spend-ledger-owner";
import { createTranslatorBudget } from "../../src/lib/translator-budget";
import { chatConversationToIr } from "../../src/protocols/codecs/chat-ir";
import { decideTier, tierValueAfterDecision } from "../../src/providers/fastwire";
import { fastPolicyForModel, serviceTierSupportForModel } from "../../src/providers/service-tier";
import { parseRequest } from "../../src/responses/parser";
import { codexAppServerPreflightResponse } from "../../src/server/responses/vibe-acp-preflight";
import { startServer } from "../../src/server";
import { handleChatCompletions } from "../../src/server/chat-completions";
import type { AdapterEvent, OcxConfig, OcxMessage, OcxParsedRequest, OcxProviderConfig } from "../../src/types";
import { requiresVisionPreprocessing } from "../../src/vision";
import { writeFakeCli } from "../helpers/fake-cli";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
const provider: OcxProviderConfig = {
  adapter: "codex-app-server",
  baseUrl: "https://developers.openai.com/codex/app-server",
  authMode: "key", keyOptional: true, liveModels: false, models: ["gpt-5.4"],
} as OcxProviderConfig;
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const bytesOf = (magic: number[], size: number): Buffer => Buffer.concat([Buffer.from(magic)], size);
const dataUrl = (mime: string, bytes: Buffer): string => `data:${mime};base64,${bytes.toString("base64")}`;
const PNG_BYTES = Buffer.concat([Buffer.from(PNG_MAGIC), Buffer.from("first pixels")]);
const JPEG_BYTES = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("second pixels")]);
const WAV_BYTES = Buffer.from("RIFF0000WAVEfmt spoken question");
const PNG = dataUrl("image/png", PNG_BYTES);
const JPEG = dataUrl("image/jpeg", JPEG_BYTES);
const WAV_BASE64 = WAV_BYTES.toString("base64");
function request(content: unknown, overrides: Partial<OcxParsedRequest> = {}): OcxParsedRequest {
  return {
    modelId: "gpt-5.4", context: { messages: [{ role: "user", content, timestamp: 0 } as OcxMessage] },
    options: {}, stream: true, ...overrides,
  } as OcxParsedRequest;
}
const incoming = (overrides: Partial<IncomingMeta> = {}): IncomingMeta =>
  ({ headers: new Headers(), translatorBudget: createTranslatorBudget(), ...overrides });
const mediaBytes = (item: { url?: string }): Buffer => Buffer.from(item.url!.slice(item.url!.indexOf(",") + 1), "base64");
let root = "";
let configDir = "";
let codexHome: IsolatedCodexHome | undefined;
const savedEnv: Record<string, string | undefined> = {};
function setEnv(name: string, value: string): void {
  if (!(name in savedEnv)) savedEnv[name] = process.env[name];
  process.env[name] = value;
}
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "ocx-cas-native-"));
  configDir = join(root, "config");
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  mkdirSync(join(root, "workspaces"), { mode: 0o700 });
  codexHome = installIsolatedCodexHome("ocx-cas-native-codex-");
  await ensureCodexAppServerProfile("native", { configDir, defaultCodexHome: codexHome.path });
  selectCodexAppServerProfile("native", { configDir, defaultCodexHome: codexHome.path });
});
afterEach(() => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    delete savedEnv[name];
  }
  codexHome?.restore();
  codexHome = undefined;
  rmSync(root, { recursive: true, force: true });
});
interface FakeServer {
  bin: string;
  /** The source that `bin` runs. On Windows `bin` is a `.cmd` shim beside it. */
  script: string;
  spawned(): boolean;
  /** Every `turn/start` line received, without its newline. */
  turnLines(): string[];
  turn(): { threadId: string; input: CodexUserInput[]; [key: string]: unknown };
}
/** `onTurn` is script source that runs with `msg` (the turn request) and `send` in scope. */
function fakeServer(
  onTurn?: string,
  threadId = "00000000-0000-7000-8000-000000000001",
  catalog: Record<string, string[] | null> | "missing" | "malformed" | "bad-cursor" | "bad-row" | "endless" = { "gpt-5.4": ["text", "image", "audio"] },
): FakeServer {
  const models = typeof catalog === "string" ? undefined
    : Object.entries(catalog).map(([model, inputModalities]) => ({ id: model, model, ...(inputModalities ? { inputModalities } : {}) }));
  const listed = catalog === "malformed" ? "{ id: msg.id, result: { models: [] } }"
    : catalog === "bad-cursor" ? "{ id: msg.id, result: { data: [], nextCursor: 42 } }"
    : catalog === "bad-row" ? "{ id: msg.id, result: { data: [null], nextCursor: null } }"
    : catalog === "endless" ? '{ id: msg.id, result: { data: [], nextCursor: "more" } }'
    : catalog === "missing" ? '{ id: msg.id, error: { code: -32601, message: "Method not found" } }'
    // Two pages, so the lookup has to follow the cursor.
    : '{ id: msg.id, result: msg.params.cursor ? { data: models, nextCursor: null } : { data: [], nextCursor: "next" } }';
  const marker = join(root, "spawned");
  const lines = join(root, "turns.jsonl");
  const complete = `
    send({ id: msg.id, result: { turn: { id: "trn_1", status: "inProgress", error: null, items: [] } } });
    send({ method: "item/agentMessage/delta", params: { threadId, turnId: "trn_1", itemId: "i1", delta: "ok" } });
    send({ method: "turn/completed", params: { threadId, turn: { id: "trn_1", status: "completed", error: null, items: [] } } });`;
  const script = join(root, "fake-codex.ts");
  const bin = writeFakeCli(script, `import { appendFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
writeFileSync(${JSON.stringify(marker)}, String(process.pid));
const threadId = ${JSON.stringify(threadId)};
const models = ${JSON.stringify(models) ?? "undefined"};
const send = value => console.log(JSON.stringify(value));
createInterface({ input: process.stdin }).on("line", line => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") send({ id: msg.id, result: { userAgent: "codex-cli/0.180.0" } });
  else if (msg.method === "config/read") send({ id: msg.id, result: { config: {}, origins: {}, layers: null } });
  else if (msg.method === "skills/list") send({ id: msg.id, result: { data: [] } });
  else if (msg.method === "model/list") send(${listed});
  else if (msg.method === "thread/start") send({ id: msg.id, result: { thread: { id: threadId } } });
  else if (msg.method === "turn/interrupt") {
    send({ id: msg.id, result: {} });
    send({ method: "turn/completed", params: { threadId, turn: { id: "trn_1", status: "interrupted", error: null, items: [] } } });
  } else if (msg.method === "turn/start") {
    appendFileSync(${JSON.stringify(lines)}, line + "\\n");
    ${onTurn ?? complete}
  }
});
`);
  const turnLines = (): string[] => existsSync(lines) ? readFileSync(lines, "utf8").split("\n").filter(Boolean) : [];
  return {
    bin,
    script,
    spawned: () => existsSync(marker),
    turnLines,
    turn: () => {
      const received = turnLines();
      expect(received).toHaveLength(1);
      return JSON.parse(received[0]!).params;
    },
  };
}
async function runAdapter(
  server: FakeServer,
  parsed: OcxParsedRequest,
  meta: Partial<IncomingMeta> = {},
  onEvent: (event: AdapterEvent) => void = () => {},
): Promise<AdapterEvent[]> {
  const events: AdapterEvent[] = [];
  const adapter = createCodexAppServerAdapter(provider, {
    configDir,
    defaultCodexHome: codexHome!.path,
    resolveBinary: () => server.bin,
    createWorkspace: async () => {
      const dir = mkdtempSync(join(root, "workspaces", "turn-"));
      return { dir, remove: async () => { rmSync(dir, { recursive: true, force: true }); } };
    },
  });
  await adapter.runTurn!(parsed, incoming(meta), event => {
    if (event.type !== "heartbeat") events.push(event);
    onEvent(event);
  });
  return events;
}
function expectRefused(events: AdapterEvent[], code = "unsupported_input_modality"): Extract<AdapterEvent, { type: "error" }> {
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ type: "error", status: 400, errorType: "invalid_request_error", code, retryable: false });
  return events[0] as Extract<AdapterEvent, { type: "error" }>;
}
async function withProxy<T>(server: FakeServer, run: (post: (path: string, body: unknown) => Promise<Response>) => Promise<T>): Promise<T> {
  setEnv("OPENCODEX_HOME", configDir);
  setEnv("OPENCODEX_CODEX_APP_SERVER_BIN", server.bin);
  saveConfig({
    port: 0,
    defaultProvider: "codex-app-server",
    providers: { "codex-app-server": provider },
  } as unknown as OcxConfig);
  const proxy = startServer(0);
  try {
    return await run((path, body) => fetch(new URL(path, proxy.url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    }));
  } finally {
    await proxy.stop(true);
  }
}
/** The chronological input both HTTP surfaces must produce for the same conversation. */
function expectChronologicalMedia(input: CodexUserInput[]): void {
  expect(input.map(item => item.type)).toEqual(["text", "image", "text", "image", "text", "audio", "text"]);
  const [intro, first, middle, second, before, clip, after] = input as [
    { text: string }, { url: string; detail?: string }, { text: string }, { url: string }, { text: string }, { url: string }, { text: string },
  ];
  expect(intro.text).toBe("User:\nlook at this");
  expect(first.url.startsWith("data:image/png;base64,")).toBe(true);
  expect(mediaBytes(first).equals(PNG_BYTES)).toBe(true);
  expect(first.detail).toBe("high");
  expect(middle.text).toBe("\n\nAssistant:\na chart\n\nUser:\nnow this");
  expect(second.url.startsWith("data:image/jpeg;base64,")).toBe(true);
  expect(mediaBytes(second).equals(JPEG_BYTES)).toBe(true);
  expect(before.text).toBe("and listen");
  expect(clip.url.startsWith("data:audio/wav;base64,")).toBe(true);
  expect(mediaBytes(clip).equals(WAV_BYTES)).toBe(true);
  expect(after.text).toBe("then answer");
}
const chatImage = (url: string, detail?: string) => ({ type: "image_url", image_url: { url, ...(detail ? { detail } : {}) } });
const chatAudio = (data = WAV_BASE64, format = "wav") => ({ type: "input_audio", input_audio: { data, format } });
const chatText = (text: string) => ({ type: "text", text });
const CHAT_CONVERSATION = [
  { role: "user", content: [chatText("look at this"), chatImage(PNG, "high")] },
  { role: "assistant", content: "a chart" },
  { role: "user", content: [chatText("now this"), chatImage(JPEG), chatText("and listen"), chatAudio(), chatText("then answer")] },
];
describe("codex-app-server native media over HTTP", () => {
  test("direct Chat sends decoded images and user audio to turn/start in order", async () => {
    const server = fakeServer();
    const body = await withProxy(server, async post => {
      const response = await post("/v1/chat/completions", { model: "codex-app-server/gpt-5.4", messages: CHAT_CONVERSATION });
      expect(response.status).toBe(200);
      return await response.json() as { choices: Array<{ message: { content: string } }> };
    });
    expect(body.choices[0]!.message.content).toBe("ok");
    expectChronologicalMedia(server.turn().input);
    rmSync(join(root, "turns.jsonl"));
    await withProxy(server, async post => {
      const response = await post("/v1/chat/completions", { model: "codex-app-server/gpt-5.4", messages: [
        { role: "assistant", tool_calls: [{ id: "prior", type: "function", function: { name: "read", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "prior", content: [chatText("photo"), chatImage(PNG)] },
        { role: "user", content: "what is shown?" },
      ] });
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("ok");
    });
    expect(server.turn().input).toContainEqual({ type: "image", url: PNG });
  }, 25_000);
  test("Responses sends decoded images, user audio and turn options to turn/start in order", async () => {
    const server = fakeServer();
    const schema = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"], additionalProperties: false };
    await withProxy(server, async post => {
      const response = await post("/v1/responses", {
        model: "codex-app-server/gpt-5.4",
        stream: false,
        service_tier: "flex",
        text: { format: { type: "json_schema", name: "answer", schema } },
        input: [
          { type: "message", role: "user", content: [{ type: "input_text", text: "look at this" }, { type: "input_image", image_url: PNG, detail: "high" }] },
          { type: "message", role: "assistant", content: [{ type: "output_text", text: "a chart" }] },
          { type: "message", role: "user", content: [
            { type: "input_text", text: "now this" },
            { type: "input_image", image_url: JPEG },
            { type: "input_text", text: "and listen" },
            { type: "input_audio", audio_url: `data:audio/wav;base64,${WAV_BASE64}` },
            { type: "input_text", text: "then answer" },
          ] },
        ],
      });
      expect(response.status).toBe(200);
    });
    const turn = server.turn();
    expectChronologicalMedia(turn.input);
    expect(turn.outputSchema).toEqual(schema);
    expect(turn.serviceTierForTurn).toBe("flex");
    expect(turn.summary).toBe("none");
    expect(turn).not.toHaveProperty("serviceTier");
    expect(turn).not.toHaveProperty("disableImplicitProjectTrust");
  }, 25_000);
  test("HTTP requests a turn cannot hold answer 400 without starting a child", async () => {
    const server = fakeServer();
    const user = (part: unknown) => [{ role: "user", content: [chatText("look"), part] }];
    const chat: Array<[string, unknown[]]> = [
      ["image in a system message", [{ role: "system", content: [chatText("s"), chatImage(PNG)] }, { role: "user", content: "hi" }]],
      ["image in a developer message", [{ role: "developer", content: [chatImage(PNG)] }, { role: "user", content: "hi" }]],
      ["image in an assistant message", [{ role: "user", content: "a" }, { role: "assistant", content: [chatImage(PNG)] }, { role: "user", content: "b" }]],
      ["audio in an assistant message", [{ role: "user", content: "a" }, { role: "assistant", content: [chatAudio()] }, { role: "user", content: "b" }]],
      ["audio in a developer message", [{ role: "developer", content: [chatAudio()] }, { role: "user", content: "b" }]],
      ["local image path", user({ type: "localImage", path: "/private/secret.png" })],
      ["local audio path", user({ type: "localAudio", path: "/private/secret.wav" })],
      ["unsupported audio format", user(chatAudio(WAV_BASE64, "opus"))],
      ["remote image", user(chatImage("https://example.invalid/secret.png"))],
      ["video", user({ type: "video_url", video_url: { url: "data:video/mp4;base64,AAAA" } })],
    ];
    const responses: Array<[string, unknown[]]> = [
      ["tool-output audio", [
        { type: "message", role: "user", content: [{ type: "input_text", text: "play" }] },
        { type: "function_call", call_id: "c1", name: "play", arguments: "{}" },
        { type: "function_call_output", call_id: "c1", output: [{ type: "input_audio", audio_url: `data:audio/wav;base64,${WAV_BASE64}` }] },
      ]],
      ["file-backed tool-output image", [
        { type: "message", role: "user", content: [{ type: "input_text", text: "view" }] },
        { type: "function_call", call_id: "c1", name: "view", arguments: "{}" },
        { type: "function_call_output", call_id: "c1", output: [{ type: "input_image", file_id: "file-secret" }] },
      ]],
      ["file in an agent message", [{ type: "agent_message", content: [{ type: "input_file", file_id: "file-secret" }] }]],
      ["remote audio in an agent message", [{ type: "agent_message", content: [{ type: "input_audio", audio_url: "https://example.invalid/secret.wav" }] }]],
      ["file-backed image", [{ type: "message", role: "user", content: [{ type: "input_image", file_id: "file-secret" }] }]],
      ["inline document", [{ type: "message", role: "user", content: [{ type: "input_file", filename: "secret.pdf", file_data: "data:application/pdf;base64,JVBERi0=" }] }]],
      ["system image", [
        { type: "message", role: "system", content: [{ type: "input_image", image_url: PNG }] },
        { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
      ]],
    ];
    await withProxy(server, async post => {
      const check = async (name: string, response: Response): Promise<void> => {
        const text = await response.text();
        expect(`${name}: ${response.status}`).toBe(`${name}: 400`);
        expect(`${name}: ${(JSON.parse(text) as { error: { code: string } }).error.code}`).toBe(`${name}: unsupported_input_modality`);
        expect(text).not.toContain("secret");
      };
      for (const [name, messages] of chat) {
        await check(name, await post("/v1/chat/completions", { model: "codex-app-server/gpt-5.4", messages }));
      }
      for (const [name, input] of responses) {
        await check(name, await post("/v1/responses", { model: "codex-app-server/gpt-5.4", stream: false, input }));
      }
      const tools = await post("/v1/chat/completions", {
        model: "codex-app-server/gpt-5.4",
        messages: [{ role: "user", content: "hi" }],
        tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }],
      });
      expect(tools.status).toBe(400);
      expect(await tools.text()).toContain("unsupported_capability");
      // A hosted tool never reaches the parsed catalog.
      const hosted = await post("/v1/responses", {
        model: "codex-app-server/gpt-5.4", stream: false, input: "hi", tools: [{ type: "file_search", vector_store_ids: ["vs_1"] }],
      });
      expect(hosted.status).toBe(400);
      expect(await hosted.text()).toContain("unsupported_capability");
    });
    expect(server.spawned()).toBe(false);
  }, 30_000);
  test("a rejection after the child starts keeps its status, code and message", async () => {
    const image = { type: "message", role: "user", content: [{ type: "input_image", image_url: PNG }] };
    const surfaces: Array<[string, unknown]> = [
      ["/v1/chat/completions", { model: "codex-app-server/gpt-5.4", messages: [{ role: "user", content: [chatImage(PNG)] }] }],
      ["/v1/chat/completions", { model: "codex-app-server/gpt-5.4", stream: true, messages: [{ role: "user", content: [chatImage(PNG)] }] }],
      ["/v1/responses", { model: "codex-app-server/gpt-5.4", stream: false, input: [image] }],
      ["/v1/responses", { model: "codex-app-server/gpt-5.4", stream: true, input: [image] }],
    ];
    const cases: Array<[string, number, string, string]> = [
      ["send({ id: msg.id, error: { code: -32602, message: 'secret' } });", 400, "unsupported_input_modality", "Update the Codex CLI"],
      ["send({ id: msg.id, error: { code: 401, message: 'secret' } });", 401, "codex_app_server_auth_required", "not signed in"],
      ["send({ id: msg.id, error: { code: 429, message: 'secret' } });", 429, "codex_app_server_rate_limited", "rate limit"],
      ["process.exit(3);", 502, "codex_app_server_protocol", "exited (code=3"],
    ];
    for (const [onTurn, status, code, message] of cases) {
      const server = fakeServer(onTurn);
      await withProxy(server, async post => {
        for (const [path, body] of surfaces) {
          const response = await post(path, body);
          const text = await response.text();
          expect(response.status).toBe(status);
          expect(response.headers.get("x-should-retry")).toBe("false");
          expect((JSON.parse(text) as { error: { code: string } }).error.code).toBe(code);
          expect(text).toContain(message);
          expect(text).not.toContain("secret");
        }
      });
      expect(server.turnLines()).toHaveLength(surfaces.length);
      rmSync(join(root, "turns.jsonl"));
    }
  }, 40_000);
});
describe("codex-app-server client disconnects while the response is held", () => {
  const gone = (pid: number): boolean => {
    try { process.kill(pid, 0); return false; } catch { return true; }
  };
  /** The child records its pid and its working directory, which is the private workspace. */
  const hanging = (method: string): FakeServer => {
    const server = fakeServer("");
    const source = readFileSync(server.script, "utf8").replace("String(process.pid)", "JSON.stringify({ pid: process.pid, dir: process.cwd() })")
      .replace("const msg = JSON.parse(line);", `const msg = JSON.parse(line);
  if (msg.method === ${JSON.stringify(method)}) { writeFileSync(${JSON.stringify(join(root, "hanging"))}, ""); return; }`);
    writeFileSync(server.script, source, { mode: 0o755 });
    return server;
  };
  const until = async (ready: () => boolean): Promise<void> => {
    const deadline = Date.now() + 12_000;
    while (!ready() && Date.now() < deadline) await Bun.sleep(25);
  };
  for (const method of ["initialize", "model/list", "thread/start", "turn/start"]) {
    test(`an abort during ${method} leaves no child and no workspace`, async () => {
      const server = hanging(method);
      setEnv("OPENCODEX_HOME", configDir);
      setEnv("OPENCODEX_CODEX_APP_SERVER_BIN", server.bin);
      saveConfig({ port: 0, defaultProvider: "codex-app-server", providers: { "codex-app-server": provider } } as unknown as OcxConfig);
      const proxy = startServer(0);
      try {
        const controller = new AbortController();
        const pending = fetch(new URL("/v1/chat/completions", proxy.url), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "codex-app-server/gpt-5.4", stream: true, messages: [{ role: "user", content: [chatImage(PNG)] }] }),
          signal: controller.signal,
        }).then(() => "answered", () => "aborted");
        await until(() => existsSync(join(root, "hanging")));
        const child = JSON.parse(readFileSync(join(root, "spawned"), "utf8")) as { pid: number; dir: string };
        expect(gone(child.pid)).toBe(false);
        expect(existsSync(child.dir)).toBe(true);
        controller.abort();
        // No status was committed before the app-server accepted the turn.
        expect(await pending).toBe("aborted");
        await until(() => gone(child.pid) && !existsSync(child.dir));
        expect(gone(child.pid)).toBe(true);
        expect(existsSync(child.dir)).toBe(false);
      } finally {
        await proxy.stop(true);
      }
    }, 30_000);
  }
});
describe("Chat projection keeps inline media for a union combo", () => {
  const body = { model: "gpt-5.4", messages: CHAT_CONVERSATION };
  test("the Responses projection carries every part in order when inline audio is allowed", () => {
    const projected = chatCompletionsToResponsesBody(body, { allowInlineAudio: true });
    expect((projected.input as Array<{ content: unknown }>).at(-1)!.content).toEqual([
      { type: "input_text", text: "now this" },
      { type: "input_image", image_url: JPEG },
      { type: "input_text", text: "and listen" },
      { type: "input_audio", audio_url: `data:audio/wav;base64,${WAV_BASE64}` },
      { type: "input_text", text: "then answer" },
    ]);
    expectChronologicalMedia(buildCodexUserInput(parseRequest(projected).context.messages));
  });
  test("the direct IR decoder builds the same conversation as the projection", () => {
    const bridge = parseRequest(chatCompletionsToResponsesBody(body, { allowInlineAudio: true })).context.messages;
    const direct = chatConversationToIr(body, "gpt-5.4", { allowUserAudio: true }).context.messages;
    const withoutTime = (messages: readonly OcxMessage[]) => messages.map(message => ({ ...message, timestamp: 0 }));
    expect(withoutTime(direct)).toEqual(withoutTime(bridge));
    const parts = direct.at(-1)!.content as unknown[];
    expect(parts[3]).toEqual({ type: "audio", data: WAV_BASE64, format: "wav", text: "[audio: wav]" });
  });
  test("the IR decoder admits only valid user audio, and only when the route allows it", () => {
    const decode = (role: string, part: unknown, allowUserAudio?: boolean) => () =>
      chatConversationToIr({ messages: [{ role: "user", content: "a" }, { role, tool_call_id: "c", content: [part] }] }, "m", { allowUserAudio });
    expect(decode("user", chatAudio(), true)).not.toThrow();
    expect(decode("user", chatAudio("//uQAA==", "mp3"), true)).not.toThrow();
    expect(decode("user", chatAudio())).toThrow("cannot translate audio");
    expect(decode("user", chatAudio(WAV_BASE64, "opus"), true)).toThrow("cannot translate audio");
    expect(decode("user", chatAudio("not base64!"), true)).toThrow("cannot translate audio");
    for (const role of ["assistant", "developer", "tool"]) {
      expect(decode(role, chatAudio(), true)).toThrow("cannot translate audio");
    }
  });
  test("Chat audio stays refused on routes without a native audio input", async () => {
    for (const adapter of ["anthropic", "cursor-acp", "grok-acp", "vibe-acp"]) {
      const config = {
        port: 0,
        defaultProvider: "target",
        providers: { target: { adapter, baseUrl: "https://example.invalid", authMode: "key", apiKey: "test-placeholder", keyOptional: true } },
      } as unknown as OcxConfig;
      const response = await handleChatCompletions(new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "target/some-model", messages: [{ role: "user", content: [chatText("listen"), chatAudio()] }] }),
      }), config, { model: "", provider: "" });
      expect(response.status).toBe(400);
      expect(await response.text()).toContain("OpenCodex cannot translate audio input");
    }
  });
});
describe("combo policy for codex-app-server", () => {
  test("a union combo that selects codex-app-server answers 403 and starts no child", async () => {
    const server = fakeServer();
    setEnv("OPENCODEX_HOME", configDir);
    setEnv("OPENCODEX_CODEX_APP_SERVER_BIN", server.bin);
    // Config validation refuses this combo, so the unvalidated object goes straight to the handler.
    const config = {
      port: 0,
      defaultProvider: "codex-app-server",
      providers: { "codex-app-server": provider },
      combos: { mixed: { capabilityPolicy: "union", targets: [{ provider: "codex-app-server", model: "gpt-5.4" }] } },
    } as unknown as OcxConfig;
    const owner = acquireSpendLedgerOwner(configDir);
    try {
    // The policy itself, as the request pipeline reports it to every surface.
    const policy = codexAppServerPreflightResponse({
      adapterName: "codex-app-server", provider, requestHeaders: new Headers(), forwardHeaders: new Headers(), body: {},
      comboAttempt: true, internalDecisionCall: false, subagentFallback: false, logCtx: { model: "", provider: "" },
    });
    expect(policy?.status).toBe(403);
    expect(await policy!.text()).toContain(CODEX_APP_SERVER_SIWC_ROTATION_BLOCKED);
    for (const content of ["hi", [chatText("look"), chatImage(PNG)]]) {
      const logCtx = { model: "", provider: "" };
      const response = await handleChatCompletions(new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "combo/mixed", messages: [{ role: "user", content }] }),
      }), config, logCtx);
      expect(response.status).toBe(403);
      expect(await response.text()).toContain("permission_error");
    }
    } finally {
      owner.release();
    }
    expect(server.spawned()).toBe(false);
  });
});
describe("codex-app-server model input support", () => {
  const image = { type: "image", imageUrl: PNG };
  const audio = { type: "audio", data: WAV_BASE64, format: "wav", text: "[audio: wav]" };
  test("media the selected model cannot read is refused before the turn is sent", async () => {
    // The CLI would accept these turns and replace the attachment with a text note.
    const refused: Array<[Record<string, string[] | null> | "missing", unknown, string]> = [
      [{ "gpt-5.4": ["text", "image"] }, audio, "does not accept audio"],
      [{ "gpt-5.4": ["text"] }, image, "does not accept image"],
      [{ "another-model": ["text", "image", "audio"] }, audio, "does not accept audio"],
      ["missing", audio, "does not accept audio"],
      // An entry that declares no modalities is still listed, so nothing is assumed for it.
      [{ "gpt-5.4": null }, image, "does not accept image"],
    ];
    for (const [catalog, part, message] of refused) {
      const server = fakeServer(undefined, undefined, catalog);
      expect(expectRefused(await runAdapter(server, request([part]))).message).toContain(message);
      expect(server.turnLines()).toHaveLength(0);
      expect(readdirSync(join(root, "workspaces"))).toEqual([]);
    }
    for (const catalog of [{ "another-model": ["text"] }, "missing"] as const) {
      const events = await runAdapter(fakeServer(undefined, undefined, catalog as "missing"), request([image]));
      expect(events.at(-1)).toMatchObject({ type: "done" });
    }
  }, 25_000);
  test("a model list that cannot be read whole ends the turn before it is sent", async () => {
    for (const catalog of ["malformed", "bad-cursor", "bad-row", "endless"] as const) {
      const server = fakeServer(undefined, undefined, catalog);
      const events = await runAdapter(server, request([image]));
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ type: "error", status: 502, code: "codex_app_server_protocol", retryable: false });
      expect(server.turnLines()).toHaveLength(0);
    }
  });
  test("a model list page counts only when every row and the cursor are usable", () => {
    const row = { id: "gpt-5.4", model: "gpt-5.4" };
    expect(parseModelListPage({ data: [], nextCursor: null })).toEqual({});
    expect(parseModelListPage({ data: [row] })).toEqual({});
    expect(parseModelListPage({ data: [row], nextCursor: "next" })).toEqual({ nextCursor: "next" });
    for (const page of [
      null, {}, { data: {} }, { data: [null] }, { data: [row, {}] }, { data: [{ id: 1, model: 2 }] }, { data: [{ ...row, model: "" }] },
      { data: [], nextCursor: 42 }, { data: [], nextCursor: "" }, { data: [], nextCursor: {} },
    ]) expect(parseModelListPage(page)).toBeUndefined();
  });
  test("a detail the CLI cannot honor is left out so the image is still delivered", () => {
    const detail = (value: string) => (buildCodexUserInput([
      { role: "user", content: [{ ...image, detail: value }], timestamp: 0 } as unknown as OcxMessage,
    ])[0] as { detail?: string }).detail;
    expect(["auto", "high", "original", "low"].map(detail)).toEqual(["auto", "high", "original", undefined] as string[]);
  });
});
describe("codex-app-server input limits", () => {
  const user = (content: unknown): OcxMessage => ({ role: "user", content, timestamp: 0 }) as OcxMessage;
  const image = (imageUrl: string) => ({ type: "image", imageUrl });
  const audio = (data: string, format = "wav") => ({ type: "audio", data, format, text: "[audio]" });
  test("accepts each raster type by its magic bytes and normalizes the declared type", () => {
    const webp = Buffer.from("RIFF0000WEBPVP8 ");
    const gif = Buffer.from("GIF89a pixels");
    expect(buildCodexUserInput([user([
      image(PNG), image(dataUrl("image/jpg", JPEG_BYTES)), image(dataUrl("image/webp", webp)), image(dataUrl("image/gif", gif)),
      audio("//uQAA==", "mp3"),
    ])])).toEqual([
      { type: "image", url: PNG },
      { type: "image", url: JPEG },
      { type: "image", url: dataUrl("image/webp", webp) },
      { type: "image", url: dataUrl("image/gif", gif) },
      { type: "audio", url: "data:audio/mpeg;base64,//uQAA==" },
    ]);
  });
  test("refuses every other part before a child starts, with no payload in the message", async () => {
    const server = fakeServer();
    const svg = Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>");
    const parts: unknown[] = [
      image(dataUrl("image/svg+xml", svg)),
      image(dataUrl("image/png", svg)),
      image(dataUrl("image/png", JPEG_BYTES)),
      image("data:image/png;base64,iVBO*w0KGgo="),
      image("data:image/png,rawpixels"),
      image("https://example.invalid/secret.png"),
      image("http://example.invalid/secret.png"),
      image("file:///private/secret.png"),
      image("/private/secret.png"),
      { type: "image", fileId: "file-secret" },
      { type: "localImage", path: "/private/secret.png" },
      { type: "localAudio", path: "/private/secret.wav" },
      audio("/private/secret.wav"),
      audio(WAV_BASE64, "opus"),
      { type: "video", videoUrl: "data:video/mp4;base64,AAAA" },
      { type: "document", text: "[document: secret.pdf]", mediaType: "application/pdf", data: "JVBERi0=" },
      { type: "skill", name: "secret", path: "/private/secret" },
      { type: "mention", name: "secret", path: "/private/secret" },
    ];
    for (const part of parts) {
      const refusal = expectRefused(await runAdapter(server, request([{ type: "text", text: "look" }, part])));
      expect(refusal.message).not.toContain("secret");
      expect(refusal.message).not.toContain("base64,");
    }
    for (const role of ["developer", "toolResult"]) {
      for (const part of [image(PNG), audio(WAV_BASE64)]) {
        const parsed = request("hi");
        parsed.context.messages.push({ role, content: [part], toolCallId: "c", toolName: "t", isError: false, timestamp: 0 } as unknown as OcxMessage);
        expectRefused(await runAdapter(server, parsed));
      }
    }
    expect(server.spawned()).toBe(false);
  });
  test("reads blocks the parser drops from the original body", () => {
    const responses = (item: unknown) => codexTurnRawMediaRefusal({ input: [item] });
    for (const type of ["localImage", "localAudio", "skill", "mention"]) {
      expect(responses({ role: "user", content: [{ type, path: "/private/secret" }] })).toContain("cannot reference local files");
      expect(responses({ type, path: "/private/secret" })).toContain("cannot reference local files");
    }
    expect(responses({ role: "system", content: [{ type: "input_image", image_url: PNG }] })).toContain("user messages or paired tool results only");
    expect(responses({ role: "user", content: [{ type: "input_image" }] })).toContain("inline base64");
    expect(responses({ type: "agent_message", content: [{ type: "input_image", image_url: PNG }] })).toBeUndefined();
    expect(responses({ role: "user", content: [{ type: "input_text", text: JSON.stringify({ type: "localImage" }) }] })).toBeUndefined();
    expect(codexTurnRawMediaRefusal(undefined)).toBeUndefined();
  });
  test("holds each decoded cap at its exact byte", async () => {
    const png = (size: number) => image(dataUrl("image/png", bytesOf(PNG_MAGIC, size)));
    const wav = (size: number) => audio(bytesOf([...WAV_BYTES], size).toString("base64"));
    const build = (parts: unknown[]) => () => buildCodexUserInput([user(parts)]);
    expect(build([png(MAX_CODEX_IMAGE_BYTES)])).not.toThrow();
    expect(build([png(MAX_CODEX_IMAGE_BYTES + 1)])).toThrow("3 MiB per image");
    expect(build([wav(MAX_CODEX_AUDIO_BYTES)])).not.toThrow();
    expect(build([wav(MAX_CODEX_AUDIO_BYTES + 1)])).toThrow("4 MiB per clip");
    const twoMiB = 2 * 1024 * 1024;
    expect(build([png(MAX_CODEX_IMAGE_BYTES), wav(twoMiB)])).not.toThrow();
    expect(build([png(MAX_CODEX_IMAGE_BYTES), wav(twoMiB + 1)])).toThrow("5 MiB in one turn");
    expect(build(Array.from({ length: 16 }, () => image(PNG)))).not.toThrow();
    expect(build(Array.from({ length: 17 }, () => image(PNG)))).toThrow("at most 16 images");
    const replay = (old: unknown[], latest: unknown) => buildCodexUserInput([user(old), user("x".repeat(200)), user([latest])], 80);
    const label = { type: "text", text: "User:\n", text_elements: [] }, current = wav(3 * 1024 * 1024);
    expect(replay(Array(16).fill(image(PNG)), image(JPEG))).toEqual([label, { type: "image", url: JPEG }]);
    for (const old of [wav(twoMiB + 1), current]) expect(replay([old], current)).toEqual([label, { type: "audio", url: "data:audio/wav;base64," + current.data }]);
    expect(replay([wav(twoMiB)], current).map(item => item.type)).toEqual(["text", "audio", "text", "audio"]);
    const pixel = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=", "base64");
    const note = Buffer.alloc(MAX_CODEX_IMAGE_BYTES, 32);
    note.write("tEXtNote\0", 4);
    note.writeUInt32BE(note.length - 12);
    note.writeUInt32BE(Bun.hash.crc32(note.subarray(4, -4)) >>> 0, note.length - 4);
    const large = dataUrl("image/png", Buffer.concat([pixel.subarray(0, -12), note, pixel.subarray(-12)]));
    const server = fakeServer();
    await withProxy(server, async post => {
      const response = await post("/v1/responses", { model: "codex-app-server/gpt-5.4", stream: false,
        input: [{ role: "user", content: [{ type: "input_image", image_url: large }] }] });
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("ok");
    });
    const fitted = server.turn().input[0]!;
    expect(fitted.type).toBe("image");
    if (fitted.type === "image") expect(mediaBytes(fitted).length).toBeLessThanOrEqual(MAX_CODEX_IMAGE_BYTES);
  });
  test("keeps the current user turn ahead of history when the text budget runs out", () => {
    const old = { role: "user", content: [{ type: "text", text: "old ".repeat(50) }, image(PNG)], timestamp: 0 } as unknown as OcxMessage;
    const current = user([{ type: "text", text: "current question" }, image(JPEG)]);
    const trailing = { role: "toolResult", toolCallId: "c", toolName: "t", content: "result ".repeat(100), isError: false, timestamp: 0 } as unknown as OcxMessage;
    const dropped = user([{ type: "text", text: "x".repeat(100) }, image("file:///invalid")]);
    const withoutTrailing = buildCodexUserInput([old, current], 80);
    expect(buildCodexUserInput([dropped, current], 80)).toEqual(withoutTrailing);
    const raw = parseRequest({ model: "gpt-5.4", input: [
      { type: "message", role: "user", content: [{ type: "input_text", text: "x".repeat(3_000_000) }, { type: "localImage", path: "/private/old" }] },
      { role: "user", content: "current question" },
    ] });
    expect(buildCodexTurnPlan(raw).params.input).toEqual([{ type: "text", text: "User:\ncurrent question", text_elements: [] }]);
    const long = request("now");
    long.context.messages.unshift(user([{ type: "text", text: "skill" + "x".repeat(400_000) }]));
    const plan = buildCodexTurnPlan(long, { ...provider, modelContextWindows: { "gpt-5.4": 1_000_000 } });
    expect(plan.params.input[0]).toMatchObject({ text: expect.stringContaining("skill") });
    const pair = parseRequest({ model: "gpt-5.4", input: [
      { type: "function_call", name: "read", call_id: "old", arguments: JSON.stringify({ file: "x".repeat(500) }) },
      { type: "function_call_output", call_id: "old", output: "orphan" }, { role: "user", content: "now" },
    ] });
    expect(JSON.stringify(buildCodexUserInput(pair.context.messages, 80))).not.toContain("orphan");
    const calls = ["a", "b"].map(call_id => ({ type: "function_call", call_id, name: call_id, arguments: "{}" }));
    const results = calls.map(({ call_id }) => ({ type: "function_call_output", call_id, output: [{ type: "input_image", image_url: PNG }] }));
    const split = parseRequest({ model: "gpt-5.4", input: [
      calls[0], { role: "assistant", content: "commentary" }, calls[1], ...results, { role: "user", content: "now" },
    ] });
    expect(buildCodexTurnPlan(split).params.input.filter(item => item.type === "image")).toEqual(Array(2).fill({ type: "image", url: PNG }));
    expect(buildCodexUserInput(split.context.messages, 80)).toEqual([{ type: "text", text: "User:\nnow", text_elements: [] }]);
    const priority = parseRequest({ model: "gpt-5.4", input: [
      { type: "function_call", name: "read", call_id: "guide", arguments: '{"file":"SKILL.md"}' },
      { type: "function_call_output", call_id: "guide", output: "early playbook" },
      { role: "assistant", content: "middle".repeat(36) }, { role: "user", content: "latest question" },
      { type: "function_call", name: "recent", call_id: "last", arguments: "{}" },
      { type: "function_call_output", call_id: "last", output: "latest result" },
    ] });
    const clipped = JSON.stringify(buildCodexUserInput(priority.context.messages, 340));
    for (const text of ["SKILL.md", "early playbook", "latest question", "recent", "latest result"]) expect(clipped).toContain(text);
    expect(clipped).not.toContain("middle");
    const large = user([{ type: "text", text: "request".repeat(50_000) }]);
    const last = { ...trailing, toolCallId: "last", content: [{ type: "text", text: "last value" }, image(JPEG)] } as OcxMessage;
    const retained = buildCodexUserInput([large, priority.context.messages.at(-2)!, last]);
    expect(retained.at(-1)).toEqual({ type: "image", url: JPEG });
    expect(JSON.stringify(retained)).toContain("last value");
    const batch = [priority.context.messages.at(-2)!, last];
    const tight = Buffer.byteLength(buildCodexUserInput(batch).flatMap(item => item.type === "text" ? [item.text] : []).join("")) + 8;
    expect(() => buildCodexUserInput([current, ...batch], tight)).toThrow("user request");
    expect(withoutTrailing).toEqual([
      { type: "text", text: "User:\ncurrent question", text_elements: [] },
      { type: "image", url: JPEG },
    ]);
    // A long later message is cut to what is left. It does not push out the user's turn.
    const withTrailing = buildCodexUserInput([old, current, trailing], 80);
    expect(withTrailing.slice(0, 2)).toEqual(withoutTrailing);
    const texts = withTrailing.flatMap(item => item.type === "text" ? [item.text] : []);
    expect(texts[1]).toStartWith("\n\nTool:\n[tool result t]\nresult");
    expect(Buffer.byteLength(texts.join(""), "utf8")).toBeLessThanOrEqual(80);
  });
  test("cuts an oversized current message on a character boundary and keeps its media", () => {
    const input = buildCodexUserInput([user([{ type: "text", text: "가".repeat(40) }, image(PNG), { type: "text", text: "tail" }])], 50);
    expect(input).toEqual([
      { type: "text", text: "가".repeat(16), text_elements: [] },
      { type: "image", url: PNG },
    ]);
  });
});
describe("codex-app-server 8 MiB frame guard", () => {
  /** A request whose measured frame with `threadId` is exactly `target` bytes, padded through the output schema. */
  function requestWithFrame(threadId: string, target: number): OcxParsedRequest {
    const build = (padding: number): OcxParsedRequest => request([
      { type: "text", text: "describe" },
      { type: "image", imageUrl: dataUrl("image/png", bytesOf(PNG_MAGIC, 3 * 1024 * 1024)) },
      { type: "audio", data: bytesOf([...WAV_BYTES], 2 * 1024 * 1024).toString("base64"), format: "wav", text: "[audio]" },
    ], { options: { textFormat: { type: "json_schema", schema: { description: "x".repeat(padding) } } } });
    const base = codexTurnFrameBytes({ threadId, ...buildCodexTurnPlan(build(0)).params }, 5);
    return build(target - base);
  }
  const placeholder = "0".repeat(CODEX_THREAD_ID_PLACEHOLDER_BYTES);
  test("pre-spawn: the largest admitted envelope runs and one byte more starts no child", async () => {
    const server = fakeServer();
    expect(MAX_CODEX_PRE_SPAWN_FRAME_BYTES).toBe(8 * 1024 * 1024 - 65_536);
    const refusal = expectRefused(await runAdapter(server, requestWithFrame(placeholder, MAX_CODEX_PRE_SPAWN_FRAME_BYTES + 1)));
    expect(refusal.message).toContain("too large");
    expect(server.spawned()).toBe(false);
    const events = await runAdapter(server, requestWithFrame(placeholder, MAX_CODEX_PRE_SPAWN_FRAME_BYTES));
    expect(events.at(-1)).toMatchObject({ type: "done" });
    expect(server.turnLines()).toHaveLength(1);
  }, 25_000);
  for (const [name, longId] of [
    ["a long thread id", "t".repeat(70_000)],
    ["a thread id that grows when escaped", "\u0001".repeat(12_000)],
  ] as const) {
    test(`post-thread/start: ${name} is measured exactly before the write`, async () => {
      const server = fakeServer(undefined, longId);
      const sends: number[] = [];
      const over = await runAdapter(server, requestWithFrame(longId, MAX_APP_SERVER_FRAME_BYTES + 1), {
        onPhysicalSend: send => { sends.push(send.ordinal); },
      });
      expect(expectRefused(over).message).toContain("too large");
      expect(server.spawned()).toBe(true);
      expect(server.turnLines()).toHaveLength(0);
      expect(sends).toEqual([]);
      expect(readdirSync(join(root, "workspaces"))).toEqual([]);
      const pid = Number(readFileSync(join(root, "spawned"), "utf8"));
      expect(() => process.kill(pid, 0)).toThrow();
      const exact = await runAdapter(server, requestWithFrame(longId, MAX_APP_SERVER_FRAME_BYTES));
      expect(exact.at(-1)).toMatchObject({ type: "done" });
      const [line] = server.turnLines();
      expect(Buffer.byteLength(`${line}\n`, "utf8")).toBe(MAX_APP_SERVER_FRAME_BYTES);
    }, 25_000);
  }
});
describe("codex-app-server turn options and tools", () => {
  test("forwards only options the protocol names", () => {
    const options = (value: OcxParsedRequest["options"]) => {
      const { input: _input, model: _model, ...rest } = buildCodexTurnPlan(request("hi", { options: value })).params;
      return rest;
    };
    const schema = { type: "object" };
    expect(options({ textFormat: { type: "json_schema", schema }, serviceTier: "priority", hideThinkingSummary: true, reasoning: "high" }))
      .toEqual({ effort: "high", outputSchema: schema, serviceTierForTurn: "priority", summary: "none" });
    for (const tier of ["flex", "default", "priority"]) expect(options({ serviceTier: tier })).toEqual({ serviceTierForTurn: tier });
    // The CLI's id for its Fast tier. It ignores the name.
    expect(options({ serviceTier: "fast" })).toEqual({ serviceTierForTurn: "priority" });
    expect(options({ serviceTier: "auto" })).toEqual({});
    expect(options({ hideThinkingSummary: false })).toEqual({});
    expect(options({ textFormat: { type: "json_object" } })).toEqual({});
  });
  test("the shared tier policy forwards a caller tier without advertising a Fast lane", () => {
    const policy = fastPolicyForModel(provider, "gpt-5.4", "codex-app-server");
    for (const tier of ["fast", "flex", "default", "priority"]) {
      expect(tierValueAfterDecision(decideTier(policy, undefined, tier), tier)).toBe(tier);
    }
    expect(tierValueAfterDecision(decideTier(policy, true, undefined), undefined)).toBeUndefined();
    expect(serviceTierSupportForModel(provider, "gpt-5.4", "codex-app-server")).toBe(false);
  });
  test("images reach the adapter without the vision description step", () => {
    const config = { providers: { "codex-app-server": provider } } as unknown as OcxConfig;
    expect(requiresVisionPreprocessing(config, provider, "gpt-5.4", "codex-app-server")).toBe(false);
  });
  test("refuses client tools before a child starts unless tool_choice is none", async () => {
    const server = fakeServer();
    const tool = { name: "lookup", description: "", parameters: { type: "object" } };
    const context = { messages: request("hi").context.messages, tools: [tool] };
    for (const toolChoice of [undefined, "auto", "required", { name: "lookup" }]) {
      const parsed = request("hi", { context, options: toolChoice ? { toolChoice } : {} } as Partial<OcxParsedRequest>);
      expectRefused(await runAdapter(server, parsed), "unsupported_capability");
    }
    // Declarations the parser drops are read from the body.
    for (const body of [
      { tools: [{ type: "file_search" }] },
      { input: [{ type: "additional_tools", tools: [{ type: "file_search" }] }] },
    ]) expectRefused(await runAdapter(server, request("hi", { _rawBody: body })), "unsupported_capability");
    expect(codexTurnDeclaresTools({ tools: [{ type: "file_search" }], tool_choice: "none" })).toBe(false);
    expect(codexTurnDeclaresTools({ functions: [{ name: "f" }] })).toBe(true);
    expect(codexTurnDeclaresTools({ functions: [{ name: "f" }], function_call: "none" })).toBe(false);
    expect(codexTurnDeclaresTools({ tools: [] })).toBe(false);
    expect(() => buildCodexTurnPlan(request("hi", { _rawBody: { tools: [tool] }, _compactionRequest: true }))).not.toThrow();
    // Caller-restricted tools keep the shared declaration refusal, which runs before the adapter.
    const events: AdapterEvent[] = [];
    const restricted = request("hi", { context: { ...context, tools: [{ ...tool, allowedCallers: ["code_execution_20250825"] }] } } as unknown as Partial<OcxParsedRequest>);
    await createRegisteredAdapter(provider).runTurn!(restricted, incoming(), event => { events.push(event); });
    expect(expectRefused(events).message).toContain("allowed_callers");
    expect(server.spawned()).toBe(false);
    const allowed = await runAdapter(server, request("hi", { context, options: { toolChoice: "none" } } as Partial<OcxParsedRequest>));
    expect(allowed.at(-1)).toMatchObject({ type: "done" });
    expect(JSON.stringify(server.turn())).not.toContain("lookup");
  });
});
describe("codex-app-server notifications and server requests", () => {
  test("cancels an MCP elicitation and still declines every approval", () => {
    expect(buildServerRequestDeclineFrame(1, "mcpServer/elicitation/request")).toEqual({ id: 1, result: { action: "cancel" } });
    expect(buildServerRequestDeclineFrame("a", "item/commandExecution/requestApproval")).toEqual({ id: "a", result: { decision: "decline" } });
    expect(buildServerRequestDeclineFrame(2, "execCommandApproval")).toEqual({ id: 2, result: { decision: "abort" } });
    expect(buildServerRequestDeclineFrame(3, "applyPatchApproval")).toEqual({ id: 3, result: { decision: "abort" } });
    expect(buildServerRequestDeclineFrame(4, "item/tool/requestUserInput")).toEqual({ id: 4, result: { answers: {} } });
  });

  const turnWith = (notifications: string) => `
    send({ id: msg.id, result: { turn: { id: "trn_1", status: "inProgress", error: null, items: [] } } });
    const completed = (item, turnId = "trn_1") => send({ method: "item/completed", params: { threadId, turnId, completedAtMs: 1, item } });
    const delta = (itemId, text) => send({ method: "item/agentMessage/delta", params: { threadId, turnId: "trn_1", itemId, delta: text } });
    ${notifications}
    send({ method: "turn/completed", params: { threadId, turn: { id: "trn_1", status: "completed", error: null, items: [] } } });`;
  test("uses a completed message only when its text never streamed", async () => {
    const silent = await runAdapter(fakeServer(turnWith(`
      completed({ type: "userMessage", id: "u1", content: [] });
      completed({ type: "agentMessage", id: "c1", text: "working on it", phase: "commentary" });
      completed({ type: "agentMessage", id: "x1", text: "another turn", phase: null }, "trn_other");
      completed({ type: "agentMessage", id: "a1", text: "full answer", phase: "final_answer" });`)), request("hi"));
    expect(silent).toEqual([{ type: "text_delta", text: "full answer" }, { type: "done" }]);

    const streamed = await runAdapter(fakeServer(turnWith(`
      delta("a1", "full ");
      delta("a1", "answer");
      completed({ type: "agentMessage", id: "a1", text: "full answer", phase: null });
      completed({ type: "agentMessage", text: "full answer", phase: null });`)), request("hi"));
    expect(streamed).toEqual([{ type: "text_delta", text: "full " }, { type: "text_delta", text: "answer" }, { type: "done" }]);
  });
});

describe("codex-app-server rejects native input it does not know", () => {
  const withImage = () => request([{ type: "text", text: "look" }, { type: "image", imageUrl: PNG }]);
  const withOptions = () => request("hi", { options: { hideThinkingSummary: true } });
  test("an invalid-request rejection is a 400 and the turn is never resent", async () => {
    for (const code of [-32602, -32600]) {
      const server = fakeServer(`send({ id: msg.id, error: { code: ${code}, message: "unknown variant secret-detail" } });`);
      const media = expectRefused(await runAdapter(server, withImage()));
      expect(media.message).toContain(`JSON-RPC ${code}`);
      expect(media.message).not.toContain("secret-detail");
      const options = expectRefused(await runAdapter(server, withOptions()), "unsupported_capability");
      expect(options.message).toContain(`JSON-RPC ${code}`);
      // One line per run: nothing was retried with the input or options removed.
      const lines = server.turnLines().map(line => JSON.parse(line).params);
      expect(lines).toHaveLength(2);
      expect(lines[0].input[1]).toEqual({ type: "image", url: PNG });
      expect(lines[1].summary).toBe("none");

      const plain = await runAdapter(server, request("hi"));
      expect(plain).toHaveLength(1);
      expect(plain[0]).toMatchObject({ status: 502, code: "codex_app_server_protocol", retryable: false });
      rmSync(join(root, "turns.jsonl"));
    }
  }, 25_000);
  test("a rejected effort is a 400 like any other option", async () => {
    const server = fakeServer('send({ id: msg.id, error: { code: -32602, message: "x" } });');
    expectRefused(await runAdapter(server, request("hi", { options: { reasoning: "high" } })), "unsupported_capability");
  });
  test("output that arrives before the turn/start result waits for it", async () => {
    const early = 'send({ method: "item/agentMessage/delta", params: { threadId, turnId: "trn_1", itemId: "i1", delta: "early" } });';
    // Rejected: the early text belongs to no accepted turn, so only the refusal is reported.
    const rejected = fakeServer(`${early} send({ id: msg.id, error: { code: -32602, message: "x" } });`);
    expectRefused(await runAdapter(rejected, withImage()));

    const accepted = fakeServer(`${early}
      send({ id: msg.id, result: { turn: { id: "trn_1", status: "inProgress", error: null, items: [] } } });
      send({ method: "turn/completed", params: { threadId, turn: { id: "trn_1", status: "completed", error: null, items: [] } } });`);
    expect(await runAdapter(accepted, withImage())).toEqual([{ type: "text_delta", text: "early" }, { type: "done" }]);

    // A turn that ends before its result is read was accepted, whatever its status.
    for (const [status, last] of [["completed", "done"], ["failed", "error"], ["interrupted", "error"]] as const) {
      const endedFirst = fakeServer(`${early}
        send({ method: "turn/completed", params: { threadId, turn: { id: "trn_1", status: "${status}", error: null, items: [] } } });`);
      const events = await runAdapter(endedFirst, withImage());
      expect(events.map(event => event.type)).toEqual(["text_delta", last]);
      expect(events[0]).toEqual({ type: "text_delta", text: "early" });
    }
  });
  test("an abort while held output is released stops the rest", async () => {
    // Held output is released by the turn/start result, or by a turn that ends before it.
    for (const release of [
      'send({ id: msg.id, result: { turn: { id: "trn_1", status: "inProgress", error: null, items: [] } } });',
      ...["completed", "failed"].map(status =>
        `send({ method: "turn/completed", params: { threadId, turn: { id: "trn_1", status: "${status}", error: null, items: [] } } });`),
    ]) {
      const server = fakeServer(`
        for (const delta of ["one", "two"]) send({ method: "item/agentMessage/delta", params: { threadId, turnId: "trn_1", itemId: "i1", delta } });
        ${release}`);
      const controller = new AbortController();
      const events = await runAdapter(server, withImage(), { abortSignal: controller.signal }, event => {
        if (event.type === "text_delta") controller.abort();
      });
      expect(events).toEqual([{ type: "text_delta", text: "one" }]);
      expect(readdirSync(join(root, "workspaces"))).toEqual([]);
      expect(() => process.kill(Number(readFileSync(join(root, "spawned"), "utf8")), 0)).toThrow();
    }
  });
  test("held output is bounded by count and by size", async () => {
    const accept = 'send({ id: msg.id, result: { turn: { id: "trn_1", status: "inProgress", error: null, items: [] } } });'
      + 'send({ method: "turn/completed", params: { threadId, turn: { id: "trn_1", status: "completed", error: null, items: [] } } });';
    const burst = (count: number, size: number) => fakeServer(`
      for (let i = 0; i < ${count}; i++) send({ method: "item/agentMessage/delta", params: { threadId, turnId: "trn_1", itemId: "i1", delta: "x".repeat(${size}) } });
      ${accept}`);
    for (const [count, size] of [[MAX_HELD_OUTPUT_EVENTS, 1], [1, MAX_HELD_OUTPUT_CODE_UNITS]] as const) {
      const events = await runAdapter(burst(count, size), request("hi"));
      expect(events).toHaveLength(count + 1);
      expect(events.at(-1)).toEqual({ type: "done" });
    }
    for (const [count, size] of [[MAX_HELD_OUTPUT_EVENTS + 1, 1], [1, MAX_HELD_OUTPUT_CODE_UNITS + 1]] as const) {
      const events = await runAdapter(burst(count, size), request("hi"));
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ type: "error", status: 502, code: "codex_app_server_protocol", retryable: false });
    }
  });
  test("a child that exits before the turn is sent also names the exit", async () => {
    const server = fakeServer();
    writeFileSync(server.script, readFileSync(server.script, "utf8").replace("const msg = JSON.parse(line);", "process.exit(4);"), { mode: 0o755 });
    const events = await runAdapter(server, request("hi"));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "error", status: 502, code: "codex_app_server_protocol", retryable: false });
    expect((events[0] as { message: string }).message).toContain("exited (code=4");
  });
  test("a child that exits before any output is a non-retryable 502 naming the exit", async () => {
    const server = fakeServer("process.stderr.write('secret stderr'); process.exit(3);");
    for (const parsed of [withImage(), withOptions(), request("hi")]) {
      const events = await runAdapter(server, parsed);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ type: "error", status: 502, code: "codex_app_server_protocol", retryable: false });
      const { message } = events[0] as { message: string };
      expect(message).toContain("Codex App Server exited (code=3");
      expect(message).not.toContain("secret stderr");
    }
    expect(server.turnLines()).toHaveLength(3);
  });
});
