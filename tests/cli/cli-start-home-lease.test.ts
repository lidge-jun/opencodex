/** `ocx start` against a home that a command is writing to: wait up to five seconds, then exit 1 (U-20a). */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { directLocalHttpFetch } from "../../src/server/direct-local-http";
import { watchdogMs } from "../helpers/ci-watchdog";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { helperPath, repoPath } from "../helpers/repo-root";

const DEADLINE = watchdogMs(40_000);
let root = "";
let ocxHome = "";
let env: Record<string, string> = {};
const children: Array<ReturnType<typeof Bun.spawn>> = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ocx-start-lease-"));
  const home = join(root, "home");
  ocxHome = join(root, "ocx");
  const codexHome = join(root, "codex");
  for (const path of [home, ocxHome, codexHome]) mkdirSync(path);
  writeFileSync(join(ocxHome, "config.json"), JSON.stringify({
    port: 0, hostname: "127.0.0.1", providers: {}, defaultProvider: "openai", codexAutoStart: false, syncResumeHistory: false,
    clientIntegrations: { codex: false, grok: false, "claude-desktop": false }, claudeCode: { systemEnv: false },
  }));
  env = {
    HOME: home, USERPROFILE: home, OPENCODEX_HOME: ocxHome, CODEX_HOME: codexHome, PATH: process.env.PATH ?? "", NO_PROXY: "127.0.0.1,localhost",
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
  };
});

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await child.exited;
  }
  removeTreeWithRetry(root);
});

function spawn(args: string[], extra: Record<string, string> = {}) {
  const child = Bun.spawn([process.execPath, ...args], { cwd: root, env: { ...env, ...extra }, stdout: "pipe", stderr: "pipe" });
  children.push(child);
  return child;
}

async function holdAsCommand(): Promise<() => void> {
  const held = join(root, "held");
  const release = join(root, "release");
  const child = spawn([helperPath("home-lease-child.ts")], { OCX_HOME_LEASE_CHILD: JSON.stringify({ mode: "cli", held, release }) });
  while (!existsSync(held)) {
    if (child.exitCode !== null) throw new Error(await new Response(child.stdout).text());
    await Bun.sleep(10);
  }
  return () => writeFileSync(release, "");
}

/** `ocx start`, and a wait for the moment it was refused the lease. */
function startBeside(args: string[] = []) {
  const signal = join(root, "busy");
  const server = spawn(["--preload", helperPath("home-lease-busy-signal.ts"), repoPath("src/cli/index.ts"), "start", ...args], { OCX_HOME_LEASE_BUSY_SIGNAL: signal });
  return { server, async refused(): Promise<void> {
    const deadline = Date.now() + DEADLINE;
    while (!existsSync(signal)) {
      if (server.exitCode !== null) throw new Error(`start exited early: ${await new Response(server.stderr).text()}`);
      if (Date.now() > deadline) throw new Error("the start never reached the lease");
      await Bun.sleep(10);
    }
  } };
}

const descriptorRole = () => {
  try { return (JSON.parse(readFileSync(join(ocxHome, "home-lease.json"), "utf8")) as { role: string }).role; } catch { return null; }
};

test("a start waits for the command and then serves", async () => {
  const release = await holdAsCommand();
  const { server, refused } = startBeside();
  await refused();
  expect(server.exitCode).toBeNull();
  expect(descriptorRole()).toBe("cli");
  release();
  const runtimePath = join(ocxHome, "runtime-port.json");
  const deadline = Date.now() + DEADLINE;
  while (!existsSync(runtimePath) && server.exitCode === null && Date.now() < deadline) await Bun.sleep(25);
  expect(server.exitCode).toBeNull();
  const { port } = JSON.parse(readFileSync(runtimePath, "utf8")) as { port: number };
  const token = readFileSync(join(ocxHome, "admin-api-token"), "utf8").trim();
  const health = await directLocalHttpFetch(`http://127.0.0.1:${port}/api/system/health`, { headers: { "x-opencodex-api-key": token } });
  expect(await health.json()).toMatchObject({ homeLease: { state: "held", engineSwitchBlocked: null } });
  expect(descriptorRole()).toBe("server");
}, DEADLINE + 20_000);

test("a start that waited to save its proxy keeps what the command wrote meanwhile", async () => {
  const release = await holdAsCommand();
  const { server, refused } = startBeside(["--socks5", "socks5://127.0.0.1:9"]);
  await refused();
  const path = join(ocxHome, "config.json");
  const stored = () => JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  writeFileSync(path, JSON.stringify({ ...stored(), syncResumeHistory: true }));
  release();
  const deadline = Date.now() + DEADLINE;
  while (stored().proxy === undefined && server.exitCode === null && Date.now() < deadline) await Bun.sleep(25);
  expect(stored()).toMatchObject({ proxy: "socks5://127.0.0.1:9", syncResumeHistory: true });
}, DEADLINE + 20_000);

for (const service of [false, true]) {
  test(`a command that keeps the home for more than five seconds makes ${service ? "a service start" : "a start"} exit 1`, async () => {
    await holdAsCommand();
    const started = Date.now();
    const server = spawn([repoPath("src/cli/index.ts"), "start"], service ? { OCX_SERVICE: "1" } : {});
    const [code, stdout, stderr] = await Promise.all([server.exited, new Response(server.stdout).text(), new Response(server.stderr).text()]);
    // 0 would tell launchd and systemd that the proxy meant to stop, and it would stay down.
    expect(code, stdout + stderr).toBe(1);
    expect(Date.now() - started).toBeGreaterThanOrEqual(5_000);
    if (!service) expect(stdout + stderr).toContain("An ocx command is still writing to this OpenCodex home");
    expect(existsSync(join(ocxHome, "runtime-port.json"))).toBe(false);
    expect(descriptorRole()).toBe("cli");
  }, DEADLINE + 20_000);
}
