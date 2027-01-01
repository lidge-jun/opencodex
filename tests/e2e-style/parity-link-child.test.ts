import { beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Child, Home } from "../../native/ocx-e2e/cases/link/pair";
import { Tunnel } from "../../native/ocx-e2e/cases/link/tunnel";
import type { IsolatedProcess } from "../../native/ocx-e2e/drive/launch";
import { allocateLoopbackPort } from "../../native/ocx-e2e/drive/loopback";
import type { TeardownReport } from "../../native/ocx-e2e/drive/protocol";
import { runParityScript } from "../helpers/parity-cases";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { fixturePath, repoPath } from "../helpers/repo-root";
import { namespaceGate, requiredProbe } from "../helpers/netns";
import { rustToolchainEnv } from "../helpers/rust-toolchain-env";

const reason = namespaceGate();
if (reason !== null) console.warn("PH-13 link needs a Linux loopback namespace: " + reason);
const cargo = rustToolchainEnv("cargo");
const runs = reason === null && requiredProbe(cargo.bin !== null, "Cargo for ocx-child");
if (reason === null && !runs) console.warn("PH-13 link needs Cargo to build ocx-child");
const fixture = fixturePath("link", "ocx-child-conformance.json");
/** How many rows of the fixture each case plays. The runner checks the ids. */
const cases: [string, number][] = [["relay", 67], ["reconnect", 4], ["capabilities", 3], ["parity", 8], ["settings", 4], ["cleanup", 13]];

/** Always built, so that no older binary is tested, and before the namespace starts, because Cargo may have to download crates. */
function childBinary(): string {
  const manifest = repoPath("native/ocx-child/Cargo.toml");
  const target = process.env.CARGO_TARGET_DIR?.trim();
  const build = Bun.spawnSync([cargo.bin!, "build", "--locked", "--manifest-path", manifest], { env: cargo.env, stdout: "ignore", stderr: "pipe", timeout: 280_000 });
  if (build.exitCode !== 0) throw new Error("cargo build failed: " + build.stderr.toString() + "\ntoolchain: " + cargo.describe());
  return join(target ? resolve(target) : repoPath("native/ocx-child/target"), "debug", "ocx-child");
}

test("PH-13 link names every case of the runner", async () => {
  expect((await runParityScript("link/run.ts", ["--list"], 20_000)).split("\n")).toEqual(cases.map(([id]) => id));
});

