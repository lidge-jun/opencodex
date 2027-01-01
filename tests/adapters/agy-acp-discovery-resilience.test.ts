import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { readAgyCatalog } from "../../src/adapters/agy-acp/live-models";
import type { AgyAcpChild } from "../../src/adapters/agy-acp/process";

type Req = { id: number; method: string; params: { value: string } };
function harness(count: number, handler: (req: Req, reply: (body: object) => void) => void) {
  const names = Array.from({ length: count }, (_, i) => `gemini-model-${i}`);
  const options = (current: string) => [{ id: "model", name: "Model", category: "model", type: "select", currentValue: current, options: names.map(value => ({ value, name: value })) }];
  const stdout = Object.assign(new EventEmitter(), { setEncoding: () => stdout });
  const stderr = Object.assign(new EventEmitter(), { resume: () => stderr });
  const sent: Req[] = [];
  const emit = (body: object) => stdout.emit("data", JSON.stringify({ jsonrpc: "2.0", ...body }) + "\n");
  const stdin = Object.assign(new EventEmitter(), { write(chunk: string) {
    const req = JSON.parse(chunk) as Req; sent.push(req);
    queueMicrotask(() => {
      if (req.method === "initialize") emit({ id: req.id, result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true, audio: true, embeddedContext: true } } } });
      else if (req.method === "session/new") emit({ id: req.id, result: { sessionId: "s", configOptions: options(names[0]!) } });
      else handler(req, body => emit(body));
    });
    return true;
  } });
  return { child: Object.assign(new EventEmitter(), { pid: 1, stdin, stdout, stderr }) as unknown as AgyAcpChild, sent, options };
}
const timings = { stepMs: 15, loopMs: 100, outerMs: 200, cleanupMs: 10 };

test("failed and timed out models are skipped, late replies ignored, and session is deleted", async () => {
  let late: (() => void) | undefined;
  const h = harness(4, (req, reply) => {
    if (req.method === "session/delete") return;
    if (req.params.value === "gemini-model-1") return reply({ id: req.id, error: { code: -1, message: "no" } });
    if (req.params.value === "gemini-model-2") { late = () => reply({ id: req.id, result: { configOptions: h.options(req.params.value) } }); return; }
    late?.();
    reply({ id: req.id, result: { configOptions: h.options(req.params.value) } });
  });
  const result = await readAgyCatalog(h.child, "/tmp", timings);
  expect(result.ok && result.models.map(x => x.id)).toEqual(["gemini-model-0", "gemini-model-3"]);
  expect(result.ok && result.allowsEmbeddedContext).toBe(true);
  expect(result.ok && result.models.map(x => x.inputModalities)).toEqual([["text", "image", "audio"], ["text", "image", "audio"]]);
  expect(h.sent.at(-1)?.method).toBe("session/delete");
});

test("loop deadline returns verified subset", async () => {
  const h = harness(3, () => {});
  const result = await readAgyCatalog(h.child, "/tmp", { ...timings, stepMs: 100, loopMs: 15 });
  expect(result.ok && result.models.map(x => x.id)).toEqual(["gemini-model-0"]);
});

test("catalog probes at most 64 models", async () => {
  const h = harness(70, (req, reply) => {
    if (req.method !== "session/delete") reply({ id: req.id, result: { configOptions: h.options(req.params.value) } });
    else reply({ id: req.id, result: {} });
  });
  const result = await readAgyCatalog(h.child, "/tmp", { ...timings, loopMs: 500, outerMs: 600 });
  expect(result.ok && result.models.length).toBe(64);
  expect(h.sent.filter(x => x.method === "session/set_config_option")).toHaveLength(63);
});

test("unproven switches are dropped without suppressing subsequent verified models", async () => {
  const h = harness(3, (req, reply) => {
    if (req.method === "session/delete") return reply({ id: req.id, result: {} });
    const selected = req.params.value === "gemini-model-1" ? "gemini-model-0" : req.params.value;
    reply({ id: req.id, result: { configOptions: h.options(selected) } });
  });
  const result = await readAgyCatalog(h.child, "/tmp", timings);
  expect(result.ok && result.models.map(x => x.id)).toEqual(["gemini-model-0", "gemini-model-2"]);
});
test("a catalog with no verified model is invalid rather than an empty success", async () => {
  const names = ["gemini-model-0", "gemini-model-1"];
  const options = [{ id: "model", name: "Model", category: "model", type: "select", currentValue: "other-model",
    options: [{ value: "other-model", name: "other-model" }, ...names.map(value => ({ value, name: value }))] }];
  const stdout = Object.assign(new EventEmitter(), { setEncoding: () => stdout });
  const stderr = Object.assign(new EventEmitter(), { resume: () => stderr });
  const emit = (body: object) => stdout.emit("data", JSON.stringify({ jsonrpc: "2.0", ...body }) + "\n");
  const stdin = Object.assign(new EventEmitter(), { write(chunk: string) {
    const req = JSON.parse(chunk) as Req;
    queueMicrotask(() => {
      if (req.method === "initialize") emit({ id: req.id, result: { protocolVersion: 1 } });
      else if (req.method === "session/new") emit({ id: req.id, result: { sessionId: "s", configOptions: options } });
      else if (req.method === "session/delete") emit({ id: req.id, result: {} });
      else emit({ id: req.id, error: { code: -1, message: "no" } });
    });
    return true;
  } });
  const child = Object.assign(new EventEmitter(), { pid: 1, stdin, stdout, stderr }) as unknown as AgyAcpChild;
  const result = await readAgyCatalog(child, "/tmp", timings);
  expect(result).toEqual({ ok: false, reason: "invalid_response", error: "Antigravity ACP returned an invalid model catalog." });
});
test("a late update for a timed-out model does not skip the model awaiting its own update", async () => {
  let lateA: (() => void) | undefined;
  const h = harness(3, (req, reply) => {
    if (req.method === "session/delete") return reply({ id: req.id, result: {} });
    const update = (value: string) => h.child.stdout!.emit("data", JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "config_option_update", configOptions: h.options(value) } } }) + "\n");
    if (req.params.value === "gemini-model-1") { lateA = () => update("gemini-model-1"); return; }
    reply({ id: req.id, result: {} });
    lateA?.();
    update(req.params.value);
  });
  const result = await readAgyCatalog(h.child, "/tmp", { ...timings, stepMs: 20 });
  expect(result.ok && result.models.map(x => x.id)).toEqual(["gemini-model-0", "gemini-model-2"]);
});
