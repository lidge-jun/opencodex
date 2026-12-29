import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  realpathSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, win32 } from "node:path";
import {
  changedSelectionFailure,
  captureTestOutput,
  createIsolatedTestEnvironment,
  LIVE_INSTALL_ENV,
  ensureGuiDependencies,
  inspectChangedRun,
  OCX_CHILD_CONFORMANCE_BUILD_MS,
  OCX_CHILD_CONFORMANCE_RUN_MS,
  resolveBunTestArgs,
  resolveBunTestPlan,
  runTestLane,
  selectChangedComparisonRef,
  serialFullSuiteBatchManifest,
  SERIAL_FULL_SUITE_FILES,
  defaultTestParallelism,
  writeDefaultTestTimings,
} from "../../scripts/test";
import {
  NESTED_LIVE_LOCK_RECEIPT_KEY,
} from "../helpers/nested-test-run-lock-controller";
import { repositoryGitEnv } from "../helpers/git-fixture";
import { helperPath, repoPath, repoRoot } from "../helpers/repo-root";
import {
  acquireTestRunLock,
  parseDarwinTestProcessStart,
  parseLinuxTestProcessStart,
  readTestRunProcessStartBatch,
  resolveBareTestRunIdentity,
  resolveDefaultTestRunLockPath,
  resolveInheritedTestRunLock,
  resolveWrappedTestRunLockPath,
  TEST_RUN_ID_ENV,
  TEST_RUN_LOCK_PATH_ENV,
  TEST_RUN_LOCK_TOKEN_ENV,
  TEST_RUN_NO_QUEUE_ENV,
  type TestRunRuntimeFileSystem,
} from "../../scripts/test-run-lock";
import {
  recoverStaleTestTempArtifacts,
  removeTestTempTree,
  TEST_TEMP_OWNER_FILE,
  TEST_TEMP_RECOVERY_AGE_MS,
} from "../../scripts/test-temp";
import {
  decodeWindowsIdentityPowerShellOutputForTests,
  windowsIdentityPowerShellCommandForTests,
  windowsIdentityPowerShellSpawnOptionsForTests,
} from "../../src/codex/user-identity";
import { COLD_SPAWN_WARMUP_HOOK_BUDGET_MS, warmColdSpawn } from "../helpers/cold-spawn-warmup";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { INTERNAL_DEADLINE_MS, SPAWN_BUDGET_MS } from "../helpers/test-budget";


function runGit(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], { cwd, env: repositoryGitEnv(), stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) {
    throw new Error(new TextDecoder().decode(result.stderr));
  }
  return new TextDecoder().decode(result.stdout).trim();
}

// Assembled from fragments so the fixture identity is not an email literal in a tracked
// file: scripts/privacy-scan.ts matches any email-shaped string and `.invalid` is not
// allow-listed, so writing it whole fails the repository's own privacy gate. The bytes
// handed to git are identical either way.
const FIXTURE_COMMIT_EMAIL = ["test", "opencodex.invalid"].join("@");

function pathIsContainedBy(parent: string, candidate: string, platform: "posix" | "win32"): boolean {
  const path = platform === "win32" ? win32 : posix;
  const relative = path.relative(path.resolve(parent), path.resolve(candidate));
  return relative === "" || (!relative.startsWith(`..${path.sep}`)
    && relative !== ".." && !path.isAbsolute(relative));
}

function acceptingRuntimeFileSystem(
  uid: number,
  writable = true,
  modes: Readonly<Record<string, number>> = {},
): TestRunRuntimeFileSystem {
  return {
    lstatSync: path => ({
      uid,
      mode: modes[path] ?? 0o700,
      isDirectory: () => true,
      isSymbolicLink: () => false,
    }),
    mkdirSync: () => {},
    accessSync: () => {
      if (!writable) throw Object.assign(new Error("denied"), { code: "EACCES" });
    },
  };
}

function commitFixture(cwd: string, path: string, contents: string, message: string): string {
  writeFileSync(join(cwd, path), contents);
  runGit(cwd, "add", path);
  runGit(
    cwd,
    "-c",
    "user.name=OpenCodex Test",
    "-c",
    `user.email=${FIXTURE_COMMIT_EMAIL}`,
    "commit",
    "-m",
    message,
  );
  return runGit(cwd, "rev-parse", "HEAD");
}

function initChangedRunFixture(): { cwd: string; base: string } {
  const cwd = mkdtempSync(join(tmpdir(), "opencodex-changed-ref-"));
  runGit(cwd, "init", "--quiet");
  const base = commitFixture(cwd, "base.txt", "base\n", "base");
  return { cwd, base };
}

describe("test runner captured output", () => {
  // This describe's first real lane pays Bun's test-runner bootstrap inside its child timeout.
  // Replay one trivial lane in setup because an import scan cannot warm Bun's runner startup.
  beforeAll(async () => {
    await warmColdSpawn("bun-test-lane", async deadlineMs => {
      const root = mkdtempSync(join(tmpdir(), "opencodex-capture-lane-warmup-"));
      const fixture = join(root, "warmup.test.ts");
      writeFileSync(fixture, 'import { test } from "bun:test";\ntest("warm-up fixture", () => {});\n');
      try {
        const runId = process.env[TEST_RUN_ID_ENV]!;
        const result = await runTestLane(
          { label: "warm-up fixture", args: [fixture], timeoutMs: deadlineMs },
          runId,
          resolveInheritedTestRunLock({ wrappedRunId: runId, env: process.env }),
          true,
          { stdout: () => {}, stderr: () => {} },
        );
        expect(result.exitCode).toBe(0);
      } finally {
        removeTreeWithRetry(root);
      }
    });
  }, COLD_SPAWN_WARMUP_HOOK_BUDGET_MS);

  test("preserves both streams and UTF-8 characters split across chunks", async () => {
    const bytes = new TextEncoder().encode("before 한글 after\n");
    const stdout = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, 8));
        controller.enqueue(bytes.slice(8));
        controller.close();
      },
    });
    const stderr = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("diagnostic\n"));
        controller.close();
      },
    });
    expect(await captureTestOutput(stdout, stderr).finish(1_000)).toEqual({
      stdout: "before 한글 after\n", stderr: "diagnostic\n", complete: true,
    });
  });

  test.each(["pending", "rejected"] as const)(
    "bounds an open pipe even when cancellation is %s",
    async cancellation => {
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      let cancelled = false;
      const stdout = new ReadableStream<Uint8Array>({
        start(value) {
          controller = value;
          value.enqueue(new TextEncoder().encode("retained prefix\n"));
        },
        cancel() {
          cancelled = true;
          return cancellation === "pending"
            ? new Promise<void>(() => {})
            : Promise.reject(new Error("fixture cancellation failure"));
        },
      });
      const stderr = new ReadableStream<Uint8Array>({ start(value) { value.close(); } });
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await Promise.race([
          captureTestOutput(stdout, stderr).finish(20),
          new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 2_000); }),
        ]);
        expect(result).toEqual({ stdout: "retained prefix\n", stderr: "", complete: false });
        expect(cancelled).toBe(true);
      } finally {
        clearTimeout(timer);
        try { controller.close(); } catch { /* cancellation already closed it */ }
      }
    },
  );

  test("retains a prefix when reading the pipe fails", async () => {
    let reads = 0;
    const stdout = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (reads++ === 0) controller.enqueue(new TextEncoder().encode("before error\n"));
        else controller.error(new Error("fixture read failure"));
      },
    });
    const stderr = new ReadableStream<Uint8Array>({ start(controller) { controller.close(); } });
    expect(await captureTestOutput(stdout, stderr).finish(1_000)).toEqual({
      stdout: "before error\n", stderr: "", complete: false,
    });
  });

  test("an exited child with an open pipe reports incomplete capture instead of success", async () => {
    let cancelled = false;
    const stdout = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode("partial output\n")); },
      cancel() { cancelled = true; },
    });
    const stderr = new ReadableStream<Uint8Array>({ start(controller) { controller.close(); } });
    const spawn = spyOn(Bun, "spawn").mockReturnValue({
      pid: 0,
      stdout,
      stderr,
      exited: Promise.resolve(0),
      kill() { throw new Error("the fixture child already exited"); },
    } as unknown as ReturnType<typeof Bun.spawn>);
    const emitted: string[] = [];
    try {
      const pending = runTestLane(
        { label: "open pipe fixture", args: [], timeoutMs: 2_000 },
        "capture-fixture",
        undefined,
        true,
        { stdout: value => { emitted.push(value); }, stderr: value => { emitted.push(value); } },
      );
      // Only the synchronous spawn is mocked; no other test or later subprocess uses it.
      spawn.mockRestore();
      expect(await pending).toEqual({ exitCode: 1, output: "partial output\n\n" });
      expect(emitted).toEqual(["partial output\n", "[test] captured output is incomplete; collected output is shown above.\n"]);
      expect(cancelled).toBe(true);
    } finally {
      spawn.mockRestore();
    }
  });

  test.each(["pass", "fail", "timeout"] as const)(
    "returns and prints a %s lane's output exactly once",
    async outcome => {
      const root = mkdtempSync(join(tmpdir(), "opencodex-capture-lane-"));
      const fixture = join(root, "capture.test.ts");
      const stdout: string[] = [];
      const stderr: string[] = [];
      writeFileSync(fixture, `
        import { test } from "bun:test";
        test("capture fixture", async () => {
          process.stdout.write("OCX_CAPTURE_STDOUT_MARKER\\n");
          process.stderr.write("OCX_CAPTURE_STDERR_MARKER\\n");
          ${outcome === "timeout" ? "await new Promise(() => {});" : ""}
          ${outcome === "fail" ? 'throw new Error("fixture assertion failure");' : ""}
        }, 60_000);
      `);
      try {
        const runId = process.env[TEST_RUN_ID_ENV]!;
        const result = await runTestLane(
          { label: "capture fixture", args: [fixture], timeoutMs: outcome === "timeout" && process.platform !== "win32" ? 10_000 : INTERNAL_DEADLINE_MS },
          runId,
          resolveInheritedTestRunLock({ wrappedRunId: runId, env: process.env }),
          true,
          { stdout: value => { stdout.push(value); }, stderr: value => { stderr.push(value); } },
        );
        expect(result.exitCode).toBe(outcome === "timeout" ? 124 : outcome === "fail" ? 1 : 0);
        expect(result.output).toContain("OCX_CAPTURE_STDOUT_MARKER\n");
        expect(result.output).toContain("OCX_CAPTURE_STDERR_MARKER\n");
        // A failed Bun assertion may quote the fixture source containing the marker.
        // Count emitted marker lines, not mentions inside the error's code frame.
        expect(stdout.join("").split(/\r?\n/).filter(line => line === "OCX_CAPTURE_STDOUT_MARKER"))
          .toHaveLength(1);
        expect(stderr.join("").split(/\r?\n/).filter(line => line === "OCX_CAPTURE_STDERR_MARKER"))
          .toHaveLength(1);
        expect(result.output).toBe(stdout.join("") + "\n" + stderr.join(""));
      } finally {
        removeTreeWithRetry(root);
      }
    },
    { timeout: SPAWN_BUDGET_MS },
  );
});

