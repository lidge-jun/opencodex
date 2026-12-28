import { BUILD_CHANGED_CODE, EXPECTED_BUILD_HEADER, runtimeBuildKey } from "../../../src/protocols/runtime-capabilities";

/**
 * What a server of a given build answers to the dashboard's version check
 * (GET /api/system/capabilities and GET /healthz).
 */
export const N = "2.100.39";
export const N_MINUS_1 = "2.100.38";
export const N_PLUS_1 = "2.100.40";
export const SHA_A = "a".repeat(40);
export const SHA_B = "b".repeat(40);

/** comparesBuilds is false for a build with the capability route but without src/server/expected-build.ts. */
export interface FakeBuild { comparesBuilds?: boolean; version: string; buildSha?: string | null; required?: string[]; /** False for v2.100.38 and older. */ capabilities?: boolean }

export function capabilityDocument({ version, buildSha = null, required = ["management-read/1"], comparesBuilds = true }: FakeBuild) {
  return {
    schema: 1, component: "proxy", version, buildSha, engine: "ts", protocol: "2026-09-25.2",
    stateRead: { config: [1, 2] }, required, optional: ["system-restart/1", ...(comparesBuilds ? ["expected-build/1"] : [])], abi: { "core-wasm": 1 },
  };
}

/** Null for every path that is not part of the version check. */
export function answerVersionCheck(build: FakeBuild, path: string): Response | null {
  if (path === "/api/system/capabilities") {
    return build.capabilities === false ? Response.json({ error: "not_found" }, { status: 404 }) : Response.json(capabilityDocument(build));
  }
  if (path !== "/healthz") return null;
  return Response.json({
    service: "opencodex", status: "ok", version: build.version, uptime: 1, pid: 1,
    ...(build.capabilities === false ? {} : { engine: "ts", buildSha: build.buildSha ?? null }),
  });
}

/**
 * A proxy whose dashboard sessions live in its own memory, like src/server/gui-session.ts. swap()
 * replaces the process: the new one knows none of the old tokens and issues its own.
 */
export function createFakeProxy(first: FakeBuild, origin = "http://localhost") {
  let build = first;
  let generation = 0;
  let down = false;
  let issuesSessions = true;
  const requests: { method: string; path: string; version: string; admitted: boolean; expectedBuild?: string }[] = [];
  const routes = new Map<string, (request: { method: string; body: unknown }) => Response | Promise<Response>>();
  /** Runs before a request is answered, so a test can replace the server between two requests. */
  let beforeAnswer: ((method: string, path: string) => void) | null = null;
  const token = () => "ocx_session_generation" + generation;
  const sessionHtml = () => [
    ["opencodex-session-token", token()], ["opencodex-session-csrf", "csrf"],
    ["opencodex-session-origin", origin], ["opencodex-session-server-origin", origin],
  ].map(([name, content]) => '<meta name="' + name + '" content="' + content + '">').join("");

  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), origin);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    init?.signal?.throwIfAborted();
    beforeAnswer?.(method, url.pathname);
    if (down) throw new TypeError("Failed to fetch");
    if (url.pathname === "/opencodex-session" && !issuesSessions) return new Response(null, { status: 403 });
    if (url.pathname === "/opencodex-session") return new Response(sessionHtml(), { headers: { "content-type": "text/html" } });
    if (url.pathname === "/healthz") return routes.get("CHECK /healthz")?.({ method, body: null }) ?? answerVersionCheck(build, url.pathname)!;
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const presented = headers.get("X-OpenCodex-API-Key");
    const admitted = presented === token() || presented === "admin-token";
    requests.push({ method, path: url.pathname, version: build.version, admitted });
    if (!admitted) return Response.json({ error: "unauthorized" }, { status: 401 });
    // src/server/expected-build.ts
    const expected = headers.get(EXPECTED_BUILD_HEADER);
    if (expected !== null) requests.at(-1)!.expectedBuild = expected;
    if (expected !== null && build.capabilities !== false && build.comparesBuilds !== false && expected !== runtimeBuildKey({ version: build.version, buildSha: build.buildSha ?? null })) {
      requests.at(-1)!.admitted = false;
      return Response.json({ error: "replaced", code: BUILD_CHANGED_CODE }, { status: 412 });
    }
    const replaced = routes.get("CHECK " + url.pathname);
    if (replaced) return replaced({ method, body: null });
    const check = answerVersionCheck(build, url.pathname);
    if (check) return check;
    const route = routes.get(method + " " + url.pathname);
    if (route) return route({ method, body: init?.body ? JSON.parse(String(init.body)) : null });
    return Response.json(method === "GET" ? { error: "not_found" } : { ok: true }, { status: method === "GET" ? 404 : 200 });
  }) as typeof fetch;

  return {
    fetch: fetchImpl,
    sessionHtml,
    route: (key: string, answer: (request: { method: string; body: unknown }) => Response | Promise<Response>) => { routes.set(key, answer); },
    swap: (next: FakeBuild) => { build = next; generation += 1; },
    stop: () => { down = true; },
    /** A non-loopback bind: the dashboard has to sign in with the admin token, "admin-token" here. */
    requireAdminToken: () => { issuesSessions = false; },
    before: (hook: typeof beforeAnswer) => { beforeAnswer = hook; },
    /** Requests that would change something and were let in. */
    writes: () => requests.filter(request => request.admitted && request.method !== "GET"),
    requests,
  };
}
