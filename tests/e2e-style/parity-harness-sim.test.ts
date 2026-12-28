import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { namespaceUnavailableReason } from "../../native/ocx-e2e/drive/network";
import { repoPath } from "../helpers/repo-root";
import { SCENARIOS } from "../../scripts/ci/native-parity";
import { parseCliArgs } from "../../native/ocx-e2e/verifier/run-m1";
import { startUpstreamServer } from "../../native/ocx-e2e/upstream/server";
import { judge } from "../../native/ocx-e2e/compare/judge";
import { caseSchema } from "../../native/ocx-e2e/schema";

// SHA-256 prefixes captured from ec8bdaf993 dispatchScenario for the M1 requests.
// Hash status, ordered headers, end, and the byte stream interleaved with gate names.
test("the twelve scripts preserve PH05 replies, byte for byte, and aliases", async () => {
  const { cases } = await import("../../native/ocx-e2e/sim/cases");
  const { parts } = await import("../../native/ocx-e2e/sim/playback");
  expect([...cases.keys()]).toEqual([...SCENARIOS]);
  const hashes = [...cases.values()].map(({ value }) => {
    const hash = createHash("sha256");
    for (const { script } of Object.values(value.upstreams)) for (const { reply } of script) {
      hash.update(JSON.stringify([reply.status, reply.headers, reply.end ?? "complete"]));
      for (const part of parts(reply.body)) hash.update(part);
    }
    return hash.digest("hex").slice(0, 16);
  });
  expect(hashes).toEqual([
    "84eee40926d90ef3", "53d90122c4146851", "fdd687e33613a4c4", "f6485628888e132b",
    "f51582c47bb514a8", "f3726a36e8fe6063", "3b6431bd529af46c", "79b1e0f38f230715",
    "eeeb6f22ff4ad0ec", "d89d36c973aeafd1", "8e338cdecb227ca0", "29cee0e431e70a4e",
  ]);
  const spec = structuredClone(cases.get("R07A")!.value);
  const reply = spec.upstreams.p1!.script[0]!.reply;
  expect(reply.end).toBe("fin");
  expect(caseSchema.safeParse(spec).success).toBe(true);
  Object.assign(reply, { end: "unknown" });
  expect(caseSchema.safeParse(spec).success).toBe(false);
});

test.each([false, true])("gate requires a client delta through the relay (buffering=%s)", async (buffering) => {
  const { driveTurns } = await import("../../native/ocx-e2e/verifier/turns");
  const { cases } = await import("../../native/ocx-e2e/sim/cases");
  const upstream = await startUpstreamServer({ initialScenario: "R01" });
  const controller = new AbortController();
  const relay = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const response = await fetch(upstream.baseUrl + "/p1/v1/responses", { method: "POST", body: await req.text(), signal: controller.signal });
    return new Response(buffering ? await response.arrayBuffer() : response.body, { headers: { "content-type": "text/event-stream" } });
  }, error: () => new Response(null, { status: 502 }) });
  try {
    const result = driveTurns(relay.url.origin, upstream.baseUrl, cases.get("R01")!, 600);
    if (buffering) await expect(result).rejects.toThrow(/gate.*r01_completion/);
    else expect((await result)[0]?.sse?.textConcat).toBe("first second");
    const names = upstream.timeline.events.map((event) => event.name);
    expect(names).toContain("d1.request");
    if (buffering) expect(names).not.toContain("gate:r01_completion");
    else {
      expect(names).toContain("t1.delta:first");
      expect(names.indexOf("t1.delta:first")).toBeLessThan(names.indexOf("gate:r01_completion"));
    }
  } finally {
    controller.abort();
    await relay.stop(true);
    await upstream.close();
  }
});