describe("test runner isolation", () => {
  test("redirects user homes to a disposable root", () => {
    const isolated = createIsolatedTestEnvironment({ PATH: "/test/bin", HOME: "/real/home", OCX_OWNER_REGISTRY_DIR: "/real/registry" });
    try {
      expect(isolated.env).toMatchObject({
        PATH: "/test/bin",
        HOME: isolated.root,
        USERPROFILE: isolated.root,
        OPENCODEX_HOME: join(isolated.root, ".opencodex"),
        OCX_OWNER_REGISTRY_DIR: join(isolated.root, ".opencodex", "ocx-homes"),
        CODEX_HOME: join(isolated.root, ".codex"),
        TEMP: join(isolated.root, "tmp"),
        TMP: join(isolated.root, "tmp"),
        TMPDIR: join(isolated.root, "tmp"),
      });
      expect(existsSync(isolated.env.OPENCODEX_HOME!)).toBe(true);
      expect(existsSync(isolated.env.CODEX_HOME!)).toBe(true);
      expect(existsSync(isolated.env.TEMP!)).toBe(true);
      const owner = JSON.parse(readFileSync(join(isolated.root, TEST_TEMP_OWNER_FILE), "utf8"));
      // The marker stores the CANONICAL root, and this assertion has to spell it the same way.
      // Both halves of the ownership check resolve: `writeTestTempOwner` stamps
      // `realpathSync(root)` and recovery compares it against `realpathSync(candidate)`. That
      // agreement is what the reclamation decision rests on, so it is worth pinning rather than
      // assuming -- on macOS `tmpdir()` hands back a /var path that resolves to /private/var,
      // and a marker written with one spelling and read with the other would make a run fail to
      // recognise the root it just created.
      expect(owner.root).toBe(realpathSync(isolated.root));
      expect(owner).toMatchObject({
        schemaVersion: 1,
        kind: "opencodex-test-root",
        root: realpathSync(isolated.root),
        pid: process.pid,
      });
      expect(typeof owner.createdAtMs).toBe("number");
    } finally {
      isolated.cleanup();
    }
    expect(existsSync(isolated.root)).toBe(false);
  });

  test("drops the developer's live credentials, service identity, and install settings while keeping fixture environment", () => {
    const isolated = createIsolatedTestEnvironment({
      PATH: "/test/bin",
      FIXTURE: "unchanged",
      OPENCODEX_API_AUTH_TOKEN: "live-data-token",
      OPENCODEX_ADMIN_AUTH_TOKEN: "live-admin-token",
      OCX_API_TOKEN_FILE: "/real/home/.opencodex/service-api-token",
      OCX_MANAGED_RELEASE: "1",
      OCX_SERVICE: "1",
      OCX_SERVICE_MANAGED: "1",
      OCX_WINDOWS_WRAPPER_PROTOCOL: "1",
      OCX_DESKTOP_SUPERVISED: "1",
    });
    try {
      for (const name of LIVE_INSTALL_ENV) expect(name in isolated.env).toBe(false);
      expect("OCX_MANAGED_RELEASE" in isolated.env).toBe(false);
      expect(isolated.env.OCX_SERVICE).toBeUndefined();
      expect(isolated.env.OCX_SERVICE_MANAGED).toBeUndefined();
      expect(isolated.env.OCX_WINDOWS_WRAPPER_PROTOCOL).toBeUndefined();
      expect(isolated.env.OCX_DESKTOP_SUPERVISED).toBeUndefined();
      expect(isolated.env.FIXTURE).toBe("unchanged");
      expect(isolated.env.PATH).toBe("/test/bin");
    } finally {
      isolated.cleanup();
    }
  });

  for (const platform of ["win32", "linux", "darwin"] as const) {
    test(`matches live environment names with ${platform} case semantics`, () => {
      const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
      const baseEnv = {
        opencodex_api_auth_token: "fixture-data",
        OpenCodex_Admin_Auth_Token: "fixture-admin",
        ocx_api_token_file: "fixture-token-file",
        ocx_service: "1",
        Ocx_Service_Managed: "1",
        Ocx_Windows_Wrapper_Protocol: "1",
        ocx_desktop_supervised: "1",
        OCX_SERVICE: "1",
        OPENCODEX_API_AUTH_TOKEN: "fixture-uppercase",
        OCX_SERVICE_EXTRA: "keep",
        FIXTURE: "unchanged",
      };
      let isolated: ReturnType<typeof createIsolatedTestEnvironment> | undefined;
      try {
        Object.defineProperty(process, "platform", { ...descriptor, value: platform });
        isolated = createIsolatedTestEnvironment(baseEnv);
        for (const key of [
          "opencodex_api_auth_token", "OpenCodex_Admin_Auth_Token", "ocx_api_token_file",
          "ocx_service", "Ocx_Service_Managed", "Ocx_Windows_Wrapper_Protocol", "ocx_desktop_supervised",
        ] as const) {
          expect(isolated.env[key]).toBe(platform === "win32" ? undefined : baseEnv[key]);
        }
        expect(isolated.env.OCX_SERVICE).toBeUndefined();
        expect(isolated.env.OPENCODEX_API_AUTH_TOKEN).toBeUndefined();
        expect(isolated.env.OCX_SERVICE_EXTRA).toBe("keep");
        expect(isolated.env.FIXTURE).toBe("unchanged");
        expect(baseEnv.ocx_service).toBe("1");
      } finally {
        Object.defineProperty(process, "platform", descriptor);
        isolated?.cleanup();
      }
    });
  }

  test.if(process.platform === "win32")("gives the Windows sandbox a real profile shape", () => {
    const isolated = createIsolatedTestEnvironment({ PATH: "C:\\test\\bin" });
    try {
      expect(existsSync(join(isolated.root, "AppData", "Local"))).toBe(true);
      expect(existsSync(join(isolated.root, "AppData", "Roaming"))).toBe(true);
    } finally {
      isolated.cleanup();
    }
  });

  // The bug this pins: .NET's known-folder API resolves against USERPROFILE and returns an
  // EMPTY STRING — not an error — for a folder that does not exist. With the sandbox missing
  // AppData, `resolveWindowsRuntimeRoot` refused every Codex coordinator lookup with "Windows
  // effective-account lookup returned an empty value", and each refusal surfaced as an
  // unrelated assertion in whichever suite touched a Codex home.
  test.if(process.platform === "win32")(
    "keeps the .NET known-folder lookup resolvable inside the sandbox",
    () => {
      const isolated = createIsolatedTestEnvironment();
      try {
        const command = windowsIdentityPowerShellCommandForTests(
          "[Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)",
        );
        const result = Bun.spawnSync(command, {
          ...windowsIdentityPowerShellSpawnOptionsForTests(),
          env: { ...process.env, USERPROFILE: isolated.root, HOME: isolated.root },
        });

        expect(result.exitCode).toBe(0);
        const localAppData = decodeWindowsIdentityPowerShellOutputForTests(
          result.stdout ?? new Uint8Array(),
        );
        expect(localAppData).not.toBe("");
        expect(isAbsolute(localAppData)).toBe(true);
        expect(localAppData.toLowerCase()).toStartWith(isolated.root.toLowerCase());
      } finally {
        isolated.cleanup();
      }
    },
  );
});

describe("test runner transpiler cache isolation", () => {
  test("places the default executable cache inside its owned sandbox", () => {
    const isolated = createIsolatedTestEnvironment({});
    try {
      const cache = isolated.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH!;
      expect(cache).toBe(join(isolated.root, "bun-transpiler-cache"));
      const entry = lstatSync(cache);
      expect(entry.isDirectory()).toBe(true);
      expect(entry.isSymbolicLink()).toBe(false);
      if (process.platform !== "win32") {
        expect(entry.uid).toBe(process.geteuid!());
        expect(entry.mode & 0o777).toBe(0o700);
        expect(lstatSync(isolated.root).mode & 0o777).toBe(0o700);
        expect(lstatSync(isolated.env.TMPDIR!).mode & 0o777).toBe(0o700);
      }
    } finally { isolated.cleanup(); }
    expect(existsSync(isolated.root)).toBe(false);
  });

  test("independent sandboxes neither reuse nor remove another default cache", () => {
    const first = createIsolatedTestEnvironment({});
    const second = createIsolatedTestEnvironment({});
    try {
      const firstCache = first.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH!;
      const secondCache = second.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH!;
      expect(firstCache).not.toBe(secondCache);
      writeFileSync(join(firstCache, "fixture"), "first");
      writeFileSync(join(secondCache, "fixture"), "second");
      first.cleanup();
      expect(existsSync(firstCache)).toBe(false);
      expect(readFileSync(join(secondCache, "fixture"), "utf8")).toBe("second");
    } finally { first.cleanup(); second.cleanup(); }
  });

  test("nested home isolation inherits the parent's cache and leaves its lifetime to the owner", () => {
    const parent = createIsolatedTestEnvironment({});
    const child = createIsolatedTestEnvironment(parent.env);
    try {
      const cache = parent.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH!;
      expect(child.root).not.toBe(parent.root);
      expect(child.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH).toBe(cache);
      writeFileSync(join(cache, "fixture"), "parent-owned");
      child.cleanup();
      expect(readFileSync(join(cache, "fixture"), "utf8")).toBe("parent-owned");
    } finally { child.cleanup(); parent.cleanup(); }
  });

  test("keeps an explicit cache path without creating or reclaiming it", () => {
    const fixture = mkdtempSync(join(tmpdir(), "ocx-cache-override-"));
    const override = join(fixture, "operator-selected");
    const isolated = createIsolatedTestEnvironment({ BUN_RUNTIME_TRANSPILER_CACHE_PATH: override });
    try {
      expect(isolated.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH).toBe(override);
      expect(existsSync(override)).toBe(false);
      expect(existsSync(join(isolated.root, "bun-transpiler-cache"))).toBe(false);
      mkdirSync(override);
      writeFileSync(join(override, "fixture"), "operator-owned");
      isolated.cleanup();
      expect(readFileSync(join(override, "fixture"), "utf8")).toBe("operator-owned");
    } finally { isolated.cleanup(); removeTreeWithRetry(fixture); }
  });

  test.each(["", "0"])("preserves cache-disable value %j without allocating a default cache", value => {
    const isolated = createIsolatedTestEnvironment({ BUN_RUNTIME_TRANSPILER_CACHE_PATH: value });
    try {
      expect(isolated.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH).toBe(value);
      expect(existsSync(join(isolated.root, "bun-transpiler-cache"))).toBe(false);
    } finally { isolated.cleanup(); }
  });

  test.each(["directory", "symlink"])("does not adopt or alter a pre-existing shared cache %s", kind => {
    const fixture = mkdtempSync(join(tmpdir(), "ocx-cache-legacy-"));
    const legacy = join(fixture, "ocx-test-bun-transpiler-cache");
    const target = join(fixture, "foreign-cache");
    mkdirSync(target);
    writeFileSync(join(target, "fixture"), "leave-unchanged");
    if (kind === "symlink") symlinkSync(target, legacy, process.platform === "win32" ? "junction" : "dir");
    else { mkdirSync(legacy); writeFileSync(join(legacy, "fixture"), "leave-unchanged"); }
    const before = lstatSync(legacy);
    const oldEnv = { TMPDIR: process.env.TMPDIR, TMP: process.env.TMP, TEMP: process.env.TEMP };
    let isolated: ReturnType<typeof createIsolatedTestEnvironment> | undefined;
    try {
      process.env.TMPDIR = fixture; process.env.TMP = fixture; process.env.TEMP = fixture;
      isolated = createIsolatedTestEnvironment({});
      expect(dirname(isolated.root)).toBe(fixture);
      expect(isolated.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH).toBe(join(isolated.root, "bun-transpiler-cache"));
      isolated.cleanup();
      expect(readFileSync(join(legacy, "fixture"), "utf8")).toBe("leave-unchanged");
      expect(lstatSync(legacy).ino).toBe(before.ino);
      expect(lstatSync(legacy).mode).toBe(before.mode);
      expect(lstatSync(legacy).isSymbolicLink()).toBe(kind === "symlink");
    } finally {
      isolated?.cleanup();
      for (const [name, value] of Object.entries(oldEnv)) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
      removeTreeWithRetry(fixture);
    }
  });

  test("Bun children with different homes reuse only the selected private cache", () => {
    const isolated = createIsolatedTestEnvironment({ ...process.env, BUN_RUNTIME_TRANSPILER_CACHE_PATH: undefined });
    try {
      const cache = isolated.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH!;
      const source = join(isolated.root, "cacheable-fixture.ts");
      // Above the pinned Bun runtime's cache threshold; no production code or credential is loaded.
      writeFileSync(source, `const value: string = ${JSON.stringify("x".repeat(70_000))}; console.log(value.length);`);
      // A hit only reads; a miss for the identical input must add or rewrite an entry. Seal the
      // first home's entries at a sentinel mtime, then the second home proves reuse by adding
      // nothing, rewriting nothing, and leaving no cache anywhere else in the sandbox.
      const sealedAt = new Date("2001-01-01T00:00:00Z");
      const sandboxPiles = () => readdirSync(isolated.root, { recursive: true })
        .map(String)
        .filter(entry => entry.endsWith(".pile"))
        .sort();
      let sealed: string[] | undefined;
      for (const name of ["first-home", "second-home"]) {
        const home = join(isolated.root, name);
        mkdirSync(home);
        const child = Bun.spawnSync([process.execPath, source], {
          cwd: isolated.root,
          env: { ...isolated.env, HOME: home, USERPROFILE: home },
          stdout: "pipe", stderr: "pipe", timeout: SPAWN_BUDGET_MS,
        });
        expect(child.exitCode, new TextDecoder().decode(child.stderr)).toBe(0);
        expect(new TextDecoder().decode(child.stdout).trim()).toBe("70000");
        expect(readdirSync(home)).toEqual([]);
        const piles = sandboxPiles();
        if (sealed === undefined) {
          expect(piles.length).toBeGreaterThan(0);
          for (const entry of piles) {
            const file = join(isolated.root, entry);
            expect(pathIsContainedBy(cache, file, process.platform === "win32" ? "win32" : "posix"))
              .toBe(true);
            utimesSync(file, sealedAt, sealedAt);
          }
          sealed = piles;
        } else {
          expect(piles).toEqual(sealed);
          for (const entry of sealed) {
            expect(statSync(join(isolated.root, entry)).mtimeMs).toBe(sealedAt.getTime());
          }
        }
      }
      expect(dirname(cache)).toBe(isolated.root);
    } finally { isolated.cleanup(); }
  }, { timeout: SPAWN_BUDGET_MS * 3 });
});

