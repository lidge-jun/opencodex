/**
 * Antigravity ACP preparation limits: automatic code-mode catalogs over the bridge's tool cap,
 * actionable catalog errors, and inline images fitted to the ACP encoded byte caps (#9452).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, renameSync, writeFileSync } from "node:fs";
import * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearKeptSessionsForTests, createAgyAcpAdapter, keepSessionForTests, takeKeptSession } from "../../src/adapters/agy-acp/adapter";
import { clearAgyVersionCacheForTests } from "../../src/adapters/agy-acp/binary";
import { createTurnWorkspace } from "../../src/adapters/agy-acp/process";
import { fixedProxyErrorMessage } from "../../src/lib/client-error-body";
import { AGY_FORCED_TOOL_CHOICE_MESSAGE, AgyToolCatalogError, stageClientTools } from "../../src/adapters/agy-acp/client-tools";
import {
  acpPromptBlocks, MAX_ACP_IMAGE_ENCODED_BYTES, MAX_ACP_IMAGES, MAX_ACP_TOTAL_IMAGE_ENCODED_BYTES, UnsupportedAcpMedia,
} from "../../src/adapters/agy-acp/acp";
import {
  ACP_IMAGE_BUDGET_NOTE, ACP_IMAGE_TOO_LARGE_NOTE, fitAcpImages,
} from "../../src/adapters/agy-acp/images";
import { recordedEmittedPosition, TIER_SPECS } from "../../src/adapters/anthropic-image-codec";
import { resetNormalizeStateForTests } from "../../src/adapters/anthropic-image-normalize";
import type { OcxParsedRequest, OcxTool } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { errorCode, methods, parsed, provider as acpProvider, run, script, terminal, type Frame } from "../fixtures/agy-acp/harness";
import { runWithRequestPeer } from "../../src/lib/request-peer-scope";
import { useAgyDefaultHome } from "../helpers/agy-default-home";

useAgyDefaultHome();

beforeEach(() => resetNormalizeStateForTests());
afterEach(() => {
  clearAgyVersionCacheForTests();
  clearKeptSessionsForTests();
});

const execTool: OcxTool = {
  name: "exec",
  freeform: true,
  description: "Run JavaScript code to orchestrate/compose tool calls. Nested helpers are listed in ALL_TOOLS.",
  parameters: { type: "object", properties: { input: { type: "string" } } },
};
const waitTool: OcxTool = {
  name: "wait",
  description: "Wait on a yielded exec cell",
  parameters: { type: "object", properties: { cell_id: { type: "string" } }, required: ["cell_id"] },
};
const fixtures = (count: number): OcxTool[] => Array.from({ length: count }, (_, i) => ({
  name: `fixture_${i}`, description: "Synthetic tool", parameters: { type: "object", properties: {} },
}));

function withTools(tools: OcxTool[], toolChoice?: OcxParsedRequest["options"]["toolChoice"]): OcxParsedRequest {
  const request = parsed();
  request.context.tools = tools;
  if (toolChoice !== undefined) request.options.toolChoice = toolChoice;
  return request;
}

async function staged<T>(request: OcxParsedRequest, use: (result: Awaited<ReturnType<typeof stageClientTools>>, root: string) => Promise<T> | T): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "ocx-agy-catalog-"));
  try {
    return await use(await stageClientTools(request, root), root);
  } finally {
    await removeTreeWithRetry(root);
  }
}

async function rejection(request: OcxParsedRequest): Promise<unknown> {
  const root = mkdtempSync(join(tmpdir(), "ocx-agy-catalog-"));
  try {
    await stageClientTools(request, root);
    return undefined;
  } catch (error) {
    return error;
  } finally {
    await removeTreeWithRetry(root);
  }
}

describe("automatic code-mode catalogs over the tool cap", () => {
  test("stages only exec and wait and tells the model to reach other helpers through ALL_TOOLS", async () => {
    const request = withTools([execTool, waitTool, ...fixtures(128)]);
    const original = structuredClone(request.context.tools);
    await staged(request, async (result, root) => {
      const catalog = JSON.parse(await fsPromises.readFile(join(root, "client-tools.json"), "utf8")) as Array<{ name: string }>;
      expect(catalog.map(tool => tool.name).sort()).toEqual(["exec", "wait"]);
      expect(result.instruction).toContain("130 tools");
      expect(result.instruction).toContain("ALL_TOOLS");
      const captured = result.capture({ toolCallId: "c1", name: "mcp_opencodex_exec", rawInput: { input: "text(1)" } });
      expect(captured?.events).toMatchObject([
        { type: "tool_call_start", name: "exec" },
        { type: "tool_call_delta", arguments: JSON.stringify({ input: "text(1)" }) },
        { type: "tool_call_end" },
      ]);
      expect(result.capture({ toolCallId: "c2", name: "mcp_opencodex_fixture_3", rawInput: {} })).toBeUndefined();
    });
    expect(request.context.tools).toEqual(original);
  });

  test("bounds a long exec description in the reduced catalog", async () => {
    const longExec = { ...execTool, description: "ALL_TOOLS lists nested helpers.\n" + "d".repeat(40_000) };
    await staged(withTools([longExec, ...fixtures(128)]), async (_result, root) => {
      const [exec] = JSON.parse(await fsPromises.readFile(join(root, "client-tools.json"), "utf8")) as Array<{ description: string }>;
      expect(Buffer.byteLength(exec!.description, "utf8")).toBeLessThanOrEqual(16 * 1024);
      expect(exec!.description).toContain("ALL_TOOLS");
    });
  });

  test("rejects other oversized automatic catalogs with an actionable message", async () => {
    const error = await rejection(withTools(fixtures(129)));
    expect(error).toBeInstanceOf(AgyToolCatalogError);
    expect((error as Error).message).toContain("129 tools");
    expect((error as Error).message).toContain("at most 128");
  });

  test("does not treat look-alike exec catalogs as code mode", async () => {
    const lookAlikes: OcxTool[][] = [
      [{ ...execTool, freeform: false }, ...fixtures(128)],
      [execTool, { name: "exec_command", description: "Run a shell command", parameters: { type: "object", properties: {} } }, ...fixtures(127)],
      [{ ...execTool, namespace: "mcp__other" }, ...fixtures(128)],
      [{ ...execTool, description: "Run JavaScript" }, ...fixtures(128)],
      [execTool, { ...execTool }, ...fixtures(127)],
    ];
    for (const tools of lookAlikes) {
      expect(await rejection(withTools(tools))).toBeInstanceOf(AgyToolCatalogError);
    }
  });

  test("keeps explicit tool choices on the bridge contract", async () => {
    const codeMode = [execTool, waitTool, ...fixtures(128)];
    const allowed = await rejection(withTools(codeMode, { allowedTools: codeMode.map(tool => tool.name), mode: "auto" }));
    expect(allowed).toBeInstanceOf(Error);
    expect(allowed).not.toBeInstanceOf(AgyToolCatalogError);
    await staged(withTools(codeMode, "none"), result => expect(result.servers).toEqual([]));
  });

  test("refuses every forced tool choice before staging, whatever the catalog size (#10009)", async () => {
    const small = fixtures(1);
    const forced: OcxParsedRequest["options"]["toolChoice"][] = [
      "required",
      { name: "fixture_0" },
      { allowedTools: ["fixture_0"], mode: "required" },
    ];
    for (const choice of forced) {
      for (const tools of [small, [execTool, waitTool, ...fixtures(128)]]) {
        const refused = await rejection(withTools(tools, choice));
        expect(refused).toBeInstanceOf(AgyToolCatalogError);
        expect((refused as Error).message).toBe(AGY_FORCED_TOOL_CHOICE_MESSAGE);
      }
    }
    await staged(withTools(small, "auto"), result => expect(result.servers).not.toEqual([]));
  });

  test("runTurn refuses a forced tool choice with a 400 before starting a prompt (#10009)", async () => {
    let prompted = false;
    const request = withTools(fixtures(1), { name: "fixture_0" });
    const result = await run(script((frame) => { if (frame.method === "session/prompt") prompted = true; }), { parsed: request });
    expect(errorCode(result)).toBe("agy_acp_tool_catalog");
    expect(JSON.stringify(result)).toContain("cannot force a tool call");
    expect(JSON.stringify(result)).toContain("invalid_request_error");
    expect(prompted).toBe(false);
  });

  test("a refused forced tool choice leaves the kept session for the retry (#10028)", async () => {
    const owner = { key: "forced-choice-owner", signal: new AbortController().signal };
    let removed = false;
    const workspace = { dir: "/tmp/ocx-forced", tmp: "/tmp/ocx-forced/.tmp", remove: async () => { removed = true; } };
    const prefix = [{ role: "user" as const, content: "hi" }];
    keepSessionForTests(owner, "call_forced", "s-forced", workspace, "gemini-3.8-flash", prefix);
    const followUp = (toolChoice: OcxParsedRequest["options"]["toolChoice"]) => {
      const request = parsed({
        _acpResumeOwner: owner,
        context: { messages: [
          ...prefix,
          { role: "assistant", content: [{ type: "toolCall", id: "call_forced", name: "fixture_0", arguments: {} }] },
          { role: "toolResult", toolCallId: "call_forced", toolName: "fixture_0", content: "ok", isError: false },
        ] },
      });
      request.context.tools = fixtures(1);
      request.options.toolChoice = toolChoice;
      return request;
    };
    const result = await run(script(), { parsed: followUp("required") });
    expect(errorCode(result)).toBe("agy_acp_tool_catalog");
    expect(removed).toBe(false);
    const retry = followUp("auto");
    expect(takeKeptSession(retry, "gemini-3.8-flash")?.sessionId).toBe("s-forced");
  });

  test("runTurn returns the actionable catalog error before starting a prompt", async () => {
    const result = await run(script(), { parsed: withTools(fixtures(129)) });
    expect(errorCode(result)).toBe("agy_acp_tool_catalog");
    expect(terminal(result)[0]).toMatchObject({ status: 400, message: expect.stringContaining("at most 128") });
    expect(methods(result)).not.toContain("session/prompt");
  });

  test("runTurn relays an exec call from a reduced code-mode catalog as the client exec tool", async () => {
    const result = await run(script((frame, api) => {
      if (frame.method === "session/new") expect(frame.params.mcpServers).toHaveLength(1);
      if (frame.method !== "session/prompt") return;
      api.batch([
        { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: "x1", name: "mcp_opencodex_exec", rawInput: { input: "text(ALL_TOOLS.length)" }, status: "in_progress" } } },
        { jsonrpc: "2.0", id: frame.id, result: { stopReason: "end_turn" } },
      ]);
      return true;
    }), { parsed: withTools([execTool, waitTool, ...fixtures(128)]), deps: { createWorkspace: () => createTurnWorkspace(tmpdir() + "/test-home") } });
    expect(result.events.filter(event => event.type === "tool_call_start").map(event => event.name)).toEqual(["exec"]);
    expect(result.events.find(event => event.type === "tool_call_delta")).toMatchObject({ arguments: JSON.stringify({ input: "text(ALL_TOOLS.length)" }) });
    expect(terminal(result)).toMatchObject([{ type: "done", stopReason: "tool_use" }]);
  });
});

const PIXEL = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=", "base64");

/** A valid 1x1 PNG carrying an ancillary text chunk of `padBytes`; `fill` keeps fixtures distinct. */
function paddedPng(padBytes: number, fill = 32, size?: { width: number; height: number }): string {
  const note = Buffer.alloc(padBytes + 12, fill);
  note.write("tEXtNote\0", 4);
  note.writeUInt32BE(note.length - 12, 0);
  note.writeUInt32BE(Bun.hash.crc32(note.subarray(4, -4)) >>> 0, note.length - 4);
  const head = Buffer.from(PIXEL.subarray(0, -12));
  if (size) {
    head.writeUInt32BE(size.width, 16);
    head.writeUInt32BE(size.height, 20);
  }
  return Buffer.concat([head, note, PIXEL.subarray(-12)]).toString("base64");
}

