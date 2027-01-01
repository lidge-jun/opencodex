#!/usr/bin/env bun
/**
 * Capture a Windows OpenCodex home written by the published package.
 *
 *   bun scripts/capture-fixture-home-win.ts --work-dir <new folder in the OS temp folder> [--out <folder>]
 *
 * The state files come from `@bitkyc08/opencodex@2.100.38` itself: its CLI, its server and its own store
 * writers. The current source tree never writes them, because a fixture made by current code cannot show
 * that current code reads what an older release left behind.
 *
 * Every credential is a marked fake. The script refuses to run when the work folder or the output folder is,
 * contains, or resolves into a real user home, and it never opens one.
 */
import { Database } from "bun:sqlite";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, release, userInfo } from "node:os";
import { join, relative, resolve, sep, win32 } from "node:path";
import {
  CaptureRefusal, machineIsolationContext, assertToolOutsideRealState, assertIsolatedWorkDir,
  assertIsolatedOutDir, createOwnedFolder, assertSeparateFolders,
} from "./lib/fixture-home-win-isolation";
import {
  FIXTURE_PLATFORM, FAKE_SECRET_PREFIX, FAKE_ADMIN_TOKEN, MANIFEST_FILE, HOME_FOLDER, ATTRIBUTES_FILE,
  ATTRIBUTES_TEXT, PLACEHOLDER_PROFILE, PLACEHOLDER_SID, PLACEHOLDER_HOME, REGISTRY_FOLDER,
  registryEntryPath, SERVER_FILES, scenarioProblems, type FixtureManifest, decodeFixtureText, describeFile,
  listFixtureFiles, verifyFixtureHome, auditFixtureFile, type Replacement, escapeRegExp, sanitizeBytes,
} from "./lib/fixture-home-win-manifest";
import {
  FIXTURE_PACKAGE, FIXTURE_VERSION, FIXTURE_INTEGRITY, FIXTURE_HOMES_ROOT, tarballIntegrity,
  FIXTURE_LISTENER,
} from "./lib/fixture-home-release";
export { FIXTURE_PACKAGE, FIXTURE_VERSION, FIXTURE_INTEGRITY } from "./lib/fixture-home-release";

export {
  WORK_DIR_PREFIX, CaptureRefusal, type FolderEntry, type IsolationContext, accountProfile,
  machineIsolationContext, assertToolOutsideRealState, assertIsolatedWorkDir, assertIsolatedOutDir,
  assertSeparateFolders,
} from "./lib/fixture-home-win-isolation";
export {
  FIXTURE_PLATFORM, FAKE_SECRET_PREFIX, MANIFEST_FILE, HOME_FOLDER, PLACEHOLDER_PROFILE, scenarioProblems,
  type FixtureFile, type FixtureManifest, decodeFixtureText, listFixtureFiles, verifyFixtureHome,
  auditFixtureFile, replaceEverywhere,
} from "./lib/fixture-home-win-manifest";

/** Dependencies resolve as they did just after this release, so a later capture installs the same versions. */
const DEPENDENCIES_BEFORE = "2026-12-27T06:00:00.000Z";
const FAKE_ATTESTATION_SECRET = (FAKE_SECRET_PREFIX + "attestation_").padEnd(43, "0");
/** Some values are read only as 64 hexadecimal digits or 32 bytes, so the marker is written in that form. */
const FAKE_HEX_SECRET = Buffer.from(FAKE_SECRET_PREFIX + "quota_pool_key_").toString("hex");
const FAKE_LEDGER_SALT = Buffer.from(FAKE_SECRET_PREFIX + "ledger_salt_000").toString("hex");
const FAKE_REPLAY_SALT = FAKE_SECRET_PREFIX + "replay_salt_000";
const FAKE_AFFINITY_KEY = FAKE_SECRET_PREFIX + "affinity_key_00";
/** The runtime record names its host by an unsalted 32-digit digest, which would confirm a guessed host name. */
const FAKE_HOST_DIGEST = Buffer.from("ocx_test_fixture").toString("hex");
/** The service files list the folder of node.exe, which a version manager keeps inside the real profile. */
const PLACEHOLDER_NODE_DIR = win32.join("C:\\", "Program Files", "nodejs");

interface CapturePaths {
  readonly root: string;
  readonly profile: string;
  readonly opencodexHome: string;
  readonly npmPrefix: string;
  readonly packageDir: string;
  readonly temp: string;
}

