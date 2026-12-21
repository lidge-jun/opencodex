import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearReasoningReplayCacheForTests } from "../../src/responses/reasoning-replay-cache";
import { resetThoughtSignatureReplayForTests } from "../../src/responses/thought-signature-replay";
import { handleResponses } from "../../src/server/responses/core";
import type { OcxConfig } from "../../src/types";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";

// #9701: a conversation switched to Grok replays reasoning ciphertext another provider minted. xAI
// refuses it before inference with HTTP 400 and x-should-retry: false. The proxy must not resend
// that request; only a later request in the same thread may leave out the refused fragments.
const originalFetch = globalThis.fetch;
const originalOpenCodexHome = process.env.OPENCODEX_HOME;
const FOREIGN_BLOB = "foreign-provider-reasoning-ciphertext";
const GROK_BLOB = "grok-minted-reasoning-ciphertext";
const XAI_DECRYPT_ERROR = JSON.stringify({
  code: "invalid-argument",
  error: "Could not decrypt the provided encrypted_content. Ensure the value is the unmodified encrypted_content from a previous response.",
});
const XAI_COMPACTION_ERROR = JSON.stringify({ code: "invalid-argument", error: "Could not decode the compaction blob: invalid payload" });
const ORDINARY_ERROR = JSON.stringify({ code: "invalid-argument", error: "max_output_tokens must be positive" });

let testDir = "";
let releaseSpendHome: (() => void) | undefined;
let sent: Array<{ url: string; body: Record<string, unknown> }>;
let answers: Array<() => Response>;

beforeEach(() => {
  testDir = mkdtempSync(join(tmpdir(), "ocx-xai-ciphertext-veto-"));
  process.env.OPENCODEX_HOME = testDir;
  releaseSpendHome = acquireOwnedSpendHome();
  clearReasoningReplayCacheForTests();
  resetThoughtSignatureReplayForTests();
  sent = [];
  answers = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    sent.push({ url: String(input), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    const next = answers.shift();
    if (!next) throw new Error("Unexpected upstream send in #9701 fixture");
    return next();
  }) as typeof fetch;
});

afterEach(() => {
  releaseSpendHome?.();
  releaseSpendHome = undefined;
  globalThis.fetch = originalFetch;
  clearReasoningReplayCacheForTests();
  resetThoughtSignatureReplayForTests();
  if (originalOpenCodexHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = originalOpenCodexHome;
  removeTreeWithRetry(testDir);
});

function settings(): OcxConfig {
  return {
    defaultProvider: "xai",
    // The Responses wire is the path in the report; the registry default for this model is Chat.
    providers: { xai: {
      adapter: "openai-responses", baseUrl: "https://api.x.ai/v1", authMode: "key", apiKey: "test-xai-key",
      modelAdapters: { "grok-4.7": "openai-responses" },
    } },
  } as OcxConfig;
}

function history(extra: Array<Record<string, unknown>> = []): Array<Record<string, unknown>> {
  return [
    { type: "message", role: "user", content: [{ type: "input_text", text: "Remember marker ALPHA-729." }] },
    { type: "reasoning", id: "rs_foreign_1", summary: [{ type: "summary_text", text: "earlier plan" }], encrypted_content: FOREIGN_BLOB },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "Noted." }] },
    ...extra,
    { type: "message", role: "user", content: [{ type: "input_text", text: "Reply OK." }] },
  ];
}

function turn(input = history(), thread = "thread-9701", store = false): Request {
  return new Request("http://localhost/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json", "x-codex-parent-thread-id": thread },
    body: JSON.stringify({ model: "xai/grok-4.7", stream: false, store, input }),
  });
}

function vetoed(body: string, status = 400): () => Response {
  return () => new Response(body, { status, headers: { "content-type": "application/json", "x-should-retry": "false" } });
}

function ok(id: string): () => Response {
  return () => Response.json({ id, object: "response", status: "completed", model: "grok-4.7", output: [] });
}

const reasoningItems = (body: Record<string, unknown>) =>
  (body.input as Array<Record<string, unknown>>).filter(item => item.type === "reasoning");

async function send(request: Request): Promise<Response> {
  const response = await handleResponses(request, settings(), { model: "", provider: "" });
  await response.clone().text();
  return response;
}

