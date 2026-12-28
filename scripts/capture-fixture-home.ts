/**
 * Capture the OpenCodex home a published release writes, as a test fixture.
 *
 *   bun scripts/capture-fixture-home.ts --version 2.100.38 --temp-home
 *
 * The published npm tarball is checked against a pinned integrity value and run inside a new
 * temporary home on a random port, with made-up accounts and a local stand-in for the upstream.
 * Two states are kept: after a clean shutdown, and after a kill in the middle of a reply.
 *
 * Safety, in the order it applies:
 *  - `lib/fixture-home-guard.ts` refuses the real home and port 10100 before anything is written.
 *  - The release gets a new environment, so no variable of the caller reaches it, and a PATH of
 *    system directories only.
 *  - Optional packages are not installed, which leaves out the native OS keychain addon.
 *  - Proxy variables point at a local listener that refuses every connection.
 *  - The Codex, Grok and Claude integrations are off: some of their files live outside HOME.
 *  - The result is searched for personal data before it is moved into place.
 */
import { Database } from "bun:sqlite";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync,
} from "node:fs";
import { createServer, type Server as NetServer } from "node:net";
import { constants } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  assertCapturePort, currentHostFacts, errorText, FixtureCaptureRefusal, parseCaptureArguments,
  resolveCaptureTarget, resolveOutputDirectory, type CaptureArguments, type HostFacts,
} from "./lib/fixture-home-guard";
import {
  describeTree, findFixtureLeaks, findUserPaths, FIXTURE_MANIFEST_SCHEMA, neutralizeHostIdentity, readManifest, verifyFixture, writeManifest,
  type ExpectedRelease, type FixtureManifest, type FixtureVariant,
} from "./lib/fixture-home-manifest";

/** Releases this script may run. The pins are what make a capture attributable to one release. */
export const PINNED_RELEASES: Readonly<Record<string, ExpectedRelease>> = {
  "2.100.38": {
    version: "2.100.38",
    source: {
      package: "@bitkyc08/opencodex",
      integrity: "sha512-UB7QyFDAMDfkdPV15ChVrl4ZfoAmfFJysJ6vGZn05s9b2MXkyk7CeCX2yS2RDmBa4CIDx7tr3+pSkf5GclnImg==",
      gitTag: "v2.100.38",
      gitCommit: "d6ebcceb3c4a44aed65792dfca27876147aecfdf",
    },
    bun: "1.5.0",
  },
};

export const FIXTURE_HOMES_ROOT = resolve(import.meta.dir, "..", "tests", "fixtures", "homes");

const SYNTHETIC_ADMIN_TOKEN = `ocx_admin_${"synthetic-fixture-admin-token".padEnd(43, "0")}`;
const SYNTHETIC_CLIENT_KEY = "synthetic-fixture-client-key";
const FAR_FUTURE_MS = Date.UTC(2099, 0, 1);
const START_TIMEOUT_MS = 90_000;
const STOP_TIMEOUT_MS = 30_000;
const INSTALL_TIMEOUT_MS = 300_000;
const REQUEST_TIMEOUT_MS = 30_000;
export const SHUTDOWN_MESSAGE = "ocx-fixture-shutdown";
/** The conversation that a capture pins to a synthetic pool account. */
export const FIXTURE_CONVERSATION: Readonly<Record<string, string>> = {
  "session-id": "00000000-0000-7000-8000-00000000000a",
  "thread-id": "00000000-0000-7000-8000-00000000000b",
};
const POOL_UPSTREAM = "chatgpt.com:443";
/** v2.100.38 forgets a pin that was not used for this long. */
const PIN_LIFETIME_MS = 24 * 60 * 60_000;
/**
 * Loaded into the release. Windows cannot deliver SIGTERM, and `ocx stop` asks the machine-wide
 * service manager, so raising the signal event inside the process runs the release's own shutdown
 * handler on every platform. When this script dies the channel closes, and the release goes too.
 */
export const SHUTDOWN_SHIM = `
process.on("message", message => { if (message === ${JSON.stringify(SHUTDOWN_MESSAGE)}) process.emit("SIGTERM", "SIGTERM"); });
process.on("disconnect", () => process.kill(process.pid, "SIGKILL"));
`;

