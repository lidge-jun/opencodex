import { createServer, type Server as NetServer } from "node:net";
import { assertCapturePort } from "./fixture-home-guard";
import { FIXTURE_LISTENER } from "./fixture-home-release";

interface Upstream {
  port: number;
  /** Resolves once a reply that never finishes has started. */
  heldReplyStarted: Promise<void>;
  stop(): Promise<void>;
}

interface EgressSink {
  port: number;
  /** Refused connections by requested host. */
  targets: Map<string, number>;
  stop(): Promise<void>;
}

/** An OpenAI-compatible stand-in. `fixture-error` is refused and `fixture-held` never finishes. */
export function startUpstream(): Upstream {
  let started: () => void = () => {};
  const heldReplyStarted = new Promise<void>(done => { started = done; });
  const created = 1_700_000_000;
  const usage = { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 };
  const server = Bun.serve({
    ...FIXTURE_LISTENER,
    idleTimeout: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/v1/models") {
        return Response.json({ object: "list", data: ["fixture-model", "fixture-held", "fixture-error"].map(id => ({ id, object: "model", created })) });
      }
      if (path !== "/v1/chat/completions") return Response.json({ error: { message: "not found" } }, { status: 404 });
      const { model, stream } = await request.json() as { model: string; stream?: boolean };
      if (model === "fixture-error") {
        return Response.json({ error: { message: "Synthetic upstream refusal.", type: "invalid_request_error" } }, { status: 400 });
      }
      const id = "chatcmpl-synthetic";
      if (!stream) {
        return Response.json({ id, object: "chat.completion", created, model, usage, choices: [
          { index: 0, message: { role: "assistant", content: "Synthetic reply." }, finish_reason: "stop" },
        ] });
      }
      const event = (value: unknown) => new TextEncoder().encode(`data: ${JSON.stringify(value)}\n\n`);
      const chunk = (delta: unknown, reason: string | null) => ({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: reason }] });
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(event(chunk({ role: "assistant", content: "Synthetic reply." }, null)));
          if (model === "fixture-held") { started(); return; }
          controller.enqueue(event({ ...chunk({}, "stop"), usage }));
          controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
          controller.close();
        },
      }), { headers: { "content-type": "text/event-stream" } });
    },
  });
  return { port: server.port!, heldReplyStarted, stop: () => server.stop(true) };
}

/** The only proxy the release can use. It records the requested host and refuses. */
export async function startEgressSink(): Promise<EgressSink> {
  const targets = new Map<string, number>();
  const server: NetServer = createServer(socket => {
    socket.on("error", () => socket.destroy());
    socket.once("data", data => {
      const target = /^[A-Z]+ (?:https?:\/\/)?([^\s/]+)/.exec(data.toString("latin1"))?.[1];
      if (target) targets.set(target, (targets.get(target) ?? 0) + 1);
      socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    });
  });
  const port = await listen(server);
  return { port, targets, stop: () => new Promise(done => { server.close(() => done()); }) };
}

export async function randomPort(): Promise<number> {
  for (;;) {
    const probe = createServer();
    const port = await listen(probe);
    await new Promise<void>(done => { probe.close(() => done()); });
    try { assertCapturePort(port); return port; } catch { /* The system offered the live port; ask again. */ }
  }
}

function listen(server: NetServer): Promise<number> {
  return new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address && typeof address === "object") done(address.port);
      else fail(new Error("no port was assigned"));
    });
  });
}
