/**
 * Muse model turns go over HTTPS and not through its CLI. The proxy sends the credential to api.meta.ai only, whatever
 * the configuration says, so these cases stand in for that host: a tunnel on loopback, set as the provider's proxy, leads
 * to a server with a certificate for the name. The namespace has no other way out.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { connect, createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { createCertificates } from "../../drive/custom-ca";
import { createTemporaryFolder, removeTemporaryFolder } from "../../drive/guards";
import { waitUntil } from "../../drive/tree";
import { question, withCli, type CliRun } from "./engine";

const HOST = "api.meta.ai";
const sse = (type: string, data: object) => "event: " + type + "\ndata: " + JSON.stringify({ type, ...data }) + "\n\n";

/** Accepts one kind of request, "CONNECT api.meta.ai:443", and joins it to the given port. */
async function openTunnel(port: number) {
  const refused: string[] = [];
  const server = createServer(client => {
    client.on("error", () => client.destroy());
    client.once("data", head => {
      const line = head.toString("latin1").split("\r\n")[0]!;
      if (line !== "CONNECT " + HOST + ":443 HTTP/1.1") {
        refused.push(line);
        return void client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      }
      const target = connect(port, "127.0.0.1", () => client.write("HTTP/1.1 200 Connection Established\r\n\r\n"));
      target.on("error", () => client.destroy());
      client.on("close", () => target.destroy());
      target.on("close", () => client.destroy());
      client.pipe(target).pipe(client);
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return { refused, url: "http://127.0.0.1:" + (server.address() as AddressInfo).port, close: () => server.close() };
}

async function withUpstream(respond: () => Response, use: (run: CliRun, bodies: string[]) => Promise<void>) {
  const bodies: string[] = [];
  const access = "synthetic-" + crypto.randomUUID();
  const folder = createTemporaryFolder("ocx-ph13-tls");
  createCertificates(folder, "DNS:" + HOST);
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, idleTimeout: 60,
    tls: { cert: readFileSync(join(folder, "server.pem"), "utf8"), key: readFileSync(join(folder, "server.key"), "utf8") },
    async fetch(request) {
      bodies.push(await request.text());
      const expected = request.method === "POST" && request.url === "https://" + HOST + "/v1/responses" && request.headers.get("authorization") === "Bearer " + access;
      return expected ? respond() : new Response(null, { status: 418 });
    },
  });
  const tunnel = await openTunnel(server.port!);
  try {
    await withCli("muse", [], run => use(run, bodies), { access, proxy: tunnel.url, certificateAuthority: join(folder, "ca.pem") });
    assert.deepEqual(tunnel.refused, [], "the proxy asked for another host");
  } finally {
    tunnel.close();
    await server.stop(true);
    removeTemporaryFolder(folder);
  }
}

const stream = (body: BodyInit) => new Response(body, { headers: { "content-type": "text/event-stream" } });
const delta = (text: string) => sse("response.output_text.delta", { item_id: "msg", output_index: 0, content_index: 0, delta: text });
const created = sse("response.created", { response: { id: "resp", status: "in_progress", output: [] } });
const message = { type: "message", id: "msg", status: "completed", role: "assistant", content: [{ type: "output_text", text: "answer ✓", annotations: [] }] };

export const museHttp: Record<string, () => Promise<void>> = {
  success: () => withUpstream(() => stream(created + delta("answer ✓") + sse("response.output_item.done", { output_index: 0, item: message })
    + sse("response.completed", { response: { id: "resp", status: "completed", output: [message], usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 } } })),
  async (run, bodies) => {
    assert.deepEqual(await run.turn(), { status: 200, text: "answer ✓", terminal: "response.completed", code: null });
    assert.equal(bodies.length, 1);
    assert(bodies[0]!.includes(question));
  }),
  cancel: async () => {
    let cancelled = false;
    await withUpstream(() => stream(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode(created + delta("visible"))); },
      cancel() { cancelled = true; },
    })), async (run, bodies) => {
      const caller = new AbortController();
      await assert.rejects(run.turn({ signal: caller.signal, seen: () => caller.abort() }), { name: "AbortError" });
      assert(await waitUntil(() => cancelled, 5000), "the upstream request stayed open");
      assert.equal(bodies.length, 1);
    });
  },
  quota: () => withUpstream(() => Response.json({ error: { type: "rate_limit_error", code: "rate_limit_exceeded", message: "Rate limit reached" } }, { status: 429, headers: { "retry-after": "3600" } }),
    async (run, bodies) => {
      const outcome = await run.turn();
      assert.deepEqual(outcome, { status: 429, text: "", terminal: null, code: "rate_limit_exceeded" });
      assert.equal(bodies.length, 1, "a refused turn was sent again");
    }),
};
