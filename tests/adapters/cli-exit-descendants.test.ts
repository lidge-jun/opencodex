import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMeta } from "../../src/adapters/base";
import { LiveClaudeProcess } from "../../src/adapters/claude-cli/sdk-session";
import { defaultAcpSpawn, type AcpChildProcess } from "../../src/adapters/acp-core";
import { clearGrokVersionCacheForTests, createGrokAcpAdapter } from "../../src/adapters/grok-acp";
import type { AdapterEvent, OcxParsedRequest, OcxProviderConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { createTestTranslatorBudget } from "../helpers/translator-budget";

/**
 * Real CLIs that end by themselves while a helper of theirs still runs. The helper ignores SIGTERM. Where it also holds
 * the CLI's stdout, the stream does not end with the CLI, so "close" does not come before the helper is gone.
 */
/** Absolute, because a CLI may run with a shorter PATH than this process. */
const setsid = Bun.which("setsid");
const inOwnSession = setsid ? "'" + setsid.replaceAll("'", "'\\''") + "' " : "";
let dir = "";
let helperFile = "";
beforeEach(() => {
  clearGrokVersionCacheForTests();
  dir = mkdtempSync(join(tmpdir(), "ocx-cli-exit-"));
  helperFile = join(dir, "helper");
});
afterEach(() => {
  clearGrokVersionCacheForTests();
  if (existsSync(helperFile) && isRunning(helperPid())) process.kill(helperPid(), "SIGKILL");
  removeTreeWithRetry(dir);
});

const helperPid = () => Number(readFileSync(helperFile, "utf8"));
/** An ended process that its new parent has not collected yet still answers signal 0, so its state counts. */
function isRunning(pid: number): boolean {
  const state = Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)]).stdout.toString().trim();
  return state !== "" && !state.startsWith("Z");
}
async function until(done: () => boolean, limitMs = 2_000): Promise<boolean> {
  for (const end = Date.now() + limitMs; Date.now() < end; await Bun.sleep(20)) if (done()) return true;
  return done();
}

/** Shell lines that start the helper and wait until it has written its PID. */
const startHelper = (stdout: "inherit" | "/dev/null", launcher = "") => [
  launcher + "sh -c 'trap \"\" TERM; echo $$ > \"$0.tmp\"; mv \"$0.tmp\" \"$0\"; exec sleep 60' '" + helperFile + "' </dev/null 2>/dev/null " + (stdout === "inherit" ? "" : ">/dev/null ") + "&",
  "while [ ! -f '" + helperFile + "' ]; do sleep 0.01; done",
];
function writeCli(name: string, lines: string[]): string {
  const path = join(dir, name);
  writeFileSync(path, ["#!/bin/sh", ...lines].join("\n") + "\n", { mode: 0o700 });
  return path;
}

describe.skipIf(process.platform === "win32")("a kept Claude Code CLI that ends by itself", () => {
  function live(lines: string[], killedTrees?: number[]): { child: ChildProcess; session: LiveClaudeProcess } {
    const child = spawn(writeCli("claude", lines), [], { detached: true, stdio: ["pipe", "pipe", "pipe"] });
    const session = new LiveClaudeProcess({
      child, detached: !killedTrees, signalProcessGroup: true, platform: killedTrees ? "win32" : process.platform, killGraceMs: 200, reapTimeoutMs: 2_000, sessionId: "synthetic", trackProcess: false,
      killWindowsTreeFn: pid => { killedTrees?.push(pid); },
    });
    return { child, session };
  }

  test("between two turns leaves no helper", async () => {
    const { child, session } = live([...startHelper("/dev/null"), "exec sleep 60"]);
    expect(await until(() => existsSync(helperFile))).toBe(true);
    child.kill("SIGKILL");
    expect(await until(() => !isRunning(helperPid()))).toBe(true);
    await session.release();
  }, 15_000);

  test("during a turn ends the turn and the helper that holds its stdout, and keeps what it wrote", async () => {
    const { session } = live([...startHelper("inherit"), "read -r line", "printf '%s\\n' '{\"type\":\"system\",\"subtype\":\"last\"}'", "exit 3"]);
    const frames: unknown[] = [];
    let ended = false;
    session.beginTurn(undefined, frame => { frames.push(frame); }, () => { ended = true; });
    expect(await until(() => existsSync(helperFile))).toBe(true);
    expect(session.writeLine("{}")).toBe(true);
    expect(await until(() => ended)).toBe(true);
    expect(JSON.stringify(frames)).toContain('"last"');
    expect(await until(() => !isRunning(helperPid()))).toBe(true);
    expect(session.getExitCode()).toBe(3);
    await session.release();
  }, 15_000);

  test("is not the target of a Windows tree kill once it has exited", async () => {
    const killedTrees: number[] = [];
    const { session } = live([...startHelper("inherit"), "exit 3"], killedTrees);
    let ended = false;
    session.beginTurn(undefined, () => {}, () => { ended = true; });
    expect(await until(() => ended, 4_000)).toBe(true);
    await session.release();
    expect(killedTrees).toEqual([]);
  }, 15_000);

  // A helper in a session of its own is out of reach, but must keep neither the turn open nor the session usable.
  test.skipIf(process.platform !== "linux" || !setsid)("ends the turn when the helper that holds its stdout has left the group", async () => {
    const { child, session } = live([...startHelper("inherit", inOwnSession), "exec sleep 60"]);
    let ended = false;
    session.beginTurn(undefined, () => {}, () => { ended = true; });
    expect(await until(() => existsSync(helperFile))).toBe(true);
    const exited = new Promise(resolve => child.once("exit", resolve));
    child.kill("SIGKILL");
    await exited;
    expect(session.isAlive()).toBe(false);
    expect(await until(() => ended, 4_000)).toBe(true);
    await session.release();
  }, 15_000);
});