function capturePaths(root: string): CapturePaths {
  const profile = join(root, "profile");
  const npmPrefix = join(profile, "AppData", "Roaming", "npm");
  return {
    root, profile, npmPrefix,
    opencodexHome: join(profile, ".opencodex"),
    packageDir: join(npmPrefix, "node_modules", "@bitkyc08", "opencodex"),
    temp: join(profile, "AppData", "Local", "Temp"),
  };
}

const SYSTEM_VARIABLES = [
  "SystemRoot", "windir", "SystemDrive", "ComSpec", "PATHEXT", "OS", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS",
];

/** The whole environment a captured process gets. Nothing else is inherited, so no real home or key leaks in. */
export function captureEnvironment(root: string, nodeDir: string, source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const paths = capturePaths(root);
  const systemRoot = source.SystemRoot ?? source.SYSTEMROOT ?? "C:\\Windows";
  const env: Record<string, string> = {};
  for (const name of SYSTEM_VARIABLES) {
    const value = source[name];
    if (value) env[name] = value;
  }
  return {
    ...env,
    PATH: [join(systemRoot, "System32"), systemRoot, join(systemRoot, "System32", "WindowsPowerShell", "v1.0"), nodeDir, paths.npmPrefix].join(";"),
    HOMEDRIVE: win32.parse(paths.profile).root.replace("\\", ""),
    HOMEPATH: paths.profile.slice(2),
    USERPROFILE: paths.profile,
    HOME: paths.profile,
    APPDATA: join(paths.profile, "AppData", "Roaming"),
    LOCALAPPDATA: join(paths.profile, "AppData", "Local"),
    TEMP: paths.temp,
    TMP: paths.temp,
    OPENCODEX_HOME: paths.opencodexHome,
    CODEX_HOME: join(paths.profile, ".codex"),
    CLAUDE_CONFIG_DIR: join(paths.profile, ".claude"),
    GROK_HOME: join(paths.profile, ".grok"),
    OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR: join(paths.profile, "claude-desktop"),
    OCX_OWNER_REGISTRY_DIR: join(paths.opencodexHome, "ocx-homes"),
    // No captured process is told where the real home is. The package's own test guard would open that folder to
    // resolve it, and it stays off so the package behaves as it does for a user.
    OCX_TEST_HOME_GUARD: "0",
    OCX_NO_DESKTOP_HANDOFF: "1",
    OCX_DISABLE_UPDATE_CHECK: "1",
    OCX_TELEMETRY: "0",
  };
}

/** Only the package download may reach the network. Every later request to another machine meets a closed port. */
const OFFLINE = {
  HTTP_PROXY: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9", NO_PROXY: "127.0.0.1,localhost",
};

/**
 * Refuse to go on when a work folder no longer is where it was created.
 *
 * This stops a folder that was replaced by a link while the capture ran. It is not a barrier against a hostile
 * program under the same account, which could write the real home without any help from this script.
 */
export function assertWorkFoldersInPlace(root: string): void {
  const { opencodexHome, temp, npmPrefix } = capturePaths(root);
  for (const folder of [opencodexHome, temp, npmPrefix]) {
    // From the work folder down, so a link is seen before anything behind it is looked up.
    for (let current = root, rest = relative(root, folder).split(sep); ; current = join(current, rest.shift() ?? "")) {
      if (lstatSync(current).isSymbolicLink()) {
        throw new CaptureRefusal("a work folder was replaced by a link while the capture ran");
      }
      if (rest.length === 0) break;
    }
  }
}

async function run(label: string, command: readonly string[], options: { cwd: string; env: Record<string, string> }): Promise<string> {
  // Every command runs in the work folder, so this covers each one before it can write.
  assertWorkFoldersInPlace(options.cwd);
  const child = Bun.spawn([...command], {
    ...options, stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true, timeout: 300_000,
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  if (code !== 0) throw new Error(label + " exited with " + code + "\n" + stdout + stderr);
  return stdout;
}

async function waitFor<T>(label: string, read: () => T | null | Promise<T | null>, timeoutMs = 60_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== null) return value;
    if (Date.now() > deadline) throw new Error("timed out waiting for " + label);
    await Bun.sleep(200);
  }
}

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

