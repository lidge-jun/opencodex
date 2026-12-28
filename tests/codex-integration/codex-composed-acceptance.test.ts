/**
 * Workstation-safe composed acceptance for the native-integration toggles.
 *
 * These tests deliberately execute `src/cli/index.ts` in child Bun processes
 * and use a real server.  Calling a route handler or an injector in this
 * process would miss exactly the configuration, runtime-record, and lock
 * boundaries this suite is intended to cover.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  copyFileSync,
  rmSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { createHash } from "node:crypto";
import { Database } from "bun:sqlite";

import { watchdogMs } from "../helpers/ci-watchdog";

/**
 * How long a real `ocx start` child may take to publish runtime-port.json on CI.
 *
 * The repository CI floor is 45s on Windows, and that is not a margin here, it is the answer.
 * Dispatch 35124906412 measured this file's own passing cases on one shard at 5.0s, 7.4s, 8.1s,
 * 10.7s, 14.8s and 38.8s. The largest healthy startup consumed 86% of the budget meant to bound
 * a hang, and B-reduced then spent the whole 45s with `child exit=null`, no pid record, no
 * runtime record and not one byte on either stream — a child still starting, which is exactly
 * what the diagnostics were added to distinguish from a wedged one.
 *
* 120s is roughly three times the slowest healthy start observed, so a hang is still bounded and
* still reported with the diagnostics rather than by Bun's blunt per-test kill. The per-test
 * budget already in place, CASE_TIMEOUT_MS at 150s on CI, still exceeds it, so the watchdog keeps
 * reporting first and the diagnostics survive. That 150s ceiling was never the constraint here;
 * this 45s floor was.
 *
 * Local runs keep the short watchdog: this is a property of the loaded six-shard Windows leg,
 * not of the code, and waiting two minutes for a hang on a developer machine helps nobody.
 */
const CHILD_START_WATCHDOG_MS = process.env.CI === "true" ? 120_000 : watchdogMs(10_000);
import { removeTreeWithRetry } from "../helpers/remove-tree";

/**
 * Per-case budget. A case can start a server twice and stop it, so it must exceed the sum of
 * the watchdogs inside it or the case dies before the watchdog it was meant to bound can
 * report anything useful. On CI those watchdogs take the 30s floor, so this scales with them.
 */
const CASE_TIMEOUT_MS = process.env.CI === "true" ? 150_000 : 45_000;

import {
  canonicalizeCodexHome,
} from "../../src/codex/codex-write-lock";
import {
  resolveCodexCatalogSerializationDatabasePath,
  resolveCodexCoordinatorDatabasePath,
  resolveEffectiveUserIdentity,
} from "../../src/codex/user-identity";
import { claimOwnedServiceHome, withOwnedServiceHomePreload } from "../helpers/owned-service-home";
import { HISTORY_BUSY_TIMEOUT_ENV } from "../helpers/history-busy-timeout-preload";
import { INTERNAL_DEADLINE_MS, SERVER_BUDGET_MS } from "../helpers/test-budget";
import { repoRoot as resolveRepoRoot } from "../helpers/repo-root";

/**
 * Bound for a request the fixture deliberately HOLDS open: the provider's /models response
 * blocks until the test calls release(), so this request's ceiling is "a gather held
 * across one overlapping mutation", not a single round-trip. On run 33930757649 the plain
 * SERVER_BUDGET_MS abort fired at 30 s while the case sat at 57.7 s total and its siblings
 * passed at 47.9 s and 57.8 s — the case was inside its band, the per-request bound was
 * not. Named rather than multiplied so the next reader sees WHAT is being bounded.
 */
const HELD_REQUEST_BUDGET_MS = SERVER_BUDGET_MS + INTERNAL_DEADLINE_MS;

const repoRoot = resolveRepoRoot();
const cliPath = resolve(repoRoot, "src/cli/index.ts");
/** Preload that shortens only a spawned child's SQLite busy wait; see the helper's header. */
const historyBusyTimeoutPreload = resolve(repoRoot, "tests/helpers/history-busy-timeout-preload.ts");
const lockChildPath = resolve(repoRoot, "tests/helpers/codex-write-lock-child.ts");
const roots: Fixture[] = [];

type CliResult = { exitCode: number; stdout: string; stderr: string };
/** Names what a CLI child printed, for the message of an exit code assertion. */
const cliOutput = (result: CliResult) => `stderr: ${result.stderr}\nstdout: ${result.stdout}`;
type RuntimeRecord = { pid: number; port: number; hostname?: string };
type StartedServer = {
  process: ReturnType<typeof Bun.spawn>;
  runtime: RuntimeRecord;
  /** Captured during start(): the child's streams can only be read once. */
  stdout: Promise<string>;
  stderr: Promise<string>;
  stdoutSnapshot: () => string;
};

type CapturedChildStream = {
  completed: Promise<string>;
  snapshot: () => string;
  closed: () => boolean;
};

/** Drain a child pipe while retaining the bytes already emitted before EOF. */
function captureChildStream(stream: ReadableStream<Uint8Array>): CapturedChildStream {
  let text = "";
  let closed = false;
  const completed = (async () => {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        text += decoder.decode(chunk.value, { stream: true });
      }
      text += decoder.decode();
      return text;
    } finally {
      closed = true;
      reader.releaseLock();
    }
  })();
  return { completed, snapshot: () => text, closed: () => closed };
}

/** A byte manifest: paths plus bytes, not mtimes or parsed JSON. */
function manifest(root: string): Record<string, string> {
  const entries: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const stat = lstatSync(path);
      const key = relative(root, path);
      if (stat.isDirectory()) walk(path);
      else if (stat.isFile()) entries[key] = readFileSync(path).toString("base64");
      else entries[key] = `non-file:${stat.mode}`;
    }
  };
  walk(root);
  return entries;
}

/** The catalog/cache artifacts an explicit side-profile sync may legitimately write while OFF. */
function manifestWithoutCatalogArtifacts(entries: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(entries).filter(([key]) => !key.includes("opencodex-catalog") && key !== "models_cache.json"),
  );
}

