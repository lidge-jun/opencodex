/**
 * Installed-artifact gate: installs a real desktop artifact against a staged npm runtime
 * and verifies takeover ownership, sidecar identity, close/quit gestures, relaunch consent,
 * graceful tray-Quit draining, and (on Linux) AppImage/deb update elevation behavior.
 *
 * Safety invariants:
 * - `preflight-isolation` runs before any mutation; refusal performs zero mutating calls.
 * - GUI automation uses pre-installed hook files under `--hooks-dir`, never raw commands.
 * - Versions are strict semver; the npm package name comes from this repo's `package.json`.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { commandInvocation } from "../../src/lib/win-exec";
import {
  type CommandSpec,
  type GateFormat,
  type GatePlatform,
  type PlatformAdapter,
  type ProcessEvidence,
  linuxAdapter,
  macosAdapter,
  windowsAdapter,
} from "./installed-gate-platforms";

export interface GateOptions {
  platform: GatePlatform;
  format: GateFormat;
  artifact: string;
  olderArtifact?: string;
  workDir: string;
  toVersion: string;
  fromVersion?: string;
  reportPath: string;
  hooksDir?: string;
  consentHook?: string;
  trayClickHook?: string;
  trayQuitHook?: string;
  trayCheckHook?: string;
  trayInstallHook?: string;
  /** Hook that answers the deb update's elevation prompt (drives the accept path). */
  elevateAcceptHook?: string;
  takeoverTimeoutMs: number;
}

export interface GatePhaseResult {
  phase: string;
  status: "pass" | "fail";
  detail: string;
  evidence: Record<string, unknown>;
}

export interface GateReport {
  platform: GatePlatform;
  format: GateFormat;
  toVersion: string;
  startedAt: string;
  finishedAt?: string;
  phases: GatePhaseResult[];
  ok?: boolean;
}

export interface SpawnedProcess {
  pid: number;
  kill: () => void;
  exited: Promise<number>;
}

/**
 * Every side effect the engine can perform. Tests inject fakes; production gets the
 * real implementations from defaultGateDeps().
 */
export interface GateDeps {
  run(spec: CommandSpec, env?: Record<string, string | undefined>): Promise<ProcessEvidence>;
  pidAlive(pid?: number): boolean;
  killProcess(pid: number): void;
  fileExists(path: string): boolean;
  readJsonFile(path: string): unknown;
  writeTextFile(path: string, content: string): void;
  makeDir(path: string): void;
  fetchJson(url: string, init?: { method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number }): Promise<{ ok: boolean; status: number; body: unknown }>;
  spawnLogged(binary: string, logPath: string, errPath: string, env: Record<string, string | undefined>): SpawnedProcess;
  serveMockProvider(): MockProvider;
  digestFile(path: string): string | null;
  homeDir(): string;
  sleep(ms: number): Promise<void>;
  readTextFile(path: string): string;
}

/** Hook names are file names inside --hooks-dir, nothing more. */
const HOOK_NAME = /^[a-z0-9][a-z0-9._-]*$/i;

/** Strict semver shape; prevents npm alias payloads or flag fragments. */
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

export function compareSemver(a: string, b: string): number {
  const parse = (v: string) => {
    const [triple, suffix] = v.split("-", 2);
    const parts = triple!.split(".").map(Number);
    return { parts, suffix };
  };
  const left = parse(a);
  const right = parse(b);
  for (let i = 0; i < 3; i++) {
    const delta = (left.parts[i] ?? 0) - (right.parts[i] ?? 0);
    if (delta !== 0) return delta < 0 ? -1 : 1;
  }
  if (left.suffix === right.suffix) return 0;
  if (left.suffix === undefined) return 1;
  if (right.suffix === undefined) return -1;
  return left.suffix < right.suffix ? -1 : 1;
}