const dataUrl = (base64: string, mediaType = "image/png") => `data:${mediaType};base64,${base64}`;

function imageRequest(...images: string[]): OcxParsedRequest {
  const request = parsed();
  request.context.messages = [{
    role: "user",
    timestamp: 0,
    content: [{ type: "text", text: "Describe the images." }, ...images.map(url => ({ type: "image" as const, imageUrl: url }))],
  }];
  return request;
}

function imageBlocks(request: OcxParsedRequest) {
  return acpPromptBlocks(request, false).filter((block): block is Extract<typeof block, { type: "image" }> => block.type === "image");
}

function textOf(request: OcxParsedRequest): string {
  return acpPromptBlocks(request, false).map(block => block.type === "text" ? block.text : "").join("");
}

describe("inline images fitted to the ACP encoded byte caps", () => {
  test("leaves a request whose images already fit untouched", async () => {
    const request = imageRequest(dataUrl(paddedPng(1_000)));
    expect(await fitAcpImages(request)).toBe(request);
  });

  test("re-encodes a valid image over the per-image cap", async () => {
    const big = paddedPng(3_200_000);
    expect(big.length).toBeGreaterThan(MAX_ACP_IMAGE_ENCODED_BYTES);
    const request = imageRequest(dataUrl(big));
    expect(() => acpPromptBlocks(request, false)).toThrow("per-image encoded byte limit");
    const fitted = await fitAcpImages(request);
    const [image] = imageBlocks(fitted);
    expect(image!.data.length).toBeLessThanOrEqual(MAX_ACP_IMAGE_ENCODED_BYTES);
    expect(image!.mimeType).toBe("image/jpeg");
    expect(recordedEmittedPosition(big, "image/png")).toBeUndefined();
  });

  test("demotes the oldest image until the aggregate fits", async () => {
    const older = paddedPng(2_600_000, 33);
    const newer = paddedPng(2_600_000, 34);
    expect(older.length).toBeLessThanOrEqual(MAX_ACP_IMAGE_ENCODED_BYTES);
    expect(older.length + newer.length).toBeGreaterThan(MAX_ACP_TOTAL_IMAGE_ENCODED_BYTES);
    const request = imageRequest(dataUrl(older), dataUrl(newer));
    expect(() => acpPromptBlocks(request, false)).toThrow("aggregate encoded byte limit");
    const blocks = imageBlocks(await fitAcpImages(request));
    expect(blocks).toHaveLength(2);
    expect(blocks.reduce((sum, block) => sum + block.data.length, 0)).toBeLessThanOrEqual(MAX_ACP_TOTAL_IMAGE_ENCODED_BYTES);
    expect(blocks[0]!.mimeType).toBe("image/jpeg");
    expect(blocks[1]!.data).toBe(newer);
  });

  test("omits an image that stays over the per-image cap at the final ladder position", async () => {
    const big = paddedPng(3_300_000, 35);
    const fitted = await fitAcpImages(imageRequest(dataUrl(big)), undefined, {
      encode: async () => ({ data: "A".repeat(5 * 1024 * 1024), mediaType: "image/jpeg" }),
      validate: async () => {},
    });
    expect(imageBlocks(fitted)).toHaveLength(0);
    expect(textOf(fitted)).toContain(ACP_IMAGE_TOO_LARGE_NOTE);
  });

  test("never decodes an image whose header declares unsafe dimensions and leaves the request to the caps", async () => {
    let encoded = 0;
    const bomb = paddedPng(3_300_000, 36, { width: 10_000, height: 10_000 });
    const request = imageRequest(dataUrl(bomb));
    const fitted = await fitAcpImages(request, undefined, {
      encode: async () => { encoded++; return { data: "AAAA", mediaType: "image/jpeg" }; },
      validate: async () => {},
    });
    expect(encoded).toBe(0);
    expect(fitted).toBe(request);
    expect(() => acpPromptBlocks(fitted, false)).toThrow("per-image encoded byte limit");
  });

  test("leaves an over-cap image that does not decode to the existing cap error", async () => {
    const request = imageRequest(dataUrl("A".repeat(MAX_ACP_IMAGE_ENCODED_BYTES + 4)));
    const fitted = await fitAcpImages(request);
    expect(fitted).toBe(request);
    expect(() => acpPromptBlocks(fitted, false)).toThrow("per-image encoded byte limit");
  });

  test("drops the oldest images when shrinking cannot meet the aggregate cap", async () => {
    const images = [37, 38, 39].map(fill => paddedPng(2_600_000, fill));
    const fitted = await fitAcpImages(imageRequest(...images.map(image => dataUrl(image))), undefined, {
      encode: async () => ({ data: "A".repeat(3 * 1024 * 1024), mediaType: "image/jpeg" }),
      validate: async () => {},
    });
    const blocks = imageBlocks(fitted);
    expect(blocks.reduce((sum, block) => sum + block.data.length, 0)).toBeLessThanOrEqual(MAX_ACP_TOTAL_IMAGE_ENCODED_BYTES);
    expect(textOf(fitted)).toContain(ACP_IMAGE_BUDGET_NOTE);
  });

  test("keeps rejecting malformed and developer-role images", async () => {
    const big = dataUrl(paddedPng(3_200_000, 40));
    const malformed = imageRequest(big, "data:image/png;base64,not*base64");
    const fitted = await fitAcpImages(malformed);
    expect(() => acpPromptBlocks(fitted, false)).toThrow(UnsupportedAcpMedia);
    const developer = parsed();
    developer.context.messages = [{ role: "developer", timestamp: 0, content: [{ type: "image", imageUrl: big }] }];
    expect(await fitAcpImages(developer)).toBe(developer);
  });

  test("ACP image fitting stops after the first encode when the caller aborts", async () => {
    // One 1x1 PNG with enough metadata to reach the fitter, with no native encode.
    const image = paddedPng(MAX_ACP_IMAGE_ENCODED_BYTES * 3 / 4);
    const controller = new AbortController();
    const reason = new Error("ACP image fitting cancelled");
    const entered = Promise.withResolvers<void>();
    const encoded = { data: "AAAA", mediaType: "image/jpeg" };
    const firstEncode = Promise.withResolvers<typeof encoded>();
    const qualities: number[] = [];
    const firstTier = TIER_SPECS[0];
    const result = fitAcpImages(imageRequest(dataUrl(image)), controller.signal, {
      encode: async (_input, _tier, quality) => {
        qualities.push(quality);
        if (qualities.length !== 1) return encoded;
        entered.resolve();
        return firstEncode.promise;
      },
      validate: async () => {},
    });

    await entered.promise;
    controller.abort(reason);
    firstEncode.resolve({ ...encoded, data: "A".repeat(firstTier.hardCap + 4) });

    await expect(result).rejects.toBe(reason);
    expect(qualities).toEqual([firstTier.qualities[0]]);
  });

  test("stops before decoding when the caller aborts", async () => {
    const abort = new AbortController();
    abort.abort();
    await expect(fitAcpImages(imageRequest(dataUrl(paddedPng(3_200_000, 41))), abort.signal)).rejects.toThrow();
  });

  test("rejects prompts over the 100-image cap before codec work and surfaces the cap message on runTurn", async () => {
    const overCap = imageRequest(...Array.from({ length: MAX_ACP_IMAGES + 1 }, () => dataUrl(PIXEL.toString("base64"))));
    let encoded = 0;
    await expect(fitAcpImages(overCap, undefined, {
      encode: async () => { encoded++; return { data: "AAAA", mediaType: "image/jpeg" }; },
      validate: async () => { encoded++; },
    })).rejects.toThrow(`An ACP prompt supports at most ${MAX_ACP_IMAGES} inline images.`);
    expect(encoded).toBe(0);
    expect(() => acpPromptBlocks(overCap, false)).toThrow(UnsupportedAcpMedia);

    const turn = await run(script(undefined, { image: true }), { parsed: overCap });
    expect(terminal(turn)).toMatchObject([{
      type: "error",
      status: 400,
      code: "unsupported_input_modality",
      message: `An ACP prompt supports at most ${MAX_ACP_IMAGES} inline images.`,
    }]);
  });

  test("rejects fitting once the shared codec work budget is exhausted", async () => {
    let encoded = 0;
    const oversized = imageRequest(dataUrl(paddedPng(MAX_ACP_IMAGE_ENCODED_BYTES * 3 / 4, 45)));
    await expect(fitAcpImages(oversized, undefined, {
      workBudget: { remaining: 0 },
      encode: async () => { encoded++; return { data: "AAAA", mediaType: "image/jpeg" }; },
      validate: async () => { encoded++; },
    })).rejects.toThrow("The inline images require too much ACP image fitting.");
    expect(encoded).toBe(0);
  });

  test("keeps an already-smaller replacement when a later ladder step returns pass", async () => {
    // Three ~3.5 MiB 1x1 PNGs exceed the 6 MiB aggregate cap while each stays under the 4 MiB
    // per-image cap. Demoting slot 0 shrinks it to `smaller`, yet slots 1+2 still exceed 6 MiB,
    // so slot 0 walks all the way to TERMINAL_POS (hardCap = Infinity, 1x1 <= 320px), where
    // processAt returns "pass". Slot 0 must retain `smaller` instead of reverting to `raw`.
    const raw = paddedPng(Math.floor(MAX_ACP_TOTAL_IMAGE_ENCODED_BYTES * 0.45), 46);
    const smaller = "B".repeat(128);
    const req = imageRequest(dataUrl(raw), dataUrl(raw), dataUrl(raw));
    let encodeCalls = 0;
    let validateCalls = 0;
    const fitted = await fitAcpImages(req, undefined, {
      encode: async () => {
        encodeCalls++;
        return { data: smaller, mediaType: "image/jpeg" };
      },
      validate: async () => {
        validateCalls++;
      },
    });
    expect(encodeCalls).toBeGreaterThan(1);
    expect(validateCalls).toBeGreaterThan(0);
    const blocks = acpPromptBlocks(fitted, false).filter(b => b.type === "image");
    expect(blocks.map(b => b.data)).toEqual([smaller, smaller, raw]);
  });
});

