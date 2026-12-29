/** Verifying the combos replaces the write fence and takes over the file, so a dashboard session needs its CSRF token for it. */
import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getConfigPath, loadConfig, saveConfig } from "../../src/config";
import { startServer } from "../../src/server";
import type { OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const PATHS = ["/api/combos/verify", "/api/combos/verify?fence=replace"];
const READS = ["/api/combos", "/api/combos?authoritative=disk", "/api/combos?authoritative=disk&fence=replace", ...PATHS];

test("only a dashboard request with a valid CSRF token verifies the combos, and no GET does", async () => {
  const previousHome = process.env.OPENCODEX_HOME;
  const home = mkdtempSync(join(tmpdir(), "ocx-combo-verify-"));
  process.env.OPENCODEX_HOME = home;
  const combo = { targets: [{ provider: "a", model: "m1" }] };
  saveConfig({
    port: 10100, hostname: "127.0.0.1", defaultProvider: "a",
    providers: { a: { adapter: "openai-chat", baseUrl: "http://127.0.0.1:1/v1", allowPrivateNetwork: true, apiKey: "ka", models: ["m1"], liveModels: false } },
    combos: { free: combo },
  } as OcxConfig);
  const server = startServer(0);
  try {
    const html = await (await fetch(new URL("/opencodex-session", server.url))).text();
    const meta = (name: string) => html.match(new RegExp('name="opencodex-session-' + name + '" content="([^"]+)"'))![1]!;
    const session = { Origin: server.url.origin, "x-opencodex-api-key": meta("token"), "x-opencodex-gui-origin": server.url.origin };
    const send = (method: string, path: string, headers: Record<string, string> = {}) => fetch(new URL(path, server.url), { method, headers: { ...session, ...headers } });
    const state = async () => {
      const { writeFence, combos } = await (await send("GET", "/api/combos")).json() as { writeFence: string; combos: { id: string }[] };
      return { writeFence, ids: combos.map(row => row.id) };
    };
    const before = await state();
    expect(before.ids).toEqual(["free"]);
    // Another process adds a combo that this proxy has not taken over.
    writeFileSync(getConfigPath(), JSON.stringify({ ...loadConfig(), combos: { free: combo, added: combo } }));

    for (const path of PATHS) {
      for (const headers of [{}, { "x-opencodex-csrf-token": "wrong" }, { "x-opencodex-csrf-token": meta("csrf"), Origin: "http://attacker.test" }]) {
        expect([path, (await send("POST", path, headers)).status]).toEqual([path, 401]);
        expect(await state()).toEqual(before);
      }
    }
    for (const path of READS) {
      await (await send("GET", path, { "x-opencodex-csrf-token": meta("csrf") })).text();
      expect([path, await state()]).toEqual([path, before]);
    }

    const csrf = { "x-opencodex-csrf-token": meta("csrf") };
    const verified = await send("POST", PATHS[0]!, csrf);
    expect(verified.status).toBe(200);
    expect(await verified.json()).toMatchObject({ writeFence: before.writeFence, combos: [{ id: "added" }, { id: "free" }] });
    expect(await state()).toEqual({ writeFence: before.writeFence, ids: ["added", "free"] });
    const replaced = await (await send("POST", PATHS[1]!, csrf)).json() as { writeFence: string };
    expect(replaced.writeFence).not.toBe(before.writeFence);
    expect((await state()).writeFence).toBe(replaced.writeFence);
  } finally {
    await server.stop(true);
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousHome;
    removeTreeWithRetry(home);
  }
});
