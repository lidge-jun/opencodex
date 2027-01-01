import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { connect, createServer as createTcpServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { checkCustomCa, customCaProblem } from "../../native/ocx-e2e/drive/custom-ca";
import { assertTemporaryHome, buildIsolatedEnv, createIsolatedHomes, createTemporaryFolder, removeTemporaryFolder, type IsolatedHomes } from "../../native/ocx-e2e/drive/guards";
import { assertCleanTeardown, launchIsolated, runAll, stopAfter, TeardownError } from "../../native/ocx-e2e/drive/launch";
import { routeDevices } from "../../native/ocx-e2e/drive/loopback";
import { allRefusedByKernel, namespaceCommand } from "../../native/ocx-e2e/drive/network";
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
import type { GuardEvent, ProcessNote, TeardownReport } from "../../native/ocx-e2e/drive/protocol";
import { runProbe } from "../../native/ocx-e2e/drive/run-probe";
import { rawBytesSchema, recordEventSchema } from "../../native/ocx-e2e/schema";
import { buildIsolatedConfig, inspectUpstream, releaseUpstreamGate, resetUpstream, sendResponsesRequest, startEngine, startUpstream, validateLoopbackUpstreamUrl } from "../../native/ocx-e2e/verifier/engine-runner";
import type { UpstreamInspectResponse } from "../../native/ocx-e2e/verifier/types";
import { namespaceGate, requiredProbe } from "../helpers/netns";
import { repoPath } from "../helpers/repo-root";

const LINUX = process.platform === "linux";
const POSIX = process.platform !== "win32";
const NAMESPACE = namespaceGate();
if (LINUX && NAMESPACE !== null) console.warn("Network namespace tests are skipped: " + NAMESPACE);

/**
 * Starts a user namespace as the same user with every privilege inside. As root, a program would take /root for
 * the user's home. The harness refuses to start where it cannot read that folder, as on the hosted runners.
 */
const AS_USER = ["unshare", "--user", "--map-current-user", "--keep-caps"];
/** Lets an ordinary user choose the next PID. Containers often forbid the mount of /proc that it needs. */
const PID_NAMESPACE = [...AS_USER, "--pid", "--fork", "--mount-proc", "--"];
/** Lets an ordinary user choose the ports that the kernel hands out. It offers only every other one of these, 10100 included. */
const PORT_RANGE = [...AS_USER, "--net", "--", "sh", "-c", 'ip link set lo up && echo "10097 10104" > /proc/sys/net/ipv4/ip_local_port_range && exec "$@"', "sh"];
/** Has no network and does not say so, like a computer that is only offline. */
const OFFLINE = [...AS_USER, "--net", "--", "sh", "-c", 'unset OCX_E2E_NETWORK_NAMESPACE; ip link set lo up && exec "$@"', "sh"];
const works = (command: string[]) => LINUX && Bun.which("unshare") !== null && Bun.spawnSync(command, { stdin: "ignore" }).exitCode === 0;
const PID_CHOICE = requiredProbe(works([...PID_NAMESPACE, "sh", "-c", "echo 100 > /proc/sys/kernel/ns_last_pid"]), "a PID namespace");
const PORT_CHOICE = requiredProbe(works([...PORT_RANGE, "true"]), "a namespace with its own port range");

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

/** Answers the readiness checks. /env shows its environment, its folder and its parent's environment, /connect tries an address, /exit ends it. */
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
    "      return Response.json({ own: process.env, cwd: process.cwd(), parent });",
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
  const body = (ignoresSigterm ? "trap : TERM; " : "") + ': > "$0"; while :; do sleep 0.2; done';
  return `Bun.spawnSync(${JSON.stringify(["sh", "-c", `setsid env -i sh -c '${body}' "$0" >/dev/null 2>&1 &`, join(scratch, marker)])});`;
}

const launch = (argv: string[], options: Partial<Parameters<typeof launchIsolated>[0]> = {}) =>
  launchIsolated({ argv, homes: createIsolatedHomes("ocx-parity-homes", scratch), listenPort: null, allowOpenEgress: true, graceMs: 400, ...options });