/** Processes this script started and has not seen exit. */
const activeChildren = new Set<ChildProcess>();

interface Workspace {
  root: string;
  userHome: string;
  opencodexHome: string;
  temporary: string;
  release: string;
  shutdownShim: string;
  runtime: string;
}

interface Upstream {
  port: number;
  /** Resolves once a reply that never finishes has started. */
  heldReplyStarted: Promise<void>;
  stop(): Promise<void>;
}

interface EgressSink {
  port: number;
  /** Refused connections by requested host. */
  targets: Map<string, number>;
  stop(): Promise<void>;
}

interface RunningRelease {
  child: ChildProcess;
  exited: Promise<number | null>;
  output(): string;
}

export async function captureFixtureHome(
  args: CaptureArguments,
  host: HostFacts = currentHostFacts(),
  releases: Readonly<Record<string, ExpectedRelease>> = PINNED_RELEASES,
): Promise<string> {
  const release = Object.hasOwn(releases, args.version) ? releases[args.version] : undefined;
  if (!release) throw new FixtureCaptureRefusal("version", "that version has no pinned release; add its integrity to PINNED_RELEASES first");
  const target = resolveCaptureTarget(args, host);
  const resolveOutput = (): string => resolveOutputDirectory(
    args.out ?? join(FIXTURE_HOMES_ROOT, `v${release.version}`, `${host.platform}-${process.arch}`), target, host);
  const output = resolveOutput();
  assertReplaceable(output, args.replace);
  if (target.home !== undefined && existsSync(target.home)) throw new FixtureCaptureRefusal("home-exists", "the capture home already exists; name a new directory");
  if (Bun.version !== release.bun) throw new FixtureCaptureRefusal("bun-version", `release ${release.version} ships Bun ${release.bun}; this is Bun ${Bun.version}`);

  const created: CreatedPaths = { trees: [], parents: [] };
  const cleanups: Array<() => unknown> = [];
  let finished = false;
  const removeCreated = (): void => {
    if (args.keepWork) console.log(`Kept: ${created.trees.join(", ")}`);
    else removePaths(created);
  };
  // The default action of these signals would leave the release running and the work directory behind.
  const interrupt = (signal: NodeJS.Signals): void => {
    for (const child of activeChildren) child.kill("SIGKILL");
    try { removeCreated(); } catch (error) { console.error(`The work directory was not removed: ${errorText(error)}`); }
    console.error(finished ? "Interrupted after the fixture was written." : "Interrupted. No fixture was written.");
    process.exit(128 + constants.signals[signal]);
  };
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const signal of signals) process.on(signal, interrupt);
  try {
    const workspace = createWorkspace(target.tempRoot, target.home, created);
    const dependencies = await installRelease(workspace, release, args.tarball);
    const upstream = startUpstream();
    cleanups.push(() => upstream.stop());
    const sink = await startEgressSink();
    cleanups.push(() => sink.stop());
    const port = target.port === 0 ? await randomPort() : target.port;
    assertCapturePort(port);

    const env = releaseEnvironment(workspace, sink.port, host);
    seedHome(workspace, port, upstream.port);
    await seedAccounts(workspace, env);

    const staged = join(workspace.root, "captured");
    await withRelease(workspace, env, port, cleanups, async running => {
      await driveManagementApi(port);
      await driveRequests(port);
      const refusedBefore = sink.targets.get(POOL_UPSTREAM) ?? 0;
      await drivePoolRequest(port);
      if ((sink.targets.get(POOL_UPSTREAM) ?? 0) <= refusedBefore) throw new Error("the pool request did not reach the egress sink");
      await waitForUsageRows(workspace, 6);
      running.child.send(SHUTDOWN_MESSAGE);
      const code = await within(running.exited, STOP_TIMEOUT_MS, "the release did not stop");
      // 143 is the release's own exit code for a completed SIGTERM shutdown.
      if (code !== 0 && code !== 143) throw new Error(`the release stopped with exit code ${String(code)}`);
    });
    keepVariant(workspace, staged, "clean");
    if (restorablePins(join(staged, "clean")) === 0) throw new Error("the release stored no account pin before its shutdown");

    await withRelease(workspace, env, port, cleanups, async running => {
      await postResponse(port, { model: "fixture-chat/fixture-model", input: "Synthetic prompt after a restart.", stream: false });
      await waitForUsageRows(workspace, 7);
      const pending = postResponse(port, { model: "fixture-chat/fixture-held", input: "Synthetic prompt that is cut off.", stream: true }).catch(() => undefined);
      await within(upstream.heldReplyStarted, REQUEST_TIMEOUT_MS, "the held reply did not start");
      running.child.kill("SIGKILL");
      await within(running.exited, STOP_TIMEOUT_MS, "the release survived the kill");
      await pending;
    });
    keepVariant(workspace, staged, "interrupted");

    const identity = neutralizeHostIdentity(staged);
    const manifest: FixtureManifest = {
      schema: FIXTURE_MANIFEST_SCHEMA,
      version: release.version,
      source: release.source,
      platform: host.platform,
      arch: process.arch,
      bunVersion: Bun.version,
      dependencies,
      syntheticOnly: true,
      captured: { userHome: workspace.userHome, port, upstreamPort: upstream.port },
      neutralized: identity.fields,
      variants: { clean: describeTree(join(staged, "clean")), interrupted: describeTree(join(staged, "interrupted")) },
    };
    writeManifest(staged, manifest);
    const forbidden = [...host.homes, ...identity.originals, ...(host.hostname === "localhost" ? [] : [host.hostname])];
    const problems = [...findFixtureLeaks(staged, forbidden), ...findUserPaths(staged, workspace.userHome), ...verifyFixture(staged, release)];
    if (problems.length > 0) throw new Error(`the capture was discarded:\n  ${problems.join("\n  ")}`);
    // A link may have changed while the release ran.
    if (resolveOutput() !== output) throw new Error("the output directory now resolves to another place");
    publishFixture(staged, output, args.replace);
    finished = true;
    if (sink.targets.size > 0) console.log(`Blocked outbound connections: ${[...sink.targets.keys()].sort().join(", ")}`);
    return output;
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup();
    removeCreated();
    for (const signal of signals) process.off(signal, interrupt);
    if (!finished) console.error("No fixture was written.");
  }
}

