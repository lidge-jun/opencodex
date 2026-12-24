/** `/api/colab/clients`: the state per coding client, connecting and disconnecting, in a temporary home. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { handleManagementAPI } from "../../src/server/management-api";
import { setColabClientOptionsForTests } from "../../src/server/management/colab-client-routes";
import type { OcxConfig } from "../../src/types";
import { ColabFixture } from "../helpers/google-colab-fixture";
import { ManagementRequest } from "../helpers/management-auth";

let google: ColabFixture;
const config: OcxConfig = { port: 10100, defaultProvider: "none", providers: {} };

async function call(method: string, path: string, body?: unknown): Promise<{ status: number; body: Record<string, any> }> {
  const request = new ManagementRequest(`http://localhost${path}`, {
    method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
  const response = await handleManagementAPI(request, new URL(request.url), config, {}, "admin-token");
  return { status: response!.status, body: await response!.json() as Record<string, any> };
}

beforeEach(() => {
  google = new ColabFixture();
  setColabClientOptionsForTests({ homeDir: google.home, configDir: join(google.home, ".opencodex") });
});
afterEach(async () => {
  setColabClientOptionsForTests(undefined);
  await google.dispose();
});

test("lists, connects and disconnects a client", async () => {
  const listed = await call("GET", "/api/colab/clients");
  expect(listed.status).toBe(200);
  expect(listed.body.clients).toHaveLength(9);
  expect(listed.body.clients[0]).toEqual({
    id: "codex", label: "Codex", detected: false, state: "not_connected", recorded: false, configPath: join(google.home, ".codex", "config.toml"), roots: [], note: expect.any(String),
  });
  expect(await call("PUT", "/api/colab/clients/claude")).toMatchObject({ status: 404, body: { code: "client_not_found" } });

  const path = join(google.home, ".claude.json");
  writeFileSync(path, "{}\n");
  expect(await call("PUT", "/api/colab/clients/claude", { roots: [google.home] })).toMatchObject({ status: 200, body: { ok: true, changed: true, client: { state: "connected", roots: [google.home] } } });
  // Without a body the named folders stay.
  expect(await call("PUT", "/api/colab/clients/claude")).toMatchObject({ status: 200, body: { changed: false, client: { roots: [google.home] } } });
  expect(await call("DELETE", "/api/colab/clients/claude")).toMatchObject({ status: 200, body: { ok: true, changed: true, client: { state: "not_connected" } } });
  expect(readFileSync(path, "utf8")).toBe("{}\n");
});

test("refuses with a code and a fitting status", async () => {
  mkdirSync(join(google.home, ".codex"));
  writeFileSync(join(google.home, ".codex", "config.toml"), '[mcp_servers.opencodex-colab]\ncommand = "mine"\n');
  expect(await call("PUT", "/api/colab/clients/codex")).toMatchObject({ status: 409, body: { code: "foreign_entry" } });
  expect(await call("DELETE", "/api/colab/clients/codex")).toMatchObject({ status: 409, body: { code: "foreign_entry" } });
  expect(await call("PUT", "/api/colab/clients/notepad")).toMatchObject({ status: 404, body: { code: "client_unknown" } });
  for (const body of [{ roots: "all" }, { roots: [1] }, { roots: [" "] }, [], "{"]) {
    expect(await call("PUT", "/api/colab/clients/codex", body)).toMatchObject({ status: 400, body: { code: "invalid_body" } });
  }
});