test.each(["R07A", "R07B", "R07C"])("%s has the specified TCP ending after fragmented Expect and chunked upload", async (id) => {
  const server = await startUpstreamServer({ initialScenario: id });
  try {
    const socket = connect(server.port, "127.0.0.1");
    let raw = "", reset = false, fin = false, sent = false, released = false;
    await new Promise<void>((resolve, reject) => {
      socket.setTimeout(2000, () => { socket.destroy(); reject(new Error("wire timeout")); });
      socket.on("end", () => { fin = true; });
      socket.on("error", (error: NodeJS.ErrnoException) => { if (error.code === "ECONNRESET") reset = true; else reject(error); });
      socket.on("close", () => resolve());
      socket.on("data", (bytes) => {
        raw += bytes.toString();
        if (!sent && raw.includes("100 Continue\r\n\r\n")) {
          sent = true;
          socket.write("1\r\n{\r\n1\r\n}\r\n0\r\n\r\n");
        }
        if (!released && /before-(reset|rst)/.test(raw)) {
          released = true;
          server.release(id === "R07A" ? "r07a_close" : "r07c_rst");
        }
      });
      socket.write("POST /p1/v1/responses HTTP/1.1\r\nHost: local\r\nX-Tag: a\r\nx-T");
      setTimeout(() => socket.write("ag: b\r\nTransfer-Encoding: chunked\r\nExpect: 100-continue\r\n\r\n"), 10);
    });
    expect([sent, fin, reset, raw.endsWith("\r\n0\r\n\r\n")]).toEqual([true, id !== "R07C", id === "R07C", id === "R07B"]);
    const req = server.inspect().dispatches[0]!;
    expect(req.rawHeaders.slice(1, 3)).toEqual([["X-Tag", "a"], ["x-Tag", "b"]]);
    expect(req.bodyBase64).toBe("e30=");
  } finally { await server.close(); }
});

