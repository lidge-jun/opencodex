import { beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { findAvailablePort } from "../../src/server/ports";
import { watchdogMs } from "../helpers/ci-watchdog";
import { COLD_SPAWN_WARMUP_HOOK_BUDGET_MS, warmModuleGraph } from "../helpers/cold-spawn-warmup";
import { allowOwnInterfaceAddressesForTest } from "../helpers/network-egress-guard";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";

// #10205 over real sockets: a 0.0.0.0 standalone server, the real `ocx gui pair` command, and a
// client that reaches the same listener through this host's own non-loopback address.

const DEADLINE = watchdogMs(60_000);
const ADMIN = "ocx_admin_" + "w".repeat(43);

/** This host's own external IPv4 address: connecting to it makes the kernel report that address as the peer. */
function externalAddress(): string | null {
  for (const addresses of Object.values(networkInterfaces())) {
    for (const entry of addresses ?? []) if (entry.family === "IPv4" && !entry.internal) return entry.address;
  }
  return null;
}

type Wire = { method?: string; headers?: Record<string, string>; body?: string };

/** Raw HTTP so the client, not the URL, chooses Host. */
function send(address: string, port: number, path: string, init: Wire = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: address, port, path, method: init.method ?? "GET", timeout: 10_000, headers: {
      ...(init.body === undefined ? {} : { "content-type": "application/json", "content-length": String(Buffer.byteLength(init.body)) }),
      ...init.headers,
    } }, response => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      response.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("request timed out")));
    req.on("error", reject);
    req.end(init.body);
  });
}

beforeAll(async () => {
  await warmModuleGraph({ graph: "cli-index/gui-pair-wildcard-http", entry: repoPath("src/cli/index.ts") });
}, COLD_SPAWN_WARMUP_HOOK_BUDGET_MS);

