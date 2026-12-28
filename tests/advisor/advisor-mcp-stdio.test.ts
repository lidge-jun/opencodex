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
    const payload = JSON.parse(init.body);
    const { question, consultationId, budgetId, waitMs } = payload;
    if ("taskId" in payload || "sessionId" in payload) console.error("Unexpected transcript selector");
    if (question === "cancel me" && budgetId !== "task-a") console.error("Unexpected task budget");
    if (question === "independent" && budgetId !== "session-b") console.error("Unexpected session budget");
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
  await serveAdvisorMcp({ baseUrl: "http://advisor.test.invalid", fetchImpl, waitMs: 20_000, progressIntervalMs: 25,
    onShutdownTimeout() { console.error("Shutdown timed out"); } });
  console.error("Fixture host returned");
`;

type AdvisorMcpFrame = {
  id?: number;
  method?: string;
  params?: { progressToken?: string };
  result?: { content?: Array<{ text: string }> };
};

describe("Advisor MCP stdio", () => {
  test.each([
    ["2024-10-07", "stdin"],
    ["2024-11-05", "stdin"],
    ["2025-03-26", "stdin"],
    ["2025-06-18", "stdin"],
    ["2025-11-25", "stdin"],
    ["2026-07-28", "stdin"],
    ["2025-11-25", "stdout"],
  ] as const)("serves %s, isolates cancellation, and closes on %s loss", async (version, closedStream) => {
    const child = Bun.spawn([process.execPath, "-e", advisorStdioFixture], {
      cwd: repoRoot(),
      env: { ...process.env, OPENCODEX_HOME: tempHome("ocx-advisor-stdio-"), OPENCODEX_ADMIN_AUTH_TOKEN: "" },
      stdin: "pipe", stdout: "pipe", stderr: "pipe", timeout: closedStream === "stdout" ? 8_000 : 30_000, killSignal: "SIGKILL",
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
    const modernMetadata = {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": clientInfo,
      "io.modelcontextprotocol/clientCapabilities": {},
    };
    const metadata = modern ? modernMetadata : {};
    const reply = (id: number) => receive(frame => frame.id === id);
    const progress = (token: string) => receive(frame => frame.method === "notifications/progress" && frame.params?.progressToken === token);
    function call(id: number, args: Record<string, unknown>, progressToken?: string) {
      send("tools/call", {
        name: "consult_advisor", arguments: args,
        _meta: { ...metadata, ...(progressToken === undefined ? {} : { progressToken }) },
      }, id);
    }
    try {
      if (modern || closedStream === "stdout") {
        send("server/discover", { _meta: modernMetadata }, 0);
        expect((await reply(0)).result).toMatchObject({
          resultType: "complete", supportedVersions: expect.arrayContaining(["2026-07-28"]), capabilities: { tools: {} },
          _meta: { "io.modelcontextprotocol/serverInfo": { name: "opencodex-advisor" } },
        });
      }
      if (!modern) {
        send("initialize", { protocolVersion: version, capabilities: {}, clientInfo }, 1);
        expect((await reply(1)).result).toMatchObject({
          protocolVersion: version, capabilities: { tools: {} }, serverInfo: { name: "opencodex-advisor" },
        });
        send("notifications/initialized");
      }
      send("tools/list", { _meta: metadata }, 2);
      expect((await reply(2)).result).toMatchObject({ tools: [{
        name: "consult_advisor", annotations: { readOnlyHint: false, openWorldHint: true },
        description: expect.stringContaining("do not resubmit the question"),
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

      call(6, { question: "cancel me", taskId: "task-a", sessionId: "session-a" }, "cancel-progress");
      call(7, { question: "independent", sessionId: "session-b" }, "independent-progress");
      await progress("cancel-progress");
      await progress("independent-progress");
      send("notifications/cancelled", { requestId: 6 });
      expect((await reply(7)).result).toMatchObject({ content: [{ type: "text", text: "Independent advice" }] });

      call(8, { question: "close me" }, "close-progress");
      await progress("close-progress");
      if (closedStream === "stdout") {
        // Keep stdin open so a failed progress write is the only shutdown trigger.
        await stdout.cancel();
      } else {
        child.stdin.end();
        while (await readFrame()) { /* collect any final frames before EOF */ }
      }
      const exit = await child.exited;
      const diagnostics = await stderr;
      expect(diagnostics).not.toContain("Unexpected");
      expect(diagnostics).toContain("Fixture abort: cancel me");
      expect(diagnostics).toContain("Fixture abort: close me");
      expect(diagnostics).toContain("Fixture host returned");
      expect(exit).toBe(0);
      expect(frames.some(frame => frame.id === 6 || frame.id === 8)).toBe(false);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      await child.exited;
      stdout.releaseLock();
    }
  }, 35_000);
});

const listen = JSON.stringify({
  jsonrpc: "2.0", id: 11, method: "subscriptions/listen",
  params: {
    _meta: {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { name: "advisor-stdio-test", version: "1.0.0" },
      "io.modelcontextprotocol/clientCapabilities": {},
    },
    notifications: { toolsListChanged: true },
  },
}) + "\n";

/** Half-close only once the wire has acknowledged the subscription. */
async function runUntilEof(fixture: string) {
  const child = Bun.spawn([process.execPath, "--no-env-file", "-e", fixture], {
    cwd: repoRoot(), env: { ...process.env, OPENCODEX_HOME: tempHome("ocx-advisor-eof-") },
    stdin: "pipe", stdout: "pipe", stderr: "pipe", timeout: 8_000, killSignal: "SIGKILL",
  });
  const stderr = child.stderr.text();
  let buffer = "";
  let halfClosed = false;
  try {
    child.stdin.write(listen);
    await child.stdin.flush();
    for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) {
      buffer += chunk;
      if (!halfClosed && buffer.includes("\n")) {
        expect(JSON.parse(buffer.split("\n")[0]!).method).toBe("notifications/subscriptions/acknowledged");
        halfClosed = true;
        child.stdin.end();
      }
    }
    expect(halfClosed).toBe(true);
    const status = await child.exited;
    expect(child.signalCode).toBeNull();
    return { status, diagnostics: await stderr, frames: buffer.trim().split("\n").map(line => JSON.parse(line)) };
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    await child.exited;
  }
}

test("stdin EOF lets an acknowledged subscription finish on a healthy output", async () => {
  const { status, diagnostics, frames } = await runUntilEof(advisorStdioFixture);
  expect(status).toBe(0);
  expect(diagnostics).toContain("Fixture host returned");
  expect(diagnostics).not.toContain("Shutdown timed out");
  expect(frames).toHaveLength(2);
  expect(frames[1]).toMatchObject({ id: 11, result: { resultType: "complete" } });
}, 12_000);

test.each(["cli", "preset", "embedded"] as const)("stdin EOF reports a drain timeout to the %s caller", async mode => {
  const { status, diagnostics, frames } = await runUntilEof(`
    import { runAdvisorMcpCli, serveAdvisorMcp } from "./src/advisor/mcp-server.ts";
    globalThis.fetch = () => { throw new Error("Unexpected network request"); };
    const write = process.stdout.write.bind(process.stdout);
    let finish;
    process.stdout.write = (chunk, ...args) => {
      if (JSON.parse(chunk.toString()).result?.resultType !== "complete") return write(chunk, ...args);
      finish = args.at(-1);
      console.error("held completion");
      return false;
    };
    const mode = "${mode}";
    process.exitCode = mode === "preset" ? 7 : 0;
    if (mode === "embedded") {
      let notices = 0;
      await serveAdvisorMcp({ onShutdownTimeout() { notices++; } });
      finish();
      console.error("host returned", notices);
    } else await runAdvisorMcpCli();
  `);
  expect(frames).toHaveLength(1);
  expect(diagnostics).toContain("held completion");
  if (mode === "embedded") expect(diagnostics.trim().split("\n").at(-1)).toBe("host returned 1");
  expect(status).toBe(mode === "cli" ? 1 : mode === "preset" ? 7 : 0);
}, 12_000);

const testShutdown = process.platform === "win32" ? test.skip : test;

testShutdown("repeated embedded shutdown keeps host input flowing and shares late-write guards", async () => {
  const fixture = `
    import { serveAdvisorMcp } from "./src/advisor/mcp-server.ts";
    const pending = [];
    const count = () => [process.stdout.listenerCount("error"), process.stdout.listenerCount("close")];
    const before = count();
    const write = process.stdout.write.bind(process.stdout);
    const received = [];
    const observe = chunk => received.push(chunk.toString());
    process.stdin.on("data", observe);
    process.stdout.write = (chunk, ...args) => {
      const frame = JSON.parse(chunk.toString());
      if (frame.result?.resultType === "complete") {
        pending.push(args.at(-1));
        return false;
      }
      const result = write(chunk, ...args);
      if (frame.method === "notifications/subscriptions/acknowledged") process.kill(process.pid, "SIGTERM");
      return result;
    };
    for (let i = 0; i < 2; i++) {
      console.error("ready");
      await serveAdvisorMcp();
    }
    process.stdout.write = write;
    const guards = count().map((n, i) => n - before[i]);
    const flowing = process.stdin.readableFlowing;
    console.error("detached");
    await new Promise(resolve => process.stdin.once("end", resolve));
    process.stdin.off("data", observe);
    pending[0]();
    const error = Object.assign(new Error("pipe closed"), { code: "EPIPE" });
    pending[1](error);
    await new Promise(resolve => setImmediate(resolve));
    process.stdout.emit("error", error);
    console.log(JSON.stringify({ guards, flowing, restored: before.join() === count().join(),
      received: received.join("").endsWith("host input\\n") }));
  `;
  const child = Bun.spawn([process.execPath, "--no-env-file", "-e", fixture], {
    cwd: repoRoot(), env: { ...process.env, OPENCODEX_HOME: tempHome("ocx-advisor-repeat-") },
    stdin: "pipe", stdout: "pipe", stderr: "pipe", timeout: 10_000, killSignal: "SIGKILL",
  });
  const stdout = child.stdout.text();
  let lines = "";
  try {
    for await (const chunk of child.stderr.pipeThrough(new TextDecoderStream())) {
      lines += chunk;
      const complete = lines.split("\n");
      lines = complete.pop()!;
      for (const step of complete) {
        if (step === "ready") { child.stdin.write(listen); await child.stdin.flush(); }
        if (step === "detached") { child.stdin.write("host input\n"); child.stdin.end(); }
      }
    }
    expect(await child.exited).toBe(0);
    expect(JSON.parse((await stdout).trim().split("\n").at(-1)!)).toEqual({
      guards: [1, 1], flowing: true, restored: true, received: true,
    });
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    await child.exited;
  }
}, 13_000);

testShutdown.each(["draining", "blocked", "embedded", "late-error", "host-listener"] as const)("SIGTERM with a live subscription and %s stdout", async mode => {
  // Do not start reading the pipe in the blocked case. The child acknowledges the
  // subscription on stderr first, then fills the pipe without closing either end.
  const fixture = `
    import { runAdvisorMcpCli, serveAdvisorMcp } from "./src/advisor/mcp-server.ts";
    const mode = process.env.STDIO_TEST_MODE;
    const embedded = mode !== "draining" && mode !== "blocked";
    let finish;
    let errors = 0;
    if (mode === "host-listener") process.stdout.on("error", () => errors++);
    const listeners = () => [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM"),
      process.stdin.listenerCount("data"), process.stdin.listenerCount("end"), process.stdin.listenerCount("close"),
      process.stdout.listenerCount("error"), process.stdout.listenerCount("close")].join(",");
    const before = listeners();
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk, ...args) => {
      const frame = JSON.parse(chunk.toString());
      if (embedded && frame.id === 11 && frame.result?.resultType === "complete") {
        // Complete the write only after control returns to the embedding application.
        finish = args.at(-1);
        console.error("held completion");
        return false;
      }
      const accepted = write(chunk, ...args);
      if (frame.method === "notifications/subscriptions/acknowledged") {
        console.error("ack");
        if (mode === "blocked") {
          const drained = write(" ".repeat(2 * 1024 * 1024));
          console.error("backpressure", !drained);
        }
        process.kill(process.pid, "SIGTERM");
      }
      return accepted;
    };
    globalThis.fetch = () => { throw new Error("Unexpected network request"); };
    if (embedded) await serveAdvisorMcp();
    else await runAdvisorMcpCli();
    process.stdout.write = write;
    if (embedded) {
      if (mode === "embedded") finish();
      else {
        const error = Object.assign(new Error("reader closed"), { code: "EPIPE" });
        finish(error);
        await new Promise(resolve => setImmediate(resolve));
        process.stdout.emit("error", error);
      }
      await new Promise(resolve => setImmediate(resolve));
      if (errors !== (mode === "host-listener" ? 1 : 0)) console.error("Unexpected host event count");
    }
    if (listeners() !== before || process.stdout.destroyed) console.error("Unexpected listener or closed stdout");
    console.error("host returned");
  `;
  const child = Bun.spawn([process.execPath, "--no-env-file", "-e", fixture], {
    cwd: repoRoot(), env: { ...process.env, OPENCODEX_HOME: tempHome("ocx-advisor-sub-"), STDIO_TEST_MODE: mode },
    stdin: "pipe", stdout: "pipe", stderr: "pipe", lazy: true, timeout: 8_000, killSignal: "SIGKILL",
  });
  const stderr = child.stderr.text();
  try {
    child.stdin.write(listen);
    await child.stdin.flush();
    const response = mode === "draining" ? child.stdout.text() : undefined;
    const status = await child.exited;
    const report = await stderr;
    expect(report).toContain("ack");
    expect(report).not.toContain("Unexpected");
    if (mode === "embedded" || mode === "late-error" || mode === "host-listener") {
      expect(report).toContain("held completion");
      expect(report).toContain("host returned");
    } else if (response) {
      const frames = (await response).trim().split("\n").map(s => JSON.parse(s));
      expect(frames.map(frame => frame.method ?? frame.result?.resultType)).toEqual(["notifications/subscriptions/acknowledged", "complete"]);
      expect(frames[1].id).toBe(11);
      expect(report).toContain("host returned");
    } else {
      expect(report).toContain("backpressure true");
    }
    expect(status).toBe(mode === "blocked" ? 1 : 0);
    expect(child.signalCode).toBeNull();
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    await child.exited;
    if (mode !== "draining") await child.stdout.cancel();
  }
}, 12_000);