const isRunning = (pid: number) => {
  const entry = readProcess(pid);
  return entry !== null && presenceOf(entry, entry) === "running";
};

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
    expect(await failureOf(launch(["true"], { listenPort: 10_100 }))).toContain("Refusing port 10100");
  });

  test.skipIf(!PORT_CHOICE)("port 10100 is not used when the kernel offers it as a free port", () => {
    const program = writeProgram([
      "import { allocateLoopbackPort } from " + JSON.stringify(repoPath("native/ocx-e2e/drive/loopback.ts")) + ";",
      'import { createServer } from "node:net";',
      "const offered = () => new Promise((resolve) => { const server = createServer().listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); }); });",
      "const plain = [], safe = [];",
      "for (let i = 0; i < 60; i++) { plain.push(await offered()); safe.push(await allocateLoopbackPort()); }",
      "console.log(JSON.stringify({ offered: plain.includes(10100), used: safe.includes(10100) }));",
    ].join("\n"));
    const result = Bun.spawnSync([...PORT_RANGE, process.execPath, program]);
    expect(result.stderr.toString()).toBe("");
    expect(JSON.parse(result.stdout.toString())).toEqual({ offered: true, used: false });
  }, 30_000);

  test("an upstream on port 10100 is refused without a request", async () => {
    expect(() => validateLoopbackUpstreamUrl("http://localhost:10100/")).toThrow("Refusing port 10100");
    expect(await failureOf(startUpstream({ upstreamUrl: "http://127.0.0.1:10100" }))).toContain("Refusing port 10100");
    expect(await failureOf(startUpstream({ allowOpenEgress: true, upstreamCmd: "echo 'READY {\"baseUrl\":\"http://127.0.0.1:10100\"}'" }))).toContain("Refusing port 10100");
  });

  test("the user's own homes are refused, also through a link", async () => {
    const account = userInfo().homedir;
    const overlap = "overlaps the user's own state";
    for (const path of [account, join(account, ".opencodex"), join(account, ".opencodex", "run"), join(account, ".codex"), join(account, ".opencodex-rust-m1")]) {
      expect(() => assertTemporaryHome(path)).toThrow(overlap);
    }
    const user = join(scratch, "user");
    mkdirSync(join(user, ".opencodex"), { recursive: true });
    symlinkSync(join(user, ".opencodex"), join(scratch, "link"));
    symlinkSync(join(user, "missing"), join(scratch, "dangling"));
    await withEnv({ HOME: user, OPENCODEX_HOME: join(scratch, "custom-state") }, async () => {
      // All of these are inside the temporary folder, so only the comparison with the user's state can refuse them.
      for (const path of [user, join(user, ".opencodex"), join(user, ".opencodex-rust-m1"), join(scratch, "link", "run"), join(scratch, "custom-state")]) {
        expect(() => assertTemporaryHome(path)).toThrow(overlap);
      }
      expect(() => assertTemporaryHome(join(scratch, "dangling"))).toThrow("symbolic link");
      expect(await failureOf(start(fakeEngine(), { homesParent: join(user, ".opencodex") }))).toContain(overlap);
      expect(readdirSync(join(user, ".opencodex"))).toEqual([]);
    });
    expect(() => assertTemporaryHome("/var/lib/ocx-parity")).toThrow("not inside the temporary folder");
  });

  test("a process cannot be started with a real home", async () => {
    const homes = createIsolatedHomes("ocx-parity-homes", scratch);
    const launchWith = (changed: Partial<IsolatedHomes>) => failureOf(launch(["true"], { homes: { ...homes, ...changed } }));
    expect(await launchWith({ ocxHome: join(userInfo().homedir, ".opencodex") })).toContain("overlaps the user's own state");
    expect(await launchWith({ home: userInfo().homedir })).toContain("overlaps the user's own state");
    expect(() => buildIsolatedEnv(homes, { HOME: "/root" })).toThrow("cannot be overridden");
  });

  describe("a home behind a link", () => {
    /** Two links inside `folder`: safe/link leads to live/child, and user/.opencodex to a folder that does not exist yet. */
    const layout = (name: string) => {
      const folder = realpathSync(mkdtempSync(join(scratch, name + "-")));
      for (const path of ["safe", "user", "live/child"]) mkdirSync(join(folder, path), { recursive: true });
      symlinkSync(join(folder, "live", "child"), join(folder, "safe", "link"));
      symlinkSync(join(folder, "missing"), join(folder, "user", ".opencodex"));
      return folder;
    };
    const FIELDS = ["root", "home", "ocxHome", "codexHome", "tmp", "bin"] as const;
    /** Starts a program that creates a file in OPENCODEX_HOME. */
    const writeInto = async (changed: Partial<IsolatedHomes>) => {
      const program = "const { mkdirSync, writeFileSync } = require('node:fs'); const home = process.env.OPENCODEX_HOME; mkdirSync(home, { recursive: true }); writeFileSync(home + '/written', ''); console.log(home);";
      const proc = await launch([process.execPath, "-e", program], { homes: { ...createIsolatedHomes("ocx-parity-homes", scratch), ...changed } });
      const output = new Response(proc.stdout).text();
      await proc.exited;
      await proc.stop();
      return (await output).trim();
    };

    test("is refused when '..' after the link leads into the user's state", async () => {
      const folder = layout("parent");
      // Shortened as text this is safe/written. The kernel follows the link first and arrives in live/written.
      const escape = folder + "/safe/link/../written";
      await withEnv({ HOME: join(folder, "user"), OPENCODEX_HOME: join(folder, "live") }, async () => {
        expect(await failureOf(writeInto({ ocxHome: escape }))).toContain("overlaps the user's own state");
        for (const field of FIELDS) expect(await failureOf(writeInto({ [field]: escape })), field).toContain("overlaps the user's own state");
      });
      // The path of the user's state can be written in the same way. OpenCodex shortens it as text, other programs do not.
      for (const name of ["OPENCODEX_HOME", "CODEX_HOME"]) {
        await withEnv({ HOME: join(folder, "user"), [name]: folder + "/safe/link/../state" }, async () => {
          for (const state of ["live/state", "safe/state"]) {
            expect(await failureOf(writeInto({ ocxHome: join(folder, state) })), name + " " + state).toContain("overlaps the user's own state");
          }
        });
        // U+0085 is white space for the Rust engine only, and U+FEFF only for the TypeScript one.
        for (const [before, after] of [["", "\u0085"], ["\u0085", ""], ["\u0085 ", " \u0085"], ["\ufeff", "\ufeff"]]) {
          await withEnv({ HOME: join(folder, "user"), [name]: before + join(folder, "live") + after }, async () => {
            for (const state of ["live", "live/run"]) {
              expect(await failureOf(writeInto({ ocxHome: join(folder, state) })), name + " " + JSON.stringify(before + after)).toContain("overlaps the user's own state");
            }
          });
        }
        for (const value of [" ~/state ", "~\\state", "~"]) {
          await withEnv({ HOME: join(folder, "user"), [name]: value }, async () => {
            expect(await failureOf(writeInto({ ocxHome: join(folder, "user", "state") })), name + " " + value).toContain("overlaps the user's own state");
          });
        }
      }
      await withEnv({ HOME: folder + "/safe/link/.." }, async () => {
        expect(await failureOf(writeInto({ ocxHome: join(folder, "live", ".opencodex") }))).toContain("overlaps the user's own state");
      });
      for (const [name, content] of [["live", "child"], ["safe", "link"], ["user", ".opencodex"]]) expect(readdirSync(join(folder, name!))).toEqual([content!]);
    });

    test("is refused when it ends in a space that the engine would cut off", async () => {
      const folder = layout("space");
      symlinkSync(join(folder, "live "), join(folder, "to-space"));
      mkdirSync(join(folder, "live "));
      await withEnv({ HOME: join(folder, "user"), OPENCODEX_HOME: join(folder, "live") }, async () => {
        // The last one is white space for Rust and not for JavaScript.
        for (const home of ["live ", "to-space", "live\n", "live\u00a0", "live\u0085"]) {
          for (const field of ["ocxHome", "codexHome"]) {
            expect(await failureOf(writeInto({ [field]: join(folder, home) })), field + " " + JSON.stringify(home)).toContain("it ends in white space");
          }
        }
      });
    });

    test("is started with the path that was checked", async () => {
      const homes = createIsolatedHomes("ocx-parity-homes", scratch);
      mkdirSync(join(homes.root, "deep", "child"), { recursive: true });
      symlinkSync(join(homes.root, "deep", "child"), join(homes.root, "link"));
      expect(await writeInto({ ...homes, ocxHome: homes.root + "/link/../written" })).toBe(join(homes.root, "deep", "written"));
      expect(await failureOf(writeInto({ ocxHome: "relative" }))).toContain("not an absolute path");
    });

    test("is refused when a link of the user leads to it, even if it does not exist yet", async () => {
      const folder = layout("missing");
      const refused = async (ocxHome: string) => expect(await failureOf(writeInto({ ocxHome })), ocxHome).toContain("overlaps the user's own state");
      await withEnv({ HOME: join(folder, "user") }, async () => {
        for (const path of ["missing", "missing/run"]) await refused(join(folder, path));
        // The folder of the link itself is as good as the state behind it.
        await refused(join(folder, "user"));
      });
      symlinkSync("user/.opencodex", join(folder, "chain"));
      await withEnv({ HOME: join(folder, "safe"), OPENCODEX_HOME: join(folder, "chain") }, () => refused(join(folder, "missing")));
      expect(existsSync(join(folder, "missing"))).toBe(false);
    });

    test("is refused when this run did not create it", async () => {
      const folder = layout("foreign");
      const foreign = "this run did not create it";
      // Nothing says that these belong to the user, and nothing says that they do not.
      for (const field of FIELDS) expect(await failureOf(writeInto({ [field]: join(folder, "live") })), field).toContain(foreign);
      const homes = createIsolatedHomes("ocx-parity-homes", scratch);
      const other = createIsolatedHomes("ocx-parity-homes", scratch);
      expect(await failureOf(writeInto({ ...homes, ocxHome: other.ocxHome }))).toContain(foreign);
      symlinkSync(join(folder, "live"), join(homes.root, "way-out"));
      expect(await failureOf(writeInto({ ...homes, ocxHome: join(homes.root, "way-out", "run") }))).toContain(foreign);
      // A path stays the same when the folder is replaced.
      rmSync(other.root, { recursive: true });
      expect(await failureOf(writeInto(other))).toContain(foreign);
      mkdirSync(other.ocxHome, { recursive: true });
      expect(await failureOf(writeInto(other))).toContain(foreign);
      expect(() => removeTemporaryFolder(other.root)).toThrow("this run did not create it");
      expect(existsSync(other.ocxHome)).toBe(true);
      expect(() => removeTemporaryFolder(folder)).toThrow("this run did not create it");
      // Many file systems give the number of a removed folder to the very next one.
      const reused = createTemporaryFolder("reused", scratch);
      rmdirSync(reused);
      mkdirSync(reused);
      expect(() => removeTemporaryFolder(reused)).toThrow("this run did not create it");
      removeTemporaryFolder(homes.root);
      removeTemporaryFolder(homes.root);
      expect(existsSync(homes.root)).toBe(false);
      expect(readdirSync(join(folder, "live"))).toEqual(["child"]);
    });

    test("is not created inside the user's state", () => {
      const folder = layout("parent");
      const program = writeProgram([
        "import { createTemporaryFolder } from " + JSON.stringify(repoPath("native/ocx-e2e/drive/guards.ts")) + ";",
        // Bun keeps the home folder that it found at its start.
        "process.env.HOME = " + JSON.stringify(join(folder, "safe")) + ";",
        "process.env.TMPDIR = " + JSON.stringify(folder) + ";",
        "try { console.log(createTemporaryFolder('created', " + JSON.stringify(join(folder, "live", ".opencodex")) + ")); } catch (error) { console.log(error.message); }",
      ].join("\n"));
      mkdirSync(join(folder, "live", ".opencodex"));
      const result = Bun.spawnSync([process.execPath, program], { env: { ...process.env, HOME: join(folder, "live") } });
      expect(result.stdout.toString()).toContain("overlaps the user's own state");
      expect(readdirSync(join(folder, "live", ".opencodex"))).toEqual([]);
    });

    test("is refused when the user's state cannot be located", async () => {
      const folder = layout("loop");
      symlinkSync("loop", join(folder, "loop"));
      await withEnv({ HOME: join(folder, "user"), OPENCODEX_HOME: join(folder, "loop") }, async () => {
        expect(await failureOf(writeInto({}))).toContain("cannot tell where the user's own state in " + join(folder, "loop") + " is");
      });
      // Nothing can be below a file, so this names no state. Service accounts often have such a home.
      await withEnv({ HOME: "/dev/null" }, async () => { expect(await writeInto({})).toContain("ocx-parity-homes"); });
    });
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
      const { own, cwd } = JSON.parse(text) as { own: Record<string, string>; cwd: string };
      // Bun loads .env files from the working folder, also in programs that the engine starts.
      expect(cwd).toBe(engine.homeDir);
      // macOS adds __CF_USER_TEXT_ENCODING to every process by itself.
      expect(Object.keys(own).filter((name) => !name.startsWith("__CF_")).sort()).toEqual([
        "BUN_RUNTIME_TRANSPILER_CACHE_PATH", "CODEX_HOME", "HOME", "LANG", "NO_COLOR", "OCX_TELEMETRY", "OPENCODEX_ADMIN_AUTH_TOKEN", "OPENCODEX_HOME", "PATH", "TMPDIR", "TZ",
      ]);
      for (const name of ["CODEX_HOME", "HOME", "OPENCODEX_HOME", "TMPDIR"]) expect(own[name]).toStartWith(engine.homeDir + "/");
      expect(existsSync(engine.homeDir)).toBe(false);
    });
  }, 30_000);
});