describe("fitted images on the ACP prompt path", () => {
  const promptImages = (sent: Frame[]) => (sent.find(frame => frame.method === "session/prompt")?.params.prompt ?? [])
    .filter((block: Frame) => block.type === "image") as Array<{ data: string; mimeType: string }>;

  test("a fresh turn sends an oversized retained image within the cap", async () => {
    const result = await run(script(undefined, { image: true }), { parsed: imageRequest(dataUrl(paddedPng(3_200_000, 42))) });
    const [image] = promptImages(result.sent);
    expect(image!.data.length).toBeLessThanOrEqual(MAX_ACP_IMAGE_ENCODED_BYTES);
    expect(terminal(result)).toMatchObject([{ type: "done" }]);
  });

  for (const resumeFails of [false, true]) {
    test(`a follow-up with an oversized image ${resumeFails ? "falls back to a fresh replay" : "resumes the session"} within the cap`, async () => {
      const first = parsed();
      first.context.messages = [{ role: "user", content: "FIRST-TURN" }];
      await run(script((frame, api) => {
        if (frame.method !== "session/prompt") return;
        api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } });
        api.reply(frame.id, { stopReason: "end_turn" });
        api.exit(0);
        return true;
      }, { resume: true, image: true }), { parsed: first });

      const followUp = parsed();
      followUp.context.messages = [
        { role: "user", content: "FIRST-TURN" },
        { role: "assistant", content: [{ type: "text", text: "hello" }] },
        { role: "user", content: [{ type: "text", text: "Look at this." }, { type: "image", imageUrl: dataUrl(paddedPng(3_200_000, resumeFails ? 44 : 43)) }] },
      ] as OcxParsedRequest["context"]["messages"];
      const second = await run(script(resumeFails ? (frame, api) => {
        if (frame.method !== "session/resume") return;
        api.error(frame.id, -32002, "session not found");
        return true;
      } : undefined, { resume: true, image: true }), { parsed: followUp });
      expect(methods(second)).toContain("session/resume");
      expect(methods(second).includes("session/new")).toBe(resumeFails);
      const [image] = promptImages(second.sent);
      expect(image!.data.length).toBeLessThanOrEqual(MAX_ACP_IMAGE_ENCODED_BYTES);
      expect(terminal(second)).toMatchObject([{ type: "done" }]);
    });
  }
});