function assertReplaceable(output: string, replace: boolean): void {
  if (!existsSync(output)) return;
  if (!replace) throw new FixtureCaptureRefusal("output-exists", "the output already exists; pass --replace to capture a fixture again");
  let schema: unknown;
  try { schema = readManifest(output).schema; } catch { schema = undefined; }
  if (schema !== FIXTURE_MANIFEST_SCHEMA) throw new FixtureCaptureRefusal("output-foreign", "--replace only replaces a directory that holds a fixture manifest");
}

/** What a capture put on disk outside its output: trees to delete, and parents to delete once empty. */
export interface CreatedPaths {
  trees: string[];
  parents: string[];
}

export function removePaths(created: CreatedPaths): void {
  for (const tree of created.trees) rmSync(tree, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  for (const parent of created.parents) {
    try {
      rmdirSync(parent);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      // Something else uses it now, such as an output directory below a new temporary root.
      if (code !== "ENOTEMPTY" && code !== "EEXIST" && code !== "ENOENT") throw error;
    }
  }
}

/** Create a directory and remember each parent this call added, deepest first. */
export function makeParents(path: string, created: CreatedPaths): void {
  const added: string[] = [];
  for (let current = path; !existsSync(current) && dirname(current) !== current; current = dirname(current)) added.push(current);
  mkdirSync(path, { recursive: true });
  created.parents.unshift(...added);
}

function createWorkspace(tempRoot: string, home: string | undefined, created: CreatedPaths): Workspace {
  makeParents(tempRoot, created);
  const root = mkdtempSync(join(tempRoot, "ocx-fixture-home-"));
  created.trees.push(root);
  const userHome = home ?? join(root, "home");
  if (home !== undefined) makeParents(dirname(home), created);
  mkdirSync(userHome, { mode: 0o700 });
  if (home !== undefined) created.trees.push(home);
  const opencodexHome = join(userHome, ".opencodex");
  mkdirSync(opencodexHome, { mode: 0o700 });
  const temporary = join(root, "tmp");
  const release = join(root, "release");
  mkdirSync(temporary);
  mkdirSync(release);
  const shutdownShim = join(root, "shutdown-shim.mjs");
  writeFileSync(shutdownShim, SHUTDOWN_SHIM);
  // The release records the path of the Bun that runs it. A copy keeps this user's install path out.
  const runtime = join(root, process.platform === "win32" ? "bun.exe" : "bun");
  copyFileSync(process.execPath, runtime);
  chmodSync(runtime, 0o755);
  return { root, userHome, opencodexHome, temporary, release, shutdownShim, runtime };
}

/** Nothing is inherited except what Windows needs to start a process. */
export function releaseEnvironment(
  workspace: Pick<Workspace, "root" | "userHome" | "opencodexHome" | "temporary">,
  egressPort: number,
  host: HostFacts,
): Record<string, string> {
  const home = workspace.userHome;
  const blocked = `http://127.0.0.1:${egressPort}`;
  const env: Record<string, string> = {
    HOME: home,
    USERPROFILE: home,
    OPENCODEX_HOME: workspace.opencodexHome,
    CODEX_HOME: join(home, ".codex"),
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    XDG_CACHE_HOME: join(workspace.root, "cache"),
    APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: join(home, "AppData", "Local"),
    TMPDIR: workspace.temporary,
    TEMP: workspace.temporary,
    TMP: workspace.temporary,
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: join(workspace.root, "transpiler-cache"),
    BUN_INSTALL_CACHE_DIR: join(workspace.root, "install-cache"),
    // The release's own guard: it refuses the real home and every live service manager.
    OCX_TEST_HOME_GUARD: "1",
    OCX_REAL_HOME: host.homes[0]!,
    OCX_REAL_CLAUDE_CONFIG_DIR: host.env.CLAUDE_CONFIG_DIR?.trim() || join(host.homes[0]!, ".claude"),
    OCX_DISABLE_UPDATE_CHECK: "1",
    OCX_TELEMETRY: "0",
    DO_NOT_TRACK: "1",
    HTTP_PROXY: blocked,
    HTTPS_PROXY: blocked,
    ALL_PROXY: blocked,
    NO_PROXY: "127.0.0.1,localhost,::1",
  };
  if (host.platform === "win32") {
    const systemRoot = host.env.SystemRoot ?? host.env.SYSTEMROOT ?? "C:\\Windows";
    Object.assign(env, {
      SystemRoot: systemRoot,
      windir: systemRoot,
      SystemDrive: systemRoot.slice(0, 2),
      ComSpec: join(systemRoot, "System32", "cmd.exe"),
      PATHEXT: ".COM;.EXE;.BAT;.CMD",
      PATH: [join(systemRoot, "System32"), systemRoot, join(systemRoot, "System32", "WindowsPowerShell", "v1.0")].join(";"),
    });
  } else {
    env.PATH = "/usr/bin:/bin";
  }
  return env;
}

async function installRelease(workspace: Workspace, release: ExpectedRelease, tarball: string | undefined): Promise<Record<string, string>> {
  const bytes = tarball === undefined ? await downloadTarball(release) : readFileSync(tarball);
  const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  if (integrity !== release.source.integrity) throw new Error("the release tarball does not match its pinned integrity");
  writeFileSync(join(workspace.release, "release.tgz"), bytes);
  writeFileSync(join(workspace.release, "package.json"), JSON.stringify({
    name: "ocx-fixture-release", private: true, dependencies: { [release.source.package]: "file:./release.tgz" },
  }));
  const installHome = join(workspace.root, "install-home");
  mkdirSync(installHome);
  const child = spawn(workspace.runtime, ["install", "--ignore-scripts", "--production", "--omit=optional", "--no-progress"], {
    cwd: workspace.release,
    env: {
      ...(process.platform === "win32" && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      HOME: installHome, USERPROFILE: installHome, TMPDIR: workspace.temporary, TEMP: workspace.temporary, TMP: workspace.temporary,
      BUN_INSTALL_CACHE_DIR: join(workspace.root, "install-cache"),
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  await finish(child, INSTALL_TIMEOUT_MS, "installing the release");
  const installed = JSON.parse(readFileSync(join(packageRoot(workspace), "package.json"), "utf8")) as { version?: unknown };
  if (installed.version !== release.version) throw new Error(`installed version ${String(installed.version)}, expected ${release.version}`);
  const packages = installedPackages(join(workspace.release, "node_modules"));
  delete packages[release.source.package];
  return packages;
}

/** Name to version for every installed package. A nested copy is listed under its path. */
function installedPackages(modules: string, prefix = ""): Record<string, string> {
  const found: Record<string, string> = {};
  if (!existsSync(modules)) return found;
  for (const entry of readdirSync(modules).sort()) {
    if (entry.startsWith(".")) continue;
    const names = entry.startsWith("@") ? readdirSync(join(modules, entry)).sort().map(name => `${entry}/${name}`) : [entry];
    for (const name of names) {
      const directory = join(modules, ...name.split("/"));
      const { version } = JSON.parse(readFileSync(join(directory, "package.json"), "utf8")) as { version?: unknown };
      if (typeof version !== "string") throw new Error(`the installed package ${name} has no version`);
      found[prefix + name] = version;
      Object.assign(found, installedPackages(join(directory, "node_modules"), `${prefix}${name} > `));
    }
  }
  return found;
}

async function downloadTarball(release: ExpectedRelease): Promise<Uint8Array> {
  const name = release.source.package;
  const url = `https://registry.npmjs.org/${name}/-/${name.split("/").at(-1)}-${release.version}.tgz`;
  const response = await fetch(url, { signal: AbortSignal.timeout(INSTALL_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`npm answered ${response.status} for the release tarball`);
  return new Uint8Array(await response.arrayBuffer());
}

function packageRoot(workspace: Workspace): string {
  return join(workspace.release, "node_modules", "@bitkyc08", "opencodex");
}

/** What a user would have on disk before this start, plus keys no release knows. */
function seedHome(workspace: Workspace, port: number, upstreamPort: number): void {
  const baseUrl = `http://127.0.0.1:${upstreamPort}/v1`;
  const config = {
    port,
    hostname: "127.0.0.1",
    defaultProvider: "fixture-chat",
    providers: {
      "fixture-chat": {
        adapter: "openai-chat",
        baseUrl,
        allowPrivateNetwork: true,
        authMode: "key",
        apiKey: "synthetic-provider-key-a",
        apiKeyPool: [
          { id: "key-a", key: "synthetic-provider-key-a", label: "Synthetic A", addedAt: 1_700_000_000_000 },
          { id: "key-b", key: "synthetic-provider-key-b", label: "Synthetic B", addedAt: 1_700_000_000_001 },
        ],
        defaultModel: "fixture-model",
        models: ["fixture-model", "fixture-held", "fixture-error"],
        xFutureProviderField: { mode: "unknown-to-this-release", levels: [1, 2, 3] },
      },
      openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward", codexAccountMode: "pool" },
    },
    apiKeys: [{ id: "fixture-client", name: "Synthetic client", key: SYNTHETIC_CLIENT_KEY, createdAt: "2026-01-01T00:00:00.000Z" }],
    codexAccounts: [
      { id: "fixture-pool-a", email: "pool-a@example.com", alias: "Synthetic pool A", plan: "plus", chatgptAccountId: "synthetic-account-a", isMain: false },
      { id: "fixture-pool-b", email: "pool-b@example.com", alias: "Synthetic pool B", plan: "pro", chatgptAccountId: "synthetic-account-b", isMain: false },
    ],
    spend: { root: { maxTokens: 1_000_000_000 }, identity: { maxTokens: 1_000_000_000 } },
    clientIntegrations: { codex: false, grok: false, "claude-desktop": false },
    claudeCode: { systemEnv: false, injectAgents: false, intercept: { enabled: false } },
    xFutureTopLevel: { schema: 99, note: "A later release wrote this block.", nested: { keep: [true, null, "text"] } },
    xFutureScalar: "keep-me",
  };
  writeFileSync(join(workspace.opencodexHome, "config.json"), `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  // The release mints a random token when this file is absent; a made-up one keeps the fixture synthetic.
  writeFileSync(join(workspace.opencodexHome, "admin-api-token"), `${SYNTHETIC_ADMIN_TOKEN}\n`, { mode: 0o600 });
}

/** Store the made-up accounts through the release's own store writers. */
async function seedAccounts(workspace: Workspace, env: Record<string, string>): Promise<void> {
  const driver = join(packageRoot(workspace), "fixture-accounts.ts");
  writeFileSync(driver, `
import { saveCodexAccountCredential } from "./src/codex/account-store";
import { saveCredential } from "./src/oauth/store";
for (const id of ["a", "b"]) {
  saveCodexAccountCredential("fixture-pool-" + id, {
    accessToken: "synthetic-access-" + id, refreshToken: "synthetic-refresh-" + id,
    expiresAt: ${FAR_FUTURE_MS}, chatgptAccountId: "synthetic-account-" + id,
  });
}
for (const provider of ["anthropic", "xai"]) {
  await saveCredential(provider, {
    access: "synthetic-" + provider + "-access", refresh: "synthetic-" + provider + "-refresh",
    expires: ${FAR_FUTURE_MS}, email: provider + "@example.com", accountId: "synthetic-" + provider + "-account",
  });
}
`);
  const child = spawn(workspace.runtime, [driver], { cwd: workspace.root, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  await finish(child, START_TIMEOUT_MS, "storing the synthetic accounts");
  rmSync(driver);
}

async function withRelease(
  workspace: Workspace,
  env: Record<string, string>,
  port: number,
  cleanups: Array<() => unknown>,
  use: (running: RunningRelease) => Promise<void>,
): Promise<void> {
  const child = spawn(
    workspace.runtime,
    ["--preload", workspace.shutdownShim, join(packageRoot(workspace), "src", "cli", "index.ts"), "start", "--port", String(port)],
    { cwd: workspace.userHome, env, stdio: ["ignore", "pipe", "pipe", "ipc"], windowsHide: true },
  );
  const output = collectOutput(child);
  const exited = exitOf(child);
  const kill = () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); };
  cleanups.push(async () => { kill(); await exited.catch(() => null); });
  try {
    await waitUntilReady(child, port);
    const runtime = JSON.parse(readFileSync(join(workspace.opencodexHome, "runtime-port.json"), "utf8")) as { port?: unknown; pid?: unknown };
    if (runtime.port !== port || runtime.pid !== child.pid) throw new Error("the release does not serve from the capture home and port");
    await use({ child, exited, output });
  } catch (error) {
    kill();
    throw new Error(`${errorText(error)}\n--- release output ---\n${output()}`, { cause: error });
  }
}

async function waitUntilReady(child: ChildProcess, port: number): Promise<void> {
  await poll(START_TIMEOUT_MS, "the release did not become ready", async () => {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error("the release exited during startup");
    try {
      return (await fetch(`http://127.0.0.1:${port}/readyz`, { signal: AbortSignal.timeout(2_000) })).ok;
    } catch {
      return false; // Not listening yet; the deadline above bounds this.
    }
  });
}

/** Configuration writes made by the release itself, which rewrite config.json around the unknown keys. */
async function driveManagementApi(port: number): Promise<void> {
  await send(port, "PUT", "/api/combos", { id: "fixture-combo", combo: { targets: [
    { provider: "fixture-chat", model: "fixture-model" }, { provider: "fixture-chat", model: "fixture-error" },
  ] } });
  await send(port, "PUT", "/api/fallback", { scope: "global", setting: "model", value: false });
}

async function driveRequests(port: number): Promise<void> {
  const model = "fixture-chat/fixture-model";
  const first = await postResponse(port, { model, input: "Synthetic prompt one.", stream: false }) as { id?: unknown };
  if (typeof first?.id !== "string") throw new Error("the release returned no response id");
  await postResponse(port, { model, input: "Synthetic follow-up.", previous_response_id: first.id, stream: true });
  await postResponse(port, { model: "combo/fixture-combo", input: "Synthetic combo prompt.", stream: false });
  await send(port, "POST", "/v1/chat/completions", { model, messages: [{ role: "user", content: "Synthetic chat prompt." }] }, SYNTHETIC_CLIENT_KEY);
  await postResponse(port, { model: "fixture-chat/fixture-error", input: "Synthetic prompt that fails.", stream: false }, 400);
}

function postResponse(port: number, body: Record<string, unknown>, expected = 200): Promise<unknown> {
  return send(port, "POST", "/v1/responses", body, SYNTHETIC_CLIENT_KEY, expected);
}

/**
 * One conversation on the synthetic account pool. The release pins it to an account before it
 * connects, and the egress sink refuses the connection, so the pin is stored and nothing is sent.
 */
async function drivePoolRequest(port: number): Promise<void> {
  const answer = await send(port, "POST", "/v1/responses", { model: "openai/gpt-6.2-sol", input: "Synthetic pool prompt.", stream: true },
    SYNTHETIC_CLIENT_KEY, 502, FIXTURE_CONVERSATION);
  if (!JSON.stringify(answer).includes("Proxy refused")) throw new Error("the pool request was not stopped by the egress sink");
}

/** Conversation pins a start at `now` keeps: only after a clean shutdown, and only recently used ones. */
export function restorablePins(home: string, now = Date.now()): number {
  const database = new Database(join(home, "codex-affinity.sqlite"), { readonly: true });
  try {
    return database.query<{ pins: number }, [number, number]>(
      "SELECT count(*) AS pins FROM threads WHERE (SELECT value FROM meta WHERE name = 'clean') = 1 AND last_used_at BETWEEN ? AND ?",
    ).get(now - PIN_LIFETIME_MS, now)?.pins ?? 0;
  } finally {
    database.close(true);
  }
}

async function send(
  port: number, method: string, path: string, body: unknown, key = SYNTHETIC_ADMIN_TOKEN, expected = 200, headers: Readonly<Record<string, string>> = {},
): Promise<unknown> {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { "content-type": "application/json", "x-opencodex-api-key": key, ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await response.text();
  if (response.status !== expected) throw new Error(`${method} ${path} answered ${response.status}: ${text.slice(0, 500)}`);
  return response.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text;
}

async function waitForUsageRows(workspace: Workspace, rows: number): Promise<void> {
  const ledger = join(workspace.opencodexHome, "usage.jsonl");
  await poll(REQUEST_TIMEOUT_MS, `the usage ledger did not reach ${rows} rows`, () =>
    existsSync(ledger) && readFileSync(ledger, "utf8").split("\n").filter(Boolean).length >= rows);
}

function keepVariant(workspace: Workspace, staged: string, variant: FixtureVariant): void {
  cpSync(workspace.opencodexHome, join(staged, variant), { recursive: true, errorOnExist: true, force: false });
}

export function publishFixture(staged: string, output: string, replace: boolean): void {
  // Checked again: another process may have created the directory during the capture.
  assertReplaceable(output, replace);
  mkdirSync(dirname(output), { recursive: true });
  const incoming = `${output}.incoming-${process.pid}`;
  const previous = `${output}.previous-${process.pid}`;
  let moved = false;
  try {
    // The work directory can be on another filesystem, so copy beside the target and rename there.
    cpSync(staged, incoming, { recursive: true, errorOnExist: true, force: false });
    if (existsSync(output)) {
      renameSync(output, previous);
      moved = true;
    }
    renameSync(incoming, output);
  } catch (error) {
    if (moved) renameSync(previous, output);
    rmSync(incoming, { recursive: true, force: true });
    throw error;
  }
  if (!moved) return;
  try {
    rmSync(previous, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (error) {
    // The new fixture is in place, so this is not a failed capture.
    console.warn(`The replaced fixture was not deleted: ${previous} (${errorText(error)})`);
  }
}

/** An OpenAI-compatible stand-in. `fixture-error` is refused and `fixture-held` never finishes. */
function startUpstream(): Upstream {
  let started: () => void = () => {};
  const heldReplyStarted = new Promise<void>(done => { started = done; });
  const created = 1_700_000_000;
  const usage = { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/v1/models") {
        return Response.json({ object: "list", data: ["fixture-model", "fixture-held", "fixture-error"].map(id => ({ id, object: "model", created })) });
      }
      if (path !== "/v1/chat/completions") return Response.json({ error: { message: "not found" } }, { status: 404 });
      const { model, stream } = await request.json() as { model: string; stream?: boolean };
      if (model === "fixture-error") {
        return Response.json({ error: { message: "Synthetic upstream refusal.", type: "invalid_request_error" } }, { status: 400 });
      }
      const id = "chatcmpl-synthetic";
      if (!stream) {
        return Response.json({ id, object: "chat.completion", created, model, usage, choices: [
          { index: 0, message: { role: "assistant", content: "Synthetic reply." }, finish_reason: "stop" },
        ] });
      }
      const event = (value: unknown) => new TextEncoder().encode(`data: ${JSON.stringify(value)}\n\n`);
      const chunk = (delta: unknown, reason: string | null) => ({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: reason }] });
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(event(chunk({ role: "assistant", content: "Synthetic reply." }, null)));
          if (model === "fixture-held") { started(); return; }
          controller.enqueue(event({ ...chunk({}, "stop"), usage }));
          controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
          controller.close();
        },
      }), { headers: { "content-type": "text/event-stream" } });
    },
  });
  return { port: server.port!, heldReplyStarted, stop: () => server.stop(true) };
}