type Suite = Record<string, { id: string }[]>;
/** The runner reads the fixture before it needs a namespace or the binary, so these run everywhere. */
test.each<[string, (suite: Suite) => void, string]>([
  ["lacks a row", suite => { suite.routeCases!.pop(); }, "the fixture lacks a row of rows.json"],
  ["has a new row", suite => { suite.childParityCases!.push({ ...suite.childParityCases![0]!, id: "new_row" }); }, "a row that rows.json does not know"],
  ["has another row in place of one", suite => { suite.routeCases![0]!.id = "other_row"; }, "a row that rows.json does not know"],
  ["repeats a row", suite => { suite.framingCases!.push(suite.framingCases![0]!); }, "the fixture repeats a row"],
  ["has a new group", suite => { suite.newCases = [{ id: "new_row" }]; }, "a group of the fixture has no case"],
])("PH-13 link refuses a fixture that %s", async (_, change, reason) => {
  const suite = JSON.parse(readFileSync(fixture, "utf8")) as Suite;
  change(suite);
  const folder = mkdtempSync(join(tmpdir(), "ocx-parity-link-rows-"));
  try {
    const changed = join(folder, "fixture.json");
    writeFileSync(changed, JSON.stringify(suite));
    const proc = Bun.spawn([process.execPath, repoPath("native/ocx-e2e/cases/link/run.ts"), changed, "no-binary", "relay"], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    expect(stderr).toContain(reason);
    expect([code, stdout]).toEqual([1, ""]);
  } finally {
    removeTreeWithRetry(folder);
  }
}, 20_000);

describe.skipIf(!runs)("PH-13 real Home and ocx-child", () => {
  let binary = "";
  beforeAll(() => { if (runs) binary = childBinary(); }, 300_000);

  test.each(cases)("%s", async (id, rows) => {
    const printed = await runParityScript("link/run.ts", [fixture, binary, id], 110_000);
    expect(printed).toBe("PASS " + id + " " + rows);
  }, 120_000);
});

/**
 * How a Child reads what its supervisors report. The reports are made up, so this needs neither a namespace nor ocx-child.
 * The harness's temporary homes contain a link to Bun, which an ordinary Windows user may not create.
 */
describe.skipIf(process.platform === "win32")("PH-13 link teardown", () => {
  const report: TeardownReport = { exit: { code: 0, signal: null }, exitedBeforeStop: true, graceMs: 400, exitMs: null, totalMs: 1,
    orphanTracking: "subreaper", ignored: [], leftovers: [], killed: [], survivors: [], treeGone: true };
  const supervised = (stop: () => Promise<TeardownReport>, exited = Promise.resolve(report.exit), stderr = ""): IsolatedProcess =>
    ({ pid: 1, stdout: new Blob([]).stream(), stderr: new Blob([stderr]).stream(), exited, stop });
  /** The Child's own way to start a command is replaced, and it never talks to a Home. */
  type Inside = { launch(args: string[]): Promise<IsolatedProcess>; starters: IsolatedProcess[] };
  const child = (home: Partial<Home> = {}) => {
    const made = new Child(home as Home, repoPath("package.json"));
    made.link = { linkId: "link", apiKeyId: "id", key: "link-key" };
    return { made, inside: made as unknown as Inside };
  };

  test("a supervisor that is lost keeps nothing else from being stopped", async () => {
    const { made, inside } = child();
    made.tunnel = new Tunnel(await allocateLoopbackPort(), () => 0);
    await made.tunnel.open();
    let stopped = 0;
    inside.starters.push(
      supervised(async () => { throw new Error("the first supervisor is lost"); }),
      supervised(async () => { stopped++; return { ...report, treeGone: false }; }),
      supervised(async () => { throw new Error("the third supervisor is lost"); }),
    );
    const failure = await made.end().then(() => null, (error: Error) => error.message);
    expect(stopped).toBe(1);
    await expect(fetch("http://127.0.0.1:" + made.tunnel.port)).rejects.toThrow();
    expect(existsSync(made.homes.root)).toBe(false);
    expect(failure).toBe([
      "the first supervisor is lost",
      "Stopping failed as well. the third supervisor is lost",
      "Stopping failed as well. The Child did not shut down cleanly: the kernel still counts a process that could not be identified.",
    ].join("\n"));
  });

  test("a command whose processes were not all confirmed gone is refused", async () => {
    const { made, inside } = child();
    inside.launch = async () => supervised(async () => ({ ...report, treeGone: false }));
    await expect(made.run("status")).rejects.toThrow("ocx-child status did not shut down cleanly: the kernel still counts a process");
    inside.launch = async () => supervised(async () => report);
    expect(await made.run("status")).toEqual({ code: 0, stdout: "", stderr: "" });
    await made.end();
  });

  test("an unclean end is told together with the failure of the command", async () => {
    const { made, inside } = child();
    inside.launch = async () => supervised(async () => ({ ...report, treeGone: false }), Promise.reject(new Error("the command took too long")));
    await expect(made.run("status")).rejects.toThrow("the command took too long\nStopping failed as well. ocx-child status did not shut down cleanly: the kernel still counts a process");
    inside.launch = async () => supervised(async () => report, Promise.reject(new Error("the command took too long")));
    await expect(made.run("status")).rejects.toThrow(/^the command took too long$/);
    inside.launch = async () => supervised(async () => report, Promise.reject(new Error("the command took too long")), "still waiting");
    await expect(made.run("status")).rejects.toThrow(/^the command took too long: still waiting$/);
    await made.end();
  });

  test("an unclean end is told together with what the command answered, without the link key", async () => {
    const { made, inside } = child();
    inside.launch = async () => supervised(async () => ({ ...report, treeGone: false }), Promise.resolve({ code: 17, signal: null }), "refused for link-key\n");
    await expect(made.run("disconnect")).rejects.toThrow("ocx-child disconnect ended with code 17: refused for [link key]\nStopping failed as well. ocx-child disconnect did not shut down cleanly");
    // Without a problem in the teardown the caller judges the code.
    inside.launch = async () => supervised(async () => report, Promise.resolve({ code: 4, signal: null }), "conflict");
    expect(await made.run("disconnect")).toEqual({ code: 4, stdout: "", stderr: "conflict" });
    await made.end();
  });

  test("what a command has written is told also when its output never ends", async () => {
    const { made, inside } = child();
    made.drainMs = 50;
    const open = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode("refused, and still open")); } });
    const command = supervised(async () => ({ ...report, treeGone: false }), Promise.resolve({ code: 17, signal: null }));
    inside.launch = async () => ({ ...command, stderr: open });
    await expect(made.run("disconnect")).rejects.toThrow("ocx-child disconnect ended with code 17: refused, and still open\nStopping failed as well. ");
    await made.end();
  });

  test("the reason of a refused attach is complete, also when the exit is known first", async () => {
    const { made, inside } = child({ issue: async () => ({ linkId: "link", apiKeyId: "id", key: "link-key" }) });
    let output!: ReadableStreamDefaultController<Uint8Array>;
    const stderr = new ReadableStream<Uint8Array>({ start(controller) { output = controller; } });
    let stopping: Promise<TeardownReport> | undefined;
    // As in launchIsolated(), every call gets the answer of the first one.
    const stop = () => stopping ??= (async () => { output.enqueue(new TextEncoder().encode("attach refused")); output.close(); return report; })();
    inside.launch = async () => ({ ...supervised(stop, Promise.resolve({ code: 3, signal: null })), stderr });
    expect([await made.attach("box"), made.refusal]).toEqual([3, "attach refused"]);
    await made.end();
  });

  test("an attach that lost its port picks another one, at most twice, and no other refusal is tried again", async () => {
    for (const [refusals, code, ports] of [[["child_port_busy", "child_external_provider_conflict"], 3, 2], [["child_port_busy", "child_port_busy", "child_port_busy", "unread"], 3, 3]] as const) {
      const { made, inside } = child({ issue: async () => ({ linkId: "link", apiKeyId: "id", key: "link-key" }) });
      const used: number[] = [], held: { stop(): void }[] = [];
      inside.launch = async args => {
        const flag = args.indexOf("--listen-port");
        expect(flag).toBeGreaterThanOrEqual(0);
        const port = Number(args[flag + 1]);
        expect(port).toBe(made.port);
        used.push(port);
        // Keep a refused port occupied so the allocator cannot return it again.
        try {
          held.push(Bun.listen({ hostname: "127.0.0.1", port, socket: { data() {} } }));
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code !== "EADDRINUSE") throw error;
        }
        return supervised(async () => report, Promise.resolve({ code: 3, signal: null }), refusals[used.length - 1]);
      };
      try {
        expect(await made.attach("box")).toBe(code);
        expect(used).toHaveLength(ports);
        expect(new Set(used).size).toBe(ports);
        expect(made.port).toBe(used.at(-1)!);
        expect(made.refusal).toBe(refusals.slice(0, ports).join(""));
      } finally {
        for (const listener of held) listener.stop();
        await made.end();
      }
    }
  });

  test("a Home whose supervisor is lost still ends its upstream and removes its folder", async () => {
    const home = new Home();
    (home as unknown as { engine: IsolatedProcess }).engine = supervised(async () => { throw new Error("the supervisor of the Home is lost"); });
    // The folder of Codex was never made, which is a failure of its own.
    await expect(home.end()).rejects.toThrow(/ENOENT[^]*\nStopping failed as well\. the supervisor of the Home is lost$/);
    await expect(fetch(home.upstream.url)).rejects.toThrow();
    expect(existsSync(home.homes.root)).toBe(false);
  });
});