export function parseGateArguments(argv: string[]): { options?: GateOptions; error?: string } {
  const value = (name: string): string | undefined => {
    const index = argv.indexOf(`--${name}`);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const required = ["platform", "format", "artifact", "work-dir", "to-version", "report"] as const;
  const missing = required.filter(name => !value(name));
  if (missing.length > 0) {
    return { error: `missing required arguments: ${missing.map(name => `--${name}`).join(", ")}` };
  }
  const platform = value("platform");
  const format = value("format");
  if (platform !== "macos" && platform !== "windows" && platform !== "linux") {
    return { error: "--platform must be macos, windows or linux" };
  }
  const expectedFormat: Record<GatePlatform, GateFormat[]> = {
    macos: ["dmg"],
    windows: ["msi"],
    linux: ["deb", "appimage"],
  };
  if (!expectedFormat[platform].includes(format as GateFormat)) {
    return { error: `--format ${format} is not a ${platform} artifact format` };
  }
  if (platform === "linux" && !value("older-artifact")) {
    return { error: "--older-artifact is required on linux: both update paths are in scope" };
  }
  const toVersion = value("to-version")!;
  const fromVersion = value("from-version");
  if (!SEMVER.test(toVersion)) return { error: "--to-version must be a strict semver (x.y.z[-suffix])" };
  if (fromVersion !== undefined && !SEMVER.test(fromVersion)) {
    return { error: "--from-version must be a strict semver (x.y.z[-suffix])" };
  }
  if (platform === "linux") {
    if (!fromVersion) return { error: "--from-version is required on linux: the update phases need a proven-older release" };
    if (fromVersion === toVersion) return { error: "--from-version must differ from --to-version" };
    if (compareSemver(fromVersion, toVersion) >= 0) {
      return { error: "--from-version must be strictly older than --to-version" };
    }
  }
  const hooksDir = value("hooks-dir");
  const hooks: Array<[keyof GateOptions, string | undefined]> = [
    ["consentHook", value("consent-hook")],
    ["trayClickHook", value("tray-click-hook")],
    ["trayQuitHook", value("tray-quit-hook")],
    ["trayCheckHook", value("tray-check-hook")],
    ["trayInstallHook", value("tray-install-hook")],
    ["elevateAcceptHook", value("elevate-accept-hook")],
  ];
  for (const [key, name] of hooks) {
    if (name === undefined) continue;
    if (!hooksDir) return { error: `--${key.replace(/[A-Z]/g, c => "-" + c.toLowerCase())} requires --hooks-dir` };
    if (!HOOK_NAME.test(name)) {
      return { error: `hook name \`${name}\` must be a plain file name inside the hooks directory` };
    }
  }
  const takeoverTimeoutMs = Number(value("takeover-timeout") ?? 180) * 1000;
  if (!Number.isFinite(takeoverTimeoutMs) || takeoverTimeoutMs <= 0) {
    return { error: "--takeover-timeout must be a positive number of seconds" };
  }
  return {
    options: {
      platform,
      format: format as GateFormat,
      artifact: value("artifact")!,
      olderArtifact: value("older-artifact"),
      workDir: value("work-dir")!,
      toVersion,
      fromVersion,
      reportPath: value("report")!,
      hooksDir,
      consentHook: value("consent-hook"),
      trayClickHook: value("tray-click-hook"),
      trayQuitHook: value("tray-quit-hook"),
      trayCheckHook: value("tray-check-hook"),
      trayInstallHook: value("tray-install-hook"),
      elevateAcceptHook: value("elevate-accept-hook"),
      takeoverTimeoutMs,
    },
  };
}

/**
 * The staged npm runtime's package spec, derived from this repository's own
 * package.json — the gate never takes a package spec as an argument.
 */
export function npmPackageSpec(packageName: string, version: string): string {
  return `${packageName}@${version}`;
}

export function readOwnPackageName(packageJsonText: string): string | undefined {
  try {
    const parsed = JSON.parse(packageJsonText) as { name?: unknown };
    return typeof parsed.name === "string" && parsed.name.length > 0 ? parsed.name : undefined;
  } catch {
    return undefined;
  }
}

export interface OwnershipObservation {
  ownerInstallId?: string;
  consentGeneration?: number;
  raw: unknown;
}

/** Reads durable ownership fields from `service-state.json` without guessing unknown shapes. */
export function observeOwnership(state: unknown): OwnershipObservation {
  if (typeof state !== "object" || state === null) return { raw: state };
  const ownership = (state as Record<string, unknown>).ownership;
  if (typeof ownership !== "object" || ownership === null) return { raw: state };
  const record = ownership as Record<string, unknown>;
  return {
    ownerInstallId: typeof record.installId === "string" ? record.installId : undefined,
    consentGeneration: typeof record.consentGeneration === "number" ? record.consentGeneration : undefined,
    raw: state,
  };
}

export function evaluateOwnership(
  before: OwnershipObservation,
  after: OwnershipObservation,
): { ok: boolean; detail: string } {
  if (before.ownerInstallId !== undefined) {
    return { ok: false, detail: "the staged npm runtime already carried an owner; the takeover precondition is an unowned runtime" };
  }
  if (!after.ownerInstallId) {
    return { ok: false, detail: "the desktop install id is not recorded as owner in service-state.json" };
  }
  const beforeGeneration = before.consentGeneration ?? 0;
  if (after.consentGeneration === undefined) {
    return { ok: false, detail: "no consent generation is recorded in service-state.json" };
  }
  if (after.consentGeneration !== beforeGeneration + 1) {
    return {
      ok: false,
      detail: `consent generation moved from ${beforeGeneration} to ${after.consentGeneration}; the contract allows exactly one increment`,
    };
  }
  return { ok: true, detail: `owner ${after.ownerInstallId} recorded with consent generation ${after.consentGeneration}` };
}

/**
 * Parses a pid listing. Empty output is no pids — never pid 0, which on POSIX means
 * the caller's own process group and must never be signalled from here.
 */
export function parsePidList(stdout: string): number[] {
  return stdout
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.length > 0)
    .map(Number)
    .filter(value => Number.isSafeInteger(value) && value > 0);
}

export function describeGatePhases(options: GateOptions): string[] {
  const phases = [
    "preflight-isolation",
    "runner-readiness",
    "stage-npm-runtime",
    "install-artifact",
    "launch-and-take-over",
    "runtime-identity",
    "close-gesture",
    "quit-gesture",
    "relaunch-consent",
    "tray-quit-drains",
  ];
  if (options.platform === "linux") phases.push("update-verify");
  phases.push("cleanup");
  return phases;
}

export function summarizeReport(report: GateReport): string {
  const lines = report.phases.map(
    phase => `${phase.status === "pass" ? "PASS" : "FAIL"}  ${phase.phase}${phase.detail ? ` — ${phase.detail}` : ""}`,
  );
  return [`installed-artifact gate: ${report.ok ? "PASS" : "FAIL"} (${report.platform}/${report.format} v${report.toVersion})`, ...lines].join("\n");
}