describe.skipIf(!LINUX)("process tree teardown", () => {
  test("a clean engine is reported with its exit status", async () => {
    const engine = await start(fakeEngine());
    const report = (await engine.stop())!;
    const remains = engine.remains();
    expect(remains).toEqual({ shutdownProblems: [], homeFiles: ["bin/bun", "ocx-home/config.json"] });
    expect(report).toMatchObject({ exit: { code: 0, signal: null }, exitedBeforeStop: false, orphanTracking: "subreaper", ignored: [], leftovers: [], killed: [], survivors: [], treeGone: true });
    expect(report.exitMs).toBeLessThanOrEqual(400);
    expect(await engine.stop()).toEqual(report);
    expect(engine.remains()).toEqual(remains);
  }, 30_000);

  test("an engine that crashes while it shuts down fails and keeps its report", async () => {
    const engine = await start(fakeEngine({ onTerm: "process.exit(7);" }));
    const error = await engine.stop().catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(TeardownError);
    expect((error as TeardownError).message).toContain("it ended with code 7 and signal null after SIGTERM");
    expect((error as TeardownError).report).toMatchObject({ exit: { code: 7, signal: null }, treeGone: true });
    // stopAfter adds the first failure without losing the report.
    const merged = await stopAfter(engine.stop, new Error("wrong status")).catch((reason: unknown) => reason);
    expect((merged as TeardownError).report).toEqual((error as TeardownError).report);
  }, 30_000);

  test.skipIf(process.getuid?.() === 0)("a folder that cannot be removed does not hide the shutdown failure", async () => {
    const setup = 'import { chmodSync, mkdirSync, writeFileSync } from "node:fs"; const kept = process.env.HOME + "/kept"; mkdirSync(kept); writeFileSync(kept + "/file", ""); chmodSync(kept, 0o500);';
    const engine = await start(fakeEngine({ setup, onTerm: "" }));
    const error = (await engine.stop().catch((reason: unknown) => reason)) as TeardownError;
    chmodSync(join(engine.homeDir, "home", "kept"), 0o700);
    rmSync(engine.homeDir, { recursive: true, force: true });
    expect(error).toBeInstanceOf(TeardownError);
    expect(error.message).toMatch(/were killed: [\s\S]*The rust engine left a temporary folder that could not be removed: .*EACCES/);
    expect(error.report.killed).toHaveLength(1);
  }, 30_000);

  test("an engine that ignores SIGTERM fails and is gone afterwards", async () => {
    const marker = newMarker();
    const engine = await start(fakeEngine({ setup: 'Bun.spawn(["sh", "-c", "sleep 60; :", "' + marker + '"]);', onTerm: "" }));
    expect(processesWith(marker)).toHaveLength(1);
    expect(await failureOf(engine.stop())).toMatch(/The rust engine did not shut down cleanly: these processes did not end in time after SIGTERM and were killed: \S/);
    expect(processesWith(marker)).toEqual([]);
    expect(existsSync(engine.homeDir)).toBe(false);
    expect(await failureOf(fetch(engine.baseUrl))).not.toBe("no failure");
  }, 30_000);

  test("a grandchild that ignores SIGTERM in its own session and environment fails and is gone afterwards", async () => {
    const marker = newMarker();
    const engine = await start(fakeEngine({ setup: escapedGrandchild(marker, true) }));
    await waitFor(() => existsSync(join(scratch, marker)) && processesWith(marker).length === 1);
    const [pid] = processesWith(marker);
    expect(readProcess(pid!)!.groupId).toBe(pid!);
    expect(readFileSync("/proc/" + pid + "/environ", "utf8").includes("OPENCODEX_HOME")).toBe(false);
    expect(await failureOf(engine.stop())).toContain("were killed: sh (pid " + pid + ")");
    expect(processesWith(marker)).toEqual([]);
  }, 30_000);

  test("a grandchild that outlives the engine but obeys SIGTERM is recorded", async () => {
    const marker = newMarker();
    const engine = await start(fakeEngine({ setup: escapedGrandchild(marker, false) }));
    await waitFor(() => existsSync(join(scratch, marker)) && processesWith(marker).length === 1);
    const [pid] = processesWith(marker);
    const report = (await engine.stop())!;
    expect(report.leftovers.map((note) => note.pid)).toContain(pid!);
    // The process lists of a report are what a record's process.tree event takes.
    const event = { seq: 0, tMonoNs: 0, actor: "engine" as const, kind: "process.tree" as const, moment: "after", processes: report.leftovers, listening: [], sockets: [] };
    expect(recordEventSchema.parse(event)).toEqual(event);
    expect(report.killed).toEqual([]);
    expect(processesWith(marker)).toEqual([]);
  }, 30_000);

  test("a child that ignores SIGTERM fails even when it ends by itself in time", async () => {
    // The shell sets SIGTERM to "ignore", and the sleep inherits that.
    const proc = await launch(["sh", "-c", "(trap '' TERM; exec sleep 1) & exec sleep 60"], { graceMs: 3_000 });
    await waitFor(() => descendantsOf(proc.pid, readProcessTable()).length === 1);
    const report = await proc.stop();
    expect(report).toMatchObject({ exit: { code: null, signal: "SIGTERM" }, killed: [], survivors: [], treeGone: true });
    expect(report.ignored.map((note) => note.executable)).toEqual(["sleep"]);
    expect(() => assertCleanTeardown("It", report)).toThrow("these processes ignore SIGTERM: sleep");
  }, 30_000);

  test("a process that lives on after its first thread has ended is killed and fails", async () => {
    // Linux shows such a process as a zombie. Bun's other threads keep it alive.
    const ready = join(scratch, "thread-ended");
    const program = writeProgram([
      'import { dlopen } from "bun:ffi";',
      'import { writeFileSync } from "node:fs";',
      'const { symbols } = dlopen("libc.so.6", { signal: { args: ["i32", "usize"], returns: "ptr" }, syscall: { args: ["i64", "i64"], returns: "i64" } });',
      "symbols.signal(15, 1);",
      "writeFileSync(" + JSON.stringify(ready) + ", String(process.pid));",
      'symbols.syscall(process.arch === "arm64" ? 93 : 60, 0);',
    ].join("\n"));
    const proc = await launch(["sh", "-c", 'setsid "$0" & exec sleep 60', program]);
    await waitFor(() => existsSync(ready) && readProcess(Number(readFileSync(ready, "utf8")))?.state === "Z");
    const pid = Number(readFileSync(ready, "utf8"));
    expect(isRunning(pid)).toBe(true);
    const report = await proc.stop();
    expect(report.killed.map((note) => note.pid)).toEqual([pid]);
    expect(report.treeGone).toBe(true);
    expect(isRunning(pid)).toBe(false);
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
    const crash = await failureOf(start(writeProgram('console.error("no config"); process.exit(4);')));
    expect(crash).toMatch(/exited early \(code=4, signal=null\)[\s\S]*no config/);
    // The exit is the failure itself, so it is not reported a second time as an unclean shutdown.
    expect(crash).not.toContain("Stopping failed as well");
    // The command line also shows that this is not a login shell, which would read the user's profile files.
    const upstreamCmd = "tr '\\0' ' ' < /proc/$$/cmdline >&2; exit 5";
    expect(await failureOf(startUpstream({ allowOpenEgress: true, upstreamCmd }))).toMatch(/exited before READY line[\s\S]*stderr=sh -c tr /);
    expect(Date.now() - startedAt).toBeLessThan(10_000);
  }, 30_000);

  test("an engine without a SIGTERM handler is reported with the signal", async () => {
    const proc = await launch(["sleep", "60"]);
    expect(await proc.stop()).toMatchObject({ exit: { code: null, signal: "SIGTERM" }, exitedBeforeStop: false, killed: [] });
  }, 30_000);

  test("a missing program is reported as a start failure", async () => {
    expect(await failureOf(launch([join(scratch, "missing")]))).toContain("Could not start");
  }, 30_000);

  // Killed: the supervisor is gone when stop() is called. Frozen: it never answers, so stop() gives up on it.
  test.each(["SIGKILL", "SIGSTOP"] as const)("a supervisor lost to %s fails and also its escaped processes are ended", async (signal) => {
    const marker = newMarker();
    // Another child of this process, with a session of its own like the tree that has to end.
    const bystander = Bun.spawn(["sleep", "60"], { detached: true });
    // The inner shell ends at once, so the process it leaves behind is an orphan in its own session.
    const escape = "(setsid env -i sh -c 'trap : TERM; while :; do sleep 0.2; done' " + marker + " >/dev/null 2>&1 &); exec sh -c 'sleep 60; :' " + marker;
    const proc = await launch(["sh", "-c", escape], { graceMs: 100, supervisorMarginMs: 100 });
    await waitFor(() => processesWith(marker).length === 2);
    process.kill(readProcess(proc.pid)!.parentPid, signal);
    expect(await failureOf(proc.stop())).toMatch(/(?:ended unexpectedly|took longer than).*Its processes were killed$/);
    expect(processesWith(marker)).toEqual([]);
    expect(isRunning(bystander.pid)).toBe(true);
    bystander.kill();
  }, 30_000);

  test("a stop that arrives while the supervisor is ending still ends the tree", async () => {
    const marker = newMarker();
    const proc = await launch(["sh", "-c", "(setsid sh -c 'sleep 60; :' " + marker + " &); exec sh -c 'sleep 60; :' " + marker]);
    await waitFor(() => processesWith(marker).length === 2);
    const supervisor = readProcess(proc.pid)!.parentPid;
    const guard = readProcess(supervisor)!.parentPid;
    // The frozen guard finds the closed channel and the stop command at the same time.
    process.kill(guard, "SIGSTOP");
    process.kill(supervisor, "SIGKILL");
    const stopped = failureOf(proc.stop());
    await Bun.sleep(100);
    process.kill(guard, "SIGCONT");
    expect(await stopped).toMatch(/supervisor of sh ended unexpectedly\. Its processes were killed$/);
    expect(processesWith(marker)).toEqual([]);
  }, 30_000);

  test("an engine may signal its own process group", async () => {
    // As a shell script does with "kill 0".
    const signalGroup = (signal: string) => 'process.removeAllListeners("SIGTERM"); process.on("SIGTERM", () => {}); process.kill(0, "' + signal + '"); process.exit(0);';
    const clean = await start(fakeEngine({ onTerm: signalGroup("SIGTERM") }));
    expect(await clean.stop()).toMatchObject({ exit: { code: 0, signal: null }, killed: [], treeGone: true });

    const marker = newMarker();
    const engine = await start(fakeEngine({ setup: escapedGrandchild(marker, true), onTerm: signalGroup("SIGKILL") }));
    await waitFor(() => existsSync(join(scratch, marker)) && processesWith(marker).length === 1);
    const error = await engine.stop().catch((reason: unknown) => reason);
    expect((error as TeardownError).report).toMatchObject({ exit: { code: null, signal: "SIGKILL" }, treeGone: true });
    expect(processesWith(marker)).toEqual([]);
  }, 30_000);

  test("the supervisor ends the tree when its guard is lost, and the stop fails", async () => {
    const marker = newMarker();
    const proc = await launch(["sh", "-c", "(setsid sh -c 'sleep 60; :' " + marker + " &); exec sh -c 'sleep 60; :' " + marker]);
    await waitFor(() => processesWith(marker).length === 2);
    process.kill(readProcess(readProcess(proc.pid)!.parentPid)!.parentPid, "SIGKILL");
    expect(await failureOf(proc.stop())).toMatch(/guard of sh ended unexpectedly\. Whether any of its processes are still running is not known$/);
    expect(processesWith(marker)).toEqual([]);
  }, 30_000);

  test("the harness process does not adopt orphans itself", async () => {
    await (await launch(["sleep", "60"])).stop();
    const marker = newMarker();
    Bun.spawnSync(["sh", "-c", "(sh -c 'sleep 60; :' " + marker + " >/dev/null 2>&1 &)"]);
    const [pid] = processesWith(marker);
    expect(readProcess(pid!)!.parentPid).not.toBe(process.pid);
    // The shell's own sleep does not carry the marker.
    for (const entry of [...descendantsOf(pid!, readProcessTable()), readProcess(pid!)!]) signalProcess(entry, "SIGKILL");
  }, 30_000);

  test.each(["while it runs", "during a stop"])("the tree and its folders are gone when the harness is killed %s", async (moment) => {
    const marker = newMarker();
    const engine = fakeEngine({ setup: escapedGrandchild(marker, true), onTerm: "" });
    const folder = mkdtempSync(join(scratch, "harness-"));
    const harness = writeProgram([
      "import { startEngine } from " + JSON.stringify(repoPath("native/ocx-e2e/verifier/engine-runner.ts")) + ";",
      "const engine = await startEngine({ kind: 'rust', rustBin: " + JSON.stringify(engine) + ", upstreamBaseUrl: 'http://127.0.0.1:9', allowOpenEgress: true, graceMs: 1_000 });",
      moment === "during a stop" ? "engine.stop(); await Bun.sleep(200);" : "",
      "console.log('ready');",
      "await Bun.sleep(60_000);",
    ].join("\n"));
    const proc = Bun.spawn([process.execPath, harness], { env: { ...process.env, TMPDIR: folder }, stdout: "pipe", stderr: "inherit" });
    expect(new TextDecoder().decode((await proc.stdout.getReader().read()).value)).toContain("ready");
    await waitFor(() => existsSync(join(scratch, marker)) && processesWith(marker).length === 1);
    expect(readdirSync(folder)).toHaveLength(1);
    proc.kill("SIGKILL");
    await waitFor(() => processesWith(marker).length === 0 && processesWith(engine).length === 0 && readdirSync(folder).length === 0);
  }, 30_000);

  test("a folder that took the place of the removed one stays when the harness is killed", async () => {
    const folder = mkdtempSync(join(scratch, "replaced-"));
    const harness = writeProgram([
      "import { launchIsolated } from " + JSON.stringify(repoPath("native/ocx-e2e/drive/launch.ts")) + ";",
      "import { createIsolatedHomes } from " + JSON.stringify(repoPath("native/ocx-e2e/drive/guards.ts")) + ";",
      "const homes = createIsolatedHomes('replaced');",
      "await launchIsolated({ argv: ['sleep', '60'], homes, listenPort: null, allowOpenEgress: true });",
      "console.log('ready');",
      "await Bun.sleep(60_000);",
    ].join("\n"));
    const proc = Bun.spawn([process.execPath, harness], { env: { ...process.env, TMPDIR: folder }, stdout: "pipe", stderr: "inherit" });
    expect(new TextDecoder().decode((await proc.stdout.getReader().read()).value)).toContain("ready");
    const root = join(folder, readdirSync(folder)[0]!);
    expect(processesWith(root)).toHaveLength(1);
    rmSync(root, { recursive: true });
    mkdirSync(root);
    writeFileSync(join(root, "other"), "");
    proc.kill("SIGKILL");
    await waitFor(() => processesWith(root).length === 0);
    expect(readdirSync(root)).toEqual(["other"]);
  }, 30_000);
});