test("--ledger routes only four text classes through the PH05 judge and fails closed", async () => {
  const root = mkdtempSync(join(tmpdir(), "ocx-ledger-"));
  try {
    const args = parseCliArgs(["--engine-b", "rust", "--ledger", root, "--cases", "R01"]);
    const { readRunLedger } = await import("../../native/ocx-e2e/verifier/ledger");
    const file = join(root, "sample.json");
    const entry = { v: 1, id: "sample", class: "runtime-text", cases: ["responses.r01_gated_stream"],
      reason: "test", owner: "test", approvedIn: "#1", openedAt: "2026-01-01", expires: "phase-18" };
    const check = (where: string, a: string, b: string, expired = false) => {
      const side = (s: string) => ({ matches: "^" + s + "$" });
      writeFileSync(file, JSON.stringify({ ...entry, where, ts: side(a), rust: side(b), ...(expired ? { expires: "phase-1" } : {}) }));
      const ledger = readRunLedger(args)!.forCase("R01");
      const output = (v: string) => where.slice(1).split("/").reduceRight<any>((next, key) => key === "0" ? [next] : { [key]: next }, v);
      return judge({ caseId: "R01", a: { engine: "ts", output: output(a) }, b: { engine: "rust", output: output(b) }, ledger });
    };
    for (const [where, a, b] of [
      ["/client/t1/body/error/message", "server went away", "connection was closed"],
      ["/client/t1/statusLine", "HTTP/1.1 200 Hello", "HTTP/1.1 200 OK"],
      ["/client/t1/events/0/before", ": hi\ndata: ", ": hello\ndata:"],
      ...["server", "via", "x-powered-by"].map((name) => ["/client/t1/headers/" + name + "/0", "one", "two"]),
    ] as [string,string,string][]) expect(check(where, a, b).differences[0]?.excusedBy).toBe("sample");
    for (const where of ["/client/t1/body/unknown", "/client/t1/headers/location/0", "/client/t1/body/error/code"]) {
      expect(check(where, "first sentence", "second sentence").ledgerProblems.length).toBeGreaterThan(0);
    }
    expect(check("/client/t1/body/error/message", "same value", "same value").ledgerProblems.join()).toContain("unused");
    expect(() => check("/client/t1/body/error/message", "a b", "c d", true)).toThrow(/expired/);
    const proc = Bun.spawnSync([process.execPath, repoPath("native/ocx-e2e/verifier/run-m1.ts"), "--allow-open-egress", "--engine-b", "rust", "--ledger", root]);
    expect(proc.exitCode).toBe(1);
    expect(proc.stderr.toString()).toContain("expired");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("file ranges and splitAt operate on bytes and preserve irregular SSE framing", async () => {
  const { parts } = await import("../../native/ocx-e2e/sim/playback");
  const { scenario } = await import("../../native/ocx-e2e/sim/cases");
  const { parseSseBytes } = await import("../../native/ocx-e2e/verifier/sse-spec-parser");
  const full = scenario("R06").value.upstreams.p1!.script[0]!.reply.body[0]!;
  if (!("file" in full)) throw new Error("expected SSE body");
  const before = [...parts([{ file: full.file, until: "event:first-text-delta" }])] as Buffer[];
  const after = [...parts([{ file: full.file, from: "event:first-text-delta", splitAt: [1, 8] }])] as Buffer[];
  expect(before[0]!.toString()).toContain('"delta":"partial"');
  expect(after.map(bytes => bytes.toString()).join("")).toStartWith("event: error");
  expect(Buffer.concat([...before, ...after])).toEqual(Buffer.concat([...parts([full])] as Buffer[]));
  expect(() => [...parts([{ file: full.file, splitAt: [1_000_000] }])]).toThrow("outside");
  const utf = [...parts(scenario("R02").value.upstreams.p1!.script[0]!.reply.body)] as Buffer[];
  expect(utf.length).toBe(646);
  expect(utf.some((chunk) => chunk.toString().includes("\uFFFD"))).toBe(true);
  expect(utf.some((chunk, i) => chunk.at(-1) === 13 && utf[i + 1]?.[0] === 10)).toBe(true);
  expect(utf.some((chunk, i) => chunk.toString().endsWith("da") && utf[i + 1]?.toString().startsWith("t"))).toBe(true);
  const terminal = 'data:{"type":"response.completed","response":{"status":"completed"}}';
  const stream = "\uFEFF: comment\r\n" + terminal + "\r\r" + terminal + "\n\ndata:unterminated";
  const chunks = [...parts([{ text: stream }])] as Buffer[];
  expect(Buffer.concat(chunks)).toEqual(Buffer.from(stream));
  expect(parseSseBytes(Buffer.concat(chunks)).terminalCount).toBe(2);
});

test("slow response headers and length framing preserve a binary upload", async () => {
  const { scenario } = await import("../../native/ocx-e2e/sim/cases");
  const script = scenario("R02").value.upstreams.p1!.script[0]!;
  const original = script.reply;
  const server = await startUpstreamServer({ initialScenario: "R02" });
  try {
    script.reply = { status: 200, headerDelayMs: 60, headers: [["Content-Length", "2"]], body: [{ base64: "/wA=" }] };
    const start = performance.now();
    const response = await fetch(server.baseUrl + "/p1/v1/responses", { method: "POST", body: Buffer.from([255, 0, 1]) });
    expect(performance.now() - start).toBeGreaterThanOrEqual(50);
    expect(response.headers.get("content-length")).toBe("2");
    expect(response.headers.has("transfer-encoding")).toBe(false);
    expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([255, 0]);
    expect(server.inspect().dispatches[0]?.bodyBase64).toBe("/wAB");
    expect(server.inspect().dispatches[0]?.headers["content-length"]).toBe("3");
  } finally {
    script.reply = original;
    await server.close();
  }
});

test.each(["/p1/unexpected", "/p1/v1/responses"])("startup traffic to %s cannot disappear before a case starts", async (path) => {
  const { executeScenario } = await import("../../native/ocx-e2e/verifier/engine-runner");
  const upstream = await startUpstreamServer({ initialScenario: "R02" });
  const engine = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    const route = new URL(req.url).pathname;
    if (route === "/api/system/memory") return Response.json({ activeTurnCount: 0, isDraining: false });
    if (route === "/api/logs") return Response.json({ logs: [] });
    if (route === "/api/usage") return Response.json({ summary: { requests: 0, sends: 0, settledSends: 0, unresolvedSends: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 } });
    return Response.json({ error: "unexpected turn" }, { status: 400 });
  } });
  try {
    await (await fetch(upstream.baseUrl + path, { method: "POST", body: "{}" })).arrayBuffer();
    await expect(executeScenario({
      baseUrl: engine.url.origin, port: engine.port!, adminToken: "synthetic-admin", kind: "ts",
      homeDir: "", buildSha: null, buildDirty: null, stop: async () => undefined,
    }, upstream.baseUrl, "R02")).rejects.toThrow(/startup/);
  } finally {
    await engine.stop(true);
    await upstream.close();
  }
}, 10000);