/** The only proxy the release can use. It records the requested host and refuses. */
async function startEgressSink(): Promise<EgressSink> {
  const targets = new Map<string, number>();
  const server: NetServer = createServer(socket => {
    socket.on("error", () => socket.destroy());
    socket.once("data", data => {
      const target = /^[A-Z]+ (?:https?:\/\/)?([^\s/]+)/.exec(data.toString("latin1"))?.[1];
      if (target) targets.set(target, (targets.get(target) ?? 0) + 1);
      socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    });
  });
  const port = await listen(server);
  return { port, targets, stop: () => new Promise(done => { server.close(() => done()); }) };
}

async function randomPort(): Promise<number> {
  for (;;) {
    const probe = createServer();
    const port = await listen(probe);
    await new Promise<void>(done => { probe.close(() => done()); });
    try { assertCapturePort(port); return port; } catch { /* The system offered the live port; ask again. */ }
  }
}

function listen(server: NetServer): Promise<number> {
  return new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address && typeof address === "object") done(address.port);
      else fail(new Error("no port was assigned"));
    });
  });
}

function collectOutput(child: ChildProcess): () => string {
  let text = "";
  const add = (data: Buffer): void => { text = (text + data.toString("utf8")).slice(-8_192); };
  child.stdout?.on("data", add);
  child.stderr?.on("data", add);
  return () => text.trim();
}

