import { describe, expect, test } from "bun:test";
import type { ProviderAdapter } from "../../src/adapters/base";
import { chatUserAudioAdapter, withInputMediaGuard } from "../../src/adapters/input-media-guard";
import { createRegisteredAdapter } from "../../src/adapters/registry";
import { registerAntigravityDiscoveredWireModels } from "../../src/providers/antigravity-models";
import { parseRequest } from "../../src/responses/parser";
import { untranslatedResponsesInputMedia } from "../../src/responses/input-media";
import type { AdapterEvent, OcxParsedRequest, OcxProviderConfig } from "../../src/types";
import { createTestTranslatorBudget, withTestTranslatorBudget } from "../helpers/translator-budget";

const AUDIO = { type: "input_audio", audio_url: "data:audio/wav;base64,YWJj" };
// A reference this route cannot dereference: there are no bytes to carry anywhere.
const FILE = { type: "input_file", filename: "private.pdf", file_id: "file-private" };
// The same attachment with its bytes. User content has a carrier for it (#5212); no other
// position does, because every other converter reduces its content to text.
const INLINE_FILE = { type: "input_file", filename: "private.pdf", file_data: "data:application/pdf;base64,JVBERi0=" };

function request(content: unknown[]): OcxParsedRequest {
  return parseRequest({ model: "test-model", input: [{ type: "message", role: "user", content }] });
}

function fakeAdapter(wire: "openai-chat" | "cursor" = "openai-chat") {
  const seen = { builds: 0, runs: 0, terminals: 0 };
  const adapter: ProviderAdapter = {
    name: "stub",
    buildRequest() {
      seen.builds++;
      return { url: "https://example.invalid", method: "POST", headers: {}, body: "{}" };
    },
    async *parseStream() { yield { type: "done", endTurn: true }; },
    async runTurn(_parsed, _incoming, emit) { seen.runs++; emit({ type: "done", endTurn: true }); },
    localTerminal() { seen.terminals++; return { reason: "already answered" }; },
  };
  return { adapter: withInputMediaGuard(adapter, wire), seen };
}

