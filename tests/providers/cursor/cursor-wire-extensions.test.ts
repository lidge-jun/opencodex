import { describe, expect, test } from "bun:test";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { BinaryWriter, WireType } from "@bufbuild/protobuf/wire";
import {
  AgentServerMessageSchema,
  ConversationStateStructureSchema,
  ConversationTokenDetailsSchema,
  InteractionUpdateSchema,
  StepCompletedUpdateSchema,
  StepStartedUpdateSchema,
  ThinkingCompletedUpdateSchema,
} from "../../../src/adapters/cursor/gen/agent_pb";
import { encodeConnectFrame } from "../../../src/adapters/cursor/framing";
import { createLiveCursorTransport } from "../../../src/adapters/cursor/live-transport";
import {
  createCursorProtobufEventState,
  finalizeTurnEvents,
  mapCursorProtobufServerMessage,
} from "../../../src/adapters/cursor/protobuf-events";
import type { CursorServerMessage } from "../../../src/adapters/cursor/types";
import type { OcxProviderConfig } from "../../../src/types";
import { createTestTranslatorBudget } from "../../helpers/translator-budget";

function wrapInteractionUpdate(innerBytes: Uint8Array): ReturnType<typeof fromBinary<typeof AgentServerMessageSchema>> {
  const outer = new BinaryWriter();
  outer.tag(1, WireType.LengthDelimited).bytes(innerBytes);
  return fromBinary(AgentServerMessageSchema, outer.finish());
}

function turnEndedWithUsage(fields: {
  inputTokens?: bigint;
  outputTokens?: bigint;
  cacheReadTokens?: bigint;
  cacheWriteTokens?: bigint;
  reasoningTokens?: bigint;
}) {
  const te = new BinaryWriter();
  if (fields.inputTokens !== undefined) te.tag(1, WireType.Varint).int64(fields.inputTokens);
  if (fields.outputTokens !== undefined) te.tag(2, WireType.Varint).int64(fields.outputTokens);
  if (fields.cacheReadTokens !== undefined) te.tag(3, WireType.Varint).int64(fields.cacheReadTokens);
  if (fields.cacheWriteTokens !== undefined) te.tag(4, WireType.Varint).int64(fields.cacheWriteTokens);
  if (fields.reasoningTokens !== undefined) te.tag(5, WireType.Varint).int64(fields.reasoningTokens);
  const iu = new BinaryWriter();
  iu.tag(14, WireType.LengthDelimited).bytes(te.finish());
  return wrapInteractionUpdate(iu.finish());
}

function modelCallCompletedMessage(fields: {
  modelCallId?: string;
  inputTokens?: bigint;
  outputTokens?: bigint;
  cacheReadTokens?: bigint;
  cacheWriteTokens?: bigint;
  reasoningTokens?: bigint;
}) {
  const mc = new BinaryWriter();
  if (fields.modelCallId !== undefined) mc.tag(1, WireType.LengthDelimited).string(fields.modelCallId);
  if (fields.inputTokens !== undefined) mc.tag(2, WireType.Varint).int64(fields.inputTokens);
  if (fields.outputTokens !== undefined) mc.tag(3, WireType.Varint).int64(fields.outputTokens);
  if (fields.cacheReadTokens !== undefined) mc.tag(4, WireType.Varint).int64(fields.cacheReadTokens);
  if (fields.cacheWriteTokens !== undefined) mc.tag(5, WireType.Varint).int64(fields.cacheWriteTokens);
  if (fields.reasoningTokens !== undefined) mc.tag(6, WireType.Varint).int64(fields.reasoningTokens);
  const iu = new BinaryWriter();
  iu.tag(31, WireType.LengthDelimited).bytes(mc.finish());
  return wrapInteractionUpdate(iu.finish());
}

function thinkingNoteMessage(text: string) {
  const note = new BinaryWriter();
  note.tag(1, WireType.LengthDelimited).string(text);
  const iu = new BinaryWriter();
  iu.tag(28, WireType.LengthDelimited).bytes(note.finish());
  return wrapInteractionUpdate(iu.finish());
}

