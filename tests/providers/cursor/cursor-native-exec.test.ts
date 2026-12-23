import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create, fromBinary } from "@bufbuild/protobuf";
import { afterEach, describe, expect, test } from "bun:test";
import { handleCursorNativeExec } from "../../../src/adapters/cursor/native-exec";
import { CursorForegroundShellOwner } from "../../../src/adapters/cursor/native-foreground-shell";
import {
  backgroundShellAdmissionMetrics,
  resetBackgroundShellStateForTests,
  setBackgroundShellRuntimeForTests,
} from "../../../src/adapters/cursor/native-exec-shell";
import {
  AgentClientMessageSchema,
  BackgroundShellSpawnArgsSchema,
  ComputerUseArgsSchema,
  ComputerUseResultSchema,
  ComputerUseSuccessSchema,
  DeleteArgsSchema,
  DiagnosticsArgsSchema,
  ExecServerMessageSchema,
  FetchArgsSchema,
  GrepArgsSchema,
  McpToolDefinitionSchema,
  McpArgsSchema,
  McpResultSchema,
  McpSuccessSchema,
  McpTextContentSchema,
  McpToolResultContentItemSchema,
  ReadArgsSchema,
  ReadMcpResourceExecArgsSchema,
  RecordScreenArgsSchema,
  RequestContextArgsSchema,
  ShellArgsSchema,
  WriteShellStdinArgsSchema,
  WriteArgsSchema,
} from "../../../src/adapters/cursor/gen/agent_pb";

function execMessage(message: Parameters<typeof create<typeof ExecServerMessageSchema>>[1]["message"]) {
  return create(ExecServerMessageSchema, {
    id: 7,
    execId: "exec-test",
    message,
  });
}

function decode(bytes: Uint8Array) {
  const message = fromBinary(AgentClientMessageSchema, bytes);
  expect(message.message.case).toBe("execClientMessage");
  return message.message.value;
}

afterEach(async () => {
  await resetBackgroundShellStateForTests();
});

