import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parseSkydiveArgs, skydiveHandler, SKYDIVE_USAGE } from "../../src/chatgpt/skydive";
import { CAPABILITIES } from "../../src/cli/capabilities";
import { handleChatgptCommand } from "../../src/cli/chatgpt-command";

const args = ["--model", "other/vision", "--cert", "local.pem", "--key", "local.key", "--token-file", "file"];
const token = "a".repeat(48);

describe("OpenCodex Skydive listener", () => {
  test("requires explicit routing, defaults to no control and rejects ambiguous options before discovery", async () => {
    expect(CAPABILITIES.find(c => c.command.join(" ") === "chatgpt skydive")?.usage).toBe(SKYDIVE_USAGE);
    expect(parseSkydiveArgs(args)).toMatchObject({ port: 10101, control: false, model: "other/vision" });
    expect(parseSkydiveArgs([...args, "--control"])?.control).toBe(true);
    for (const invalid of [[], args.slice(2), [...args, "--model", "bad"], [...args, "--port", "0"],
      [...args, "--worker-dir", "relative"], [...args, "--port", "65536"], [...args, "--unknown"]]) {
      expect(parseSkydiveArgs(invalid)).toBeNull();
    }
    expect(await handleChatgptCommand(["skydive"], "darwin")).toBe(64);
    expect(await handleChatgptCommand(["skydive", ...args], "linux")).toBe(1);
  });

  test("rejects wrong paths, browser origins and unauthorized offers before worker contact", async () => {
    expect(() => skydiveHandler("short", "unused")).toThrow();
    const handle = skydiveHandler(token, "unused");
    const url = "https://localhost/v1/connect";
    const headers = { authorization: "Bearer " + token, "content-type": "application/json" };
    expect((await handle(new Request(url + "/extra"))).status).toBe(404);
    expect((await handle(new Request(url))).status).toBe(405);
    for (const h of [{}, { authorization: "Bearer " + "b".repeat(48) }, { ...headers, origin: "https://example.invalid" }]) {
      expect((await handle(new Request(url, { method: "POST", headers: h }))).status).toBe(401);
    }
    expect((await handle(new Request(url, { method: "POST", headers: { ...headers, "content-encoding": "gzip" } }))).status).toBe(415);
  });

  test.skipIf(process.platform === "win32")("confines offers to the private socket and strips ambient headers", async () => {
    const dir = mkdtempSync("/tmp/ocx-sd-test-");
    const socket = join(dir, "media.sock");
    const seen: string[] = [];
    const media = Bun.serve({ unix: socket, async fetch(req) {
      seen.push(new URL(req.url).pathname + new URL(req.url).search, await req.text());
      for (const header of ["authorization", "cookie", "x-api-key"]) if (req.headers.has(header)) seen.push(header);
      return Response.json({ session: { id: "test" } }, { headers: { "set-cookie": "ignored" } });
    } });
    try {
      const handle = skydiveHandler(token, socket);
      for (const path of ["/v1/connect", "/realtime/sd", "/realtime/sd/v1/connect"]) {
        const result = await handle(new Request("https://localhost" + path + "?ignored=true", {
          method: "POST", body: "{}", headers: { authorization: "Bearer " + token,
            "content-type": "application/json", cookie: "ignore", "x-api-key": "ignore" },
        }));
        expect(result.status).toBe(200);
        expect(result.headers.has("set-cookie")).toBe(false);
        expect(await result.json()).toEqual({ session: { id: "test" } });
        expect(seen.splice(0)).toEqual(["/v1/connect", "{}"]);
      }
    } finally {
      await media.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