test("only complete empty GET probes to configured model lists are exempt after startup", async () => {
  const { checkRequests } = await import("../../native/ocx-e2e/verifier/engine-runner");
  const { buildBaselineR01Trace } = await import("../../native/ocx-e2e/verifier/negative-controls");
  const { normalizeTrace } = await import("../../native/ocx-e2e/verifier/trace-view");
  const trace = buildBaselineR01Trace("ts");
  const probe = { method: "GET", path: "/p1/v1/models", rawHeaders: [] as [string, string][], bodyBase64: "", aborted: false };
  const check = () => checkRequests(trace.upstream);
  for (const invalid of [{ bodyBase64: "e30=" }, { bodyBase64: null }, { aborted: true }, { path: "/p3/v1/models" }, { method: "POST" }]) {
    trace.upstream.otherRequests = [{ ...probe, ...invalid }];
    expect(check).toThrow("Unexpected unscripted");
  }
  trace.scenario = trace.upstream.scenario = "R10";
  trace.upstream.otherRequests = [{ ...probe, path: "/p3/v1/models", rawHeaders: [["Authorization", "Bearer sk-r10-api-key-secret"]] }];
  expect(check).not.toThrow();
  expect(normalizeTrace(trace).leaks).toEqual([]);
  trace.upstream.otherRequests[0]!.path = "/p1/v1/models";
  expect(normalizeTrace(trace).leaks.length).toBeGreaterThan(0);
});

test("a reader decoding each R02 terminal fragment independently corrupts UTF-8", async () => {
  const server = await startUpstreamServer({ initialScenario: "R02" });
  try {
    // Decode the HTTP chunk boundaries from the actual wire, independent of TCP read boundaries.
    const socket = connect(server.port, "127.0.0.1");
    const reads: Buffer[] = [];
    socket.write("POST /p1/v1/responses HTTP/1.1\r\nHost: x\r\nConnection: close\r\nContent-Length: 2\r\n\r\n{}");
    for await (const data of socket) reads.push(Buffer.from(data));
    const wire = Buffer.concat(reads);
    const chunks: Buffer[] = [];
    let cursor = wire.indexOf("\r\n\r\n") + 4;
    while (cursor < wire.length) {
      const line = wire.indexOf("\r\n", cursor);
      if (line < 0) throw new Error("missing chunk length");
      const size = parseInt(wire.subarray(cursor, line).toString(), 16);
      if (!size) break;
      chunks.push(wire.subarray(line + 2, line + 2 + size));
      cursor = line + 4 + size;
    }
    expect(chunks.length).toBe(646);
    const bytes = Buffer.concat(chunks);
    const start = bytes.indexOf("event:response.completed");
    expect(start).toBeGreaterThan(0);
    const terminal = bytes.subarray(start).toString("utf8");
    expect(terminal).toContain("한글테스트𐐀🚀");
    expect(terminal).not.toContain("\uFFFD");
    let offset = 0;
    const broken = chunks.map(chunk => {
      const skip = Math.max(0, start - offset);
      offset += chunk.length;
      return chunk.subarray(skip).toString("utf8");
    }).join("");
    expect(broken).toContain("\uFFFD");
  } finally { await server.close(); }
});

