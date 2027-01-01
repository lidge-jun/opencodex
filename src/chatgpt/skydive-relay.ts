import { timingSafeEqual } from "node:crypto";

const paths = new Set(["/realtime/sd", "/realtime/sd/v1/connect", "/v1/connect"]);
export const MAX_OFFER = 10 * 1024 * 1024;

// Only the JSON offer crosses into the private media worker. In particular no
// client auth, cookies, routing headers or query parameters reach the proxy.
export function skydiveHandler(token: string, socket: string) {
  if (!/^[a-zA-Z0-9]{32,256}$/.test(token)) throw new Error("Invalid engine token");
  const expected = Buffer.from("Bearer " + token);
  return async (req: Request): Promise<Response> => {
    if (!paths.has(new URL(req.url).pathname)) return new Response(null, { status: 404 });
    if (req.method !== "POST") return new Response(null, { status: 405 });
    const supplied = Buffer.from(req.headers.get("authorization") ?? "");
    if (req.headers.has("origin") || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      return new Response(null, { status: 401 });
    }
    if (req.headers.has("content-encoding") || req.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
      return new Response(null, { status: 415 });
    }
    try {
      // Load the relay only for offers so CLI discovery stays lightweight.
      const { readBodyCapped } = await import("../server/live");
      const body = await readBodyCapped(req.body, MAX_OFFER, () => "Skydive offer too large", req.signal);
      if (body instanceof Response) return new Response(null, { status: 413 });
      const answer = await fetch("http://localhost/v1/connect", {
        unix: socket, method: "POST", redirect: "error", headers: { "content-type": "application/json" },
        body, signal: AbortSignal.any([req.signal, AbortSignal.timeout(18_000)]),
      } as RequestInit);
      if (answer.status !== 200) {
        await answer.body?.cancel();
        return new Response(null, { status: [400, 409, 413, 415].includes(answer.status) ? answer.status : 502 });
      }
      return Response.json(await answer.json(), { headers: { "cache-control": "no-store" } });
    } catch {
      return new Response(null, { status: 502 });
    }
  };
}