describe.skipIf(process.platform === "win32")("a Grok CLI that ends during a turn while its helper holds its stdout", () => {
  const rpc = (body: string) => "printf '%s\\n' '{\"jsonrpc\":\"2.0\"," + body + "}'";
  const opening = [
    'if [ "$1" = --version ]; then echo "grok 1.0.116 (d45bc0d81417) [stable]"; exit 0; fi',
    "read -r line", rpc('"id":1,"result":{"protocolVersion":1,"agentCapabilities":{},"agentInfo":{"name":"grok-build","version":"1.0.116"}}'),
    "read -r line", rpc('"id":2,"result":{"sessionId":"s","configOptions":[{"id":"model","name":"Model","category":"model","type":"select","currentValue":"grok-build","options":[{"value":"grok-build","name":"Grok Build"}]}]}'),
    "read -r line", rpc('"method":"session/update","params":{"sessionId":"s","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"visible"}}}'),
  ];

  async function turn(rest: string[], launcher = "", spawned?: (child: AcpChildProcess) => void): Promise<{ events: AdapterEvent[]; ms: number }> {
    const cli = writeCli("grok", [...opening, ...startHelper("inherit", launcher), ...rest]);
    const adapter = createGrokAcpAdapter({ adapter: "grok-acp", baseUrl: "grok-acp://local" } as OcxProviderConfig, {
      resolveBinary: () => cli, configDir: dir, profileRoot: join(dir, "profiles"), requireSignedInProfile: false, turnTimeoutMs: 8_000,
      ...(spawned ? { spawn: (...launch: Parameters<typeof defaultAcpSpawn>) => { const child = defaultAcpSpawn(...launch); spawned(child); return child; } } : {}),
    });
    const events: AdapterEvent[] = [];
    const started = Date.now();
    await adapter.runTurn!({
      modelId: "grok-build", stream: true, options: {}, context: { systemPrompt: [], messages: [{ role: "user", content: "hi", timestamp: 1 }], tools: [] },
    } as unknown as OcxParsedRequest, { headers: new Headers(), translatorBudget: createTestTranslatorBudget() } as IncomingMeta, event => { events.push(event); });
    return { events, ms: Date.now() - started };
  }

  test("ends the turn with an error and leaves no helper", async () => {
    const { events, ms } = await turn(["exit 3"]);
    expect(events.map(event => event.type)).toEqual(["text_delta", "error"]);
    expect(events.at(-1)).toMatchObject({ code: "grok_acp_protocol" });
    expect(ms).toBeLessThan(6_000);
    expect(await until(() => !isRunning(helperPid()))).toBe(true);
  }, 20_000);

  test("still delivers an answer that was written just before the end", async () => {
    const { events } = await turn([rpc('"id":3,"result":{"stopReason":"end_turn"}'), "exit 0"]);
    expect(events.map(event => event.type)).toEqual(["text_delta", "done"]);
    expect(await until(() => !isRunning(helperPid()))).toBe(true);
  }, 20_000);

  test.skipIf(process.platform !== "linux" || !setsid).each([["fails", "exit 3"], ["answers", rpc('"id":3,"result":{"stopReason":"end_turn"}') + "; exit 0"]])("closes its end of the output when the CLI %s and the helper has left the group", async (_, rest) => {
    let cli: AcpChildProcess | undefined;
    await turn([rest], inOwnSession, child => { cli = child; });
    expect([cli!.stdout?.destroyed, cli!.stderr?.destroyed]).toEqual([true, true]);
    expect(isRunning(helperPid())).toBe(true);
  }, 20_000);

  // A helper in a session of its own is out of reach. It must not keep the request open, and once the CLI's exit has been
  // handled its group id may belong to somebody else, so nothing may be sent there any more.
  test.skipIf(process.platform !== "linux" || !setsid)("sends no late signal to the group when the helper has left it", async () => {
    const signals: { group: number; at: number }[] = [];
    const kill = process.kill.bind(process);
    const spy = spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (pid < 0 && signal !== 0) signals.push({ group: -pid, at: Date.now() });
      return kill(pid, signal);
    });
    try {
      const { events } = await turn(["echo $$ > '" + join(dir, "cli") + "'", "exit 3"], inOwnSession);
      const ended = Date.now();
      expect(events.at(-1)).toMatchObject({ type: "error", code: "grok_acp_protocol" });
      const cli = Number(readFileSync(join(dir, "cli"), "utf8"));
      const late = signals.filter(({ group, at }) => group === cli && ended - at < 500);
      expect(signals.some(({ group }) => group === cli)).toBe(true);
      expect(late).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  }, 20_000);
});
