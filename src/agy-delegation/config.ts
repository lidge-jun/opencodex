import { isAbsolute } from "node:path";
import { resolveAgyBinary } from "../adapters/agy-acp/binary";
import type { AgyDelegationExecutionMode, OcxAgyDelegationConfig } from "./types";

export const DEFAULT_DELEGATION_TIMEOUT_MS = 300_000;
export const MIN_DELEGATION_TIMEOUT_MS = 5_000;
export const MAX_DELEGATION_TIMEOUT_MS = 1_800_000;
export const DEFAULT_MAX_CONCURRENT_TASKS = 2;
export const MAX_CONCURRENT_TASKS_LIMIT = 4;
export const MAX_ALLOWED_WORKSPACES = 64;

export const EXECUTION_MODE_VALUES = ["default", "plan", "accept-edits", "auto"] as const;
const EXECUTION_MODE_RANK: Record<AgyDelegationExecutionMode, number> = {
  plan: 0,
  default: 1,
  "accept-edits": 2,
  auto: 3,
};

export interface ResolvedAgyDelegationConfig {
  enabled: boolean;
  binaryPath?: string;
  invalidBinaryPath?: boolean;
  allowedWorkspaces: string[];
  defaultTimeoutMs: number;
  maxConcurrentTasks: number;
  executionMode: AgyDelegationExecutionMode;
}

function hasControlChars(value: string): boolean {
  return /[\x00-\x1f\x7f]/.test(value);
}

function isCleanAbsolutePath(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && !hasControlChars(trimmed) && isAbsolute(trimmed);
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

export function isExecutionMode(value: unknown): value is AgyDelegationExecutionMode {
  return typeof value === "string" && Object.hasOwn(EXECUTION_MODE_RANK, value);
}

/** True when `requested` does not exceed the human-configured `ceiling` privilege level. */
export function isExecutionModeAllowed(
  requested: AgyDelegationExecutionMode,
  ceiling: AgyDelegationExecutionMode,
): boolean {
  return EXECUTION_MODE_RANK[requested] <= EXECUTION_MODE_RANK[ceiling];
}

/**
 * Pure fail-closed reader for `config.agyDelegation`.
 * Malformed or missing fields degrade to safe defaults without altering unrelated config.
 */
export function resolveAgyDelegationConfig(raw: unknown): ResolvedAgyDelegationConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      enabled: false,
      allowedWorkspaces: [],
      defaultTimeoutMs: DEFAULT_DELEGATION_TIMEOUT_MS,
      maxConcurrentTasks: DEFAULT_MAX_CONCURRENT_TASKS,
      executionMode: "default",
    };
  }
  const obj = raw as Record<string, unknown>;
  const enabled = obj.enabled === true;
  const hasExplicitBinaryPath = obj.binaryPath !== undefined;
  const binaryPath = isCleanAbsolutePath(obj.binaryPath) ? obj.binaryPath.trim() : undefined;
  const invalidBinaryPath = hasExplicitBinaryPath && !binaryPath;
  const allowedWorkspaces: string[] = [];
  if (Array.isArray(obj.allowedWorkspaces)) {
    const seen = new Set<string>();
    for (const entry of obj.allowedWorkspaces) {
      if (allowedWorkspaces.length >= MAX_ALLOWED_WORKSPACES) break;
      if (!isCleanAbsolutePath(entry)) continue;
      const trimmed = entry.trim();
      if (seen.has(trimmed)) continue;
      seen.add(trimmed);
      allowedWorkspaces.push(trimmed);
    }
  }
  return {
    enabled,
    ...(binaryPath ? { binaryPath } : {}),
    ...(invalidBinaryPath ? { invalidBinaryPath: true } : {}),
    allowedWorkspaces,
    defaultTimeoutMs: clampInt(obj.defaultTimeoutMs, DEFAULT_DELEGATION_TIMEOUT_MS, MIN_DELEGATION_TIMEOUT_MS, MAX_DELEGATION_TIMEOUT_MS),
    maxConcurrentTasks: clampInt(obj.maxConcurrentTasks, DEFAULT_MAX_CONCURRENT_TASKS, 1, MAX_CONCURRENT_TASKS_LIMIT),
    executionMode: isExecutionMode(obj.executionMode) ? obj.executionMode : "default",
  };
}

export interface ResolveDelegationBinaryOptions {
  hostBinaryPath?: string;
  configBinaryPath?: string;
  env?: NodeJS.ProcessEnv;
  which?: (name: string) => string | null;
}

