import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createIsolatedHomes, removeTemporaryFolder } from "../../drive/guards";
import { allocateLoopbackPort } from "../../drive/loopback";
import { errorText, launchIsolated, stopAfter, within, type IsolatedProcess } from "../../drive/launch";
import { waitUntil } from "../../drive/tree";
import { createSseSpecParser } from "../../verifier/sse-spec-parser";
import type { SseParseResult } from "../../verifier/types";
import type { RecordLine, Script } from "../../sim/acp-child";
import { assertDispatches, TreeObserver } from "./observe";

const repo = resolve(import.meta.dir, "..", "..", "..", "..");
const provider = "antigravity-acp";
const tool = { type: "function", name: "read_fixture", parameters: { type: "object", properties: { step: { type: "integer" } } } };
export const initial = [{ role: "user", content: "original-D12-question" }];
export interface Scenario extends Script {
  profiles?: number;
  waitMs?: number;
  mode?: "siwc" | "http";
  committed?: (type: string) => void;
}

async function drain(stream: ReadableStream<Uint8Array>, secret: string) {
  let tail = "";
  let clean = true;
  const decoder = new TextDecoder();
  for await (const chunk of stream) {
    tail += decoder.decode(chunk, { stream: true });
    clean &&= !tail.includes(secret);
    tail = tail.slice(-secret.length);
  }
  return clean;
}

/** Runs every step, also after a failure, and then fails with all that went wrong, each message once. */
async function runAll(steps: (() => unknown)[], failure?: unknown) {
  for (const step of steps) {
    try { await step(); } catch (error) {
      if (failure !== undefined && errorText(failure).includes(errorText(error))) continue;
      failure = await stopAfter(() => Promise.reject(error), failure).catch(combined => combined);
    }
  }
  if (failure !== undefined) throw failure;
}

export class ProxyRun {
  readonly homes = createIsolatedHomes("ocx-d12");
  readonly key = "ocx_data_" + crypto.randomUUID().replaceAll("-", "");
  readonly secret = crypto.randomUUID();
  readonly bin = join(this.homes.bin, "agy.ts");
  readonly expected: string[] = [];
  private engine?: IsolatedProcess;
  /** Starts and stops run one after another. The first failure stays, even when a scenario catches it. */
  private last: Promise<void> = Promise.resolve();
  private drains: Promise<boolean>[] = [];
  private base = "";
  tree!: TreeObserver;

  constructor(readonly scenario: Scenario) {}

  /** The complete rows. While the engine runs, a simulator may be in the middle of appending the last one. */
  records(): RecordLine[] {
    const file = join(this.homes.bin, "records");
    if (!existsSync(file)) return [];
    const data = readFileSync(file, "utf8");
    assert(!data.includes(this.secret) && !data.includes(this.key), "secret in simulator record");
    assert(this.engine || data.endsWith("\n"), "incomplete simulator ledger");
    return data.split("\n").slice(0, -1).map(row => JSON.parse(row));
  }

  release(name: string) {
    writeFileSync(join(this.homes.bin, name), "");
  }

  frames() {
    return this.records().flatMap(r => r.line ? [{ pid: r.pid, account: r.account, ...JSON.parse(r.line) }] : []);
  }

  sends() {
    return this.frames().filter(f => f.method === "session/prompt" || f.method === "turn/start");
  }

  private audit() {
    const records = this.records();
    for (const start of records.filter(r => r.kind === "start")) {
      assert(start.argv?.length && start.cwd && start.names?.includes("PATH"));
      if (start.argv[0] === "acp") {
        assert.equal(start.argv[1], "--sandbox");
        assert(start.cwd.startsWith(this.homes.tmp + "/"));
      }
      assert(!start.names?.includes("D12_CANARY_SECRET"), "child inherited parent canary");
    }
    assert.equal(records.filter(r => r.kind === "READY").length, this.expected.length, "missing or extra READY");
    assertDispatches(this.sends().map(s => s.account), { dispatches: this.expected });
  }