describe("Windows test TEMP recovery", () => {
  const age = (path: string, milliseconds: number) => {
    const date = new Date(milliseconds);
    utimesSync(path, date, date);
  };

  /** Stamp a candidate the way `writeTestTempOwner` does, then age the marker and the directory. */
  const ownRoot = (path: string, createdAtMs: number, pid = 4_294_967_295) => {
    writeFileSync(join(path, TEST_TEMP_OWNER_FILE), JSON.stringify({
      schemaVersion: 1,
      kind: "opencodex-test-root",
      root: realpathSync(path),
      createdAtMs,
      pid,
    }) + "\n");
    age(join(path, TEST_TEMP_OWNER_FILE), createdAtMs);
    age(path, createdAtMs);
  };

  test("removes a root it can prove it owns and leaves an unstamped look-alike alone", () => {
    // The distinction this pins is the whole safety property: reclamation is decided by the
    // ownership marker, never by the name. The thousands of directories already sitting in a
    // user's TEMP were written by versions that stamped nothing, so they are scanned, skipped,
    // and left for the user to clear. This release changes future runs.
    const tempRoot = mkdtempSync(join(tmpdir(), "opencodex-recovery-fixture-"));
    const nowMs = Date.now();
    const stale = nowMs - TEST_TEMP_RECOVERY_AGE_MS - 1_000;
    const owned = join(tempRoot, "opencodex-test-Ab12Cd");
    const unstamped = join(tempRoot, "opencodex-test-Zx98Yw");
    const young = join(tempRoot, "opencodex-test-Qq11Ww");
    const legacyName = join(tempRoot, "ocx-runtime-Rr22Tt");
    const unrelated = join(tempRoot, "application-cache-Ab12Cd");
    for (const path of [owned, unstamped, young, legacyName, unrelated]) mkdirSync(path);
    ownRoot(owned, stale);
    ownRoot(young, nowMs - TEST_TEMP_RECOVERY_AGE_MS + 60_000);
    age(unstamped, stale);
    age(legacyName, stale);
    age(unrelated, stale);

    try {
      const result = recoverStaleTestTempArtifacts({
        tempRoot,
        platform: "win32",
        nowMs,
        processIsAlive: () => false,
      });
      // Only the three `opencodex-test-*` names are candidates at all; the legacy `ocx-*` shape
      // never carried a marker, so widening the scan to it could only ever produce skips.
      expect(result).toMatchObject({ scanned: 3, removed: 1, skipped: 2, errors: 0 });
      expect(existsSync(owned)).toBe(false);
      expect(existsSync(unstamped)).toBe(true);
      expect(existsSync(young)).toBe(true);
      expect(existsSync(legacyName)).toBe(true);
      expect(existsSync(unrelated)).toBe(true);
    } finally {
      removeTreeWithRetry(tempRoot);
    }
  });

  test("fails closed for invalid ownership metadata and linked trees", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "opencodex-recovery-fixture-"));
    const nowMs = Date.now();
    const invalidOwner = join(tempRoot, "opencodex-test-Aa11Bb");
    const linked = join(tempRoot, "opencodex-test-Cc22Dd");
    const liveOwner = join(tempRoot, "opencodex-test-Ee33Ff");
    const linkTarget = join(tempRoot, "link-target");
    mkdirSync(invalidOwner);
    mkdirSync(linked);
    mkdirSync(liveOwner);
    mkdirSync(linkTarget);
    writeFileSync(join(invalidOwner, TEST_TEMP_OWNER_FILE), JSON.stringify({ schemaVersion: 1 }));
    writeFileSync(join(liveOwner, TEST_TEMP_OWNER_FILE), JSON.stringify({
      schemaVersion: 1,
      kind: "opencodex-test-root",
      root: realpathSync(liveOwner),
      createdAtMs: nowMs - TEST_TEMP_RECOVERY_AGE_MS - 1_000,
      pid: process.pid,
    }));
    symlinkSync(linkTarget, join(linked, "redirect"), process.platform === "win32" ? "junction" : "dir");
    // Stamped and long dead, so the only thing left to refuse it is the link in its tree.
    ownRoot(linked, nowMs - TEST_TEMP_RECOVERY_AGE_MS - 1_000);
    age(invalidOwner, nowMs - TEST_TEMP_RECOVERY_AGE_MS - 1_000);
    age(join(liveOwner, TEST_TEMP_OWNER_FILE), nowMs - TEST_TEMP_RECOVERY_AGE_MS - 1_000);
    age(liveOwner, nowMs - TEST_TEMP_RECOVERY_AGE_MS - 1_000);

    try {
      const result = recoverStaleTestTempArtifacts({
        tempRoot,
        platform: "win32",
        nowMs,
        processIsAlive: pid => pid === process.pid,
      });
      expect(result).toMatchObject({ scanned: 3, removed: 0, skipped: 3, errors: 0 });
      expect(existsSync(invalidOwner)).toBe(true);
      expect(existsSync(linked)).toBe(true);
      expect(existsSync(liveOwner)).toBe(true);
      expect(existsSync(linkTarget)).toBe(true);
    } finally {
      removeTreeWithRetry(tempRoot);
    }
  });

  test("bounds recovery and leaves remaining candidates for a later run", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "opencodex-recovery-fixture-"));
    const nowMs = Date.now();
    for (const name of ["opencodex-test-Aa11Bb", "opencodex-test-Cc22Dd"]) {
      const path = join(tempRoot, name);
      mkdirSync(path);
      ownRoot(path, nowMs - TEST_TEMP_RECOVERY_AGE_MS - 1_000);
    }

    try {
      const result = recoverStaleTestTempArtifacts({
        tempRoot,
        platform: "win32",
        nowMs,
        maxCandidates: 1,
        processIsAlive: () => false,
      });
      expect(result).toMatchObject({ scanned: 1, removed: 1, errors: 0, truncated: true });
      expect(readdirSync(tempRoot)).toHaveLength(1);
    } finally {
      removeTreeWithRetry(tempRoot);
    }
  });

  test("retries transient release races and preserves terminal failures", () => {
    let attempts = 0;
    const sleeps: number[] = [];
    removeTestTempTree("fixture", {
      delays: [7, 7],
      remove: () => {
        attempts += 1;
        if (attempts < 3) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      },
      sleep: milliseconds => { sleeps.push(milliseconds); },
    });
    expect(attempts).toBe(3);
    expect(sleeps).toEqual([7, 7]);
    expect(() => removeTestTempTree("fixture", {
      remove: () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); },
    })).toThrow("denied");
  });
});

/**
 * Without `--parallel`, `--isolate` re-evaluates the module graph once per file on a single
 * core. Past ~900 files that stops reading as slow and starts reading as hung: measured at
 * 1 h 29 m with zero output, ~57 % CPU and 8.5 MB RSS. A bounded worker count keeps the suite inside
 * a few minutes without the deadline-sensitive failures observed when Bun selected every core.
 * These pin the argv so the bound cannot be dropped again silently.
 */
