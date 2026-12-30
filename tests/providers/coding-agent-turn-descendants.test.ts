import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLAUDE_CLI_PROFILE, clearClaudeCliBinaryCache } from "../../src/adapters/claude-cli/profiles";
import { CODEBUDDY_GLOBAL_PROFILE } from "../../src/adapters/codebuddy/profiles";
import type { CodingAgentProviderProfile } from "../../src/adapters/coding-agent/profile";
import { killOrphanedGroup, runCodingAgentTurn, type CodingAgentDeps } from "../../src/adapters/coding-agent/turn";
import { QODER_GLOBAL_PROFILE } from "../../src/adapters/qoder/profiles";
import type { AdapterEvent, OcxParsedRequest, OcxProviderConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";

/**
 * Real processes through the production spawn. A CLI can start a helper of its own, which stays in the
 * CLI's process group and must not outlive the turn, however the CLI ends and whatever the helper ignores.
 */
const RESULT = '{"type":"result","subtype":"success","is_error":false}';
const answer = "printf '%s\\n' '" + RESULT + "'";
/** One word of a shell command, whatever the path contains. */
const quoted = (path: string) => "'" + path.replaceAll("'", "'\\''") + "'";
/** Absolute, because a CLI may run with a shorter PATH than this process. */
const setsid = Bun.which("setsid");
const inOwnSession = setsid ? quoted(setsid) + " " : "";
let dir = "";
let helperFile = "";

beforeEach(() => {
  clearClaudeCliBinaryCache();
  // With an apostrophe, as TMPDIR may have one.
  dir = mkdtempSync(join(tmpdir(), "ocx-coding-agent's-descendants-"));
  helperFile = join(dir, "helper");
});
afterEach(() => {
  clearClaudeCliBinaryCache();
  if (existsSync(helperFile) && isRunning(helperPid())) process.kill(helperPid(), "SIGKILL");
  removeTreeWithRetry(dir);
});

const helperPid = () => Number(readFileSync(helperFile, "utf8"));

/** An ended process that its new parent has not collected yet still answers signal 0, so its state counts. */
function isRunning(pid: number): boolean {
  const state = Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)]).stdout.toString().trim();
  return state !== "" && !state.startsWith("Z");
}

async function isGone(pid: number): Promise<boolean> {
  for (const end = Date.now() + 2_000; Date.now() < end; await Bun.sleep(20)) if (!isRunning(pid)) return true;
  return false;
}

interface Options { profile?: CodingAgentProviderProfile; helperOutput?: string; launcher?: string; deps?: CodingAgentDeps }

/** A CLI that first starts the helper and waits until it has written its PID. */
function writeCli(helperTrap: string, rest: string, { helperOutput = "/dev/null 2>&1", launcher = "" }: Options = {}): string {
  const cli = join(dir, "claude");
  const helper = helperTrap + 'echo $$ > "$0.tmp"; mv "$0.tmp" "$0"; exec sleep 60';
  writeFileSync(cli, [
    "#!/bin/sh",
    launcher + "sh -c " + quoted(helper) + " " + quoted(helperFile) + " </dev/null >" + helperOutput + " &",
    "while [ ! -f " + quoted(helperFile) + " ]; do sleep 0.01; done",
    "read -r line",
    rest,
  ].join("\n") + "\n", { mode: 0o700 });
  return cli;
}

async function turn(helperTrap: string, rest: string, options: Options = {}): Promise<AdapterEvent[]> {
  const { profile = CLAUDE_CLI_PROFILE } = options;
  const cli = writeCli(helperTrap, rest, options);
  const events: AdapterEvent[] = [];
  await runCodingAgentTurn({
    profiles: [profile],
    provider: { adapter: profile.providerId, baseUrl: profile.canonicalBaseUrl, apiKey: "synthetic" } as OcxProviderConfig,
    parsed: { modelId: "claude-sonnet-4-5", context: { messages: [{ role: "user", content: "hi", timestamp: 1 }] }, stream: true, options: {} } as OcxParsedRequest,
    incoming: { headers: new Headers() } as Parameters<typeof runCodingAgentTurn>[0]["incoming"],
    emit: event => { events.push(event); },
    buildArgs: () => [],
    buildEnv: () => ({ PATH: "/usr/bin:/bin" }),
    deps: { which: () => cli, killGraceMs: 200, ...options.deps },
  });
  return events;
}

