import { describe, expect, test, afterEach } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePublicKey, verifyMinisignBytes } from "../../src/update/minisign.mjs";
import {
  MODEL_FEED_ENVELOPE_SCHEMA,
  MODEL_FEED_TRUSTED_COMMENT_FORMAT,
  MODEL_FEED_TRUSTED_KEYS,
  modelFeedEnvelopeBytes,
  verifyModelFeedEnvelope,
} from "../../src/model-feed/envelope";
import {
  currentModelFeed,
  modelFeedFilePath,
  modelFeedStatus,
  resetModelFeedForTests,
  setModelFeedCheckState,
  saveModelFeedEnvelopeForTests,
} from "../../src/model-feed/reader";
import { checkModelFeedBaseline, checkPublishedModelFeedBaseline } from "../../scripts/model-feed-baseline";
import { DESKTOP_UPDATER_PUBKEY } from "../../src/desktop-update/trust";
import { removeOwnedConfigState } from "../../src/lib/config-ownership";

const modelFeedComment = (revision: number): string => MODEL_FEED_TRUSTED_COMMENT_FORMAT.replace("{revision}", String(revision));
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

function envelope(revision: number, signerInfo = signer(), comment = modelFeedComment(revision), bytes = payload(revision)): Uint8Array {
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
  test("release baseline verifies the published envelope before using its revision", () => {
    const signed = signer();
    const bytes = envelope(42, signed);
    expect(checkPublishedModelFeedBaseline(bytes, [signed.key], [signed.key.keyId], 41)).toEqual({ ok: false, message: "Set MODEL_FEED_MIN_REVISION to at least 42" });
    expect(checkPublishedModelFeedBaseline(bytes, [signed.key], [signed.key.keyId], 42).ok).toBe(true);
    const altered = JSON.parse(new TextDecoder().decode(bytes)) as { payload: string; signature: string; schema: string };
    altered.payload = Buffer.from(payload(43)).toString("base64");
    expect(checkPublishedModelFeedBaseline(new TextEncoder().encode(JSON.stringify(altered)), [signed.key], [signed.key.keyId], 43).ok).toBe(false);
  });

  test("release baseline binds key ids and published revision", () => {
    expect(checkModelFeedBaseline([], [], 1, null).ok).toBe(true);
    expect(checkModelFeedBaseline(["a"], [], 1, null).ok).toBe(false);
    expect(checkModelFeedBaseline(["a"], ["a"], 3, 4)).toEqual({ ok: false, message: "Set MODEL_FEED_MIN_REVISION to at least 4" });
    expect(checkModelFeedBaseline(["a"], ["a"], 4, 4).ok).toBe(true);
  });

  test("minisign key mismatches carry a stable error code", () => {
    const signed = signer();
    const other = signer();
    const wrapped = JSON.parse(new TextDecoder().decode(envelope(1, signed))) as { signature: string };
    try {
      verifyMinisignBytes(payload(1), wrapped.signature, other.key);
      throw new Error("expected mismatch");
    } catch (error) {
      expect((error as { code?: string }).code).toBe("MINISIGN_KEY_MISMATCH");
    }
  });

  test("accepts a valid envelope", () => {
    const signed = signer();
    const result = verifyModelFeedEnvelope(envelope(42, signed), [signed.key]);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.feed.revision).toBe(42);
  });

  test("rejects a changed payload, a wrong or missing key, another signed comment, and an oversized file", () => {
    const signed = signer();
    const other = signer();
    const tampered = JSON.parse(new TextDecoder().decode(envelope(42, signed))) as Record<string, unknown>;
    tampered.payload = Buffer.from(payload(42, "tampered")).toString("base64");
    expect(verifyModelFeedEnvelope(new TextEncoder().encode(JSON.stringify(tampered)), [signed.key]).ok).toBe(false);
    expect(verifyModelFeedEnvelope(envelope(42, signed), [other.key])).toEqual({ ok: false, error: "untrusted-key" });
    expect(verifyModelFeedEnvelope(envelope(42, signed), [])).toEqual({ ok: false, error: "no-trusted-key" });
    expect(verifyModelFeedEnvelope(envelope(42, signed, "not a model feed"), [signed.key]).ok).toBe(false);
    expect(verifyModelFeedEnvelope(envelope(42, signed, modelFeedComment(41)), [signed.key])).toEqual({ ok: false, error: "trusted-comment-mismatch" });
    expect(verifyModelFeedEnvelope(envelope(42, signed), [signed.key], { maxEnvelopeBytes: 8 }).error).toBe("envelope-too-large");
    expect(MODEL_FEED_TRUSTED_KEYS).toEqual([]);
  });

  test("checks the signature before it reads the payload", () => {
    const signed = signer();
    const garbage = new TextEncoder().encode("not a feed");
    // Correctly signed, the parser is what refuses it.
    expect(verifyModelFeedEnvelope(envelope(42, signed, modelFeedComment(42), garbage), [signed.key])).toEqual({ ok: false, error: "invalid-json" });
    // With a signature made for other bytes, the parser never gets that far.
    const swapped = JSON.parse(new TextDecoder().decode(envelope(42, signed))) as Record<string, unknown>;
    swapped.payload = Buffer.from(garbage).toString("base64");
    expect(verifyModelFeedEnvelope(new TextEncoder().encode(JSON.stringify(swapped)), [signed.key])).toEqual({ ok: false, error: "signature-invalid" });
  });

  test("two trusted keys share one revision count, and either one can publish", () => {
    const [first, second, stranger] = [signer(), signer(), signer()];
    const both = [first.key, second.key];
    const dir = tempDir();
    const save = (revision: number, by: ReturnType<typeof signer>, keys = both) => saveModelFeedEnvelopeForTests(envelope(revision, by), dir, keys);
    expect(save(5, first)).toMatchObject({ ok: true, changed: true });
    // The second key continues the count while the first is still trusted. It cannot go back.
    expect(save(4, second)).toEqual({ ok: false, error: "replay" });
    expect(save(6, second)).toMatchObject({ ok: true, changed: true });
    // Neither can the first key after that, also not after a restart.
    resetModelFeedForTests();
    expect(save(5, first)).toEqual({ ok: false, error: "replay" });
    expect(save(7, stranger)).toEqual({ ok: false, error: "untrusted-key" });
    expect(currentModelFeed(dir, both)?.revision).toBe(6);
    expect(save(7, first)).toMatchObject({ ok: true, changed: true });
    // A release that no longer trusts the first key ignores its stored feed and takes the second key's.
    resetModelFeedForTests();
    expect(currentModelFeed(dir, [second.key])).toBeNull();
    expect(save(8, first, [second.key])).toEqual({ ok: false, error: "untrusted-key" });
    expect(save(8, second, [second.key])).toMatchObject({ ok: true, changed: true });
  });

  test("does not accept the app updater's key", () => {
    const updater = decodePublicKey(Buffer.from(DESKTOP_UPDATER_PUBKEY, "base64").toString("utf8"));
    const signed = signer();
    const asUpdater = { ...signed, key: { ...signed.key, keyId: updater.keyId } };
    expect(verifyModelFeedEnvelope(envelope(42, asUpdater), [signed.key])).toEqual({ ok: false, error: "untrusted-key" });
    // Holds for the real list too, once it has a key.
    expect(MODEL_FEED_TRUSTED_KEYS.some(key => key.keyId === updater.keyId || key.fingerprint === updater.fingerprint)).toBe(false);
  });

  test("rejects another schema version in the signed comment or in the payload", () => {
    const signed = signer();
    const nextComment = modelFeedComment(42).replace("ocx.model-feed/1", "ocx.model-feed/2");
    expect(nextComment).toContain("ocx.model-feed/2");
    expect(verifyModelFeedEnvelope(envelope(42, signed, nextComment), [signed.key])).toEqual({ ok: false, error: "trusted-comment-mismatch" });
    const nextPayload = new TextEncoder().encode(new TextDecoder().decode(payload(42)).replace("ocx.model-feed/1", "ocx.model-feed/2"));
    expect(verifyModelFeedEnvelope(envelope(42, signed, modelFeedComment(42), nextPayload), [signed.key])).toEqual({ ok: false, error: "schema-unsupported" });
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
    expect(saveModelFeedEnvelopeForTests(envelope(42, signed, modelFeedComment(42), payload(42, "different")), dir, [signed.key])).toEqual({ ok: false, error: "same-revision-conflict" });
    expect(saveModelFeedEnvelopeForTests(envelope(41, signed), dir, [signed.key])).toEqual({ ok: false, error: "replay" });
    expect(saveModelFeedEnvelopeForTests(envelope(43, signed), dir, [signed.key]).changed).toBe(true);
  });

  test.each([
    ["missing", (file: string) => rmSync(file)],
    ["damaged", (file: string) => writeFileSync(file, "damaged")],
    ["older", (file: string, older: Uint8Array) => writeFileSync(file, older)],
  ])("puts the stored copy back when the file is %s and the same revision arrives", (_name, damage) => {
    const signed = signer();
    const dir = tempDir();
    const current = envelope(7, signed);
    expect(saveModelFeedEnvelopeForTests(current, dir, [signed.key]).ok).toBe(true);
    damage(modelFeedFilePath(dir), envelope(6, signed));
    expect(saveModelFeedEnvelopeForTests(current, dir, [signed.key])).toMatchObject({ ok: true, changed: false });
    resetModelFeedForTests();
    expect(currentModelFeed(dir, [signed.key])?.revision).toBe(7);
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
    setModelFeedCheckState(dir, { successfulAt: Date.now() });
    expect(modelFeedStatus({ enabled: true }, dir, [signed.key], Date.now() + 8 * 24 * 60 * 60 * 1000)).toMatchObject({ state: "stale", revision: 42 });
  });

  test("rechecks the stored revision across real Bun processes before writing", async () => {
    const signed = signer();
    const dir = tempDir();
    const ready = join(dir, "old-ready");
    const release = join(dir, "old-release");
    const childSource = `
      import { existsSync, writeFileSync } from "node:fs";
      import { decodePublicKey, verifyMinisignBytes } from ${JSON.stringify(new URL("../../src/update/minisign.mjs", import.meta.url).href)};
      import { acceptModelFeedEnvelope, currentModelFeed } from ${JSON.stringify(new URL("../../src/model-feed/reader.ts", import.meta.url).href)};
      const key = decodePublicKey(process.env.TEST_KEY_TEXT);
      const dir = process.env.TEST_DIR;
      const first = acceptModelFeedEnvelope(new Uint8Array(Buffer.from(process.env.TEST_FIRST, "base64")), { configDir: dir, trustedKeys: [key] });
      writeFileSync(process.env.TEST_READY, JSON.stringify(first));
      while (!existsSync(process.env.TEST_RELEASE)) await Bun.sleep(5);
      const result = acceptModelFeedEnvelope(new Uint8Array(Buffer.from(process.env.TEST_SECOND, "base64")), { configDir: dir, trustedKeys: [key] });
      console.log(JSON.stringify({ result, memoryRevision: currentModelFeed(dir, [key])?.revision ?? null }));
    `;
    const env = { ...process.env, TEST_KEY_TEXT: signed.keyText, TEST_DIR: dir, TEST_READY: ready, TEST_RELEASE: release,
      TEST_FIRST: Buffer.from(envelope(5, signed)).toString("base64"), TEST_SECOND: Buffer.from(envelope(6, signed)).toString("base64") };
    const older = Bun.spawn([process.execPath, "-e", childSource], { env, stdout: "pipe", stderr: "pipe" });
    try {
      for (let i = 0; i < 200 && !existsSync(ready); i++) await Bun.sleep(5);
      expect(existsSync(ready)).toBe(true);
      const newer = Bun.spawn([process.execPath, "-e", childSource.replace("const first = acceptModelFeedEnvelope(new Uint8Array(Buffer.from(process.env.TEST_FIRST, \"base64\")), { configDir: dir, trustedKeys: [key] });", "const first = acceptModelFeedEnvelope(new Uint8Array(Buffer.from(process.env.TEST_NEWER, \"base64\")), { configDir: dir, trustedKeys: [key] });").replace("while (!existsSync(process.env.TEST_RELEASE)) await Bun.sleep(5);", "" ).replace("console.log(JSON.stringify(acceptModelFeedEnvelope(new Uint8Array(Buffer.from(process.env.TEST_SECOND, \"base64\")), { configDir: dir, trustedKeys: [key] }));", "console.log(JSON.stringify(first));")], {
        env: { ...env, TEST_NEWER: Buffer.from(envelope(7, signed)).toString("base64") }, stdout: "pipe", stderr: "pipe",
      });
      await newer.exited;
      writeFileSync(release, "release");
      await older.exited;
      const output = await new Response(older.stdout).text();
      expect(JSON.parse(output)).toEqual({ result: { ok: false, error: "replay" }, memoryRevision: 7 });
      const stored = verifyModelFeedEnvelope(new Uint8Array(readFileSync(modelFeedFilePath(dir))), [signed.key]);
      expect(stored.ok && stored.feed.revision).toBe(7);
    } finally {
      older.kill();
    }
  });

  test("uninstall removes the owned model-feed file from the OpenCodex home", () => {
    const signed = signer();
    const dir = tempDir();
    const previous = process.env.OPENCODEX_HOME;
    process.env.OPENCODEX_HOME = dir;
    try {
      expect(saveModelFeedEnvelopeForTests(envelope(9, signed), dir, [signed.key]).ok).toBe(true);
      expect(existsSync(modelFeedFilePath(dir))).toBe(true);
      expect(removeOwnedConfigState(dir)).toMatchObject({ status: "removed" });
      expect(existsSync(modelFeedFilePath(dir))).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previous;
    }
  });

  test("fails without writing while another process holds the mutation lock", async () => {
    const signed = signer();
    const dir = tempDir();
    expect(saveModelFeedEnvelopeForTests(envelope(5, signed), dir, [signed.key]).ok).toBe(true);
    const ready = join(dir, "lock-ready");
    const release = join(dir, "lock-release");
    const holderSource = `
      import { existsSync, writeFileSync } from "node:fs";
      import { withConfigMutationLockSync } from ${JSON.stringify(new URL("../../src/config/mutation-lock.ts", import.meta.url).href)};
      withConfigMutationLockSync(() => {
        writeFileSync(process.env.TEST_READY, "ready");
        while (!existsSync(process.env.TEST_RELEASE)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }, process.env.TEST_DIR);
    `;
    const writerSource = `
      import { decodePublicKey, verifyMinisignBytes } from ${JSON.stringify(new URL("../../src/update/minisign.mjs", import.meta.url).href)};
      import { acceptModelFeedEnvelope } from ${JSON.stringify(new URL("../../src/model-feed/reader.ts", import.meta.url).href)};
      const key = decodePublicKey(process.env.TEST_KEY_TEXT);
      console.log(JSON.stringify(acceptModelFeedEnvelope(new Uint8Array(Buffer.from(process.env.TEST_ENVELOPE, "base64")), { configDir: process.env.TEST_DIR, trustedKeys: [key] })));
    `;
    const env = { ...process.env, TEST_DIR: dir, TEST_READY: ready, TEST_RELEASE: release, TEST_KEY_TEXT: signed.keyText,
      TEST_ENVELOPE: Buffer.from(envelope(6, signed)).toString("base64") };
    const holder = Bun.spawn([process.execPath, "-e", holderSource], { env, stdout: "pipe", stderr: "pipe" });
    try {
      for (let i = 0; i < 200 && !existsSync(ready); i++) await Bun.sleep(5);
      expect(existsSync(ready)).toBe(true);
      const writer = Bun.spawn([process.execPath, "-e", writerSource], { env, stdout: "pipe", stderr: "pipe" });
      await writer.exited;
      expect(JSON.parse(await new Response(writer.stdout).text())).toEqual({ ok: false, error: "write-failed" });
      writeFileSync(release, "release");
      await holder.exited;
      const stored = verifyModelFeedEnvelope(new Uint8Array(readFileSync(modelFeedFilePath(dir))), [signed.key]);
      expect(stored.ok && stored.feed.revision).toBe(5);
    } finally {
      writeFileSync(release, "release");
      holder.kill();
    }
  });
});
