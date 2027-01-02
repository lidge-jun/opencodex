import { realpath, stat } from "node:fs/promises";
import { AGY_ACP_MIN_VERSION, readAgyExecutable } from "../adapters/agy-acp/binary";
import {
  DEFAULT_DELEGATION_TIMEOUT_MS,
  DEFAULT_MAX_CONCURRENT_TASKS,
  MAX_ALLOWED_WORKSPACES,
  resolveAgyDelegationConfig,
  resolveDelegationBinary,
} from "../agy-delegation/config";
import { MAX_TASK_CHARS } from "../agy-delegation/prompt";
import { clearUnconfirmedDelegationLocks, type AgyDelegationDeps, type AgyDelegationRunOptions, type ClearDelegationLocksResult } from "../agy-delegation/runner";
import { invokeAgySubagentTask } from "../agy-delegation/subagent-bridge";
import { runTaskDelegationCombo } from "../task-delegation-combo/runner";
import type { AgyDelegationTaskRequest, AgyDelegationTaskResult, OcxAgyDelegationConfig } from "../agy-delegation/types";
import { isFilesystemRoot, overlapsConfigHome } from "../agy-delegation/workspace";
import { readConfigDiagnostics } from "../config/diagnostics";
import { saveConfigPreservingClaudeCode } from "../config/live-reconcile";
import { withConfigMutationLockSync } from "../config/mutation-lock";
import { getConfigDir } from "../config/paths";
import { ConfigWritePublishedError } from "../config/persist-unlocked";
import { agyAcpUnattendedTargetIssues } from "../config/schema/agy-acp-references";
import type { OcxConfig } from "../types";
import { isAgentDriven, agentDrivenMarkers } from "./agent-driven";

import { parseAgyTaskArgs } from "./agy-task-args";
export { parseAgyTaskArgs } from "./agy-task-args";

interface AgyTaskCommandDeps {
  env?: NodeJS.ProcessEnv;
  configDir?: string;
  readConfig?: () => ReturnType<typeof readConfigDiagnostics>;
  saveConfig?: (config: OcxConfig) => void;
  runTask?: (request: AgyDelegationTaskRequest, options: AgyDelegationRunOptions) => Promise<AgyDelegationTaskResult>;
  runnerDeps?: AgyDelegationDeps;
  readStdin?: () => Promise<string>;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  serveMcp?: (options: { binaryPath?: string; allowedWorkspaces?: readonly string[]; configDir?: string }) => Promise<void>;
}

async function canonicalizeAllowedEntry(rawPath: string, configDir: string): Promise<string> {
  const resolved = await realpath(rawPath);
  const info = await stat(resolved);
  if (!info.isDirectory()) throw new Error("Allowed workspace must be an existing directory.");
  if (isFilesystemRoot(resolved)) throw new Error("Filesystem root cannot be added to allowedWorkspaces.");
  let resolvedConfigDir = configDir;
  try { resolvedConfigDir = await realpath(configDir); } catch { /* configDir may not exist yet */ }
  if (overlapsConfigHome(resolved, resolvedConfigDir)) {
    throw new Error("Choose a workspace separate from the OpenCodex configuration directory.");
  }
  return resolved;
}

function printUsageError(stderr: (text: string) => void): number {
  stderr(
    "Usage: ocx agy-task <status|enable|disable|config|run|mcp> [options]\n"
    + "  status [--json]\n"
    + "  enable [--workspace <abs>]... [--agy-bin <abs>] [--timeout-ms <ms>] [--max-concurrent <n>] [--mode <default|plan|accept-edits|auto>] [--json]\n"
    + "  disable [--json]\n"
    + "  config [--add-workspace <abs>]... [--remove-workspace <abs>]... [--agy-bin <abs|->] [--timeout-ms <ms>] [--max-concurrent <n>] [--mode <default|plan|accept-edits|auto>] [--json]\n"
    + "  run --workspace <abs> (--task <text> | --task-stdin) [--constraint <text>]... [--acceptance <text>]... [--combo <id> | [--model <id>] [--effort <level>]] [--timeout-ms <ms>] [--mode <default|plan|accept-edits|auto>] [--json]\n"
    + "  mcp [--agy-bin <abs>] [--allow-workspace <abs>]...",
  );
  return 64;
}