test("partial request heads fail closed and cannot cross a reset", async () => {
  const server = await startUpstreamServer({ initialScenario: "R01" });
  try {
    const prefix = "GET /p1/v1/models HTTP/1.1\r\nHost: x\r\nX-Tag: ";
    const first = connect(server.port, "127.0.0.1");
    await new Promise<void>(resolve => { first.once("close", resolve); first.end(prefix); });
    await expect(server.settled()).rejects.toThrow("incomplete request head");
    server.reset("R01");
    const second = connect(server.port, "127.0.0.1");
    try {
      second.write(prefix);
      for (let i = 0; i < 100 && !server.inspect().activeResponses; i++) await Bun.sleep(5);
      expect(server.inspect().activeResponses).toBe(1);
      const closed = new Promise<void>(resolve => second.once("close", resolve));
      server.reset("R02");
      await closed;
      expect(server.inspect().otherRequests).toEqual([]);
    } finally { second.destroy(); }
  } finally { await server.close(); }
});

test("two aborted scripted uploads compare the received bytes without a completed dispatch", async () => {
  const { compareTraces } = await import("../../native/ocx-e2e/verifier/comparator");
  const { buildBaselineR01Trace } = await import("../../native/ocx-e2e/verifier/negative-controls");
  const server = await startUpstreamServer({ initialScenario: "R01" });
  try {
    const upload = async (bytes: string, chunked = false) => {
      server.reset("R01");
      const socket = connect(server.port, "127.0.0.1");
      const framing = chunked ? "Transfer-Encoding: chunked\r\n\r\n10\r\n" : "Content-Length: 5\r\n\r\n";
      const head = "POST /p1/v1/responses HTTP/1.1\r\nHost: x\r\nX-Tag: a\r\nx-tag: b\r\n";
      await new Promise<void>(resolve => { socket.once("close", resolve); socket.end(head + framing + bytes); });
      const state = await server.settled();
      expect(state).toMatchObject({
        receivedRequests: 1, dispatches: [], dispatchesByTarget: { p1: 0, p2: 0 },
        abortedUploads: [{ target: "p1", method: "POST", path: "/p1/v1/responses", aborted: true, bodyBase64: Buffer.from(bytes).toString("base64") }],
      });
      expect(state.abortedUploads[0]!.rawHeaders.slice(1, 3)).toEqual([["X-Tag", "a"], ["x-tag", "b"]]);
      return state;
    };
    const a = buildBaselineR01Trace("ts"), b = buildBaselineR01Trace("rust");
    a.upstream = await upload("ab");
    b.upstream = await upload("cd");
    const cmp = compareTraces(a, b);
    expect(cmp.ok).toBe(false);
    expect(cmp.differences.map(d => d.pointer)).toEqual(["/upstream/abortedUploads/0/body"]);
    b.upstream = await upload("ab", true);
    expect(compareTraces(a, b).differences.some(d => d.pointer.includes("/headers/"))).toBe(true);
    b.upstream = await upload("synth-key", true);
    expect(compareTraces(a, b).hasLeak).toBe(true);
  } finally { await server.close(); }
});

async function diagnosticRequest(atStartup: boolean) {
  const folder = mkdtempSync(join(tmpdir(), "ocx-late-"));
  try {
    const script = join(folder, "late.ts");
    writeFileSync(script, [
      "import { startUpstreamServer } from " + JSON.stringify(repoPath("native/ocx-e2e/sim/server.ts")) + ";",
      "const sim = await startUpstreamServer();",
      // The first inspection after a completed turn takes its snapshot synchronously.
      // Append a request just after that snapshot, before another inspection or reset.
      "let sent = false;",
      "sim.server.on('connection', socket => socket.on('data', bytes => {",
      "  if (!sent && bytes.toString().startsWith('GET /control/inspect ') && sim.inspect().dispatches.length === " + (atStartup ? 0 : 1) + ") {",
      "    sent = true;",
      "    sim.inspect().otherRequests.push({ method: 'POST', path: '/late', rawHeaders: [], bodyBase64: '', aborted: false });",
      "  }",
      "}));",
      "console.log('READY ' + JSON.stringify({ port: sim.port, baseUrl: sim.baseUrl }));",
      "process.on('SIGTERM', async () => { await sim.close(); process.exit(0); });",
    ].join("\n"));
    const proc = Bun.spawnSync([process.execPath, repoPath("native/ocx-e2e/verifier/run-m1.ts"),
      "--cases", "R02", "--upstream-script", script], { timeout: 40000 });
    expect(proc.exitCode).toBe(1);
    expect(proc.stdout.toString()).toContain("Unexpected unscripted upstream request");
  } finally { rmSync(folder, { recursive: true, force: true }); }
}

