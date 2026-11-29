import { createHash, randomBytes } from "node:crypto";
import { currentRequestIsLocal } from "../../lib/request-peer-scope";
import type { OcxConfig } from "../../types";
import type { CursorToolTraceSink, CursorTraceCatalog, CursorTraceRelay, CursorTraceUpstream } from "../../adapters/cursor/tool-trace";
import { isLoopbackHostname } from "../auth-cors";
import type { ManagementContext } from "./context";

export const CURSOR_TOOL_TRACE_PATH = "/api/diagnostics/cursor-tool-trace";
export const CURSOR_TOOL_TRACE_HEADER = "x-opencodex-cursor-tool-trace";
const TTL_MS = 120_000;
const MAX_PENDING = 4;
const CATALOG = ["direct", "exec_only", "absent"] as const;
const UPSTREAM = ["tool", "text", "upstream_error"] as const;
const RELAY = ["tool", "text", "adapter_error"] as const;

function ordered<T extends string>(known: readonly T[], seen: ReadonlySet<T>, fallback: string): readonly string[] {
  const values = known.filter(value => seen.has(value));
  return values.length ? values : [fallback];
}

class CursorToolTrace implements CursorToolTraceSink {
  phase: "armed" | "running" | "ready" = "armed";
  private ingress: CursorTraceCatalog | "unobserved" = "unobserved";
  private readonly catalogs = new Set<CursorTraceCatalog>();
  private readonly frames = new Set<CursorTraceUpstream>();
  private readonly outputs = new Set<CursorTraceRelay>();
  private streaming = false;
  readonly deadline = performance.now() + TTL_MS;

  get expired() { return performance.now() >= this.deadline; }
  private get active() { return this.phase === "running" && !this.expired; }
  declare(value: CursorTraceCatalog) {
    if (this.active && this.ingress === "unobserved" && CATALOG.includes(value)) this.ingress = value;
  }
  wire(value: CursorTraceCatalog) { if (this.active && CATALOG.includes(value)) this.catalogs.add(value); }
  upstream(value: CursorTraceUpstream) { if (this.active && UPSTREAM.includes(value)) this.frames.add(value); }
  relay(value: CursorTraceRelay) { if (this.active && RELAY.includes(value)) this.outputs.add(value); }
  waitForStream() { if (this.active) this.streaming = true; }
  finish() { if (this.active) this.phase = "ready"; }
  finishUnlessStreaming(keepStreaming = true) { if (!keepStreaming || !this.streaming) this.finish(); }

  report() {
    return {
      declared: this.ingress,
      cursor_wire: ordered(CATALOG, this.catalogs, "unobserved"),
      cursor_return: ordered(UPSTREAM, this.frames, "unobserved"),
      relay: ordered(RELAY, this.outputs, "none"),
      ...(this.ingress === "exec_only" || this.catalogs.has("exec_only") ? { nested_tool: "unknown" } : {}),
    };
  }
}

interface TicketEntry {
  trace: CursorToolTrace;
  remove(): void;
}
const registries = new WeakMap<OcxConfig, Map<string, TicketEntry>>();
const ticketDigest = (ticket: string) => createHash("sha256").update(ticket).digest("hex");
function localStandalone(config: OcxConfig): boolean {
  return currentRequestIsLocal() && (config.runtimeRole ?? "standalone") === "standalone"
    && isLoopbackHostname(config.hostname);
}

function read(config: OcxConfig, credential: string | null) {
  if (!credential || !/^[a-f0-9]{64}$/.test(credential)) return;
  const entry = registries.get(config)?.get(ticketDigest(credential));
  if (!entry || entry.trace.expired) return;
  return entry;
}

/** Only called after admission on exact POST /v1/responses. */
export function claimCursorToolTrace(config: OcxConfig, credential: string, ingress: string): CursorToolTrace | undefined {
  if (ingress !== "public" || !localStandalone(config)) return;
  const trace = read(config, credential)?.trace;
  if (!trace || trace.phase !== "armed") return;
  trace.phase = "running";
  return trace;
}

async function hasNonEmptyBody(req: Request): Promise<boolean> {
  const contentLength = req.headers.get("content-length");
  if (contentLength !== null && contentLength.trim() !== "0") return true;
  if (req.body === null) return false;
  if (req.body.locked) return true;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    reader = req.body.getReader();
    let emptyReads = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) return false;
      if (value && value.byteLength > 0) {
        await reader.cancel().catch(() => undefined);
        return true;
      }
      if (++emptyReads > 16) {
        await reader.cancel().catch(() => undefined);
        return true;
      }
    }
  } catch {
    return true;
  } finally {
    reader?.releaseLock();
  }
}

export async function handleCursorToolTraceRoutes(ctx: ManagementContext): Promise<Response | null> {
  if (ctx.url.pathname !== CURSOR_TOOL_TRACE_PATH) return null;
  const respond = (data: object, status: number) => Response.json(data, {
    status, headers: { "cache-control": "no-store" },
  });
  if (ctx.principal !== "admin-token" || !ctx.trustedLoopbackIngress || !localStandalone(ctx.config)) {
    return respond({ error: "not_found" }, 404);
  }
  if (ctx.url.search || await hasNonEmptyBody(ctx.req)) return respond({ error: "invalid_request" }, 400);
  const credential = ctx.req.headers.get(CURSOR_TOOL_TRACE_HEADER);
  if (ctx.req.method === "POST") {
    if (credential !== null) return respond({ error: "invalid_request" }, 400);
    const entries = registries.get(ctx.config) ?? new Map<string, TicketEntry>();
    registries.set(ctx.config, entries);
    for (const entry of entries.values()) if (entry.trace.expired) entry.remove();
    if (entries.size >= MAX_PENDING) return respond({ error: "trace_limit" }, 429);
    const key = randomBytes(32).toString("hex");
    const trace = new CursorToolTrace();
    const digest = ticketDigest(key);
    const remove = () => {
      clearTimeout(timer);
      entries.delete(digest);
    };
    const timer = setTimeout(remove, TTL_MS).unref();
    entries.set(digest, { trace, remove });
    return respond({ ticket: key, expires_in_seconds: TTL_MS / 1000 }, 201);
  }
  if (ctx.req.method === "GET") {
    const entry = read(ctx.config, credential);
    if (!entry) return respond({ error: "not_found" }, 404);
    if (entry.trace.phase !== "ready") return respond({ state: entry.trace.phase }, 202);
    entry.remove();
    return respond(entry.trace.report(), 200);
  }
  return respond({ error: "method_not_allowed" }, 405);
}