async function waitFor<T>(
  read: () => T | null | Promise<T | null>,
  label: string,
  // These wait on a REAL `ocx start` child: spawn a Bun runtime, load the CLI, read config,
  // bind a port, then publish runtime-port.json. On the Windows shards that exceeded 10s
  // while the child was still alive and still working — `child exit=null` with both streams
  // open, which is a slow start, not a crash. The watchdog exists to bound a hung test, not
  // to assert startup latency, so it takes the repository's CI floor.
  timeoutMs = CHILD_START_WATCHDOG_MS,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== null) return value;
    // The record/marker above, rather than elapsed time, is the readiness
    // condition. This only yields while watching that explicit sentinel.
    await Bun.sleep(20);
  }
  throw new Error(`timed out waiting for ${label}`);
}

class Fixture {
  readonly root = mkdtempSync(join(tmpdir(), "ocx-composed-"));
  readonly codex = join(this.root, "codex");
  readonly ocx = join(this.root, "ocx");
  readonly homeA = join(this.root, "home-a");
  readonly homeB = join(this.root, "home-b");
  readonly userprofileA = join(this.root, "userprofile-a");
  readonly userprofileB = join(this.root, "userprofile-b");
  readonly runtime = join(this.root, "runtime");
  readonly provider = join(this.root, "fixture");
  readonly dataToken = "composed-data-token";
  readonly managementToken = "composed-admin-token";
  readonly lockPath: string;
  readonly lockAllowlist: string[];
  readonly catalogLockPath: string;
  readonly catalogLockAllowlist: string[];
  readonly serviceManagerEnv: Record<string, string>;
  readonly serviceManagerPreloadPath: string | undefined;
  readonly powerShellCacheEnv: Record<string, string> = {};
  readonly children: Array<ReturnType<typeof Bun.spawn>> = [];

  constructor() {
    for (const path of [this.codex, this.ocx, this.homeA, this.homeB, this.userprofileA, this.userprofileB, this.runtime, this.provider]) {
      mkdirSync(path, { recursive: true, mode: 0o700 });
    }
    try {
      if (process.platform === "win32") {
        // Fresh child profiles otherwise repeatedly rebuild PowerShell's command cache.
        // Seed one owned copy per fixture; children must never update the parent cache.
        const cache = join(this.root, "module-analysis-cache");
        this.powerShellCacheEnv.PSModuleAnalysisCachePath = cache;
        const source = Object.entries(process.env).find(([key]) =>
          key.toLowerCase() === "psmoduleanalysiscachepath")?.[1];
        if (source && isAbsolute(source)) {
          try {
            const before = lstatSync(source);
            if (before.isFile() && !before.isSymbolicLink()) {
              copyFileSync(source, cache);
              if (lstatSync(cache).size !== before.size) rmSync(cache, { force: true });
            }
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code !== "ENOENT" && code !== "ESTALE") {
              throw new Error("Composed fixture could not read or copy the PowerShell module cache");
            }
            rmSync(cache, { force: true });
          }
        }
      }
    } catch (error) {
      // Construction precedes registration in roots, so afterEach cannot own this cleanup.
      rmSync(this.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      throw error;
    }
    const identity = resolveEffectiveUserIdentity();
    const canonicalCodexHome = realpathSync.native(this.codex);
    this.lockPath = resolveCodexCoordinatorDatabasePath(identity, canonicalCodexHome);
    this.lockAllowlist = [this.lockPath, `${this.lockPath}-journal`, `${this.lockPath}-wal`, `${this.lockPath}-shm`];
    this.catalogLockPath = resolveCodexCatalogSerializationDatabasePath(identity, canonicalCodexHome);
    this.catalogLockAllowlist = [
      this.catalogLockPath,
      `${this.catalogLockPath}-journal`,
      `${this.catalogLockPath}-wal`,
      `${this.catalogLockPath}-shm`,
    ];
    for (const path of [...this.lockAllowlist, ...this.catalogLockAllowlist]) {
      if (existsSync(path)) throw new Error(`lock preflight found pre-existing case path: ${path}`);
    }
    writeFileSync(join(this.codex, "config.toml"), 'model = "gpt-5"\n');
    const serviceHome = claimOwnedServiceHome(this.codex, this.ocx, this.homeA);
    this.serviceManagerEnv = serviceHome.env;
    this.serviceManagerPreloadPath = serviceHome.preloadPath;
  }

  env(
    home = this.homeA,
    userprofile = this.userprofileA,
    includeServiceProbe = false,
    extra: Record<string, string> = {},
  ): Record<string, string> {
    // Do not inherit ambient homes or proxy configuration.  `process.execPath`
    // is absolute, so a PATH is intentionally unnecessary for CLI children.
    return {
      ...this.powerShellCacheEnv,
      HOME: home,
      USERPROFILE: userprofile,
      // Windows os.homedir() follows USERPROFILE, while POSIX follows HOME.
      // Pin the client-specific home so this fixture exercises the same Grok
      // installation on every platform instead of reporting not_installed.
      GROK_HOME: join(home, ".grok"),
      CODEX_HOME: this.codex,
      OPENCODEX_HOME: this.ocx,
      XDG_RUNTIME_DIR: this.runtime,
      OPENCODEX_API_AUTH_TOKEN: this.dataToken,
      // `/api/*` is the management plane, distinct from the data-plane token.
      // A fixed fixture value avoids reading the generated credential file.
      OPENCODEX_ADMIN_AUTH_TOKEN: this.managementToken,
      NO_PROXY: "127.0.0.1,localhost",
      // The env is a whitelist, so CI does not reach the child unless it is named. It must:
      // the CLI's Windows identity lookup keeps an 8s budget locally and widens on CI, and
      // without this the child spawned by a CI runner refuses with "Windows effective-account
      // lookup timed out" while powershell.exe is still starting.
      ...(process.env.CI === "true" ? { CI: "true" } : {}),
      ...(includeServiceProbe ? this.serviceManagerEnv : {}),
      ...extra,
    };
  }

  writeConfig(overrides: Record<string, unknown> = {}): void {
    writeFileSync(join(this.ocx, "config.json"), JSON.stringify({
      port: 0,
      hostname: "127.0.0.1",
      syncResumeHistory: false,
      claudeCode: { systemEnv: false },
      providers: {
        fixture: {
          adapter: "openai-chat",
          baseUrl: "http://127.0.0.1:1/v1",
          apiKey: "fixture-key",
          allowPrivateNetwork: true,
          liveModels: false,
          models: ["fixture-model"],
        },
      },
      defaultProvider: "fixture",
      ...overrides,
    }, null, 2));
  }

