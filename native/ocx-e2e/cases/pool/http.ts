import assert from "node:assert/strict";
import { allocateLoopbackPort } from "../../drive/loopback";
import { within } from "../../drive/launch";
import { assertDispatches } from "./observe";
import { withProxy } from "./proxy";

/** AGY hands off a client tool at the terminal. A streaming Responses provider can
 * instead fail *after* publishing its arguments. Hold that failure until observed.
 */
export async function toolBoundary(finished: boolean) {
  const seen: string[] = [];
  const delivered = Promise.withResolvers<void>();
  const event = finished ? "response.output_item.done" : "response.function_call_arguments.delta";
  const last = finished ? "response.completed" : "response.failed";
  const item = { type: "function_call", id: "fc_1", call_id: "call_1", name: "read_fixture", arguments: "{}" };
  const server = Bun.serve({
    hostname: "127.0.0.1", port: await allocateLoopbackPort(),
    fetch(req) {
      const auth = req.headers.get("authorization");
      seen.push(auth === "Bearer synthetic-A" ? "A" : auth === "Bearer synthetic-B" ? "B" : "unknown");
      if (seen.length > 1) return new Response(null, { status: 429 });
      return new Response(new ReadableStream({
        async start(controller) {
          function send(type: string, fields: object) {
            controller.enqueue(new TextEncoder().encode("event: " + type + "\ndata: " + JSON.stringify({ type, ...fields }) + "\n\n"));
          }
          send("response.created", { response: { id: "resp_1", status: "in_progress", output: [] } });
          send("response.output_item.added", { output_index: 0, item: { ...item, arguments: "" } });
          send(event, finished ? { item, output_index: 0 } : { item_id: item.id, output_index: 0, delta: "{}" });
          await within(delivered.promise, 5000, "client tool delivery");
          send(last, { response: finished ? { id: "resp_1", status: "completed", output: [item] }
            : { id: "resp_1", status: "failed", output: [], error: { code: "rate_limit_exceeded", message: "429" } } });
          controller.close();
        },
      }), { headers: { "content-type": "text/event-stream" } });
    },
  });
  try {
    await withProxy({ actions: [], mode: "http", upstream: server.url.origin,
      committed: type => { if (type === event) delivered.resolve(); } }, async p => {
      const wire = await p.request([]);
      assert.equal(wire.terminalTuple?.type, last);
      assert.equal(wire.terminalTuple.errorCode, finished ? null : "rate_limit_exceeded");
      assert(wire.eventTypes.includes(event) && wire.eventTypes.indexOf(event) < wire.eventTypes.indexOf(last));
      assert.equal(wire.textConcat, "");
    });
    assertDispatches(seen, { dispatches: ["A"] });
  } finally { await server.stop(true); }
}

export async function siwc() {
  const seen: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: await allocateLoopbackPort(),
    fetch(request) {
      seen.push(new URL(request.url).pathname);
      return new Response(null, { status: 429 });
    },
  });
  try {
    await withProxy({ actions: [], mode: "siwc", upstream: server.url.origin }, async p => {
      const wire = await p.request(["first"]);
      assert.equal(wire.terminalTuple?.type, "response.failed");
      assert.equal(wire.terminalTuple.errorCode, "codex_app_server_rate_limited");
    });
    assertDispatches(seen, { dispatches: ["/siwc/first"] });
  } finally { await server.stop(true); }
}