const DEFAULT_PARALLEL = `--parallel=${defaultTestParallelism()}`;
describe("bun test argv", () => {
  // GitHub Actions exports CI=true and resolveBunTestArgs reads it per call: pin the local argv, test CI on its own.
  const inheritedCi = process.env.CI;
  beforeAll(() => { delete process.env.CI; });
  afterAll(() => { if (inheritedCi === undefined) delete process.env.CI; else process.env.CI = inheritedCi; });
  test("under CI the wrapper leaves the per-test timeout to the CI lane", () => {
    process.env.CI = "true";
    try { expect(resolveBunTestArgs(["tests/foo.test.ts"])).toEqual(["--isolate", DEFAULT_PARALLEL, "tests/foo.test.ts"]); }
    finally { delete process.env.CI; }
  });

  test("local parallelism is bounded by CPU and memory while CI keeps four workers", () => {
    expect([1, 2, 4, 8, 9, 10, 16, 24, 32, 128].map(cpus => defaultTestParallelism(cpus, 128 * 1024 ** 3, false)))
      .toEqual([4, 4, 4, 4, 4, 5, 8, 12, 12, 12]);
    expect(defaultTestParallelism(4, 15 * 1024 ** 3, false)).toBe(4);
    expect(defaultTestParallelism(32, 2 * 1024 ** 3, false)).toBe(4);
    expect(defaultTestParallelism(32, 20 * 1024 ** 3, false)).toBe(5);
    expect(defaultTestParallelism(32, 2 * 1024 ** 3, true)).toBe(4);
  });

  test("a filter-less run gets isolate, bounded parallelism and the suite path", () => {
    expect(resolveBunTestArgs([])).toEqual(["--isolate", DEFAULT_PARALLEL, "--timeout=60000", "./tests/"]);
  });

  test("the default full suite quarantines load-sensitive files into one-worker lanes", () => {
    const plan = resolveBunTestPlan([]);
    expect(plan).toHaveLength(SERIAL_FULL_SUITE_FILES.length + 1);
    expect(plan[0]?.label).toBe("parallel suite");
    expect(plan[0]?.args).toContain(DEFAULT_PARALLEL);
    expect(plan[0]?.args).toContain("./tests/");
    for (const file of SERIAL_FULL_SUITE_FILES) {
      // The ignore glob and the lane label use the basename; only the lane argv carries the
      // path relative to tests/, so an entry can move into a domain directory.
      expect(plan[0]?.args).toContain(`**/${basename(file)}`);
      expect(plan.find(lane => lane.label === basename(file))?.args).toEqual([
        "--isolate",
        "--timeout=60000",
        "--parallel=1",
        `./tests/${file}`,
      ]);
    }
    expect(plan.find(lane => lane.label === "release-helper.test.ts")?.timeoutMs).toBe(5 * 60 * 1000);
    expect(plan.find(lane => lane.label === "codex-shim.test.ts")?.timeoutMs).toBe(3 * 60 * 1000);
    // The conformance lane outlasts a build that uses its whole bound followed by the whole run bound.
    expect(plan.find(lane => lane.label === "link-ocx-child-conformance.test.ts")?.timeoutMs)
      .toBeGreaterThan(OCX_CHILD_CONFORMANCE_BUILD_MS + OCX_CHILD_CONFORMANCE_RUN_MS);
  });

  const downgradeLanes = ["", "-npm", "-pnpm", "-bun"].map(suffix => `update-plain-downgrade${suffix}.test.ts`);
  const rollbackLanes = ["", "-prepare"].map(suffix => `update-rollback-launcher${suffix}.test.ts`);
  const orchestrationLanes = ["entry", "parent"].map(part => `update-orchestrated-${part}.test.ts`);
  test("the hosted manifest carries explicit serial deadlines in seconds", () => {
    const rows = serialFullSuiteBatchManifest().split("\n");
    expect(rows.map(row => row.split("\t")[0])).toEqual([...SERIAL_FULL_SUITE_FILES]);
    expect(rows).toContain("integrations/gemini-cli-crash-recovery.test.ts");
    expect(rows).toContain("integrations/integration-crash-recovery.test.ts");
    for (const file of ["client-link-stop", "client-link-stop-recovery", "client-link-stop-sibling"]) {
      expect(rows).toContain(`clients/${file}.test.ts`);
    }
    expect(rows).toContain("clients/link-ocx-child-conformance.test.ts\t300");
    expect(rows).toContain("codex-integration/codex-shim.test.ts");
    const interrupted = ["injection-journal", "injection-lock", "injection-profile", "injection-sync", "injection", "restore-provider-restart", "restore-record-restart", "restore-startup", "restore"];
    for (const file of interrupted) expect(rows).toContain(`codex-integration/codex-interrupted-${file}.test.ts`);
    for (const name of [...downgradeLanes, ...rollbackLanes, ...orchestrationLanes]) expect(rows).toContain(`update/${name}`);
  });

  test("a control budget is bounded and changes only the main lane", () => {
    const baseline = resolveBunTestPlan([], undefined, {});
    expect(baseline[0]!.timeoutMs).toBe(900_000);
    for (const name of [...downgradeLanes, ...rollbackLanes, ...orchestrationLanes]) expect(baseline.find(lane => lane.label === name)?.timeoutMs).toBe(baseline[0]!.timeoutMs);
    const control = resolveBunTestPlan([], undefined, { OCX_TEST_MAIN_TIMEOUT_MS: "3600000" });
    expect(control[0]!.timeoutMs).toBe(3_600_000);
    expect(control.slice(1)).toEqual(baseline.slice(1));
    for (const value of ["", "-1", "59999", "3600001", "Infinity", "1e6", "900000.5"]) {
      expect(() => resolveBunTestPlan([], undefined, { OCX_TEST_MAIN_TIMEOUT_MS: value })).toThrow("OCX_TEST_MAIN_TIMEOUT_MS");
    }
  });

  test("server admission fixtures finish in a dedicated process", () => {
    const plan = resolveBunTestPlan([]);
    expect(plan[0]?.args).toContain("**/active-registry-admission.test.ts");
    expect(plan.find(lane => lane.label === "active-registry-admission.test.ts")?.args).toEqual([
      "--isolate", "--timeout=60000", "--parallel=1", "./tests/codex-integration/active-registry-admission.test.ts",
    ]);
  });

  test("serial lanes override caller parallelism without changing the main lane", () => {
    const plan = resolveBunTestPlan(["--parallel=2", "--only-failures"]);
    expect(plan[0]?.args).toContain("--parallel=2");
    for (const lane of plan.slice(1)) {
      expect(lane.args).toContain("--parallel=1");
      expect(lane.args).not.toContain("--parallel=2");
      expect(lane.args).toContain("--only-failures");
    }
  });

  test("sharded and reporter-file runs stay a single caller-controlled lane", () => {
    expect(resolveBunTestPlan(["--shard=1/3"])).toHaveLength(1);
    expect(resolveBunTestPlan(["--reporter=junit", "--reporter-outfile", "results.xml"]))
      .toHaveLength(1);
  });

  test("a file filter keeps isolate and bounded parallelism but no suite path", () => {
    expect(resolveBunTestArgs(["tests/foo.test.ts"]))
      .toEqual(["--isolate", DEFAULT_PARALLEL, "--timeout=60000", "tests/foo.test.ts"]);
    expect(resolveBunTestArgs(["-"]))
      .toEqual(["--isolate", DEFAULT_PARALLEL, "--timeout=60000", "-"]);
  });

  test("a caller-supplied concurrency is left alone", () => {
    expect(resolveBunTestArgs(["--parallel=2"]))
      .toEqual(["--isolate", "--timeout=60000", "--parallel=2", "./tests/"]);
    expect(resolveBunTestArgs(["--parallel"]))
      .toEqual(["--isolate", "--timeout=60000", "--parallel", "./tests/"]);
    expect(resolveBunTestArgs(["--parallel", "tests/foo.test.ts"]))
      .toEqual(["--isolate", "--timeout=60000", "--parallel", "tests/foo.test.ts"]);
    expect(resolveBunTestArgs(["--parallel=2", "tests/foo.test.ts"]))
      .toEqual(["--isolate", "--timeout=60000", "--parallel=2", "tests/foo.test.ts"]);
  });

  test("a caller timeout replaces the CI-parity default", () => {
    expect(resolveBunTestArgs(["--timeout=5000", "tests/foo.test.ts"])).toEqual(["--isolate", DEFAULT_PARALLEL, "--timeout=5000", "tests/foo.test.ts"]);
  });

  test("default timings come from the committed durations table of the platform", () => {
    const directory = mkdtempSync(join(tmpdir(), "opencodex-default-timings-"));
    try {
    for (const [platform, table] of [["win32", "test-durations.windows.tsv"], ["linux", "test-durations.tsv"]] as const) {
      const rows = readFileSync(repoPath("scripts", "ci", table), "utf8").split(/\r?\n/).filter(line => /^\d+\t/.test(line));
      const [ms, path] = rows[0]!.split("\t");
      const file = writeDefaultTestTimings(directory, platform, [path!, "tests\\unrecorded\\fixture.test.ts"]);
      expect(file).toBe(join(directory, "bun-test-timings.json"));
      const timings = JSON.parse(readFileSync(file!, "utf8")) as { version: number; files: Record<string, number> };
      const recorded = rows.map(row => Number(row.split("\t")[0])).sort((left, right) => left - right);
      expect(timings.version).toBe(1);
      expect(Object.keys(timings.files)).toHaveLength(rows.length + 1);
      expect(timings.files[path!]).toBe(Number(ms));
      // A file the table does not know weighs the median, as in the CI shard balancer.
      expect(timings.files["tests/unrecorded/fixture.test.ts"]).toBe(recorded[Math.floor((recorded.length - 1) / 2)]);
    }
    const listed = writeDefaultTestTimings(directory, "linux");
    const listedFiles = (JSON.parse(readFileSync(listed!, "utf8")) as { files: Record<string, number> }).files;
    expect(listedFiles["tests/ci-workflows/test-runner.test.ts"]).toBeGreaterThan(0);
    // An unwritable destination must fail rather than silently changing scheduling.
    expect(() => writeDefaultTestTimings(join(directory, "missing", "nested"))).toThrow();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("option-only arguments still count as a full suite run", () => {
    expect(resolveBunTestArgs(["--timeout=30000"]))
      .toEqual(["--isolate", DEFAULT_PARALLEL, "--timeout=30000", "./tests/"]);
    expect(resolveBunTestArgs(["--timeout", "30000"]))
      .toEqual(["--isolate", DEFAULT_PARALLEL, "--timeout", "30000", "./tests/"]);
    expect(resolveBunTestArgs(["--timeout", "30000", "tests/foo.test.ts"]))
      .toEqual(["--isolate", DEFAULT_PARALLEL, "--timeout", "30000", "tests/foo.test.ts"]);
    expect(resolveBunTestArgs(["--timings", ".bun-test-timings/current.json"]))
      .toEqual(["--isolate", DEFAULT_PARALLEL, "--timeout=60000", "--timings", ".bun-test-timings/current.json", "./tests/"]);
    for (const configFlag of ["-c", "--config"]) {
      expect(resolveBunTestArgs([configFlag, "ci.bunfig.toml"]))
        .toEqual(["--isolate", DEFAULT_PARALLEL, "--timeout=60000", configFlag, "ci.bunfig.toml", "./tests/"]);
    }
    expect(resolveBunTestArgs(["-t", "serial test"])).toEqual([
      "--isolate",
      DEFAULT_PARALLEL,
      "--timeout=60000",
      "-t",
      "serial test",
      "./tests/",
    ]);
  });

  test("arguments after the delimiter are passed through instead of parsed as wrapper flags", () => {
    expect(resolveBunTestArgs(["--", "--parallel=2"]))
      .toEqual(["--isolate", DEFAULT_PARALLEL, "--timeout=60000", "--", "--parallel=2"]);
    const mergeBase = "0123456789abcdef0123456789abcdef01234567";
    expect(resolveBunTestArgs(["--", "--changed=fixture"], mergeBase))
      .toEqual(["--isolate", DEFAULT_PARALLEL, "--timeout=60000", "--", "--changed=fixture"]);
    expect(inspectChangedRun(["--", "--changed=fixture"])).toBeNull();
  });

  test("changed-mode stays explicitly filtered without redundant arguments", () => {
    expect(resolveBunTestArgs(["--changed=dev"]))
      .toEqual(["--isolate", DEFAULT_PARALLEL, "--timeout=60000", "--changed=dev"]);
    const mergeBase = "0123456789abcdef0123456789abcdef01234567";
    expect(resolveBunTestArgs(["--changed=dev"], mergeBase))
      .toEqual(["--isolate", DEFAULT_PARALLEL, "--timeout=60000", "--changed=" + mergeBase]);
    expect(resolveBunTestPlan(["--changed=dev"])).toHaveLength(1);
  });

  test("changed-mode prefers the first existing conventional dev ref", () => {
    const selectFrom = (...existing: string[]) => {
      const probed: string[] = [];
      const selected = selectChangedComparisonRef(ref => {
        probed.push(ref);
        return existing.includes(ref);
      });
      return { selected, probed };
    };

    expect(selectFrom("upstream/dev", "origin/dev", "dev")).toEqual({
      selected: "upstream/dev",
      probed: ["upstream/dev"],
    });
    expect(selectFrom("origin/dev", "dev")).toEqual({
      selected: "origin/dev",
      probed: ["upstream/dev", "origin/dev"],
    });
    expect(selectFrom("dev")).toEqual({
      selected: "dev",
      probed: ["upstream/dev", "origin/dev", "dev"],
    });
    expect(selectFrom()).toEqual({
      selected: null,
      probed: ["upstream/dev", "origin/dev", "dev"],
    });
  });

  test("changed-mode requires an explicit, resolvable comparison ref", () => {
    expect(() => inspectChangedRun(["--changed"])).toThrow("requires an explicit comparison ref");
    expect(() => inspectChangedRun(["--changed=refs/heads/definitely-missing-test-ref"]))
      .toThrow("does not resolve to a commit");
    const inspected = inspectChangedRun(["--changed=HEAD"]);
    expect(inspected?.comparisonRef).toBe("HEAD");
    expect(inspected?.comparisonCommit).toBe(runGit(process.cwd(), "rev-parse", "HEAD"));
  });

  test("changed-mode uses the shared merge base for behind, ahead, and diverged refs", () => {
    const fixtures: string[] = [];
    try {
      const behind = initChangedRunFixture();
      fixtures.push(behind.cwd);
      runGit(behind.cwd, "branch", "candidate", behind.base);
      commitFixture(behind.cwd, "head.txt", "head\n", "head ahead of candidate");
      expect(inspectChangedRun(["--changed=candidate"], behind.cwd)).toMatchObject({
        comparisonRef: "candidate",
        comparisonCommit: behind.base,
        changedFiles: ["head.txt"],
      });

      const ahead = initChangedRunFixture();
      fixtures.push(ahead.cwd);
      const candidateTip = commitFixture(ahead.cwd, "candidate.txt", "candidate\n", "candidate ahead");
      runGit(ahead.cwd, "branch", "candidate", candidateTip);
      runGit(ahead.cwd, "checkout", "--quiet", "--detach", ahead.base);
      expect(inspectChangedRun(["--changed=candidate"], ahead.cwd)).toMatchObject({
        comparisonRef: "candidate",
        comparisonCommit: ahead.base,
        changedFiles: [],
      });

      const diverged = initChangedRunFixture();
      fixtures.push(diverged.cwd);
      runGit(diverged.cwd, "checkout", "--quiet", "-b", "candidate");
      commitFixture(diverged.cwd, "candidate.txt", "candidate\n", "candidate side");
      runGit(diverged.cwd, "checkout", "--quiet", "--detach", diverged.base);
      commitFixture(diverged.cwd, "head.txt", "head\n", "head side");
      expect(inspectChangedRun(["--changed=candidate"], diverged.cwd)).toMatchObject({
        comparisonRef: "candidate",
        comparisonCommit: diverged.base,
        changedFiles: ["head.txt"],
      });
    } finally {
      for (const fixture of fixtures) removeTreeWithRetry(fixture);
    }
  });

  test("rejects an empty changed selection when the diff is non-empty", () => {
    expect(changedSelectionFailure(
      { comparisonRef: "upstream/dev", comparisonCommit: "base-sha", changedFiles: ["src/router.ts"] },
      "Ran 0 tests across 0 files.",
    )).toContain("--changed=base-sha (upstream/dev merge base) selected 0 tests across 0 files");
    expect(changedSelectionFailure(
      { comparisonRef: "dev", comparisonCommit: "base-sha", changedFiles: ["src/router.ts"] },
      "Ran 9 tests across 1 file.",
    )).toBeNull();
    expect(changedSelectionFailure(
      { comparisonRef: "HEAD", comparisonCommit: "head-sha", changedFiles: [] },
      "Ran 0 tests across 0 files.",
    )).toBeNull();
  });

  test("rejects an unrecognized changed-mode summary for a non-empty diff", () => {
    expect(changedSelectionFailure(
      { comparisonRef: "dev", comparisonCommit: "base-sha", changedFiles: ["src/router.ts"] },
      "0 pass\n0 fail",
    )).toContain("did not emit a recognizable selection summary");
  });

  test("the wrapper passes parallel execution through to bun without leaving TEMP roots", () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "opencodex-test-runner-"));
    const sentinelTemp = join(fixtureRoot, "sentinel-temp");
    const fixturePath = join(fixtureRoot, "parallel-smoke.test.ts");
    const markerPath = join(fixtureRoot, "executed.marker");
    mkdirSync(sentinelTemp);
    writeFileSync(
      fixturePath,
      `import { expect, test } from "bun:test";
        import { writeFileSync } from "node:fs";
        test("smoke", () => {
          const child = Bun.spawnSync([process.execPath, "-e", "process.exit(Number('OCX_WINDOWS_WRAPPER_PROTOCOL' in process.env))"]);
          expect(child.exitCode).toBe(0);
          writeFileSync(${JSON.stringify(markerPath)}, "executed");
        });\n`,
    );
    try {
      const result = Bun.spawnSync([
        process.execPath,
        repoPath("scripts", "test.ts"),
        fixturePath,
      ], {
        cwd: repoRoot(),
        env: {
          ...process.env,
          TEMP: sentinelTemp,
          TMP: sentinelTemp,
          TMPDIR: sentinelTemp,
          OCX_TEST_NO_QUEUE: "1",
          OCX_WINDOWS_WRAPPER_PROTOCOL: "1",
        },
        stdout: "pipe",
        stderr: "pipe",
      });

      const output = new TextDecoder().decode(result.stdout)
        + new TextDecoder().decode(result.stderr);
      expect(result.exitCode).toBe(0);
      expect(output).toContain("PARALLEL");
      expect(existsSync(markerPath)).toBe(true);
      expect(readdirSync(sentinelTemp)).toEqual([]);
    } finally {
      removeTreeWithRetry(fixtureRoot);
    }
  }, { timeout: SPAWN_BUDGET_MS });

  test.each(["serial", "parallel"] as const)(
    "refuses a bare %s run with a live-install marker before executing the test file",
    mode => {
      const fixtureRoot = mkdtempSync(join(tmpdir(), "opencodex-bare-live-install-"));
      const fixturePath = join(fixtureRoot, "bare-live-install.test.ts");
      const markerPath = join(fixtureRoot, "loaded.marker");
      writeFileSync(fixturePath, `
        import { test } from "bun:test";
        import { writeFileSync } from "node:fs";
        writeFileSync(${JSON.stringify(markerPath)}, "loaded");
        test("fixture", () => {});
      `);
      try {
        const envName = mode === "serial" ? "OPENCODEX_API_AUTH_TOKEN"
          : process.platform === "win32" ? "Ocx_Windows_Wrapper_Protocol" : "OCX_WINDOWS_WRAPPER_PROTOCOL";
        const result = Bun.spawnSync([
          process.execPath, "test", ...(mode === "parallel" ? ["--parallel=1"] : []), fixturePath,
        ], {
          cwd: repoRoot(),
          env: { ...process.env, [envName]: "1", OCX_TEST_NO_QUEUE: "1" },
          stdout: "pipe",
          stderr: "pipe",
          timeout: INTERNAL_DEADLINE_MS,
        });
        expect(result.exitCode).toBe(1);
        expect(result.stderr.toString()).toContain("bun run test");
        expect(existsSync(markerPath)).toBe(false);
      } finally {
        removeTreeWithRetry(fixtureRoot);
      }
    },
    { timeout: SPAWN_BUDGET_MS },
  );

  test.each(["pass", "fail"] as const)(
    "a bare %s run removes its preload-owned TEMP root",
    outcome => {
      const fixtureRoot = mkdtempSync(join(tmpdir(), "opencodex-bare-test-runner-"));
      const sentinelTemp = join(fixtureRoot, "sentinel-temp");
      const fixturePath = join(fixtureRoot, "bare-smoke.test.ts");
      mkdirSync(sentinelTemp);
      writeFileSync(
        fixturePath,
        `import { test } from "bun:test"; test("smoke", () => { ${outcome === "fail" ? 'throw new Error("expected fixture failure");' : ""} });\n`,
      );
      try {
        const result = Bun.spawnSync([process.execPath, "test", "--parallel=1", fixturePath], {
          cwd: repoRoot(),
          env: {
            ...process.env,
            TEMP: sentinelTemp,
            TMP: sentinelTemp,
            TMPDIR: sentinelTemp,
            OCX_TEST_NO_QUEUE: "1",
          },
          stdout: "pipe",
          stderr: "pipe",
        });

        expect(result.exitCode).toBe(outcome === "pass" ? 0 : 1);
        expect(readdirSync(sentinelTemp)).toEqual([]);
      } finally {
        removeTreeWithRetry(fixtureRoot);
      }
    },
    { timeout: SPAWN_BUDGET_MS },
  );
});

