import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createIsolatedHomes, removeTemporaryFolder } from "../../drive/guards";
import { assertCleanTeardown, errorText, launchIsolated, runAll, within, type IsolatedProcess } from "../../drive/launch";
import { allocateLoopbackPort } from "../../drive/loopback";
import { presenceOf, readProcess, type ProcessEntry } from "../../drive/process-table";
import type { TeardownReport } from "../../drive/protocol";
import { isFree, untilReady } from "../acp/engine";
import { Tunnel } from "./tunnel";
import type { LinkKey } from "./wire";

const repo = resolve(import.meta.dir, "..", "..", "..", "..");
export const MODEL = "wire/gpt-5.4";
const TEXT = "relayed ✓";
/** The Home's model catalog, as the fixture's expectations have it. */
const CATALOG = '{"models":[{"slug":"home-m1"}]}\n';

/** The part of the Home's settings that a Child applies to its own Codex. */
export interface Settings {
  fastMode: boolean | null;
  multiAgentMode: string | null;
  webSearchSidecarEnabled: boolean;
  subagentDefaults: { model: string; reasoningEffort: string | null } | null;
}
export const defaults: Settings = { fastMode: null, multiAgentMode: null, webSearchSidecarEnabled: true, subagentDefaults: null };

/** The model host behind the Home. It answers every turn with the same text. */
class Upstream {
  readonly bodies: string[] = [];
  readonly headers: string[] = [];
  private readonly server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 60, fetch: async request => {
    this.bodies.push(await request.text());
    this.headers.push(JSON.stringify([...request.headers]));
    const item = { type: "message", id: "msg", status: "completed", role: "assistant", content: [{ type: "output_text", text: TEXT, annotations: [] }] };
    const events = [
      { type: "response.created", response: { id: "resp", status: "in_progress", output: [] } },
      { type: "response.output_text.delta", item_id: "msg", output_index: 0, content_index: 0, delta: TEXT },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id: "resp", status: "completed", output: [item], usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 } } },
    ];
    return new Response(events.map(event => "event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n").join(""), { headers: { "content-type": "text/event-stream" } });
  } });
  readonly url = "http://127.0.0.1:" + this.server.port + "/v1";
  stop() { return this.server.stop(true); }
}

/** A real proxy that Children are linked to. */
export class Home {
  readonly homes = createIsolatedHomes("ocx-ph13-home");
  readonly upstream = new Upstream();
  readonly admin = "ocx_admin_" + crypto.randomUUID();
  readonly canary = crypto.randomUUID();
  listenerPort = 0;
  private port = 0;
  private engine?: IsolatedProcess;
  private outputs: Promise<boolean>[] = [];

  async start(settings: Settings = defaults) {
    this.port ||= await allocateLoopbackPort();
    mkdirSync(this.homes.codexHome, { mode: 0o700 });
    writeFileSync(join(this.homes.codexHome, "opencodex-catalog.json"), CATALOG);
    const file = join(this.homes.ocxHome, "config.json");
    const config: Record<string, unknown> = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {
      port: this.port, hostname: "127.0.0.1", defaultProvider: "wire", clientIntegrations: { codex: false }, apiKeys: [],
      providers: { wire: { adapter: "openai-responses", baseUrl: this.upstream.url, authMode: "key", apiKey: "synthetic", allowPrivateNetwork: true,
        liveModels: false, models: ["gpt-5.4"] } },
    };
    const { fastMode, multiAgentMode, webSearchSidecarEnabled, subagentDefaults } = settings;
    const values = { fastMode, multiAgentMode, webSearchSidecar: webSearchSidecarEnabled ? null : { enabled: false },
      syncCodexSubagentDefaults: subagentDefaults ? true : null, injectionModel: subagentDefaults?.model, injectionEffort: subagentDefaults?.reasoningEffort };
    for (const [name, value] of Object.entries(values)) {
      if (value === null || value === undefined) delete config[name];
      else config[name] = value;
    }
    writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
    this.engine = await launchIsolated({
      homes: this.homes, listenPort: this.port, allowOpenEgress: false,
      argv: [process.execPath, "run", join(repo, "src/cli/index.ts"), "start", "--port", String(this.port)],
      env: { OPENCODEX_ADMIN_AUTH_TOKEN: this.admin, PH13_CANARY_SECRET: this.canary },
    });
    this.outputs.push(...[this.engine.stdout, this.engine.stderr].map(stream => isFree(stream, this.canary)));
    await untilReady(this.engine, "http://127.0.0.1:" + this.port);
  }

  async stop() {
    const engine = this.engine;
    this.engine = undefined;
    if (!engine) return;
    // With a Codex home there, the Home puts Codex back at its end, under a lock in the system's temporary folder. In
    // the namespace that folder has an owner without a name, so the Home refuses it and would end with an error.
    await runAll([() => rmSync(this.homes.codexHome, { recursive: true }), async () => {
      const report = await engine.stop();
      assertCleanTeardown("The Home", report);
      assert.equal(report.leftovers.length, 0, "the Home left processes behind");
    }]);
  }

