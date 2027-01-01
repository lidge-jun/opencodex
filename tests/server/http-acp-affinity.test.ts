import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearKeptSessionsForTests, createAgyAcpAdapter } from "../../src/adapters/agy-acp/adapter";
import { createTurnWorkspace, type AgyAcpChild } from "../../src/adapters/agy-acp/process";
import { ADAPTER_REGISTRY } from "../../src/adapters/registry";
import { saveConfig } from "../../src/config";
import { DEFAULT_SUBAGENT_MODELS, SUBAGENT_MODELS_VERSION } from "../../src/config/subagent-models";
import { startServer } from "../../src/server";
import { OPENAI_PROVIDER_TIER_VERSION, type OcxParsedRequest } from "../../src/types";
import { FakeChild, script, type Frame } from "../fixtures/agy-acp/harness";
import { useAgyDefaultHome } from "../helpers/agy-default-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";

useAgyDefaultHome();

const MODEL = "gemini-3.8-flash";
const previousHome = process.env.OPENCODEX_HOME;
let home: string;
let server: ReturnType<typeof startServer>;
const observed: OcxParsedRequest[] = [];
const create = ADAPTER_REGISTRY["agy-acp"].create;
let factory: { mockRestore(): void } | undefined;

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "ocx-http-acp-affinity-"));
  process.env.OPENCODEX_HOME = home;
  saveConfig({
    port: 0, hostname: "127.0.0.1", defaultProvider: "acp", clientIntegrations: { codex: false },
    openaiProviderTierVersion: OPENAI_PROVIDER_TIER_VERSION,
    subagentModelsVersion: SUBAGENT_MODELS_VERSION, subagentModels: [...DEFAULT_SUBAGENT_MODELS],
    providers: { acp: { adapter: "agy-acp", baseUrl: "https://antigravity.google/docs/cli/acp", models: [MODEL], liveModels: false } },
    apiKeys: ["first", "second"].map(name => ({ id: name, name, key: `ocx_data_${name}secret`, createdAt: "2026-07-31T00:00:00.000Z" })),
  });
  server = startServer(0);
});
afterEach(() => {
  factory?.mockRestore();
  observed.length = 0;
  clearKeptSessionsForTests();
});
afterAll(async () => {
  await server.stop(true);
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  await removeTreeWithRetry(home);
});

function post(path: string, body: Record<string, unknown>, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(new URL(path, server.url), {
    method: "POST", headers: { "content-type": "application/json", authorization: "Bearer opencodex-loopback", ...headers },
    body: JSON.stringify({ model: `acp/${MODEL}`, stream: false, ...body }),
  });
}

const CHAT = { messages: [{ role: "user", content: "hi" }] };

async function ownerKey(headers: Record<string, string>, path = "/v1/chat/completions", body: Record<string, unknown> = CHAT): Promise<string | undefined> {
  factory = spyOn(ADAPTER_REGISTRY["agy-acp"], "create").mockImplementation((provider, context) => ({
    ...create(provider, context),
    async runTurn(parsed, _incoming, emit) {
      observed.push(parsed);
      emit({ type: "text_delta", text: "ok" });
      emit({ type: "done" });
    },
  }));
  const before = observed.length;
  const response = await post(path, body, headers);
  await response.text();
  factory.mockRestore();
  expect(response.status).toBe(200);
  expect(observed.length).toBe(before + 1);
  return observed.at(-1)!._acpResumeOwner?.key;
}

