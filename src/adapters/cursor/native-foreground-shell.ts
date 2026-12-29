import { resolve } from "node:path";
import { create } from "@bufbuild/protobuf";
import {
  ShellFailureSchema,
  ShellResultSchema,
  ShellStreamExitSchema,
  ShellStreamSchema,
  ShellStreamStartSchema,
  ShellStreamStderrSchema,
  ShellStreamStdoutSchema,
  ShellSuccessSchema,
  type ExecServerMessage,
} from "./gen/agent_pb";
import { execBytes, execStreamCloseBytes } from "./native-exec-common";

export interface ForegroundShellResult {
  stdout: string;
  stderr: string;
  code: number;
  aborted: boolean;
  signal: string;
}

/** Keep the transport's shutdown fence even while foreground execution is unavailable. */
export class CursorForegroundShellOwner {
  private closed = false;

  get activeCount(): number { return 0; }
  get isClosed(): boolean { return this.closed; }

  async close(): Promise<void> { this.closed = true; }
}

/** Rejection text when Cursor-native shell is denied by policy. */
export function nativeShellDisabledMessage(hint?: string): string {
  if (hint) return hint;
  // Do not insist on "the same command" — that steers models into replaying bash/CMD idioms through the
  // Codex bridge on Windows PowerShell 5.1 and looping.
  return (
    "Re-issue this command NOW through the catalog shell tool (`shell_command` or `exec_command`; the long `mcp_opencodex-responses_*` display name is the same tool). "
    + "Adapt the command for the Codex client host shell before calling the bridge "
    + "(Windows PowerShell 5.1: no CMD `cd /d`, no bash heredocs; `&&`/`||` are unsupported parser errors — prefer the bridge working-directory argument for directory changes, and use `if ($?) { ... }` for success-gated follow-up steps; do not treat `;` as a substitute for `&&`). "
    + "Make at most one corrected bridge attempt after a failure, then report the error and stop — do not repeat equivalent failing commands. "
    + "Do NOT narrate this redirect, do NOT comment on tool availability, and do NOT re-announce the task — just make the bridge call."
  );
}

export function foregroundShellUnavailableMessage(redirectHint?: string): string {
  return "Cursor foreground native shell is unavailable without kernel-backed descendant ownership. "
    + (redirectHint ?? "Use the client shell tool instead.");
}

export function runForegroundShell(
  _command: string,
  _cwd: string,
  _hardTimeout: number,
  owner = new CursorForegroundShellOwner(),
  signal?: AbortSignal,
  redirectHint?: string,
): Promise<ForegroundShellResult> {
  // A POSIX process group is not a descendant owner: a child can leave it with setsid(), including after
  // closing its inherited pipes. Windows needs a job object for the same lifetime guarantee.
  const cancelled = owner.isClosed || signal?.aborted;
  return Promise.resolve({
    stdout: "",
    stderr: cancelled ? "Cursor shell cancelled." : foregroundShellUnavailableMessage(redirectHint),
    code: 1,
    aborted: true,
    signal: "",
  });
}

function rejectedShellResult(command: string, cwd: string, started: number, hint?: string) {
  return create(ShellResultSchema, {
    result: {
      case: "failure",
      value: create(ShellFailureSchema, {
        command,
        workingDirectory: cwd,
        exitCode: 1,
        signal: "",
        stdout: "",
        stderr: nativeShellDisabledMessage(hint),
        executionTime: Date.now() - started,
        aborted: true,
      }),
    },
  });
}

export function rejectShellExecForPolicy(execMsg: ExecServerMessage, hint?: string): Uint8Array {
  if (execMsg.message.case !== "shellArgs") throw new Error("invalid shell exec");
  const args = execMsg.message.value;
  return execBytes(execMsg, "shellResult", rejectedShellResult(args.command, resolve(args.workingDirectory || process.cwd()), Date.now(), hint));
}