function rejectAgentDrivenMutation(
  json: boolean,
  env: NodeJS.ProcessEnv,
  stdout: (text: string) => void,
  stderr: (text: string) => void,
): number {
  const markers = agentDrivenMarkers(env);
  const message = "Enabling or changing Antigravity task delegation permissions requires a human terminal run (agent_consent_required).";
  if (json) {
    stdout(JSON.stringify({ ok: false, error: "agent_consent_required", markers, message }));
  } else {
    stderr(`Error: ${message}`);
  }
  return 1;
}

function printAgyTaskStatus(
  parsed: Extract<NonNullable<ReturnType<typeof parseAgyTaskArgs>>, { subcommand: "status" }>,
  readDiag: () => ReturnType<typeof readConfigDiagnostics>, env: NodeJS.ProcessEnv, stdout: (text: string) => void,
): number {
  const diag = readDiag();
  const configUnavailable = diag.source === "fallback" || Boolean(diag.error);
  const resolved = configUnavailable
    ? resolveAgyDelegationConfig(undefined)
    : resolveAgyDelegationConfig(diag.config.agyDelegation);
  const binary = configUnavailable || resolved.invalidBinaryPath
    ? undefined
    : resolveDelegationBinary({ configBinaryPath: resolved.binaryPath, env });
  const execInfo = binary ? readAgyExecutable(binary) : undefined;
  const payload = {
    ...(configUnavailable ? { configUnavailable: true, configError: diag.error ?? "Configuration could not be read safely." } : {}),
    ...(resolved.invalidBinaryPath ? { invalidBinaryPath: true } : {}),
    enabled: resolved.enabled,
    allowedWorkspaces: resolved.allowedWorkspaces,
    binaryPath: resolved.binaryPath ?? null,
    resolvedBinary: execInfo?.path ?? null,
    minAgyVersion: AGY_ACP_MIN_VERSION.join("."),
    defaultTimeoutMs: resolved.defaultTimeoutMs,
    maxConcurrentTasks: resolved.maxConcurrentTasks,
    executionMode: resolved.executionMode,
    codexMcpConfig: {
      table: "mcp_servers.opencodex_agy_task",
      command: "ocx",
      args: ["agy-task", "mcp"],
    },
  };
  if (parsed.json) {
    stdout(JSON.stringify(payload));
  } else if (configUnavailable) {
    stdout(`Antigravity task delegation: unavailable (${diag.error ?? "Configuration could not be read safely."})`);
  } else {
    stdout(`Antigravity task delegation: ${resolved.enabled ? "enabled" : "disabled"}`);
    stdout(`Allowed workspaces (${resolved.allowedWorkspaces.length}): ${resolved.allowedWorkspaces.length ? resolved.allowedWorkspaces.join(", ") : "(none)"}`);
    if (resolved.invalidBinaryPath) {
      stdout("Configured binaryPath is invalid; automatic binary discovery is disabled.");
    }
    stdout(`Resolved agy binary: ${execInfo?.path ?? "not found (set config.agyDelegation.binaryPath or OPENCODEX_AGY_BIN)"}`);
    stdout(`Execution mode: ${resolved.executionMode} | Default timeout: ${resolved.defaultTimeoutMs} ms | Max concurrent: ${resolved.maxConcurrentTasks}`);
    stdout("Codex config.toml snippet:\n  [mcp_servers.opencodex_agy_task]\n  command = \"ocx\"\n  args = [\"agy-task\", \"mcp\"]");
  }
  return configUnavailable ? 1 : 0;
}

