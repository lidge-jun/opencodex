import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createIsolatedHomes, removeTemporaryFolder } from "../../drive/guards";
import { launchIsolated, runAll, stopAfter, within, type IsolatedProcess } from "../../drive/launch";
import { allocateLoopbackPort } from "../../drive/loopback";
import { presenceOf, readProcess, type ProcessEntry } from "../../drive/process-table";
import { waitUntil } from "../../drive/tree";
import { createSseSpecParser } from "../../verifier/sse-spec-parser";
import { TreeObserver } from "../pool/observe";
import type { Action, Cli, RecordLine, Script } from "./child";

const repo = resolve(import.meta.dir, "..", "..", "..", "..");
export const question = "PH-13 question ✓";

interface Route {
  provider: string;
  adapter: string;
  baseUrl: string;
  model: string;
  /** The variable that names the executable. Claude Code has none and is the first "claude" on PATH. */
  override?: string;
}
export const routes: Record<Cli, Route> = {
  grok: { provider: "grok-acp", adapter: "grok-acp", baseUrl: "https://grok.com/build", model: "grok-build", override: "OPENCODEX_GROK_ACP_BIN" },
  vibe: { provider: "mistral-vibe-acp", adapter: "vibe-acp", baseUrl: "https://docs.mistral.ai/vibe/code/use-vibe-in-other-ides",
    model: "mistral-vibe-cli", override: "OPENCODEX_VIBE_ACP_BIN" },
  codex: { provider: "codex-app-server", adapter: "codex-app-server", baseUrl: "https://developers.openai.com/codex/app-server",
    model: "gpt-5.4", override: "OPENCODEX_CODEX_APP_SERVER_BIN" },
  claude: { provider: "claude-cli", adapter: "claude-cli", baseUrl: "https://api.anthropic.com", model: "claude-sonnet-4-5" },
  muse: { provider: "meta-muse", adapter: "openai-responses", baseUrl: "https://api.meta.ai/v1", model: "muse-spark-1.3", override: "OPENCODEX_MUSE_BIN" },
};

export interface Outcome {
  status: number;
  text: string;
  /** The terminal event of a stream, or null when the answer is not one. */
  terminal: string | null;
  code: string | null;
}
export interface TurnOptions {
  signal?: AbortSignal;
  /** Called with each piece of visible text. */
  seen?: (text: string) => void;
  /** Names the caller's conversation. Without it the proxy keeps no CLI for a later turn. */
  thread?: string;
  input?: object[];
}
/** A stored account, and the way to the provider's own host, for turns that go to an upstream instead of a CLI. */
export interface SignIn { access: string; proxy: string; certificateAuthority: string }
export interface Family { child: ProcessEntry; grandchild: ProcessEntry }

/** Reads a stream to its end and keeps only whether it was free of the secret. */
export async function isFree(stream: ReadableStream<Uint8Array>, secret: string) {
  let tail = "", clean = true;
  const decoder = new TextDecoder();
  for await (const chunk of stream) {
    tail += decoder.decode(chunk, { stream: true });
    clean &&= !tail.includes(secret);
    tail = tail.slice(-secret.length);
  }
  return clean;
}

/** Waits for a proxy's strict readiness. */
export async function untilReady(engine: IsolatedProcess, base: string) {
  let waiting = true;
  const ready = async () => {
    while (waiting) {
      const response = await fetch(base + "/readyz", { signal: AbortSignal.timeout(1000) }).catch(() => null);
      await response?.body?.cancel();
      if (response?.ok) return;
      await Bun.sleep(25);
    }
  };
  try {
    await within(Promise.race([ready(), engine.exited.then(() => { throw new Error("proxy exited before ready"); })]), 25_000, "proxy readiness");
  } finally {
    waiting = false;
  }
}

/** One real proxy with one of the CLIs configured. */
export class CliRun {
  readonly homes = createIsolatedHomes("ocx-ph13");
  readonly key = "ocx_data_" + crypto.randomUUID().replaceAll("-", "");
  readonly admin = "ocx_admin_" + crypto.randomUUID();
  readonly canary = crypto.randomUUID();
  readonly route: Route;
  private readonly executable: string;
  private engine?: IsolatedProcess;
  private outputs: Promise<boolean>[] = [];
  private base = "";
  tree!: TreeObserver;
  turns = 0;

