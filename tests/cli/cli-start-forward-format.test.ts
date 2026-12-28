/** Launching, using, inspecting and stopping OpenCodex on a home a newer build wrote changes none of its stores. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveCodexCoordinatorDatabasePath, resolveEffectiveUserIdentity } from "../../src/codex/user-identity";
import { killProxy } from "../../src/lib/process-control";
import { directLocalHttpFetch } from "../../src/server/direct-local-http";
import { stateStoreFormat } from "../../src/state/format-guard";
import { watchdogMs } from "../helpers/ci-watchdog";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";

const DEADLINE = watchdogMs(30_000);
const next = (id: string): number => stateStoreFormat(id).format + 1;
let root = "";
let stores: Record<string, string> = {};
let upstream: ReturnType<typeof Bun.serve>;

const env = (extra: Record<string, string> = {}): Record<string, string> => ({
  HOME: join(root, "home"), USERPROFILE: join(root, "home"), OPENCODEX_HOME: join(root, "ocx"), CODEX_HOME: join(root, "codex"),
  PATH: process.env.PATH ?? "", NO_PROXY: "127.0.0.1,localhost", ...extra,
});

function database(path: string, sql: string): string {
  const db = new Database(path);
  db.exec(sql);
  db.close();
  return path;
}

/** Every guarded store at the format after the one this build writes. */
function seedNewerStores(): Record<string, string> {
  const file = (name: string): string => join(root, "ocx", name);
  const json = (id: string, name: string, body: object): string => {
    writeFileSync(file(name), JSON.stringify({ version: next(id), ...body, fromNewerBuild: true }), { mode: 0o600 });
    return file(name);
  };
  const userVersion = (id: string, path: string): string =>
    database(path, "CREATE TABLE from_newer_build(value TEXT); PRAGMA user_version = " + next(id));
  return {
    "codex-reset-credit-journal": json("codex-reset-credit-journal", "reset-credit-auto-redeem.json", { entries: [] }),
    "api-key-budgets": database(file("api-key-budgets.sqlite"),
      "PRAGMA journal_mode = WAL; CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE usage_days(key_id TEXT);"
      + "INSERT INTO meta VALUES ('schema_version', '" + next("api-key-budgets") + "')"),
    "thought-signature-replay": json("thought-signature-replay", "thought-signature-replay.json", { entries: [] }),
    "responses-state": json("responses-state", "responses-state.json", { states: [] }),
    "api-key-cooldowns": json("api-key-cooldowns", "api-key-cooldowns.json", { rows: [], epochs: {}, allEpoch: 0 }),
    "codex-coordinator": userVersion("codex-coordinator",
      resolveCodexCoordinatorDatabasePath(resolveEffectiveUserIdentity(), realpathSync.native(join(root, "codex")))),
    "codex-affinity": userVersion("codex-affinity", file("codex-affinity.sqlite")),
  };
}

const hashes = (): Record<string, string> => Object.fromEntries(Object.entries(stores).flatMap(([id, path]) =>
  ["", "-journal", "-wal", "-shm"].map(suffix => [id + suffix,
    existsSync(path + suffix) ? Bun.SHA256.hash(readFileSync(path + suffix), "hex") : "absent"])));

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ocx-start-forward-format-"));
  for (const name of ["home", "ocx", "codex"]) mkdirSync(join(root, name));
  upstream = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({
    id: "chatcmpl-1", object: "chat.completion", created: 1, model: "fixture-model",
    choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  }) });
  writeFileSync(join(root, "ocx", "config.json"), JSON.stringify({
    port: 0, hostname: "127.0.0.1", defaultProvider: "fixture",
    providers: { fixture: { adapter: "openai-chat", baseUrl: "http://127.0.0.1:" + upstream.port + "/v1", allowPrivateNetwork: true,
      apiKey: "fixture-key-one", apiKeyPool: [{ id: "one", key: "fixture-key-one", addedAt: 1 }], models: ["fixture-model"] } },
    resetCreditAutoRedeem: { enabled: true },
    clientIntegrations: { grok: false, "claude-desktop": false }, claudeCode: { systemEnv: false },
  }));
  stores = seedNewerStores();
});