export async function runAgyTaskCommand(argv: readonly string[], deps: AgyTaskCommandDeps = {}): Promise<number> {
  const stdout = deps.stdout ?? (text => console.log(text));
  const stderr = deps.stderr ?? (text => console.error(text));
  const env = deps.env ?? process.env;
  const configDir = deps.configDir ?? getConfigDir();

  const parsed = parseAgyTaskArgs(argv);
  if (!parsed) return printUsageError(stderr);

  if (parsed.subcommand === "mcp") {
    if ((parsed.allowedWorkspaces.length > 0 || parsed.binaryPath !== undefined) && isAgentDriven(env)) {
      return rejectAgentDrivenMutation(false, env, stdout, stderr);
    }
    try {
      const serve = deps.serveMcp ?? (async opts => (await import("../agy-delegation/mcp-server")).serveAgyDelegationMcp(opts));
      await serve({
        binaryPath: parsed.binaryPath,
        allowedWorkspaces: parsed.allowedWorkspaces,
        configDir,
      });
      return 0;
    } catch {
      stderr("Antigravity task delegation MCP server failed to start.");
      return 1;
    }
  }

  const readDiag = deps.readConfig ?? (() => readConfigDiagnostics());
  const save = deps.saveConfig ?? (config => saveConfigPreservingClaudeCode(config));

  if (parsed.subcommand === "status") return printAgyTaskStatus(parsed, readDiag, env, stdout);

  if (parsed.subcommand === "enable" || parsed.subcommand === "disable" || parsed.subcommand === "config") {
    if (isAgentDriven(env)) {
      return rejectAgentDrivenMutation(parsed.json, env, stdout, stderr);
    }

    let publishedToDisk = false;
    try {
      const preparedWorkspaces: string[] = [];
      const removedWorkspaces = new Set<string>();
      if (parsed.subcommand === "enable") {
        for (const ws of parsed.workspaces) {
          preparedWorkspaces.push(await canonicalizeAllowedEntry(ws, configDir));
        }
        if (parsed.binaryPath && !readAgyExecutable(parsed.binaryPath)) {
          throw new Error("The specified --agy-bin path does not point to a readable file.");
        }
      } else if (parsed.subcommand === "config") {
        for (const ws of parsed.addWorkspaces) {
          preparedWorkspaces.push(await canonicalizeAllowedEntry(ws, configDir));
        }
        for (const ws of parsed.removeWorkspaces) {
          removedWorkspaces.add(ws);
          try {
            removedWorkspaces.add(await realpath(ws));
          } catch {
            /* ignore missing path when removing */
          }
        }
        if (parsed.binaryPath !== undefined && parsed.binaryPath !== null && !readAgyExecutable(parsed.binaryPath)) {
          throw new Error("The specified --agy-bin path does not point to a readable file.");
        }
      }

      const runLocked = <T>(fn: () => T): T =>
        (deps.readConfig && deps.saveConfig ? fn() : withConfigMutationLockSync(fn, configDir));

      const savedNext = runLocked((): OcxAgyDelegationConfig | { unavailable: string } => {
        const diag = readDiag();
        if (diag.source === "fallback" || diag.error) {
          return { unavailable: diag.error ?? "Configuration could not be read safely." };
        }
        const current = resolveAgyDelegationConfig(diag.config.agyDelegation);
        const rawBinaryPath = (diag.config.agyDelegation as { binaryPath?: unknown } | undefined)?.binaryPath;
        let next: OcxAgyDelegationConfig;
        if (parsed.subcommand === "disable") {
          const preservedBinary = typeof rawBinaryPath === "string" ? rawBinaryPath : current.binaryPath;
          next = {
            ...(preservedBinary ? { binaryPath: preservedBinary } : {}),
            ...(current.allowedWorkspaces.length ? { allowedWorkspaces: current.allowedWorkspaces } : {}),
            defaultTimeoutMs: current.defaultTimeoutMs,
            maxConcurrentTasks: current.maxConcurrentTasks,
            executionMode: current.executionMode,
            enabled: false,
          };
          const disabledIssues = agyAcpUnattendedTargetIssues({ ...diag.config, agyDelegation: next });
          if (disabledIssues.length > 0) {
            throw new Error("Cannot disable AGY delegation while Antigravity ACP subagent selectors are configured. Remove those selectors first.");
          }
        } else if (parsed.subcommand === "enable") {
          if (current.invalidBinaryPath && parsed.binaryPath === undefined) {
            throw new Error("Configured agyDelegation.binaryPath is invalid; provide a valid --agy-bin <abs> or clear it explicitly before enabling.");
          }
          const canonicalWorkspaces = new Set([...current.allowedWorkspaces, ...preparedWorkspaces]);
          if (canonicalWorkspaces.size > MAX_ALLOWED_WORKSPACES) {
            throw new Error(`allowedWorkspaces supports at most ${MAX_ALLOWED_WORKSPACES} entries.`);
          }
          const binaryPath = parsed.binaryPath ?? current.binaryPath;
          next = {
            enabled: true,
            ...(binaryPath ? { binaryPath } : {}),
            allowedWorkspaces: [...canonicalWorkspaces],
            defaultTimeoutMs: parsed.timeoutMs ?? current.defaultTimeoutMs ?? DEFAULT_DELEGATION_TIMEOUT_MS,
            maxConcurrentTasks: parsed.maxConcurrent ?? current.maxConcurrentTasks ?? DEFAULT_MAX_CONCURRENT_TASKS,
            executionMode: parsed.executionMode ?? current.executionMode ?? "default",
          };
        } else {
          if (current.enabled && current.invalidBinaryPath && parsed.binaryPath === undefined) {
            throw new Error("Configured agyDelegation.binaryPath is invalid; provide a valid --agy-bin <abs> or clear it with --agy-bin -.");
          }
          const workspaceSet = new Set(current.allowedWorkspaces);
          for (const ws of preparedWorkspaces) workspaceSet.add(ws);
          for (const ws of removedWorkspaces) workspaceSet.delete(ws);
          if (workspaceSet.size > MAX_ALLOWED_WORKSPACES) {
            throw new Error(`allowedWorkspaces supports at most ${MAX_ALLOWED_WORKSPACES} entries.`);
          }
          let binaryPath: string | undefined = typeof rawBinaryPath === "string" ? rawBinaryPath : current.binaryPath;
          if (parsed.binaryPath === null) {
            binaryPath = undefined;
          } else if (parsed.binaryPath !== undefined) {
            binaryPath = parsed.binaryPath;
          }
          next = {
            enabled: current.enabled,
            ...(binaryPath ? { binaryPath } : {}),
            allowedWorkspaces: [...workspaceSet],
            defaultTimeoutMs: parsed.timeoutMs ?? current.defaultTimeoutMs,
            maxConcurrentTasks: parsed.maxConcurrent ?? current.maxConcurrentTasks,
            executionMode: parsed.executionMode ?? current.executionMode,
          };
        }
        save({ ...diag.config, agyDelegation: next });
        publishedToDisk = true;
        return next;
      });

      if ("unavailable" in savedNext) {
        if (parsed.json) stdout(JSON.stringify({ ok: false, error: "config_unavailable", message: savedNext.unavailable }));
        else stderr(`Error: ${savedNext.unavailable}`);
        return 1;
      }
      let lockReset: ClearDelegationLocksResult | undefined;
      if (parsed.subcommand === "disable" || parsed.subcommand === "enable") {
        try {
          lockReset = clearUnconfirmedDelegationLocks(configDir);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          throw new Error(`Configuration was saved, but delegation locks could not be reset: ${detail}`);
        }
      }
      if (parsed.json) {
        stdout(JSON.stringify({ ok: true, agyDelegation: savedNext, ...(lockReset ? { lockReset } : {}) }));
      } else {
        stdout(`Saved agyDelegation configuration (enabled: ${savedNext.enabled === true ? "true" : "false"}).`);
        if (lockReset && lockReset.retainedActiveCount > 0) {
          stdout(
            `Warning: ${lockReset.retainedActiveCount} live owner delegation lock(s) were retained (still active or awaiting owner reconciliation); if no task is running, retry via the owning host or stop that process and reset again.`,
          );
        }
      }
      return 0;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (error instanceof ConfigWritePublishedError || publishedToDisk) {
        const message = `${msg} Run \`ocx agy-task status\` to verify the persisted configuration.`;
        if (parsed.json) {
          stdout(JSON.stringify({ ok: false, error: "config_write_published_incomplete", published: true, message }));
        } else {
          stderr(`Error: ${message}`);
        }
        return 1;
      }
      if (parsed.json) stdout(JSON.stringify({ ok: false, error: "invalid_configuration", message: msg }));
      else stderr(`Error: ${msg}`);
      return 1;
    }
  }

  // subcommand === "run"
  if (parsed.sessionId) {
    const msg = "`--session` is not supported in one-shot `ocx agy-task run`. Use the persistent MCP server (`ocx agy-task mcp` with `delegate_task_combo`) to continue an existing session.";
    if (parsed.json) {
      stdout(JSON.stringify({
        status: "invalid_request",
        diagnostics: { code: "session_not_supported_in_cli", message: msg },
      }));
    } else {
      stderr(`Error: ${msg}`);
    }
    return 64;
  }

  let taskText = parsed.task;
  if (parsed.taskStdin) {
    try {
      if (deps.readStdin) {
        taskText = await deps.readStdin();
      } else {
        const reader = Bun.stdin.stream().getReader();
        const decoder = new TextDecoder();
        let text = "";
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value) {
              text += decoder.decode(value, { stream: true });
              if (text.length > MAX_TASK_CHARS) {
                await reader.cancel().catch(() => { /* ignore cancel error */ });
                stderr(`Error: Task description must be ${MAX_TASK_CHARS} characters or fewer.`);
                return 64;
              }
            }
          }
          text += decoder.decode();
        } finally {
          reader.releaseLock();
        }
        taskText = text;
      }
    } catch {
      stderr("Error: Could not read task from stdin.");
      return 1;
    }
  }
  if (taskText && taskText.trim().length > MAX_TASK_CHARS) {
    stderr(`Error: Task description must be ${MAX_TASK_CHARS} characters or fewer.`);
    return 64;
  }
  if (!taskText?.trim()) {
    stderr("Error: Task description cannot be empty.");
    return 64;
  }

  const diag = readDiag();
  if (diag.source === "fallback" || diag.error) {
    const msg = diag.error ?? "Configuration could not be read safely.";
    if (parsed.json) {
      stdout(JSON.stringify({
        status: "unavailable",
        diagnostics: { code: "config_unavailable", message: msg },
      }));
    } else {
      stderr(`Error: ${msg}`);
    }
    return 1;
  }
  const resolved = resolveAgyDelegationConfig(diag.config.agyDelegation);
  const request: AgyDelegationTaskRequest = {
    task: taskText,
    workspace: parsed.workspace,
    ...(parsed.constraints.length ? { constraints: parsed.constraints } : {}),
    ...(parsed.acceptanceCriteria.length ? { acceptanceCriteria: parsed.acceptanceCriteria } : {}),
    ...(parsed.model ? { model: parsed.model } : {}),
    ...(parsed.reasoningEffort ? { reasoningEffort: parsed.reasoningEffort } : {}),
    ...(parsed.timeoutMs !== undefined ? { timeoutMs: parsed.timeoutMs } : {}),
    ...(parsed.mode ? { mode: parsed.mode } : {}),
  };

  const controller = new AbortController();
  let cancellationCode = 130;
  const onSigInt = (): void => controller.abort();
  const onSigTerm = (): void => {
    cancellationCode = 143;
    controller.abort();
  };
  const onHangup = (): void => {
    cancellationCode = 129;
    controller.abort();
  };
  process.on("SIGINT", onSigInt);
  process.on("SIGTERM", onSigTerm);
  process.on("SIGHUP", onHangup);

  const execute = deps.runTask ?? ((req, opts) => invokeAgySubagentTask(req, opts, deps.runnerDeps));
  let result: AgyDelegationTaskResult;
  try {
    result = parsed.comboId
      ? await runTaskDelegationCombo(
        {
          comboId: parsed.comboId,
          task: taskText,
          workspace: parsed.workspace,
          ...(parsed.sessionId ? { sessionId: parsed.sessionId } : {}),
          ...(parsed.constraints.length ? { constraints: parsed.constraints } : {}),
          ...(parsed.acceptanceCriteria.length ? { acceptanceCriteria: parsed.acceptanceCriteria } : {}),
          ...(parsed.timeoutMs !== undefined ? { timeoutMs: parsed.timeoutMs } : {}),
          ...(parsed.mode ? { mode: parsed.mode } : {}),
        },
        { config: diag.config, configDir, signal: controller.signal },
        { agyRunnerDeps: deps.runnerDeps },
      )
      : await execute(request, { config: resolved, configDir, signal: controller.signal });
  } finally {
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
    process.off("SIGHUP", onHangup);
  }

  if (parsed.json) {
    stdout(JSON.stringify(result));
  } else {
    stdout(`Status: ${result.status}`);
    if (result.summary) stdout(result.summary);
    if (result.observed.changedFilesStatus === "unavailable") {
      stdout("Observed changed files: unavailable (not a Git repository or Git evidence could not be collected).");
    } else {
      if (result.changedFiles.length) stdout(`Observed changed files: ${result.changedFiles.join(", ")}`);
      if (result.observed.changedFilesStatus === "truncated" || result.observed.snapshotTruncated) {
        stdout(`Warning: observed file changes were truncated or incomplete (status: ${result.observed.changedFilesStatus}, snapshotTruncated: ${result.observed.snapshotTruncated}).`);
      }
    }
    if (result.diagnostics.cleanupUnconfirmed) {
      stdout("Warning: Antigravity child process-tree cleanup was not confirmed; overlapping tasks remain blocked until cleared by a human.");
    }
    if (result.diagnostics.lockReleaseFailed) {
      stdout("Warning: Shared delegation lock release failed after confirmed cleanup; run `ocx agy-task disable` or `ocx agy-task enable` after checking the workspace to clear the retained lock.");
    }
    stdout(`Diagnostics: [${result.diagnostics.code}] ${result.diagnostics.message} (${result.durationMs} ms)`);
  }

  if (result.status === "completed") return 0;
  if (result.status === "cancelled") return cancellationCode;
  return 1;
}