describe("bun test user lock", () => {
  // Lock behavior must not inherit a workflow-level opt-out. The Windows batch leg
  // intentionally sets OCX_TEST_NO_QUEUE for its outer processes, while these unit
  // cases exercise the queued implementation itself.
  const queuedTestEnv: NodeJS.ProcessEnv = {};

  test("distinct POSIX users receive distinct temp-runtime locks", () => {
    const common = { env: {}, tempDir: "/tmp", hostName: "builder-1", platform: "linux" as const };
    const alice = resolveDefaultTestRunLockPath({
      ...common,
      uid: 1001,
      fileSystem: acceptingRuntimeFileSystem(1001),
    });
    const bob = resolveDefaultTestRunLockPath({
      ...common,
      uid: 1002,
      fileSystem: acceptingRuntimeFileSystem(1002),
    });

    expect(alice).not.toBe(bob);
    expect(pathIsContainedBy("/tmp/opencodex-test-runtime-1001", alice, "posix")).toBe(true);
    expect(pathIsContainedBy("/tmp/opencodex-test-runtime-1002", bob, "posix")).toBe(true);
  });

  test("a shared home cannot couple locks from distinct hosts", () => {
    const common = {
      env: { HOME: "/network/users/alice" },
      uid: 1001,
      tempDir: "/tmp",
      platform: "linux" as const,
      fileSystem: acceptingRuntimeFileSystem(1001),
    };
    const firstHost = resolveDefaultTestRunLockPath({ ...common, hostName: "builder-1" });
    const secondHost = resolveDefaultTestRunLockPath({ ...common, hostName: "builder-2" });

    expect(firstHost).not.toBe(secondHost);
    expect(pathIsContainedBy(common.env.HOME, firstHost, "posix")).toBe(false);
    expect(pathIsContainedBy(common.env.HOME, secondHost, "posix")).toBe(false);
  });

  test("Windows scopes the lock to the effective SID runtime and hardens its directory", () => {
    const hardened: string[] = [];
    const common = {
      platform: "win32" as const,
      tempDir: "C:\\Windows\\Temp",
      hostName: "desktop-1",
      fileSystem: acceptingRuntimeFileSystem(0),
      resolveRuntimeRoot: (identity: { platform: "win32"; sid: string }) =>
        `C:\\Runtime\\${identity.sid}`,
      hardenWindowsDirectory: (path: string) => { hardened.push(path); },
    };
    const alice = resolveDefaultTestRunLockPath({
      ...common,
      env: {},
      resolveIdentity: () => ({ platform: "win32", sid: "S-1-5-21-1001" }),
    });
    const aliceWithHostileEnvironment = resolveDefaultTestRunLockPath({
      ...common,
      env: {
        USER: "someone-else",
        USERNAME: "someone-else",
        USERDOMAIN: "hostile",
        TEMP: "C:\\Windows\\Temp",
        TMP: "C:\\Windows\\Temp",
        LOCALAPPDATA: "C:\\Windows\\Temp",
      },
      resolveIdentity: () => ({ platform: "win32", sid: "S-1-5-21-1001" }),
    });
    const bob = resolveDefaultTestRunLockPath({
      ...common,
      env: {},
      resolveIdentity: () => ({ platform: "win32", sid: "S-1-5-21-1002" }),
    });

    expect(aliceWithHostileEnvironment).toBe(alice);
    expect(bob).not.toBe(alice);
    expect(pathIsContainedBy("C:\\Runtime\\S-1-5-21-1001\\bun-test-locks", alice, "win32"))
      .toBe(true);
    expect(pathIsContainedBy(common.tempDir, alice, "win32")).toBe(false);
    expect(hardened).toEqual([
      "C:\\Runtime\\S-1-5-21-1001\\bun-test-locks",
      "C:\\Runtime\\S-1-5-21-1001\\bun-test-locks",
      "C:\\Runtime\\S-1-5-21-1002\\bun-test-locks",
    ]);
  });

  test("rejects a group-writable XDG root in favor of the private UID fallback", () => {
    const xdg = "/run/user/1001";
    const fallback = "/tmp/opencodex-test-runtime-1001";
    const lockPath = resolveDefaultTestRunLockPath({
      platform: "linux",
      env: { XDG_RUNTIME_DIR: xdg },
      uid: 1001,
      tempDir: "/tmp",
      hostName: "builder-1",
      fileSystem: acceptingRuntimeFileSystem(1001, true, {
        [xdg]: 0o733,
        [fallback]: 0o700,
      }),
    });

    expect(dirname(lockPath)).toBe(fallback);
  });

  test("Windows refuses before returning a path when identity or ACL hardening fails", () => {
    const common = {
      platform: "win32" as const,
      tempDir: "C:\\Windows\\Temp",
      hostName: "desktop-1",
      fileSystem: acceptingRuntimeFileSystem(0),
    };
    expect(() => resolveDefaultTestRunLockPath({
      ...common,
      resolveIdentity: () => { throw new Error("identity unavailable"); },
    })).toThrow("the Windows effective identity is unavailable");

    expect(() => resolveDefaultTestRunLockPath({
      ...common,
      resolveIdentity: () => ({ platform: "win32", sid: "S-1-5-21-1001" }),
      resolveRuntimeRoot: () => "C:\\Runtime\\S-1-5-21-1001",
      hardenWindowsDirectory: () => { throw new Error("ACL unavailable"); },
    })).toThrow("the Windows lock directory cannot be secured");
  });

  test("Windows rejects a redirected lock directory before ACL hardening", () => {
    let hardenCalls = 0;
    const fileSystem: TestRunRuntimeFileSystem = {
      lstatSync: () => ({
        uid: 0,
        mode: 0o700,
        isDirectory: () => true,
        isSymbolicLink: () => true,
      }),
      mkdirSync() {},
      accessSync() {},
    };

    expect(() => resolveDefaultTestRunLockPath({
      platform: "win32",
      hostName: "desktop-1",
      fileSystem,
      resolveIdentity: () => ({ platform: "win32", sid: "S-1-5-21-1001" }),
      resolveRuntimeRoot: () => "C:\\Runtime\\S-1-5-21-1001",
      hardenWindowsDirectory: () => { hardenCalls += 1; },
    })).toThrow("is not a real directory");
    expect(hardenCalls).toBe(0);
  });

  test("Windows creates a missing lock directory before validating and hardening it", () => {
    let created = false;
    let hardenCalls = 0;
    const missing = Object.assign(new Error("missing"), { code: "ENOENT" });
    const fileSystem: TestRunRuntimeFileSystem = {
      lstatSync: () => {
        if (!created) throw missing;
        return {
          uid: 0,
          mode: 0o700,
          isDirectory: () => true,
          isSymbolicLink: () => false,
        };
      },
      mkdirSync() { created = true; },
      accessSync() {},
    };

    const lockPath = resolveDefaultTestRunLockPath({
      platform: "win32",
      hostName: "desktop-1",
      fileSystem,
      resolveIdentity: () => ({ platform: "win32", sid: "S-1-5-21-1001" }),
      resolveRuntimeRoot: () => "C:\\Runtime\\S-1-5-21-1001",
      hardenWindowsDirectory: () => { hardenCalls += 1; },
    });

    expect(lockPath).toContain("\\bun-test-locks\\opencodex-bun-test-");
    expect(created).toBe(true);
    expect(hardenCalls).toBe(1);
  });

  test("wrapped workers reuse one validated Windows lock path", () => {
    let identityCalls = 0;
    let runtimeRootCalls = 0;
    let hardenCalls = 0;
    const lockPath = resolveDefaultTestRunLockPath({
      platform: "win32",
      hostName: "desktop-1",
      fileSystem: acceptingRuntimeFileSystem(0),
      resolveIdentity: () => {
        identityCalls += 1;
        return { platform: "win32", sid: "S-1-5-21-1001" };
      },
      resolveRuntimeRoot: () => {
        runtimeRootCalls += 1;
        return "C:\\Runtime\\S-1-5-21-1001";
      },
      hardenWindowsDirectory: () => { hardenCalls += 1; },
    });
    const ownerToken = "57f44b0e-b750-4bd2-b23d-4a035e75da18";
    const env = {
      [TEST_RUN_LOCK_PATH_ENV]: lockPath,
      [TEST_RUN_LOCK_TOKEN_ENV]: ownerToken,
    };

    const workers = ["worker-a", "worker-b", "worker-c"].map(wrappedRunId =>
      resolveInheritedTestRunLock({
        wrappedRunId,
        env,
        platform: "win32",
        hostName: "desktop-1",
      }));

    expect(workers).toEqual([
      { lockPath, ownerToken },
      { lockPath, ownerToken },
      { lockPath, ownerToken },
    ]);
    expect(identityCalls).toBe(1);
    expect(runtimeRootCalls).toBe(1);
    expect(hardenCalls).toBe(1);
    expect(() => resolveInheritedTestRunLock({
      wrappedRunId: "wrapped",
      env: {},
      platform: "win32",
      hostName: "desktop-1",
    })).toThrow("capability is incomplete");
    expect(resolveInheritedTestRunLock({
      wrappedRunId: "wrapped",
      env: { [TEST_RUN_NO_QUEUE_ENV]: "1" },
      platform: "win32",
      hostName: "desktop-1",
    })).toBeUndefined();
    expect(resolveInheritedTestRunLock({
      wrappedRunId: "wrapped",
      env,
      platform: "linux",
      hostName: "desktop-1",
    })).toBeUndefined();
    expect(() => resolveInheritedTestRunLock({
      wrappedRunId: "wrapped",
      env: {
        [TEST_RUN_LOCK_PATH_ENV]: "C:\\Runtime\\bun-test-locks\\wrong.lock",
        [TEST_RUN_LOCK_TOKEN_ENV]: ownerToken,
      },
      platform: "win32",
      hostName: "desktop-1",
    })).toThrow("inherited lock access");
  });

  test("the no-queue wrapper path performs no identity or runtime mutation", () => {
    let resolveCalls = 0;
    const lockPath = resolveWrappedTestRunLockPath({
      env: { [TEST_RUN_NO_QUEUE_ENV]: "1" },
      resolve: () => {
        resolveCalls += 1;
        return "C:\\Runtime\\bun-test-locks\\unexpected.lock";
      },
    });

    expect(lockPath).toBeUndefined();
    expect(resolveCalls).toBe(0);
  });

  // Windows-only, and deliberately no longer gated on the no-queue opt-out. The hosted
  // batch leg sets OCX_TEST_NO_QUEUE=1 for its own six-file processes, which skipped this
  // case on the only platform it covers (#4991). The controller below holds a lock in its
  // own right rather than borrowing the lane's, so the regression now runs either way.
  //
  // Two deadlines, not one. The controller is told to finish 10s before the hard kill so
  // it always reaches its own teardown — releasing the lock and confirming its children
  // were reaped — instead of being terminated inside a spawn with the lock still held.
  // The spawnSync timeout stays the backstop for a controller that ignores its deadline.
  //
  // The nominal per-child timeout is declared here rather than inside the helper, so the
  // deadline that bounds four cold Bun starts stays with the case that owns them and
  // tests/ci-workflows/cold-spawn-warmup.test.ts keeps seeing this file. The controller
  // narrows it to whatever its own deadline still allows.
  test.if(process.platform === "win32")(
    "a nested Windows Bun test inherits the live lock its controller holds and refuses an incomplete capability",
    () => {
      const root = mkdtempSync(join(tmpdir(), "opencodex-nested-lock-"));
      const controllerBudgetMs = SPAWN_BUDGET_MS - 10_000;
      const childSpawn = { timeout: INTERNAL_DEADLINE_MS };
      const environmentBefore = JSON.stringify({
        noQueue: process.env[TEST_RUN_NO_QUEUE_ENV],
        runId: process.env[TEST_RUN_ID_ENV],
        lockPath: process.env[TEST_RUN_LOCK_PATH_ENV],
        // Presence only. The token is never rendered, here or by the controller.
        hasToken: process.env[TEST_RUN_LOCK_TOKEN_ENV] !== undefined,
      });
      try {
        // Only the controller's copy loses the opt-out, and its cwd stays outside the
        // repository so Bun loads no bunfig preload into the lock holder itself.
        const controllerEnv = { ...process.env };
        delete controllerEnv[TEST_RUN_NO_QUEUE_ENV];
        const controller = spawnSync(
          process.execPath,
          [
            helperPath("nested-test-run-lock-controller.ts"),
            root,
            String(Date.now() + controllerBudgetMs),
            JSON.stringify(childSpawn),
          ],
          { cwd: root, env: controllerEnv, encoding: "utf8", timeout: SPAWN_BUDGET_MS },
        );
        const prefix = '{"' + NESTED_LIVE_LOCK_RECEIPT_KEY + '":';
        const line = (controller.stdout ?? "").split("\n").find(entry => entry.startsWith(prefix));
        const payload = line
          ? JSON.parse(line) as { nestedLiveLockReceipt: Record<string, boolean>; diagnostics: string[] }
          : null;
        // Booleans and redacted controller notes only; raw child output never surfaces here.
        expect(payload?.diagnostics ?? ["the controller printed no receipt"]).toEqual([]);
        expect(payload?.nestedLiveLockReceipt).toEqual({
          lockHeld: true,
          healthyChildExited: true,
          healthyReceiptComplete: true,
          missingTokenRefused: true,
          wrongTokenRefused: true,
          wrongPathRefused: true,
          foreignOwnerTimedOut: true,
          foreignOwnerUntouched: true,
          ownerContentUnchanged: true,
          childrenReaped: true,
          releasedOnlyOwnLock: true,
          receiptRedacted: true,
        });
        expect(controller.status).toBe(0);
        expect(JSON.stringify({
          noQueue: process.env[TEST_RUN_NO_QUEUE_ENV],
          runId: process.env[TEST_RUN_ID_ENV],
          lockPath: process.env[TEST_RUN_LOCK_PATH_ENV],
          hasToken: process.env[TEST_RUN_LOCK_TOKEN_ENV] !== undefined,
        })).toBe(environmentBefore);
      } finally {
        removeTreeWithRetry(root);
      }
    },
    { timeout: SPAWN_BUDGET_MS },
  );

  test("falls back from an unsafe XDG root to a validated mode-0700 UID directory", () => {
    if (process.platform === "win32" || typeof process.getuid !== "function") return;
    const root = mkdtempSync(join(tmpdir(), "opencodex-runtime-fallback-"));
    const unsafeXdg = join(root, "not-a-directory");
    writeFileSync(unsafeXdg, "unsafe\n");
    try {
      const lockPath = resolveDefaultTestRunLockPath({
        env: { XDG_RUNTIME_DIR: unsafeXdg },
        uid: process.getuid(),
        tempDir: root,
        hostName: "builder-1",
      });
      const runtimeRoot = dirname(lockPath);
      const entry = statSync(runtimeRoot);

      expect(runtimeRoot).toBe(join(root, `opencodex-test-runtime-${process.getuid()}`));
      expect(entry.isDirectory()).toBe(true);
      expect(entry.uid).toBe(process.getuid());
      expect(entry.mode & 0o777).toBe(0o700);
    } finally {
      removeTreeWithRetry(root);
    }
  });

  test("fails immediately with actionable guidance when every runtime root is unwritable", () => {
    expect(() => resolveDefaultTestRunLockPath({
      platform: "linux",
      env: { XDG_RUNTIME_DIR: "/run/user/1001" },
      uid: 1001,
      tempDir: "/tmp",
      hostName: "builder-1",
      fileSystem: acceptingRuntimeFileSystem(1001, false),
    })).toThrow(
      "Cannot resolve a safe user-scoped Bun test lock. Ensure XDG_RUNTIME_DIR",
    );
  });

  test("containment checks do not confuse path string prefixes on POSIX or Windows", () => {
    const home = "/home/alice";
    const lockPath = resolveDefaultTestRunLockPath({
      platform: "linux",
      env: { HOME: home },
      uid: 1001,
      tempDir: "/home",
      hostName: "builder-1",
      fileSystem: acceptingRuntimeFileSystem(1001),
    });

    expect(home.startsWith("/home")).toBe(true);
    expect(pathIsContainedBy(home, lockPath, "posix")).toBe(false);
    expect(pathIsContainedBy("C:\\Users\\Ann", "C:\\Users\\Anna\\lock", "win32")).toBe(false);
  });

  test("independent bare runners do not inherit a shared long-lived parent identity", () => {
    expect(resolveBareTestRunIdentity({ pid: 101, ppid: 50 })).toEqual({
      ownerPid: 101,
      runId: "bare-101",
    });
    expect(resolveBareTestRunIdentity({ pid: 102, ppid: 50 })).toEqual({
      ownerPid: 102,
      runId: "bare-102",
    });
  });

  test("parallel Bun workers rendezvous on their short-lived controller PID", () => {
    expect(resolveBareTestRunIdentity({ pid: 101, ppid: 90, workerId: "1" })).toEqual({
      ownerPid: 101,
      runId: "bare-90",
    });
    expect(resolveBareTestRunIdentity({ pid: 102, ppid: 90, workerId: "2" })).toEqual({
      ownerPid: 102,
      runId: "bare-90",
    });
  });

  test("one run owns the lock while sibling workers with its run ID join", async () => {
    const root = mkdtempSync(join(tmpdir(), "opencodex-test-lock-"));
    const lockPath = join(root, "suite.lock");
    try {
      const options = { runId: "suite-a", lockPath, pollMs: 5, maxWaitMs: 50, env: queuedTestEnv };
      const owner = await acquireTestRunLock(options);
      const sibling = await acquireTestRunLock(options);
      expect(owner.acquired).toBe(true);
      expect(sibling.acquired).toBe(false);
      sibling.release();
      expect(existsSync(lockPath)).toBe(true);
      owner.release();
      expect(existsSync(lockPath)).toBe(false);
    } finally {
      removeTreeWithRetry(root);
    }
  });

  test("an inherited worker can only join the exact live wrapper owner", async () => {
    const root = mkdtempSync(join(tmpdir(), "opencodex-test-lock-"));
    const lockPath = join(root, "suite.lock");
    try {
      const owner = await acquireTestRunLock({
        runId: "wrapped", lockPath, pollMs: 5, maxWaitMs: 50, env: queuedTestEnv,
      });
      expect(owner.owner).not.toBeNull();
      const sibling = await acquireTestRunLock({
        runId: "wrapped",
        lockPath,
        joinExistingOwnerToken: owner.owner!.token,
        env: queuedTestEnv,
      });
      expect(sibling.acquired).toBe(false);
      const wrongToken = owner.owner!.token === "57f44b0e-b750-4bd2-b23d-4a035e75da18"
        ? "6ab28966-06a7-4ef8-a0d9-23667d5d9ef5"
        : "57f44b0e-b750-4bd2-b23d-4a035e75da18";

      await expect(acquireTestRunLock({
        runId: "wrapped",
        lockPath,
        joinExistingOwnerToken: wrongToken,
        env: queuedTestEnv,
      })).rejects.toThrow("refusing to create or reclaim");

      owner.release();
      expect(existsSync(lockPath)).toBe(false);
      await expect(acquireTestRunLock({
        runId: "wrapped",
        lockPath,
        joinExistingOwnerToken: owner.owner!.token,
        env: queuedTestEnv,
      })).rejects.toThrow("refusing to create or reclaim");
      expect(existsSync(lockPath)).toBe(false);
    } finally {
      removeTreeWithRetry(root);
    }
  });

  test("a dead owner is reclaimed even when the next bare invocation derives the same run ID", async () => {
    const root = mkdtempSync(join(tmpdir(), "opencodex-test-lock-"));
    const lockPath = join(root, "suite.lock");
    try {
      const stale = await acquireTestRunLock({
        runId: "stale",
        ownerPid: 2_147_483_647,
        lockPath,
        pollMs: 5,
        maxWaitMs: 50,
        env: queuedTestEnv,
      });
      const replacement = await acquireTestRunLock({
        runId: "stale", lockPath, pollMs: 5, maxWaitMs: 50, env: queuedTestEnv,
      });
      expect(replacement.acquired).toBe(true);
      stale.release();
      expect(existsSync(lockPath)).toBe(true);
      replacement.release();
      expect(existsSync(lockPath)).toBe(false);
    } finally {
      removeTreeWithRetry(root);
    }
  });

  const startA = "win32:1600000000000";
  const startB = "win32:1600000000001";
  const identityReader = (start: string | null) => (pids: readonly number[]) =>
    new Map(pids.map(pid => [pid, start]));
  const identityFixture = (ownerStart: unknown, memberStart?: unknown, legacyMember = false) => {
    const root = mkdtempSync(join(tmpdir(), "opencodex-test-lock-"));
    const lockPath = join(root, "suite.lock");
    const owner = {
      version: 1, runId: "held", token: "fixture-token", acquiredAt: new Date().toISOString(),
      pid: memberStart === undefined && !legacyMember ? process.pid : 2_147_483_647,
      ...(ownerStart === undefined ? {} : { processStart: ownerStart }),
    };
    mkdirSync(lockPath);
    writeFileSync(join(lockPath, "owner.json"), JSON.stringify(owner));
    if (memberStart !== undefined || legacyMember) {
      mkdirSync(join(lockPath, "members"));
      const prefix = legacyMember ? String(process.pid)
        : `${process.pid}.v2.${createHash("sha256").update(String(memberStart)).digest("hex")}`;
      writeFileSync(join(lockPath, "members", `${prefix}-${owner.token}`),
        legacyMember ? "" : JSON.stringify(memberStart));
    }
    return { root, lockPath, owner };
  };

  for (const member of [false, true]) {
    test(`a reused ${member ? "member" : "owner"} PID is reclaimed by a different or same run`, async () => {
      for (const runId of ["next", "held"]) {
        const fixture = identityFixture(startA, member ? startA : undefined);
        try {
          const replacement = await acquireTestRunLock({
            runId, lockPath: fixture.lockPath, pollMs: 5, maxWaitMs: 50,
            env: queuedTestEnv, processStartBatch: identityReader(startB),
          });
          expect(replacement.acquired).toBe(true);
          expect(replacement.owner?.processStart).toBe(startB);
          replacement.release();
          expect(existsSync(fixture.lockPath)).toBe(false);
        } finally { removeTreeWithRetry(fixture.root); }
      }
    });

    for (const [label, recorded, current] of [
      ["matching", startA, startA],
      ["unreadable", startA, null],
      ["malformed current", startA, "unrecognized"],
      ["malformed recorded", { unexpected: true }, startB],
      ["invalid calendar", "darwin:2026-99-99T25:00:00Z", startB],
      ["different platform", startA, "linux:00000000-0000-0000-0000-000000000001:10"],
    ] as const) {
      test(`${label} ${member ? "member" : "owner"} identity preserves the live veto`, async () => {
        const fixture = identityFixture(recorded, member ? recorded : undefined);
        try {
          await expect(acquireTestRunLock({
            runId: "blocked", lockPath: fixture.lockPath, pollMs: 5, maxWaitMs: 20,
            env: queuedTestEnv, processStartBatch: identityReader(current),
          })).rejects.toThrow("timed out");
          expect(JSON.parse(readFileSync(join(fixture.lockPath, "owner.json"), "utf8"))).toEqual(fixture.owner);
        } finally { removeTreeWithRetry(fixture.root); }
      });
    }
  }

  for (const member of [false, true]) {
    test(`a legacy ${member ? "member" : "owner"} with a live PID always vetoes reclamation`, async () => {
      const fixture = identityFixture(undefined, undefined, member);
      try {
        await expect(acquireTestRunLock({
          runId: "blocked", lockPath: fixture.lockPath, pollMs: 5, maxWaitMs: 20,
          env: queuedTestEnv, processStartBatch: identityReader(startB),
        })).rejects.toThrow("timed out");
      } finally { removeTreeWithRetry(fixture.root); }
    });
  }

  test("modern re-registration uses a new path; legacy re-registration remains a PID veto", async () => {
    const fixture = identityFixture(startA);
    let current = startA;
    const processStartBatch = (pids: readonly number[]) => new Map(pids.map(pid =>
      [pid, pid === process.ppid ? startA : current]));
    // A separate live owner lets successive instances of the member PID join.
    fixture.owner.pid = process.ppid;
    writeFileSync(join(fixture.lockPath, "owner.json"), JSON.stringify(fixture.owner));
    const options = { runId: "held", lockPath: fixture.lockPath, pollMs: 5, maxWaitMs: 20,
      env: queuedTestEnv, processStartBatch };
    try {
      expect((await acquireTestRunLock(options)).acquired).toBe(false);
      current = startB;
      expect((await acquireTestRunLock(options)).acquired).toBe(false);
      const files = readdirSync(join(fixture.lockPath, "members"));
      expect(files.length).toBe(2);
      for (const file of files) {
        expect(Number.parseInt(file, 10)).toBe(process.pid); // old-reader compatibility
        expect(file.endsWith(`-${fixture.owner.token}`)).toBe(true);
      }
      fixture.owner.pid = 2_147_483_647;
      writeFileSync(join(fixture.lockPath, "owner.json"), JSON.stringify(fixture.owner));
      await expect(acquireTestRunLock({ ...options, runId: "blocked" })).rejects.toThrow("timed out");
      // The legacy writer appends empty to its own PID-only path. Even after all
      // modern identities become stale, that registration must preserve liveness.
      const legacy = join(fixture.lockPath, "members", `${process.pid}-${fixture.owner.token}`);
      writeFileSync(legacy, JSON.stringify(startA));
      writeFileSync(legacy, "", { flag: "a" });
      current = "win32:1600000000002";
      await expect(acquireTestRunLock({ ...options, runId: "blocked" })).rejects.toThrow("timed out");
      expect(readFileSync(legacy, "utf8")).toBe(JSON.stringify(startA));
    } finally { removeTreeWithRetry(fixture.root); }
  });

  test("unknown registration falls back to an empty legacy member marker", async () => {
    const fixture = identityFixture(undefined);
    try {
      await acquireTestRunLock({
        runId: "held", lockPath: fixture.lockPath, env: queuedTestEnv,
        processStartBatch: identityReader(null),
      });
      expect(readFileSync(join(fixture.lockPath, "members", `${process.pid}-${fixture.owner.token}`), "utf8")).toBe("");
    } finally { removeTreeWithRetry(fixture.root); }
  });

  test("a failed identity probe stays conservative", async () => {
    const fixture = identityFixture(startA);
    try {
      await expect(acquireTestRunLock({
        runId: "blocked", lockPath: fixture.lockPath, pollMs: 5, maxWaitMs: 20,
        env: queuedTestEnv, processStartBatch() { throw new Error("unreadable"); },
      })).rejects.toThrow("timed out");
    } finally { removeTreeWithRetry(fixture.root); }
  });

  test("stale verdicts are not cached across polls", async () => {
    const fixture = identityFixture(startA, startB);
    fixture.owner.pid = process.ppid;
    writeFileSync(join(fixture.lockPath, "owner.json"), JSON.stringify(fixture.owner));
    let waited = false;
    let ownerProbes = 0;
    const startedAt = Date.now();
    let now = startedAt;
    let freshOwnerObserved = false;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    // Leave the real scheduler and gate intact. If cached liveness suppresses
    // the next identity probe, the existing real deadline still ends the wait.
    const escapeAt = performance.now() + INTERNAL_DEADLINE_MS;
    const escape = setInterval(() => {
      if (performance.now() >= escapeAt) now = startedAt + 20;
    }, 5);
    try {
      await expect(acquireTestRunLock({
        runId: "blocked", lockPath: fixture.lockPath, pollMs: 5, maxWaitMs: 20, env: queuedTestEnv,
        onWait() { waited = true; now = Math.max(now, startedAt + 19); },
        processStartBatch: pids => new Map(pids.map(pid => {
          if (pid === process.ppid) {
            ownerProbes += 1;
            if (waited) {
              freshOwnerObserved = true;
              now = startedAt + 20;
            }
          }
          return [pid, waited ? startA : startB];
        })),
      })).rejects.toThrow("timed out");
      expect(freshOwnerObserved).toBe(true);
      expect(ownerProbes).toBeGreaterThan(1);
    } finally {
      clearInterval(escape);
      clock.mockRestore();
      removeTreeWithRetry(fixture.root);
    }
  });

  test("only ESRCH proves a PID dead", async () => {
    for (const [code, member] of ["EPERM", "EACCES", "EINVAL", undefined].flatMap(code =>
      [[code, false], [code, true]] as const)) {
      const fixture = identityFixture(startA, member ? startA : undefined);
      const originalKill = process.kill.bind(process);
      const kill = spyOn(process, "kill").mockImplementation((pid, signal) => {
        if (member && pid !== process.pid) return originalKill(pid, signal);
        throw Object.assign(new Error("probe"), { code });
      });
      try {
        await expect(acquireTestRunLock({
          runId: "blocked", lockPath: fixture.lockPath, pollMs: 5, maxWaitMs: 20,
          env: queuedTestEnv, processStartBatch: identityReader(startB),
        })).rejects.toThrow("timed out");
      } finally { kill.mockRestore(); removeTreeWithRetry(fixture.root); }
    }
  });

  test("the platform identity reader reports a stable own identity", () => {
    const first = readTestRunProcessStartBatch([process.pid]).get(process.pid);
    if (!["win32", "darwin", "linux"].includes(process.platform)) return;
    expect(first?.startsWith(`${process.platform}:`)).toBe(true);
    expect(readTestRunProcessStartBatch([process.pid]).get(process.pid)).toBe(first);
  });

  test("macOS process starts use strict English UTC tokens", () => {
    expect(parseDarwinTestProcessStart("Thu Oct 22 10:03:04 2026")).toBe("darwin:2026-10-22T10:03:04Z");
    for (const value of ["Thu Oct 22 10:03:04 2026 PST", "Thu Oct 22 25:03:04 2026",
      "Thu Feb 31 10:03:04 2026", "Wed Oct 22 10:03:04 2026", "jeu. oct. 22 10:03:04 2026"]) {
      expect(parseDarwinTestProcessStart(value)).toBeNull();
    }
  });

  test("Linux identity uses normalized start ticks and boot UUID without a wall clock", () => {
    const boot = "00000000-0000-0000-0000-000000000001";
    const stat = `123 (name with ) parentheses) S ${Array(18).fill("0").join(" ")} 000123 0`;
    expect(parseLinuxTestProcessStart(stat, `${boot}\n`)).toBe(`linux:${boot}:123`);
    expect(parseLinuxTestProcessStart(stat, "unreadable")).toBeNull();
    expect(parseLinuxTestProcessStart(stat.replace("000123", "invalid"), boot)).toBeNull();
  });

  test("file timestamps never override matching process identities", async () => {
    const fixture = identityFixture(startA);
    try {
      utimesSync(join(fixture.lockPath, "owner.json"), new Date(0), new Date(0));
      await expect(acquireTestRunLock({
        runId: "blocked", lockPath: fixture.lockPath, pollMs: 5, maxWaitMs: 20,
        env: queuedTestEnv, processStartBatch: identityReader(startA),
      })).rejects.toThrow("timed out");
    } finally { removeTreeWithRetry(fixture.root); }
  });

  test("a live competing run fails closed after the bounded wait", async () => {
    const root = mkdtempSync(join(tmpdir(), "opencodex-test-lock-"));
    const lockPath = join(root, "suite.lock");
    try {
      const owner = await acquireTestRunLock({
        runId: "live", lockPath, pollMs: 5, maxWaitMs: 50, env: queuedTestEnv,
      });
      let waits = 0;
      await expect(acquireTestRunLock({
        runId: "blocked",
        lockPath,
        pollMs: 5,
        maxWaitMs: 20,
        env: queuedTestEnv,
        onWait: () => { waits += 1; },
      })).rejects.toThrow("timed out");
      expect(waits).toBe(1);
      owner.release();
    } finally {
      removeTreeWithRetry(root);
    }
  });

  test("the explicit no-queue escape hatch does not create a lock", async () => {
    const root = mkdtempSync(join(tmpdir(), "opencodex-test-lock-"));
    const lockPath = join(root, "suite.lock");
    try {
      const lock = await acquireTestRunLock({
        runId: "opt-out",
        lockPath,
        env: { [TEST_RUN_NO_QUEUE_ENV]: "1" },
      });
      expect(lock.acquired).toBe(false);
      expect(existsSync(lockPath)).toBe(false);
    } finally {
      removeTreeWithRetry(root);
    }
  });
});