describe("typed input media inspection", () => {
  test("recognizes user audio and inline file without inspecting payload strings", () => {
    expect(untranslatedResponsesInputMedia(request([AUDIO])._rawBody)).toBe("audio");
    expect(untranslatedResponsesInputMedia(request([FILE])._rawBody)).toBe("file");
  });

  test("recognizes tool and custom-tool attachments", () => {
    for (const type of ["function_call_output", "custom_tool_call_output"]) {
      expect(untranslatedResponsesInputMedia({ input: [{ type, call_id: "call1", output: [AUDIO] }] })).toBe("audio");
      expect(untranslatedResponsesInputMedia({ input: [{ type, call_id: "call1", output: [FILE] }] })).toBe("file");
      // Bytes do not help here: the tool-output converter flattens its content to text.
      expect(untranslatedResponsesInputMedia({ input: [{ type, call_id: "call1", output: [INLINE_FILE] }] })).toBe("file");
    }
  });

  test("an inline document is permitted only where a converter carries it", () => {
    expect(untranslatedResponsesInputMedia(request([INLINE_FILE])._rawBody)).toBeUndefined();
    for (const role of ["developer", "user"]) {
      expect(untranslatedResponsesInputMedia({ input: [{ type: "message", role, content: [INLINE_FILE] }] }))
        .toBeUndefined();
    }
    for (const role of ["system", "assistant"]) {
      expect(untranslatedResponsesInputMedia({ input: [{ type: "message", role, content: [INLINE_FILE] }] }))
        .toBe("file");
    }
  });

  test("a document still has to reach a wire that can hold its bytes", () => {
    const incoming = { headers: new Headers(), translatorBudget: createTestTranslatorBudget() };
    const carrier = fakeAdapter("openai-chat");
    carrier.adapter.buildRequest(request([INLINE_FILE]), incoming);
    expect(carrier.seen.builds).toBe(1);

    // Cursor rebuilds user content as text, so admitting the bytes there would put the request
    // upstream with only the marker and return a normal completion.
    const nonCarrier = fakeAdapter("cursor");
    let failure: unknown;
    try { nonCarrier.adapter.buildRequest(request([INLINE_FILE]), incoming); } catch (error) { failure = error; }
    expect((failure as Error).message).toContain("OpenCodex cannot translate document input");
    expect((failure as Error).message).not.toContain("private.pdf");
    expect(nonCarrier.seen.builds).toBe(0);
  });

  test("a base64 look-alike parameter is not an inline payload", () => {
    for (const fileData of ["data:text/plain;notbase64,abc", "data:text/plain;x=base64,abc", "data:text/plain,abc"]) {
      expect(untranslatedResponsesInputMedia(request([{ type: "input_file", file_data: fileData }])._rawBody))
        .toBe("file");
    }
  });

  test("recognizes file-id-only images but keeps actual image URLs", () => {
    expect(untranslatedResponsesInputMedia({ input: [{ role: "user", content: [{ type: "input_image", file_id: "file-1" }] }] })).toBe("file");
    expect(untranslatedResponsesInputMedia({ input: [{ role: "user", content: [{ type: "input_image", file_id: "file-1", image_url: "https://example.invalid/image.png" }] }] })).toBeUndefined();
  });

  test("does not parse text, tool arguments or schema properties as attachments", () => {
    expect(untranslatedResponsesInputMedia({
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: JSON.stringify(AUDIO) }] },
        { type: "function_call", name: "f", call_id: "c", arguments: JSON.stringify(FILE) },
        { type: "function_call_output", call_id: "c", output: JSON.stringify(AUDIO) },
      ],
      tools: [{ type: "function", name: "f", parameters: { type: "object", properties: { audio: AUDIO } } }],
    })).toBeUndefined();
  });

  test("supported inline audio is admitted only in Chat user or tool-result content", () => {
    expect(untranslatedResponsesInputMedia(request([AUDIO])._rawBody, { allowUserAudio: true, allowToolOutputAudio: true })).toBeUndefined();
    for (const type of ["function_call_output", "custom_tool_call_output"]) {
      expect(untranslatedResponsesInputMedia(
        { input: [{ type, call_id: "call1", output: [AUDIO] }] },
        { allowUserAudio: true, allowToolOutputAudio: true },
      )).toBeUndefined();
    }

    expect(untranslatedResponsesInputMedia({ input: [AUDIO] }, { allowUserAudio: true, allowToolOutputAudio: true })).toBe("audio");
    expect(untranslatedResponsesInputMedia(
      { input: [{ role: "user", content: [{ type: "input_audio", audio_url: "https://example.test/a.wav" }] }] },
      { allowUserAudio: true, allowToolOutputAudio: true },
    )).toBe("audio");
    expect(untranslatedResponsesInputMedia(
      { input: [{ role: "user", content: [{ type: "input_audio", audio_url: "data:audio/opus;base64,AAAA" }] }] },
      { allowUserAudio: true, allowToolOutputAudio: true },
    )).toBe("audio");

    // The Chat-shaped `audio` spelling has no parser path, and developer audio cannot keep
    // its role on the Chat wire. Both must stay refused rather than pass and disappear.
    expect(untranslatedResponsesInputMedia(
      { input: [{ role: "user", content: [{ type: "audio", audio_url: "data:audio/wav;base64,YWJj" }] }] },
      { allowUserAudio: true, allowToolOutputAudio: true },
    )).toBe("audio");
    expect(untranslatedResponsesInputMedia(
      { input: [{ type: "function_call_output", call_id: "call1", output: [{ type: "audio", audio_url: "data:audio/wav;base64,YWJj" }] }] },
      { allowUserAudio: true, allowToolOutputAudio: true },
    )).toBe("audio");
    expect(untranslatedResponsesInputMedia(
      { input: [{ type: "message", role: "developer", content: [AUDIO] }] },
      { allowUserAudio: true, allowToolOutputAudio: true },
    )).toBe("audio");
    expect(untranslatedResponsesInputMedia(
      { input: [{ type: "message", role: "developer", content: [INLINE_FILE] }] },
      { allowUserAudio: true, allowToolOutputAudio: true },
    )).toBeUndefined();
  });
});

describe("audio admission by position", () => {
  test("user audio and tool-output audio are allowed separately", () => {
    const user = request([AUDIO])._rawBody;
    const tool = { input: [{ type: "function_call_output", call_id: "call1", output: [AUDIO] }] };
    expect(untranslatedResponsesInputMedia(user, { allowUserAudio: true })).toBeUndefined();
    expect(untranslatedResponsesInputMedia(tool, { allowUserAudio: true })).toBe("audio");
    expect(untranslatedResponsesInputMedia(tool, { allowToolOutputAudio: true })).toBeUndefined();
    expect(untranslatedResponsesInputMedia(user, { allowToolOutputAudio: true })).toBe("audio");
  });
});