/** Every package below a node_modules folder, as name@version. */
function installedPackages(modules: string): string[] {
  if (!existsSync(modules)) return [];
  return readdirSync(modules, { withFileTypes: true }).filter(entry => entry.isDirectory() && !entry.name.startsWith(".")).flatMap(entry => {
    const folder = join(modules, entry.name);
    if (entry.name.startsWith("@")) return installedPackages(folder);
    const { name, version } = readJson(join(folder, "package.json"));
    return [String(name) + "@" + String(version), ...installedPackages(join(folder, "node_modules"))];
  });
}

async function installPublishedPackage(paths: CapturePaths, env: Record<string, string>, node: string): Promise<string[]> {
  const npmCli = join(resolve(node, ".."), "node_modules", "npm", "bin", "npm-cli.js");
  if (!existsSync(npmCli)) throw new Error("npm was not found beside node.exe");
  const npmEnv = {
    ...env, npm_config_cache: join(paths.root, "npm-cache"), npm_config_userconfig: join(paths.root, "npmrc"),
    npm_config_globalconfig: join(paths.root, "npmrc-global"), npm_config_registry: "https://registry.npmjs.org/",
  };
  const spec = FIXTURE_PACKAGE + "@" + FIXTURE_VERSION;
  // The tarball is checked before anything in it runs, and no package's install script ever runs.
  const packed = JSON.parse(await run("npm pack", [
    node, npmCli, "pack", spec, "--json", "--ignore-scripts", "--pack-destination", paths.root,
  ], { cwd: paths.root, env: npmEnv })) as Array<{ filename: string }>;
  const tarball = join(paths.root, packed[0]?.filename ?? "");
  const integrity = tarballIntegrity(readFileSync(tarball));
  if (integrity !== FIXTURE_INTEGRITY) throw new Error(spec + " does not match its pinned integrity value");
  await run("npm install", [
    node, npmCli, "install", "--global", "--prefix", paths.npmPrefix, "--ignore-scripts", "--no-audit", "--no-fund", tarball,
  ], { cwd: paths.root, env: { ...npmEnv, npm_config_before: DEPENDENCIES_BEFORE } });
  const installed = readJson(join(paths.packageDir, "package.json"));
  if (installed.name !== FIXTURE_PACKAGE || installed.version !== FIXTURE_VERSION) {
    throw new Error("the installed package is not " + spec);
  }
  return [...new Set(installedPackages(join(paths.packageDir, "node_modules")))].sort();
}

/** The runtime npm installed for the package. Its install script would only have copied this file. */
function publishedBun(paths: CapturePaths): string {
  for (const modules of [join(paths.packageDir, "node_modules"), join(paths.npmPrefix, "node_modules")]) {
    for (const name of ["bun-windows-x64", "bun-windows-x64-baseline", "bun-windows-aarch64"]) {
      const path = join(modules, "@oven", name, "bin", "bun.exe");
      if (existsSync(path)) return path;
    }
  }
  throw new Error("the published package brought no Windows Bun runtime");
}