/**
 * Resolve the official `agy` executable path.
 * Precedence: explicit MCP host override -> `config.agyDelegation.binaryPath` -> `OPENCODEX_AGY_BIN` -> `PATH`.
 * Invalid explicit overrides fail closed (undefined) without falling back to PATH.
 */
export function resolveDelegationBinary(options: ResolveDelegationBinaryOptions = {}): string | undefined {
  if (options.hostBinaryPath !== undefined) {
    const trimmed = options.hostBinaryPath.trim();
    return isCleanAbsolutePath(trimmed) ? trimmed : undefined;
  }
  if (options.configBinaryPath !== undefined) {
    const trimmed = options.configBinaryPath.trim();
    return isCleanAbsolutePath(trimmed) ? trimmed : undefined;
  }
  return resolveAgyBinary(options.env, options.which);
}

export interface AgyDelegationValidationIssue {
  path: string[];
  message: string;
}

/** Strict write-time validator for `config.agyDelegation`. */
export function validateAgyDelegationConfigCandidate(raw: unknown): AgyDelegationValidationIssue[] {
  if (raw === undefined) return [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return [{ path: ["agyDelegation"], message: "agyDelegation must be an object" }];
  }
  const issues: AgyDelegationValidationIssue[] = [];
  const obj = raw as Record<string, unknown>;
  const knownKeys = new Set<keyof OcxAgyDelegationConfig>([
    "enabled",
    "binaryPath",
    "allowedWorkspaces",
    "defaultTimeoutMs",
    "maxConcurrentTasks",
    "executionMode",
  ]);
  for (const key of Object.keys(obj)) {
    if (!knownKeys.has(key as keyof OcxAgyDelegationConfig)) {
      issues.push({ path: ["agyDelegation", key], message: `Unknown agyDelegation field: ${key}` });
    }
  }
  if (obj.enabled !== undefined && typeof obj.enabled !== "boolean") {
    issues.push({ path: ["agyDelegation", "enabled"], message: "enabled must be a boolean" });
  }
  if (obj.binaryPath !== undefined) {
    if (typeof obj.binaryPath !== "string" || !isCleanAbsolutePath(obj.binaryPath)) {
      issues.push({ path: ["agyDelegation", "binaryPath"], message: "binaryPath must be a clean absolute path" });
    }
  }
  if (obj.allowedWorkspaces !== undefined) {
    if (!Array.isArray(obj.allowedWorkspaces)) {
      issues.push({ path: ["agyDelegation", "allowedWorkspaces"], message: "allowedWorkspaces must be an array" });
    } else {
      if (obj.allowedWorkspaces.length > MAX_ALLOWED_WORKSPACES) {
        issues.push({
          path: ["agyDelegation", "allowedWorkspaces"],
          message: `allowedWorkspaces supports at most ${MAX_ALLOWED_WORKSPACES} entries`,
        });
      }
      obj.allowedWorkspaces.forEach((entry, index) => {
        if (!isCleanAbsolutePath(entry)) {
          issues.push({
            path: ["agyDelegation", "allowedWorkspaces", String(index)],
            message: "Each allowed workspace must be a clean absolute directory path",
          });
        }
      });
    }
  }
  if (obj.defaultTimeoutMs !== undefined) {
    if (
      typeof obj.defaultTimeoutMs !== "number"
      || !Number.isSafeInteger(obj.defaultTimeoutMs)
      || obj.defaultTimeoutMs < MIN_DELEGATION_TIMEOUT_MS
      || obj.defaultTimeoutMs > MAX_DELEGATION_TIMEOUT_MS
    ) {
      issues.push({
        path: ["agyDelegation", "defaultTimeoutMs"],
        message: `defaultTimeoutMs must be an integer between ${MIN_DELEGATION_TIMEOUT_MS} and ${MAX_DELEGATION_TIMEOUT_MS}`,
      });
    }
  }
  if (obj.maxConcurrentTasks !== undefined) {
    if (
      typeof obj.maxConcurrentTasks !== "number"
      || !Number.isSafeInteger(obj.maxConcurrentTasks)
      || obj.maxConcurrentTasks < 1
      || obj.maxConcurrentTasks > MAX_CONCURRENT_TASKS_LIMIT
    ) {
      issues.push({
        path: ["agyDelegation", "maxConcurrentTasks"],
        message: `maxConcurrentTasks must be an integer between 1 and ${MAX_CONCURRENT_TASKS_LIMIT}`,
      });
    }
  }
  if (obj.executionMode !== undefined && !isExecutionMode(obj.executionMode)) {
    issues.push({
      path: ["agyDelegation", "executionMode"],
      message: `executionMode must be one of ${EXECUTION_MODE_VALUES.join(", ")}`,
    });
  }
  return issues;
}