function exitOf(child: ChildProcess): Promise<number | null> {
  activeChildren.add(child);
  return new Promise((done, fail) => {
    child.once("error", error => { activeChildren.delete(child); fail(error); });
    child.once("exit", code => { activeChildren.delete(child); done(code); });
  });
}

async function finish(child: ChildProcess, timeoutMs: number, what: string): Promise<void> {
  const output = collectOutput(child);
  let code: number | null;
  try {
    code = await within(exitOf(child), timeoutMs, `${what} timed out`);
  } catch (error) {
    child.kill("SIGKILL");
    throw error;
  }
  if (code !== 0) throw new Error(`${what} failed with exit code ${String(code)}:\n${output()}`);
}

async function within<T>(work: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, fail) => { timer = setTimeout(() => fail(new Error(message)), timeoutMs); })]);
  } finally {
    clearTimeout(timer);
  }
}

async function poll(timeoutMs: number, message: string, ready: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!await ready()) {
    if (Date.now() >= deadline) throw new Error(message);
    await Bun.sleep(100);
  }
}

if (import.meta.main) {
  try {
    const output = await captureFixtureHome(parseCaptureArguments(process.argv.slice(2)));
    console.log(`Fixture written: ${output}`);
  } catch (error) {
    if (error instanceof FixtureCaptureRefusal) console.error(`Refused (${error.code}): ${error.message}`);
    else console.error(`Capture failed: ${errorText(error)}`);
    process.exitCode = error instanceof FixtureCaptureRefusal ? 2 : 1;
  }
}
