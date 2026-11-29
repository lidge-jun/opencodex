import { bindCursorToolTraceRequest } from "../../adapters/cursor/tool-trace";
import type { OcxConfig } from "../../types";
import { claimCursorToolTrace, CURSOR_TOOL_TRACE_HEADER, CURSOR_TOOL_TRACE_PATH } from "../management/cursor-tool-trace-routes";

function traceUnavailable(): Response {
  return Response.json({ error: "cursor_tool_trace_unavailable" }, {
    status: 404, headers: { "cache-control": "no-store" },
  });
}

/** Gate the reserved capability header before another route can forward it. */
export function cursorTraceHeaderRefusal(req: Request): Promise<Response> | undefined {
  if (!req.headers.has(CURSOR_TOOL_TRACE_HEADER)) return;
  const url = new URL(req.url);
  if (req.headers.has("upgrade")
    || !(url.pathname === CURSOR_TOOL_TRACE_PATH || (url.pathname === "/v1/responses" && req.method === "POST" && !url.search))) {
    return Promise.resolve(traceUnavailable());
  }
}

export function stripCursorTraceHeader(req: Request): Request {
  if (!req.headers.has(CURSOR_TOOL_TRACE_HEADER)) return req;
  const headers = new Headers(req.headers);
  headers.delete(CURSOR_TOOL_TRACE_HEADER);
  return new Request(req, { headers });
}

/** The caller runs this only inside the normally admitted HTTP Responses turn. */
export function beginCursorToolTrace(
  req: Request, admittedRequest: Request, config: OcxConfig, ingress: string,
): Response | { finishUnlessStreaming(keepStreaming?: boolean): void } | undefined {
  const ticket = req.headers.get(CURSOR_TOOL_TRACE_HEADER);
  if (ticket === null) return;
  const trace = claimCursorToolTrace(config, ticket, ingress);
  if (!trace) return traceUnavailable();
  bindCursorToolTraceRequest(admittedRequest, trace);
  return trace;
}