test.skipIf(!LINUX).each(["SIGKILL", "SIGSTOP"] as const)("a connection probe whose guard is lost to %s has ended before its folder is removed", async (signal) => {
  // It accepts the connection and never answers, so the probe cannot end by itself.
  const server = createTcpServer(() => undefined).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const url = "https://127.0.0.1:" + (server.address() as AddressInfo).port + "/";
  // Not looked up by its arguments, because /proc shows none for a moment after a start.
  let probe: ProcessNote | undefined;
  const presence = () => probe && presenceOf(probe, readProcess(probe.pid));
  let folder = "", before: unknown[] = [];
  const spawn = Bun.spawn;
  const spawning = spyOn(Bun, "spawn").mockImplementation(((argv: string[], options: { ipc(event: GuardEvent): void }) => {
    const guard = spawn(argv, { ...options, ipc(event: GuardEvent) {
      if (event.type === "started") {
        // Done on the message itself, so neither the start is still open nor the limit of the probe is running yet.
        folder = argv.at(-1)!;
        probe = event.process;
        before = [existsSync(folder), presence()];
        // A stopped process cannot act on SIGTERM, so the shutdown takes its whole limit.
        process.kill(probe.pid, "SIGSTOP");
        guard.kill(signal);
      }
      options.ipc(event);
    } });
    return guard;
  }) as typeof Bun.spawn);
  try {
    expect(await failureOf(runProbe([{ type: "https", url }], {}, 1_000))).toContain(signal === "SIGKILL" ? "ended unexpectedly" : "The connection probe took longer than 1000 ms");
    expect(folder).toContain("ocx-e2e-probe-");
    expect(before).toEqual([true, "running"]);
    expect(presence()).not.toBe("running");
    expect(existsSync(folder)).toBe(false);
  } finally {
    spawning.mockRestore();
    server.close();
  }
}, 60_000);

