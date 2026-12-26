import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { parseMediaModels } from "../../src/cli/media-mcp";
import { repoPath } from "../helpers/repo-root";
import { removeTreeWithRetry } from "../helpers/remove-tree";

test("media requires explicit model IDs, never a target URL or credential flag", () => {
  for (const args of [[], ["mcp"], ["mcp", "--model"], ["mcp", "--model", "https://example.org"],
    ["mcp", "--key", "secret"], ["mcp", "--model", "one", "--json"]]) {
    expect(parseMediaModels(args)).toBeUndefined();
  }
  expect(parseMediaModels(["mcp", "--model", "one", "--model", "one"])).toEqual(["one"]);
});

test("stdio media tools use one local relay POST, validate images, and never retry or follow redirects", async () => {
  const home = mkdtempSync(join(tmpdir(), "ocx-media-"));
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const posts: unknown[] = [];
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let unexpected = 0;
  const proxy = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/healthz") return Response.json({ service: "opencodex", status: "ok", pid: process.pid });
      if (path !== "/v1/images/generations" || req.method !== "POST" || req.headers.has("authorization") || req.headers.has("x-opencodex-api-key")) {
        unexpected++;
        return new Response(null, { status: 403 });
      }
      posts.push(await req.json());
      if (posts.length === 2) return Response.redirect(new URL("/other", req.url), 307);
      if (posts.length === 3) return Response.json({ data: [{ url: new URL("/other", req.url).href }] });
      if (posts.length === 4) return new Response("private upstream error", { status: 429 });
      if (posts.length === 5) {
        started.resolve();
        await release.promise;
      }
      return Response.json({ data: [{ b64_json: png }] });
    },
  });
  const client = new Client({ name: "test-media", version: "1" });
  try {
    const configPath = join(home, "config.json");
    const config = { port: proxy.port, defaultProvider: "demo", providers: {
      demo: { adapter: "openai-responses", baseUrl: "https://example.invalid/v1", authMode: "key" },
    } };
    writeFileSync(configPath, JSON.stringify(config));
    // Keep even a regression in proxy discovery away from a developer's real relay.
    const guard = join(home, "guard.js");
    writeFileSync(guard, `
      const original = globalThis.fetch;
      globalThis.fetch = Object.assign((input, init) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.origin !== "http://127.0.0.1:${proxy.port}") throw new Error("Unexpected test origin");
        return original(input, init);
      }, original);
    `);
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: ["--preload", guard, repoPath("src/cli.ts"), "media", "mcp", "--model", "demo", "--model", "second"],
      env: { HOME: home, OPENCODEX_HOME: home, CODEX_HOME: join(home, "codex") },
      stderr: "inherit",
    }));
    expect((await client.listTools()).tools.map(t => t.name).sort()).toEqual(["generate_image", "list_media_models"]);
    expect((await client.callTool({ name: "list_media_models" })).content).toEqual([{ type: "text", text: '["demo","second"]' }]);
    const call = (extra = {}) => client.callTool({ name: "generate_image", arguments: { model: "demo", prompt: "circle", ...extra } });
    for (const args of [{ model: "other" }, { prompt: " " }, { n: 2 }, { provider: "override" }]) {
      expect((await call(args)).isError).toBe(true);
    }
    expect(posts).toHaveLength(0);
    writeFileSync(configPath, JSON.stringify({ ...config, defaultProvider: "missing" }));
    expect((await call()).content).toEqual([{ type: "text", text: "Valid local proxy configuration required." }]);
    expect(posts).toHaveLength(0);
    writeFileSync(configPath, JSON.stringify(config));
    expect((await call()).content).toEqual([{ type: "image", data: png, mimeType: "image/png" }]);
    expect(posts).toEqual([{ model: "demo", prompt: "circle", n: 1 }]);
    for (let i = 0; i < 3; i++) {
      const result = await call();
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toContain("private upstream error");
    }
    expect(posts).toHaveLength(4);
    const pending = call();
    await started.promise;
    expect((await call()).isError).toBe(true);
    release.resolve();
    expect((await pending).isError).toBeFalsy();
    expect(posts).toHaveLength(5);
    expect(unexpected).toBe(0);
  } finally {
    release.resolve();
    await client.close();
    await proxy.stop(true);
    removeTreeWithRetry(home);
  }
}, 15000);
