import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { checkCustomCa } from "../../native/ocx-e2e/drive/custom-ca";
import { assertTemporaryHome, buildIsolatedEnv, createIsolatedHomes } from "../../native/ocx-e2e/drive/guards";
import { assertCleanTeardown, launchIsolated, stopAfter } from "../../native/ocx-e2e/drive/launch";
import { namespaceCommand, namespaceUnavailableReason } from "../../native/ocx-e2e/drive/network";
import {
  descendantsOf,
  parseProcStat,
  parsePsLine,
  presenceOf,
  readProcess,
  readProcessTable,
  readPsTable,
  signalProcess,
} from "../../native/ocx-e2e/drive/process-table";
import { recordEntrySchema } from "../../native/ocx-e2e/schema";
import { buildIsolatedConfig, startEngine, startUpstream, validateLoopbackUpstreamUrl } from "../../native/ocx-e2e/verifier/engine-runner";
import { repoPath } from "../helpers/repo-root";

const LINUX = process.platform === "linux";
const POSIX = process.platform !== "win32";
const NAMESPACE = LINUX ? namespaceUnavailableReason() : "not Linux";
if (LINUX && NAMESPACE !== null) console.warn("Network namespace tests are skipped: " + NAMESPACE);

const scratch = mkdtempSync(join(tmpdir(), "ocx-parity-runner-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

let counter = 0;
/** Appears in the arguments of every process a test wants to find again. */
const newMarker = () => "ocx-parity-marker-" + process.pid + "-" + ++counter;

function writeProgram(source: string): string {
  const path = join(scratch, "program-" + ++counter + ".ts");
  writeFileSync(path, "#!" + process.execPath + "\n" + source);
  chmodSync(path, 0o755);
  return path;
}

/** Answers the readiness checks. /env shows its environment and its parent's, /connect tries an address, /exit ends it. */
function fakeEngine(options: { setup?: string; onTerm?: string } = {}): string {
  return writeProgram([
    'import { readFileSync } from "node:fs";',
    'import { connect } from "node:net";',
    options.setup ?? "",
    'process.on("SIGTERM", () => { ' + (options.onTerm ?? "process.exit(0);") + " });",
    "Bun.serve({",
    '  hostname: "127.0.0.1",',
    '  port: Number(process.argv[process.argv.indexOf("--port") + 1]),',
    "  async fetch(request) {",
    "    const url = new URL(request.url);",
    '    if (url.pathname === "/env") {',
    '      const parent = process.platform === "linux" ? readFileSync("/proc/" + process.ppid + "/environ", "utf8") : "";',
    "      return Response.json({ own: process.env, parent });",
    "    }",
    '    if (url.pathname === "/exit") process.exit(3);',
    '    if (url.pathname === "/connect") return new Response(await new Promise((resolve) => {',
    '      const socket = connect(443, url.searchParams.get("host"));',
    '      socket.once("connect", () => resolve("connected")).once("error", (error) => resolve(error.code));',
    "    }));",
    "    return Response.json({});",
    "  },",
    "});",
  ].join("\n"));
}

/** Leaves the engine's tree on purpose: its parent ends at once, and it has a new session and an empty environment. */
function escapedGrandchild(marker: string, ignoresSigterm: boolean): string {
  const body = (ignoresSigterm ? "trap : TERM; " : "") + "while :; do sleep 0.2; done";
  return 'Bun.spawnSync(["sh", "-c", ' + JSON.stringify("setsid env -i sh -c '" + body + "' " + marker + " >/dev/null 2>&1 &") + "]);";
}

const start = (rustBin: string, options: Partial<Parameters<typeof startEngine>[0]> = {}) =>
  startEngine({ kind: "rust", rustBin, upstreamBaseUrl: "http://127.0.0.1:9", allowOpenEgress: true, graceMs: 400, startupTimeoutMs: 15_000, ...options });

function processesWith(marker: string): number[] {
  return readdirSync("/proc").filter((name) => /^\d+$/.test(name)).map(Number).filter((pid) => {
    try {
      return readFileSync("/proc/" + pid + "/cmdline", "utf8").includes(marker);
    } catch {
      return false;
    }
  });
}

async function waitFor(done: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!done()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await Bun.sleep(20);
  }
}

const failureOf = (promise: Promise<unknown>) => promise.then(() => "no failure", (error: unknown) => (error as Error).message);

/** Sets variables for one call and restores the previous values. */
async function withEnv<T>(values: Record<string, string>, body: () => Promise<T>): Promise<T> {
  const before = Object.keys(values).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, values);
  try {
    return await body();
  } finally {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

describe.skipIf(!POSIX)("the user's own OpenCodex", () => {
  test("port 10100 is refused before anything is created", async () => {
    const homesParent = join(scratch, "port-guard");
    mkdirSync(homesParent);
    expect(await failureOf(start(fakeEngine(), { port: 10_100, homesParent }))).toContain("Refusing port 10100");
    expect(readdirSync(homesParent)).toEqual([]);
    expect(() => buildIsolatedConfig(10_100, "http://127.0.0.1:9")).toThrow("Refusing port 10100");
  });

  test("an upstream on port 10100 is refused without a request", async () => {
    expect(() => validateLoopbackUpstreamUrl("http://localhost:10100/")).toThrow("Refusing port 10100");
    expect(await failureOf(startUpstream({ upstreamUrl: "http://127.0.0.1:10100" }))).toContain("Refusing port 10100");
    expect(await failureOf(startUpstream({ upstreamCmd: "echo 'READY {\"baseUrl\":\"http://127.0.0.1:10100\"}'" }))).toContain("Refusing port 10100");
  });

  test("the user's own homes are refused, also through a link", async () => {
    const account = userInfo().homedir;
    const overlap = "overlaps the user's own state";
    for (const path of [account, join(account, ".opencodex"), join(account, ".opencodex", "run"), join(account, ".codex")]) {
      expect(() => assertTemporaryHome(path)).toThrow(overlap);
    }
    const user = join(scratch, "user");
    mkdirSync(join(user, ".opencodex"), { recursive: true });
    symlinkSync(join(user, ".opencodex"), join(scratch, "link"));
    symlinkSync(join(user, "missing"), join(scratch, "dangling"));
    await withEnv({ HOME: user, OPENCODEX_HOME: join(scratch, "custom-state") }, async () => {
      // All of these are inside the temporary folder, so only the comparison with the user's state can refuse them.
      for (const path of [user, join(user, ".opencodex"), join(scratch, "link", "run"), join(scratch, "custom-state")]) {
        expect(() => assertTemporaryHome(path)).toThrow(overlap);
      }
      expect(() => assertTemporaryHome(join(scratch, "dangling"))).toThrow("symbolic link");
      expect(await failureOf(start(fakeEngine(), { homesParent: join(user, ".opencodex") }))).toContain(overlap);
      expect(readdirSync(join(user, ".opencodex"))).toEqual([]);
    });
    expect(() => assertTemporaryHome("/var/lib/ocx-parity")).toThrow("not inside the temporary folder");
  });

  test("a process cannot be started with a real or missing home", async () => {
    const homes = createIsolatedHomes("ocx-parity-homes", scratch);
    const env = buildIsolatedEnv(homes);
    const launch = (changed: Record<string, string>) =>
      failureOf(launchIsolated({ argv: ["true"], cwd: scratch, env: { ...env, ...changed }, listenPort: null }));
    expect(await launch({ OPENCODEX_HOME: join(userInfo().homedir, ".opencodex") })).toContain("overlaps the user's own state");
    expect(await launch({ CODEX_HOME: "" })).toContain("without a temporary CODEX_HOME");
    expect(() => buildIsolatedEnv(homes, { HOME: "/root" })).toThrow("cannot be overridden");
  });
});

describe.skipIf(!POSIX)("engine environment", () => {
  test("secrets in the harness's environment do not reach the engine or its parent", async () => {
    const secret = "planted-" + newMarker();
    await withEnv({ OPENCODEX_TEST_PLANTED_SECRET: secret, OPENAI_API_KEY: secret, HTTPS_PROXY: "http://" + secret, BUN_OPTIONS: "--title=" + secret }, async () => {
      const engine = await start(fakeEngine());
      const text = await fetch(engine.baseUrl + "/env").then((response) => response.text());
      await engine.stop();
      expect(text).not.toContain(secret);
      const { own } = JSON.parse(text) as { own: Record<string, string> };
      // macOS adds __CF_USER_TEXT_ENCODING to every process by itself.
      expect(Object.keys(own).filter((name) => !name.startsWith("__CF_")).sort()).toEqual([
        "CODEX_HOME", "HOME", "LANG", "NO_COLOR", "OCX_TELEMETRY", "OPENCODEX_ADMIN_AUTH_TOKEN", "OPENCODEX_HOME", "PATH", "TMPDIR", "TZ",
      ]);
      for (const name of ["CODEX_HOME", "HOME", "OPENCODEX_HOME", "TMPDIR"]) expect(own[name]).toStartWith(engine.homeDir + "/");
      expect(existsSync(engine.homeDir)).toBe(false);
    });
  }, 30_000);
});

describe.skipIf(!LINUX)("process tree teardown", () => {
  test("a clean engine is reported with its exit status and fits a record", async () => {
    const engine = await start(fakeEngine({ onTerm: "process.exit(7);" }));
    const report = (await engine.stop())!;
    expect(report).toMatchObject({ exit: { code: 7, signal: null }, exitedBeforeStop: false, orphanTracking: "subreaper", leftovers: [], killed: [], survivors: [] });
    expect(report.exitMs).toBeLessThanOrEqual(400);
    expect(await engine.stop()).toEqual(report);
    const entry = { type: "checkpoint" as const, seq: 0, atMs: 0, step: null, name: "teardown", state: report };
    expect(recordEntrySchema.parse(entry)).toEqual(entry);
  }, 30_000);

  test("an engine that ignores SIGTERM fails and is gone afterwards", async () => {
    const marker = newMarker();
    const engine = await start(fakeEngine({ setup: 'Bun.spawn(["sh", "-c", "sleep 60; :", "' + marker + '"]);', onTerm: "" }));
    expect(processesWith(marker)).toHaveLength(1);
    expect(await failureOf(engine.stop())).toMatch(/The rust engine did not shut down cleanly: these processes did not end within 400 ms of SIGTERM and were killed: \S/);
    expect(processesWith(marker)).toEqual([]);
    expect(existsSync(engine.homeDir)).toBe(false);
    expect(await failureOf(fetch(engine.baseUrl))).not.toBe("no failure");
  }, 30_000);

  test("a grandchild that ignores SIGTERM in its own session and environment fails and is gone afterwards", async () => {
    const marker = newMarker();
    const engine = await start(fakeEngine({ setup: escapedGrandchild(marker, true) }));
    await waitFor(() => processesWith(marker).length === 1);
    const [pid] = processesWith(marker);
    expect(readProcess(pid!)!.groupId).toBe(pid!);
    expect(readFileSync("/proc/" + pid + "/environ", "utf8")).not.toContain("OPENCODEX_HOME");
    expect(await failureOf(engine.stop())).toContain("were killed: sh (pid " + pid + ")");
    expect(processesWith(marker)).toEqual([]);
  }, 30_000);

  test("a grandchild that outlives the engine but obeys SIGTERM is recorded", async () => {
    const marker = newMarker();
    const engine = await start(fakeEngine({ setup: escapedGrandchild(marker, false) }));
    await waitFor(() => processesWith(marker).length === 1);
    const [pid] = processesWith(marker);
    const report = (await engine.stop())!;
    expect(report.leftovers.map((note) => note.pid)).toContain(pid!);
    expect(report.killed).toEqual([]);
    expect(processesWith(marker)).toEqual([]);
  }, 30_000);

  test("an engine that ends before it is stopped fails and leaves no files", async () => {
    const program = fakeEngine();
    const engine = await start(program);
    await fetch(engine.baseUrl + "/exit").catch(() => undefined);
    await waitFor(() => processesWith(program).length === 0);
    await Bun.sleep(100);
    expect(await failureOf(engine.stop())).toContain("it ended before it was stopped (code 3, signal null)");
    expect(existsSync(engine.homeDir)).toBe(false);
  }, 30_000);

  test("a crash during startup is reported at once with the exit status and the log", async () => {
    const startedAt = Date.now();
    expect(await failureOf(start(writeProgram('console.error("no config"); process.exit(4);')))).toMatch(/exited early \(code=4, signal=null\)[\s\S]*no config/);
    expect(await failureOf(startUpstream({ upstreamCmd: "echo broken >&2; exit 5" }))).toMatch(/exited before READY line[\s\S]*broken/);
    expect(Date.now() - startedAt).toBeLessThan(10_000);
  }, 30_000);

  test("an engine without a SIGTERM handler is reported with the signal", async () => {
    const homes = createIsolatedHomes("ocx-parity-homes", scratch);
    const proc = await launchIsolated({ argv: ["sleep", "60"], cwd: scratch, env: buildIsolatedEnv(homes), listenPort: null, graceMs: 400 });
    expect(await proc.stop()).toMatchObject({ exit: { code: null, signal: "SIGTERM" }, exitedBeforeStop: false, killed: [] });
  }, 30_000);

  test("a missing program is reported as a start failure", async () => {
    const homes = createIsolatedHomes("ocx-parity-homes", scratch);
    const launched = launchIsolated({ argv: [join(scratch, "missing")], cwd: scratch, env: buildIsolatedEnv(homes), listenPort: null });
    expect(await failureOf(launched)).toContain("Could not start");
  }, 30_000);

  test("a lost supervisor fails and its processes are ended", async () => {
    const marker = newMarker();
    const homes = createIsolatedHomes("ocx-parity-homes", scratch);
    const proc = await launchIsolated({ argv: ["sh", "-c", "sleep 60; :", marker], cwd: scratch, env: buildIsolatedEnv(homes), listenPort: null, graceMs: 400 });
    process.kill(readProcess(proc.pid)!.parentPid, "SIGKILL");
    expect(await failureOf(proc.stop())).toMatch(/supervisor .* ended unexpectedly .* 0 are still running/);
    expect(processesWith(marker)).toEqual([]);
  }, 30_000);

  test("the tree ends when the harness itself is killed", async () => {
    const marker = newMarker();
    const engine = fakeEngine({ setup: escapedGrandchild(marker, true) });
    const harness = writeProgram([
      "import { startEngine } from " + JSON.stringify(repoPath("native/ocx-e2e/verifier/engine-runner.ts")) + ";",
      "await startEngine({ kind: 'rust', rustBin: " + JSON.stringify(engine) + ", upstreamBaseUrl: 'http://127.0.0.1:9', allowOpenEgress: true, graceMs: 300 });",
      "console.log('started');",
      "await Bun.sleep(60_000);",
    ].join("\n"));
    const proc = Bun.spawn([process.execPath, harness], { env: { ...process.env, TMPDIR: scratch }, stdout: "pipe", stderr: "inherit" });
    expect(new TextDecoder().decode((await proc.stdout.getReader().read()).value)).toContain("started");
    await waitFor(() => processesWith(marker).length === 1);
    proc.kill("SIGKILL");
    await waitFor(() => processesWith(marker).length === 0 && processesWith(engine).length === 0);
  }, 30_000);
});

test("a stop failure does not hide the failure before it", async () => {
  const stop = () => Promise.reject(new Error("still running"));
  expect(await failureOf(stopAfter(stop, new Error("wrong status")))).toBe("wrong status\nStopping failed as well. still running");
  expect(await failureOf(stopAfter(stop, undefined))).toBe("still running");
});

test("a late exit and a process that survives SIGKILL fail", () => {
  const clean = {
    exit: { code: 0, signal: null }, exitedBeforeStop: false, graceMs: 100, exitMs: 90, totalMs: 100,
    orphanTracking: "subreaper" as const, leftovers: [], killed: [], survivors: [],
  };
  expect(() => assertCleanTeardown("It", clean)).not.toThrow();
  expect(() => assertCleanTeardown("It", { ...clean, exitMs: 101 })).toThrow("needed 101 ms");
  expect(() => assertCleanTeardown("It", { ...clean, survivors: [{ pid: 5, startTime: "1", command: "stuck" }] })).toThrow("still running after SIGKILL: stuck (pid 5)");
});

describe("process identity", () => {
  const stat = (pid: number, parent: number, startTime: number, name = "a) b (c", state = "S") =>
    parseProcStat(pid + " (" + name + ") " + state + " " + parent + " 7 7 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 " + startTime + " 0 0")!;

  test("a recycled PID is told apart by its start time", () => {
    const original = stat(50, 1, 1_000);
    expect(original).toEqual({ pid: 50, parentPid: 1, groupId: 7, state: "S", startTime: "1000", command: "a) b (c" });
    expect(presenceOf(original, stat(50, 1, 1_000))).toBe("running");
    expect(presenceOf(original, stat(50, 1, 2_000))).toBe("pid_reused");
    expect(presenceOf(original, stat(50, 1, 1_000, "a", "Z"))).toBe("ended");
    expect(presenceOf(original, undefined)).toBe("ended");
  });

  test("descendants are found through ended parents, and only below the root", () => {
    const table = new Map([stat(1, 0, 1), stat(2, 1, 2), stat(3, 2, 3, "x", "Z"), stat(4, 2, 4), stat(5, 4, 5), stat(6, 1, 6)].map((entry) => [entry.pid, entry]));
    expect(descendantsOf(2, table).map((entry) => entry.pid).sort()).toEqual([4, 5]);
  });

  test.skipIf(!LINUX)("ps and /proc describe this process alike", () => {
    const { pid } = process;
    expect(readPsTable().get(pid)).toMatchObject({ pid, parentPid: readProcess(pid)!.parentPid, groupId: readProcess(pid)!.groupId });
    expect(readProcessTable().has(pid)).toBe(true);
    expect(parsePsLine("  501     1   501 Ss   Sun Dec  7 09:05:01 2026     /usr/lib/some app"))
      .toEqual({ pid: 501, parentPid: 1, groupId: 501, state: "Ss", startTime: "Sun Dec 7 09:05:01 2026", command: "some app" });
  });

  // A PID namespace lets an ordinary user choose the next PID, so the reuse here is real.
  test.skipIf(NAMESPACE !== null)("no signal reaches the process that took over a PID", () => {
    const program = writeProgram([
      'import { writeFileSync } from "node:fs";',
      "import { presenceOf, readProcess, signalProcess } from " + JSON.stringify(repoPath("native/ocx-e2e/drive/process-table.ts")) + ";",
      'const sleeper = () => Bun.spawn(["sleep", "60"]);',
      "const first = sleeper();",
      "const original = readProcess(first.pid);",
      "first.kill(9); await first.exited; await Bun.sleep(50);",
      "let second;",
      "for (let attempt = 0; attempt < 200 && second?.pid !== first.pid; attempt++) {",
      "  if (second) { second.kill(9); await second.exited; }",
      '  writeFileSync("/proc/sys/kernel/ns_last_pid", String(first.pid - 1));',
      "  second = sleeper();",
      "}",
      "const reused = second.pid === first.pid;",
      'const answer = signalProcess(original, "SIGKILL");',
      "await Bun.sleep(100);",
      "const recycled = readProcess(second.pid);",
      "const spared = presenceOf(recycled, recycled);",
      'signalProcess(recycled, "SIGKILL"); await second.exited;',
      "console.log(JSON.stringify({ reused, answer, spared, end: second.signalCode }));",
    ].join("\n"));
    const result = Bun.spawnSync(["unshare", "--user", "--map-root-user", "--pid", "--fork", "--mount-proc", "--", process.execPath, program]);
    expect(result.stderr.toString()).toBe("");
    expect(JSON.parse(result.stdout.toString())).toEqual({ reused: true, answer: "pid_reused", spared: "running", end: "SIGKILL" });
  }, 30_000);
});

describe.skipIf(!LINUX)("public network", () => {
  test("an engine is refused where the public network is reachable", async () => {
    // This process may itself run in a container without a network. Then the start is allowed for the same reason.
    const program = writeProgram([
      "import { hasOnlyLoopback } from " + JSON.stringify(repoPath("native/ocx-e2e/drive/network.ts")) + ";",
      "console.log(hasOnlyLoopback());",
    ].join("\n"));
    if (Bun.spawnSync([process.execPath, program]).stdout.toString().trim() === "true") return;
    expect(await failureOf(start(fakeEngine(), { allowOpenEgress: false }))).toContain("Refusing to start an engine that could reach the public network");
  }, 30_000);

  test.skipIf(NAMESPACE !== null)("an engine in the namespace serves loopback and cannot reach a public address", () => {
    const program = writeProgram([
      "import { checkEgress } from " + JSON.stringify(repoPath("native/ocx-e2e/drive/network.ts")) + ";",
      "import { startEngine } from " + JSON.stringify(repoPath("native/ocx-e2e/verifier/engine-runner.ts")) + ";",
      "const engine = await startEngine({ kind: 'rust', rustBin: " + JSON.stringify(fakeEngine()) + ", upstreamBaseUrl: 'http://127.0.0.1:9' });",
      "const connect = (host) => fetch(engine.baseUrl + '/connect?host=' + host).then((response) => response.text());",
      "const outcomes = [await connect('1.1.1.1'), await connect('2606:4700:4700::1111')];",
      "await engine.stop();",
      "console.log(JSON.stringify({ outcomes, report: await checkEgress(), uid: process.getuid() }));",
      "process.exit(0);",
    ].join("\n"));
    const result = Bun.spawnSync(namespaceCommand([process.execPath, program]));
    expect(result.stderr.toString()).toBe("");
    const { outcomes, report, uid } = JSON.parse(result.stdout.toString());
    expect(outcomes[0]).toBe("ENETUNREACH");
    expect(outcomes[1]).toMatch(/^(?:ENETUNREACH|EADDRNOTAVAIL|EAFNOSUPPORT)$/);
    expect(report).toMatchObject({ mode: "network_namespace", blocked: true, reason: null });
    expect(uid).toBe(process.getuid!());
  }, 30_000);

  test("the custom certificate authority check gives a definite answer", async () => {
    const report = await checkCustomCa();
    if (Bun.which("openssl")) expect(report).toEqual({ available: true, variable: "NODE_EXTRA_CA_CERTS", reason: null });
    else expect(report.available).toBe(false);
  }, 30_000);
});