test("a case and every teardown around it are told, and each one runs", async () => {
  const ran: string[] = [];
  const failing = (name: string) => async () => { ran.push(name); throw new Error(name + " failed"); };
  const inner = () => runAll([failing("case"), failing("child")]);
  expect(await failureOf(runAll([inner, failing("home")]))).toBe("case failed\nStopping failed as well. child failed\nStopping failed as well. home failed");
  expect(ran).toEqual(["case", "child", "home"]);
});

test("two failures with the same text are both told, and one that is passed on is told once", async () => {
  const lost = () => new Error("the guard is lost");
  expect(await failureOf(runAll([() => { throw lost(); }, () => { throw lost(); }]))).toBe("the guard is lost\nStopping failed as well. the guard is lost");
  const [first, later] = [lost(), new Error("later")];
  const steps = [first, later, later].map((error) => () => { throw error; });
  expect(await failureOf(runAll(steps, first))).toBe("the guard is lost\nStopping failed as well. later");
  // The text of a cause is not part of the message, so it is not told yet.
  expect(await failureOf(runAll([() => { throw later; }], new Error("case", { cause: later })))).toBe("case\nStopping failed as well. later");
});

test("a stop failure does not hide the failure before it", async () => {
  const stop = () => Promise.reject(new Error("still running"));
  expect(await failureOf(stopAfter(stop, new Error("wrong status")))).toBe("wrong status\nStopping failed as well. still running");
  expect(await failureOf(stopAfter(stop, undefined))).toBe("still running");
});

test("a late exit, a crash and a process that survives SIGKILL fail", () => {
  const clean: TeardownReport = {
    exit: { code: 0, signal: null }, exitedBeforeStop: false, graceMs: 100, exitMs: 90, totalMs: 100,
    orphanTracking: "subreaper", ignored: [], leftovers: [], killed: [], survivors: [], treeGone: true,
  };
  expect(() => assertCleanTeardown("It", clean)).not.toThrow();
  expect(() => assertCleanTeardown("It", { ...clean, exitMs: 101 })).toThrow("needed 101 ms");
  expect(() => assertCleanTeardown("It", { ...clean, exit: { code: null, signal: "SIGTERM" } })).not.toThrow();
  expect(() => assertCleanTeardown("It", { ...clean, exit: { code: null, signal: "SIGSEGV" } })).toThrow("signal SIGSEGV after SIGTERM");
  expect(() => assertCleanTeardown("It", { ...clean, exit: { code: null, signal: "SIGKILL" } })).toThrow("something else killed it");
  expect(() => assertCleanTeardown("It", { ...clean, treeGone: false })).toThrow("could not be identified");
  expect(() => assertCleanTeardown("It", { ...clean, treeGone: false, survivors: [{ pid: 5, startTime: "1", executable: "stuck", ppid: 1 }] })).toThrow("still running after SIGKILL: stuck (pid 5)");
});

const FIXTURES = ["native/ocx-e2e/upstream/server.ts", "in-process"];

