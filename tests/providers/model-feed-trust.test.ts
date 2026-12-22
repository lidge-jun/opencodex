import { describe, expect, test, afterEach } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePublicKey } from "../../src/update/minisign.mjs";
import {
  MODEL_FEED_ENVELOPE_SCHEMA,
  MODEL_FEED_TRUSTED_KEYS,
  modelFeedEnvelopeBytes,
  verifyModelFeedEnvelope,
} from "../../src/model-feed/envelope";
import {
  currentModelFeed,
  modelFeedFilePath,
  modelFeedStatus,
  resetModelFeedForTests,
  saveModelFeedEnvelopeForTests,
} from "../../src/model-feed/reader";

const MODEL_FEED_COMMENT = (revision: number): string => `OpenCodex model feed ocx.model-feed/1 revision ${revision}`;
const dirs: string[] = [];

function payload(revision: number, id = "claude-opus-5-9"): Uint8Array {
  return new TextEncoder().encode(JSON.stringify({
    schema: "ocx.model-feed/1",
    revision,
    issuedAt: "2027-02-10T09:00:00Z",
    models: [{ vendor: "anthropic", id, source: "vendor-docs", verifiedAt: "2027-02-10" }],
    prices: [],
  }));
}

function signer() {
  const pair = generateKeyPairSync("ed25519");
  const raw = Buffer.from(pair.publicKey.export({ format: "der", type: "spki" })).subarray(-32);
  const keyId = raw.subarray(0, 8);
  const publicPacket = Buffer.concat([Buffer.from("Ed"), keyId, raw]);
  const publicText = `untrusted comment: minisign public key: test\n${publicPacket.toString("base64")}\n`;
  return { pair, key: decodePublicKey(publicText), keyText: publicText };
}

function envelope(revision: number, signerInfo = signer(), comment = MODEL_FEED_COMMENT(revision), bytes = payload(revision)): Uint8Array {
  const digest = createHash("blake2b512").update(bytes).digest();
  const signature = sign(null, digest, signerInfo.pair.privateKey);
  const packet = Buffer.concat([Buffer.from("ED"), Buffer.from(signerInfo.key.keyId, "hex"), signature]);
  const commentSignature = sign(null, Buffer.concat([signature, Buffer.from(comment)]), signerInfo.pair.privateKey);
  const box = [
    "untrusted comment: signature",
    packet.toString("base64"),
    `trusted comment: ${comment}`,
    commentSignature.toString("base64"),
  ].join("\n") + "\n";
  return new TextEncoder().encode(JSON.stringify({
    schema: MODEL_FEED_ENVELOPE_SCHEMA,
    payload: Buffer.from(bytes).toString("base64"),
    signature: Buffer.from(box).toString("base64"),
  }));
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ocx-model-feed-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  resetModelFeedForTests();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("model feed envelope trust", () => {
  test("accepts a valid envelope and parses only after minisign verification", () => {
    const signed = signer();
    const result = verifyModelFeedEnvelope(envelope(42, signed), [signed.key]);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.feed.revision).toBe(42);
  });

  test("rejects tampering, a wrong key, the updater key, and an invalid trusted comment", () => {
    const signed = signer();
    const other = signer();
    const tampered = JSON.parse(new TextDecoder().decode(envelope(42, signed))) as Record<string, unknown>;
    tampered.payload = Buffer.from(payload(42, "tampered")).toString("base64");
    expect(verifyModelFeedEnvelope(new TextEncoder().encode(JSON.stringify(tampered)), [signed.key]).ok).toBe(false);
    expect(verifyModelFeedEnvelope(envelope(42, signed), [other.key])).toEqual({ ok: false, error: "untrusted-key" });
    expect(verifyModelFeedEnvelope(envelope(42, signed), [])).toEqual({ ok: false, error: "no-trusted-key" });
    expect(verifyModelFeedEnvelope(envelope(42, signed, "not a model feed"), [signed.key]).ok).toBe(false);
    expect(verifyModelFeedEnvelope(envelope(42, signed, MODEL_FEED_COMMENT(41)), [signed.key])).toEqual({ ok: false, error: "trusted-comment-mismatch" });
    expect(verifyModelFeedEnvelope(envelope(42, signed), [signed.key], { maxEnvelopeBytes: 8 }).error).toBe("envelope-too-large");
    expect(MODEL_FEED_TRUSTED_KEYS).toEqual([]);
  });
});

describe("model feed storage and synchronous reader", () => {
  test("keeps the higher revision, refuses replay and same-revision byte conflicts", () => {
    const signed = signer();
    const dir = tempDir();
    expect(saveModelFeedEnvelopeForTests(envelope(42, signed), dir, [signed.key]).ok).toBe(true);
    const before = readFileSync(modelFeedFilePath(dir));
    expect(saveModelFeedEnvelopeForTests(envelope(42, signed), dir, [signed.key])).toMatchObject({ ok: true, changed: false });
    expect(readFileSync(modelFeedFilePath(dir))).toEqual(before);
    expect(saveModelFeedEnvelopeForTests(envelope(42, signed, MODEL_FEED_COMMENT(42), payload(42, "different")), dir, [signed.key])).toEqual({ ok: false, error: "same-revision-conflict" });
    expect(saveModelFeedEnvelopeForTests(envelope(41, signed), dir, [signed.key])).toEqual({ ok: false, error: "replay" });
    expect(saveModelFeedEnvelopeForTests(envelope(43, signed), dir, [signed.key]).changed).toBe(true);
  });

  test("treats damaged and symlinked files as no copy, and isolates config directories", () => {
    const signed = signer();
    const first = tempDir();
    const second = tempDir();
    expect(saveModelFeedEnvelopeForTests(envelope(42, signed), first, [signed.key]).ok).toBe(true);
    writeFileSync(modelFeedFilePath(second), "damaged");
    expect(currentModelFeed(second, [signed.key])).toBeNull();
    const link = join(second, "link");
    symlinkSync(modelFeedFilePath(first), link);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(currentModelFeed(second, [signed.key], link)).toBeNull();
    expect(currentModelFeed(first, [signed.key])?.revision).toBe(42);
    expect(currentModelFeed(second, [signed.key])).toBeNull();
  });

  test("writes owner-only storage and reports no-key without using a stored copy", () => {
    const signed = signer();
    const dir = tempDir();
    expect(saveModelFeedEnvelopeForTests(envelope(42, signed), dir, [signed.key]).ok).toBe(true);
    expect(lstatSync(modelFeedFilePath(dir)).mode & 0o777).toBe(0o600);
    expect(currentModelFeed(dir, [])).toBeNull();
    expect(modelFeedStatus({ enabled: true }, dir, [])).toMatchObject({ state: "no-key", revision: null });
    expect(modelFeedStatus({ enabled: false }, dir, [signed.key]).state).toBe("off");
    expect(modelFeedStatus({ enabled: true }, dir, [signed.key], Date.now() + 8 * 24 * 60 * 60 * 1000)).toMatchObject({ state: "stale", revision: 42 });
  });
});