const noNamespace = namespaceUnavailableReason() !== null;
test.skipIf(noNamespace)("a late request to a diagnostic upstream fails the run after engine shutdown", () => diagnosticRequest(false), 45000);
test.skipIf(noNamespace)("a request after the startup inspection is not erased by another reset", () => diagnosticRequest(true), 45000);

test("a midnight retry cannot discard a late model probe carrying the admin token", async () => {
  const { assertRepeatable } = await import("../../native/ocx-e2e/verifier/run-m1");
  const { buildBaselineR01Trace } = await import("../../native/ocx-e2e/verifier/negative-controls");
  const trace = buildBaselineR01Trace("ts");
  const adminToken = "synthetic-admin-for-midnight";
  trace.assigned = { enginePort: 50001, upstreamPort: 50002, adminToken, packageVersion: "1.0" };
  const request = {
    method: "GET", path: "/p1/v1/models", rawHeaders: [["Authorization", "Bearer synth-key"]] as [string, string][],
    bodyBase64: "", aborted: false,
  };
  trace.upstream.otherRequests.push(request);
  expect(() => assertRepeatable(trace)).not.toThrow();
  request.rawHeaders[0]![1] = "Bearer " + adminToken;
  expect(() => assertRepeatable(trace)).toThrow("unsafe to repeat");
  request.rawHeaders[0]![1] = "Bearer sk-r10-api-key-secret";
  expect(() => assertRepeatable(trace)).toThrow("unsafe to repeat");
});

test("reset cancels unfinished 404 uploads and releases the epoch budget", async () => {
  const server = await startUpstreamServer();
  const socket = connect(server.port, "127.0.0.1");
  try {
    const closed = new Promise<void>(resolve => socket.once("close", resolve));
    socket.write("PUT /other HTTP/1.1\r\nHost: x\r\nContent-Length: 1048576\r\n\r\nab");
    for (let i = 0; i < 100 && !server.inspect().otherRequests.length; i++) await Bun.sleep(5);
    expect(server.inspect().otherRequests[0]?.bodyBase64).toBeNull();
    server.reset("R02");
    expect(await Promise.race([closed.then(() => true), Bun.sleep(500).then(() => false)])).toBe(true);
    expect(server.inspect().otherRequests).toEqual([]);
    const res = await fetch(server.baseUrl + "/other", { method: "POST", body: "xyz" });
    expect(res.status).toBe(404);
    expect(server.inspect().otherRequests[0]?.bodyBase64).toBe("eHl6");
  } finally { socket.destroy(); await server.close(); }
});

test.each(["Content-Length", "chunked"])(
  "oversized 404 upload fails before its body arrives with %s", async mode => {
    const framing = mode === "chunked" ? "Transfer-Encoding: chunked\r\n\r\n100001\r\n" : "Content-Length: 1048577\r\n\r\n";
    const server = await startUpstreamServer();
    const socket = connect(server.port, "127.0.0.1");
    try {
      const closed = new Promise<void>(resolve => socket.once("close", resolve));
      socket.write("PUT /other HTTP/1.1\r\nHost: x\r\n" + framing);
      expect(await Promise.race([closed.then(() => true), Bun.sleep(500).then(() => false)])).toBe(true);
      expect(() => server.inspect()).toThrow(/oversized/);
      const reset = await fetch(server.baseUrl + "/control/reset", { method: "POST", body: '{"scenario":"R02"}' });
      expect(await reset.json()).toEqual({ ok: true, scenario: "R02" });
      expect(server.inspect().scenario).toBe("R02");
    } finally { socket.destroy(); await server.close(); }
  },
);

