import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { zstdCompressSync } from "node:zlib";
import { withRaisedInboundBodyAdmission } from "../../src/server/inbound-body-admission";
import { createInboundBodyBudget, DEFAULT_CONCURRENT_INBOUND_BODY_BYTES } from "../../src/server/inbound-body-budget";
import { requestBodyFactsHolder } from "../../src/server/request-body-facts";
import { RequestContainerCapacityError } from "../../src/server/request-container-budget";
import {
  compressedBodyDecodeLimit, compressedBodyReservation, CompressionRatioExceededError, MAX_DECOMPRESSED_BODY_BYTES,
  readBoundedJsonRequestBody, readBoundedRequestBodyBytes,
} from "../../src/server/request-decompress";

const plain = new TextEncoder().encode(JSON.stringify({ input: "an agent re-sends its whole conversation ".repeat(2000) }));
const wire = zstdCompressSync(plain);

function encodedRequest(signal?: AbortSignal, body: Uint8Array = wire): Request {
  return new Request("http://127.0.0.1/v1/responses", { method: "POST", body: body as unknown as BodyInit, signal,
    headers: { "content-type": "application/json", "content-encoding": "zstd", "content-length": String(body.byteLength) } });
}

function gate<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

describe("encoded request bodies join the shared inbound budget at the default limit (#3023)", () => {
  test("an encoded body reserves its expected size before reading, shrinks to its measured size, and releases when the response ends", async () => {
    const budget = createInboundBodyBudget(64 * 1024 * 1024);
    const during: number[] = [];
    const response = await withRaisedInboundBodyAdmission(encodedRequest(), "/v1/responses", undefined, async () => {
      during.push(budget.snapshot().reservedBytes);
      return Response.json({ ok: true });
    }, undefined, { budget });
    expect(during).toEqual([compressedBodyReservation(wire.byteLength, MAX_DECOMPRESSED_BODY_BYTES)]);
    await response.text();
    expect(budget.snapshot()).toEqual({ reservedBytes: 0, activeLeases: 0, queuedRequests: 0 });

    const req = encodedRequest();
    const measured: number[] = [];
    await (await withRaisedInboundBodyAdmission(req, "/v1/responses", undefined, async () => {
      await readBoundedJsonRequestBody(req, MAX_DECOMPRESSED_BODY_BYTES);
      measured.push(budget.snapshot().reservedBytes);
      return Response.json({ ok: true });
    }, undefined, { budget })).text();
    expect(measured[0]).toBeGreaterThanOrEqual(plain.byteLength);
    expect(measured[0]).toBeLessThan(compressedBodyReservation(wire.byteLength, MAX_DECOMPRESSED_BODY_BYTES));
  });

  test("when decoded bodies in flight fill the budget, the next encoded body is refused before it is read; identity bodies are not gated", async () => {
    const reservation = compressedBodyReservation(wire.byteLength, MAX_DECOMPRESSED_BODY_BYTES);
    const budget = createInboundBodyBudget(reservation, 0);
    const holding = gate(), entered = gate();
    const first = withRaisedInboundBodyAdmission(encodedRequest(), "/v1/responses", undefined, async () => {
      entered.resolve(); await holding.promise; return Response.json({ ok: true });
    }, undefined, { budget, maxWaitMs: 0 });
    await entered.promise;
    let ran = false;
    const refused = await withRaisedInboundBodyAdmission(encodedRequest(), "/v1/responses", undefined, async () => { ran = true; return Response.json({}); },
      undefined, { budget, maxWaitMs: 0 });
    expect(ran).toBe(false);
    expect(refused.status).toBe(503);
    expect(await refused.json()).toMatchObject({ error: { code: "server_busy" } });
    const identity = await withRaisedInboundBodyAdmission(new Request("http://127.0.0.1/v1/responses", { method: "POST", body: plain,
      headers: { "content-type": "application/json" } }), "/v1/responses", undefined, async () => Response.json({ ok: true }), undefined, { budget, maxWaitMs: 0 });
    expect(identity.status).toBe(200);
    holding.resolve();
    await (await first).text();
    expect(budget.snapshot().reservedBytes).toBe(0);
  });
});

