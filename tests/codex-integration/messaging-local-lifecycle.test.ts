import { describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { MessageBudget } from "../../src/messaging/budget";
import { LocalMessageRpc } from "../../src/messaging/rpc";
import { localDaemonEndpoint, localSocket } from "../../src/messaging/socket";
import { LOCAL_TARGET, localMessagingFixture, NO_REPLY } from "../helpers/messaging-local";
import { repoPath } from "../helpers/repo-root";

test("transport rejects remote URLs and unsupported platforms without opening a socket", () => {
  for (const url of ["ws://localhost:39175", "wss://example.invalid/", "unix:///tmp/socket", "ws+unix:///tmp/bad%path:/"]) {
    expect(() => localSocket(url)).toThrow("local Unix");
  }
  expect(() => localDaemonEndpoint("relative", "linux")).toThrow("cannot be addressed");
  expect(() => localDaemonEndpoint(resolve("/fixture"), "win32")).toThrow("cannot be addressed");
  expect(() => localDaemonEndpoint("/fixture:bad", "linux")).toThrow("cannot be addressed");
  expect(() => localDaemonEndpoint(`/${"x".repeat(100)}`, "linux")).toThrow("cannot be addressed");
  expect(() => localSocket(`ws+unix:///${"x".repeat(104)}:/`)).toThrow("local Unix");
});

test("importing the unactivated subsystem allocates no listener, timer, child or socket", async () => {
  const modules = ["types", "budget", "socket", "rpc", "discovery", "claude-discovery", "envelope", "input", "send", "mcp-queue-rpc", "mcp-queue-tools", "mcp-queue-server", "mcp-reply-tools", "mcp-reply-cursor", "mcp-reply-wait", "mcp-resume-tools", "resume-permissions"].map(name => repoPath("src", "messaging", `${name}.ts`));
  const script = `
    const forbidden = () => { throw new Error("unexpected messaging resource allocation"); };
    globalThis.setTimeout = forbidden;
    Bun.serve = forbidden;
    Bun.spawn = forbidden;
    globalThis.WebSocket = class { constructor() { forbidden(); } };
    for (const path of JSON.parse(process.argv[1])) await import(path);
  `;
  const child = Bun.spawn([process.execPath, "-e", script, JSON.stringify(modules)], { stdout: "pipe", stderr: "pipe" });
  const [exitCode, output, errors] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(errors).toBe(""); expect(output).toBe(""); expect(exitCode).toBe(0);
});

test("local messaging and restart probes stay off the ordinary proxy startup path", async () => {
  // Native parser inventory, not graph completeness: catches static/dynamic literal imports.
  const allowed = new Set(["src/cli/message-args.ts", "src/cli/message-command.ts", "src/cli/message-remote-args.ts", "src/cli/message-remote-command.ts", "src/cli/message-mcp-command.ts", "src/cli/message-claude-command.ts"]);
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  for await (const scanned of new Bun.Glob("src/**/*.{ts,mts}").scan({ cwd: repoPath() })) {
    const path = scanned.replaceAll("\\", "/"); // Bun.Glob yields native separators on Windows.
    if (path.startsWith("src/messaging/") || /\.d\.(?:ts|mts)$/.test(path)) continue;
    const imports = transpiler.scanImports(readFileSync(repoPath(path), "utf8").replace(/^#![^\n]*\n/, ""));
    const incoming = imports.filter(entry => /(?:^|\/)messaging(?:\/|$)/.test(entry.path));
    if (path === "src/codex/app-server-macos-ssh.ts") {
      for (const entry of incoming) {
        expect(["../messaging/budget", "../messaging/rpc", "../messaging/socket"]).toContain(entry.path);
        expect(entry.kind).toBe("dynamic-import");
      }
    } else if (!allowed.has(path)) expect(incoming, path).toEqual([]);
    for (const entry of imports.filter(entry => entry.path.endsWith("/message-claude-command"))) {
      expect(path).toBe("src/cli/message-command.ts");
      expect(entry.kind).toBe("dynamic-import");
    }
    for (const entry of imports.filter(entry => /(?:^|\/)message-(?:command|args|runtime)$/.test(entry.path))) {
      expect(["src/cli/dispatch.ts", "src/cli/message-command.ts", "src/cli/message-remote-command.ts", "src/cli/message-remote-args.ts"], path).toContain(path);
      if (path === "src/cli/dispatch.ts") {
        expect(entry.path).toBe("./message-command"); expect(entry.kind).toBe("dynamic-import");
      }
    }
  }
  expect(readFileSync(repoPath("src/cli/dispatch.ts"), "utf8")).toContain('message: async deps => (await import("./message-command")).runMessageCommand(deps.args.slice(1))');
});

describe.skipIf(process.platform === "win32")("local RPC lifecycle", () => {
  test("pending requests are capped independently of discovery's worker pool", async () => {
    const fixture = localMessagingFixture(call => call.method === "thread/read" ? NO_REPLY : undefined);
    const budget = new MessageBudget();
    const rpc = await LocalMessageRpc.connect(fixture.url, budget);
    const reads = Promise.allSettled(Array.from({ length: 4 }, () => rpc.readThread(LOCAL_TARGET)));
    try {
      await expect(rpc.readThread(LOCAL_TARGET)).rejects.toThrow("concurrency limit");
      rpc.close();
      expect((await reads).every(result => result.status === "rejected")).toBe(true);
    } finally { rpc.close(); budget.dispose(); await reads; await fixture.close(); }
  });

  test("cancellation rejects all pending requests and closes the command socket", async () => {
    const controller = new AbortController();
    const fixture = localMessagingFixture(call => call.method === "thread/read" ? NO_REPLY : undefined);
    const budget = new MessageBudget(30_000, controller.signal);
    const rpc = await LocalMessageRpc.connect(fixture.url, budget);
    try {
      const reads = Promise.allSettled([rpc.readThread(LOCAL_TARGET), rpc.readThread(LOCAL_TARGET)]);
      controller.abort();
      expect((await reads).every(result => result.status === "rejected" && result.reason.code === "cancelled")).toBe(true);
      for (let i = 0; fixture.activeConnections && i < 100; i++) await Bun.sleep(5);
      expect(fixture.activeConnections).toBe(0);
      await expect(rpc.readThread(LOCAL_TARGET)).rejects.toThrow("cancelled");
      rpc.close(); rpc.close();
    } finally { rpc.close(); budget.dispose(); await fixture.close(); }
  });

  test("an RPC timeout also rejects its pending siblings and closes the socket", async () => {
    const fixture = localMessagingFixture(call => call.method === "thread/read" ? NO_REPLY : undefined);
    const budget = new MessageBudget();
    const rpc = await LocalMessageRpc.connect(fixture.url, budget, 100);
    try {
      const settled = await Promise.allSettled([rpc.readThread(LOCAL_TARGET), rpc.readThread(LOCAL_TARGET)]);
      expect(settled.every(result => result.status === "rejected" && result.reason.code === "rpc_timeout")).toBe(true);
      for (let i = 0; fixture.activeConnections && i < 100; i++) await Bun.sleep(5);
      expect(fixture.activeConnections).toBe(0);
    } finally { rpc.close(); budget.dispose(); await fixture.close(); }
  });

  test("whole-operation deadline applies across requests and initialization", async () => {
    const fixture = localMessagingFixture(call => call.method === "initialize" ? NO_REPLY : undefined);
    const budget = new MessageBudget(150);
    try { await expect(LocalMessageRpc.connect(fixture.url, budget)).rejects.toThrow("deadline"); }
    finally { budget.dispose(); await fixture.close(); }
  });

  // Drive timers and the monotonic clock by hand so a stage timer can fire before the budget's own.
  async function withHandTimers(run: (clock: { now: number }, timers: { fire(): void; delay: number }[]) => Promise<void>) {
    const clock = { now: 0 };
    const timers: { fire(): void; delay: number; cleared?: boolean }[] = [];
    const [realSet, realClear] = [globalThis.setTimeout, globalThis.clearTimeout];
    const now = spyOn(performance, "now").mockImplementation(() => clock.now);
    globalThis.setTimeout = ((fire: () => void, delay: number) => {
      const timer = { fire: () => { if (!timer.cleared) fire(); }, delay, cleared: false };
      timers.push(timer); return timer;
    }) as unknown as typeof setTimeout;
    globalThis.clearTimeout = ((timer: { cleared?: boolean }) => { if (timer) timer.cleared = true; }) as typeof clearTimeout;
    try { await run(clock, timers); }
    finally { globalThis.setTimeout = realSet; globalThis.clearTimeout = realClear; now.mockRestore(); }
  }

  test("a connect timer reaching the deadline before the budget's timer reports the deadline", async () => {
    const fixture = localMessagingFixture(call => call.method === "initialize" ? NO_REPLY : undefined);
    try {
      await withHandTimers(async (clock, timers) => {
        const budget = new MessageBudget(150);
        const connecting = LocalMessageRpc.connect(fixture.url, budget);
        clock.now = 150;
        timers[1]!.fire(); // connect timer first, budget timer (timers[0]) still pending
        await expect(connecting).rejects.toMatchObject({ code: "operation_timeout", message: expect.stringContaining("deadline") });
        budget.dispose();
      });
    } finally { await fixture.close(); }
  });

  test("a request timer reaching the deadline before the budget's timer reports the deadline", async () => {
    const fixture = localMessagingFixture(call => call.method === "initialize" ? NO_REPLY : undefined);
    try {
      await withHandTimers(async (clock, timers) => {
        const budget = new MessageBudget(150);
        const initializing = LocalMessageRpc.connect(fixture.url, budget);
        for (let i = 0; timers.length < 3 && i < 400; i++) await Bun.sleep(5);
        expect(timers.map(timer => timer.delay)).toEqual([150, 150, 150]);
        clock.now = 150;
        timers[2]!.fire(); // initialize request timer first, budget timer still pending
        await expect(initializing).rejects.toMatchObject({ code: "operation_timeout", message: expect.stringContaining("deadline") });
        budget.dispose();
      });
    } finally { await fixture.close(); }
  });

  test("a per-request limit shorter than the remaining budget stays an RPC timeout", async () => {
    const fixture = localMessagingFixture(call => call.method === "initialize" ? NO_REPLY : undefined);
    try {
      await withHandTimers(async (clock, timers) => {
        const budget = new MessageBudget(30_000);
        const initializing = LocalMessageRpc.connect(fixture.url, budget, 100);
        for (let i = 0; timers.length < 3 && i < 400; i++) await Bun.sleep(5);
        expect(timers.map(timer => timer.delay)).toEqual([30_000, 100, 100]);
        clock.now = 100;
        timers[2]!.fire();
        await expect(initializing).rejects.toMatchObject({ code: "rpc_timeout" });
        budget.dispose();
      });
    } finally { await fixture.close(); }
  });

  test("invalid JSON, binary frames and oversized frames reject all pending reads", async () => {
    for (const frame of ["not-json", new Uint8Array([1, 2]), "x".repeat(1024 * 1024 + 1)]) {
      const fixture = localMessagingFixture(call => call.method === "thread/read" ? NO_REPLY : undefined);
      const budget = new MessageBudget();
      const rpc = await LocalMessageRpc.connect(fixture.url, budget);
      try {
        const reads = Promise.allSettled([rpc.readThread(LOCAL_TARGET), rpc.readThread(LOCAL_TARGET)]);
        fixture.broadcast(frame);
        expect((await reads).every(result => result.status === "rejected" && result.reason.code === "invalid_metadata")).toBe(true);
      } finally { rpc.close(); budget.dispose(); await fixture.close(); }
    }
  });

  test("connection failure never starts a daemon or creates an absent home", async () => {
    const fixture = localMessagingFixture();
    const url = `${fixture.url.slice(0, -2)}.absent:/`;
    const budget = new MessageBudget();
    try { await expect(LocalMessageRpc.connect(url, budget)).rejects.toThrow("not trusted"); }
    finally { budget.dispose(); await fixture.close(); }
  });
});

test("deadline inputs are finite bounded integer milliseconds", () => {
  for (const timeout of [0, -1, 0.5, Infinity, NaN, 30_001]) {
    expect(() => new MessageBudget(timeout)).toThrow("deadline");
  }
});
