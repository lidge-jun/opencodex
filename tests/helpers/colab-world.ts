/**
 * Google Colab from end to end: a real proxy, the real `ocx colab mcp` over stdio and the real
 * commands, each a process of its own in one temporary home, with the pretend Google of
 * `google-colab-server.ts` behind them. Time is real here, so the tests keep it short.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, watch } from "node:fs";
import { finished } from "node:stream/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { systemClock, type ColabClock } from "../../src/colab/clock";
import { importColabClient } from "../../src/colab/state";
import { saveConfig } from "../../src/config";
import type { PythonOutcome, Shell } from "./colab-kernels";
import { ColabMcpSession, isolatedEnvironment } from "./colab-route-stand-in";
import { clientFile, ColabFixture } from "./google-colab-fixture";
import { FakeColab } from "./google-colab-server";
import type { AcceptSocket, ServerEnd } from "./pretend-socket";
import { removeTreeWithRetry } from "./remove-tree";
import { helperPath, repoPath } from "./repo-root";
import { SPAWN_BUDGET_MS } from "./test-budget";

const PRELOAD = ["--preload", helperPath("google-redirect-preload.ts"), repoPath("src/cli/index.ts")];

/**
 * Just enough Python for a test, one statement per line: `x = text`, `print(x)`, `sleep(seconds)` and
 * `raise Name(text)`. `drop()` breaks the connection, and `die()` ends the process.
 */
async function pretendPython(clock: ColabClock, code: string, variables: Map<string, string>, shell: Shell): Promise<PythonOutcome> {
  const failure = (name: string, value: string): PythonOutcome => ({ executionError: { name, value, traceback: [`${name}: ${value}`] } });
  for (const line of code.split("\n")) {
    const [, name, value] = /^(\w+) = (.*)$/.exec(line) ?? [];
    const [, call, argument] = /^(print|sleep|drop|die)\((.*)\)$/.exec(line) ?? [];
    const [, raised, text] = /^raise (\w+)\((.*)\)$/.exec(line) ?? [];
    if (name) variables.set(name, value!);
    else if (call === "sleep") await clock.sleep(Number(argument) * 1_000);
    else if (call === "drop") shell.kernel.drop({ lost: 1 });
    else if (call === "die") {
      shell.kernel.die();
      return new Promise(() => {});
    } else if (raised) return failure(raised, text!);
    else if (!variables.has(argument!)) return failure("NameError", `name '${argument}' is not defined`);
    else shell.print(`${variables.get(argument!)}\n`);
  }
  return {};
}

type Child = ReturnType<typeof Bun.spawn>;