describe("image fitting across retained ACP sessions", () => {
  async function retainWithImage() {
    const first = imageRequest(dataUrl(PIXEL.toString("base64")));
    const initial = await run(script((frame, api) => {
      if (frame.method !== "session/prompt") return;
      api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } });
      api.reply(frame.id, { stopReason: "end_turn" });
      api.exit(0);
      return true;
    }, { resume: true, image: true }), { parsed: first });
    expect(terminal(initial)).toMatchObject([{ type: "done" }]);
    expect(initial.removed).toBe(false);
    const followUp = parsed();
    followUp.context.messages = [
      first.context.messages[0]!,
      { role: "assistant", content: [{ type: "text", text: "hello" }] },
      { role: "user", content: [{ type: "text", text: "FOLLOW-UP" }, { type: "image", imageUrl: dataUrl(PIXEL.toString("base64")) }] },
    ];
    return { followUp, initial };
  }

  test.each([false, true])("fits only the history used by the ACP prompt (resume fails: %s)", async resumeFails => {
    const { followUp } = await retainWithImage();
    const fitMessageCounts: number[] = [];
    const fitBudgets: Array<object | undefined> = [];
    const second = await run(script((frame, api) => {
      if (!resumeFails || frame.method !== "session/resume") return;
      api.error(frame.id, -32002, "session not found");
      return true;
    }, { resume: true, image: true }), {
      parsed: followUp,
      deps: {
        fitImages: (request, signal, options) => {
          fitMessageCounts.push(request.context.messages.length);
          fitBudgets.push(options?.workBudget);
          return fitAcpImages(request, signal, options);
        },
      },
    });
    expect(fitMessageCounts).toEqual(resumeFails ? [1, 3] : [1]);
    expect(fitBudgets[0]).toBeDefined();
    if (resumeFails) expect(fitBudgets[1]).toBe(fitBudgets[0]);
    expect(methods(second).filter(method => method.startsWith("session/")))
      .toEqual(resumeFails ? ["session/resume", "session/new", "session/prompt"] : ["session/resume", "session/prompt"]);
    const prompt = second.sent.find(frame => frame.method === "session/prompt")?.params.prompt as Frame[];
    expect(prompt.filter(block => block.type === "image")).toHaveLength(resumeFails ? 2 : 1);
    expect(terminal(second)).toMatchObject([{ type: "done" }]);
  });

  test.each(["caller abort", "child exit"] as const)("%s cancels full-replay fitting and cleans up", async settlement => {
    const { followUp, initial } = await retainWithImage();
    const caller = new AbortController();
    let fittingSignal: AbortSignal | undefined;
    let aborted = false;
    let closeChild = () => {};
    const second = await run(script((frame, api) => {
      if (frame.method !== "session/resume") return;
      closeChild = () => api.exit(1);
      api.error(frame.id, -32002, "session not found");
      return true;
    }, { resume: true, image: true }), {
      parsed: followUp,
      abort: caller,
      deps: {
        fitImages: (request, signal, options) => {
          if (request.context.messages.length === 1) return fitAcpImages(request, signal, options);
          fittingSignal = signal;
          return new Promise<OcxParsedRequest>((_resolve, reject) => {
            signal?.addEventListener("abort", () => {
              aborted = true;
              reject(signal.reason);
            }, { once: true });
            setTimeout(settlement === "caller abort" ? () => caller.abort() : closeChild, 0);
          });
        },
      },
    });
    expect(fittingSignal?.aborted).toBe(true);
    expect(aborted).toBe(true);
    expect(methods(second)).not.toContain("session/new");
    expect(methods(second)).not.toContain("session/prompt");
    expect(initial.removed).toBe(true);
    if (settlement === "child exit") expect(errorCode(second)).toBe("agy_acp_protocol");
    else expect(terminal(second)).toEqual([]);
  });

  test("revalidates executable identity after deferred full-history fitting before spawning", async () => {
    const root = mkdtempSync(join(tmpdir(), "ocx-agy-deferred-bin-"));
    const bin = join(root, "agy");
    const replacement = join(root, "agy-next");
    writeFileSync(bin, "v1");
    writeFileSync(replacement, "v2-replacement");
    try {
      const first = imageRequest(dataUrl(PIXEL.toString("base64")));
      const initial = await run(script((frame, api) => {
        if (frame.method !== "session/prompt") return;
        api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } });
        api.reply(frame.id, { stopReason: "end_turn" });
        api.exit(0);
        return true;
      }, { resume: true, image: true }), { parsed: first, deps: { resolveBinary: () => bin } });
      expect(terminal(initial)).toMatchObject([{ type: "done" }]);

      const followUp = parsed();
      followUp.context.messages = [
        first.context.messages[0]!,
        { role: "assistant", content: [{ type: "text", text: "hello" }] },
        { role: "user", content: [{ type: "text", text: "FOLLOW-UP" }] },
      ];
      let spawned = 0;
      let removed = false;
      const events: Array<Record<string, unknown>> = [];
      const adapter = createAgyAcpAdapter(
        { ...acpProvider, proxy: "http://127.0.0.1:8888" },
        {
          resolveBinary: () => bin,
          probeVersion: async () => ({ ok: true, version: "1.5.3" }),
          createWorkspace: async () => ({ dir: root, tmp: root, remove: async () => { removed = true; } }),
          reap: async () => {},
          spawn: () => {
            spawned++;
            throw new Error("must not spawn after executable identity changed");
          },
          fitImages: async (request, signal, options) => {
            if (request.context.messages.length === 3) renameSync(replacement, bin);
            return fitAcpImages(request, signal, options);
          },
        },
      );
      await runWithRequestPeer({ local: true }, () =>
        adapter.runTurn!(followUp, { headers: new Headers(), translatorBudget: undefined as never }, event => events.push(event as Record<string, unknown>)));

      expect(spawned).toBe(0);
      expect(removed).toBe(false);
      expect(initial.removed).toBe(true);
      expect(events).toMatchObject([{
        type: "error",
        code: "agy_acp_unavailable",
        message: expect.stringContaining("changed during startup"),
      }]);
    } finally {
      removeTreeWithRetry(root);
    }
  });
});

test("the forced tool_choice refusal keeps its text for Chat and Messages clients (#10009)", () => {
  expect(fixedProxyErrorMessage(AGY_FORCED_TOOL_CHOICE_MESSAGE)).toBe(AGY_FORCED_TOOL_CHOICE_MESSAGE);
  expect(fixedProxyErrorMessage(AGY_FORCED_TOOL_CHOICE_MESSAGE + " extra")).toBeUndefined();
});