  async manage(method: string, path: string, body?: object) {
    return await fetch("http://127.0.0.1:" + this.port + path, {
      method, headers: { authorization: "Bearer " + this.admin, ...(body ? { "content-type": "application/json" } : {}) },
      body: body && JSON.stringify(body), signal: AbortSignal.timeout(20_000),
    });
  }

  /** A link without SSH: the key is handed out once, to whoever starts the machine. */
  async issue(instanceId: string, tunnelPort: number): Promise<LinkKey> {
    const response = await this.manage("POST", "/api/link/ephemeral", { instanceId, generation: 1, leaseTtlSeconds: 600, tunnelPort });
    assert.equal(response.status, 200);
    const { linkId, apiKeyId, key, listenerPort } = await response.json() as LinkKey & { listenerPort: number };
    this.listenerPort = listenerPort;
    return { linkId, apiKeyId, key };
  }

  async links() {
    const { links } = await (await this.manage("GET", "/api/link/status")).json() as { links: { id: string; appliedCodexSettingsDigest: string | null }[] };
    return links;
  }

  async end() {
    await runAll([
      () => this.stop(),
      // A process that could not be stopped may hold its output open.
      async () => assert((await within(Promise.all(this.outputs), 5_000, "The end of the Home's output")).every(Boolean), "canary in the Home's output"),
      () => this.upstream.stop(),
      () => removeTemporaryFolder(this.homes.root),
    ]);
  }
}

export interface Files { config: string | null; catalog: string | null }

/** A machine with the compiled ocx-child, linked through a tunnel of its own. */
export class Child {
  readonly homes = createIsolatedHomes("ocx-ph13-child");
  readonly config = join(this.homes.codexHome, "config.toml");
  readonly catalog = join(this.homes.codexHome, "opencodex-catalog.json");
  port = 0;
  link!: LinkKey;
  tunnel!: Tunnel;
  /** The commands that started a relay. Each one supervises the relay that it left running. */
  private starters: IsolatedProcess[] = [];
  private outputs: Promise<void>[] = [];
  private printed = "";
  daemon?: ProcessEntry;
  /** Why "attach" refused. */
  refusal = "";
  /** How long the output of a command may take to end. A process that could not be stopped may hold it open. */
  drainMs = 5_000;

  constructor(readonly home: Home, binary: string, before: Files = { config: null, catalog: null }) {
    copyFileSync(binary, join(this.homes.bin, "ocx-child"));
    chmodSync(join(this.homes.bin, "ocx-child"), 0o700);
    mkdirSync(this.homes.codexHome, { mode: 0o700 });
    if (before.config !== null) writeFileSync(this.config, before.config);
    if (before.catalog !== null) writeFileSync(this.catalog, before.catalog);
  }

  private launch(args: string[], input = "/dev/null") {
    return launchIsolated({
      homes: this.homes, listenPort: this.port, allowOpenEgress: false, env: { OCX_CHILD_LISTEN_PORT: String(this.port) },
      argv: ["sh", "-c", 'input="$1"; shift; exec "$0" "$@" < "$input"', join(this.homes.bin, "ocx-child"), input, ...args],
    });
  }

  /** One command that leaves nothing running. */
  async run(...args: string[]) {
    const what = "ocx-child " + args[0];
    const command = await this.launch(args);
    // Kept as it arrives, so that it can be told also when a process that is left holds the streams open.
    const said = { stdout: "", stderr: "" };
    const output = Promise.all((["stdout", "stderr"] as const).map(async name => {
      const decoder = new TextDecoder();
      for await (const chunk of command[name]) said[name] += decoder.decode(chunk, { stream: true });
    }));
    let failure: unknown, problem: unknown;
    const exit = await within(command.exited, 30_000, what).catch((error: unknown) => { failure = error; });
    try {
      const report = await command.stop();
      assertCleanTeardown(what, report, true);
      assert.equal(report.leftovers.length, 0, what + " left a process behind");
    } catch (error) {
      problem = error;
    }
    if (!exit || problem !== undefined) {
      // The caller gets no result then, so what the command itself did is told, and first.
      await within(output, this.drainMs, "The end of its output").catch(() => undefined);
      const text = (said.stdout + said.stderr).replaceAll(this.link.key, "[link key]").trim();
      const result = exit ? what + " ended with " + (exit.signal ?? "code " + exit.code) : errorText(failure);
      await runAll([() => { if (problem !== undefined) throw problem; }], new Error(result + (text && ": " + text), { cause: failure }));
    }
    await output;
    assert(!(said.stdout + said.stderr).includes(this.link.key), "link key in the output of " + what);
    return { code: exit!.code, ...said };
  }