/** A provider on loopback that answers with fixed text and fixed token counts. */
function startFakeProvider(): ReturnType<typeof Bun.serve> {
  return Bun.serve({
    ...FIXTURE_LISTENER,
    fetch: async request => {
      if (!request.url.endsWith("/chat/completions")) {
        return Response.json({ object: "list", data: [{ id: "fixture-model", object: "model", owned_by: "fixture" }] });
      }
      const body = await request.json() as { stream?: boolean };
      const usage = { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150, prompt_tokens_details: { cached_tokens: 20 } };
      const base = { id: "chatcmpl-fixture", created: 1_700_000_000, model: "fixture-model" };
      if (!body.stream) {
        return Response.json({
          ...base, object: "chat.completion", usage,
          choices: [{ index: 0, message: { role: "assistant", content: "fixture reply" }, finish_reason: "stop" }],
        });
      }
      const chunk = { ...base, object: "chat.completion.chunk" };
      const events = [
        { ...chunk, choices: [{ index: 0, delta: { role: "assistant", content: "fixture reply" }, finish_reason: null }] },
        { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
        { ...chunk, choices: [], usage },
      ];
      return new Response(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join("") + "data: [DONE]\n\n", {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
}

function freePort(): number {
  const probe = Bun.serve({ ...FIXTURE_LISTENER, fetch: () => new Response() });
  const port = probe.port;
  probe.stop(true);
  if (port === undefined) throw new Error("no free loopback port");
  return port;
}

/**
 * Runs inside the published package's own Bun and calls the published store writers.
 *
 * Logins need a browser and a service install registers a scheduled task on this machine, so neither command
 * can run here. These are the functions both commands use to write their files.
 */
function publishedWriterScript(paths: CapturePaths): string {
  const from = (file: string): string => JSON.stringify(Bun.pathToFileURL(join(paths.packageDir, "src", file)).href);
  const fake = (name: string): string => JSON.stringify(FAKE_SECRET_PREFIX + name);
  return [
    "import { loadConfig, saveConfig } from " + from("config.ts") + ";",
    "import { saveCredential } from " + from("oauth/store.ts") + ";",
    "import { markCodexAccountValidated, saveCodexAccountCredential } from " + from("codex/account-store.ts") + ";",
    "import { preferredWindowsLauncherPath, writeServiceInstallState } from " + from("service/state.ts") + ";",
    "import { writeWindowsSchedulerAssets } from " + from("service/windows-ops.ts") + ";",
    "const expires = Date.UTC(2099, 0, 1);",
    "for (const provider of ['anthropic', 'xai']) for (const n of [1, 2]) await saveCredential(provider, {",
    "  access: " + fake("") + " + provider + '_access_' + n, refresh: " + fake("") + " + provider + '_refresh_' + n,",
    "  expires, email: provider + n + '@example.test', accountId: 'fixture-' + provider + '-' + n, source: 'oauth',",
    "});",
    "const codexAccounts = [1, 2].map(n => ({",
    "  id: 'fixture-codex-' + n, email: 'codex' + n + '@example.test', alias: 'Fixture ' + n, plan: 'plus',",
    "  chatgptAccountId: 'fixture-chatgpt-' + n, isMain: false,",
    "}));",
    "for (const account of codexAccounts) {",
    "  const n = account.id.slice(-1);",
    "  saveCodexAccountCredential(account.id, {",
    "    accessToken: " + fake("codex_access_") + " + n, refreshToken: " + fake("codex_refresh_") + " + n,",
    "    expiresAt: expires, chatgptAccountId: account.chatgptAccountId,",
    "  });",
    "  markCodexAccountValidated(account.id);",
    "}",
    "saveConfig({ ...loadConfig(), codexAccounts, activeCodexAccountId: codexAccounts[0].id });",
    "writeWindowsSchedulerAssets();",
    "writeServiceInstallState('scheduler', preferredWindowsLauncherPath());",
  ].join("\n");
}

/** The conversation the captured pins belong to. A test derives the same keys from these names. */
export const FIXTURE_CONVERSATION = { family: "fixture-family", thread: "fixture-thread" } as const;

/** Pins survive an upgrade only after a clean close, which a server ended by force never makes. */
function publishedPinScript(paths: CapturePaths): string {
  const from = (file: string): string => JSON.stringify(Bun.pathToFileURL(join(paths.packageDir, "src", file)).href);
  return [
    "import { readCodexAccountRecord } from " + from("codex/account-store.ts") + ";",
    "import { codexConversationKeyFor } from " + from("codex/lineage.ts") + ";",
    "import { bindThreadAffinity, rememberConversationStateIssuer } from " + from("codex/routing/thread-affinity.ts") + ";",
    "import { acquireSpendLedgerOwner } from " + from("lib/spend-ledger-owner.ts") + ";",
    "const lease = acquireSpendLedgerOwner();",
    "const now = Date.now();",
    "const key = codexConversationKeyFor(" + JSON.stringify(FIXTURE_CONVERSATION.family) + ", " + JSON.stringify(FIXTURE_CONVERSATION.thread) + ");",
    "bindThreadAffinity(key, 'fixture-codex-1', now);",
    "const issuer = readCodexAccountRecord('fixture-codex-2');",
    "rememberConversationStateIssuer(key, 'fixture-codex-2', now, {",
    "  generation: issuer.generation, chatgptAccountId: issuer.credential.chatgptAccountId,",
    "});",
    "lease.release();",
  ].join("\n");
}

/**
 * Leave the ledger lock as a killed server does: a published process takes it and is ended from outside.
 * The process loads no affinity code, so the pins stay cleanly closed.
 */
async function leaveHeldLedgerLock(paths: CapturePaths, env: Record<string, string>, bun: string): Promise<void> {
  assertWorkFoldersInPlace(paths.root);
  const owner = JSON.stringify(Bun.pathToFileURL(join(paths.packageDir, "src", "lib/spend-ledger-owner.ts")).href);
  const script = join(paths.root, "published-owner.ts");
  const held = join(paths.root, "owner-held");
  writeFileSync(script, [
    "import { writeFileSync } from 'node:fs';",
    "import { acquireSpendLedgerOwner } from " + owner + ";",
    "acquireSpendLedgerOwner();",
    "writeFileSync(" + JSON.stringify(held) + ", '');",
    "setInterval(() => {}, 1000);",
  ].join("\n"));
  const child = Bun.spawn([bun, "--no-env-file", script], {
    cwd: paths.root, env, stdin: "ignore", stdout: "ignore", stderr: "ignore", windowsHide: true,
  });
  try {
    await waitFor("the ledger lock", () => {
      if (child.exitCode !== null) throw new Error("the published ledger owner exited early");
      return existsSync(held) ? true : null;
    });
  } finally {
    child.kill("SIGKILL");
    await child.exited;
  }
  if (!existsSync(join(paths.opencodexHome, "spend-ledger-owner.sqlite-journal"))) {
    throw new Error("the ended ledger owner left no lock journal");
  }
}

async function sendFixtureTraffic(port: number): Promise<number> {
  const model = "fixture-chat/fixture-model";
  const requests: Array<[string, unknown]> = [
    ["/v1/responses", { model, input: "fixture request one", stream: false }],
    ["/v1/responses", { model, input: "fixture request two", stream: true }],
    ["/v1/chat/completions", { model, messages: [{ role: "user", content: "fixture request three" }] }],
  ];
  for (const [path, body] of requests) {
    const response = await fetch("http://127.0.0.1:" + port + path, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + FAKE_SECRET_PREFIX + "client_key" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(path + " answered " + response.status + ": " + text.slice(0, 500));
  }
  return requests.length;
}

/** Rewrite a text file with Windows line endings, as Notepad saves it. */
function saveAsWindowsText(path: string): void {
  writeFileSync(path, readFileSync(path, "utf8").replace(/\r?\n/g, "\r\n"));
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Run the published server, send requests through it, and end it the way Task Manager does. */
async function runPublishedServer(paths: CapturePaths, env: Record<string, string>, node: string, port: number): Promise<void> {
  assertWorkFoldersInPlace(paths.root);
  const log = join(paths.root, "server.log");
  const child = Bun.spawn([node, join(paths.packageDir, "bin", "ocx.mjs"), "start", "--port", String(port)], {
    cwd: paths.root, env, stdin: "ignore", stdout: Bun.file(log), stderr: Bun.file(log), windowsHide: true,
  });
  let serverPid: number | null = null;
  try {
    const runtime = await waitFor("the published server", async () => {
      if (child.exitCode !== null) throw new Error("the published server exited early\n" + readFileSync(log, "utf8"));
      const path = join(paths.opencodexHome, "runtime-port.json");
      if (!existsSync(path)) return null;
      const ready = await fetch("http://127.0.0.1:" + port + "/readyz").then(response => response.ok, () => false);
      return ready ? readJson(path) : null;
    });
    serverPid = Number(runtime.pid);
    const sent = await sendFixtureTraffic(port);
    const ledger = join(paths.opencodexHome, "usage.jsonl");
    await waitFor("the usage ledger", () =>
      existsSync(ledger) && readFileSync(ledger, "utf8").split("\n").filter(Boolean).length >= sent ? true : null);
    const expected = [...SERVER_FILES, registryEntryPath(paths.opencodexHome)];
    const missing = (): string[] => expected.filter(path => !existsSync(join(paths.opencodexHome, path)));
    await waitFor("every file the published server writes", () => missing().length === 0 ? true : null).catch(error => {
      throw new Error(String(error) + "; missing: " + missing().join(", "));
    });
    // A store that exists may still get its last write, on a short timer after a request ends.
    await Bun.sleep(5_000);
  } finally {
    // 'ocx stop' also acts on this machine's scheduled task, so only this process tree is ended.
    const taskkill = join(env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
    Bun.spawnSync([taskkill, "/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdout: "ignore", stderr: "ignore" });
    await child.exited;
  }
  const pid = serverPid;
  await waitFor("the published server to exit", () => pid !== null && !isAlive(pid) ? true : null);
}

function machineReplacements(paths: CapturePaths, nodeDir: string): Replacement[] {
  const adminToken = join(paths.opencodexHome, "admin-api-token");
  const runtime = join(paths.opencodexHome, "runtime-port.json");
  const quotaIdentity = join(paths.opencodexHome, "quota-pool-identity.json");
  const taskXml = join(paths.opencodexHome, "opencodex-service-task.xml");
  const replacements: Replacement[] = [
    { from: paths.profile, to: PLACEHOLDER_PROFILE }, { from: nodeDir, to: PLACEHOLDER_NODE_DIR },
  ];
  const replaceSecret = (label: string, from: string | undefined, to: string): void => {
    // Its reader checks the shape, so a value of another length would make the package's own file unreadable.
    if (from?.length !== to.length) throw new Error("the published package wrote no " + label + " in the expected shape");
    replacements.push({ from, to });
  };
  replaceSecret("admin token", readFileSync(adminToken, "utf8").trim(), FAKE_ADMIN_TOKEN);
  const record = readJson(runtime) as { attestationSecret?: string; ownerScope?: { host?: string } };
  replaceSecret("attestation secret", record.attestationSecret, FAKE_ATTESTATION_SECRET);
  replaceSecret("host digest", record.ownerScope?.host, FAKE_HOST_DIGEST);
  replaceSecret("quota identity secret", (readJson(quotaIdentity) as { secret?: string }).secret, FAKE_HEX_SECRET);
  const sids = new Set((decodeFixtureText(readFileSync(taskXml)) ?? "").match(/S-1-5-21-\d+-\d+-\d+-\d+/g));
  for (const sid of sids) replacements.push({ from: sid, to: PLACEHOLDER_SID });
  return replacements;
}

/** The affinity store keeps its key in a table, where the text replacements do not reach. */
function replaceAffinityKey(path: string): void {
  const database = new Database(path, { readonly: true });
  let key: Uint8Array | undefined;
  try {
    key = (database.query("SELECT value FROM meta WHERE name = 'secret'").get() as { value?: Uint8Array } | null)?.value;
  } finally {
    database.close();
  }
  const bytes = readFileSync(path);
  const offset = key ? bytes.indexOf(key) : -1;
  if (!key || key.length !== FAKE_AFFINITY_KEY.length || offset < 0 || bytes.indexOf(key, offset + 1) >= 0) {
    throw new Error("the affinity key is not stored once in the expected shape");
  }
  bytes.write(FAKE_AFFINITY_KEY, offset, "latin1");
  writeFileSync(path, bytes);
}

/** What identifies this machine and account, and must not survive in the fixture. */
export interface MachineIdentity {
  readonly profiles: readonly string[];
  readonly names: readonly string[];
}

export function machineIdentity(profiles: readonly string[], names: readonly string[]): MachineIdentity {
  const all = [...new Set([...names, ...profiles.map(profile => win32.basename(profile))])];
  // One or two letters also occur by chance in hashes and binary data, so a leak could not be told apart.
  if (all.some(name => name.length < 3)) {
    throw new CaptureRefusal("the account or machine name is too short to be recognised in the captured files");
  }
  return { profiles, names: all };
}

export function assertNoMachineIdentity(path: string, bytes: Uint8Array, identity: MachineIdentity): void {
  const buffer = Buffer.from(bytes);
  const single = buffer.toString("latin1");
  // Without its zero bytes, UTF-16 text reads as plain text wherever it starts in a database.
  const views = [single, buffer.toString("utf8"), buffer.toString("utf16le"), single.replaceAll("\0", "")];
  const patterns = [
    ...identity.names.map(escapeRegExp),
    // Any run of separators, so a path escaped for JSON or written with slashes is the same path.
    ...identity.profiles.map(profile => profile.split(/[\\/]+/).filter(Boolean).map(escapeRegExp).join("[\\\\/]+")),
  ].map(pattern => new RegExp("(?<![A-Za-z0-9_])" + pattern + "(?![A-Za-z0-9_])", "i"));
  if (patterns.some(pattern => views.some(view => pattern.test(view)))) {
    throw new Error(path + " still names this machine or account");
  }
}

/** The server creates a certificate authority here. A working private key must not be published. */
const OMITTED_FOLDER = "claude-intercept/";

async function capture(workDir: string, outDir: string, node: string, identity: MachineIdentity): Promise<FixtureManifest> {
  const paths = capturePaths(workDir);
  for (const folder of [paths.opencodexHome, paths.temp, paths.npmPrefix]) mkdirSync(folder, { recursive: true });
  const env = captureEnvironment(workDir, resolve(node, ".."));
  const steps: string[] = [];

  const dependencies = await installPublishedPackage(paths, env, node);
  steps.push("npm install --ignore-scripts --before " + DEPENDENCIES_BEFORE + " " + FIXTURE_PACKAGE + "@" + FIXTURE_VERSION);
  const bun = publishedBun(paths);
  const offlineEnv = { ...env, ...OFFLINE, OPENCODEX_BUN_PATH: bun };
  const ocx = (...args: string[]): Promise<string> => {
    steps.push("ocx " + args.join(" ").replaceAll(/127\.0\.0\.1:\d+/g, "127.0.0.1:<port>"));
    return run("ocx " + args[0], [node, join(paths.packageDir, "bin", "ocx.mjs"), ...args], { cwd: workDir, env: offlineEnv });
  };

  const provider = startFakeProvider();
  const port = freePort();
  const config = join(paths.opencodexHome, "config.json");
  try {
    assertWorkFoldersInPlace(workDir);
    // Client integrations stay off, so the server has no Codex, Grok or Claude file to write.
    writeFileSync(config, JSON.stringify({
      port, hostname: "127.0.0.1", defaultProvider: "fixture-local",
      providers: { "fixture-local": { adapter: "openai-chat", baseUrl: "http://127.0.0.1:" + provider.port + "/v1", allowPrivateNetwork: true } },
      clientIntegrations: { codex: false, grok: false, "claude-desktop": false },
      apiKeys: [{ id: "fixture-client", name: "Fixture client", key: FAKE_SECRET_PREFIX + "client_key", createdAt: "2026-01-01T00:00:00.000Z" }],
    }, null, 2));
    saveAsWindowsText(config);
    // The package keeps a salt that is already there, so what it derives from one matches the marked value.
    writeFileSync(join(paths.opencodexHome, "spend-ledger.salt"), FAKE_LEDGER_SALT + "\n");
    writeFileSync(join(paths.opencodexHome, "thought-signature-replay.salt"), FAKE_REPLAY_SALT);
    steps.push("written before the first command: config.json with one provider, one API key and integrations off; both .salt files");
    await ocx("provider", "add", "fixture-chat", "--adapter", "openai-chat", "--base-url", "http://127.0.0.1:" + provider.port + "/v1",
      "--api-key", FAKE_SECRET_PREFIX + "provider_key", "--default-model", "fixture-model", "--allow-private-network", "--set-default");
    await ocx("provider", "add", "deepseek", "--api-key", FAKE_SECRET_PREFIX + "deepseek_key");
    steps.push("ocx start --port <port>, three requests, process tree ended");
    await runPublishedServer(paths, offlineEnv, node, port);
  } finally {
    provider.stop(true);
  }

  assertWorkFoldersInPlace(workDir);
  // The store derives each pin's row key from this key, so it is replaced before a pin is written.
  replaceAffinityKey(join(paths.opencodexHome, "codex-affinity.sqlite"));
  const published = async (name: string, script: string): Promise<void> => {
    const file = join(workDir, name + ".ts");
    writeFileSync(file, script);
    await run(name, [bun, "--no-env-file", file], { cwd: workDir, env: offlineEnv });
  };
  await published("published-writers", publishedWriterScript(paths));
  steps.push("published store writers: OAuth logins, Codex accounts, scheduler files, service state");
  await published("published-pins", publishedPinScript(paths));
  steps.push("published affinity store: one thread pin and one state issuer, then a clean close");
  await leaveHeldLedgerLock(paths, offlineEnv, bun);
  steps.push("published ledger owner: lock taken, then the process ended by force");
  assertWorkFoldersInPlace(workDir);
  saveAsWindowsText(config);

  const replacements = machineReplacements(paths, resolve(node, ".."));
  const files = listFixtureFiles(paths.opencodexHome).filter(path => !path.startsWith(OMITTED_FOLDER)).map(path => {
    const bytes = sanitizeBytes(path, readFileSync(join(paths.opencodexHome, path)), replacements);
    assertNoMachineIdentity(path, bytes, identity);
    return { path: path === registryEntryPath(paths.opencodexHome) ? registryEntryPath(PLACEHOLDER_HOME) : path, bytes };
  });
  const problems = files.flatMap(file => auditFixtureFile(file.path, file.bytes));
  problems.push(...scenarioProblems(files.map(file => file.path)));
  if (problems.length > 0) throw new Error("the captured home cannot be published:\n" + problems.join("\n"));

  const manifest: FixtureManifest = {
    schema: "ocx.fixture-home/1",
    package: { name: FIXTURE_PACKAGE, version: FIXTURE_VERSION, integrity: FIXTURE_INTEGRITY },
    platform: process.platform,
    capture: {
      capturedAt: new Date().toISOString(),
      script: "scripts/capture-fixture-home-win.ts",
      osRelease: release(),
      arch: process.arch,
      node: (await run("node --version", [node, "--version"], { cwd: workDir, env })).trim(),
      bun: (await run("bun --version", [bun, "--version"], { cwd: workDir, env })).trim(),
      dependencies,
      steps,
      edits: [
        "config.json saved with CRLF line endings, as Notepad writes it",
        "the captured profile folder replaced with " + PLACEHOLDER_PROFILE,
        "the folder of node.exe replaced with " + PLACEHOLDER_NODE_DIR,
        "the file in " + REGISTRY_FOLDER + " renamed to the digest of the replaced path, as the package names it",
        "the generated admin token, attestation secret, quota identity secret, host digest and account SID replaced with fixture values",
        "the generated key in codex-affinity.sqlite replaced with a fixture value of the same length, before the package wrote the pins",
      ],
      omitted: [OMITTED_FOLDER + " holds a generated certificate authority with its private key"],
    },
    files: files.map(file => describeFile(file.path, file.bytes)),
  };
  createOwnedFolder("--out", outDir);
  for (const file of files) {
    const target = join(outDir, HOME_FOLDER, file.path);
    mkdirSync(resolve(target, ".."), { recursive: true });
    writeFileSync(target, file.bytes, { flag: "wx" });
  }
  writeFileSync(join(outDir, ATTRIBUTES_FILE), ATTRIBUTES_TEXT, { flag: "wx" });
  writeFileSync(join(outDir, MANIFEST_FILE), JSON.stringify(manifest, null, 2) + "\n", { flag: "wx" });
  return manifest;
}

// ── Command line ─────────────────────────────────────────────────────────────

const USAGE = "Usage: bun scripts/capture-fixture-home-win.ts --work-dir <new folder in the OS temp folder> [--out <folder>]";

function parseCaptureArgs(args: readonly string[]): { workDir?: string; out?: string } {
  const parsed: { workDir?: string; out?: string } = {};
  for (let index = 0; index < args.length; index += 2) {
    const arg = args[index];
    const value = args[index + 1];
    if ((arg !== "--work-dir" && arg !== "--out") || value === undefined || value.startsWith("--")) {
      throw new CaptureRefusal(USAGE);
    }
    if (arg === "--work-dir") parsed.workDir = value;
    else parsed.out = value;
  }
  return parsed;
}

async function main(): Promise<void> {
  const args = parseCaptureArgs(process.argv.slice(2));
  const context = machineIsolationContext();
  // Both folders are judged before the platform check, so a refusal is the same on every machine.
  const workDir = assertIsolatedWorkDir(args.workDir, context);
  const out = assertIsolatedOutDir(args.out ?? join(FIXTURE_HOMES_ROOT, "v" + FIXTURE_VERSION + "-win"), FIXTURE_HOMES_ROOT, context);
  if (process.platform !== FIXTURE_PLATFORM) throw new CaptureRefusal("this capture runs only on Windows");
  assertSeparateFolders(workDir, out);
  for (const [label, path] of [["--work-dir", workDir], ["--out", out]] as const) {
    if (existsSync(path)) throw new CaptureRefusal(label + " already exists; name a folder that does not");
  }
  const found = Bun.which("node");
  if (!found) throw new Error("node.exe is not on PATH");
  const node = assertToolOutsideRealState("node.exe", found, context);
  assertToolOutsideRealState("SystemRoot", process.env.SystemRoot ?? "C:\\Windows", context);
  const identity = machineIdentity(context.homes, [hostname(), userInfo().username]);
  mkdirSync(resolve(out, ".."), { recursive: true });
  // Outside the cleanup below, which must only remove a folder this run created.
  createOwnedFolder("--work-dir", workDir);
  try {
    const manifest = await capture(workDir, out, node, identity);
    const problems = verifyFixtureHome(out);
    if (problems.length > 0) throw new Error("the written fixture does not match its manifest:\n" + problems.join("\n"));
    console.log("Captured " + manifest.files.length + " files from " + FIXTURE_PACKAGE + "@" + FIXTURE_VERSION);
  } finally {
    rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof CaptureRefusal ? "Refused: " + error.message : error);
    process.exit(error instanceof CaptureRefusal ? 2 : 1);
  }
}
