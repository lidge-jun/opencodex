import { afterEach, beforeEach, expect, test } from "bun:test";
import { EXPECTED_BUILD_HEADER, runtimeBuildKey } from "../../src/protocols/runtime-capabilities";
import { runtimeCapabilities } from "../../src/server/runtime-capabilities";
import { startServer } from "../../src/server";
import { createTempHome, type TempHome } from "../helpers/temp-home";

const ADMIN_TOKEN = "expected-build-admin-token";
let home: TempHome;
let previousToken: string | undefined;
beforeEach(() => {
  home = createTempHome("ocx-expected-build-");
  previousToken = process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
  process.env.OPENCODEX_ADMIN_AUTH_TOKEN = ADMIN_TOKEN;
});
afterEach(() => {
  if (previousToken === undefined) delete process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
  else process.env.OPENCODEX_ADMIN_AUTH_TOKEN = previousToken;
  home.remove();
});

test("a management write prepared for another build is refused before it changes anything", async () => {
  const server = startServer(0);
  try {
    const url = new URL("/api/settings", server.url);
    const read = async () => (await fetch(url, { headers: { "x-opencodex-api-key": ADMIN_TOKEN } }).then(response => response.json()) as { streamMode?: unknown }).streamMode;
    const write = (headers: Record<string, string>, streamMode: string) => fetch(url, {
      method: "PUT", headers: { "content-type": "application/json", "x-opencodex-api-key": ADMIN_TOKEN, ...headers }, body: JSON.stringify({ streamMode }),
    });
    const before = await read();
    const other = before === "auto" ? "eager-relay" : "auto";
    const refused = await write({ [EXPECTED_BUILD_HEADER]: "0.0.1+" }, other);
    expect(refused.status).toBe(412);
    expect(await refused.json()).toMatchObject({ code: "server_build_changed" });
    expect(await read()).toEqual(before);

    // The build itself, and a caller that names none, are served as before.
    expect((await write({ [EXPECTED_BUILD_HEADER]: runtimeBuildKey(runtimeCapabilities) }, other)).status).toBe(200);
    expect(await read()).toBe(other);
    expect((await write({}, other)).status).toBe(200);
    // A dashboard on another allowed origin asks first; the browser sends the write only if the header is listed.
    const origin = new URL(server.url).origin;
    const preflight = await fetch(url, { method: "OPTIONS", headers: {
      Origin: origin, "Access-Control-Request-Method": "PUT", "Access-Control-Request-Headers": "content-type,x-opencodex-api-key," + EXPECTED_BUILD_HEADER,
    } });
    expect(preflight.ok).toBe(true);
    expect(preflight.headers.get("access-control-allow-origin")).toBe(origin);
    const allowed = preflight.headers.get("access-control-allow-headers")!.toLowerCase().split(",").map(name => name.trim());
    expect(allowed).toEqual(expect.arrayContaining(["content-type", "x-opencodex-api-key", EXPECTED_BUILD_HEADER]));
    // An unauthenticated caller learns nothing new.
    expect((await fetch(url, { method: "PUT", headers: { [EXPECTED_BUILD_HEADER]: "0.0.1+" } })).status).toBe(401);
  } finally { await server.stop(true); }
});