  prepare() {
    const { home, ocxHome, bin } = this.homes;
    copyFileSync(join(repo, "native/ocx-e2e/sim/acp-child.ts"), this.bin);
    writeFileSync(join(bin, "script.json"), JSON.stringify(this.scenario), { mode: 0o600 });
    for (let n = 2; n <= (this.scenario.profiles ?? 2); n++) {
      const path = join(home, ".gemini", "opencodex-acp-profiles", "account-" + n, "antigravity-cli");
      mkdirSync(path, { recursive: true, mode: 0o700 });
      writeFileSync(join(path, "antigravity-oauth-token"), "fixture", { mode: 0o600 });
    }
    if (!this.scenario.mode) {
      // The default login, which the proxy looks for in a file because of the variable that start() sets.
      const path = join(home, ".gemini", "antigravity-cli");
      mkdirSync(path, { recursive: true, mode: 0o700 });
      writeFileSync(join(path, "antigravity-oauth-token"), "fixture", { mode: 0o600 });
    }
    if (this.scenario.mode === "siwc") {
      for (const name of ["first", "second"]) {
        const path = join(ocxHome, "codex-app-server-profiles", name);
        mkdirSync(path, { recursive: true, mode: 0o700 });
        writeFileSync(join(path, "auth.json"), JSON.stringify({ auth_mode: "chatgpt" }), { mode: 0o600 });
        writeFileSync(join(path, "label"), name);
      }
      writeFileSync(join(ocxHome, "codex-app-server-selected-profile"), "first\n", { mode: 0o600 });
    }
  }

  private route() {
    switch (this.scenario.mode) {
      case "siwc": return { name: "codex-app-server", model: "gpt-5.4", adapter: "codex-app-server",
        baseUrl: "https://developers.openai.com/codex/app-server", keyOptional: true };
      case "http": return { name: "wire", model: "gpt-5.4", adapter: "openai-responses", baseUrl: this.scenario.upstream + "/v1",
        apiKey: "synthetic-A", apiKeyPool: [{ id: "A", key: "synthetic-A" }, { id: "B", key: "synthetic-B" }], allowPrivateNetwork: true };
      default: return { name: provider, model: "gemini-3.8-flash", adapter: "agy-acp",
        baseUrl: "https://antigravity.google/docs/cli/acp", keyOptional: true, showThinkingSummary: true, quotaPolling: false };
    }
  }

  start() {
    return this.last = this.last.then(() => this.launch());
  }

  /** Every call audits the ledger. `failure` is what the caller already knows, and it is told first. */
  stop(failure?: unknown) {
    return this.last = this.last.then(() => runAll(this.ending(), failure),
      earlier => runAll([() => { throw earlier; }, ...this.ending()], failure));
  }

  private async launch() {
    assert(!this.engine, "the proxy is already running");
    const port = await allocateLoopbackPort();
    this.base = "http://127.0.0.1:" + port;
    const { name, model, ...settings } = this.route();
    writeFileSync(join(this.homes.ocxHome, "config.json"), JSON.stringify({
      port, hostname: "127.0.0.1", defaultProvider: name, clientIntegrations: { codex: false },
      providers: { [name]: { ...settings, liveModels: false, authMode: "key", models: [model] } },
      apiKeys: [{ id: "fixture", name: "fixture", key: this.key, createdAt: "2026-12-15T00:00:00.000Z" }],
    }), { mode: 0o600 });
    this.engine = await launchIsolated({
      homes: this.homes, listenPort: port, allowOpenEgress: false,
      argv: [process.execPath, "run", join(repo, "src/cli/index.ts"), "start", "--port", String(port)],
      env: { OPENCODEX_AGY_BIN: this.bin, OPENCODEX_CODEX_APP_SERVER_BIN: this.bin, D12_CANARY_SECRET: this.secret,
        ...(this.scenario.mode ? {} : { OPENCODEX_AGY_DEFAULT_FILE_STORAGE: "1" }),
        ...(this.scenario.waitMs ? { OPENCODEX_AGY_TOOL_WAIT_MS: String(this.scenario.waitMs) } : {}) },
    });
    this.tree = new TreeObserver(this.engine.pid);
    this.drains = [this.engine.stdout, this.engine.stderr].map(s => drain(s, this.secret));
    const ready = async () => {
      while (this.engine) {
        const response = await fetch(this.base + "/readyz", { signal: AbortSignal.timeout(1000) }).catch(() => null);
        await response?.body?.cancel();
        if (response?.ok) return;
        await Bun.sleep(25);
      }
    };
    await within(Promise.race([ready(), this.engine.exited.then(() => { throw new Error("proxy exited before ready"); })]), 25_000, "proxy readiness");
  }