  /** Links the machine and starts its relay. Returns the exit code. */
  async attach(name: string) {
    this.tunnel = new Tunnel(await allocateLoopbackPort(), () => this.home.listenerPort);
    await this.tunnel.open();
    this.link = await this.home.issue(name, this.tunnel.port);
    this.tunnel.secret = this.link.key;
    this.tunnel.linkId = this.link.linkId;
    const credential = join(this.homes.tmp, "credential");
    writeFileSync(credential, JSON.stringify({ apiKeyId: this.link.apiKeyId, key: this.link.key }), { mode: 0o600 });
    let code: number | null, lost: boolean, attempts = 0;
    // A picked port is free only until something else gets it. An attach refused for that picks another one, as in the Rust tests.
    do {
      this.port = await allocateLoopbackPort();
      const told = this.printed.length;
      code = await this.starter(["attach", "--link-id", this.link.linkId, "--tunnel-port", String(this.tunnel.port), "--listen-port", String(this.port), "--key-stdin"], credential);
      lost = code !== 0 && this.printed.slice(told).includes("child_port_busy");
    } while (lost && ++attempts < 3);
    rmSync(credential);
    if (code !== 0) this.refusal = this.printed.replaceAll(this.link.key, "[link key]").trim();
    else await this.findRelay();
    return code;
  }

  /** Takes over settings that the Home has changed. The Child replaces its relay for that. */
  async syncChanged() {
    const before = this.daemon!;
    assert.equal(await this.starter(["sync"]), 0, "ocx-child sync");
    assert.notEqual(presenceOf(before, readProcess(before.pid)), "running", "the replaced relay still runs");
    await this.findRelay();
    assert.notEqual(this.daemon!.pid, before.pid);
  }

  /** Runs a command that leaves a relay running. Returns the exit code. */
  private async starter(args: string[], input?: string) {
    const command = await this.launch(args, input);
    this.starters.push(command);
    const output = [command.stdout, command.stderr].map(async stream => {
      const decoder = new TextDecoder();
      for await (const chunk of stream) this.printed += decoder.decode(chunk, { stream: true });
    });
    this.outputs.push(...output);
    const { code } = await within(command.exited, 30_000, "ocx-child " + args[0]);
    if (code !== 0) {
      // The exit can be known before the reason has been read, and the output ends only with the supervisor. A failure
      // of either is told by end(), which gets the same answer.
      await command.stop().catch(() => undefined);
      await within(Promise.all(output), this.drainMs, "The end of its output").catch(() => undefined);
    }
    return code;
  }

  private async findRelay() {
    const health = await (await fetch(this.url("/healthz"))).json() as { pid: number };
    this.daemon = readProcess(health.pid)!;
    assert(this.daemon, "no relay process");
  }

  url(path: string) {
    return "http://127.0.0.1:" + this.port + path;
  }

  async status() {
    const { code, stdout } = await this.run("status", "--json");
    assert.equal(code, 0);
    return JSON.parse(stdout) as { appliedCodexSettingsDigest: string | null };
  }

  async turn(): Promise<{ status: number; text: string }> {
    const response = await fetch(this.url("/v1/responses"), {
      method: "POST", headers: { "content-type": "application/json", authorization: "Bearer caller-token", cookie: "sid=caller" },
      body: JSON.stringify({ model: MODEL, input: [{ role: "user", content: "PH-13 link" }], stream: true }), signal: AbortSignal.timeout(20_000),
    });
    return { status: response.status, text: await response.text() };
  }

  files(): Files {
    const read = (path: string) => existsSync(path) ? readFileSync(path, "utf8") : null;
    return { config: read(this.config), catalog: read(this.catalog) };
  }

  /** Everything that OpenCodex keeps on this machine, as paths. */
  state(): string[] {
    return readdirSync(this.homes.ocxHome, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
      .map(entry => join(entry.parentPath, entry.name).slice(this.homes.ocxHome.length + 1)).sort();
  }

  relayRuns() {
    return this.daemon !== undefined && presenceOf(this.daemon, readProcess(this.daemon.pid)) === "running";
  }

  /**
   * Ends what is left of the machine. Only a relay that a refused detach has to keep may still be there. A step
   * that fails does not keep the others from running, so no process, tunnel or folder is left to a later case.
   */
  async end(relayKept = false) {
    const reports: TeardownReport[] = [];
    await runAll([
      ...this.starters.map(command => async () => { reports.push(await command.stop()); }),
      () => this.tunnel?.close(),
      () => {
        const left = reports.flatMap(({ leftovers }) => leftovers.map(({ pid }) => pid));
        // Without the report of a stop that failed, nothing tells whether the kept relay was there.
        const kept = relayKept && (reports.length === this.starters.length || left.includes(this.daemon!.pid));
        assert.deepEqual(left, kept ? [this.daemon!.pid] : [], "processes of the Child left behind");
      },
      ...this.starters.map((_, at) => () => { if (reports[at]) assertCleanTeardown("The Child", reports[at], true); }),
      () => within(Promise.all(this.outputs), this.drainMs, "The end of the Child's output"),
      () => assert(!this.link || !this.printed.includes(this.link.key), "link key in the output of ocx-child"),
      () => removeTemporaryFolder(this.homes.root),
    ]);
  }
}

export function assertRelayed({ status, text }: { status: number; text: string }) {
  assert.equal(status, 200, "HTTP " + status);
  assert(text.includes(TEXT) && text.includes("response.completed"), "the answer did not arrive whole");
}