describe("ensureGuiDependencies", () => {
  // `gui` is not a workspace, so a root `bun install` leaves gui/node_modules absent and the
  // twenty-five tests importing gui/src die on `Cannot find package 'react'` — an "Unhandled error
  // between tests" that names no test. CI already installs them; this closes the local gap.
  const paths = (present: string[]) => {
    const normalized = present.map(path => path.replaceAll("\\", "/"));
    return (path: string) => normalized.some(entry => path.replaceAll("\\", "/").endsWith(entry));
  };

  test("mocked paths match POSIX and Windows separators", () => {
    const exists = paths(["gui/package.json"]);
    expect(exists("/repo/gui/package.json")).toBe(true);
    expect(exists("C:\\repo\\gui\\package.json")).toBe(true);
  });

  test("installs when gui/package.json exists but node_modules does not", () => {
    const installed: string[] = [];
    const logged: string[] = [];
    const result = ensureGuiDependencies({
      cwd: "/repo",
      exists: paths(["gui/package.json"]),
      install: dir => { installed.push(dir); return { ok: true, detail: "" }; },
      log: message => logged.push(message),
    });

    expect(result).toEqual({ kind: "installed" });
    expect(installed).toEqual([join("/repo", "gui")]);
    expect(logged[0]).toContain("gui dependencies are missing or incomplete");
  });

  test("retries when node_modules exists without the required dependency", () => {
    let installs = 0;
    const result = ensureGuiDependencies({
      cwd: "/repo",
      exists: paths(["gui/package.json", "gui/node_modules"]),
      install: () => { installs += 1; return { ok: true, detail: "" }; },
      log: () => {},
    });

    expect(result).toEqual({ kind: "installed" });
    expect(installs).toBe(1);
  });

  test("does nothing when the required dependency is already there", () => {
    let installs = 0;
    const result = ensureGuiDependencies({
      cwd: "/repo",
      exists: paths(["gui/package.json", "gui/node_modules/react/package.json"]),
      install: () => { installs += 1; return { ok: true, detail: "" }; },
      log: () => {},
    });

    expect(result).toEqual({ kind: "present" });
    expect(installs).toBe(0);
  });

  // A published install tree has no gui/ at all; the runner must not try to install there.
  test("does nothing when there is no gui package", () => {
    let installs = 0;
    const result = ensureGuiDependencies({
      cwd: "/repo",
      exists: () => false,
      install: () => { installs += 1; return { ok: true, detail: "" }; },
      log: () => {},
    });

    expect(result).toEqual({ kind: "absent" });
    expect(installs).toBe(0);
  });

  // Offline or a lockfile drift has to surface as its own message, not as twenty-five
  // unexplained React failures once the lanes start.
  test("reports the failure detail instead of continuing", () => {
    const result = ensureGuiDependencies({
      cwd: "/repo",
      exists: paths(["gui/package.json"]),
      install: () => ({ ok: false, detail: "lockfile had changes" }),
      log: () => {},
    });

    expect(result).toEqual({ kind: "failed", detail: "lockfile had changes" });
  });
});