export class ColabWorld {
  readonly google = new ColabFixture();
  readonly colab = new FakeColab<ColabClock>(this.google, systemClock);
  readonly root = realpathSync.native(mkdtempSync(join(tmpdir(), "ocx-colab-world-")));
  readonly project = join(this.root, "project");
  /** Everything the proxy and the commands printed. */
  output = "";
  /** Every answer of a tool, and what `ocx colab mcp` printed. */
  agentOutput = "";
  #proxy?: Child;
  #stop?: (response: Response) => void;
  readonly #agents: ColabMcpSession[] = [];
  readonly #outputReaders: Promise<unknown>[] = [];
  readonly #front = Bun.serve<{ accept: AcceptSocket; end?: ServerEnd }>({
    hostname: "127.0.0.1", port: 0, idleTimeout: 0, maxRequestBodySize: 32 * 1024 * 1024,
    fetch: (request, server) => {
      if (request.headers.get("upgrade") !== "websocket") return this.#serve(request);
      const { url, headers } = this.#original(request);
      const accept = this.google.openSocket({ url, headers, proxy: undefined });
      return accept && server.upgrade(request, { data: { accept } }) ? undefined : new Response(null, { status: 404 });
    },
    websocket: {
      open(socket) { socket.data.end = socket.data.accept({ send: text => { socket.send(text); }, close: () => socket.terminate() }); },
      message(socket, text) { socket.data.end!.message(String(text)); },
      close(socket) { socket.data.end?.closed(); },
    },
  });

  static async create(): Promise<ColabWorld> {
    const world = new ColabWorld();
    world.colab.python = pretendPython.bind(null, world.colab.clock);
    mkdirSync(world.project);
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = probe.port!;
    await probe.stop(true);
    saveConfig({
      port, hostname: "127.0.0.1", defaultProvider: "openai", openaiProviderTierVersion: 2, codexAutoStart: false, syncResumeHistory: false,
      clientIntegrations: { codex: false, grok: false, "claude-desktop": false }, claudeCode: { systemEnv: false },
      providers: { openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward", codexAccountMode: "pool" } },
    });
    importColabClient(clientFile());
    await world.google.signIn();
    return world;
  }

  /** The request as the other process meant it, before `google-redirect-preload.ts` sent it here. */
  #original(request: Request): { url: URL; headers: Headers } {
    const headers = new Headers(request.headers);
    const url = new URL(headers.get("x-test-url")!);
    headers.delete("x-test-url");
    return { url, headers };
  }

  async #serve(request: Request): Promise<Response> {
    if (new URL(request.url).pathname === "/stop") return new Promise(resolve => { this.#stop = resolve; });
    const { url, headers } = this.#original(request);
    const body = await request.text();
    return this.google.answer(url, { method: request.method, headers, signal: request.signal, ...(body ? { body } : {}) });
  }

  /** `google: false` is for a process that has no business with Google: it is refused there. */
  #env(google = true): Record<string, string> {
    return {
      ...isolatedEnvironment(this.root, this.google.home), OCX_OWNER_REGISTRY_DIR: join(this.root, "owners"), OCX_COLAB_MCP_WAIT_MS: "5000",
      ...(google ? { OCX_TEST_GOOGLE_PORT: String(this.#front.port) } : {}),
    };
  }

  #collect<T>(read: Promise<T>): Promise<T> {
    this.#outputReaders.push(read);
    // Keep the original rejection for dispose even when the process is long lived.
    void read.catch(() => {});
    return read;
  }

  #record(stream: ReadableStream<Uint8Array>): Promise<string> {
    return this.#collect(new Response(stream).text().then(text => { this.output += text; return text; }));
  }

  get #runtimeFile(): string {
    return join(this.google.home, "runtime-port.json");
  }

  /** `ocx start`, until it answers. */
  async start(): Promise<void> {
    const child = Bun.spawn([process.execPath, ...PRELOAD, "start"], { cwd: this.root, env: this.#env(), stdout: "pipe", stderr: "pipe" });
    this.#proxy = child;
    const printed = [this.#record(child.stdout), this.#record(child.stderr)];
    const deadline = AbortSignal.timeout(SPAWN_BUDGET_MS);
    let changed = Promise.withResolvers<void>();
    const wake = () => changed.resolve();
    const watcher = watch(this.google.home, wake);
    deadline.addEventListener("abort", wake);
    void child.exited.then(wake);
    try {
      while (!deadline.aborted && child.exitCode === null) {
        const port = existsSync(this.#runtimeFile) ? (JSON.parse(readFileSync(this.#runtimeFile, "utf8")) as { pid: number; port: number }) : undefined;
        if (port?.pid === child.pid) {
          if (await fetch(`http://127.0.0.1:${port.port}/healthz`, { signal: deadline }).then(response => response.ok, () => false)) return;
        } else {
          await changed.promise;
          changed = Promise.withResolvers<void>();
        }
      }
    } finally {
      watcher.close();
      deadline.removeEventListener("abort", wake);
    }
    child.kill();
    throw new Error(`The proxy did not start: ${(await Promise.all(printed)).join("\n").slice(-2_000)}`);
  }

  /** What Ctrl-C does. */
  async stop(): Promise<number> {
    const child = this.#proxy!;
    this.#stop!(new Response("stop"));
    return child.exited;
  }

  /** The proxy dies without a chance to give anything back. */
  async kill(): Promise<void> {
    this.#proxy!.kill("SIGKILL");
    await this.#proxy!.exited;
  }

  async ocx(...args: string[]): Promise<{ code: number; text: string }> {
    const child = Bun.spawn([process.execPath, ...PRELOAD, ...args], { cwd: this.project, env: this.#env(), stdout: "pipe", stderr: "pipe" });
    const [code, ...text] = await Promise.all([child.exited, this.#record(child.stdout), this.#record(child.stderr)]);
    return { code, text: text.join("") };
  }

  /** `ocx colab mcp`, started as a coding client does it. */
  async agent(): Promise<ColabMcpSession> {
    const client = new Client({ name: "test-client", version: "1" });
    const transport = new StdioClientTransport({
      command: process.execPath, args: [...PRELOAD, "colab", "mcp"], cwd: this.project, env: this.#env(false), stderr: "pipe",
    });
    const stderr = transport.stderr;
    if (stderr) {
      this.#collect(finished(stderr, { readable: true, writable: false, cleanup: true }));
      stderr.on("data", chunk => { this.agentOutput += String(chunk); });
    }
    const session = new ColabMcpSession(client, text => { this.agentOutput += `${text}\n`; });
    this.#agents.push(session);
    await client.connect(transport);
    return session;
  }

  async dispose(): Promise<void> {
    for (const { client } of this.#agents) await client.close();
    if (this.#proxy?.exitCode === null) await this.kill();
    try {
      const readers = await Promise.allSettled(this.#outputReaders);
      for (const result of readers) if (result.status === "rejected") throw result.reason;
    } finally {
      await this.#front.stop(true);
      await this.google.dispose();
      removeTreeWithRetry(this.root);
    }
  }
}
