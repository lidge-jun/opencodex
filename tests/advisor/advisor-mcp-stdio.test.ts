import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoRoot } from "../helpers/repo-root";

const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) removeTreeWithRetry(home); });
function tempHome(prefix: string): string {
  const home = mkdtempSync(join(tmpdir(), prefix));
  homes.push(home);
  return home;
}

const advisorStdioFixture = `
  import { serveAdvisorMcp } from "./src/advisor/mcp-server.ts";

  const { promise: cancellation, resolve: release } = Promise.withResolvers();
  const fetchImpl = async (url, init) => {
    if (url !== "http://advisor.test.invalid/api/advisor/consult" || init.method !== "POST") {
      throw new Error("Unexpected fixture request");
    }
    const { question, consultationId, budgetId, waitMs } = JSON.parse(init.body);
    if (question === "start" && budgetId === "wire-test" && waitMs === 20_000) {
      return Response.json({ status: "in_progress", consultationId: "fixture-consult", elapsedMs: 31 });
    }
    if (consultationId === "fixture-consult") {
      return Response.json({ status: "completed", content: "Fixture advice" });
    }
    if (question === "independent") {
      await cancellation;
      init.signal.throwIfAborted();
      return Response.json({ status: "completed", content: "Independent advice" });
    }
    if (question === "cancel me" || question === "close me") {
      return new Promise((_, reject) => {
        init.signal.addEventListener("abort", () => {
          console.error("Fixture abort: " + question);
          if (question === "cancel me") release();
          reject(init.signal.reason);
        }, { once: true });
      });
    }
    throw new Error("Unexpected fixture payload");
  };
  globalThis.fetch = () => { throw new Error("Unexpected network request"); };
  await serveAdvisorMcp({ baseUrl: "http://advisor.test.invalid", fetchImpl, waitMs: 20_000, progressIntervalMs: 25 });
`;

type AdvisorMcpFrame = {
  id?: number;
  method?: string;
  params?: { progressToken?: string };
  result?: { content?: Array<{ text: string }> };
};

describe("Advisor MCP stdio", () => {
  test.each(["2025-06-18", "2025-11-25", "2026-07-28"])("serves %s, isolates cancellation, and closes on EOF", async version => {
    const child = Bun.spawn([process.execPath, "-e", advisorStdioFixture], {
      cwd: repoRoot(),
      env: { ...process.env, OPENCODEX_HOME: tempHome("ocx-advisor-stdio-"), OPENCODEX_ADMIN_AUTH_TOKEN: "" },
      stdin: "pipe", stdout: "pipe", stderr: "pipe", timeout: 30_000, killSignal: "SIGKILL",
    });
    const stderr = child.stderr.text();
    const stdout = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
    const frames: AdvisorMcpFrame[] = [];
    let buffer = "";
    async function readFrame(): Promise<AdvisorMcpFrame | undefined> {
      let newline = buffer.indexOf("\n");
      while (newline === -1) {
        const chunk = await stdout.read();
        if (chunk.done) {
          expect(buffer).toBe("");
          return;
        }
        buffer += chunk.value;
        newline = buffer.indexOf("\n");
      }
      const frame: AdvisorMcpFrame = JSON.parse(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      expect(frame).toMatchObject({ jsonrpc: "2.0" });
      frames.push(frame);
      return frame;
    }
    async function receive(matches: (frame: AdvisorMcpFrame) => boolean): Promise<AdvisorMcpFrame> {
      let frame = frames.find(matches);
      while (!frame) {
        const next = await readFrame();
        if (!next) throw new Error(`Advisor MCP stopped before the expected frame (exit ${await child.exited}): ${await stderr}`);
        if (matches(next)) frame = next;
      }
      return frame;
    }
    function send(method: string, params: Record<string, unknown> = {}, id?: number) {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      child.stdin.flush();
    }
    const modern = version === "2026-07-28";
    const clientInfo = { name: "advisor-stdio-test", version: "1.0.0" };
    const metadata = modern ? {
      "io.modelcontextprotocol/protocolVersion": version,
      "io.modelcontextprotocol/clientInfo": clientInfo,
      "io.modelcontextprotocol/clientCapabilities": {},
    } : {};
    const reply = (id: number) => receive(frame => frame.id === id);
    const progress = (token: string) => receive(frame => frame.method === "notifications/progress" && frame.params?.progressToken === token);
    function call(id: number, args: Record<string, unknown>, progressToken?: string) {
      send("tools/call", {
        name: "consult_advisor", arguments: args,
        _meta: { ...metadata, ...(progressToken === undefined ? {} : { progressToken }) },
      }, id);
    }
    try {
      if (modern) {
        send("server/discover", { _meta: metadata }, 1);
        expect((await reply(1)).result).toMatchObject({
          resultType: "complete", supportedVersions: expect.arrayContaining([version]), capabilities: { tools: {} },
          _meta: { "io.modelcontextprotocol/serverInfo": { name: "opencodex-advisor" } },
        });
      } else {
        send("initialize", { protocolVersion: version, capabilities: {}, clientInfo }, 1);
        expect((await reply(1)).result).toMatchObject({
          protocolVersion: version, capabilities: { tools: {} }, serverInfo: { name: "opencodex-advisor" },
        });
        send("notifications/initialized");
      }
      send("tools/list", { _meta: metadata }, 2);
      expect((await reply(2)).result).toMatchObject({ tools: [{
        name: "consult_advisor", annotations: { readOnlyHint: false, openWorldHint: true },
        inputSchema: { type: "object", properties: { question: { type: "string" }, consultationId: { type: "string" } } },
      }] });

      call(3, { question: " " });
      expect((await reply(3)).result).toMatchObject({ isError: true, content: [{ type: "text", text: expect.stringContaining("non-empty question") }] });
      call(4, { question: " start ", taskId: "wire-test" });
      const started = (await reply(4)).result;
      if (modern) expect(started).toHaveProperty("resultType", "complete");
      const continuation = JSON.parse(started?.content?.[0]?.text ?? "null");
      expect(continuation).toMatchObject({ status: "in_progress", nextCallArguments: { consultationId: "fixture-consult", afterElapsedMs: 31 } });
      call(5, continuation.nextCallArguments);
      expect((await reply(5)).result).toMatchObject({ content: [{ type: "text", text: "Fixture advice" }] });

      call(6, { question: "cancel me" }, "cancel-progress");
      call(7, { question: "independent" }, "independent-progress");
      await progress("cancel-progress");
      await progress("independent-progress");
      send("notifications/cancelled", { requestId: 6 });
      expect((await reply(7)).result).toMatchObject({ content: [{ type: "text", text: "Independent advice" }] });

      call(8, { question: "close me" }, "close-progress");
      await progress("close-progress");
      child.stdin.end();
      while (await readFrame()) { /* collect any final frames before EOF */ }
      expect(await child.exited).toBe(0);
      expect(await stderr).toContain("Fixture abort: cancel me");
      expect(await stderr).toContain("Fixture abort: close me");
      expect(frames.some(frame => frame.id === 6 || frame.id === 8)).toBe(false);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      await child.exited;
      stdout.releaseLock();
    }
  }, 35_000);
});