test("a keyless local client keeps one ACP owner per session it names", async () => {
  const session = await ownerKey({ session_id: "tab-1" });
  expect(session).toMatch(/^[a-f0-9]{64}$/);
  for (const name of ["session-id", "x-session-id", "x-session-affinity", "x-conversation-id"]) {
    expect(await ownerKey({ [name]: "tab-1" })).toBe(session);
  }
  expect(await ownerKey({}, "/v1/chat/completions", { ...CHAT, prompt_cache_key: "tab-1" })).toBe(session);
  expect(await ownerKey({ session_id: "tab-1" }, "/v1/responses", { input: "hi" })).toBe(session);
  expect(await ownerKey({ "x-session-affinity": "tab-1" }, "/v1/responses", { input: "hi", prompt_cache_key: "my-app" })).toBe(session);
  // A routing-profile retry copies headers that already hold the promoted prompt_cache_key.
  expect(await ownerKey({ "x-session-affinity": "tab-1", session_id: "my-app" }, "/v1/responses", { input: "hi", prompt_cache_key: "my-app" })).toBe(session);
  expect(await ownerKey({ session_id: "tab-1" }, "/v1/responses", { input: "hi", prompt_cache_key: "tab-1" })).toBe(session);
  expect(await ownerKey({ "session-id": "tab-1", "x-session-affinity": "tab-2" }, "/v1/responses", { input: "hi", prompt_cache_key: "tab-1" })).toBe(session);
  expect(await ownerKey({ session_id: "tab-2" })).not.toBe(session);
  const thread = await ownerKey({ "thread-id": "thread-1", session_id: "tab-1" });
  expect(thread).toBeDefined();
  expect(thread).not.toBe(session);
  expect(await ownerKey({ "thread-id": "thread-1", session_id: "tab-2" })).toBe(thread);
});

test("a request that names no conversation of its own stays without an ACP owner", async () => {
  expect(await ownerKey({})).toBeUndefined();
  expect(await ownerKey({ session_id: "root", "x-codex-parent-thread-id": "root" })).toBeUndefined();
  expect(await ownerKey({ session_id: "shared-by-subagents" }, "/v1/messages", { ...CHAT, max_tokens: 64 })).toBeUndefined();
});

test("the same session name never crosses an API key, keyless or forwarded caller", async () => {
  const session = { session_id: "tab-1" };
  const keys = [
    await ownerKey(session),
    await ownerKey({ ...session, authorization: "Bearer ocx_data_firstsecret" }),
    await ownerKey({ ...session, authorization: "Bearer ocx_data_secondsecret" }),
  ];
  expect(keys.every(Boolean)).toBe(true);
  expect(new Set(keys).size).toBe(3);
  for (const relay of [{ "x-forwarded-for": "203.0.113.7" }, { "cf-connecting-ip": "203.0.113.7" }, { via: "1.1 relay" }]) {
    expect(await ownerKey({ ...session, ...relay } as Record<string, string>)).toBeUndefined();
  }
});

test("a second Chat turn of a named session continues the live ACP child", async () => {
  let spawns = 0;
  const sent: Frame[] = [];
  const spawn = () => {
    spawns++;
    const child = new FakeChild();
    script(undefined, { resume: true })(child, sent);
    return child as unknown as AgyAcpChild;
  };
  factory = spyOn(ADAPTER_REGISTRY["agy-acp"], "create").mockImplementation(provider => createAgyAcpAdapter(provider, {
    resolveBinary: () => process.execPath, probeVersion: async () => ({ ok: true, version: "1.5.3" }),
    createWorkspace: () => createTurnWorkspace(home), reap: async () => {}, spawn,
  }));
  const turn = async (messages: unknown[], session: string) => {
    const response = await post("/v1/chat/completions", { messages }, { session_id: session });
    expect(response.status).toBe(200);
    return (await response.json() as { choices: Array<{ message: { content: string } }> }).choices[0]!.message.content;
  };
  const user = { role: "user", content: "FIRST-QUESTION" };
  const reply = await turn([user], "tab-1");
  const history = [user, { role: "assistant", content: reply }, { role: "user", content: "SECOND-QUESTION" }];
  await turn(history, "tab-1");
  expect(spawns).toBe(1);
  const prompts = sent.filter(frame => frame.method === "session/prompt").map(frame => JSON.stringify(frame.params.prompt));
  expect(prompts[1]).toContain("SECOND-QUESTION");
  expect(prompts[1]).not.toContain("FIRST-QUESTION");
  await turn(history, "tab-2");
  expect(spawns).toBe(2);
});