  constructor(readonly cli: Cli, readonly actions: Action[], readonly signIn?: SignIn) {
    this.route = routes[cli];
    // A name that discovery would not find shows that the override was used.
    this.executable = join(this.homes.bin, this.route.override ? "override-" + cli : cli);
  }

  /** The complete rows. While the engine runs, a CLI may be in the middle of appending the last one. */
  records(): RecordLine[] {
    const file = join(this.homes.bin, "records");
    if (!existsSync(file)) return [];
    const data = readFileSync(file, "utf8");
    for (const secret of [this.canary, this.key, this.admin]) assert(!data.includes(secret), "secret in simulator record");
    assert(this.engine || data.endsWith("\n"), "incomplete simulator ledger");
    return data.split("\n").slice(0, -1).map(row => JSON.parse(row));
  }

  /** What one CLI read, as parsed frames. */
  frames(pid: number) {
    return this.records().flatMap(row => row.line && row.pid === pid ? [JSON.parse(row.line)] : []);
  }

  recorded(kind: RecordLine["kind"], pid: number) {
    return this.records().find(row => row.kind === kind && row.pid === pid);
  }

  dispatches() {
    return this.records().filter(row => row.kind === "READY");
  }

  assertDispatches() {
    assert.equal(this.dispatches().length, this.turns, "missing or extra dispatch");
  }

  prepare() {
    copyFileSync(join(import.meta.dir, "child.ts"), join(this.homes.bin, "child.ts"));
    writeFileSync(this.executable, '#!/bin/sh\nexec bun "' + join(this.homes.bin, "child.ts") + '" ' + this.cli + ' "$@"\n', { mode: 0o700 });
    writeFileSync(join(this.homes.bin, "script.json"), JSON.stringify({ actions: this.actions } satisfies Script), { mode: 0o600 });
    if (this.signIn) {
      const credential = { access: this.signIn.access, refresh: "synthetic", expires: Number.MAX_SAFE_INTEGER };
      writeFileSync(join(this.homes.ocxHome, "auth.json"), JSON.stringify({
        [this.route.provider]: { activeAccountId: "fixture", accounts: [{ id: "fixture", credential }] },
      }), { mode: 0o600 });
    }
    if (this.cli === "codex") {
      const profile = join(this.homes.ocxHome, "codex-app-server-profiles", "first");
      mkdirSync(profile, { recursive: true, mode: 0o700 });
      writeFileSync(join(profile, "auth.json"), JSON.stringify({ auth_mode: "chatgpt" }), { mode: 0o600 });
      writeFileSync(join(this.homes.ocxHome, "codex-app-server-selected-profile"), "first\n", { mode: 0o600 });
    }
  }

  async start() {
    const port = await allocateLoopbackPort();
    this.base = "http://127.0.0.1:" + port;
    const { provider, adapter, baseUrl, model, override } = this.route;
    writeFileSync(join(this.homes.ocxHome, "config.json"), JSON.stringify({
      port, hostname: "127.0.0.1", defaultProvider: provider, clientIntegrations: { codex: false },
      providers: { [provider]: { adapter, baseUrl, authMode: "key", keyOptional: true, liveModels: false, models: [model],
        ...(this.signIn ? { authMode: "oauth", proxy: this.signIn.proxy } : {}) } },
      apiKeys: [{ id: "fixture", name: "fixture", key: this.key, createdAt: "2026-12-28T00:00:00.000Z" }],
    }), { mode: 0o600 });
    this.engine = await launchIsolated({
      homes: this.homes, listenPort: port, allowOpenEgress: false,
      argv: [process.execPath, "run", join(repo, "src/cli/index.ts"), "start", "--port", String(port)],
      env: { ...(override ? { [override]: this.executable } : {}), PH13_CANARY_SECRET: this.canary, OPENCODEX_ADMIN_AUTH_TOKEN: this.admin,
        ...(this.signIn ? { NODE_EXTRA_CA_CERTS: this.signIn.certificateAuthority } : {}) },
    });
    this.tree = new TreeObserver(this.engine.pid);
    this.outputs = [this.engine.stdout, this.engine.stderr].map(stream => isFree(stream, this.canary));
    await untilReady(this.engine, this.base);
  }