describe("an encoded body reserves what it is expected to decode to, not what a bomb could", () => {
  const MiB = 1024 * 1024;
  const json = (text: string) => new TextEncoder().encode(JSON.stringify({ input: text }));
  /** Random text behaves like a real session: about 1.3 times its wire size. */
  const session = zstdCompressSync(json(randomBytes(1_300_000).toString("base64")));
  /** Repeated text decodes to far more than four times its wire size, and past the 8 MiB floor. */
  const repetitive = json(randomBytes(256 * 1024).toString("base64") + "a repeated line ".repeat(MiB));
  const dense = zstdCompressSync(repetitive);
  const bound = compressedBodyDecodeLimit(dense.byteLength, MAX_DECOMPRESSED_BODY_BYTES);
  const empty = { reservedBytes: 0, activeLeases: 0, queuedRequests: 0 };
  const admit = (body: Uint8Array, budget: ReturnType<typeof createInboundBodyBudget>, work: (req: Request) => Promise<Response>, signal?: AbortSignal) => {
    const req = encodedRequest(signal, body);
    return withRaisedInboundBodyAdmission(req, "/v1/responses", undefined, () => work(req), undefined, { budget, maxWaitMs: 0 });
  };

  /** Leaves room for one admission. overfill() then takes the total past the capacity, so the next growth has to wait. */
  const crowd = async (budget: ReturnType<typeof createInboundBodyBudget>) => {
    const signal = new AbortController().signal, bytes = budget.capacity() - 8 * MiB;
    const lease = (await budget.acquire(bytes, signal))!;
    return { held: bytes + 1, overfill: async () => { expect(await lease.grow(bytes + 1, signal)).toBe(true); }, release: () => lease.release() };
  };

  test("the reservation follows the wire size between the floor and the decode bound", () => {
    const max = MAX_DECOMPRESSED_BODY_BYTES;
    expect(compressedBodyReservation(0, max)).toBe(8 * MiB);
    expect(compressedBodyReservation(2 * MiB, max)).toBe(8 * MiB);
    expect(compressedBodyReservation(10 * MiB, max)).toBe(40 * MiB);
    expect(compressedBodyReservation(100 * MiB, max)).toBe(max);
    expect(compressedBodyReservation(10 * MiB, 4 * MiB)).toBe(4 * MiB);
  });

  test("forty uploads of an ordinary session are admitted together on the default budget", async () => {
    expect(compressedBodyDecodeLimit(session.byteLength, MAX_DECOMPRESSED_BODY_BYTES)).toBeGreaterThan(200 * MiB);
    const budget = createInboundBodyBudget(DEFAULT_CONCURRENT_INBOUND_BODY_BYTES);
    const holding = gate();
    const uploads = Array.from({ length: 40 }, () => admit(session, budget, async () => { await holding.promise; return Response.json({}); }));
    await Bun.sleep(0);
    expect(budget.snapshot()).toEqual({ reservedBytes: 40 * 8 * MiB, activeLeases: 40, queuedRequests: 0 });
    holding.resolve();
    for (const response of await Promise.all(uploads)) { expect(response.status).toBe(200); await response.text(); }
    expect(budget.snapshot()).toEqual(empty);
  });

  for (const [reader, read] of [
    ["JSON", (req: Request) => readBoundedJsonRequestBody(req, MAX_DECOMPRESSED_BODY_BYTES)],
    ["bytes", (req: Request) => readBoundedRequestBodyBytes(req, MAX_DECOMPRESSED_BODY_BYTES)],
  ] as const) {
    test(`the ${reader} reader grows a body that decodes past its reservation, then charges its measured size`, async () => {
      const budget = createInboundBodyBudget(bound);
      const response = await admit(dense, budget, async req => {
        expect(budget.snapshot().reservedBytes).toBe(8 * MiB);
        const body = await read(req);
        expect(body instanceof Uint8Array ? body.byteLength : json((body as { input: string }).input).byteLength).toBe(repetitive.byteLength);
        expect(budget.snapshot().reservedBytes).toBe(repetitive.byteLength);
        return Response.json({});
      });
      expect(response.status).toBe(200);
      await response.text();
      expect(budget.snapshot()).toEqual(empty);
    });
  }

  test("a body that needs more waits for room and is not decoded past its reservation meanwhile", async () => {
    const budget = createInboundBodyBudget(bound);
    const other = await crowd(budget);
    let read = false, receiveMs: number | undefined;
    const pending = admit(dense, budget, async req => {
      await other.overfill();
      await readBoundedJsonRequestBody(req, MAX_DECOMPRESSED_BODY_BYTES);
      receiveMs = requestBodyFactsHolder(req).facts?.receiveMs;
      read = true;
      return Response.json({});
    });
    for (let i = 0; i < 200 && !budget.snapshot().queuedRequests; i++) await Bun.sleep(5);
    expect(budget.snapshot()).toEqual({ reservedBytes: other.held + 8 * MiB, activeLeases: 2, queuedRequests: 1 });
    expect(read).toBe(false);
    await Bun.sleep(1500);
    other.release();
    await (await pending).text();
    expect(read).toBe(true);
    // The logged read time leaves out the wait for the budget.
    expect(receiveMs).toBeLessThan(1500);
    expect(budget.snapshot()).toEqual(empty);
  });

  test("bodies that fill the budget and all have to grow are decoded one after another", async () => {
    const budget = createInboundBodyBudget(4 * 8 * MiB + bound - 8 * MiB - 1);
    const count = Math.floor(budget.capacity() / (8 * MiB));
    const entered = gate();
    let arrived = 0;
    const responses = await Promise.all(Array.from({ length: count }, () => admit(dense, budget, async req => {
      if (++arrived === count) entered.resolve();
      await entered.promise;
      await readBoundedJsonRequestBody(req, MAX_DECOMPRESSED_BODY_BYTES);
      expect(budget.snapshot().reservedBytes).toBeLessThanOrEqual(budget.capacity() + bound);
      return Response.json({});
    }).then(async response => { await response.text(); return response.status; })));
    expect(responses).toEqual(Array(count).fill(200));
    expect(budget.snapshot()).toEqual(empty);
  });

  test("a client that leaves while its body waits for room gives everything back", async () => {
    const budget = createInboundBodyBudget(bound);
    const other = await crowd(budget);
    const abort = new AbortController();
    const reason = new Error("fixture client left");
    const pending = admit(dense, budget, async req => { await other.overfill(); await readBoundedJsonRequestBody(req, MAX_DECOMPRESSED_BODY_BYTES); return Response.json({}); }, abort.signal).catch(error => error);
    for (let i = 0; i < 200 && !budget.snapshot().queuedRequests; i++) await Bun.sleep(5);
    abort.abort(reason);
    expect(await pending).toBe(reason);
    expect(budget.snapshot()).toEqual({ reservedBytes: other.held, activeLeases: 1, queuedRequests: 0 });
    other.release();
  });

  test("no room before the wait ends is a busy refusal, not a body that is too large", async () => {
    const budget = createInboundBodyBudget(bound);
    const other = await crowd(budget);
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: () => void, ms?: number) => realSetTimeout(fn, ms === 120_000 ? 20 : ms)) as typeof setTimeout;
    try {
      const refused = await admit(dense, budget, async req => { await other.overfill(); await readBoundedJsonRequestBody(req, MAX_DECOMPRESSED_BODY_BYTES); return Response.json({}); }).catch(error => error);
      expect(refused).toBeInstanceOf(RequestContainerCapacityError);
    } finally { globalThis.setTimeout = realSetTimeout; }
    expect(budget.snapshot()).toEqual({ reservedBytes: other.held, activeLeases: 1, queuedRequests: 0 });
    other.release();
  });

  test("a bomb still stops at its ratio bound and leaves nothing charged", async () => {
    const bomb = zstdCompressSync(new Uint8Array(64 * MiB));
    const budget = createInboundBodyBudget(DEFAULT_CONCURRENT_INBOUND_BODY_BYTES);
    const refused = await admit(bomb, budget, async req => { await readBoundedJsonRequestBody(req, MAX_DECOMPRESSED_BODY_BYTES); return Response.json({}); }).catch(error => error);
    expect(refused).toBeInstanceOf(CompressionRatioExceededError);
    expect(budget.snapshot()).toEqual(empty);
  });

  test("a bomb larger than its reservation is not inflated while it waits, then stops at its bound", async () => {
    const zeros = Buffer.concat([randomBytes(60 * 1024), new Uint8Array(64 * MiB)]);
    const bomb = zstdCompressSync(zeros);
    const limit = compressedBodyDecodeLimit(bomb.byteLength, MAX_DECOMPRESSED_BODY_BYTES);
    expect(limit).toBeGreaterThan(compressedBodyReservation(bomb.byteLength, MAX_DECOMPRESSED_BODY_BYTES));
    expect(limit).toBeLessThan(zeros.byteLength);
    const budget = createInboundBodyBudget(bound);
    const other = await crowd(budget);
    const pending = admit(bomb, budget, async req => { await other.overfill(); await readBoundedJsonRequestBody(req, MAX_DECOMPRESSED_BODY_BYTES); return Response.json({}); }).catch(error => error);
    // Inflating it to its bound now would already have ended in the refusal below.
    for (let i = 0; i < 200 && !budget.snapshot().queuedRequests; i++) await Bun.sleep(5);
    expect(budget.snapshot()).toEqual({ reservedBytes: other.held + 8 * MiB, activeLeases: 2, queuedRequests: 1 });
    other.release();
    expect(await pending).toBeInstanceOf(CompressionRatioExceededError);
    expect(budget.snapshot()).toEqual(empty);
  });

  test("a body that is longer once its numbers are normalized is charged at that length", async () => {
    // Each "1e20," becomes "100000000000000000000,"; random text keeps the bound above the result.
    const text = `{"input":"${randomBytes(200_000).toString("base64")}","list":[${"1e20,".repeat(MiB)}1]}`;
    const body = zstdCompressSync(new TextEncoder().encode(text));
    const normalized = JSON.stringify(JSON.parse(text)).length;
    expect(text.length).toBeLessThan(8 * MiB);
    expect(normalized).toBeGreaterThan(20 * MiB);
    const budget = createInboundBodyBudget(DEFAULT_CONCURRENT_INBOUND_BODY_BYTES);
    const response = await admit(body, budget, async req => {
      await readBoundedJsonRequestBody(req, MAX_DECOMPRESSED_BODY_BYTES);
      expect(budget.snapshot().reservedBytes).toBe(normalized);
      return Response.json({});
    });
    await response.text();
    expect(budget.snapshot()).toEqual(empty);
  });
});