describe("xAI ciphertext rejection under x-should-retry: false (#9701)", () => {
  test("the vetoed request is not resent, and the next request in the thread omits only the refused fragment", async () => {
    answers.push(vetoed(XAI_DECRYPT_ERROR), ok("resp-after-veto"));
    const first = await send(turn());
    expect(first.status).toBe(400);
    expect(first.headers.get("x-should-retry")).toBe("false");
    expect(await first.text()).toContain("Could not decrypt the provided encrypted_content");
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent[0]!.body)).toContain(FOREIGN_BLOB);

    const second = await send(turn());
    expect(second.status).toBe(200);
    expect(sent).toHaveLength(2);
    const retried = JSON.stringify(sent[1]!.body);
    expect(retried).not.toContain(FOREIGN_BLOB);
    expect(retried).toContain("earlier plan");
    expect(retried).toContain("Remember marker ALPHA-729.");
    expect(retried).toContain("Reply OK.");
    expect(sent[1]!.url).toBe(sent[0]!.url);
  });

  test("reasoning the destination did not refuse keeps its ciphertext and id", async () => {
    answers.push(vetoed(XAI_DECRYPT_ERROR), ok("resp-selective"));
    // Stored requests keep reasoning ids on this destination, so the refused item's id must go with its blob.
    await send(turn(history(), "thread-9701", true));
    expect(reasoningItems(sent[0]!.body)[0]!.id).toBe("rs_foreign_1");
    const grok = { type: "reasoning", id: "rs_grok_2", summary: [{ type: "summary_text", text: "grok plan" }], encrypted_content: GROK_BLOB };
    await send(turn(history([grok, { type: "message", role: "assistant", content: [{ type: "output_text", text: "Done." }] }]), "thread-9701", true));
    expect(sent).toHaveLength(2);
    const reasoning = reasoningItems(sent[1]!.body);
    expect(reasoning.map(item => item.encrypted_content)).toEqual([undefined, GROK_BLOB]);
    expect(reasoning.map(item => item.id)).toEqual([undefined, "rs_grok_2"]);
    expect(reasoning[0]!.summary).toEqual([{ type: "summary_text", text: "earlier plan" }]);
  });

  test.each([
    { label: "an ordinary vetoed 400", body: ORDINARY_ERROR, status: 400 },
    { label: "a vetoed 429 with the decrypt wording", body: XAI_DECRYPT_ERROR, status: 429 },
    { label: "a vetoed 500 with the decrypt wording", body: XAI_DECRYPT_ERROR, status: 500 },
    { label: "a vetoed compaction decode refusal", body: XAI_COMPACTION_ERROR, status: 400 },
  ])("$label records nothing: the next request still carries the fragment", async ({ body, status }) => {
    answers.push(vetoed(body, status), ok("resp-unchanged"));
    const first = await send(turn());
    expect(first.status).toBe(status);
    expect(sent).toHaveLength(1);
    await send(turn());
    expect(sent).toHaveLength(2);
    expect(reasoningItems(sent[1]!.body)[0]!.encrypted_content).toBe(FOREIGN_BLOB);
  });

  test.each([
    { label: "one oversized observation", extra: 256, nextRefusal: false, previousRemembered: false },
    { label: "a full memo plus another refusal", extra: 255, nextRefusal: true, previousRemembered: true },
  ])("$label never widens a veto into a blanket rejection", async ({ extra, nextRefusal, previousRemembered }) => {
    // history already contains FOREIGN_BLOB. Repeating it does not consume a second slot.
    const item = (id: string, blob: string) => ({
      type: "reasoning", id, encrypted_content: blob, summary: [{ type: "summary_text", text: "plan" }],
    });
    const full = Array.from({ length: extra }, (_, i) => item("rs_" + i, "fragment-" + i));
    answers.push(vetoed(XAI_DECRYPT_ERROR));
    expect((await send(turn(history([...full, item("rs_repeat", FOREIGN_BLOB)])))).status).toBe(400);
    expect(sent).toHaveLength(1);
    expect(reasoningItems(sent[0]!.body)).toHaveLength(extra + 2);

    const later = item("rs_later", "another-fragment");
    if (nextRefusal) {
      answers.push(vetoed(XAI_DECRYPT_ERROR));
      expect((await send(turn(history([later])))).status).toBe(400);
      expect(sent).toHaveLength(2);
      expect(reasoningItems(sent[1]!.body).map(r => r.encrypted_content)).toEqual([undefined, later.encrypted_content]);
    }
    answers.push(ok("resp-after-limit"));
    expect((await send(turn(history([later, item("rs_fresh", GROK_BLOB)]), "thread-9701", true))).status).toBe(200);
    expect(sent).toHaveLength(nextRefusal ? 3 : 2);
    const result = reasoningItems(sent.at(-1)!.body);
    expect(result.map(r => r.encrypted_content)).toEqual([
      previousRemembered ? undefined : FOREIGN_BLOB, later.encrypted_content, GROK_BLOB,
    ]);
    expect(result.map(r => r.id)).toEqual([previousRemembered ? undefined : "rs_foreign_1", "rs_later", "rs_fresh"]);
  });

  test("another thread is unaffected by the refusal", async () => {
    answers.push(vetoed(XAI_DECRYPT_ERROR), ok("resp-other-thread"));
    await send(turn());
    await send(turn(history(), "thread-9701-other"));
    expect(sent).toHaveLength(2);
    expect(reasoningItems(sent[1]!.body)[0]!.encrypted_content).toBe(FOREIGN_BLOB);
  });
});