afterEach(async () => {
  await upstream.stop(true);
  for (const suffix of ["", "-journal", "-wal", "-shm"]) rmSync(stores["codex-coordinator"] + suffix, { force: true });
  removeTreeWithRetry(root);
});

async function run(command: string[]): Promise<{ code: number | null; signal: string | null; out: string; err: string }> {
  const child = Bun.spawn(command, { cwd: root, env: env(), stdout: "pipe", stderr: "pipe", timeout: DEADLINE });
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code: child.exitCode, signal: child.signalCode, out, err };
}

/** Start a server with \`command\`, run \`use\` while it serves, stop it, and return what it printed. */
async function serve(command: string[], extra: Record<string, string>, use: (port: number) => Promise<void>): Promise<string> {
  const reserved = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const port = reserved.port!;
  await reserved.stop(true);
  const child = Bun.spawn([...command, "start", "--port", String(port)], { cwd: root, env: env(extra), stdout: "pipe", stderr: "pipe" });
  const output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  let served = false;
  try {
    const until = Date.now() + DEADLINE;
    while (!served && child.exitCode === null && Date.now() < until) {
      // The refused coordinator makes the Codex sync fail, so readiness settles on "failed" while the server serves.
      served = await directLocalHttpFetch("http://127.0.0.1:" + port + "/readyz")
        .then(async response => (await response.json() as { status?: string }).status === "failed", () => false);
      if (!served) await Bun.sleep(50);
    }
    if (served) await use(port);
  } finally {
    if (child.exitCode === null) {
      // On Windows a signal ends only the launcher. The server it started would live on and hold the
      // output pipes and the files in the home, so the whole tree is stopped there.
      if (process.platform === "win32") killProxy(child.pid);
      else child.kill("SIGTERM");
    }
    await child.exited;
  }
  // Ends only when no process holds the pipes any more.
  const text = (await output).join("");
  expect(served, text).toBe(true);
  expect(await directLocalHttpFetch("http://127.0.0.1:" + port + "/healthz").then(() => "answers", () => "stopped"), text).toBe("stopped");
  return text;
}

const cli = [process.execPath, repoPath("src/cli/index.ts")];

async function respond(port: number): Promise<void> {
  const response = await fetch("http://127.0.0.1:" + port + "/v1/responses", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "fixture/fixture-model", input: "hello", stream: false }),
  });
  expect(response.status, await response.text()).toBe(200);
}

async function inspect(before: Record<string, string>): Promise<void> {
  for (const command of [["status"], ["status", "--json"], ["tray", "status"], ["service", "status"], ["doctor"]]) {
    const name = command.join(" ");
    const { code, signal, out, err } = await run([...cli, ...command]);
    const printed = name + "\n" + out + err;
    expect(signal, printed).toBeNull();
    if (name === "service status") {
      // Nothing is installed here, which some service managers report as a failure on stderr.
      expect([0, 1], printed).toContain(code);
      expect(out + err, printed).toMatch(/service|systemd/i);
    } else {
      expect(code, printed).toBe(0);
      expect(out.trim(), printed).not.toBe("");
    }
    if (name === "status --json") expect(JSON.parse(out), printed).toBeObject();
    if (name === "doctor") expect(out).toContain("responses-state was written by a newer OpenCodex");
    expect(hashes(), name).toEqual(before);
  }
}

test("status, tray, service and doctor leave newer stores byte for byte alone", async () => {
  await inspect(hashes());
}, DEADLINE * 4);

test("a server started by the launcher serves, is inspected and stops without changing newer stores", async () => {
  const before = hashes();
  const node = Bun.which("node");
  const launched = await serve(node ? [node, repoPath("bin/ocx.mjs")] : cli, {}, async port => {
    await respond(port);
    await inspect(before);
  });
  expect(hashes(), launched).toEqual(before);
  for (const id of ["api-key-cooldowns", "codex-affinity", "responses-state", "codex-coordinator"]) {
    expect(launched).toContain(id + " was written by a newer OpenCodex");
  }
}, DEADLINE * 5);

test("a server started the way a service starts it does not change newer stores", async () => {
  const before = hashes();
  const service = await serve(cli, { OCX_SERVICE: "1" }, respond);
  expect(hashes(), service).toEqual(before);
}, DEADLINE * 3);