  private ending(): (() => unknown)[] {
    const engine = this.engine;
    const audit = () => this.audit();
    if (!engine) return [audit];
    return [() => this.tree.capture(), async () => {
      // Once stopping has settled, records() rejects an unfinished row, also when something here failed.
      const report = await engine.stop().finally(() => { this.engine = undefined; });
      this.tree.assertGone(report);
      assert((await Promise.all(this.drains)).every(Boolean), "canary in proxy output");
    }, audit];
  }

  async request(dispatches: string[], input: unknown[] = initial, thread = "A"): Promise<SseParseResult> {
    const { name, model } = this.route();
    const offset = this.expected.length;
    this.expected.push(...dispatches);
    const pending = fetch(this.base + "/v1/responses", {
      method: "POST", headers: { "content-type": "application/json", "x-opencodex-api-key": this.key, "thread-id": thread },
      body: JSON.stringify({ input, stream: true, reasoning: { summary: "auto" }, model: name + "/" + model, ...(this.scenario.mode === "siwc" ? {} : { tools: [tool] }) }),
      signal: AbortSignal.timeout(15_000),
    });
    const early = pending.then(r => r.status, () => 0);
    for (let i = offset; i < this.expected.length; i++) {
      const ready = await waitUntil(() => {
        const rows = this.records();
        const ack = rows.filter(r => r.kind === "READY")[i];
        if (!ack || (ack.child && !rows.some(r => r.kind === "grandchild" && r.pid === ack.child))) return false;
        this.tree.observeReady(ack.pid, ack.child);
        this.release("ready-" + i);
        return true;
      }, 5000);
      if (!ready) {
        const status = await Promise.race([early, Bun.sleep(10)]);
        throw new Error("missing child readiness for dispatch " + (i + 1) + ", HTTP " + status + ", methods " + this.frames().map(f => f.method));
      }
    }
    const response = await pending;
    const parser = createSseSpecParser();
    if (!response.headers.get("content-type")?.includes("text/event-stream")) {
      const body = await response.json() as { error?: { code?: string } };
      throw new Error("unexpected HTTP " + response.status + " " + body.error?.code);
    }
    assert.equal(response.status, 200);
    for await (const bytes of response.body!) {
      parser.push(bytes, event => {
        this.scenario.committed?.(event.effectiveType);
        const step = this.scenario.actions[offset];
        if ((step === "text-quota" && event.effectiveType === "response.output_text.delta")
          || (step === "thought-quota" && event.effectiveType.includes("reasoning") && event.effectiveType.endsWith(".delta"))) {
          this.release("committed-" + offset);
        }
      });
    }
    const wire = parser.finish();
    assert(!wire.hasMalformedJson && !wire.hasTrailingTruncatedFrame && !wire.hadReplacementChar);
    assert(!JSON.stringify(wire.events).includes(this.secret));
    assert.equal(wire.terminalCount, 1, "expected one terminal, saw " + wire.eventTypes);
    this.audit();
    return wire;
  }
}

export async function withProxy(scenario: Scenario, body: (proxy: ProxyRun) => Promise<void>) {
  const proxy = new ProxyRun(scenario);
  let failure;
  try {
    proxy.prepare();
    await proxy.start();
    await body(proxy);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try { await proxy.stop(failure); }
    finally { removeTemporaryFolder(proxy.homes.root); }
  }
}