test.skipIf(!LINUX).each(FIXTURES)("%s records the exact bytes of every request and whether it ended", async (upstreamScript) => {
  const upstream = await startUpstream({ upstreamScript: upstreamScript === "in-process" ? undefined : upstreamScript, allowOpenEgress: true });
  const sockets: Socket[] = [];
  try {
    await resetUpstream(upstream.baseUrl, "R01");
    const send = (method: string, path: string, body: Buffer, length = body.length) => {
      const socket = connect(Number(new URL(upstream.baseUrl).port), "127.0.0.1");
      socket.on("error", () => {});
      socket.resume();
      socket.write(Buffer.concat([Buffer.from(method + " " + path + " HTTP/1.1\r\nHost: x\r\nContent-Length: " + length + "\r\n\r\n"), body]));
      sockets.push(socket);
      return socket;
    };
    const inspectUntil = async (isReady: (state: UpstreamInspectResponse) => boolean) => {
      let state = await inspectUpstream(upstream.baseUrl);
      for (let tries = 0; tries < 100 && !isReady(state); tries++) {
        await Bun.sleep(20);
        state = await inspectUpstream(upstream.baseUrl);
      }
      return state;
    };
    const bytes = [0xff, 0xfe].map((byte) => Buffer.from([0x22, byte, 0x22]));
    for (const [index, body] of bytes.entries()) {
      send("POST", "/p1/v1/responses", body);
      send("POST", "/other", body);
      const state = await inspectUntil(({ dispatches, otherRequests }) => dispatches.length > index && otherRequests.length > index);
      expect(state.dispatches[index]!.bodyBase64).toBe(body.toString("base64"));
      expect(state.otherRequests[index]).toMatchObject({ path: "/other", bodyBase64: body.toString("base64"), aborted: false });
    }
    const open = send("POST", "/open", Buffer.from("ab"), 5);
    expect((await inspectUntil(({ otherRequests }) => otherRequests.length === 3)).otherRequests[2]).toMatchObject({ bodyBase64: null, aborted: false });
    // An inspection waits for the rest.
    const later = inspectUpstream(upstream.baseUrl);
    await Bun.sleep(100);
    open.write("cde");
    expect((await later).otherRequests[2]).toMatchObject({ bodyBase64: Buffer.from("abcde").toString("base64"), aborted: false });
    const broken = send("POST", "/broken", Buffer.from("ab"), 5);
    await inspectUntil(({ otherRequests }) => otherRequests.length === 4);
    broken.destroy();
    const ended = await inspectUntil(({ otherRequests }) => otherRequests[3]?.bodyBase64 !== null);
    expect(ended.otherRequests[3]).toMatchObject({ bodyBase64: Buffer.from("ab").toString("base64"), aborted: true });
    // An upload to a scripted endpoint that breaks off never becomes a dispatch, but it is kept.
    const upload = send("POST", "/p1/v1/responses?a=1", Buffer.from("ab"), 5);
    expect((await inspectUntil(({ otherRequests }) => otherRequests.length === 5)).otherRequests[4]).toMatchObject({ bodyBase64: null, aborted: false });
    upload.destroy();
    const kept = await inspectUntil(({ otherRequests }) => otherRequests[4]?.bodyBase64 !== null);
    expect(kept.otherRequests[4]).toEqual({ method: "POST", path: "/p1/v1/responses?a=1", rawHeaders: [["Host", "x"], ["Content-Length", "5"]], bodyBase64: Buffer.from("ab").toString("base64"), aborted: true });
    expect([kept.dispatches.length, kept.dispatchesByTarget.p1, kept.receivedRequests]).toEqual([2, 2, 3]);
  } finally {
    for (const socket of sockets) socket.destroy();
    await upstream.stop();
  }
}, 30_000);

describe.skipIf(!LINUX)("the R07A gate", () => {

  test.each(FIXTURES)("%s keeps the connection open until the gate is released", async (upstreamScript) => {
    const upstream = await startUpstream({ upstreamScript: upstreamScript === "in-process" ? undefined : upstreamScript, allowOpenEgress: true });
    try {
      await resetUpstream(upstream.baseUrl, "R07A");
      const response = await fetch(upstream.baseUrl + "/p1/v1/responses", { method: "POST", body: "{}" });
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let text = "";
      while (!text.includes("before-reset")) {
        const { done, value } = await reader.read();
        // Reading on after the end never lets a timer run, so the time limit of the test would not help.
        if (done) throw new Error("The response ended without the expected text: " + text);
        text += decoder.decode(value, { stream: true });
      }
      let ended = false;
      const end = reader.read().then(() => { ended = true; }, () => { ended = true; });
      await Bun.sleep(300);
      expect(ended).toBe(false);
      expect((await inspectUpstream(upstream.baseUrl)).gates.r07a_close).toEqual({ waiting: true, released: false });
      await releaseUpstreamGate(upstream.baseUrl, "r07a_close");
      await end;
    } finally {
      await upstream.stop();
    }
  }, 30_000);

  test.skipIf(NAMESPACE !== null)("the client releases it when the whole text has arrived", () => {
    const program = writeProgram([
      "import { executeScenario, resetUpstream, startEngine, startUpstream } from " + JSON.stringify(repoPath("native/ocx-e2e/verifier/engine-runner.ts")) + ";",
      "const seen = [];",
      "for (const upstreamScript of " + JSON.stringify(FIXTURES) + ") {",
      "  const upstream = await startUpstream({ upstreamScript: upstreamScript === 'in-process' ? undefined : upstreamScript });",
      "  const engine = await startEngine({ kind: 'ts', upstreamBaseUrl: upstream.baseUrl });",
      "  for (const scenario of ['R07A', 'R07C']) {",
      "    await resetUpstream(upstream.baseUrl, scenario);",
      "    const [turn] = (await executeScenario(engine, upstream.baseUrl, scenario)).turns;",
      "    seen.push([scenario, turn.firstDeltaBeforeRelease, turn.sse.textConcat]);",
      "  }",
      "  await engine.stop(); await upstream.stop();",
      "}",
      "console.log(JSON.stringify(seen));",
      "process.exit(0);",
    ].join("\n"));
    const result = Bun.spawnSync(namespaceCommand([process.execPath, program]));
    expect(result.stderr.toString()).toBe("");
    const each = [["R07A", true, "before-reset"], ["R07C", true, "before-rst"]];
    expect(JSON.parse(result.stdout.toString())).toEqual([...each, ...each]);
  }, 60_000);
});