describe("final translated-adapter boundary", () => {
  test("Anthropic states tool-result audio instead of locking the conversation", async () => {
    const provider = {
      adapter: "anthropic", baseUrl: "https://example.invalid", apiKey: "test-key",
    } as OcxProviderConfig;
    const incoming = { headers: new Headers(), translatorBudget: createTestTranslatorBudget() };
    const replay = (output: unknown[]) => parseRequest({
      model: "claude-test",
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "listen" }] },
        { type: "custom_tool_call", call_id: "call1", name: "exec", input: "play()" },
        { type: "custom_tool_call_output", call_id: "call1", output },
        { type: "message", role: "user", content: [{ type: "input_text", text: "continue" }] },
      ],
    });
    const built = await createRegisteredAdapter(provider)
      .buildRequest(replay([{ type: "input_text", text: "clip" }, AUDIO]), incoming);
    const body = String(built.body);
    expect(body).toContain("[audio: wav] (not delivered: this model cannot receive audio)");
    expect(body).toContain("continue");
    expect(body).not.toContain("YWJj");

    // A clip in a format with no inline carrier must not lock the conversation either.
    const opus = await createRegisteredAdapter(provider)
      .buildRequest(replay([{ type: "input_audio", audio_url: "data:audio/opus;base64,YWJj" }]), incoming);
    expect(String(opus.body)).toContain('"[audio]"');
    expect(String(opus.body)).not.toContain("YWJj");

    // A result without its tool call takes the orphan path, which must not serialize the bytes.
    const orphan = await createRegisteredAdapter(provider).buildRequest(parseRequest({
      model: "claude-test",
      input: [
        { type: "function_call_output", call_id: "lost", output: [{ type: "input_text", text: "clip" }, AUDIO] },
        { type: "message", role: "user", content: [{ type: "input_text", text: "continue" }] },
      ],
    }), incoming);
    expect(String(orphan.body)).toContain("not delivered: this model cannot receive audio");
    expect(String(orphan.body)).not.toContain("YWJj");

    // Audio the user attaches directly, and files in tool output, are still refused.
    for (const refused of [request([AUDIO]), replay([FILE])]) {
      expect(() => createRegisteredAdapter(provider).buildRequest(refused, incoming)).toThrow("OpenCodex cannot translate");
    }
  });

  test("build refuses before the adapter can serialize or send; errors contain no payload", () => {
    const { adapter, seen } = fakeAdapter("cursor");
    const incoming = { headers: new Headers(), translatorBudget: createTestTranslatorBudget() };
    for (const part of [AUDIO, FILE]) {
      let failure: unknown;
      try { adapter.buildRequest(request([part]), incoming); } catch (error) { failure = error; }
      expect(failure).toBeInstanceOf(Error);
      const message = (failure as Error).message;
      expect(message).toContain("OpenCodex cannot translate");
      expect(message).not.toContain("private.pdf");
      expect(message).not.toContain("base64");
      expect(message).not.toContain("YWJj");
    }
    expect(seen.builds).toBe(0);
  });

  test("runTurn emits one terminal nonretryable 400 without invoking the transport", async () => {
    const { adapter, seen } = fakeAdapter("cursor");
    const events: AdapterEvent[] = [];
    await adapter.runTurn!(request([AUDIO]), {
      headers: new Headers(), translatorBudget: createTestTranslatorBudget(),
    }, event => { events.push(event); });
    expect(seen.runs).toBe(0);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "error", status: 400, code: "unsupported_input_modality", errorType: "invalid_request_error", retryable: false });
  });

  test("local completion cannot hide a rejected attachment", () => {
    const { adapter, seen } = fakeAdapter();
    expect(adapter.localTerminal!(request([FILE]))).toBeUndefined();
    expect(seen.terminals).toBe(0);
    expect(adapter.localTerminal!(request([{ type: "input_text", text: "answered" }]))).toEqual({ reason: "already answered" });
    expect(seen.terminals).toBe(1);
  });

  test("ordinary text still reaches build and runTurn", async () => {
    const { adapter, seen } = fakeAdapter();
    const parsed = request([{ type: "input_text", text: "hello" }]);
    const incoming = { headers: new Headers(), translatorBudget: createTestTranslatorBudget() };
    adapter.buildRequest(parsed, incoming);
    const events: AdapterEvent[] = [];
    await adapter.runTurn!(parsed, incoming, event => { events.push(event); });
    expect(seen).toMatchObject({ builds: 1, runs: 1 });
    expect(events[0]).toMatchObject({ type: "done" });
  });
});

