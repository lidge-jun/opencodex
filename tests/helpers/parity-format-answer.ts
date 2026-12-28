/** Isolated TypeScript side of the format vectors. This process never receives an expected answer. */
import { readFileSync, writeFileSync } from "node:fs";
import { getPidPath, getRuntimePortPath, readPidFileValue, readRuntimePort, writePid, writeRuntimePort,
  type RuntimePortState } from "../../src/config/process-state";
import { noProxyMatches, processNoProxyExempts, resolveProxyRoute, type ProxyEnvMap } from "../../src/lib/proxy-env";
import { decodeCompactionSummary, encodeCompactionSummary } from "../../src/responses/compaction";
import { decodeReasoningEnvelope, encodeReasoningEnvelope, type ReasoningEnvelope } from "../../src/responses/reasoning-envelope";
import { encodeRetainedCompaction, expandRetainedCompactionInput } from "../../src/responses/retained-compaction";
import { compressedBodyDecodeLimit, decodeRequestBody, DecompressedBodyTooLargeError,
  readBoundedRequestBodyBytes, resolveInboundBodyLimitBytes } from "../../src/server/request-decompress";
import { compressUpstreamRequestBody } from "../../src/server/responses/request-compression";
import { appendUsageEntry, readRecentUsageEntries, type PersistedUsageEntry } from "../../src/usage/log";
import { createTempHome } from "./temp-home";
import { usageLogPath } from "../../src/usage/log-normalize";

type Question =
  | { kernel: "formats.runtime_port"; input: { state: RuntimePortState; invalidPorts: number[] } }
  | { kernel: "formats.pid"; input: { pid: number; spellings: string[] } }
  | { kernel: "formats.usage"; input: { entry: Omit<PersistedUsageEntry, "timestamp"> } }
  | { kernel: "formats.envelopes"; input: { reasoning: ReasoningEnvelope; summary: string; history: string[]; badReasoning: string; opaque: string } }
  | { kernel: "formats.no_proxy"; input: { cases: { url: string; env: ProxyEnvMap }[] } }
  | { kernel: "formats.body_limits"; input: { configured: (number | null)[]; ratio: [number, number][]; text: string; limits: number[] } }
  | { kernel: "formats.zstd"; input: { target: string; repeat: string; count: number; frame: string; invalid: string } };

async function measure(read: () => Uint8Array | Promise<Uint8Array>) {
  try { return (await read()).byteLength; }
  catch (error) {
    if (error instanceof DecompressedBodyTooLargeError) return error.measurement;
    throw error;
  }
}

async function answer({ kernel, input }: Question, now: string) {
  switch (kernel) {
    case "formats.runtime_port": {
      writeRuntimePort(input.state);
      const path = getRuntimePortPath();
      const wire = readFileSync(path, "utf8");
      const read = readRuntimePort(input.state.pid);
      const mismatch = readRuntimePort(input.state.pid - 1);
      const invalid = input.invalidPorts.map(port => {
        writeFileSync(path, JSON.stringify({ ...input.state, port }));
        return readRuntimePort();
      });
      return { wire, read, mismatch, invalid };
    }
    case "formats.pid": {
      writePid(input.pid);
      const path = getPidPath();
      const wire = readFileSync(path, "utf8");
      const read = readPidFileValue();
      const parsed = input.spellings.map(text => { writeFileSync(path, text); return readPidFileValue(); });
      return { wire, read, parsed };
    }
    case "formats.usage": {
      appendUsageEntry({ ...input.entry, timestamp: Date.parse(now) });
      return { wire: readFileSync(usageLogPath(), "utf8"), rows: readRecentUsageEntries(2) };
    }
    case "formats.envelopes": {
      const reasoning = encodeReasoningEnvelope(input.reasoning);
      const compact = encodeCompactionSummary(input.summary);
      const retained = encodeRetainedCompaction(input.summary, input.history);
      return { reasoning, decoded: decodeReasoningEnvelope(reasoning), compact, summary: decodeCompactionSummary(compact),
        retained, expanded: expandRetainedCompactionInput([{ type: "compaction", encrypted_content: retained }]),
        invalid: decodeReasoningEnvelope(input.badReasoning), opaque: decodeCompactionSummary(input.opaque) };
    }
    case "formats.no_proxy":
      return { results: input.cases.map(({ url, env }) => {
        const target = new URL(url);
        return { matches: noProxyMatches(target, env), exempt: processNoProxyExempts(target, env),
          route: resolveProxyRoute(target, { ...env, ALL_PROXY: "http://proxy.invalid" }).kind };
      }) };
    case "formats.body_limits": {
      const raw = Buffer.from(input.text);
      const wire = (declared: boolean) => Promise.all(input.limits.map(limit => measure(() =>
        readBoundedRequestBodyBytes(new Request("http://localhost/", { method: "POST", body: raw,
          headers: declared ? { "content-length": String(raw.length) } : {} }), limit))));
      return { resolved: input.configured.map(n => resolveInboundBodyLimitBytes(n ?? undefined)),
        decodeCaps: input.ratio.map(([bytes, limit]) => compressedBodyDecodeLimit(bytes, limit)),
        wire: await wire(false), declared: await wire(true),
        decoded: await Promise.all(input.limits.map(limit => measure(() => decodeRequestBody(raw, null, limit)))) };
    }
    case "formats.zstd": {
      const plain = input.repeat.repeat(input.count);
      const encode = (text: string) => compressUpstreamRequestBody(input.target, text, new Headers(), "zstd");
      const encoded = encode(plain);
      if (!encoded) throw new Error("expected a compressed frame");
      const frame = Buffer.from(input.frame, "base64");
      const decoded = decodeRequestBody(frame, "zstd", Buffer.byteLength(plain));
      let invalid = "accepted";
      try { decodeRequestBody(Buffer.from(input.invalid, "base64"), "zstd"); } catch { invalid = "rejected"; }
      return { frame: encoded.body.toString("base64"), encoding: encoded.encoding, decodedBytes: decoded.byteLength,
        exact: Buffer.from(decoded).equals(Buffer.from(plain)), belowThreshold: encode(plain.slice(1)),
        overLimit: await measure(() => decodeRequestBody(frame, "zstd", Buffer.byteLength(plain) - 1)), invalid };
    }
  }
  throw new Error("unknown format kernel");
}

const question = JSON.parse(await Bun.stdin.text()) as Question & { now: string };
const home = createTempHome();
try {
  process.env.OCX_OWNER_REGISTRY_DIR = home.path("registry");
  console.log(JSON.stringify({ ok: true, data: await answer(question, question.now) }));
} finally {
  await home.removeAfterBackgroundWork();
}