describe("captured responses", () => {
  test("the bytes are kept as they arrived, also where they are not valid UTF-8", async () => {
    const streams = {
      "/a/v1/responses": { type: "text/event-stream", parts: [[...Buffer.from('data: {"t":"'), 0xe2, 0x82], [0xff, ...Buffer.from('"}\n\n')]] },
      "/b/v1/responses": { type: "text/event-stream", parts: [[...Buffer.from('data: {"t":"'), 0xe2], [0x82, 0xfe, ...Buffer.from('"}\n\n')]] },
      "/json/v1/responses": { type: "application/json", parts: [[0x7b, 0x22, 0xc3], [0x28, 0x22, 0x3a, 0x31, 0x7d]] },
    };
    const server = createServer(async (request, response) => {
      const { type, parts } = streams[request.url as keyof typeof streams];
      response.writeHead(200, { "content-type": type });
      for (const part of parts) {
        response.write(Buffer.from(part));
        await Bun.sleep(20);
      }
      response.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const capture = (name: string) => sendResponsesRequest({ engineBaseUrl: "http://127.0.0.1:" + port + "/" + name, turnIndex: 0, model: "m", body: {} });
      const [a, b, json] = await Promise.all([capture("a"), capture("b"), capture("json")]);
      expect(a.rawBodyText).toBe(b.rawBodyText);
      expect(a.rawBodyBase64).not.toBe(b.rawBodyBase64);
      for (const [trace, path] of [[a, "/a/v1/responses"], [b, "/b/v1/responses"], [json, "/json/v1/responses"]] as const) {
        const bytes = { base64: trace.rawBodyBase64! };
        expect(rawBytesSchema.parse(bytes)).toEqual(bytes);
        expect([...Buffer.from(bytes.base64, "base64")]).toEqual(streams[path].parts.flat());
      }
    } finally {
      server.close();
    }
  });
});

describe("process identity", () => {
  const stat = (pid: number, parent: number, startTime: number, name = "a) b (c", state = "S", threads = 1) =>
    parseProcStat(pid + " (" + name + ") " + state + " " + parent + " 7 7 0 -1 0 0 0 0 0 0 0 0 0 20 0 " + threads + " 0 " + startTime + " 0 0")!;

  test("a recycled PID is told apart by its start time", () => {
    const original = stat(50, 1, 1_000);
    expect(original).toEqual({ pid: 50, parentPid: 1, groupId: 7, state: "S", threads: 1, startTime: "1000", command: "a) b (c" });
    expect(presenceOf(original, stat(50, 1, 1_000))).toBe("running");
    expect(presenceOf(original, stat(50, 1, 2_000))).toBe("pid_reused");
    expect(presenceOf(original, stat(50, 1, 1_000, "a", "Z"))).toBe("ended");
    expect(presenceOf(original, stat(50, 1, 1_000, "a", "Z", 3))).toBe("running");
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
      .toEqual({ pid: 501, parentPid: 1, groupId: 501, state: "Ss", threads: null, startTime: "Sun Dec 7 09:05:01 2026", command: "some app" });
  });

  // The next PID is chosen in a PID namespace, so the reuse here is real.
  test.skipIf(!PID_CHOICE)("no signal reaches the process that took over a PID", () => {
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
    const result = Bun.spawnSync([...PID_NAMESPACE, process.execPath, program]);
    expect(result.stderr.toString()).toBe("");
    expect(JSON.parse(result.stdout.toString())).toEqual({ reused: true, answer: "pid_reused", spared: "running", end: "SIGKILL" });
  }, 30_000);
});

describe.skipIf(!LINUX)("public network", () => {
  test("an engine is refused where the public network is reachable", async () => {
    const refused = "could reach the public network";
    // The tests themselves may run in a namespace.
    await withEnv({ OCX_E2E_NETWORK_NAMESPACE: "" }, async () => {
      expect(await failureOf(start(fakeEngine(), { allowOpenEgress: false }))).toContain(refused);
      expect(await failureOf(startUpstream({ upstreamCmd: "exit 1" }))).toContain(refused);
      expect(await failureOf(launch(["true"], { allowOpenEgress: false }))).toContain(refused);
    });
  }, 30_000);

  test.skipIf(!PORT_CHOICE)("an engine is refused where a public address answers in spite of the namespace", () => {
    const program = writeProgram([
      "import { startUpstream } from " + JSON.stringify(repoPath("native/ocx-e2e/verifier/engine-runner.ts")) + ";",
      "console.log(await startUpstream({ upstreamCmd: 'exit 1' }).catch((error) => error.message));",
      "process.exit(0);",
    ].join("\n"));
    // The address belongs to loopback here, so nothing leaves the computer.
    const setup = 'ip link set lo up && ip addr add 1.1.1.1/32 dev lo && export OCX_E2E_NETWORK_NAMESPACE=1 && exec "$@"';
    const result = Bun.spawnSync([...AS_USER, "--net", "--", "sh", "-c", setup, "sh", process.execPath, program]);
    expect(result.stdout.toString()).toContain("could reach the public network (1.1.1.1 port 443: ECONNREFUSED");
  }, 30_000);

  test.skipIf(!PORT_CHOICE)("a computer that is only offline is not taken for a namespace", () => {
    const program = writeProgram([
      'import { rmSync } from "node:fs";',
      "import { checkEgress } from " + JSON.stringify(repoPath("native/ocx-e2e/drive/network.ts")) + ";",
      "import { createIsolatedHomes } from " + JSON.stringify(repoPath("native/ocx-e2e/drive/guards.ts")) + ";",
      "import { launchIsolated } from " + JSON.stringify(repoPath("native/ocx-e2e/drive/launch.ts")) + ";",
      "const homes = createIsolatedHomes('offline');",
      "const launch = await launchIsolated({ argv: ['true'], homes, listenPort: null, allowOpenEgress: false })",
      "  .then(async (started) => { await started.stop(); return 'started'; }, (error) => error.message);",
      "rmSync(homes.root, { recursive: true, force: true });",
      "console.log(JSON.stringify({ report: await checkEgress(), launch, uid: process.getuid() }));",
      "process.exit(0);",
    ].join("\n"));
    const result = Bun.spawnSync([...OFFLINE, process.execPath, program]);
    expect(result.stderr.toString()).toBe("");
    const { report, launch: outcome, uid } = JSON.parse(result.stdout.toString());
    expect(uid).toBe(process.getuid!());
    expect(report).toMatchObject({ mode: "host", blocked: false, probes: [] });
    expect(outcome).toContain("could reach the public network");
  }, 30_000);

  test("only a refusal by the kernel counts as blocked", () => {
    expect(allRefusedByKernel(["ENETUNREACH", "EADDRNOTAVAIL"])).toBe(true);
    for (const outcomes of [["ENETUNREACH", "connected"], ["timeout", "ENETUNREACH"], ["ECONNREFUSED", "ENETUNREACH"], ["ENETUNREACH"], []]) {
      expect(allRefusedByKernel(outcomes)).toBe(false);
    }
  });

  test("the device of every route is read", () => {
    const ipv4 = "Iface\tDestination\tGateway\nens5\t00000000\t01001F0A\t0003\nlo\t0000007F\t00000000\t0001\n";
    const ipv6 = "00000000000000000000000000000001 80 0000 00 0000 00000100 00000001 00000000 00000001       lo\nfe80 40 0000 00 0000 00000100 00000001 00000000 00000001     ens6\n";
    expect(routeDevices({ ipv4, ipv6 })).toEqual(["ens5", "lo", "lo", "ens6"]);
    expect(routeDevices({ ipv4: "Iface\tDestination\n", ipv6: "" })).toEqual([]);
  });

  test.skipIf(NAMESPACE !== null)("an engine in the namespace serves loopback and cannot reach a public address", () => {
    const program = writeProgram([
      'import { readFileSync } from "node:fs";',
      "import { checkEgress } from " + JSON.stringify(repoPath("native/ocx-e2e/drive/network.ts")) + ";",
      "import { startEngine } from " + JSON.stringify(repoPath("native/ocx-e2e/verifier/engine-runner.ts")) + ";",
      "const engine = await startEngine({ kind: 'rust', rustBin: " + JSON.stringify(fakeEngine()) + ", upstreamBaseUrl: 'http://127.0.0.1:9' });",
      "const connect = (host) => fetch(engine.baseUrl + '/connect?host=' + host).then((response) => response.text());",
      "const outcomes = [await connect('1.1.1.1'), await connect('2606:4700:4700::1111')];",
      "await engine.stop();",
      "const privileges = /^CapEff:\\s*(\\w+)$/m.exec(readFileSync('/proc/self/status', 'utf8'))[1];",
      "console.log(JSON.stringify({ outcomes, report: await checkEgress(), uid: process.getuid(), privileges }));",
      "process.exit(0);",
    ].join("\n"));
    const result = Bun.spawnSync(namespaceCommand([process.execPath, program]));
    expect(result.stderr.toString()).toBe("");
    const { outcomes, report, uid, privileges } = JSON.parse(result.stdout.toString());
    expect(outcomes[0]).toBe("ENETUNREACH");
    expect(outcomes[1]).toMatch(/^(?:ENETUNREACH|EADDRNOTAVAIL|EAFNOSUPPORT)$/);
    expect(report).toMatchObject({ mode: "network_namespace", blocked: true, reason: null });
    expect(uid).toBe(process.getuid!());
    // The superuser gets its privileges back at every program start. They are limited to the namespace.
    if (uid !== 0) expect(BigInt("0x" + privileges)).toBe(0n);
  }, 30_000);

  test.skipIf(NAMESPACE !== null)("the TypeScript engine starts there without touching a Codex home", () => {
    const program = writeProgram([
      'import { existsSync, readFileSync } from "node:fs";',
      "import { startEngine } from " + JSON.stringify(repoPath("native/ocx-e2e/verifier/engine-runner.ts")) + ";",
      "const engine = await startEngine({ kind: 'ts', upstreamBaseUrl: 'http://127.0.0.1:9' });",
      "const { clientIntegrations } = JSON.parse(readFileSync(engine.homeDir + '/ocx-home/config.json', 'utf8'));",
      "const codexHome = existsSync(engine.homeDir + '/codex-home');",
      "const { exit, killed, ignored, treeGone } = await engine.stop();",
      "console.log(JSON.stringify({ clientIntegrations, codexHome, exit, killed, ignored, treeGone }));",
      "process.exit(0);",
    ].join("\n"));
    const result = Bun.spawnSync(namespaceCommand([process.execPath, program]));
    expect(result.stderr.toString()).toBe("");
    expect(JSON.parse(result.stdout.toString())).toEqual({
      clientIntegrations: { codex: false }, codexHome: false, exit: { code: 0, signal: null }, killed: [], ignored: [], treeGone: true,
    });
  }, 60_000);

  describe.skipIf(NAMESPACE !== null)("a run with an unclean shutdown", () => {
    const orphan = "(trap '' TERM; exec setsid sleep 60 >/dev/null 2>&1) &";
    const run = (name: string, args: string[]) => {
      const out = join(scratch, name + ".jsonl");
      const result = Bun.spawnSync([process.execPath, repoPath("native/ocx-e2e/verifier/run-m1.ts"), "--out-jsonl", out, "--run-id", name, ...args]);
      return { exitCode: result.exitCode, rows: readFileSync(out, "utf8").trim().split("\n").map((line) => JSON.parse(line)) };
    };

    test("keeps the comparison and turns a pass into a failure", () => {
      const { exitCode, rows } = run("kept", ["--engine-a", "ts", "--engine-b", "ts", "--cases", "R02", "--upstream-cmd", orphan + " exec bun native/ocx-e2e/upstream/server.ts"]);
      expect(exitCode).toBe(1);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ ts: "PASS", diff: "PASS", verdict: "FAIL", isolation: { egress: { blocked: true }, tsConfigAdditions: { clientIntegrations: { codex: false } } } });
      expect(rows[0].evidence).toMatch(/dispatches=.* \| The upstream fixture did not shut down cleanly: .*were killed: sleep \(pid /);
      expect(rows[0].isolation.teardowns.map((teardown: { process: string }) => teardown.process)).toEqual(["ts", "ts", "upstream"]);
      expect(rows[0].isolation.teardowns[2]).toMatchObject({ ignored: [{ executable: "sleep" }], killed: [{ executable: "sleep" }], treeGone: true });
    }, 60_000);

    test("of an upstream that never became ready is recorded", () => {
      const { exitCode, rows } = run("upstream", ["--engine-a", "ts", "--engine-b", "ts", "--cases", "R01", "--upstream-cmd", orphan + " exit 5"]);
      expect(exitCode).toBe(1);
      expect(rows[0]).toMatchObject({ ts: "NOT_RUN", verdict: "FAIL", isolation: { teardowns: [{ process: "upstream", exit: { code: 5 }, killed: [{ executable: "sleep" }] }] } });
    }, 60_000);

    test("still reports a stale binary as stale", () => {
      const engine = fakeEngine({ setup: 'Bun.spawnSync(["sh", "-c", ' + JSON.stringify(orphan) + "]);" });
      const { exitCode, rows } = run("stale", ["--engine-a", "rust", "--engine-b", "rust", "--cases", "R01", "--rust-bin", engine]);
      expect(exitCode).toBe(3);
      expect(rows[0]).toMatchObject({ verdict: "STALE", isolation: { teardowns: [{ process: "rust", killed: [{ executable: "sleep" }] }] } });
      expect(rows[0].evidence).toContain("The rust engine did not shut down cleanly");
    }, 60_000);

    test("of an engine that never became ready is recorded", () => {
      const engine = writeProgram('Bun.spawnSync(["sh", "-c", ' + JSON.stringify(orphan) + "]); process.exit(4);");
      const { exitCode, rows } = run("early", ["--engine-a", "rust", "--engine-b", "rust", "--cases", "R01", "--rust-bin", engine]);
      expect(exitCode).toBe(1);
      expect(rows[0]).toMatchObject({ rust: "NOT_RUN", verdict: "FAIL", isolation: { teardowns: [{ process: "rust", exit: { code: 4 }, killed: [{ executable: "sleep" }] }] } });
      expect(rows[0].evidence).toMatch(/exited early \(code=4[\s\S]*Stopping failed as well/);
    }, 60_000);
  });

  test.skipIf(NAMESPACE !== null)("a results file that cannot be written does not hide the result", () => {
    const args = ["--engine-a", "rust", "--engine-b", "rust", "--cases", "R01", "--rust-bin", fakeEngine(), "--out-jsonl", scratch];
    const result = Bun.spawnSync([process.execPath, repoPath("native/ocx-e2e/verifier/run-m1.ts"), ...args]);
    expect(result.exitCode).toBe(1);
    expect(result.stdout.toString().match(/^R01 .*STALE/gm)).toHaveLength(1);
    expect(result.stderr.toString().match(/EISDIR/g)).toHaveLength(1);
  }, 60_000);

  test.skipIf(!PORT_CHOICE || !Bun.which("openssl"))("a certificate check that loses its probe fails the run and keeps the comparison", async () => {
    // Without links, as the harness names its folders.
    const folder = realpathSync.native(mkdtempSync(join(scratch, "certificate-")));
    const out = join(folder, "rows.jsonl");
    // R02 has no gate that opens at a fixed time, so a slow computer cannot fail the comparison itself.
    const args = ["--engine-a", "ts", "--engine-b", "ts", "--cases", "R02", "--allow-open-egress", "--out-jsonl", out];
    // Loaded into the run, because a probe is over too soon to be found from here. The run asks a guard for its report
    // only after it has heard that the probe has started, so a guard that is killed on that message never gives one.
    const killer = writeProgram([
      "const spawn = Bun.spawn;",
      "Bun.spawn = (argv, options) => {",
      "  if (!argv.at(-1).startsWith(" + JSON.stringify(join(folder, "ocx-e2e-probe-")) + ")) return spawn(argv, options);",
      "  const guard = spawn(argv, { ...options, ipc(event) {",
      '    if (event.type === "started") guard.kill("SIGKILL");',
      "    options.ipc(event);",
      "  } });",
      "  return guard;",
      "};",
    ].join("\n"));
    const run = Bun.spawn([...OFFLINE, process.execPath, "--preload", killer, repoPath("native/ocx-e2e/verifier/run-m1.ts"), ...args], { env: { ...process.env, TMPDIR: folder }, stdout: "ignore", stderr: "inherit", timeout: 420_000 });
    expect(await run.exited).toBe(1);
    const row = JSON.parse(readFileSync(out, "utf8"));
    expect(row).toMatchObject({ ts: "PASS", diff: "PASS", verdict: "FAIL", isolation: { customCa: { available: false } } });
    expect(row.evidence).toContain("The certificate check failed: The guard of");
    // The harness's own limits for one probe, the upstream and two engines add up to about 6 minutes. They say what was slow,
    // so they come first. Then the run is ended, and its guards clean up.
  }, 450_000);

  test("only a refused certificate shows that the authority made the difference", () => {
    const refusal = "UNABLE_TO_VERIFY_LEAF_SIGNATURE";
    expect(customCaProblem(refusal, "connected")).toBeNull();
    expect(customCaProblem("connected", "connected")).toContain("accepted without the authority");
    expect(customCaProblem(refusal, refusal)).toContain("refused with the authority");
    // These are about the certificate and do not say that its issuer is unknown.
    for (const other of ["UNABLE_TO_GET_CRL", "UNABLE_TO_DECRYPT_CERT_SIGNATURE", "CERT_HAS_EXPIRED"]) {
      expect(customCaProblem(other, "connected")).toContain("not refused for its unknown issuer without the authority: " + other);
    }
    for (const transport of ["ECONNREFUSED", "ECONNRESET", "TimeoutError: The operation timed out."]) {
      expect(customCaProblem(transport, "connected")).toContain("not refused for its unknown issuer without the authority: " + transport);
      expect(customCaProblem(refusal, transport)).toContain("no answer about the certificate with the authority: " + transport);
    }
  });

  test("the custom certificate authority check gives a definite answer", async () => {
    const report = await checkCustomCa();
    if (Bun.which("openssl")) expect(report).toEqual({ available: true, variable: "NODE_EXTRA_CA_CERTS", reason: null });
    else expect(report.available).toBe(false);
  }, 30_000);
});