test("a 0.0.0.0 server pairs a loopback browser from the CLI and refuses the same code and session elsewhere", async () => {
  const root = mkdtempSync(join(tmpdir(), "ocx-pair-wildcard-"));
  const dir = (name: string) => { const path = join(root, name); mkdirSync(path, { recursive: true, mode: 0o700 }); return path; };
  const ocxHome = dir("ocx"), home = dir("home");
  const env: Record<string, string> = {
    HOME: home, USERPROFILE: home, OPENCODEX_HOME: ocxHome, CODEX_HOME: dir("codex"), XDG_CONFIG_HOME: dir("xdg-config"),
    XDG_CACHE_HOME: dir("xdg-cache"), XDG_DATA_HOME: dir("xdg-data"), XDG_STATE_HOME: dir("xdg-state"), XDG_RUNTIME_DIR: dir("xdg-runtime"),
    APPDATA: dir("appdata"), LOCALAPPDATA: dir("localappdata"), TMPDIR: dir("tmp"), TMP: join(root, "tmp"), TEMP: join(root, "tmp"),
    PATH: dir("empty-bin"), OCX_OWNER_REGISTRY_DIR: dir("owner-registry"), NO_PROXY: "*", OCX_TEST_HOME_GUARD: "1",
    OCX_DISABLE_UPDATE_CHECK: "1", OPENCODEX_KIRO_MODEL_DISCOVERY: "0", CODEX_CI: "1", OPENCODEX_ADMIN_AUTH_TOKEN: ADMIN,
  };
  if (process.env.OCX_REAL_HOME) env.OCX_REAL_HOME = process.env.OCX_REAL_HOME;
  if (process.platform === "win32" && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  if (process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH) env.BUN_RUNTIME_TRANSPILER_CACHE_PATH = process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH;

  const port = await findAvailablePort(0, "0.0.0.0");
  const origin = "http://127.0.0.1:" + port;
  writeFileSync(join(ocxHome, "config.json"), JSON.stringify({
    port, hostname: "0.0.0.0", runtimeRole: "standalone", providers: {}, defaultProvider: "openai",
    apiKeys: [{ id: "wildcard-fixture", name: "Fixture", key: "ocx_data_wildcard_pairing_fixture", createdAt: "2026-10-06T00:00:00.000Z" }],
    codexAutoStart: false, syncResumeHistory: false, clientIntegrations: { codex: false, grok: false, "claude-desktop": false },
    claudeCode: { enabled: false, systemEnv: false },
  }));
  const spawn = (args: string[], stdout: "ignore" | "pipe") => Bun.spawn([process.execPath, repoPath("src/cli/index.ts"), ...args],
    { cwd: root, env, stdin: "ignore", stdout, stderr: "ignore" });
  const restoreEgressGuard = allowOwnInterfaceAddressesForTest();
  const server = spawn(["start", "--port", String(port)], "ignore");
  try {
    let ready = false;
    for (const until = Date.now() + DEADLINE / 2; !ready && Date.now() < until && server.exitCode === null; await Bun.sleep(50)) {
      ready = (await send("127.0.0.1", port, "/readyz", { headers: { Host: "127.0.0.1:" + port } }).catch(() => null))?.status === 200;
    }
    expect(ready, "server readiness").toBe(true);

    // Never print the CLI output: it carries the one-time code.
    const mint = async (pairOrigin: string) => {
      const child = spawn(["gui", "pair", "--origin", pairOrigin, "--json"], "pipe");
      const [exit, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
      return { exit, grant: exit === 0 ? (JSON.parse(output) as { grant: string }).grant : null };
    };
    const browser = { Host: "127.0.0.1:" + port, Origin: origin };
    const exchange = (address: string, grant: string, extra: Record<string, string> = {}) =>
      send(address, port, "/opencodex-session", { method: "POST", headers: { ...browser, ...extra }, body: JSON.stringify({ grant }) });

    expect((await mint("http://192.0.2.10:" + port)).exit, "a remote plaintext origin is refused").toBe(1);
    const minted = await mint(origin);
    expect(minted.exit, "a loopback origin is accepted").toBe(0);

    const external = externalAddress();
    if (external) {
      for (const extra of [{}, { "X-Forwarded-For": "127.0.0.1" }]) {
        expect((await exchange(external, minted.grant!, extra as Record<string, string>)).status, "a non-loopback peer cannot redeem").toBe(401);
      }
    }
    expect((await exchange("127.0.0.1", minted.grant!, { "X-Forwarded-For": "192.0.2.3" })).status, "a relayed client cannot redeem").toBe(401);

    const paired = await exchange("127.0.0.1", minted.grant!);
    expect(paired.status, "the refusals did not burn the code").toBe(200);
    const meta = (name: string) => paired.body.match(new RegExp('<meta name="opencodex-session-' + name + '" content="([^"]+)">'))?.[1] ?? "";
    const session = { ...browser, "X-OpenCodex-API-Key": meta("token"), "X-OpenCodex-GUI-Origin": origin, "X-OpenCodex-CSRF-Token": meta("csrf") };

    // An empty body stops at validation, so a 400 proves the session passed the gate and nothing is spent.
    const redeem = (address: string, headers: Record<string, string>) =>
      send(address, port, "/api/codex-auth/reset-credits/consume", { method: "POST", headers, body: "{}" });
    expect((await redeem("127.0.0.1", session)).status).toBe(400);
    expect((await redeem("127.0.0.1", { ...browser, "X-OpenCodex-API-Key": ADMIN })).status, "the admin token cannot spend").toBe(403);
    expect((await redeem("127.0.0.1", { ...session, "X-Forwarded-For": "192.0.2.3" })).status).toBe(401);
    if (external) {
      expect((await redeem(external, session)).status, "a copied session is useless off loopback").toBe(401);
      expect((await redeem("127.0.0.1", session)).status, "and the operator stays signed in").toBe(400);
    }
    expect((await exchange("127.0.0.1", minted.grant!)).status, "the code works once").toBe(401);
  } finally {
    restoreEgressGuard();
    if (server.exitCode === null) server.kill();
    await server.exited;
    removeTreeWithRetry(root);
  }
}, DEADLINE);