export function shellExec(execMsg: ExecServerMessage, redirectHint?: string): Uint8Array {
  // Synchronous shellArgs needs the same admission fence as shellStreamArgs.
  return rejectShellExecForPolicy(execMsg, foregroundShellUnavailableMessage(redirectHint ?? nativeShellDisabledMessage()));
}

export function rejectShellStreamExecForPolicy(execMsg: ExecServerMessage, hint?: string): Uint8Array[] {
  if (execMsg.message.case !== "shellStreamArgs") throw new Error("invalid shell stream exec");
  const args = execMsg.message.value;
  const cwd = resolve(args.workingDirectory || process.cwd());
  const started = Date.now();
  return [
    execBytes(execMsg, "shellStream", create(ShellStreamSchema, {
      event: { case: "start", value: create(ShellStreamStartSchema, { sandboxPolicy: args.requestedSandboxPolicy }) },
    })),
    execBytes(execMsg, "shellStream", create(ShellStreamSchema, {
      event: { case: "stderr", value: create(ShellStreamStderrSchema, { data: nativeShellDisabledMessage(hint) }) },
    })),
    execBytes(execMsg, "shellStream", create(ShellStreamSchema, {
      event: { case: "exit", value: create(ShellStreamExitSchema, { code: 1, cwd, aborted: true }) },
    })),
    execBytes(execMsg, "shellResult", rejectedShellResult(args.command, cwd, started, hint)),
    execStreamCloseBytes(execMsg),
  ];
}

export async function shellStreamExec(
  execMsg: ExecServerMessage,
  owner?: CursorForegroundShellOwner,
  signal?: AbortSignal,
  redirectHint?: string,
): Promise<Uint8Array[]> {
  if (execMsg.message.case !== "shellStreamArgs") throw new Error("invalid shell stream exec");
  const args = execMsg.message.value;
  const cwd = resolve(args.workingDirectory || process.cwd());
  const started = Date.now();
  const replies = [
    execBytes(execMsg, "shellStream", create(ShellStreamSchema, {
      event: { case: "start", value: create(ShellStreamStartSchema, { sandboxPolicy: args.requestedSandboxPolicy }) },
    })),
  ];
  const result = await runForegroundShell(args.command, cwd, args.hardTimeout ?? 120_000, owner, signal, redirectHint ?? nativeShellDisabledMessage());
  if (result.stdout && !result.aborted) {
    replies.push(execBytes(execMsg, "shellStream", create(ShellStreamSchema, {
      event: { case: "stdout", value: create(ShellStreamStdoutSchema, { data: result.stdout }) },
    })));
  }
  if (result.stderr && !result.aborted) {
    replies.push(execBytes(execMsg, "shellStream", create(ShellStreamSchema, {
      event: { case: "stderr", value: create(ShellStreamStderrSchema, { data: result.stderr }) },
    })));
  }
  replies.push(execBytes(execMsg, "shellStream", create(ShellStreamSchema, {
    event: { case: "exit", value: create(ShellStreamExitSchema, { code: result.code, cwd, aborted: result.aborted }) },
  })));
  const shellResult = result.code === 0 && !result.aborted
    ? create(ShellResultSchema, {
        result: {
          case: "success",
          value: create(ShellSuccessSchema, {
            command: args.command,
            workingDirectory: cwd,
            exitCode: result.code,
            signal: result.signal,
            stdout: result.stdout,
            stderr: result.stderr,
            executionTime: Date.now() - started,
          }),
        },
      })
    : create(ShellResultSchema, {
        result: {
          case: "failure",
          value: create(ShellFailureSchema, {
            command: args.command,
            workingDirectory: cwd,
            exitCode: result.code,
            signal: result.signal,
            stdout: result.stdout,
            stderr: result.stderr,
            executionTime: Date.now() - started,
            aborted: result.aborted,
          }),
        },
      });
  replies.push(execBytes(execMsg, "shellResult", shellResult));
  replies.push(execStreamCloseBytes(execMsg));
  return replies;
}