describe.skipIf(process.platform === "win32")("helpers of a coding-agent CLI after the turn", () => {
  test.each([CLAUDE_CLI_PROFILE, CODEBUDDY_GLOBAL_PROFILE, QODER_GLOBAL_PROFILE])("$label: a helper is ended when the CLI exits by itself", async (profile) => {
    const events = await turn("", answer + "; exit 0", { profile });
    expect(events.map(event => event.type)).toEqual(["done"]);
    expect(await isGone(helperPid())).toBe(true);
  }, 15_000);

  test("everything the CLI wrote before its exit arrives, also while the helper holds its output open", async () => {
    // More than a pipe holds, so the end is still unread when the CLI exits.
    const text = "x".repeat(150_000);
    const frames = [
      { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } },
      { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "end" } } },
    ];
    writeFileSync(join(dir, "frames"), frames.map(frame => JSON.stringify(frame) + "\n").join("") + RESULT + "\n");
    const events = await turn("", "cat " + quoted(join(dir, "frames")) + "; exit 0", { helperOutput: "&1" });
    expect(events.map(event => event.type)).toEqual(["text_delta", "text_delta", "done"]);
    expect(events.flatMap(event => event.type === "text_delta" ? [event.text] : []).join("")).toBe(text + "end");
    expect(await isGone(helperPid())).toBe(true);
  }, 15_000);

  test("a helper is ended when the CLI fails in the middle of a turn", async () => {
    const events = await turn("", "exit 17");
    expect(events).toMatchObject([{ type: "error", code: "process_exit_error" }]);
    expect(await isGone(helperPid())).toBe(true);
  }, 15_000);

  test("a helper that ignores SIGTERM is ended after an answered turn", async () => {
    // The CLI stays, as one with an open helper does, until the turn ends it.
    const events = await turn('trap "" TERM; ', answer + "; wait");
    expect(events.map(event => event.type)).toEqual(["done"]);
    expect(await isGone(helperPid())).toBe(true);
  }, 15_000);

  test.skipIf(!setsid)("no later signal goes to the group after the CLI's exit, also while its output stays open", async () => {
    const kill = spyOn(process, "kill");
    try {
      // In a session of its own the helper escapes the sweep, so "close" does not follow and the turn's timers run out.
      const events = await turn("", answer + "; exit 0", { helperOutput: "&1", launcher: inOwnSession });
      expect(events.map(event => event.type)).toEqual(["done"]);
      expect(isRunning(helperPid())).toBe(true);
      const toGroup = kill.mock.calls.filter(([pid]) => pid < 0);
      expect(toGroup).toEqual([[expect.any(Number), "SIGKILL"]]);
    } finally {
      kill.mockRestore();
    }
  }, 15_000);

  test.skipIf(!setsid)("a CLI that fails ends the turn with its exit code, also while a helper out of reach holds its output", async () => {
    const events = await Promise.race([turn("", "exit 17", { helperOutput: "&1", launcher: inOwnSession }), Bun.sleep(6_000).then(() => "still open")]);
    expect(events).toMatchObject([{ type: "error", code: "process_exit_error" }]);
  }, 15_000);

  test("the Windows tree kill is not aimed at the pid of a CLI that has already exited", async () => {
    const killed: number[] = [];
    const events = await turn("", "exit 17", { helperOutput: "&1", deps: {
      platform: "win32", killWindowsProcessTree: pid => { killed.push(pid); },
      spawn: ((command: string, args: string[], options: object) => spawn(command, args, { ...options, stdio: ["pipe", "pipe", "pipe"] })) as CodingAgentDeps["spawn"],
    } });
    expect(events).toMatchObject([{ type: "error", code: "process_exit_error" }]);
    expect(killed).toEqual([]);
  }, 15_000);

  test("a turn that is still running ends with the process that runs it", async () => {
    const cli = writeCli('trap "" TERM; ', "wait");
    const program = join(dir, "owner.ts");
    writeFileSync(program, [
      "import { existsSync } from 'node:fs';",
      "import { CLAUDE_CLI_PROFILE } from " + JSON.stringify(repoPath("src/adapters/claude-cli/profiles.ts")) + ";",
      "import { runCodingAgentTurn } from " + JSON.stringify(repoPath("src/adapters/coding-agent/turn.ts")) + ";",
      "const abort = new AbortController();",
      "void runCodingAgentTurn({",
      "  profiles: [CLAUDE_CLI_PROFILE], provider: { adapter: 'claude-cli', baseUrl: CLAUDE_CLI_PROFILE.canonicalBaseUrl },",
      "  parsed: { modelId: 'claude-sonnet-4-5', context: { messages: [{ role: 'user', content: 'hi', timestamp: 1 }] }, stream: true, options: {} },",
      "  incoming: { headers: new Headers(), abortSignal: abort.signal }, emit() {}, buildArgs: () => [], buildEnv: () => ({ PATH: '/usr/bin:/bin' }),",
      "  deps: { which: () => " + JSON.stringify(cli) + " },",
      "});",
      "while (!existsSync(" + JSON.stringify(helperFile) + ")) await Bun.sleep(10);",
      // As in a shutdown: the turn is given up, and no event of the CLI is delivered any more.
      "abort.abort();",
      "process.exit(0);",
    ].join("\n"));
    const owner = Bun.spawn([process.execPath, program], { stdout: "ignore", stderr: "pipe" });
    expect([await owner.exited, await new Response(owner.stderr).text()]).toEqual([0, ""]);
    expect(await isGone(helperPid())).toBe(true);
  }, 15_000);

  test("a group whose leader's pid was given to another process is left alone", async () => {
    // Its own group, as a recycled id would name it.
    const stranger = Bun.spawn(["sleep", "60"], { detached: true });
    const kill = spyOn(process, "kill");
    try {
      killOrphanedGroup(stranger.pid);
      expect(kill.mock.calls).toEqual([[stranger.pid, 0]]);
      expect(isRunning(stranger.pid)).toBe(true);
    } finally {
      kill.mockRestore();
      stranger.kill("SIGKILL");
      await stranger.exited;
    }
  });
});