function routedModelMessage(displayName: string) {
  const rm = new BinaryWriter();
  rm.tag(1, WireType.LengthDelimited).string(displayName);
  const iu = new BinaryWriter();
  iu.tag(24, WireType.LengthDelimited).bytes(rm.finish());
  return wrapInteractionUpdate(iu.finish());
}

function scriptedHttp1Fetch(frames: Uint8Array[]): typeof fetch {
  let runController!: ReadableStreamDefaultController<Uint8Array>;
  let delivered = false;
  return (async (input: Parameters<typeof fetch>[0]) => {
    const url = new URL(String(input));
    if (url.pathname === "/agent.v1.AgentService/RunSSE") {
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) { runController = controller; },
      }), {
        status: 200,
        headers: { "content-type": "application/connect+proto" },
      });
    }
    if (url.pathname === "/aiserver.v1.BidiService/BidiAppend") {
      if (!delivered) {
        delivered = true;
        queueMicrotask(() => {
          for (const frame of frames) runController.enqueue(frame);
          runController.close();
        });
      }
      return new Response(new Uint8Array(), { status: 200 });
    }
    throw new Error(`unexpected path ${url.pathname}`);
  }) as typeof fetch;
}

describe("Cursor protobuf wire extensions (TurnEndedUpdate usage & newer InteractionUpdate fields)", () => {
  test("TurnEndedUpdate token fields populate authoritative usage, cache read/write, and reasoning tokens", () => {
    const state = createCursorProtobufEventState();
    const events = mapCursorProtobufServerMessage(
      turnEndedWithUsage({
        inputTokens: 12_000n,
        outputTokens: 450n,
        cacheReadTokens: 9_500n,
        cacheWriteTokens: 1_200n,
        reasoningTokens: 180n,
      }),
      state,
    );
    expect(events).toEqual([
      {
        type: "done",
        usage: {
          inputTokens: 12_000,
          outputTokens: 450,
          totalTokens: 12_450,
          cachedInputTokens: 9_500,
          cacheReadInputTokens: 9_500,
          cacheCreationInputTokens: 1_200,
          reasoningOutputTokens: 180,
          estimated: false,
          upstreamReported: true,
        },
      },
    ]);
  });

  test("TurnEndedUpdate cache and reasoning fields enrich checkpoint active-context usage without breaking totalTokens", () => {
    const state = createCursorProtobufEventState();
    const checkpoint = create(AgentServerMessageSchema, {
      message: {
        case: "conversationCheckpointUpdate",
        value: create(ConversationStateStructureSchema, {
          tokenDetails: create(ConversationTokenDetailsSchema, { usedTokens: 15_000, maxTokens: 200_000 }),
        }),
      },
    });
    expect(mapCursorProtobufServerMessage(checkpoint, state)).toEqual([]);
    const events = mapCursorProtobufServerMessage(
      turnEndedWithUsage({
        inputTokens: 14_500n,
        outputTokens: 500n,
        cacheReadTokens: 10_000n,
        cacheWriteTokens: 600n,
        reasoningTokens: 220n,
      }),
      state,
    );
    expect(events).toEqual([
      {
        type: "done",
        usage: {
          inputTokens: 14_500,
          outputTokens: 500,
          totalTokens: 15_000,
          contextTotalTokens: 15_000,
          cachedInputTokens: 10_000,
          cacheReadInputTokens: 10_000,
          cacheCreationInputTokens: 600,
          reasoningOutputTokens: 220,
          estimated: false,
          upstreamReported: true,
        },
      },
    ]);
  });

  test("ModelCallCompletedUpdate accumulates per-call usage when TurnEndedUpdate carries no counts", () => {
    const state = createCursorProtobufEventState();
    expect(mapCursorProtobufServerMessage(
      modelCallCompletedMessage({
        modelCallId: "mc_1",
        inputTokens: 2_000n,
        outputTokens: 120n,
        cacheReadTokens: 1_500n,
        cacheWriteTokens: 100n,
        reasoningTokens: 40n,
      }),
      state,
    )).toEqual([]);
    expect(mapCursorProtobufServerMessage(
      modelCallCompletedMessage({
        modelCallId: "mc_2",
        inputTokens: 2_500n,
        outputTokens: 80n,
        cacheReadTokens: 2_000n,
        cacheWriteTokens: 50n,
        reasoningTokens: 30n,
      }),
      state,
    )).toEqual([]);
    const done = finalizeTurnEvents(state);
    expect(done).toEqual([
      {
        type: "done",
        usage: {
          inputTokens: 4_500,
          outputTokens: 200,
          totalTokens: 4_700,
          cachedInputTokens: 3_500,
          cacheReadInputTokens: 3_500,
          cacheCreationInputTokens: 150,
          reasoningOutputTokens: 70,
          estimated: false,
          upstreamReported: true,
        },
      },
    ]);
  });

  test("ThinkingNoteUpdate (field 28) maps to thinking delta instead of being silently dropped", () => {
    const state = createCursorProtobufEventState();
    const events = mapCursorProtobufServerMessage(
      thinkingNoteMessage("Verifying protobuf field tags"),
      state,
    );
    expect(events).toEqual([
      { type: "thinking", thinking: "Verifying protobuf field tags" },
    ]);
  });

  test("newer InteractionUpdate progress frames and step/thinking lifecycle frames emit liveness heartbeats", async () => {
    const frames = [
      encodeConnectFrame(toBinary(AgentServerMessageSchema, routedModelMessage("Claude Opus 5.5"))),
      encodeConnectFrame(toBinary(AgentServerMessageSchema, modelCallCompletedMessage({
        modelCallId: "mc_live",
        inputTokens: 1_000n,
        outputTokens: 50n,
        cacheReadTokens: 800n,
      }))),
      encodeConnectFrame(toBinary(AgentServerMessageSchema, create(AgentServerMessageSchema, {
        message: {
          case: "interactionUpdate",
          value: create(InteractionUpdateSchema, {
            message: { case: "stepStarted", value: create(StepStartedUpdateSchema, { stepId: 1n }) },
          }),
        },
      }))),
      encodeConnectFrame(toBinary(AgentServerMessageSchema, create(AgentServerMessageSchema, {
        message: {
          case: "interactionUpdate",
          value: create(InteractionUpdateSchema, {
            message: { case: "thinkingCompleted", value: create(ThinkingCompletedUpdateSchema, { thinkingDurationMs: 250 }) },
          }),
        },
      }))),
      encodeConnectFrame(toBinary(AgentServerMessageSchema, create(AgentServerMessageSchema, {
        message: {
          case: "interactionUpdate",
          value: create(InteractionUpdateSchema, {
            message: { case: "stepCompleted", value: create(StepCompletedUpdateSchema, { stepId: 1n, stepDurationMs: 400n }) },
          }),
        },
      }))),
      encodeConnectFrame(toBinary(AgentServerMessageSchema, turnEndedWithUsage({
        inputTokens: 1_000n,
        outputTokens: 50n,
        cacheReadTokens: 800n,
      }))),
      encodeConnectFrame(new TextEncoder().encode("{}"), { endStream: true }),
    ];

    const provider: OcxProviderConfig & { fetch: typeof fetch } = {
      adapter: "cursor",
      baseUrl: "https://api2.cursor.sh",
      apiKey: "test-token",
      upstreamHttpVersion: "http1.1",
      fetch: scriptedHttp1Fetch(frames),
    };
    const transport = createLiveCursorTransport({
      provider,
      translatorBudget: createTestTranslatorBudget(),
      firstFrameTimeoutMs: 2_000,
    });
    const messages: CursorServerMessage[] = [];
    try {
      for await (const msg of transport.run({
        modelId: "claude-opus-5",
        conversationId: "cursor_wire_ext_heartbeat",
        system: [],
        messages: [{ role: "user", content: "hi" }],
      })) {
        messages.push(msg);
      }
    } finally {
      await transport.close?.();
    }

    const heartbeats = messages.filter(m => m.type === "heartbeat");
    expect(heartbeats.length).toBeGreaterThanOrEqual(5);
    expect(messages.at(-1)).toMatchObject({
      type: "done",
      usage: {
        inputTokens: 1_000,
        outputTokens: 50,
        cachedInputTokens: 800,
        cacheReadInputTokens: 800,
        estimated: false,
        upstreamReported: true,
      },
    });
  });
});