describe("runtime registry and native passthrough exceptions", () => {
  test("registry construction carries supported audio on Chat and refuses it elsewhere", async () => {
    for (const adapter of ["anthropic", "kiro", "cursor", "devin", "codebuddy", "qoder"]) {
      const provider: OcxProviderConfig = {
        adapter, baseUrl: "https://example.invalid/v1", authMode: "key", apiKey: "test-placeholder",
      };
      const runtime = withTestTranslatorBudget(createRegisteredAdapter(provider));
      await expect(Promise.resolve().then(() => runtime.buildRequest(request([AUDIO])))).rejects.toThrow("OpenCodex cannot translate audio");
    }

    const chat = withTestTranslatorBudget(createRegisteredAdapter({
      adapter: "openai-chat", baseUrl: "https://example.invalid/v1", authMode: "key", apiKey: "test-placeholder",
    }));
    const built = await chat.buildRequest(request([AUDIO]));
    expect(built.body).toContain("input_audio");
    expect(built.body).toContain("YWJj");
    // The Chat ingress admits audio for exactly the adapters whose boundary above carries it.
    const ingress = (adapter: string, mayChange = false) => chatUserAudioAdapter(
      { provider: { adapter, baseUrl: "https://example.invalid/v1" }, modelId: "m" }, mayChange);
    expect(ingress("openai-chat")).toBe("openai-chat");
    expect(ingress("agy-acp")).toBe("agy-acp");
    expect([ingress("openai-chat", true), ingress("agy-acp", true), ingress("anthropic")]).toEqual([undefined, undefined, undefined]);

    const google = (extra: Partial<OcxProviderConfig> = {}) => withTestTranslatorBudget(createRegisteredAdapter({
      adapter: "google", baseUrl: "https://example.invalid", authMode: "key", apiKey: "test-placeholder", ...extra,
    }));
    const gemini = JSON.parse(String((await google().buildRequest(request([AUDIO]))).body));
    expect(gemini.contents[0].parts).toEqual([{ inline_data: { mime_type: "audio/wav", data: "YWJj" } }]);
    // An Anthropic message has no audio block, so Claude on Antigravity keeps refusing.
    const baseUrl = "https://antigravity-audio.example.invalid";
    registerAntigravityDiscoveredWireModels(baseUrl, [{ id: "opus-review", wireModelId: "claude-opus-review" }]);
    const antigravity = google({ googleMode: "cloud-code-assist", project: "test-project", baseUrl });
    for (const modelId of ["claude-opus-5-5", "opus-review"]) {
      const claude = { ...request([AUDIO]), modelId };
      await expect(Promise.resolve().then(() => antigravity.buildRequest(claude))).rejects.toThrow("OpenCodex cannot translate audio");
    }
  });

  test("Responses and both Azure aliases preserve raw media after a rejected translated attempt", async () => {
    for (const adapter of ["openai-responses", "azure", "azure-openai"]) {
      const parsed = request([FILE]);
      const original = structuredClone(parsed._rawBody);
      const rejected = withTestTranslatorBudget(createRegisteredAdapter({
        adapter: "openai-chat", baseUrl: "https://example.invalid/v1", apiKey: "test-placeholder", authMode: "key",
      }));
      await expect(Promise.resolve().then(() => rejected.buildRequest(parsed))).rejects.toThrow("cannot translate file");
      const runtime = withTestTranslatorBudget(createRegisteredAdapter({
        adapter, baseUrl: "https://example.invalid/v1", apiKey: "test-placeholder", authMode: "key",
      }));
      const wire = JSON.parse((await runtime.buildRequest(parsed)).body);
      expect(wire.input[0].content).toEqual([FILE]);
      expect(parsed._rawBody).toEqual(original);
    }
  });
});
