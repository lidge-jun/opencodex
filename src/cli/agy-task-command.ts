import { realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { AGY_ACP_MIN_VERSION, readAgyExecutable } from "../adapters/agy-acp/binary";
import {
  DEFAULT_DELEGATION_TIMEOUT_MS,
  DEFAULT_MAX_CONCURRENT_TASKS,
  isExecutionMode,
  MAX_ALLOWED_WORKSPACES,
  MAX_CONCURRENT_TASKS_LIMIT,
  MAX_DELEGATION_TIMEOUT_MS,
  MIN_DELEGATION_TIMEOUT_MS,
  resolveAgyDelegationConfig,
  resolveDelegationBinary,
} from "../agy-delegation/config";
import { runAgyDelegatedTask, type AgyDelegationDeps, type AgyDelegationRunOptions } from "../agy-delegation/runner";
import type { AgyDelegationEffort, AgyDelegationExecutionMode, AgyDelegationTaskRequest, AgyDelegationTaskResult, OcxAgyDelegationConfig } from "../agy-delegation/types";
import { isFilesystemRoot, isPathWithinRoot } from "../agy-delegation/workspace";
import { readConfigDiagnostics } from "../config/diagnostics";
import { saveConfigPreservingClaudeCode } from "../config/live-reconcile";
import { getConfigDir } from "../config/paths";
import type { OcxConfig } from "../types";
import { isAgentDriven, agentDrivenMarkers } from "./agent-driven";

const VALID_EFFORTS = new Set<AgyDelegationEffort>(["minimal", "low", "medium", "high", "xhigh", "max"]);

export type ParsedAgyTaskCommand =
  | { subcommand: "status"; json: boolean }
  | {
    subcommand: "enable";
    workspaces: string[];
    binaryPath?: string;
    timeoutMs?: number;
    maxConcurrent?: number;
    executionMode?: AgyDelegationExecutionMode;
    json: boolean;
  }
  | { subcommand: "disable"; json: boolean }
  | {
    subcommand: "config";
    addWorkspaces: string[];
    removeWorkspaces: string[];
    binaryPath?: string | null;
    timeoutMs?: number;
    maxConcurrent?: number;
    executionMode?: AgyDelegationExecutionMode;
    json: boolean;
  }
  | {
    subcommand: "run";
    workspace: string;
    task?: string;
    taskStdin: boolean;
    constraints: string[];
    acceptanceCriteria: string[];
    model?: string;
    reasoningEffort?: AgyDelegationEffort;
    timeoutMs?: number;
    mode?: AgyDelegationExecutionMode;
    json: boolean;
  }
  | {
    subcommand: "mcp";
    binaryPath?: string;
    allowedWorkspaces: string[];
  };

function hasControlChars(value: string): boolean {
  return /[\x00-\x1f\x7f]/.test(value);
}

function parseIntArg(raw: string | undefined, min: number, max: number): number | undefined {
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= min && parsed <= max ? parsed : undefined;
}

export function parseAgyTaskArgs(argv: readonly string[]): ParsedAgyTaskCommand | null {
  const sub = argv[0];
  if (!sub || sub === "status") {
    const rest = sub === "status" ? argv.slice(1) : argv;
    let json = false;
    for (const arg of rest) {
      if (arg === "--json" && !json) json = true;
      else return null;
    }
    return { subcommand: "status", json };
  }

  if (sub === "disable") {
    let json = false;
    for (const arg of argv.slice(1)) {
      if (arg === "--json" && !json) json = true;
      else return null;
    }
    return { subcommand: "disable", json };
  }

  if (sub === "enable") {
    const workspaces: string[] = [];
    let binaryPath: string | undefined;
    let timeoutMs: number | undefined;
    let maxConcurrent: number | undefined;
    let executionMode: AgyDelegationExecutionMode | undefined;
    let json = false;
    for (let i = 1; i < argv.length; i++) {
      const flag = argv[i]!;
      if (flag === "--json") {
        if (json) return null;
        json = true;
        continue;
      }
      const val = argv[++i];
      if (val === undefined) return null;
      if (flag === "--workspace") {
        if (!val.trim() || !isAbsolute(val.trim()) || hasControlChars(val)) return null;
        workspaces.push(val.trim());
      } else if (flag === "--agy-bin") {
        if (binaryPath !== undefined || !val.trim() || !isAbsolute(val.trim()) || hasControlChars(val)) return null;
        binaryPath = val.trim();
      } else if (flag === "--timeout-ms") {
        const parsed = parseIntArg(val, MIN_DELEGATION_TIMEOUT_MS, MAX_DELEGATION_TIMEOUT_MS);
        if (timeoutMs !== undefined || parsed === undefined) return null;
        timeoutMs = parsed;
      } else if (flag === "--max-concurrent") {
        const parsed = parseIntArg(val, 1, MAX_CONCURRENT_TASKS_LIMIT);
        if (maxConcurrent !== undefined || parsed === undefined) return null;
        maxConcurrent = parsed;
      } else if (flag === "--mode") {
        if (executionMode !== undefined || !isExecutionMode(val)) return null;
        executionMode = val;
      } else {
        return null;
      }
    }
    return {
      subcommand: "enable",
      workspaces,
      ...(binaryPath ? { binaryPath } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(maxConcurrent !== undefined ? { maxConcurrent } : {}),
      ...(executionMode ? { executionMode } : {}),
      json,
    };
  }

  if (sub === "config") {
    const addWorkspaces: string[] = [];
    const removeWorkspaces: string[] = [];
    let binaryPath: string | null | undefined;
    let timeoutMs: number | undefined;
    let maxConcurrent: number | undefined;
    let executionMode: AgyDelegationExecutionMode | undefined;
    let json = false;
    for (let i = 1; i < argv.length; i++) {
      const flag = argv[i]!;
      if (flag === "--json") {
        if (json) return null;
        json = true;
        continue;
      }
      const val = argv[++i];
      if (val === undefined) return null;
      if (flag === "--add-workspace") {
        if (!val.trim() || !isAbsolute(val.trim()) || hasControlChars(val)) return null;
        addWorkspaces.push(val.trim());
      } else if (flag === "--remove-workspace") {
        if (!val.trim() || !isAbsolute(val.trim()) || hasControlChars(val)) return null;
        removeWorkspaces.push(val.trim());
      } else if (flag === "--agy-bin") {
        if (binaryPath !== undefined) return null;
        if (val === "-") {
          binaryPath = null;
        } else {
          if (!val.trim() || !isAbsolute(val.trim()) || hasControlChars(val)) return null;
          binaryPath = val.trim();
        }
      } else if (flag === "--timeout-ms") {
        const parsed = parseIntArg(val, MIN_DELEGATION_TIMEOUT_MS, MAX_DELEGATION_TIMEOUT_MS);
        if (timeoutMs !== undefined || parsed === undefined) return null;
        timeoutMs = parsed;
      } else if (flag === "--max-concurrent") {
        const parsed = parseIntArg(val, 1, MAX_CONCURRENT_TASKS_LIMIT);
        if (maxConcurrent !== undefined || parsed === undefined) return null;
        maxConcurrent = parsed;
      } else if (flag === "--mode") {
        if (executionMode !== undefined || !isExecutionMode(val)) return null;
        executionMode = val;
      } else {
        return null;
      }
    }
    if (
      addWorkspaces.length === 0
      && removeWorkspaces.length === 0
      && binaryPath === undefined
      && timeoutMs === undefined
      && maxConcurrent === undefined
      && executionMode === undefined
    ) {
      return null;
    }
    return {
      subcommand: "config",
      addWorkspaces,
      removeWorkspaces,
      ...(binaryPath !== undefined ? { binaryPath } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(maxConcurrent !== undefined ? { maxConcurrent } : {}),
      ...(executionMode ? { executionMode } : {}),
      json,
    };
  }

  if (sub === "run") {
    let workspace: string | undefined;
    let task: string | undefined;
    let taskStdin = false;
    const constraints: string[] = [];
    const acceptanceCriteria: string[] = [];
    let model: string | undefined;
    let reasoningEffort: AgyDelegationEffort | undefined;
    let timeoutMs: number | undefined;
    let mode: AgyDelegationExecutionMode | undefined;
    let json = false;
    for (let i = 1; i < argv.length; i++) {
      const flag = argv[i]!;
      if (flag === "--json") {
        if (json) return null;
        json = true;
        continue;
      }
      if (flag === "--task-stdin") {
        if (taskStdin || task !== undefined) return null;
        taskStdin = true;
        continue;
      }
      const val = argv[++i];
      if (val === undefined) return null;
      if (flag === "--workspace") {
        if (workspace !== undefined || !val.trim() || !isAbsolute(val.trim()) || hasControlChars(val)) return null;
        workspace = val.trim();
      } else if (flag === "--task") {
        if (task !== undefined || taskStdin || !val.trim()) return null;
        task = val;
      } else if (flag === "--constraint") {
        if (!val.trim()) return null;
        constraints.push(val.trim());
      } else if (flag === "--acceptance") {
        if (!val.trim()) return null;
        acceptanceCriteria.push(val.trim());
      } else if (flag === "--model") {
        if (model !== undefined || !val.trim() || hasControlChars(val)) return null;
        model = val.trim();
      } else if (flag === "--effort") {
        if (reasoningEffort !== undefined || !VALID_EFFORTS.has(val as AgyDelegationEffort)) return null;
        reasoningEffort = val as AgyDelegationEffort;
      } else if (flag === "--timeout-ms") {
        const parsed = parseIntArg(val, MIN_DELEGATION_TIMEOUT_MS, MAX_DELEGATION_TIMEOUT_MS);
        if (timeoutMs !== undefined || parsed === undefined) return null;
        timeoutMs = parsed;
      } else if (flag === "--mode") {
        if (mode !== undefined || !isExecutionMode(val)) return null;
        mode = val;
      } else {
        return null;
      }
    }
    if (!workspace || (!task && !taskStdin)) return null;
    return {
      subcommand: "run",
      workspace,
      ...(task !== undefined ? { task } : {}),
      taskStdin,
      constraints,
      acceptanceCriteria,
      ...(model ? { model } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(mode ? { mode } : {}),
      json,
    };
  }

  if (sub === "mcp") {
    let binaryPath: string | undefined;
    const allowedWorkspaces: string[] = [];
    for (let i = 1; i < argv.length; i++) {
      const flag = argv[i]!;
      const val = argv[++i];
      if (val === undefined) return null;
      if (flag === "--agy-bin") {
        if (binaryPath !== undefined || !val.trim() || !isAbsolute(val.trim()) || hasControlChars(val)) return null;
        binaryPath = val.trim();
      } else if (flag === "--allow-workspace") {
        if (!val.trim() || !isAbsolute(val.trim()) || hasControlChars(val)) return null;
        allowedWorkspaces.push(val.trim());
      } else {
        return null;
      }
    }
    return { subcommand: "mcp", ...(binaryPath ? { binaryPath } : {}), allowedWorkspaces };
  }

  return null;
}

export interface AgyTaskCommandDeps {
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
  if (isPathWithinRoot(resolved, resolvedConfigDir)) {
    throw new Error("OpenCodex configuration directory cannot be added to allowedWorkspaces.");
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
    + "  run --workspace <abs> (--task <text> | --task-stdin) [--constraint <text>]... [--acceptance <text>]... [--model <id>] [--effort <level>] [--timeout-ms <ms>] [--mode <default|plan|accept-edits|auto>] [--json]\n"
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

export async function runAgyTaskCommand(argv: readonly string[], deps: AgyTaskCommandDeps = {}): Promise<number> {
  const stdout = deps.stdout ?? (text => console.log(text));
  const stderr = deps.stderr ?? (text => console.error(text));
  const env = deps.env ?? process.env;
  const configDir = deps.configDir ?? getConfigDir();

  const parsed = parseAgyTaskArgs(argv);
  if (!parsed) return printUsageError(stderr);

  if (parsed.subcommand === "mcp") {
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

  if (parsed.subcommand === "status") {
    const diag = readDiag();
    const resolved = resolveAgyDelegationConfig(diag.config.agyDelegation);
    const binary = resolveDelegationBinary({ configBinaryPath: resolved.binaryPath, env });
    const execInfo = binary ? readAgyExecutable(binary) : undefined;
    const payload = {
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
    } else {
      stdout(`Antigravity task delegation: ${resolved.enabled ? "enabled" : "disabled"}`);
      stdout(`Allowed workspaces (${resolved.allowedWorkspaces.length}): ${resolved.allowedWorkspaces.length ? resolved.allowedWorkspaces.join(", ") : "(none)"}`);
      stdout(`Resolved agy binary: ${execInfo?.path ?? "not found (set config.agyDelegation.binaryPath or OPENCODEX_AGY_BIN)"}`);
      stdout(`Execution mode: ${resolved.executionMode} | Default timeout: ${resolved.defaultTimeoutMs} ms | Max concurrent: ${resolved.maxConcurrentTasks}`);
      stdout("Codex config.toml snippet:\n  [mcp_servers.opencodex_agy_task]\n  command = \"ocx\"\n  args = [\"agy-task\", \"mcp\"]");
    }
    return 0;
  }

  if (parsed.subcommand === "enable" || parsed.subcommand === "disable" || parsed.subcommand === "config") {
    if (isAgentDriven(env)) {
      return rejectAgentDrivenMutation(parsed.json, env, stdout, stderr);
    }
    const diag = readDiag();
    if (diag.source === "fallback" || diag.error) {
      const msg = diag.error ?? "Configuration could not be read safely.";
      if (parsed.json) stdout(JSON.stringify({ ok: false, error: "config_unavailable", message: msg }));
      else stderr(`Error: ${msg}`);
      return 1;
    }
    const current = resolveAgyDelegationConfig(diag.config.agyDelegation);
    let next: OcxAgyDelegationConfig;

    try {
      if (parsed.subcommand === "disable") {
        next = {
          ...(current.binaryPath ? { binaryPath: current.binaryPath } : {}),
          ...(current.allowedWorkspaces.length ? { allowedWorkspaces: current.allowedWorkspaces } : {}),
          defaultTimeoutMs: current.defaultTimeoutMs,
          maxConcurrentTasks: current.maxConcurrentTasks,
          executionMode: current.executionMode,
          enabled: false,
        };
      } else if (parsed.subcommand === "enable") {
        const canonicalWorkspaces = new Set(current.allowedWorkspaces);
        for (const ws of parsed.workspaces) {
          canonicalWorkspaces.add(await canonicalizeAllowedEntry(ws, configDir));
        }
        if (canonicalWorkspaces.size > MAX_ALLOWED_WORKSPACES) {
          throw new Error(`allowedWorkspaces supports at most ${MAX_ALLOWED_WORKSPACES} entries.`);
        }
        if (parsed.binaryPath && !readAgyExecutable(parsed.binaryPath)) {
          throw new Error("The specified --agy-bin path does not point to a readable file.");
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
        const workspaceSet = new Set(current.allowedWorkspaces);
        for (const ws of parsed.addWorkspaces) {
          workspaceSet.add(await canonicalizeAllowedEntry(ws, configDir));
        }
        for (const ws of parsed.removeWorkspaces) {
          workspaceSet.delete(ws);
          try {
            workspaceSet.delete(await realpath(ws));
          } catch {
            /* ignore missing path when removing */
          }
        }
        if (workspaceSet.size > MAX_ALLOWED_WORKSPACES) {
          throw new Error(`allowedWorkspaces supports at most ${MAX_ALLOWED_WORKSPACES} entries.`);
        }
        let binaryPath = current.binaryPath;
        if (parsed.binaryPath === null) {
          binaryPath = undefined;
        } else if (parsed.binaryPath !== undefined) {
          if (!readAgyExecutable(parsed.binaryPath)) {
            throw new Error("The specified --agy-bin path does not point to a readable file.");
          }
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
      if (parsed.json) {
        stdout(JSON.stringify({ ok: true, agyDelegation: next }));
      } else {
        stdout(`Saved agyDelegation configuration (enabled: ${next.enabled === true ? "true" : "false"}).`);
      }
      return 0;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (parsed.json) stdout(JSON.stringify({ ok: false, error: "invalid_configuration", message: msg }));
      else stderr(`Error: ${msg}`);
      return 1;
    }
  }

  // subcommand === "run"
  let taskText = parsed.task;
  if (parsed.taskStdin) {
    try {
      taskText = deps.readStdin
        ? await deps.readStdin()
        : await new Response(Bun.stdin.stream()).text();
    } catch {
      stderr("Error: Could not read task from stdin.");
      return 1;
    }
  }
  if (!taskText?.trim()) {
    stderr("Error: Task description cannot be empty.");
    return 64;
  }

  const diag = readDiag();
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

  const execute = deps.runTask ?? ((req, opts) => runAgyDelegatedTask(req, opts, deps.runnerDeps));
  const result = await execute(request, { config: resolved, configDir });

  if (parsed.json) {
    stdout(JSON.stringify(result));
  } else {
    stdout(`Status: ${result.status}`);
    if (result.summary) stdout(result.summary);
    if (result.changedFiles.length) stdout(`Observed changed files: ${result.changedFiles.join(", ")}`);
    stdout(`Diagnostics: [${result.diagnostics.code}] ${result.diagnostics.message} (${result.durationMs} ms)`);
  }

  if (result.status === "completed") return 0;
  if (result.status === "cancelled") return 130;
  return 1;
}
