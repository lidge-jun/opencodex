import { afterEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { connect } from "node:net";
import { join, relative } from "node:path";
import type { Server } from "bun";
import {
  CHILD_ACP_QUOTA_FRESH_MS, CHILD_ACP_QUOTA_SCHEMA, childAcpQuotaProof, createChildAcpQuotaBook, decodeChildAcpQuota, LINK_RELAY_ACP_QUOTA_HEADER,
  LINK_RELAY_ACP_QUOTA_PROOF_HEADER, MAX_CHILD_ACP_QUOTA_BYTES, MAX_CHILD_ACP_QUOTA_LINKS, readChildAcpQuota, type ChildAcpQuotaAdvert,
} from "../../src/link/child-quota-advert";
import { LINK_RELAY_AUTH_PATH, LINK_RELAY_AUTH_VERSION, LINK_RELAY_PROBE_HEADER, linkRelayProof } from "../../src/link/relay-auth";
import { createLinkRelaySessions, type LinkRelaySessionOptions } from "../../src/server/index/link-relay-sessions";
import { fixturePath, repoPath } from "../helpers/repo-root";

// P16-01: the Home's reader of the quota an ocx-child signs onto its relay-auth challenge.

interface Vector { name: string; fingerprint: string; keyId: string; linkId: string; nonce: string; callerProof: string; header: string; proof: string; payload: ChildAcpQuotaAdvert }
/** Printed by the encoder, proof and payload type of native/ocx-child; the first case is acp_integration.rs's own sample. */
const VECTORS = JSON.parse(readFileSync(fixturePath("link", "link-acp-quota-advert.json"), "utf8")) as {
  schema: string; maxBytes: number; headerName: string; proofHeaderName: string; cases: Vector[] };
const SAMPLE = VECTORS.cases[0]!;

const encode = (value: unknown): string => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");
const sign = (vector: Vector, encoded: string): string => childAcpQuotaProof(vector.fingerprint, vector.keyId, vector.linkId, vector.nonce, encoded)!;
const read = (vector: Vector, headers: HeadersInit) => readChildAcpQuota(new Headers(headers), vector.fingerprint, vector.keyId, vector.linkId, vector.nonce);
const advert = (over: Record<string, unknown> = {}): ChildAcpQuotaAdvert => ({ ...SAMPLE.payload, ...over }) as ChildAcpQuotaAdvert;

describe("the ocx-child wire format", () => {
  test("header names, schema version and size limit are the ones ocx-child writes", () => {
    expect([LINK_RELAY_ACP_QUOTA_HEADER, LINK_RELAY_ACP_QUOTA_PROOF_HEADER, CHILD_ACP_QUOTA_SCHEMA, MAX_CHILD_ACP_QUOTA_BYTES])
      .toEqual([VECTORS.headerName, VECTORS.proofHeaderName, VECTORS.schema, VECTORS.maxBytes]);
    const rust = readFileSync(repoPath("native", "ocx-child", "src", "link_ws_advert.rs"), "utf8") + readFileSync(repoPath("native", "ocx-child", "src", "acp_quota.rs"), "utf8");
    for (const literal of [LINK_RELAY_ACP_QUOTA_HEADER, LINK_RELAY_ACP_QUOTA_PROOF_HEADER, CHILD_ACP_QUOTA_SCHEMA]) expect(rust).toContain(`"${literal}"`);
    expect(rust).toContain("MAX_ACP_QUOTA_ADVERT_BYTES: usize = 4096");
    expect(rust).toContain('b"opencodex-link-acp-quota-v1\\0"');
  });

  test.each(VECTORS.cases.map(vector => [vector.name, vector] as const))("reads what Rust wrote: %s", (_name, vector) => {
    expect(linkRelayProof(vector.fingerprint, "caller", vector.keyId, vector.linkId, vector.nonce)).toBe(vector.callerProof);
    expect(sign(vector, vector.header)).toBe(vector.proof);
    expect(decodeChildAcpQuota(vector.header)).toEqual(vector.payload);
    expect(read(vector, { [LINK_RELAY_ACP_QUOTA_HEADER]: vector.header, [LINK_RELAY_ACP_QUOTA_PROOF_HEADER]: vector.proof })).toEqual(vector.payload);
  });

  test("the first vector is the sample of native/ocx-child/tests/acp_integration.rs", () => {
    const rust = readFileSync(repoPath("native", "ocx-child", "tests", "acp_integration.rs"), "utf8");
    for (const value of [SAMPLE.keyId, SAMPLE.linkId, SAMPLE.nonce, ...SAMPLE.payload.groups.flatMap(group => [group.name, ...group.buckets.map(bucket => bucket.id)])]) {
      expect(rust).toContain(`"${value}"`);
    }
    expect(rust).toContain("sample_quota(0.8, 0.45, 1_796_000_000_000)");
    expect(SAMPLE.payload.groups.map(group => group.buckets[0]!.remainingFraction)).toEqual([0.8, 0.45]);
  });
});

describe("a signed payload is still held to the schema", () => {
  const group = SAMPLE.payload.groups[0]!, bucket = group.buckets[0]!;
  const withBucket = (over: Record<string, unknown>) => advert({ groups: [{ ...group, buckets: [{ ...bucket, ...over }] }] });
  test.each<[string, unknown]>([
    ["not JSON", "{"],
    ["not an object", []],
    ["a later schema version", advert({ schema: "ocx.child.acp_quota/2" })],
    ["no schema", { ...SAMPLE.payload, schema: undefined }],
    ["an unknown field", advert({ email: "someone" })],
    ["an unknown status", advert({ status: "great" })],
    ["an unknown source", advert({ source: "guess" })],
    ["an empty provider", advert({ provider: "" })],
    ["a long provider", advert({ provider: "p".repeat(65) })],
    ["a negative check time", advert({ checkedAtMs: -1 })],
    ["groups beside a failed status", advert({ status: "error" })],
    ["nine groups", advert({ groups: Array.from({ length: 9 }, () => ({ ...group, buckets: [] })) })],
    ["nine buckets", advert({ groups: [{ ...group, buckets: Array.from({ length: 9 }, () => bucket) }] })],
    ["a control character in a name", advert({ groups: [{ ...group, name: "a\u001b[31m" }] })],
    ["a lone surrogate", advert({ groups: [{ ...group, name: "\ud800" }] })],
    ["a long detail", advert({ detail: "d".repeat(161) })],
    ["a non-boolean informational mark", advert({ groups: [{ ...group, informational: 1 }] })],
    ["an unknown window", withBucket({ window: "monthly" })],
    ["an empty bucket id", withBucket({ id: "" })],
    ["more than everything left", withBucket({ remainingFraction: 1.01 })],
    ["less than nothing left", withBucket({ remainingFraction: -0.01 })],
    ["a reset no date can name", withBucket({ resetAtMs: 8_640_000_000_000_001 })],
  ])("%s is refused", (_name, payload) => {
    const encoded = encode(payload);
    expect(decodeChildAcpQuota(encoded)).toBeNull();
    expect(read(SAMPLE, { [LINK_RELAY_ACP_QUOTA_HEADER]: encoded, [LINK_RELAY_ACP_QUOTA_PROOF_HEADER]: sign(SAMPLE, encoded) })).toBeNull();
  });

  test("the accepted edges: 80 wide characters, null options, no groups field", () => {
    expect(decodeChildAcpQuota(encode(advert({ groups: [{ ...group, name: "🚀".repeat(80) }] })))?.groups[0]!.name).toBe("🚀".repeat(80));
    const { groups: _groups, ...rest } = SAMPLE.payload;
    expect(decodeChildAcpQuota(encode({ ...rest, source: null, detail: null }))).toEqual({ schema: CHILD_ACP_QUOTA_SCHEMA, provider: "antigravity", status: "ok",
      checkedAtMs: 1_796_000_000_000, groups: [] });
  });

  test("padding, a dangling character, stray bits and invalid UTF-8 are refused as in Rust", () => {
    expect(decodeChildAcpQuota(SAMPLE.header + "=")).toBeNull();
    expect(decodeChildAcpQuota("")).toBeNull();
    // Both decode to the same bytes in Node; only one of them is canonical.
    const json = JSON.stringify(advert({ detail: "x" }));
    const canonical = encode(json.length % 3 === 0 ? json.replace('"x"', '"xy"') : json);
    expect(decodeChildAcpQuota(canonical)).not.toBeNull();
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const stray = canonical.slice(0, -1) + alphabet[alphabet.indexOf(canonical.at(-1)!) + 1]!;
    expect(Buffer.from(stray, "base64url").equals(Buffer.from(canonical, "base64url"))).toBe(true);
    expect(decodeChildAcpQuota(stray)).toBeNull();
    const bytes = Buffer.from(JSON.stringify(advert({ detail: "x" })));
    bytes[bytes.lastIndexOf("x")] = 0xff;
    expect(decodeChildAcpQuota(bytes.toString("base64url"))).toBeNull();
  });
});

describe("on a Home's link listener", () => {
  let server: Server<unknown> | undefined;
  afterEach(() => { server?.stop(true); server = undefined; });

  function home(options: Partial<LinkRelaySessionOptions> = {}, now: () => number = Date.now) {
    const book = createChildAcpQuotaBook(now);
    const sessions = createLinkRelaySessions({ acpQuotas: book, fingerprints: (keyId, linkId) => keyId === SAMPLE.keyId && linkId === SAMPLE.linkId ? [SAMPLE.fingerprint] : [],
      websocketAdvertised: () => true, homeFeatures: () => ["link-request-zstd/1"], ...options });
    server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req, srv) => sessions.dispatch(req, srv, async () => new Response("no", { status: 500 })) });
    return { book, port: server.port! };
  }

  /** A raw request, so a header can be sent twice as a hostile Child would. Returns the whole answer without its Date. */
  async function challenge(port: number, headers: ReadonlyArray<readonly [string, string]>, query: Partial<Record<"key" | "link" | "nonce" | "proof", string>> = {}): Promise<string> {
    const q = new URLSearchParams({ version: LINK_RELAY_AUTH_VERSION, key: query.key ?? SAMPLE.keyId, link: query.link ?? SAMPLE.linkId, nonce: query.nonce ?? SAMPLE.nonce,
      proof: query.proof ?? SAMPLE.callerProof });
    // A probe reserves nothing, so one nonce can be asked again and every answer compared byte for byte.
    const lines = [`GET ${LINK_RELAY_AUTH_PATH}?${q} HTTP/1.1`, "Host: 127.0.0.1", "Connection: close", `${LINK_RELAY_PROBE_HEADER}: 1`, ...headers.map(([name, value]) => `${name}: ${value}`), "", ""];
    return new Promise((resolve, reject) => {
      const socket = connect(port, "127.0.0.1", () => { socket.write(lines.join("\r\n")); });
      let text = "";
      socket.setEncoding("utf8").on("data", chunk => { text += String(chunk); }).on("error", reject).on("close", () => resolve(text.replace(/^date:.*\r\n/im, "")));
    });
  }

  const Q = LINK_RELAY_ACP_QUOTA_HEADER, P = LINK_RELAY_ACP_QUOTA_PROOF_HEADER;
  const signed = (payload: unknown): Array<[string, string]> => { const encoded = encode(payload); return [[Q, encoded], [P, sign(SAMPLE, encoded)]]; };
  const wrongNonce = childAcpQuotaProof(SAMPLE.fingerprint, SAMPLE.keyId, SAMPLE.linkId, "c".repeat(64), SAMPLE.header)!;
  // Valid in every way but its size, and signed without the module's own size check.
  const huge = encode(advert({ groups: Array.from({ length: 8 }, () => ({ ...SAMPLE.payload.groups[0]!, buckets: Array.from({ length: 8 }, () => ({ id: "b".repeat(80), window: "weekly", remainingFraction: 1 })) })) }));
  const hugeProof = createHmac("sha256", Buffer.from(SAMPLE.fingerprint, "hex"))
    .update(["opencodex-link-acp-quota-v1", SAMPLE.keyId, SAMPLE.linkId, SAMPLE.nonce, huge].join("\0")).digest("hex");

  test("a verified advert is recorded and the answer does not change", async () => {
    const { book, port } = home();
    const plain = await challenge(port, []);
    expect(plain).toStartWith("HTTP/1.1 204");
    expect(plain.toLowerCase()).toContain("x-opencodex-link-proof: ");
    expect(book.status(SAMPLE.linkId, Date.now())).toBeNull();
    expect(await challenge(port, [[Q, SAMPLE.header], [P, SAMPLE.proof]])).toBe(plain);
    expect(book.status(SAMPLE.linkId, Date.now())).toMatchObject({ provider: "antigravity", status: "ok", groups: SAMPLE.payload.groups, fresh: true });
  });

  test.each<[string, Array<[string, string]>]>([
    ["a wrong proof", [[Q, SAMPLE.header], [P, "0".repeat(64)]]],
    ["a malformed proof", [[Q, SAMPLE.header], [P, "nope"]]],
    ["no proof", [[Q, SAMPLE.header]]],
    ["a proof without a quota", [[P, SAMPLE.proof]]],
    ["a proof for another nonce", [[Q, SAMPLE.header], [P, wrongNonce]]],
    ["a tampered quota", [[Q, SAMPLE.header.replace(/.$/, "A")], [P, SAMPLE.proof]]],
    ["the quota header twice", [[Q, SAMPLE.header], [Q, SAMPLE.header], [P, SAMPLE.proof]]],
    ["the proof header twice", [[Q, SAMPLE.header], [P, SAMPLE.proof], [P, SAMPLE.proof]]],
    ["more than 4,096 bytes under a matching HMAC", [[Q, huge], [P, hugeProof]]],
    ["malformed JSON", signed("{\"schema\":")],
    ["an unknown schema version", signed(advert({ schema: "ocx.child.acp_quota/2" }))],
  ])("%s drops the quota alone: same 204, earlier report kept", async (_name, headers) => {
    const { book, port } = home();
    const plain = await challenge(port, []);
    expect(await challenge(port, headers)).toBe(plain);
    expect(plain).toStartWith("HTTP/1.1 204");
    expect(book.status(SAMPLE.linkId, Date.now())).toBeNull();
    await challenge(port, [[Q, SAMPLE.header], [P, SAMPLE.proof]]);
    const kept = book.status(SAMPLE.linkId, 0);
    expect(await challenge(port, headers)).toBe(plain);
    expect(book.status(SAMPLE.linkId, 0)).toEqual(kept);
  });

  test("4,096 bytes is the last accepted size", () => {
    expect(huge.length).toBeGreaterThan(MAX_CHILD_ACP_QUOTA_BYTES);
    expect(huge.length).toBeLessThan(12_000); // inside Bun's header limit, so the size check is what refuses it
    const proofOf = (length: number) => childAcpQuotaProof(SAMPLE.fingerprint, SAMPLE.keyId, SAMPLE.linkId, SAMPLE.nonce, "A".repeat(length));
    expect(proofOf(MAX_CHILD_ACP_QUOTA_BYTES)).not.toBeNull();
    expect(proofOf(MAX_CHILD_ACP_QUOTA_BYTES + 1)).toBeNull();
  });

  test("the quota is never read before the caller proof verified", async () => {
    let recorded = 0;
    const { port } = home({ acpQuotas: { record() { recorded += 1; } } });
    const quota: Array<[string, string]> = [[Q, SAMPLE.header], [P, SAMPLE.proof]];
    expect(await challenge(port, quota, { proof: "0".repeat(64) })).toStartWith("HTTP/1.1 404");
    expect(await challenge(port, quota, { link: "lnk_ffffffffffffffff" })).toStartWith("HTTP/1.1 404");
    expect(recorded).toBe(0);
    expect(await challenge(port, quota)).toStartWith("HTTP/1.1 204");
    expect(recorded).toBe(1);
  });

  test("a book that throws never refuses the challenge", async () => {
    const { port } = home({ acpQuotas: { record() { throw new Error("full"); } } });
    expect(await challenge(port, [[Q, SAMPLE.header], [P, SAMPLE.proof]])).toStartWith("HTTP/1.1 204");
  });
});

