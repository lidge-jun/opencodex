import { isAbsolute } from "node:path";
import { isExecutionMode, MAX_CONCURRENT_TASKS_LIMIT, MAX_DELEGATION_TIMEOUT_MS, MIN_DELEGATION_TIMEOUT_MS } from "../agy-delegation/config";
import type { AgyDelegationEffort, AgyDelegationExecutionMode } from "../agy-delegation/types";

const VALID_EFFORTS = new Set<AgyDelegationEffort>(["minimal", "low", "medium", "high", "xhigh", "max"]);

type ParsedAgyTaskCommand =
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
    comboId?: string;
    sessionId?: string;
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

function parseAgyEnableArgs(argv: readonly string[]): ParsedAgyTaskCommand | null {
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

function parseAgyConfigArgs(argv: readonly string[]): ParsedAgyTaskCommand | null {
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

function parseAgyMcpArgs(argv: readonly string[]): ParsedAgyTaskCommand | null {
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

type AgyRunFields = Omit<Extract<ParsedAgyTaskCommand, { subcommand: "run" }>, "subcommand" | "workspace"> & { workspace?: string };

function finishAgyRunArgs({ workspace, task, taskStdin, constraints, acceptanceCriteria, model, reasoningEffort, timeoutMs, mode, comboId, sessionId, json }: AgyRunFields): ParsedAgyTaskCommand | null {
  if (!workspace || (!task && !taskStdin)) return null;
  if (comboId !== undefined && (model !== undefined || reasoningEffort !== undefined)) return null;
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
    ...(comboId ? { comboId } : {}),
    ...(sessionId ? { sessionId } : {}),
    json,
  };
}

function validRunWorkspace(value: string): boolean {
  return Boolean(value.trim()) && isAbsolute(value.trim()) && !hasControlChars(value);
}

function parseAgyRunArgs(argv: readonly string[]): ParsedAgyTaskCommand | null {
  let workspace: string | undefined;
  let task: string | undefined;
  let taskStdin = false;
  const constraints: string[] = [];
  const acceptanceCriteria: string[] = [];
  let model: string | undefined;
  let reasoningEffort: AgyDelegationEffort | undefined;
  let timeoutMs: number | undefined;
  let mode: AgyDelegationExecutionMode | undefined;
  let comboId: string | undefined;
  let sessionId: string | undefined;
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
      if (workspace !== undefined || !validRunWorkspace(val)) return null;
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
    } else if (flag === "--combo") {
      if (comboId !== undefined || !val.trim() || hasControlChars(val)) return null;
      comboId = val.trim();
    } else if (flag === "--session") {
      if (sessionId !== undefined || !val.trim() || hasControlChars(val)) return null;
      sessionId = val.trim();
    } else {
      return null;
    }
  }
  return finishAgyRunArgs({ workspace, task, taskStdin, constraints, acceptanceCriteria, model, reasoningEffort, timeoutMs, mode, comboId, sessionId, json });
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

  if (sub === "enable") return parseAgyEnableArgs(argv);

  if (sub === "config") return parseAgyConfigArgs(argv);

  if (sub === "run") return parseAgyRunArgs(argv);

  if (sub === "mcp") return parseAgyMcpArgs(argv);

  return null;
}
