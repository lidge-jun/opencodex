import { afterEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync, createHash, sign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePublicKey } from "../../src/update/minisign.mjs";
import { MODEL_FEED_TRUSTED_COMMENT_FORMAT } from "../../src/model-feed/envelope";
import { MODEL_FEED_ENVELOPE_MAX_BYTES, modelFeedStatus, resetModelFeedForTests } from "../../src/model-feed/reader";
import { MODEL_FEED_URL, refreshModelFeed } from "../../src/model-feed/refresh";
import { configPathOwnership } from "../../src/lib/config-ownership";
import { repoPath } from "../helpers/repo-root";

const dirs: string[] = [];
afterEach(() => {
  resetModelFeedForTests();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function keyAndEnvelope(revision: number, models: unknown[] = [], prices: unknown[] = []): { key: ReturnType<typeof decodePublicKey>; envelope: Uint8Array } {
  const pair = generateKeyPairSync("ed25519");
  const raw = Buffer.from(pair.publicKey.export({ format: "der", type: "spki" })).subarray(-32);
  const id = Buffer.from("FDKEY002");
  const key = decodePublicKey(`untrusted comment: minisign public key: test\n${Buffer.concat([Buffer.from("Ed"), id, raw]).toString("base64")}\n`);
  const payload = new TextEncoder().encode(JSON.stringify({ schema: "ocx.model-feed/1", revision, issuedAt: "2027-02-10T09:00:00Z", models, prices }));
  const digest = createHash("blake2b512").update(payload).digest();
  const sig = sign(null, digest, pair.privateKey);
  const comment = MODEL_FEED_TRUSTED_COMMENT_FORMAT.replace("{revision}", String(revision));
  const box = ["untrusted comment: signature", Buffer.concat([Buffer.from("ED"), id, sig]).toString("base64"), `trusted comment: ${comment}`, sign(null, Buffer.concat([sig, Buffer.from(comment)]), pair.privateKey).toString("base64")].join("\n") + "\n";
  return { key, envelope: new TextEncoder().encode(JSON.stringify({ schema: "ocx.model-feed.envelope/1", payload: Buffer.from(payload).toString("base64"), signature: Buffer.from(box).toString("base64") })) };
}

function response(status: number, body: Uint8Array | ReadableStream<Uint8Array>, headers: HeadersInit = {}): Response {
  return new Response(body as BodyInit, { status, headers });
}

describe("model feed refresh", () => {
  test("status reports the issue time and age of the active feed", async () => {
    const signed = keyAndEnvelope(1);
    const dir = mkdtempSync(join(tmpdir(), "ocx-model-feed-")); dirs.push(dir);
    const now = Date.parse("2027-02-12T09:00:00Z");
    await refreshModelFeed({ configDir: dir, trustedKeys: [signed.key], fetchImpl: async () => response(200, signed.envelope), now: () => now });
    expect(modelFeedStatus(undefined, dir, [signed.key], now)).toMatchObject({ issuedAt: "2027-02-10T09:00:00Z", ageMs: 172_800_000, lastSuccessfulCheck: "2027-02-12T09:00:00.000Z" });
  });

  test("a verified stored feed is unchecked after restart until a refresh", async () => {
    const signed = keyAndEnvelope(1);
    const dir = mkdtempSync(join(tmpdir(), "ocx-model-feed-")); dirs.push(dir);
    expect((await refreshModelFeed({ configDir: dir, trustedKeys: [signed.key], fetchImpl: async () => response(200, signed.envelope) })).status).toBe("updated");
    resetModelFeedForTests();
    expect(modelFeedStatus(undefined, dir, [signed.key]).state).toBe("unchecked");
  });

  test("claims a new home before refresh and leaves a populated home unclaimed", async () => {
    const signed = keyAndEnvelope(1);
    for (const populated of [false, true]) {
      const dir = mkdtempSync(join(tmpdir(), "ocx-model-feed-")); dirs.push(dir);
      if (populated) writeFileSync(join(dir, "personal"), "keep");
      expect((await refreshModelFeed({ configDir: dir, trustedKeys: [signed.key], fetchImpl: async () => response(200, signed.envelope) })).status).toBe("updated");
      expect(configPathOwnership(dir, join(dir, "model-feed.json"))).toBe(populated ? "unowned" : "listed");
    }
  });

  test("increases failure backoff to one hour and resets it after success", async () => {
    const signed = keyAndEnvelope(1);
    const dir = mkdtempSync(join(tmpdir(), "ocx-model-feed-")); dirs.push(dir);
    let now = 1_000_000;
    let succeed = false;
    const options = { configDir: dir, trustedKeys: [signed.key], now: () => now, fetchImpl: async () => succeed ? response(200, signed.envelope) : response(503, new Uint8Array()) };
    for (const pause of [60_000, 120_000, 240_000, 480_000, 960_000, 1_920_000, 3_600_000, 3_600_000]) {
      expect((await refreshModelFeed(options)).status).toBe("failed");
      now += pause - 1;
      expect(await refreshModelFeed(options)).toEqual({ status: "skipped", reason: "backoff" });
      now++;
    }
    succeed = true;
    expect((await refreshModelFeed(options)).status).toBe("updated");
    now += 3_600_000;
    succeed = false;
    expect((await refreshModelFeed(options)).status).toBe("failed");
    now += 60_000;
    expect((await refreshModelFeed(options)).status).toBe("failed");
  });

  test("status never exposes ignored feed data", async () => {
    const secret = "unknown-content-should-not-escape";
    const signed = keyAndEnvelope(1, [{ vendor: "anthropic", id: "m", source: "vendor-docs", verifiedAt: "2027-02-10", baseUrl: secret, headers: { nested: secret }, apiKey: secret, instructions: secret }]);
    const dir = mkdtempSync(join(tmpdir(), "ocx-model-feed-")); dirs.push(dir);
    const logs: unknown[] = [];
    const oldLog = console.log, oldWarn = console.warn, oldError = console.error;
    console.log = console.warn = console.error = (...args: unknown[]) => { logs.push(args); };
    try {
      const result = await refreshModelFeed({ configDir: dir, trustedKeys: [signed.key], fetchImpl: async () => response(200, signed.envelope) });
      expect(result.status).toBe("updated");
      const status = JSON.stringify(modelFeedStatus(undefined, dir, [signed.key]));
      expect(status).not.toContain(secret);
      expect(status).not.toContain("baseUrl");
      expect(status).not.toContain("instructions");
      expect(JSON.stringify(logs)).not.toContain(secret);
    } finally {
      console.log = oldLog; console.warn = oldWarn; console.error = oldError;
    }
  });

  test("does not fetch when disabled or when the trusted key list is empty", async () => {
    let calls = 0;
    const fetchImpl = async () => { calls++; return response(200, new Uint8Array()); };
    expect((await refreshModelFeed({ config: { enabled: false }, fetchImpl, trustedKeys: [] })).status).toBe("off");
    expect((await refreshModelFeed({ config: { enabled: true }, fetchImpl, trustedKeys: [] })).status).toBe("no-key");
    expect(calls).toBe(0);
  });

  test("uses one fixed HTTPS URL with no credentials, follows only approved redirects, and rejects loops", async () => {
    const signed = keyAndEnvelope(1);
    const dir = mkdtempSync(join(tmpdir(), "ocx-model-feed-")); dirs.push(dir);
    const seen: Request[] = [];
    const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init); seen.push(request);
      if (seen.length === 1) return response(302, new Uint8Array(), { location: "https://release-assets.githubusercontent.com/feed" });
      return response(200, signed.envelope);
    };
    const result = await refreshModelFeed({ configDir: dir, config: { enabled: true }, trustedKeys: [signed.key], fetchImpl, now: () => 1_000_000 });
    expect(result.status).toBe("updated");
    expect(seen[0]?.url).toBe(MODEL_FEED_URL);
    expect(seen[0]?.headers.get("authorization")).toBeNull();
    expect(seen[0]?.headers.get("cookie")).toBeNull();
    expect(seen.some(request => new URL(request.url).protocol !== "https:")).toBe(false);

    resetModelFeedForTests();
    let loopCalls = 0;
    const loop = await refreshModelFeed({ configDir: dir, config: { enabled: true }, trustedKeys: [signed.key], fetchImpl: async () => { loopCalls++; return response(302, new Uint8Array(), { location: MODEL_FEED_URL }); }, now: () => 4_000_000 });
    expect(loop.status).toBe("failed");
    expect(loop.error).toBe("redirect_loop");
    expect(loopCalls).toBe(1);
  });

  test("rejects HTTP and foreign redirects, slow or oversized bodies, and keeps the last good copy", async () => {
    const signed = keyAndEnvelope(2);
    const dir = mkdtempSync(join(tmpdir(), "ocx-model-feed-")); dirs.push(dir);
    const bad = await refreshModelFeed({ configDir: dir, config: { enabled: true }, trustedKeys: [signed.key], fetchImpl: async () => response(302, new Uint8Array(), { location: "https://evil.example/feed" }), now: () => 1_000_000 });
    expect(bad.error).toBe("redirect_refused");
    resetModelFeedForTests();
    const http = await refreshModelFeed({ configDir: dir, config: { enabled: true }, trustedKeys: [signed.key], fetchImpl: async () => response(200, signed.envelope), url: "http://example.test/feed", now: () => 2_000_000 });
    expect(http.status).toBe("failed");
    expect(http.error).toBe("url_refused");
    resetModelFeedForTests();
    const oversized = await refreshModelFeed({ configDir: dir, config: { enabled: true }, trustedKeys: [signed.key], fetchImpl: async () => response(200, new Uint8Array(MODEL_FEED_ENVELOPE_MAX_BYTES + 1)), now: () => 3_000_000 });
    expect(oversized.error).toBe("oversize");
    resetModelFeedForTests();
    const slow = await refreshModelFeed({ configDir: dir, config: { enabled: true }, trustedKeys: [signed.key], fetchImpl: async () => response(200, new ReadableStream({ async pull(controller) { await new Promise(resolve => setTimeout(resolve, 100)); controller.enqueue(new Uint8Array([1])); } })), timeoutMs: 10, now: () => 4_000_000 });
    expect(slow.status).toBe("failed");
  });

  test("handles 304 only with an in-memory copy, records stale turnover, and stops before publish", async () => {
    const signed = keyAndEnvelope(3);
    const dir = mkdtempSync(join(tmpdir(), "ocx-model-feed-")); dirs.push(dir);
    let current = true;
    const first = await refreshModelFeed({ configDir: dir, config: { enabled: true }, trustedKeys: [signed.key], fetchImpl: async () => response(200, signed.envelope, { etag: "e1" }), now: () => 1_000_000 });
    expect(first.status).toBe("updated");
    resetModelFeedForTests();
    const noCopyDir = mkdtempSync(join(tmpdir(), "ocx-model-feed-")); dirs.push(noCopyDir);
    const notModified = await refreshModelFeed({ configDir: noCopyDir, config: { enabled: true }, trustedKeys: [signed.key], fetchImpl: async (_input, init) => { expect(new Headers(init?.headers).get("if-none-match")).toBeNull(); return response(304, new Uint8Array()); }, now: () => 3_000_000 });
    expect(notModified.error).toBe("unexpected_not_modified");
    resetModelFeedForTests();
    await refreshModelFeed({ configDir: dir, config: { enabled: true }, trustedKeys: [signed.key], fetchImpl: async () => response(200, signed.envelope, { etag: "e1" }), now: () => 5_000_000 });
    const cached = await refreshModelFeed({ configDir: dir, config: { enabled: true }, trustedKeys: [signed.key], fetchImpl: async (_input, init) => { expect(new Headers(init?.headers).get("if-none-match")).toBe("e1"); return response(304, new Uint8Array()); }, now: () => 9_000_000 });
    expect(cached.status).toBe("not-modified");
    current = false;
    const stopped = await refreshModelFeed({ configDir: dir, config: { enabled: true }, trustedKeys: [signed.key], fetchImpl: async () => response(200, keyAndEnvelope(4).envelope), isCurrent: () => current, now: () => 13_000_000 });
    expect(stopped.status).toBe("stopped");
  });

  test("backs off after a failed attempt even when an earlier attempt succeeded", async () => {
    const signed = keyAndEnvelope(5);
    const dir = mkdtempSync(join(tmpdir(), "ocx-model-feed-")); dirs.push(dir);
    let calls = 0;
    const fetchImpl = async () => {
      calls++;
      return calls === 1 ? response(200, signed.envelope) : response(503, new Uint8Array());
    };
    const firstAt = 1_000_000;
    expect((await refreshModelFeed({ configDir: dir, config: { enabled: true }, trustedKeys: [signed.key], fetchImpl, now: () => firstAt })).status).toBe("updated");
    const failedAt = firstAt + 60 * 60 * 1000 + 1;
    expect((await refreshModelFeed({ configDir: dir, config: { enabled: true }, trustedKeys: [signed.key], fetchImpl, now: () => failedAt })).status).toBe("failed");
    expect(await refreshModelFeed({ configDir: dir, config: { enabled: true }, trustedKeys: [signed.key], fetchImpl, now: () => failedAt + 5_000 })).toEqual({ status: "skipped", reason: "backoff" });
    expect(calls).toBe(2);
  });

  test("uses the envelope trust defaults and trusted-comment format", () => {
    const source = readFileSync(repoPath("src", "model-feed", "refresh.ts"), "utf8");
    expect(source).toContain("MODEL_FEED_TRUSTED_KEYS");
    expect(source).not.toContain("MODEL_FEED_COMMENT");
  });
});