  /** Waits for the next child, checks that it and its grandchild live below the proxy, and lets the turn go on. */
  async family(): Promise<Family> {
    const ordinal = this.turns++;
    let found: Family | undefined;
    const ready = await waitUntil(() => {
      const row = this.dispatches()[ordinal];
      if (!row) return false;
      const child = this.tree.observeReady(row.pid);
      const grandchild = this.tree.capture().find(entry => entry.pid === row.child);
      assert(grandchild && grandchild.parentPid === child.pid, "grandchild missing below its child");
      assert.equal(grandchild.groupId === child.groupId, this.actions[ordinal] !== "escape");
      found = { child, grandchild };
      return true;
    }, 15_000);
    assert(ready, "no child became ready, recorded " + this.records().map(row => row.kind).join(" "));
    writeFileSync(join(this.homes.bin, "ready-" + ordinal), "");
    return found!;
  }

  alive({ child, grandchild }: Family) {
    const running = (entry: ProcessEntry) => presenceOf(entry, readProcess(entry.pid)) === "running";
    return [...(running(child) ? ["child"] : []), ...(running(grandchild) ? ["grandchild"] : [])];
  }

  /** The proxy still runs afterwards, so this shows its own cleanup and not that of the harness. */
  async assertReaped(family: Family) {
    await waitUntil(() => this.alive(family).length === 0, 8000);
    assert.deepEqual(this.alive(family), [], "left behind while the proxy runs");
    assert(this.engine && readProcess(this.engine.pid), "proxy ended");
  }

  async turn(options: TurnOptions = {}): Promise<Outcome> {
    const response = await fetch(this.base + "/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json", "x-opencodex-api-key": this.key, ...(options.thread ? { "thread-id": options.thread } : {}) },
      body: JSON.stringify({ model: this.route.provider + "/" + this.route.model, input: options.input ?? [{ role: "user", content: question }], stream: true }),
      signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(options.signal ? [options.signal] : [])]),
    });
    if (!response.headers.get("content-type")?.includes("text/event-stream")) {
      const body = await response.json() as { error?: { code?: string } };
      return { status: response.status, text: "", terminal: null, code: body.error?.code ?? null };
    }
    const parser = createSseSpecParser();
    for await (const bytes of response.body!) {
      parser.push(bytes, event => {
        if (event.effectiveType === "response.output_text.delta") options.seen?.(String(event.json?.delta));
      });
    }
    const wire = parser.finish();
    return { status: response.status, text: wire.textConcat, terminal: wire.terminalTuple?.type ?? null, code: wire.terminalTuple?.errorCode ?? null };
  }

  /** The row that shows the CLI's own reading, if there is one. */
  async quotas(refresh: boolean) {
    const response = await fetch(this.base + "/api/unified-quotas?provider=" + this.route.provider + (refresh ? "&refresh=1" : ""), {
      headers: { authorization: "Bearer " + this.admin }, signal: AbortSignal.timeout(30_000),
    });
    assert.equal(response.status, 200);
    const body = await response.json() as { providers: { accounts: { accountId: string; quotaUnavailable?: boolean;
      windows: { kind: string; usedPercent: number }[] }[] }[] };
    return { account: body.providers.flatMap(provider => provider.accounts).find(account => account.accountId === "muse-cli") };
  }

  async stop() {
    const engine = this.engine;
    if (!engine) return;
    await runAll([() => this.tree.capture(), async () => {
      // Once stopping has settled, records() rejects an unfinished row.
      const report = await engine.stop().finally(() => { this.engine = undefined; });
      this.tree.assertGone(report);
      assert((await Promise.all(this.outputs)).every(Boolean), "canary in proxy output");
    }, () => this.audit()]);
  }

  private audit() {
    for (const row of this.records().filter(row => row.kind === "start")) {
      // OCX_SHIM_BYPASS is a flag that the proxy sets for Codex itself.
      const leaked = row.names!.filter(name => /^(?:PH13_|OPENCODEX_|OCX_(?!SHIM_BYPASS$))/.test(name));
      assert.deepEqual(leaked, [], "child inherited proxy variables");
    }
    this.assertDispatches();
  }
}

export async function withCli(cli: Cli, actions: Action[], use: (run: CliRun) => Promise<void>, signIn?: SignIn) {
  const run = new CliRun(cli, actions, signIn);
  let failure: unknown;
  try {
    run.prepare();
    await run.start();
    await use(run);
  } catch (error) {
    failure = error;
  }
  try {
    await stopAfter(() => run.stop(), failure);
    if (failure !== undefined) throw failure;
  } finally {
    removeTemporaryFolder(run.homes.root);
  }
}