interface Healthz {
  status: string;
  version?: string;
  pid?: number;
  role?: string;
}

const NON_DEFAULT_PORT = 10431;
const ELEVATION_POLL_MS = 250;

export interface MockProvider {
  port: number;
  /** Resolves when the first chat completion actually reached the mock. */
  reached: Promise<void>;
  /** Lets the held request finish. */
  release: () => void;
  stop: () => void;
}

/** The openai-chat compatible mock the drain phase holds an in-flight request against. */
export function startMockProvider(): MockProvider {
  let finish: () => void = () => {};
  let markReached: () => void = () => {};
  const held = new Promise<void>(resolve => { finish = resolve; });
  const reached = new Promise<void>(resolve => { markReached = resolve; });
  const server = Bun.serve({
    port: 0,
    fetch: async request => {
      if (new URL(request.url).pathname.endsWith("/chat/completions")) {
        markReached();
        await held;
        return Response.json({
          id: "gate-drain",
          object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", content: "drained" }, finish_reason: "stop" }],
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  return { port: server.port, reached, release: finish, stop: () => server.stop(true) };
}

export function defaultGateDeps(): GateDeps {
  const spawnProcess = (binary: string, env: Record<string, string | undefined>, outPath?: string, errPath?: string): SpawnedProcess => {
    const invocation = commandInvocation(binary, []);
    const child = Bun.spawn({
      cmd: [invocation.file, ...invocation.args],
      env,
      // Bun.spawn accepts a BunFile directly; a FileSink is not a valid stdio target.
      stdout: outPath ? Bun.file(outPath) : "ignore",
      stderr: errPath ? Bun.file(errPath) : "ignore",
      stdin: "ignore",
      ...invocation.options,
    });
    return { pid: child.pid, kill: () => child.kill(), exited: child.exited };
  };
  return {
    run: async (spec, env) => {
      const invocation = commandInvocation(spec.file, spec.args);
      const proc = Bun.spawn({
        cmd: [invocation.file, ...invocation.args],
        stdout: "pipe",
        stderr: "pipe",
        env: env ?? { ...process.env },
        ...invocation.options,
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { ok: exitCode === 0, exitCode, stdout, stderr };
    },
    pidAlive: pid => {
      if (typeof pid !== "number") return false;
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    },
    killProcess: pid => process.kill(pid),
    fileExists: path => existsSync(path),
    readJsonFile: path => {
      try {
        return JSON.parse(readFileSync(path, "utf8"));
      } catch {
        return undefined;
      }
    },
    writeTextFile: (path, content) => writeFileSync(path, content),
    makeDir: path => mkdirSync(path, { recursive: true }),
    fetchJson: async (url, init) => {
      const response = await fetch(url, {
        method: init?.method,
        headers: init?.headers,
        body: init?.body,
        signal: AbortSignal.timeout(init?.timeoutMs ?? 4000),
      });
      let body: unknown = undefined;
      try {
        body = await response.json();
      } catch {
        body = undefined;
      }
      return { ok: response.ok, status: response.status, body };
    },
    spawnLogged: (binary, logPath, errPath, env) => spawnProcess(binary, env, logPath, errPath),
    serveMockProvider: () => startMockProvider(),
    digestFile: path => (existsSync(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : null),
    homeDir: () => homedir(),
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
    readTextFile: path => readFileSync(path, "utf8"),
  };
}

interface GateContext {
  options: GateOptions;
  deps: GateDeps;
  adapter: PlatformAdapter;
  workDir: string;
  home: string;
  codexHome: string;
  npmPrefix: string;
  port: number;
  launcher: string;
  report: GateReport;
  spawned: SpawnedProcess[];
  acquired: { service: boolean; artifact: boolean };
  stopVerification: boolean;
  npmPid?: number;
  appPid?: number;
  appBinary?: string;
  packageName?: string;
  takeoverOwnerId?: string;
  takeoverGeneration?: number;
  takeoverRuntimePid?: number;
  installScope?: string;
  mock?: MockProvider;
  isolatedEnv(): Record<string, string | undefined>;
  run(spec: CommandSpec): Promise<ProcessEvidence>;
  record(phase: string, ok: boolean, detail: string, evidence?: Record<string, unknown>): void;
  listPids(spec: CommandSpec): Promise<number[]>;
  healthz(): Promise<Healthz | null>;
  waitFor(predicate: () => Promise<boolean>, timeoutMs: number, everyMs?: number): Promise<boolean>;
  runHook(name: string | undefined, fallback: () => CommandSpec | null): Promise<{ ok: boolean; via: string }>;
  windowVisible(): Promise<boolean>;
}

function createGateContext(options: GateOptions, deps: GateDeps): GateContext {
  const workDir = options.workDir;
  const home = join(workDir, "preserved-home");
  const codexHome = join(workDir, "codex-home");
  const npmPrefix = join(workDir, "npm-prefix");
  const port = NON_DEFAULT_PORT;
  const report: GateReport = {
    platform: options.platform,
    format: options.format,
    toVersion: options.toVersion,
    startedAt: new Date().toISOString(),
    phases: [],
  };
  const isolatedEnv = (): Record<string, string | undefined> => ({
    ...process.env,
    OPENCODEX_HOME: home,
    CODEX_HOME: codexHome,
  });
  const run = (spec: CommandSpec): Promise<ProcessEvidence> => deps.run(spec, isolatedEnv());
  const adapterFactory =
    options.platform === "macos" ? macosAdapter
    : options.platform === "windows" ? windowsAdapter
    : linuxAdapter;
  const adapter = adapterFactory({
    run,
    mkdir: path => deps.makeDir(path),
    fileExists: path => deps.fileExists(path),
    homeDir: () => deps.homeDir(),
  });
  const resolveHook = (name?: string): string | undefined =>
    name && options.hooksDir ? join(options.hooksDir, name) : undefined;

  const ctx: GateContext = {
    options,
    deps,
    adapter,
    workDir,
    home,
    codexHome,
    npmPrefix,
    port,
    launcher: adapter.npmLauncher(npmPrefix),
    report,
    spawned: [],
    acquired: { service: false, artifact: false },
    stopVerification: false,
    isolatedEnv,
    run,
    record(phase, ok, detail, evidence = {}) {
      report.phases.push({ phase, status: ok ? "pass" : "fail", detail, evidence });
      if (!ok) ctx.stopVerification = true;
    },
    async listPids(spec) {
      const result = await run(spec);
      return result.ok ? parsePidList(result.stdout) : [];
    },
    async healthz() {
      try {
        const response = await deps.fetchJson(`http://127.0.0.1:${port}/healthz`, { timeoutMs: 4000 });
        if (!response.ok) return null;
        const body = response.body as Record<string, unknown>;
        if (body?.status !== "ok") return null;
        return {
          status: "ok",
          version: typeof body.version === "string" ? body.version : undefined,
          pid: typeof body.pid === "number" ? body.pid : undefined,
          role: typeof body.role === "string" ? body.role : undefined,
        };
      } catch {
        return null;
      }
    },
    async waitFor(predicate, timeoutMs, everyMs = 500) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await predicate()) return true;
        await deps.sleep(everyMs);
      }
      return await predicate();
    },
    async runHook(name, fallback) {
      const hook = resolveHook(name);
      if (hook) {
        if (!deps.fileExists(hook)) return { ok: false, via: `missing hook ${hook}` };
        return { ok: (await run({ file: hook, args: [] })).ok, via: hook };
      }
      const spec = fallback();
      if (!spec) return { ok: false, via: "no hook and no platform default" };
      return { ok: (await run(spec)).ok, via: spec.file };
    },
    async windowVisible() {
      const probe = await run(adapter.windowVisible());
      const firstLine = probe.stdout.trim().split(/\r?\n/)[0] ?? "";
      return probe.ok && (firstLine === "" || Number(firstLine) > 0);
    },
  };
  return ctx;
}

async function runPreflightAndReadiness(ctx: GateContext): Promise<void> {
  // Refuse to touch any machine with existing opencodex state before creating directories or mutating.
  const { options, deps, adapter } = ctx;
  const registration = await adapter.registrationState();
  const defaultState = join(deps.homeDir(), ".opencodex", "service-state.json");
  const defaultStatePresent = deps.fileExists(defaultState);
  const runningApp = await ctx.listPids(adapter.appNameProbe());
  let dormantInstall = false;
  if (options.format === "deb") {
    const nameProbe = await ctx.run({ file: "dpkg-deb", args: ["-f", options.artifact, "Package"] });
    if (nameProbe.ok && nameProbe.stdout.trim()) {
      const installed = adapter.existingInstallation("deb", nameProbe.stdout.trim());
      dormantInstall = installed !== null && (await ctx.run(installed)).ok;
    }
  } else {
    const installed = adapter.existingInstallation(options.format);
    dormantInstall = installed !== null && (await ctx.run(installed)).ok;
  }
  const isolated = registration === "absent" && !defaultStatePresent && runningApp.length === 0 && !dormantInstall;
  ctx.record(
    "preflight-isolation",
    isolated,
    isolated
      ? "no existing registration, default-home state or running app"
      : "this runner already carries opencodex state; the gate would overwrite or remove it — refusing to run",
    { registration, defaultStatePresent, runningApp, dormantInstall },
  );
  if (ctx.stopVerification) return;

  deps.makeDir(ctx.home);
  deps.makeDir(ctx.codexHome);
  const dependencies = [...adapter.dependencies(), "npm"];
  const missing: string[] = [];
  for (const dependency of dependencies) {
    const probe = process.platform === "win32"
      ? await ctx.run({ file: "where.exe", args: [dependency] })
      : await ctx.run({ file: "sh", args: ["-c", `command -v ${dependency}`] });
    if (!probe.ok) missing.push(dependency);
  }
  ctx.record(
    "runner-readiness",
    missing.length === 0,
    missing.length === 0 ? `${dependencies.length} external commands resolve` : `missing: ${missing.join(", ")}`,
    { missing },
  );
}

async function runStageNpmRuntime(ctx: GateContext): Promise<void> {
  if (ctx.stopVerification) return;
  const { options, deps, adapter } = ctx;
  const staging: Record<string, unknown> = {};
  const ownPackageName = readOwnPackageName(deps.readTextFile(join(import.meta.dir, "..", "..", "package.json")));
  if (!ownPackageName) {
    ctx.record("stage-npm-runtime", false, "could not read this repository's npm package name", staging);
    return;
  }
  const spec = npmPackageSpec(ownPackageName, options.fromVersion ?? options.toVersion);
  staging.npmPackage = spec;
  const install = await ctx.run({ file: "npm", args: ["install", "--prefix", ctx.npmPrefix, spec] });
  staging.npmInstallExit = install.exitCode;
  ctx.mock = deps.serveMockProvider();
  deps.writeTextFile(
    join(ctx.home, "config.json"),
    JSON.stringify(
      {
        port: ctx.port,
        defaultProvider: "gate-mock",
        providers: {
          "gate-mock": {
            adapter: "openai-chat",
            baseUrl: `http://127.0.0.1:${ctx.mock.port}/v1`,
            apiKey: "gate-mock-key",
          },
        },
      },
      null,
      2,
    ) + "\n",
  );
  let ok = install.ok;
  if (ok) {
    const registered = await ctx.run(adapter.serviceInstall(ctx.launcher));
    staging.serviceInstallExit = registered.exitCode;
    ok = registered.ok;
    ctx.acquired.service = (await adapter.registrationState()) === "present";
  }
  if (ok) ok = await ctx.waitFor(() => ctx.healthz().then(Boolean), 60_000);
  const before = await ctx.healthz();
  ctx.npmPid = before?.pid;
  const present = (await adapter.registrationState()) === "present";
  staging.npmRuntime = before;
  staging.registrationPresent = present;
  ok = ok && present && typeof ctx.npmPid === "number";
  ctx.record(
    "stage-npm-runtime",
    ok,
    ok ? `managed npm runtime pid ${ctx.npmPid} on port ${ctx.port}; registration present` : "staging failed; see evidence",
    staging,
  );
}

async function runInstallArtifact(ctx: GateContext): Promise<void> {
  if (ctx.stopVerification) return;
  try {
    const installResult = await ctx.adapter.installArtifact(ctx.options.artifact, ctx.workDir, ctx.options.format);
    ctx.appBinary = installResult.appBinary;
    ctx.packageName = installResult.packageName;
    ctx.installScope = installResult.scope;
    ctx.acquired.artifact = true;
    ctx.record("install-artifact", Boolean(ctx.appBinary), `installed ${basename(ctx.options.artifact)} -> ${ctx.appBinary}`, installResult.evidence);
  } catch (error) {
    ctx.acquired.artifact = true;
    ctx.record("install-artifact", false, String(error));
  }
}

async function runTakeoverAndIdentity(ctx: GateContext, ownershipBefore: OwnershipObservation): Promise<void> {
  const { options, deps, adapter } = ctx;
  if (!ctx.stopVerification && ctx.appBinary) {
    const launched = deps.spawnLogged(ctx.appBinary, join(ctx.workDir, "app.log"), join(ctx.workDir, "app.err.log"), ctx.isolatedEnv());
    ctx.spawned.push(launched);
    ctx.appPid = launched.pid;
    if (options.consentHook) await ctx.runHook(options.consentHook, () => null);
    const taken = await ctx.waitFor(async () => {
      const now = await ctx.healthz();
      return now !== null && typeof now.pid === "number" && now.pid !== ctx.npmPid;
    }, options.takeoverTimeoutMs);
    const after = await ctx.healthz();
    const npmDrained = !deps.pidAlive(ctx.npmPid);
    const registration = (await adapter.registrationState()) === "present";
    const ownershipAfter = observeOwnership(deps.readJsonFile(join(ctx.home, "service-state.json")));
    const ownership = evaluateOwnership(ownershipBefore, ownershipAfter);
    if (ownership.ok) {
      ctx.takeoverOwnerId = ownershipAfter.ownerInstallId;
      ctx.takeoverGeneration = ownershipAfter.consentGeneration;
      ctx.takeoverRuntimePid = after?.pid;
    }
    const ok = taken && npmDrained && registration && ownership.ok;
    ctx.record("launch-and-take-over", ok, [ownership.detail, `npm pid drained: ${npmDrained}`, `registration present: ${registration}`].join("; "), {
      before: ownershipBefore.raw,
      after: ownershipAfter.raw,
      healthzAfter: after,
    });
  }

  if (ctx.stopVerification) return;
  const now = await ctx.healthz();
  const children = ctx.appPid !== undefined ? await ctx.listPids(adapter.childPids(ctx.appPid)) : [];
  const portRecord = deps.readJsonFile(join(ctx.home, "runtime-port.json")) as { port?: number; pid?: number } | undefined;
  const ok =
    now?.pid !== undefined &&
    children.includes(now.pid) &&
    portRecord?.port === ctx.port &&
    portRecord?.pid === now.pid &&
    now.version === options.toVersion;
  ctx.record(
    "runtime-identity",
    ok,
    ok
      ? `healthz pid ${now?.pid} v${now?.version} is a child of app pid ${ctx.appPid} on preserved port ${ctx.port}`
      : "the answering runtime is not the bundled sidecar of the launched app on the preserved home",
    { healthz: now, appPid: ctx.appPid, sidecarCandidates: children, runtimePortRecord: portRecord },
  );
}

async function runWindowGesture(ctx: GateContext, phase: string, spec: CommandSpec): Promise<void> {
  if (ctx.stopVerification) return;
  const before = await ctx.healthz();
  const gestureResult = await ctx.run(spec);
  const windowHidden = await ctx.waitFor(async () => !(await ctx.windowVisible()), 10_000);
  const after = await ctx.healthz();
  const runtimeAlive = before?.pid !== undefined && before.pid === after?.pid;
  const appAlive = ctx.deps.pidAlive(ctx.appPid);
  const reopen = await ctx.runHook(ctx.options.trayClickHook, () => ctx.adapter.trayClick());
  const visible = await ctx.waitFor(() => ctx.windowVisible(), 15_000);
  const ok = gestureResult.ok && windowHidden && runtimeAlive && appAlive && reopen.ok && visible;
  ctx.record(
    phase,
    ok,
    `gesture exit ${gestureResult.exitCode}; window hidden: ${windowHidden}; runtime pid ${after?.pid} alive: ${runtimeAlive}; app pid ${ctx.appPid} alive: ${appAlive}; window reopened via ${reopen.via}: ${visible}`,
    { before, after },
  );
}

async function runRelaunchConsent(ctx: GateContext): Promise<void> {
  if (ctx.stopVerification || !ctx.appBinary) return;
  const { options, deps, adapter } = ctx;
  const quit = await ctx.runHook(options.trayQuitHook, () => adapter.trayQuit());
  const previousAppPid = ctx.appPid;
  const ended = await ctx.waitFor(async () =>
    !deps.pidAlive(previousAppPid)
    && !deps.pidAlive(ctx.takeoverRuntimePid)
    && (ctx.installScope === undefined || (await ctx.listPids(adapter.appProcessProbe(ctx.installScope))).length === 0),
  30_000);
  let ownershipRestored = false;
  let relaunchHealth: Healthz | null = null;
  if (ended) {
    const relaunched = deps.spawnLogged(ctx.appBinary, join(ctx.workDir, "relaunch.log"), join(ctx.workDir, "relaunch.err.log"), ctx.isolatedEnv());
    ctx.spawned.push(relaunched);
    ctx.appPid = relaunched.pid;
    const up = await ctx.waitFor(() => ctx.healthz().then(Boolean), 60_000);
    relaunchHealth = await ctx.healthz();
    const ownership = observeOwnership(deps.readJsonFile(join(ctx.home, "service-state.json")));
    ownershipRestored = up
      && ownership.ownerInstallId !== undefined
      && ownership.ownerInstallId === ctx.takeoverOwnerId
      && ownership.consentGeneration !== undefined
      && ownership.consentGeneration === ctx.takeoverGeneration;
  }
  const ok = quit.ok && ended && ownershipRestored;
  ctx.record(
    "relaunch-consent",
    ok,
    ok
      ? `full quit and cold relaunch restored owner ${ctx.takeoverOwnerId} without re-asking consent`
      : "ownership was not restored after a cold relaunch, or consent was asked again",
    { quitVia: quit.via, ended, ownerAfterRelaunch: relaunchHealth, takeoverOwnerId: ctx.takeoverOwnerId },
  );
}

async function runTrayQuitDrain(ctx: GateContext): Promise<void> {
  if (ctx.stopVerification) return;
  const before = await ctx.healthz();
  const request = ctx.deps.fetchJson(`http://127.0.0.1:${ctx.port}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer gate-mock-key" },
    body: JSON.stringify({ model: "gate-mock/gate-model", messages: [{ role: "user", content: "hold" }] }),
    timeoutMs: 90_000,
  }).then(response => response.status);
  const inFlight = await Promise.race([
    ctx.mock!.reached.then(() => true),
    ctx.deps.sleep(15_000).then(() => false),
  ]);
  const quit = await ctx.runHook(ctx.options.trayQuitHook, () => ctx.adapter.trayQuit());
  await ctx.deps.sleep(2000);
  ctx.mock?.release();
  let requestStatus: number | null = null;
  try {
    requestStatus = await request;
  } catch {
    requestStatus = null;
  }
  const drained = requestStatus === 200;
  const bothEnded = await ctx.waitFor(
    async () => !ctx.deps.pidAlive(before?.pid) && (ctx.installScope === undefined || (await ctx.listPids(ctx.adapter.appProcessProbe(ctx.installScope))).length === 0),
    30_000,
  );
  const ok = inFlight && quit.ok && drained && bothEnded;
  ctx.record(
    "tray-quit-drains",
    ok,
    `request in flight at Quit: ${inFlight}; tray Quit driven via ${quit.via}; request finished with ${requestStatus}; both pids ended: ${bothEnded}`,
    { runtimePid: before?.pid, requestStatus },
  );
}

interface UpdateCheckResult {
  oldHealthy: boolean;
  check: { ok: boolean; via: string };
  install: { ok: boolean; via: string };
  installStart: number;
  elevationDuringCheck: number[];
  sightingsAfter(timestamp: number): number[];
}

async function verifyAppImageUpdate(
  ctx: GateContext,
  olderBinary: string,
  preDigest: string | null,
  targetDigest: string | null,
  state: UpdateCheckResult,
): Promise<void> {
  await ctx.waitFor(async () => ctx.deps.digestFile(olderBinary) === targetDigest, 120_000);
  const postDigest = ctx.deps.digestFile(olderBinary);
  const anyElevation = state.sightingsAfter(0);
  const ok = state.oldHealthy && state.check.ok && state.install.ok
    && state.elevationDuringCheck.length === 0 && anyElevation.length === 0
    && preDigest !== null && targetDigest !== null && preDigest !== targetDigest
    && postDigest !== null && postDigest === targetDigest;
  ctx.record(
    "update-verify",
    ok,
    `AppImage updated in place to the exact target artifact (digest match: ${postDigest === targetDigest}); no elevation anywhere (${anyElevation.length} sighted); path kept`,
    { preDigest, postDigest, targetDigest, elevation: anyElevation },
  );
}

async function verifyDebUpdate(ctx: GateContext, preVersionText: string, state: UpdateCheckResult): Promise<void> {
  const { options, deps, adapter } = ctx;
  // Cancel path: dismiss sighted elevation pids, confirm no fallback retry, verify version unchanged.
  const prompted = await ctx.waitFor(async () => state.sightingsAfter(state.installStart).length > 0, 90_000);
  const elevation = state.sightingsAfter(state.installStart);
  const cancel = adapter.cancelElevation(elevation);
  let cancelOk = elevation.length === 0;
  if (cancel && elevation.length > 0) {
    cancelOk = (await ctx.run(cancel)).ok;
    cancelOk &&= await ctx.waitFor(async () => elevation.every(pid => !deps.pidAlive(pid)), 10_000);
  }
  const cancelDoneAt = Date.now();
  await deps.sleep(10_000);
  const retriedElevation = state.sightingsAfter(cancelDoneAt);
  const settledVersion = adapter.installedVersion(options.format, ctx.packageName);
  const settledVersionOutput = settledVersion ? await ctx.run(settledVersion) : null;
  const settledVersionText = settledVersionOutput?.ok ? settledVersionOutput.stdout.trim() : "";
  const cancelPreserved = preVersionText !== "" && preVersionText === options.fromVersion && settledVersionText === preVersionText;
  const cancelOkAll = state.oldHealthy && state.check.ok && state.install.ok
    && state.elevationDuringCheck.length === 0 && prompted
    && cancelOk && retriedElevation.length === 0 && cancelPreserved;

  let acceptOk = false;
  let acceptEvidence: Record<string, unknown> = { skipped: "no --elevate-accept-hook" };
  if (options.elevateAcceptHook && cancelOkAll) {
    const acceptStart = Date.now();
    const installAgain = await ctx.runHook(options.trayInstallHook, () => adapter.trayInstall());
    const promptedAgain = await ctx.waitFor(async () => state.sightingsAfter(acceptStart).length > 0, 90_000);
    let hookOk = false;
    if (promptedAgain) {
      hookOk = (await ctx.runHook(options.elevateAcceptHook, () => null)).ok;
    }
    const accepted = await ctx.waitFor(async () => {
      const probe = adapter.installedVersion(options.format, ctx.packageName);
      if (!probe) return false;
      const result = await ctx.run(probe);
      return result.ok && result.stdout.trim() === options.toVersion;
    }, 120_000);
    acceptOk = installAgain.ok && promptedAgain && hookOk && accepted;
    acceptEvidence = { installAgain: installAgain.ok, promptedAgain, hookOk, accepted };
  } else if (options.elevateAcceptHook) {
    acceptEvidence = { skipped: "cancel path failed; accept not attempted" };
  }
  const ok = cancelOkAll && acceptOk;
  ctx.record(
    "update-verify",
    ok,
    `deb cancel path preserved ${settledVersionText} with no elevation retry (${retriedElevation.length}); accept path reached ${options.toVersion}: ${acceptOk}`,
    { preVersion: preVersionText, postCancelVersion: settledVersionText, cancelOk, prompted, retriedElevation, accept: acceptEvidence },
  );
}

async function runLinuxUpdateVerify(ctx: GateContext): Promise<void> {
  const { options, deps, adapter } = ctx;
  if (ctx.stopVerification || options.platform !== "linux" || !options.olderArtifact || !options.fromVersion) return;

  for (const spec of adapter.uninstall(options.artifact, ctx.workDir, options.format, ctx.packageName)) {
    await ctx.run(spec);
  }
  const older = await adapter.installArtifact(options.olderArtifact, ctx.workDir, options.format);
  ctx.packageName = older.packageName;
  ctx.installScope = older.scope;
  const oldApp = deps.spawnLogged(older.appBinary, join(ctx.workDir, "older-app.log"), join(ctx.workDir, "older-app.err.log"), ctx.isolatedEnv());
  ctx.spawned.push(oldApp);
  ctx.appPid = oldApp.pid;
  const oldHealthy = await ctx.waitFor(() => ctx.healthz().then(Boolean), 60_000);
  const preVersion = adapter.installedVersion(options.format, ctx.packageName);
  const preVersionOutput = preVersion ? await ctx.run(preVersion) : null;
  const preVersionText = preVersionOutput?.ok ? preVersionOutput.stdout.trim() : "";
  const preDigest = options.format === "appimage" ? deps.digestFile(older.appBinary) : null;
  const targetDigest = options.format === "appimage" ? deps.digestFile(options.artifact) : null;

  const sightings: Array<{ pid: number; at: number }> = [];
  const elevationProbe = adapter.elevationProbe();
  let monitoring = true;
  const monitorTask = (async () => {
    while (monitoring && elevationProbe) {
      for (const pid of await ctx.listPids(elevationProbe)) sightings.push({ pid, at: Date.now() });
      await deps.sleep(ELEVATION_POLL_MS);
    }
  })();
  const sightingsAfter = (timestamp: number): number[] =>
    [...new Set(sightings.filter(sighting => sighting.at >= timestamp).map(sighting => sighting.pid))];

  try {
    let check = { ok: false, via: "skipped: old app never became healthy" };
    let install = { ok: false, via: "skipped: old app never became healthy" };
    let installStart = Number.POSITIVE_INFINITY;
    if (oldHealthy) {
      check = await ctx.runHook(options.trayCheckHook, () => adapter.trayCheck());
      installStart = Date.now();
      install = await ctx.runHook(options.trayInstallHook, () => adapter.trayInstall());
    }
    const elevationDuringCheck = [...new Set(
      sightings.filter(sighting => sighting.at < installStart).map(sighting => sighting.pid),
    )];
    const state: UpdateCheckResult = { oldHealthy, check, install, installStart, elevationDuringCheck, sightingsAfter };
    if (options.format === "appimage") {
      await verifyAppImageUpdate(ctx, older.appBinary, preDigest, targetDigest, state);
    } else {
      await verifyDebUpdate(ctx, preVersionText, state);
    }
  } finally {
    monitoring = false;
    await monitorTask;
  }
}

async function runGateCleanup(ctx: GateContext): Promise<void> {
  // Roll back only resources acquired by this invocation; a preflight refusal touches nothing.
  const { options, deps, adapter, report } = ctx;
  const cleanupEvidence: Record<string, unknown> = {};
  let cleanupOk = true;
  const fail = (key: string, error: unknown) => {
    cleanupOk = false;
    cleanupEvidence[key] = String(error);
  };
  for (const child of ctx.spawned) {
    try { child.kill(); } catch (error) { fail(`spawned-${child.pid}`, error); }
  }
  if (ctx.appPid !== undefined && ctx.installScope !== undefined) {
    for (const pid of await ctx.listPids(adapter.appProcessProbe(ctx.installScope))) {
      try { deps.killProcess(pid); } catch (error) { fail(`app-${pid}`, error); }
    }
  }
  if (deps.pidAlive(ctx.npmPid)) {
    try { deps.killProcess(ctx.npmPid!); } catch (error) { fail("npm-runtime", error); }
  }
  if (ctx.acquired.service) {
    try {
      const result = await ctx.run(adapter.serviceUninstall(ctx.launcher));
      if (!result.ok) fail("service-uninstall", result.stderr.trim() || `exit ${result.exitCode}`);
    } catch (error) { fail("service-uninstall", error); }
  }
  if (ctx.acquired.artifact) {
    for (const spec of adapter.uninstall(options.artifact, ctx.workDir, options.format, ctx.packageName)) {
      try {
        const result = await ctx.run(spec);
        if (!result.ok) fail(`uninstall:${spec.args[1] ?? spec.file}`, result.stderr.trim() || `exit ${result.exitCode}`);
      } catch (error) { fail("uninstall", error); }
    }
  }
  ctx.mock?.stop();
  ctx.record("cleanup", cleanupOk, cleanupOk ? "everything the gate installed was rolled back" : "a rollback step failed; see evidence", cleanupEvidence);
  report.finishedAt = new Date().toISOString();
  const expectedPhases = describeGatePhases(options);
  const covered = expectedPhases.every(name => report.phases.some(phase => phase.phase === name));
  report.ok = report.phases.every(phase => phase.status === "pass") && covered;
  deps.writeTextFile(options.reportPath, `${JSON.stringify(report, null, 2)}\n`);
}

export async function runGate(options: GateOptions, deps: GateDeps = defaultGateDeps()): Promise<GateReport> {
  const ctx = createGateContext(options, deps);
  try {
    await runPreflightAndReadiness(ctx);
    await runStageNpmRuntime(ctx);
    const ownershipBefore = observeOwnership(deps.readJsonFile(join(ctx.home, "service-state.json")));
    await runInstallArtifact(ctx);
    await runTakeoverAndIdentity(ctx, ownershipBefore);
    await runWindowGesture(ctx, "close-gesture", ctx.adapter.closeGesture());
    await runWindowGesture(ctx, "quit-gesture", ctx.adapter.quitGesture());
    await runRelaunchConsent(ctx);
    await runTrayQuitDrain(ctx);
    await runLinuxUpdateVerify(ctx);
  } catch (error) {
    ctx.record("fatal-error", false, String(error));
  } finally {
    await runGateCleanup(ctx);
  }
  return ctx.report;
}

if (import.meta.main) {
  const parsed = parseGateArguments(Bun.argv.slice(2));
  if (!parsed.options || parsed.error) {
    console.error(parsed.error ?? "invalid arguments");
    console.error(
      "usage: installed-gate.ts --platform <macos|windows|linux> --format <dmg|msi|deb|appimage> --artifact <path>" +
        " --older-artifact <path> --work-dir <dir> --to-version <version> --from-version <version> --report <path>" +
        " [--hooks-dir <dir>] [--consent-hook <name>] [--tray-click-hook <name>] [--tray-quit-hook <name>]" +
        " [--tray-check-hook <name>] [--tray-install-hook <name>] [--elevate-accept-hook <name>] [--takeover-timeout <seconds>]",
    );
    process.exit(2);
  }
  const report = await runGate(parsed.options);
  console.log(summarizeReport(report));
  process.exit(report.ok ? 0 : 1);
}