test("404 body budget includes concurrent uploads before encoding or inspection", async () => {
  const server = await startUpstreamServer();
  const sockets = Array.from({ length: 5 }, () => connect(server.port, "127.0.0.1"));
  try {
    const closed = Promise.all(sockets.map(socket => new Promise<void>(resolve => socket.once("close", resolve))));
    for (const socket of sockets) socket.write("POST /other HTTP/1.1\r\nHost: x\r\nContent-Length: 900000\r\n\r\nab");
    expect(await Promise.race([closed.then(() => true), Bun.sleep(800).then(() => false)])).toBe(true);
    expect(() => server.inspect()).toThrow(/epoch budget/);
    const reset = await fetch(server.baseUrl + "/control/reset", { method: "POST", body: '{"scenario":"R01"}' });
    expect(reset.status).toBe(200);
    expect((await fetch(server.baseUrl + "/next")).status).toBe(404);
  } finally { for (const socket of sockets) socket.destroy(); await server.close(); }
});

test("many small chunks and a large final chunk retain the exact 404 body across capture pages", async () => {
  const server = await startUpstreamServer();
  const socket = connect(server.port, "127.0.0.1");
  try {
    const first = Buffer.from([0xff, 0x00, 0x81]);
    const last = Buffer.alloc(65_537, 0x42);
    socket.write("PUT /other HTTP/1.1\r\nHost: x\r\nConnection: close\r\nTransfer-Encoding: chunked\r\n\r\n");
    for (const byte of first) socket.write(Buffer.from([49, 13, 10, byte, 13, 10]));
    socket.write(last.length.toString(16) + "\r\n");
    socket.write(last);
    socket.write("\r\n0\r\n\r\n");
    const reply: Buffer[] = [];
    for await (const block of socket) reply.push(block);
    expect(Buffer.concat(reply).toString()).toStartWith("HTTP/1.1 404");
    expect(server.inspect().otherRequests[0]?.bodyBase64).toBe(Buffer.concat([first, last]).toString("base64"));
  } finally { socket.destroy(); await server.close(); }
});

test("concurrent incomplete 404 headers share the byte budget from the first read", async () => {
  const server = await startUpstreamServer();
  const sockets = Array.from({ length: 75 }, () => connect(server.port, "127.0.0.1"));
  try {
    const prefix = "PUT /other HTTP/1.1\r\nHost: x\r\nX-Pad: " + "x".repeat(60_000);
    const closed = Promise.all(sockets.map(socket => new Promise<void>(resolve => {
      socket.on("error", () => socket.destroy());
      socket.once("close", resolve);
      socket.write(prefix);
    })));
    expect(await Promise.race([closed.then(() => true), Bun.sleep(2000).then(() => false)])).toBe(true);
    expect(() => server.inspect()).toThrow(/epoch budget/);
    const reset = await fetch(server.baseUrl + "/control/reset", { method: "POST", body: '{"scenario":"R01"}' });
    expect(reset.status).toBe(200);
    expect((await fetch(server.baseUrl + "/next")).status).toBe(404);
  } finally { for (const socket of sockets) socket.destroy(); await server.close(); }
});

test("failed epochs bound the diagnostic reset separately and keep rejecting data traffic", async () => {
  const server = await startUpstreamServer();
  const rejected = async (head: string) => {
    const socket = connect(server.port, "127.0.0.1");
    try {
      let received = 0;
      socket.on("data", data => { received += data.length; });
      const closed = new Promise<void>(resolve => socket.once("close", resolve));
      socket.write(head);
      expect(await Promise.race([closed.then(() => true), Bun.sleep(1000).then(() => false)])).toBe(true);
      expect(received).toBe(0);
    } finally { socket.destroy(); }
  };
  try {
    await rejected("PUT /other HTTP/1.1\r\nHost: x\r\nContent-Length: 1048577\r\n\r\n");
    await rejected("GET /other HTTP/1.1\r\nHost: x\r\n\r\n");
    await rejected("POST /control/reset HTTP/1.1\r\nHost: x\r\nContent-Length: 8192\r\n\r\n");
    expect(() => server.inspect()).toThrow(/oversized/);
    const reset = await fetch(server.baseUrl + "/control/reset", { method: "POST", body: '{"scenario":"R02"}' });
    expect(await reset.json()).toEqual({ ok: true, scenario: "R02" });
  } finally { await server.close(); }
});
