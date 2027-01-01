import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { sniffImageDimensions } from "../../src/adapters/anthropic-image-guard";
import { buildConversationInput, mapStreamMessageToEvents, type StreamParseState } from "../../src/adapters/coding-agent/protocol";
import { runCodingAgentTurn } from "../../src/adapters/coding-agent/turn";
import type { AdapterEvent, OcxContentPart, OcxMessage, OcxParsedRequest } from "../../src/types";
import { blackPngDataUrl } from "../helpers/claude-cli-test-png";
import { createTestTranslatorBudget } from "../helpers/translator-budget";

type Block = { type: string; text?: string; source?: { media_type: string; data: string } };

const user = (content: string | OcxContentPart[]): OcxMessage => ({ role: "user", content, timestamp: 0 });
const call = (...ids: string[]): OcxMessage => ({
  role: "assistant", timestamp: 0,
  content: ids.map(id => ({ type: "toolCall" as const, id, name: "view", arguments: {} })),
});
const result = (toolCallId: string, content: string | OcxContentPart[]): OcxMessage => ({
  role: "toolResult", toolCallId, toolName: "view", isError: false, content, timestamp: 0,
});
const image = (data: string): OcxContentPart => ({ type: "image", imageUrl: `data:image/png;base64,${data}` });
const request = (messages: OcxMessage[]): OcxParsedRequest => ({
  modelId: "m", stream: true, options: {}, context: { messages },
} as OcxParsedRequest);
const blocks = (messages: OcxMessage[], maxHistoryChars?: number): Block[] =>
  JSON.parse(buildConversationInput(request(messages), { maxHistoryChars })[0]!).message.content;
const imageData = (content: Block[]) => content.filter(block => block.type === "image").map(block => block.source!.data);

describe("coding-agent conversation input and stream hardening", () => {
  let clock: ReturnType<typeof spyOn<Performance, "now">> | undefined;
  afterEach(() => { clock?.mockRestore(); });

  test("preserves distinct audio, video, and document placeholders and compacts whole turns with tool pairs", () => {
    const media: OcxContentPart[] = [
      { type: "audio", data: "QUFB", format: "wav", text: "[audio: wav]" },
      { type: "video", videoUrl: "https://example.test/clip" },
      { type: "document", data: "QUFB", mediaType: "application/pdf", text: "[document: spec.pdf]" },
    ];
    for (const messages of [
      [user(media)],
      [user("earlier"), user(media)],
      [call("c"), result("c", media)],
      [user(media), user("next")],
      [call("c"), result("c", media), user("next")],
    ]) {
      const text = blocks(messages).map(block => block.text).join("\n");
      expect(text.match(/\[(?:audio|video|image|document)[^\]]*\]/g)).toEqual(["[audio: wav]", "[video]", "[document: spec.pdf]"]);
    }

    const compacted = blocks([
      user([{ type: "text", text: "OLD-START " + "x".repeat(900) + " OLD-END" }, image("T0xE")]),
      user([{ type: "text", text: "RECENT" }, image("TkVX")]),
      user("now"),
    ], 600);
    expect(compacted[0]!.text).toContain("truncated for length");
    expect(compacted[0]!.text).not.toContain("OLD-END");
    expect(compacted[0]!.text).toContain("USER:\nRECENT");
    expect(imageData(compacted)).toEqual(["TkVX"]);

    const paired = blocks([
      user("x".repeat(500)), call("old_a", "old_b"), result("old_a", "A".repeat(300)), user("aside"),
      result("old_b", [image("T0xE")]), call("kept"), result("kept", "K"), user("now"),
    ], 400);
    expect(paired[0]!.text).not.toContain("old_");
    expect(paired[0]!.text).toContain("(call_id: kept) with args");
    expect(paired[0]!.text).toContain("TOOL RESULT (call_id: kept)");
    expect(imageData(paired)).toEqual([]);

    const currentGroup = blocks([user("x".repeat(500)), call("a", "b"), result("a", "A".repeat(300)), result("b", "B")], 50);
    expect(currentGroup[0]!.text).not.toContain("xxx");
    expect(currentGroup[0]!.text).toContain("(call_id: a) with args");
    expect(currentGroup[0]!.text).toContain("TOOL RESULT (call_id: a)");
  });

  test("throttles tool-argument heartbeats and resizes oversized images except Qoder CN PNGs", async () => {
    let now = 5_000;
    clock = spyOn(performance, "now").mockImplementation(() => now);
    const state: StreamParseState = { sawPartialText: false, sawPartialThinking: false, sawTerminalResult: false };
    const send = (event: Record<string, unknown>) => mapStreamMessageToEvents({ type: "stream_event", event }, state);
    const delta = (at: number) => {
      now = at;
      return send({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: " " } }).map(event => event.type);
    };
    send({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t", name: "write" } });
    expect([5_500, 6_000, 6_500, 6_999, 7_000].map(delta)).toEqual([[], ["heartbeat"], [], [], ["heartbeat"]]);
    expect(send({ type: "content_block_stop", index: 0 }).map(event => event.type)[0]).toBe("tool_call_start");

    async function stdinFor(messages: OcxMessage[], vendor = { family: "codebuddy", region: "global" }): Promise<Block[]> {
      let written = "";
      const child = Object.assign(new EventEmitter(), {
        pid: 41, exitCode: null as number | null, killed: false, stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true,
        stdin: new Writable({
          write(chunk, _encoding, done) { written += String(chunk); done(); },
          final(done) {
            done();
            child.stdout.end('{"type":"result","subtype":"success","is_error":false}\n');
            child.stderr.end();
            child.exitCode = 0;
            child.emit("exit", 0);
            child.emit("close", 0);
          },
        }),
      });
      const events: AdapterEvent[] = [];
      await runCodingAgentTurn({
        profiles: [{ ...vendor, label: "Test", canonicalBaseUrl: "https://cli.test", binaryCandidates: ["cli"], installHint: "" } as never],
        provider: { adapter: "codebuddy", baseUrl: "https://cli.test" } as never,
        parsed: request(messages),
        incoming: { headers: new Headers(), translatorBudget: createTestTranslatorBudget() },
        emit: event => { events.push(event); },
        buildArgs: () => [], buildEnv: () => ({}),
        deps: { spawn: () => child as unknown as ChildProcess, which: () => "/bin/cli", platform: "linux" },
      });
      expect(events.at(-1)).toMatchObject({ type: "done" });
      return JSON.parse(written).message.content;
    }

    const small = blackPngDataUrl(32, 32);
    const content = await stdinFor([
      user([{ type: "image", imageUrl: blackPngDataUrl(3_000, 30) }]), call("shot"),
      result("shot", [{ type: "image", imageUrl: blackPngDataUrl(30, 2_500) }, { type: "image", imageUrl: small }]),
    ]);
    const edges = imageData(content).map(data => {
      const size = sniffImageDimensions(data)!;
      return Math.max(size.width, size.height);
    });
    expect(edges).toEqual([2_000, 2_000, 32]);
    expect(imageData(content)[2]).toBe(small.slice(small.indexOf(",") + 1));

    const large = blackPngDataUrl(3_000, 30);
    const qoderCn = await stdinFor([user([{ type: "image", imageUrl: large }])], { family: "qoder", region: "cn" });
    expect(qoderCn[0]!.source).toMatchObject({ media_type: "image/png", data: large.slice(large.indexOf(",") + 1) });

    const corrupt = await stdinFor([user([{ type: "image", imageUrl: "data:image/png;base64,QUFB" }])]);
    expect(imageData(corrupt)).toEqual([]);
    expect(corrupt[0]!.text).toContain("undecodable");
  });
});