describe("the Home's book", () => {
  test("freshness counts from the Home's receipt, whatever the Child's clock says", () => {
    let now = 1_000_000_000_000;
    const book = createChildAcpQuotaBook(() => now);
    for (const checkedAtMs of [0, 8_000_000_000_000_000]) {
      book.record("lnk_a", advert({ checkedAtMs }));
      expect(book.status("lnk_a", now)).toMatchObject({ receivedAt: now, ageMs: 0, fresh: true });
      expect(book.status("lnk_a", now + CHILD_ACP_QUOTA_FRESH_MS)).toMatchObject({ ageMs: CHILD_ACP_QUOTA_FRESH_MS, fresh: true });
      expect(book.status("lnk_a", now + CHILD_ACP_QUOTA_FRESH_MS + 1)).toMatchObject({ fresh: false });
      // The Home's clock was set back: the age is unknown, so the report is not called current.
      expect(book.status("lnk_a", now - 1)).toMatchObject({ ageMs: 0, fresh: false });
      expect(JSON.stringify(book.status("lnk_a", now))).not.toContain("checkedAt");
      now += 1_000;
    }
  });

  test("one entry per link, the newest; the caller cannot change it through what it reads", () => {
    const book = createChildAcpQuotaBook(() => 5);
    book.record("lnk_a", advert());
    book.record("lnk_a", advert({ status: "needs_login", source: undefined, groups: [] }));
    expect(book.status("lnk_a", 5)).toEqual({ provider: "antigravity", status: "needs_login", source: null, detail: null, groups: [], receivedAt: 5, ageMs: 0, fresh: true });
    book.record("lnk_a", advert());
    book.status("lnk_a", 5)!.groups[0]!.name = "changed";
    expect(book.status("lnk_a", 5)!.groups[0]!.name).toBe("Gemini Models");
  });

  test(`at most ${MAX_CHILD_ACP_QUOTA_LINKS} links: the least recently reported one goes`, () => {
    const book = createChildAcpQuotaBook(() => 1);
    for (let i = 0; i < MAX_CHILD_ACP_QUOTA_LINKS; i += 1) book.record(`lnk_${i}`, advert());
    book.record("lnk_0", advert());
    book.record("lnk_new", advert());
    expect(book.status("lnk_1", 1)).toBeNull();
    for (const kept of ["lnk_0", "lnk_2", "lnk_new"]) expect(book.status(kept, 1)).not.toBeNull();
  });

  test("a forgotten link has nothing left", () => {
    const book = createChildAcpQuotaBook(() => 1);
    book.record("lnk_a", advert()); book.record("lnk_b", advert());
    book.forget("lnk_a");
    expect(book.status("lnk_a", 1)).toBeNull();
    expect(book.status("lnk_b", 1)).not.toBeNull();
    book.record("lnk_a", advert());
    book.retain(new Set(["lnk_a", "lnk_never"]));
    expect(book.status("lnk_a", 1)).not.toBeNull();
    expect(book.status("lnk_b", 1)).toBeNull();
  });
});

test("display only: no routing, admission or account-selection module names the advert or its status field", () => {
  const importers: string[] = [], readers: string[] = [];
  for (const entry of readdirSync(repoPath("src"), { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.tsx?$/.test(entry.name)) continue;
    const path = join(entry.parentPath, entry.name), source = readFileSync(path, "utf8");
    const name = relative(repoPath("src"), path).replaceAll("\\", "/");
    if (source.includes("child-quota-advert\"")) importers.push(name);
    if (/\b(?:childAcpQuota|acpQuotas?)\b/.test(source)) readers.push(name);
  }
  expect(importers.sort()).toEqual(["cli/link-status-child.ts", "link/status-projection.ts", "server/index/link-listener.ts", "server/index/link-relay-sessions.ts",
    "server/index/optional-listeners.ts", "server/management/link-route-state.ts"]);
  expect(readers.sort()).toEqual(["cli/capabilities-base.ts", "cli/link-status-child.ts", "link/child-quota-advert.ts", "link/status-projection.ts",
    "server/index/link-listener.ts", "server/index/link-relay-sessions.ts", "server/index/optional-listeners.ts",
    "server/management/link-child-ops-routes.ts", "server/management/link-route-state.ts"]);
});