  spawnCli(
    argv: string[],
    home = this.homeA,
    userprofile = this.userprofileA,
    options: { readonly preloadPaths?: readonly string[]; readonly env?: Record<string, string> } = {},
  ) {
    // Extra preloads go ahead of the service-probe wiring so each stays a separate argv pair,
    // which is what keeps a checkout path containing spaces safe on Windows.
    const preloadArgs = (options.preloadPaths ?? []).flatMap(path => ["--preload", path]);
    const child = Bun.spawn([process.execPath, ...preloadArgs, ...withOwnedServiceHomePreload([cliPath, ...argv], this.serviceManagerPreloadPath)], {
      cwd: this.root,
      env: this.env(home, userprofile, true, options.env ?? {}),
      stdout: "pipe",
      stderr: "pipe",
    });
    this.children.push(child);
    return child;
  }

  async runCli(
    argv: string[],
    home = this.homeA,
    userprofile = this.userprofileA,
    timeoutMs = watchdogMs(15_000),
    options: { readonly preloadPaths?: readonly string[]; readonly env?: Record<string, string> } = {},
  ): Promise<CliResult> {
    const child = this.spawnCli(argv, home, userprofile, options);
    const completed = await Promise.race([
      Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`CLI watchdog: ocx ${argv.join(" ")}`)), timeoutMs)),
    ]);
    const [stdout, stderr, exitCode] = completed;
    return { exitCode, stdout, stderr };
  }

  async start(options: { readonly preloadPaths?: readonly string[]; readonly env?: Record<string, string> } = {}): Promise<StartedServer> {
    const child = this.spawnCli(["start"], this.homeA, this.userprofileA, options);
    const pidPath = join(this.ocx, "ocx.pid");
    const runtimePath = join(this.ocx, "runtime-port.json");
    // Run 35093667426 waited the full 45 s Windows watchdog with the child alive, but
    // Response(stream).text() reported only "still open": it cannot reveal bytes until EOF.
    // Healthy controls in 35054231781 and 35098735960 finished this whole case in ~14 s, so
    // preserve the budget and expose the child's actual progress plus its two startup records.
    const stderr = captureChildStream(child.stderr);
    const stdout = captureChildStream(child.stdout);
    const diagnose = async (label: string): Promise<never> => {
      const exited = child.exitCode ?? (await Promise.race([
        child.exited,
        new Promise<null>(resolve => setTimeout(() => resolve(null), 500)),
      ]));
      let pidRecord = existsSync(pidPath) ? "present(unreadable)" : "missing";
      try { pidRecord = `present(${readFileSync(pidPath, "utf8").trim()})`; } catch { /* diagnostic only */ }
      let runtimeRecord = existsSync(runtimePath) ? "present(unreadable)" : "missing";
      try {
        const record = JSON.parse(readFileSync(runtimePath, "utf8")) as Partial<RuntimeRecord>;
        runtimeRecord = `present(pid=${String(record.pid)}, port=${String(record.port)}, matches-child=${record.pid === child.pid})`;
      } catch { /* diagnostic only; never print the record's attestation secret */ }
      const streamText = (capture: CapturedChildStream, limit: number) => {
        const value = capture.snapshot().slice(-limit);
        return value || `<${capture.closed() ? "closed" : "open"}; no output captured>`;
      };
      throw new Error(
        `${label}; child exit=${String(exited)}; pid-record=${pidRecord}; runtime-record=${runtimeRecord}`
        + `\n--- stderr (${stderr.closed() ? "closed" : "open"}) ---\n${streamText(stderr, 4000)}`
        + `\n--- stdout (${stdout.closed() ? "closed" : "open"}) ---\n${streamText(stdout, 2000)}`,
      );
    };
    const runtime = await waitFor(() => {
      if (!existsSync(runtimePath)) return null;
      try {
        const record = JSON.parse(readFileSync(runtimePath, "utf8")) as RuntimeRecord;
        return Number.isInteger(record.pid) && record.pid === child.pid && Number.isInteger(record.port) && record.port > 0
          ? record
          : null;
      } catch {
        return null;
      }
    }, "runtime-port record").catch(() => diagnose("timed out waiting for runtime-port record"));
    const health = await waitFor(async () => {
      try {
        const response = await fetch(`http://127.0.0.1:${runtime.port}/healthz`, { signal: AbortSignal.timeout(500) });
        const body = await response.json() as { pid?: unknown; port?: unknown };
        return response.ok && body.pid === child.pid && body.port === runtime.port ? body : null;
      } catch {
        return null;
      }
    }, "child /healthz").catch(() => diagnose("timed out waiting for child /healthz"));
    expect(health).toMatchObject({ pid: child.pid, port: runtime.port });
    return { process: child, runtime, stdout: stdout.completed, stderr: stderr.completed, stdoutSnapshot: stdout.snapshot };
  }

  async stop(server: StartedServer): Promise<void> {
    if (server.process.exitCode === null) server.process.kill("SIGTERM");
    const exitCode = await Promise.race([
      server.process.exited,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("server shutdown watchdog")), watchdogMs(10_000))),
    ]);
    // Bun reports a forced SIGTERM as 128 + 15 on Windows; POSIX children may
    // run the CLI shutdown handler and exit cleanly instead.
    expect(exitCode === 0 || (process.platform === "win32" && exitCode === 143)).toBe(true);
  }

  async request(
    runtime: RuntimeRecord,
    path: string,
    init: RequestInit = {},
    // Scaled like every other budget in this file. This one was left unscaled, and it is what
    // actually failed `A-reduced` on Windows: the case has a 150 s ceiling and reported ~80 s
    // elapsed, so the outer budget was never the constraint — a single request hit this fixed
    // 10 s AbortSignal and aborted the case from inside (#2152).
    timeoutMs = watchdogMs(10_000),
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const response = await fetch(`http://127.0.0.1:${runtime.port}${path}`, {
      ...init,
      headers: {
        "x-opencodex-api-key": this.managementToken,
        ...(init.body ? { "content-type": "application/json" } : {}),
        ...(init.headers ?? {}),
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  }

  async cleanup(): Promise<void> {
    // Teardown must not be able to leave a child behind. A case that timed out has a live
    // `ocx start`, and if the wait below throws — or an earlier child refuses SIGTERM — the
    // rest of this loop never runs. The survivor is then killed by Bun's between-file
    // "killed N dangling process" sweep, which on the Windows shard surfaced as the NEXT
    // case failing with exit 143: one slow case cascading into unrelated ones.
    //
    // So: SIGTERM every child, wait for each independently, then SIGKILL whatever is still
    // alive. Errors are collected rather than thrown mid-loop.
    for (const child of this.children) {
      if (child.exitCode === null) child.kill("SIGTERM");
    }
    const stubborn: Array<ReturnType<typeof Bun.spawn>> = [];
    for (const child of this.children) {
      if (child.exitCode === null) {
        const exited = await Promise.race([
          child.exited.then(() => true),
          new Promise<boolean>(resolve => setTimeout(() => resolve(false), 10_000)),
        ]);
        if (!exited) stubborn.push(child);
      }
    }
    for (const child of stubborn) {
      // SIGKILL is not graceful and does not need to be: the case is already over, and a
      // survivor is strictly worse than an ungraceful exit.
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
      await Promise.race([
        child.exited,
        new Promise<void>(resolve => setTimeout(resolve, 2_000)),
      ]);
    }
    // Re-resolve before the limited four-name removal: never glob or inspect a
    // shared runtime namespace beyond the exact identities this case created.
    const identity = resolveEffectiveUserIdentity();
    const canonicalCodexHome = realpathSync.native(this.codex);
    const checked = resolveCodexCoordinatorDatabasePath(identity, canonicalCodexHome);
    if (checked !== this.lockPath) throw new Error("lock teardown identity changed");
    const checkedCatalog = resolveCodexCatalogSerializationDatabasePath(identity, canonicalCodexHome);
    if (checkedCatalog !== this.catalogLockPath) throw new Error("catalog lock teardown identity changed");
    for (const path of [...this.lockAllowlist, ...this.catalogLockAllowlist]) {
      if (existsSync(path)) unlinkSync(path);
    }
    removeTreeWithRetry(this.root);
  }
}

function fixture(): Fixture {
  const value = new Fixture();
  roots.push(value);
  return value;
}

afterEach(async () => {
  // One fixture's teardown failure must not strand the next fixture's children. Drain every
  // fixture, then report. Without this, a throw here leaves live `ocx start` processes for
  // Bun's between-file sweep to kill, and the next case fails with exit 143 for a reason
  // that has nothing to do with it.
  const failures: unknown[] = [];
  while (roots.length) {
    try {
      await roots.pop()!.cleanup();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw failures[0];
});

describe("WP13 composed toggle acceptance", () => {
  /** RED: read the server's startup config snapshot in the /api/sync route; a hand edit made after start is lost. */
  test("#1802: /api/sync applies the on-disk config, not the server's startup snapshot", async () => {
    const fx = fixture();
    fx.writeConfig({ clientIntegrations: { codex: false } });
    const server = await fx.start();
    try {
      // The server is now holding a config object from startup. Edit the file out of band,
      // exactly as a user editing config.json by hand would, so disk is strictly newer.
      const configPath = join(fx.ocx, "config.json");
      const onDisk = JSON.parse(readFileSync(configPath, "utf-8")) as Record<string, any>;
      onDisk.providers["hand-edited"] = {
        adapter: "openai-chat",
        baseUrl: "http://127.0.0.1:2/v1",
        apiKey: "hand-edited-key",
        allowPrivateNetwork: true,
        liveModels: false,
        models: ["hand-edited-model"],
      };
      onDisk.modelCosts = { "fixture/fixture-model": { input: 7, output: 11 } };
      writeFileSync(configPath, JSON.stringify(onDisk, null, 2));

      const sync = await fx.request(server.runtime, "/api/sync", { method: "POST" });
      expect(sync.status).toBe(200);

      // Assert against DISK, not the response body: the failure this pins is the route
      // persisting a stale snapshot back over the file.
      const after = JSON.parse(readFileSync(configPath, "utf-8")) as Record<string, any>;
      expect(after.providers["hand-edited"]).toMatchObject({ apiKey: "hand-edited-key" });
      expect(after.modelCosts).toEqual({ "fixture/fixture-model": { input: 7, output: 11 } });
      expect(Object.keys(after.providers)).toEqual(expect.arrayContaining(["fixture", "hand-edited"]));
    } finally {
      await fx.stop(server);
    }
  }, CASE_TIMEOUT_MS);

  /**
   * RED: remove shouldSyncCodexOnStart or the under-lock desired-state read; an
   * OFF row writes native config bytes. Explicit CLI sync/sync-cache may still
   * refresh the catalog/cache for side profiles (catalog-only), so those two
   * commands are compared without catalog artifacts; config/history must not move.
   */
  test("A-reduced: real CLI and HTTP entry points preserve an OFF Codex config/home", async () => {
    const fx = fixture();
    fx.writeConfig({ clientIntegrations: { codex: false, grok: false, "claude-desktop": false } });
    mkdirSync(join(fx.homeA, ".grok"));
    writeFileSync(join(fx.homeA, ".grok", "config.toml"), "# user config\n");
    const before = manifest(fx.codex);
    const server = await fx.start();
    try {
      // OFF must short-circuit before K. On Windows, merely resolving K starts separate
      // SID and LocalAppData PowerShell children with 30 s budgets each; run 35093667426
      // exceeded healthy controls by 33.8 s before the runtime-port watchdog fired at 45 s.
      expect(existsSync(fx.catalogLockPath)).toBe(false);
      expect(manifest(fx.codex)).toEqual(before);
      for (const argv of [["ensure"], ["restore"]]) {
        const result = await fx.runCli(argv);
        expect(result.exitCode).toBe(0);
        expect(manifest(fx.codex)).toEqual(before);
      }
      const synced = await fx.runCli(["sync"]);
      expect(synced.exitCode).toBe(0);
      expect(manifestWithoutCatalogArtifacts(manifest(fx.codex))).toEqual(manifestWithoutCatalogArtifacts(before));
      const unchangedCache = await fx.runCli(["sync-cache", "--json"]);
      expect(unchangedCache.exitCode).toBe(0);
      // An OFF sync may or may not leave a catalog behind; either way the explicit cache
      // refresh is a benign skip, never a failure, and the envelope names which one.
      const hasCatalog = existsSync(join(fx.codex, "opencodex-catalog.json"));
      expect(JSON.parse(unchangedCache.stdout)).toMatchObject({
        ok: true, wrote: false, skipped: true, skippedReason: hasCatalog ? "unchanged" : "no_catalog", desiredDisabled: true,
      });
      const unchangedHuman = await fx.runCli(["sync-cache"]);
      expect(unchangedHuman.exitCode).toBe(0);
      expect(unchangedHuman.stdout).toContain(hasCatalog
        ? "Codex model cache is already current; nothing to sync."
        : "No Codex catalog to derive a cache from; nothing to sync.");
      expect(unchangedHuman.stdout).not.toContain("Codex integration is OFF");
      expect(manifestWithoutCatalogArtifacts(manifest(fx.codex))).toEqual(manifestWithoutCatalogArtifacts(before));
      const sync = await fx.request(server.runtime, "/api/sync", { method: "POST" });
      expect(sync.status).toBe(200);
      expect(sync.body).toMatchObject({ status: "skipped", skippedReason: "desired_disabled", ok: true });
      for (const clientId of ["codex", "grok", "claude-desktop"] as const) {
        const toggle = await fx.request(server.runtime, `/api/native-integrations/${clientId}`, {
          method: "PUT", body: JSON.stringify({ enabled: false }),
        });
        expect([200, 404]).toContain(toggle.status);
        expect(toggle.body).toHaveProperty("desiredEnabled", false);
      }
      expect(manifestWithoutCatalogArtifacts(manifest(fx.codex))).toEqual(manifestWithoutCatalogArtifacts(before));
      // P08 is intentionally the ON control: it must reach the same running
      // server through the real CLI without passing a port flag.
      const enabled = await fx.request(server.runtime, "/api/native-integrations/codex", {
        method: "PUT", body: JSON.stringify({ enabled: true }),
      });
      expect(enabled.status).toBe(200);
      const back = await fx.runCli(["restore", "back"]);
      // The fixture records itself as the active service install, so the
      // production ownership preflight admits this home and P08 completes the
      // enable transition through the real CLI.
      // The CLI's own output is the assertion message: a bare "expected 0, got 1" sent two
      // Windows CI rounds chasing a timeout that was never the cause.
      expect(`exit=${back.exitCode}\nstderr: ${back.stderr}\nstdout: ${back.stdout}`).toContain("exit=0");
      const disabledAgain = await fx.request(server.runtime, "/api/native-integrations/codex", {
        method: "PUT", body: JSON.stringify({ enabled: false }),
      });
      expect(disabledAgain.body).toMatchObject({ desiredEnabled: false });
      expect(String(disabledAgain.body.message)).toContain("ocx recover-history --ocx-compaction <thread-id> --yes");
    } finally {
      await fx.stop(server);
    }
  }, CASE_TIMEOUT_MS);

  /** RED: bypass the persisted OFF mutation or the under-lock re-read; stale P19 writes its candidate after gather. */
  test("B-reduced: a held local provider cannot commit after the HTTP route persists OFF", async () => {
    const fx = fixture();
    let hold = false;
    let release!: () => void;
    let entered!: () => void;
    const released = new Promise<void>(resolveRelease => { release = resolveRelease; });
    const enteredGather = new Promise<void>(resolveEntered => { entered = resolveEntered; });
    const provider = Bun.serve({
      port: 0,
      // This fixture HOLDS the /models response open on purpose — that hold is the test's
      // instrument for keeping a provider-discovery request in flight while the toggle flips.
      // Bun's default request idleTimeout is 10s, so on a loaded Windows shard the runtime
      // cancelled the very request the test was holding and the assertion saw a 500 instead
      // of the 200 it was waiting for. The hold is bounded by `released`, not by this value.
      idleTimeout: 255,
      fetch: async request => {
        if (new URL(request.url).pathname.endsWith("/models")) {
          if (hold) {
            entered();
            await released;
          }
          return Response.json({ data: [{ id: "held-model" }] });
        }
        return new Response("not found", { status: 404 });
      },
    });
    try {
      // Keep the asynchronous startup registry from becoming the held flight.
      // The route reloads this persisted config, so enable discovery only once
      // its own request is about to begin.
      fx.writeConfig({ clientIntegrations: { codex: false } });
      const server = await fx.start();
      try {
        writeFileSync(join(fx.codex, "opencodex-catalog.json"), JSON.stringify({ models: [] }));
        fx.writeConfig({ providers: { fixture: {
          adapter: "openai-chat", baseUrl: `http://127.0.0.1:${provider.port}/v1`, apiKey: "fixture-key",
          allowPrivateNetwork: true, liveModels: true,
        } }, defaultProvider: "fixture", clientIntegrations: { codex: true } });
        hold = true;
        // This request is intentionally held open while a second real HTTP
        // mutation crosses the Windows process-backed identity path; see HELD_REQUEST_BUDGET_MS.
        const stale = fx.request(server.runtime, "/api/sync", { method: "POST" }, HELD_REQUEST_BUDGET_MS);
        await Promise.race([
          enteredGather,
          stale.then(result => Promise.reject(new Error(
            `held /api/sync completed before provider discovery: ${result.status} ${JSON.stringify(result.body)}`,
          ))),
        ]);
        const off = await fx.request(server.runtime, "/api/native-integrations/codex", {
          method: "PUT", body: JSON.stringify({ enabled: false }),
        }, SERVER_BUDGET_MS);
        expect(off.status).toBe(200);
        const afterOff = manifest(fx.codex);
        release();
        const result = await stale;
        expect(result.status).toBe(200);
        expect(result.body).toMatchObject({ status: "skipped", skippedReason: "desired_disabled", ok: true });
        expect(manifest(fx.codex)).toEqual(afterOff);
      } finally {
        release();
        await fx.stop(server);
      }
    } finally {
      provider.stop(true);
    }
  }, CASE_TIMEOUT_MS);

  /** RED: omit `admitCodexWrite` ownership refusal; start/ensure/P19 create a coordinator or native artifact. */
  test("D-reduced: foreign service-home evidence refuses real CLI and HTTP writers before artifacts", async () => {
    const fx = fixture();
    fx.writeConfig({
      defaultProvider: "openai",
      providers: {
        openai: {
          adapter: "openai-responses",
          baseUrl: "https://chatgpt.com/backend-api/codex",
          authMode: "forward",
          codexAccountMode: "pool",
        },
      },
      codexAccounts: [],
      activeCodexAccountId: "__main__",
      autoSwitchThreshold: 0,
    });
    const expiredPayload = Buffer.from(JSON.stringify({
      exp: Math.floor(Date.now() / 1000) - 60,
    })).toString("base64url");
    writeFileSync(join(fx.codex, "auth.json"), JSON.stringify({
      tokens: {
        access_token: `header.${expiredPayload}.signature`,
        account_id: "foreign-main-account",
      },
    }));
    writeFileSync(join(fx.codex, "opencodex-catalog.json"), JSON.stringify({
      models: [{ slug: "foreign-sentinel" }],
    }));
    writeFileSync(join(fx.codex, "models_cache.json"), "foreign-cache-sentinel\n");
    writeFileSync(join(fx.ocx, "service-state.json"), JSON.stringify({
      version: 2,
      codexHome: join(fx.root, "foreign-codex"),
      opencodexHome: join(fx.root, "foreign-ocx"),
      backend: "scheduler",
    }));
    const before = manifest(fx.codex);
    const server = await fx.start();
    try {
      const nativeRead = await fx.request(server.runtime, "/v1/responses", {
        method: "POST",
        body: JSON.stringify({ model: "openai/gpt-test", input: "foreign owner", stream: false }),
      });
      expect(nativeRead.status).toBe(503);
      const ensure = await fx.runCli(["ensure"]);
      expect(ensure.exitCode, cliOutput(ensure)).toBe(0);
      const sync = await fx.request(server.runtime, "/api/sync", { method: "POST" });
      expect(sync.status).toBe(409);
      expect(String(sync.body.message ?? sync.body.error)).toMatch(/Refusing|service|ownership/i);
      const restore = await fx.runCli(["restore"]);
      expect(restore.exitCode, cliOutput(restore)).toBe(1);
      expect(manifest(fx.codex)).toEqual(before);
      expect(fx.lockAllowlist.some(existsSync)).toBe(false);
    } finally {
      await fx.stop(server);
    }
  }, CASE_TIMEOUT_MS);

  test("D-unknown: unprovable service-home ownership refuses native reads and cache writes", async () => {
    const fx = fixture();
    fx.writeConfig({
      defaultProvider: "openai",
      providers: {
        openai: {
          adapter: "openai-responses",
          baseUrl: "https://chatgpt.com/backend-api/codex",
          authMode: "forward",
          codexAccountMode: "pool",
        },
      },
      codexAccounts: [],
      activeCodexAccountId: "__main__",
      autoSwitchThreshold: 0,
    });
    writeFileSync(join(fx.codex, "auth.json"), JSON.stringify({
      tokens: {
        access_token: "opaque-main-token",
        account_id: "unknown-main-account",
      },
    }));
    writeFileSync(join(fx.codex, "opencodex-catalog.json"), JSON.stringify({
      models: [{ slug: "unknown-sentinel" }],
    }));
    writeFileSync(join(fx.codex, "models_cache.json"), "unknown-cache-sentinel\n");
    writeFileSync(join(fx.ocx, "service-state.json"), "{malformed-service-state\n");
    const before = manifest(fx.codex);
    const server = await fx.start();
    try {
      const nativeRead = await fx.request(server.runtime, "/v1/responses", {
        method: "POST",
        body: JSON.stringify({ model: "openai/gpt-test", input: "unknown owner", stream: false }),
      });
      expect(nativeRead.status).toBe(503);
      const sync = await fx.request(server.runtime, "/api/sync", { method: "POST" });
      expect(sync.status).toBe(409);
      expect(String(sync.body.message ?? sync.body.error)).toMatch(/ownership|proven|read|malformed/i);
      expect(manifest(fx.codex)).toEqual(before);
      expect(fx.lockAllowlist.some(existsSync)).toBe(false);
    } finally {
      await fx.stop(server);
    }
  }, CASE_TIMEOUT_MS);

  /** RED: key N by HOME/USERPROFILE instead of effective uid plus canonical CODEX_HOME; both children acquire. */
  test("E: separate fake homes share the effective-user Codex lock", async () => {
    const fx = fixture();
    fx.writeConfig();
    // The current lock result exposes `busy` but not the lock id.  The parent
    // derives the one production id and checks both children use its database;
    // a typed busy result is still required from the contender.
    const held = join(fx.root, "held");
    const release = join(fx.root, "release");
    const holder = Bun.spawn([process.execPath, lockChildPath], {
      cwd: repoRoot,
      // The hold has to outlast the contender's process spawn, which is the slow part on a
      // Windows shard. The release marker below still ends it early everywhere else, so this
      // is a ceiling rather than a sleep the test pays for.
      env: {
        ...fx.env(fx.homeA, fx.userprofileA),
        OCX_LOCK_CHILD_PAYLOAD: JSON.stringify({
          timeoutMs: 5_000,
          holdMarker: held,
          releaseMarker: release,
          holdMs: watchdogMs(3_000),
        }),
      },
      stdout: "pipe", stderr: "pipe",
    });
    fx.children.push(holder);
    await waitFor(() => existsSync(held) ? true : null, "held coordinator lock");
    const contender = Bun.spawn([process.execPath, lockChildPath], {
      cwd: repoRoot,
      env: { ...fx.env(fx.homeB, fx.userprofileB), OCX_LOCK_CHILD_PAYLOAD: JSON.stringify({ timeoutMs: 0 }) },
      stdout: "pipe", stderr: "pipe",
    });
    fx.children.push(contender);
    const [out, code] = await Promise.all([new Response(contender.stdout).text(), contender.exited]);
    expect(code).toBe(0);
    const identity = canonicalizeCodexHome(fx.codex);
    expect(identity.ok).toBe(true);
    expect(JSON.parse(out)).toMatchObject({
      status: "busy", reason: "deadline", lockId: identity.ok ? identity.home.lockId : "unreachable",
    });
    expect(existsSync(fx.lockPath)).toBe(true);
    expect(existsSync(join(fx.homeA, "native-write-locks"))).toBe(false);
    expect(existsSync(join(fx.homeB, "native-write-locks"))).toBe(false);
    writeFileSync(release, "release");
    expect(await holder.exited).toBe(0);
  }, CASE_TIMEOUT_MS);

  /** RED: remove the corresponding handleStart admission term; discovery recreates the fence. */
  test.each(["persisted-off", "shutdown"] as const)("Grok E2E: held startup discovery respects %s", async boundary => {
    const fx = fixture();
    let turnEntered = false;
    const enteredFile = join(fx.root, "grok-catalog-entered");
    const releaseFile = join(fx.root, "grok-catalog-release");
    const releaseCatalog = () => writeFileSync(releaseFile, "release\n");
    let releaseTurn!: () => void;
    const turnGate = new Promise<void>(resolve => { releaseTurn = resolve; });
    const provider = Bun.serve({
      port: 0,
      idleTimeout: 255, // The gates below, not an idle socket timeout, bound these deliberate holds.
      fetch: async request => {
        const path = new URL(request.url).pathname;
        if (path.endsWith("/models")) {
          return Response.json({ data: [{ id: "held-model" }] });
        }
        if (path.endsWith("/chat/completions")) {
          turnEntered = true;
          await turnGate;
          return Response.json({ id: "held-turn", choices: [{ index: 0,
            message: { role: "assistant", content: "done" }, finish_reason: "stop" }] });
        }
        return new Response("not found", { status: 404 });
      },
    });
    const providers = { fixture: { adapter: "openai-chat", baseUrl: `http://127.0.0.1:${provider.port}/v1`,
      apiKey: "fixture-key", allowPrivateNetwork: true, liveModels: true, models: ["held-model"] } };
    const grokHome = join(fx.homeA, ".grok");
    mkdirSync(grokHome);
    const original = "# user grok config\n";
    writeFileSync(join(grokHome, "config.toml"), original);
    fx.writeConfig({ providers, clientIntegrations: { codex: false }, shutdownTimeoutMs: HELD_REQUEST_BUDGET_MS });
    const signalFile = join(fx.root, "signal-startup-stop");
    let server: StartedServer | undefined;
    let heldTurn: Promise<number> | undefined;
    const turnAbort = new AbortController();
    try {
      server = await fx.start({
        preloadPaths: [resolve(repoRoot, "tests/fixtures/grok-startup-discovery-preload.ts")],
        env: { OCX_TEST_GROK_ENTERED_FILE: enteredFile, OCX_TEST_GROK_RELEASE_FILE: releaseFile,
          OCX_TEST_GROK_HOLD_MS: String(HELD_REQUEST_BUDGET_MS),
          ...(boundary === "shutdown" ? { OCX_TEST_STARTUP_SIGNAL_FILE: signalFile } : {}) },
      });
      await waitFor(() => existsSync(enteredFile) || null, "Grok startup catalog hold");
      expect(server.stdoutSnapshot()).not.toContain("Client startup work complete.");
      if (boundary === "shutdown") {
        // Keep real admission occupied so shutdown cannot exit before discovery resumes.
        heldTurn = fetch(`http://127.0.0.1:${server.runtime.port}/v1/chat/completions`, {
          method: "POST", headers: { "content-type": "application/json", "x-opencodex-api-key": fx.dataToken },
          body: JSON.stringify({ model: "fixture/held-model", messages: [{ role: "user", content: "fixture" }] }),
          signal: AbortSignal.any([turnAbort.signal, AbortSignal.timeout(HELD_REQUEST_BUDGET_MS)]),
        }).then(async response => { await response.text(); return response.status; });
        void heldTurn.catch(() => {}); // Teardown joins it even when an earlier assertion fails.
        await waitFor(() => turnEntered || null, "admitted provider turn");
        writeFileSync(signalFile, "SIGINT\n");
        await waitFor(() => server!.stdoutSnapshot().includes("Shutting down opencodex proxy") || null, "startup shutdown handler");
      } else {
        fx.writeConfig({ providers, clientIntegrations: { codex: false, grok: false } });
      }
      releaseCatalog();
      await waitFor(() => server!.stdoutSnapshot().includes("Client startup work complete.") || null, "resumed Grok startup");
      // Read before shutdown cleanup: a transient write followed by strip must fail too.
      expect(server.process.exitCode).toBeNull();
      expect(readFileSync(join(grokHome, "config.toml"), "utf8")).toBe(original);
      expect(existsSync(join(grokHome, "config.toml.bak-opencodex"))).toBe(false);
      expect(server.stdoutSnapshot()).not.toContain("Grok Build config updated");
      releaseTurn();
      if (heldTurn) {
        expect(await heldTurn).toBe(200);
        expect(await server.process.exited).toBe(0);
      }
    } finally {
      releaseCatalog();
      releaseTurn();
      turnAbort.abort();
      await heldTurn?.catch(() => {});
      try { if (server) await fx.stop(server); }
      finally { provider.stop(true); }
    }
  }, CASE_TIMEOUT_MS);

  /** RED: delete the durable Grok intent or bypass `shouldSyncGrokOnStart`; startup recreates the fence. */
  test("Grok E2E: route-disabled Grok stays absent across a real startup", async () => {
    const fx = fixture();
    fx.writeConfig();
    const grokHome = join(fx.homeA, ".grok");
    mkdirSync(grokHome);
    writeFileSync(join(grokHome, "config.toml"), "# user grok config\n");
    const first = await fx.start();
    try {
      const disabled = await fx.request(first.runtime, "/api/native-integrations/grok", {
        method: "PUT", body: JSON.stringify({ enabled: false }),
      });
      expect(disabled.status).toBe(200);
      expect(disabled.body).toMatchObject({ desiredEnabled: false, state: "absent" });
    } finally {
      await fx.stop(first);
    }
    const second = await fx.start();
    const secondOutput = second.stdout;
    try {
      expect(readFileSync(join(grokHome, "config.toml"), "utf8")).not.toContain("opencodex managed block");
    } finally {
      await fx.stop(second);
    }
    expect(await secondOutput).not.toContain("Grok Build config updated");
  }, CASE_TIMEOUT_MS);

  /** RED: report restore success after a blocked history worker; config recovery must not hide history contention. */
  // This verifies a platform-independent busy-envelope contract, and it now runs everywhere.
  // It was skipped on win32 after run 32344670867 killed it at the 45 s CLI watchdog
  // (45197 ms, "CLI watchdog: ocx restore --json") on a shard where neighbouring cases took
  // 54-106 s. Nothing about the contract failed there: no envelope, no SQLite error, no
  // assertion — the child was still waiting. The waiting was production's own busy budget
  // (5 s per attempt, two attempts, 500 ms apart) paid inside a real CLI child, and that wait
  // is not the assertion. The child now gets the same shortened busy timeout the in-process
  // history tests use, so the contended phase costs ~1 s instead of ~10.5 s while the lock,
  // the retry count, and every assertion below stay exactly as they were.
  test("Restore truth: JSON distinguishes a busy history restore from native artifact recovery", async () => {
    const fx = fixture();
    fx.writeConfig({ clientIntegrations: { codex: false } });
    const original = 'model = "gpt-5"\n';
    const injected = `${original}# Auto-injected by opencodex\nopenai_base_url = "http://127.0.0.1:45678/v1"\n`;
    const profile = "# opencodex profile\n";
    writeFileSync(join(fx.codex, "config.toml"), injected);
    writeFileSync(join(fx.codex, "opencodex.config.toml"), profile);
    writeFileSync(join(fx.codex, "opencodex-journal.json"), JSON.stringify({
      version: 1,
      originalConfig: Buffer.from(original).toString("base64"),
      originalProfile: null,
      injectedConfigHash: createHash("sha256").update(injected).digest("hex"),
      injectedProfileHash: createHash("sha256").update(profile).digest("hex"),
      pid: process.pid,
      timestamp: new Date().toISOString(),
    }));
    const stateDb = join(fx.codex, "state_5.sqlite");
    const rollout = join(fx.codex, "restore-rollout.jsonl");
    writeFileSync(rollout, `${JSON.stringify({ type: "session_meta", payload: { id: "restore-1", model_provider: "opencodex", source: "cli" } })}\n`);
    const seeded = new Database(stateDb);
    seeded.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL, model_provider TEXT NOT NULL, source TEXT NOT NULL, first_user_message TEXT NOT NULL, has_user_event INTEGER NOT NULL)");
    seeded.run("INSERT INTO threads VALUES ('restore-1', ?, 'opencodex', 'cli', 'hello', 1)", [rollout]);
    seeded.close();
    const canonicalStateDb = join(realpathSync.native(fx.codex), "state_5.sqlite");
    const normalizedDb = process.platform === "win32" ? resolve(canonicalStateDb).toLowerCase() : resolve(canonicalStateDb);
    const backupId = createHash("sha256").update(normalizedDb).digest("hex").slice(0, 16);
    writeFileSync(join(fx.ocx, `codex-history-backup-${backupId}.json`), JSON.stringify({
      version: 1,
      stateDbPath: canonicalStateDb,
      entries: {
        "restore-1": {
          id: "restore-1",
          rolloutPath: rollout,
          modelProvider: "openai",
          source: "cli",
          hasUserEvent: 1,
        },
      },
    }));
    const historyBefore = readFileSync(stateDb);
    const held = join(fx.root, "history-held");
    const release = join(fx.root, "history-release");
    const holder = Bun.spawn([process.execPath, "--eval", `
      import { Database } from "bun:sqlite";
      import { existsSync, writeFileSync } from "node:fs";
      const db = new Database(${JSON.stringify(stateDb)});
      db.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE");
      writeFileSync(${JSON.stringify(held)}, "held");
      const waiter = new Int32Array(new SharedArrayBuffer(4));
      while (!existsSync(${JSON.stringify(release)})) Atomics.wait(waiter, 0, 0, 20);
      db.exec("COMMIT"); db.close();
    `], { cwd: repoRoot, env: fx.env(), stdout: "pipe", stderr: "pipe" });
    fx.children.push(holder);
    await waitFor(() => existsSync(held) ? true : null, "history BEGIN IMMEDIATE");
    // The contended restore still exhausts PRODUCTION's retry budget — two attempts against a
    // lock that never releases — but each attempt's SQLite busy timeout is shortened from 5 s
    // to 250 ms in this child only. What is being proven is the envelope, not the length of
    // the wait, and the full-length wait is what fired the watchdog on Windows (run
    // 32344670867) and earlier on a loaded macOS runner (run 31105071651). The child's history
    // Worker inherits the value through its run message, since a Worker is a separate realm.
    const blocked = await fx.runCli(["restore", "--json"], fx.homeA, fx.userprofileA, watchdogMs(30_000), {
      preloadPaths: [historyBusyTimeoutPreload],
      env: { [HISTORY_BUSY_TIMEOUT_ENV]: "250" },
    });
    expect(blocked.exitCode, JSON.stringify(blocked)).toBe(1);
    const envelope = JSON.parse(blocked.stdout) as { success: boolean; artifacts: { history: { state: string; reason?: string } } };
    expect(envelope).toMatchObject({ success: false, artifacts: { history: { state: "failed", reason: "busy" } } });
    expect(readFileSync(join(fx.codex, "config.toml"), "utf8")).toBe(original);
    expect(readFileSync(stateDb).equals(historyBefore)).toBe(true);
    writeFileSync(release, "release");
    expect(await holder.exited).toBe(0);
    const converged = await fx.runCli(["restore", "--json"]);
    expect(converged.exitCode).toBe(0);
    expect(JSON.parse(converged.stdout)).toMatchObject({ success: true, artifacts: { history: { state: "ok" } } });
    const after = new Database(stateDb, { readonly: true });
    expect(after.query<{ model_provider: string }, []>("SELECT model_provider FROM threads WHERE id = 'restore-1'").get()?.model_provider).toBe("openai");
    after.close();
  }, CASE_TIMEOUT_MS);
});