/** The second one plays rows of the fixture, and a failure names its row. */
test.skipIf(reason !== null).each([["relay", ""], ["cleanup", "journalRoundtripCases/\\w+: "]])("PH-13 link %s tells a failed case together with what its command left running", async (id, row) => {
  const folder = mkdtempSync(join(tmpdir(), "ocx-parity-link-fake-"));
  try {
    // It takes the place of ocx-child, so this needs no Cargo. The Home is a real one. The helper ignores SIGTERM from its first moment.
    const fake = join(folder, "ocx-child");
    writeFileSync(fake, "#!/bin/sh\ntrap '' TERM\nsleep 60 >/dev/null 2>&1 &\necho attach refused >&2\nexit 3\n");
    const proc = Bun.spawn([process.execPath, repoPath("native/ocx-e2e/cases/link/run.ts"), fixture, fake, id], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    expect([code, stdout]).toEqual([1, ""]);
    expect(stderr).toMatch(new RegExp(row + "attach refused"));
    expect(stderr).toMatch(/attach refused[^]*\nStopping failed as well\. processes of the Child left behind[^]*\nStopping failed as well\. The Child did not shut down cleanly: these processes ignore SIGTERM: /);
  } finally {
    removeTreeWithRetry(folder);
  }
}, 120_000);