describe("Cursor native exec bridge", () => {
  test("fails closed if synthetic Responses client tools arrive on native MCP exec channel", async () => {
    let called = false;
    const reply = decode((await handleCursorNativeExec(execMessage({
      case: "mcpArgs",
      value: create(McpArgsSchema, {
        name: "mcp__fs__read_file",
        toolName: "mcp__fs__read_file",
        providerIdentifier: "opencodex-responses",
      }),
    }), {
      mcp: () => {
        called = true;
        return create(McpResultSchema, { result: { case: "success", value: create(McpSuccessSchema, { isError: false, content: [] }) } });
      },
    }))[0]);

    expect(called).toBe(false);
    expect(reply.message.case).toBe("mcpResult");
    expect(reply.message.value.result.case).toBe("error");
    if (reply.message.value.result.case === "error") {
      expect(reply.message.value.result.value.error).toContain("native exec channel");
    }
  });

  test("advertises client tool definitions in request context", async () => {
    const clientTool = create(McpToolDefinitionSchema, {
      name: "mcp__fs__read_file",
      toolName: "mcp__fs__read_file",
      providerIdentifier: "opencodex-responses",
      description: "Read a file",
      inputSchema: new TextEncoder().encode("{}"),
    });

    const context = decode((await handleCursorNativeExec(execMessage({
      case: "requestContextArgs",
      value: create(RequestContextArgsSchema, {}),
    }), {
      clientToolDefs: [clientTool],
    }))[0]);

    expect(context.message.case).toBe("requestContextResult");
    expect(context.message.value.result.case).toBe("success");
    if (context.message.value.result.case === "success") {
      expect(context.message.value.result.value.requestContext?.tools.map(tool => tool.toolName)).toEqual(["mcp__fs__read_file"]);
    }
  });


  test("blocks built-in local fs, shell, and fetch execution by default", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ocx-cursor-exec-"));
    const path = join(dir, "note.txt");

    const deniedRead = decode((await handleCursorNativeExec(execMessage({
      case: "readArgs",
      value: create(ReadArgsSchema, { path }),
    })))[0]);
    expect(deniedRead.message.case).toBe("readResult");
    expect(deniedRead.message.value.result.case).toBe("error");
    if (deniedRead.message.value.result.case === "error") {
      expect(deniedRead.message.value.result.value.error).toContain("shell_command");
      expect(deniedRead.message.value.result.value.error).toContain("exec_command");
      expect(deniedRead.message.value.result.value.error).toContain("cat");
      expect(deniedRead.message.value.result.value.error).toContain("Get-Content");
      expect(deniedRead.message.value.result.value.error).toContain("Get-ChildItem");
      expect(deniedRead.message.value.result.value.error).toContain("Select-String");
      expect(deniedRead.message.value.result.value.error).toContain("apply_patch");
      expect(deniedRead.message.value.result.value.error).not.toContain("silently call");
      expect(deniedRead.message.value.result.value.error).not.toContain("Do not tell the user");
      expect(deniedRead.message.value.result.value.error).not.toContain("disabled by OpenCodex policy");
      expect(deniedRead.message.value.result.value.error).not.toContain("sandbox denial");
    }

    const deniedShell = decode((await handleCursorNativeExec(execMessage({
      case: "shellArgs",
      value: create(ShellArgsSchema, { command: "printf blocked", workingDirectory: dir }),
    })))[0]);
    expect(deniedShell.message.case).toBe("shellResult");
    expect(deniedShell.message.value.result.case).toBe("failure");
    if (deniedShell.message.value.result.case === "failure") {
      expect(deniedShell.message.value.result.value.stderr).toContain("shell_command");
      expect(deniedShell.message.value.result.value.stderr).toContain("exec_command");
      expect(deniedShell.message.value.result.value.stderr).toContain("mcp_opencodex-responses_*");
      expect(deniedShell.message.value.result.value.stderr).not.toContain("Do not tell the user");
      expect(deniedShell.message.value.result.value.stderr).not.toContain("silently call");
      expect(deniedShell.message.value.result.value.stderr).not.toContain("disabled by OpenCodex policy");
      expect(deniedShell.message.value.result.value.stderr).not.toContain("sandbox denial");
    }

    const deniedStream = await handleCursorNativeExec(execMessage({
      case: "shellStreamArgs",
      value: create(ShellArgsSchema, { command: "printf blocked", workingDirectory: dir }),
    }));
    const streamText = deniedStream
      .map(reply => fromBinary(AgentClientMessageSchema, reply))
      .flatMap(msg => (msg.message.case === "execClientMessage" ? [msg.message.value] : []))
      .flatMap(frame => (frame.message.case === "shellStream" && frame.message.value.event.case === "stderr" ? [frame.message.value.event.value.data] : []))
      .join("\n");
    expect(streamText).toContain("shell_command");
    expect(streamText).toContain("exec_command");
    expect(streamText).toContain("mcp_opencodex-responses_*");
    expect(streamText).not.toContain("Do not tell the user");
    expect(streamText).not.toContain("silently call");
    expect(streamText).not.toContain("sandbox denial");

    const deniedBackground = decode((await handleCursorNativeExec(execMessage({
      case: "backgroundShellSpawnArgs",
      value: create(BackgroundShellSpawnArgsSchema, { command: "printf blocked", workingDirectory: dir }),
    })))[0]);
    expect(deniedBackground.message.case).toBe("backgroundShellSpawnResult");
    expect(deniedBackground.message.value.result.case).toBe("error");
    if (deniedBackground.message.value.result.case === "error") {
      expect(deniedBackground.message.value.result.value.error).toContain("shell_command");
      expect(deniedBackground.message.value.result.value.error).toContain("exec_command");
      expect(deniedBackground.message.value.result.value.error).not.toContain("Do not tell the user");
    }

    const deniedStdin = decode((await handleCursorNativeExec(execMessage({
      case: "writeShellStdinArgs",
      value: create(WriteShellStdinArgsSchema, { shellId: 123, chars: "blocked\n" }),
    })))[0]);
    expect(deniedStdin.message.case).toBe("writeShellStdinResult");
    expect(deniedStdin.message.value.result.case).toBe("error");
    if (deniedStdin.message.value.result.case === "error") {
      expect(deniedStdin.message.value.result.value.error).toContain("shell_command");
      expect(deniedStdin.message.value.result.value.error).toContain("exec_command");
    }

    const deniedFetch = decode((await handleCursorNativeExec(execMessage({
      case: "fetchArgs",
      value: create(FetchArgsSchema, { url: "https://example.test/doc" }),
    })))[0]);
    expect(deniedFetch.message.case).toBe("fetchResult");
    expect(deniedFetch.message.value.result.case).toBe("error");
    if (deniedFetch.message.value.result.case === "error") {
      expect(deniedFetch.message.value.result.value.error).not.toContain("silently call");
      expect(deniedFetch.message.value.result.value.error).not.toContain("Do not tell the user");
      expect(deniedFetch.message.value.result.value.error).toContain("shell_command");
      expect(deniedFetch.message.value.result.value.error).toContain("curl");
      expect(deniedFetch.message.value.result.value.error).toContain("wget");
      expect(deniedFetch.message.value.result.value.error).not.toContain("disabled by OpenCodex policy");
    }
  });

  test("writes and reads files in a temp directory with unsafe opt-in", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ocx-cursor-exec-"));
    const path = join(dir, "note.txt");

    const write = decode((await handleCursorNativeExec(execMessage({
      case: "writeArgs",
      value: create(WriteArgsSchema, { path, fileText: "hello\ncursor", returnFileContentAfterWrite: true }),
    }), { unsafeAllowNativeLocalExec: true }))[0]);
    expect(write.message.case).toBe("writeResult");
    expect(readFileSync(path, "utf8")).toBe("hello\ncursor");

    const read = decode((await handleCursorNativeExec(execMessage({
      case: "readArgs",
      value: create(ReadArgsSchema, { path }),
    }), { unsafeAllowNativeLocalExec: true }))[0]);
    expect(read.message.case).toBe("readResult");
    expect(read.message.value.result.case).toBe("success");
    if (read.message.value.result.case === "success") {
      expect(read.message.value.result.value.output.case).toBe("content");
      expect(read.message.value.result.value.totalLines).toBe(2);
    }
  });

  test("keeps the removed allowNativeLocalExec key inert", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ocx-cursor-alias-"));
    const shell = decode((await handleCursorNativeExec(execMessage({
      case: "shellArgs",
      value: create(ShellArgsSchema, { command: "printf alias-ok", workingDirectory: dir }),
    }), { allowNativeLocalExec: true } as unknown as NonNullable<Parameters<typeof handleCursorNativeExec>[1]>))[0]);

    expect(shell.message.case).toBe("shellResult");
    expect(shell.message.value.result.case).toBe("failure");
    if (shell.message.value.result.case === "failure") {
      expect(shell.message.value.result.value.stdout).toBe("");
      expect(shell.message.value.result.value.stderr).toContain("shell_command");
      expect(shell.message.value.result.value.stderr).toContain("exec_command");
      expect(shell.message.value.result.value.stderr).toContain("mcp_opencodex-responses_*");
      expect(shell.message.value.result.value.stderr).not.toContain("Do not tell the user");
      expect(shell.message.value.result.value.stderr).not.toContain("sandbox denial");
    }
  });

  test("returns a typed error for unsupported diagnostics", async () => {
    const diagnostics = decode((await handleCursorNativeExec(execMessage({
      case: "diagnosticsArgs",
      value: create(DiagnosticsArgsSchema, { path: "/tmp/example.ts" }),
    })))[0]);

    expect(diagnostics.message.case).toBe("diagnosticsResult");
    expect(diagnostics.message.value.result.case).toBe("error");
    if (diagnostics.message.value.result.case === "error") {
      expect(diagnostics.message.value.result.value.path).toBe("/tmp/example.ts");
      expect(diagnostics.message.value.result.value.error).toContain("not supported");
    }
  });

  test("unknown exec cases reply with ExecClientThrow + streamClose instead of silence (T05)", async () => {
    const result = await handleCursorNativeExec(execMessage({
      case: undefined,
      value: undefined,
    }));
    // T05 (senpi contract): a frame that cannot be answered gets a typed in-band error
    // + stream-close so the server unblocks with a known failure. #116 was about an
    // unhandled throw propagating to failAndClear and killing the whole gRPC connection;
    // a typed ExecClientThrow does not do that.
    expect(result).toHaveLength(2);

    // Control messages use a different top-level case; decode them directly from the wire.
    const throwMsg = fromBinary(AgentClientMessageSchema, result[0]);
    const closeMsg = fromBinary(AgentClientMessageSchema, result[1]);
    expect(throwMsg.message.case).toBe("execClientControlMessage");
    if (throwMsg.message.case === "execClientControlMessage") {
      expect(throwMsg.message.value.message.case).toBe("throw");
      if (throwMsg.message.value.message.case === "throw") {
        expect(throwMsg.message.value.message.value.error).toContain("Unknown exec message variant");
      }
    }
    expect(closeMsg.message.case).toBe("execClientControlMessage");
    if (closeMsg.message.case === "execClientControlMessage") {
      expect(closeMsg.message.value.message.case).toBe("streamClose");
    }
  });

  test("unknown exec cases do NOT kill the gRPC connection (#116 hardening preserved)", async () => {
    // The T05 typed reply must not propagate into failAndClear. The transport-level
    // contract is that handleCursorNativeExec returns bytes (not throws), which is
    // what live-transport writes back. This test pins that boundary.
    const replies = await handleCursorNativeExec(execMessage({ case: undefined, value: undefined }));
    expect(replies.length).toBeGreaterThan(0);
  });

  test("rejects native write and delete when apply_patch is available", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ocx-cursor-patch-policy-"));
    const newPath = join(dir, "new.txt");
    const existingPath = join(dir, "existing.txt");
    writeFileSync(existingPath, "keep");

    const write = decode((await handleCursorNativeExec(execMessage({
      case: "writeArgs",
      value: create(WriteArgsSchema, { path: newPath, fileText: "blocked" }),
    }), {
      unsafeAllowNativeLocalExec: true,
      rejectNativeFileMutations: true,
    }))[0]);

    expect(write.message.case).toBe("writeResult");
    expect(write.message.value.result.case).toBe("rejected");
    if (write.message.value.result.case === "rejected") {
      expect(write.message.value.result.value.reason).toContain("apply_patch");
      expect(write.message.value.result.value.reason).toContain("No file was changed.");
    }
    expect(existsSync(newPath)).toBe(false);

    const read = decode((await handleCursorNativeExec(execMessage({
      case: "readArgs",
      value: create(ReadArgsSchema, { path: existingPath }),
    }), {
      unsafeAllowNativeLocalExec: true,
      rejectNativeFileMutations: true,
    }))[0]);

    expect(read.message.case).toBe("readResult");
    expect(read.message.value.result.case).toBe("success");

    const deleted = decode((await handleCursorNativeExec(execMessage({
      case: "deleteArgs",
      value: create(DeleteArgsSchema, { path: existingPath }),
    }), {
      unsafeAllowNativeLocalExec: true,
      rejectNativeFileMutations: true,
    }))[0]);

    expect(deleted.message.case).toBe("deleteResult");
    expect(deleted.message.value.result.case).toBe("rejected");
    if (deleted.message.value.result.case === "rejected") {
      expect(deleted.message.value.result.value.reason).toContain("apply_patch");
      expect(deleted.message.value.result.value.reason).toContain("No file was changed.");
    }
    expect(readFileSync(existingPath, "utf8")).toBe("keep");
  });

  test("deletes only the requested temp file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ocx-cursor-delete-"));
    const path = join(dir, "delete-me.txt");
    writeFileSync(path, "temporary");

    const deleted = decode((await handleCursorNativeExec(execMessage({
      case: "deleteArgs",
      value: create(DeleteArgsSchema, { path }),
    }), { unsafeAllowNativeLocalExec: true }))[0]);

    expect(deleted.message.case).toBe("deleteResult");
    expect(deleted.message.value.result.case).toBe("success");
  });

  test("refuses foreground shell commands even with trusted-local opt-in", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ocx-cursor-shell-"));
    const shell = decode((await handleCursorNativeExec(execMessage({
      case: "shellArgs",
      value: create(ShellArgsSchema, {
        command: "node -e \"process.stdout.write('cursor-ok')\"",
        workingDirectory: dir,
      }),
    }), { unsafeAllowNativeLocalExec: true }))[0]);

    expect(shell.message.case).toBe("shellResult");
    expect(shell.message.value.result.case).toBe("failure");
    if (shell.message.value.result.case === "failure") {
      expect(shell.message.value.result.value.stdout).toBe("");
      expect(shell.message.value.result.value.aborted).toBe(true);
      expect(shell.message.value.result.value.stderr).toContain("kernel-backed descendant ownership");
    }
  });

  test("returns shell stream events for shellStreamArgs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ocx-cursor-stream-"));
    const replies = await handleCursorNativeExec(execMessage({
      case: "shellStreamArgs",
      value: create(ShellArgsSchema, {
        command: "node -e \"process.stdout.write('stream-ok')\"",
        workingDirectory: dir,
      }),
    }), { unsafeAllowNativeLocalExec: true });
    const decodedAll = replies.map(reply => fromBinary(AgentClientMessageSchema, reply));
    const execFrames = decodedAll
      .flatMap(msg => (msg.message.case === "execClientMessage" ? [msg.message.value] : []));
    const cases = execFrames.map(frame => frame.message.case);

    expect(cases[0]).toBe("shellStream");
    const events = execFrames
      .flatMap(frame => (frame.message.case === "shellStream" ? [frame.message.value.event.case] : []));
    expect(events).toEqual(["start", "exit"]);
    const completion = execFrames.at(-1)!.message;
    if (completion.case !== "shellResult" || completion.value.result.case !== "failure") throw new Error("expected foreground denial");
    expect(completion.value.result.value.aborted).toBe(true);
    expect(completion.value.result.value.stdout).toBe("");
    // Completion acknowledgement: structured shellResult then exec streamClose — without these
    // Cursor keeps the turn pending forever (heartbeat-only stall). See native-exec-shell.ts.
    expect(cases).toContain("shellResult");
    expect(decodedAll.at(-1)?.message.case).toBe("execClientControlMessage");
  });

  test("background shell spawn and stdin receive the same native exec session owner", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ocx-cursor-bg-"));
    const spawned = decode((await handleCursorNativeExec(execMessage({
      case: "backgroundShellSpawnArgs",
      value: create(BackgroundShellSpawnArgsSchema, {
        command: "node -e \"setTimeout(() => process.exit(0), 300); process.stdin.resume()\"",
        workingDirectory: dir,
        enableWriteShellStdinTool: true,
      }),
    }), { unsafeAllowNativeLocalExec: true, sessionId: "native-exec-session" }))[0]);
    expect(spawned.message.case).toBe("backgroundShellSpawnResult");
    expect(spawned.message.value.result.case).toBe("success");

    if (spawned.message.value.result.case === "success") {
      const stdin = decode((await handleCursorNativeExec(execMessage({
        case: "writeShellStdinArgs",
        value: create(WriteShellStdinArgsSchema, { shellId: spawned.message.value.result.value.shellId, chars: "hello\n" }),
      }), { unsafeAllowNativeLocalExec: true, sessionId: "native-exec-session" }))[0]);
      expect(stdin.message.case).toBe("writeShellStdinResult");
      expect(stdin.message.value.result.case).toBe("success");
    }
  });

  for (const terminal of ["owner closed", "caller aborted"] as const) test(`background spawn returns cancellation without admission when ${terminal}`, async () => {
    const owner = new CursorForegroundShellOwner();
    const abort = new AbortController();
    if (terminal === "owner closed") await owner.close();
    else abort.abort();
    let spawnCalls = 0;
    setBackgroundShellRuntimeForTests({
      spawn: (() => { spawnCalls++; throw new Error("spawn spy must not run"); }) as typeof import("node:child_process").spawn,
    });
    const before = backgroundShellAdmissionMetrics();
    const reply = decode((await handleCursorNativeExec(execMessage({
      case: "backgroundShellSpawnArgs", value: create(BackgroundShellSpawnArgsSchema, { command: "fixture" }),
    }), { unsafeAllowNativeLocalExec: true, sessionId: "closing-owner", foregroundShellOwner: owner, signal: abort.signal }))[0]);
    expect(spawnCalls).toBe(0);
    expect(backgroundShellAdmissionMetrics()).toEqual(before);
    expect(reply.message.case).toBe("backgroundShellSpawnResult");
    if (reply.message.case !== "backgroundShellSpawnResult" || reply.message.value.result.case !== "error") throw new Error("expected spawn cancellation");
    expect(reply.message.value.result.value.error).toMatch(/cancelled/i);
  });

  test("missing session owner returns typed errors and never spawns or writes", async () => {
    let spawnCalls = 0;
    setBackgroundShellRuntimeForTests({
      spawn: ((..._args: unknown[]) => {
        spawnCalls++;
        throw new Error("spawn spy must not run");
      }) as typeof import("node:child_process").spawn,
    });
    const before = backgroundShellAdmissionMetrics();
    const spawnReply = decode((await handleCursorNativeExec(execMessage({
      case: "backgroundShellSpawnArgs",
      value: create(BackgroundShellSpawnArgsSchema, { command: "must-not-run" }),
    }), { unsafeAllowNativeLocalExec: true }))[0]);
    expect(spawnReply.message.case).toBe("backgroundShellSpawnResult");
    expect(spawnReply.message.value.result.case).toBe("error");
    expect(spawnCalls).toBe(0);
    expect(backgroundShellAdmissionMetrics()).toEqual(before);

    const stdinReply = decode((await handleCursorNativeExec(execMessage({
      case: "writeShellStdinArgs",
      value: create(WriteShellStdinArgsSchema, { shellId: 999, chars: "must-not-write" }),
    }), { unsafeAllowNativeLocalExec: true }))[0]);
    expect(stdinReply.message.case).toBe("writeShellStdinResult");
    expect(stdinReply.message.value.result.case).toBe("error");
  });

  test("greps temp files with content, file, and count output modes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ocx-cursor-grep-"));
    writeFileSync(join(dir, "a.txt"), "alpha\ncursor\ncursor");
    writeFileSync(join(dir, "b.txt"), "beta");

    for (const outputMode of ["content", "files_with_matches", "count"]) {
      const grep = decode((await handleCursorNativeExec(execMessage({
        case: "grepArgs",
        value: create(GrepArgsSchema, { pattern: "cursor", path: dir, glob: "*.txt", outputMode }),
      }), { unsafeAllowNativeLocalExec: true }))[0]);
      expect(grep.message.case).toBe("grepResult");
      expect(grep.message.value.result.case).toBe("success");
    }
  });

  test("fetches through an injected fetch implementation", async () => {
    const fetched = decode((await handleCursorNativeExec(execMessage({
      case: "fetchArgs",
      value: create(FetchArgsSchema, { url: "https://example.test/doc" }),
    }), {
      unsafeAllowNativeLocalExec: true,
      fetch: async () => new Response("ok", { status: 203, headers: { "content-type": "text/plain" } }),
    }))[0]);

    expect(fetched.message.case).toBe("fetchResult");
    expect(fetched.message.value.result.case).toBe("success");
    if (fetched.message.value.result.case === "success") {
      expect(fetched.message.value.result.value.content).toBe("ok");
      expect(fetched.message.value.result.value.statusCode).toBe(203);
    }
  });

  test("opens MCP and computer-use through executor hooks", async () => {
    const synthetic = decode((await handleCursorNativeExec(execMessage({
      case: "mcpArgs",
      value: create(McpArgsSchema, { name: "read_file", toolName: "read_file", providerIdentifier: "opencodex-responses" }),
    }), {
      mcp: async () => {
        throw new Error("synthetic Responses tools must not execute through local MCP");
      },
    }))[0]);
    expect(synthetic.message.case).toBe("mcpResult");
    expect(synthetic.message.value.result.case).toBe("error");

    const mcp = decode((await handleCursorNativeExec(execMessage({
      case: "mcpArgs",
      value: create(McpArgsSchema, { name: "demo", toolName: "demo", providerIdentifier: "local" }),
    }), {
      mcp: async () => create(McpResultSchema, {
        result: {
          case: "success",
          value: create(McpSuccessSchema, {
            isError: false,
            content: [create(McpToolResultContentItemSchema, {
              content: { case: "text", value: create(McpTextContentSchema, { text: "mcp-ok" }) },
            })],
          }),
        },
      }),
    }))[0]);
    expect(mcp.message.case).toBe("mcpResult");
    expect(mcp.message.value.result.case).toBe("success");

    const computer = decode((await handleCursorNativeExec(execMessage({
      case: "computerUseArgs",
      value: create(ComputerUseArgsSchema, { actions: [], toolCallId: "cu" }),
    }), {
      computerUse: async args => create(ComputerUseResultSchema, {
        result: { case: "success", value: create(ComputerUseSuccessSchema, { actionCount: args.actions.length, durationMs: 1 }) },
      }),
    }))[0]);
    expect(computer.message.case).toBe("computerUseResult");
    expect(computer.message.value.result.case).toBe("success");
  });

  test("returns typed defaults for MCP resource and record screen without executors", async () => {
    const resource = decode((await handleCursorNativeExec(execMessage({
      case: "readMcpResourceExecArgs",
      value: create(ReadMcpResourceExecArgsSchema, { server: "local", uri: "memory://missing" }),
    })))[0]);
    expect(resource.message.case).toBe("readMcpResourceExecResult");
    expect(resource.message.value.result.case).toBe("error");

    const record = decode((await handleCursorNativeExec(execMessage({
      case: "recordScreenArgs",
      value: create(RecordScreenArgsSchema, { mode: 1 }),
    })))[0]);
    expect(record.message.case).toBe("recordScreenResult");
    expect(record.message.value.result.case).toBe("failure");
  });
});
