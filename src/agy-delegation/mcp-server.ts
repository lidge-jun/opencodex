import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import * as z from "zod/v4";
import { readConfigDiagnostics } from "../config/diagnostics";
import { getConfigDir } from "../config/paths";
import { resolveAgyDelegationConfig, type ResolvedAgyDelegationConfig } from "./config";
import { runAgyDelegatedTask, type AgyDelegationDeps } from "./runner";
import { formatStreamEventProgressMessage, type AgyDelegationStreamEvent } from "./stream-events";
import type { AgyDelegationTaskRequest, AgyDelegationTaskResult } from "./types";
import { createAgyDelegationSessionPool } from "../task-delegation-combo/agy-session-pool";
import { registerTaskDelegationComboMcpTool, sessionToCloseAfterTurn } from "../task-delegation-combo/mcp-tool";
import type { RunTaskDelegationComboDeps } from "../task-delegation-combo/runner";
import type { OcxConfig } from "../types";

const DELEGATE_INPUT_SCHEMA = {
  task: z.string().min(1).describe("Complete engineering task description for Antigravity to execute independently."),
  workspace: z.string().min(1).describe("Absolute path to an authorized workspace or git worktree directory."),
  sessionId: z.string().min(1).optional().describe("Optional existing Antigravity delegation sessionId to continue without replaying history."),
  closeSession: z.boolean().optional().describe("Close the returned or requested session after this call unless another turn is active."),
  constraints: z.array(z.string().min(1)).max(32).optional().describe("Optional explicit constraints the delegated agent must follow."),
  acceptanceCriteria: z.array(z.string().min(1)).max(32).optional().describe("Optional explicit acceptance criteria to satisfy and verify."),
  model: z.string().min(1).optional().describe("Optional supported Antigravity model identifier."),
  reasoningEffort: z.enum(["minimal", "low", "medium", "high", "xhigh", "max"]).optional().describe("Optional reasoning effort level."),
  timeoutMs: z.number().int().min(5_000).max(1_800_000).optional().describe("Optional bounded execution timeout in milliseconds."),
  mode: z.enum(["default", "plan", "accept-edits", "auto"]).optional().describe("Optional execution mode narrowing override (cannot exceed human-configured agyDelegation.executionMode)."),
};

export interface AgyDelegationMcpOptions {
  /** Optional explicit `agy` binary path configured at MCP host startup. */
  binaryPath?: string;
  /** Optional additional authorized workspaces configured at MCP host startup. */
  allowedWorkspaces?: readonly string[];
  configDir?: string;
}

export interface AgyDelegationMcpDeps {
  readConfig?: () => ResolvedAgyDelegationConfig;
  readFullConfig?: () => { ok: true; config: OcxConfig } | { ok: false; message: string };
  comboDeps?: Omit<RunTaskDelegationComboDeps, "sessionPool">;
  runTask?: (
    request: AgyDelegationTaskRequest,
    options: {
      config: ResolvedAgyDelegationConfig;
      configDir?: string;
      hostBinaryPath?: string;
      extraAllowedWorkspaces?: readonly string[];
      signal?: AbortSignal;
      onProgress?: (info: { phase: string; toolCallsObserved: number }) => void;
      onEvent?: (event: AgyDelegationStreamEvent) => void;
    },
  ) => Promise<AgyDelegationTaskResult>;
  runnerDeps?: AgyDelegationDeps;
}

type LiveDelegationConfigRead =
  | { ok: true; config: ResolvedAgyDelegationConfig }
  | { ok: false; message: string };

function readLiveDelegationConfig(): LiveDelegationConfigRead {
  const diag = readConfigDiagnostics();
  if (diag.source === "fallback" || diag.error) {
    return {
      ok: false,
      message: diag.error ?? "Configuration could not be read safely.",
    };
  }
  return { ok: true, config: resolveAgyDelegationConfig(diag.config.agyDelegation) };
}

/**
 * Create the local stdio MCP server exposing `delegate_antigravity_task`.
 * Inert at creation time; spawns `agy acp --sandbox` only when the tool is called.
 */
export function createAgyDelegationMcpServer(
  options: AgyDelegationMcpOptions = {},
  deps: AgyDelegationMcpDeps = {},
): {
  server: McpServer;
  stop: () => void;
  waitForPending: () => Promise<void>;
} {
  const controller = new AbortController();
  const pending = new Set<Promise<unknown>>();
  const sessionPool = createAgyDelegationSessionPool();
  const server = new McpServer(
    { name: "opencodex-agy-task", version: "1.0.0" },
    {
      instructions:
        "Explicitly delegate complete engineering tasks to the unmodified local Antigravity CLI (`agy acp --sandbox`) inside an authorized workspace. Separate from ordinary model inference routing. Requires human opt-in (`ocx agy-task enable`).",
    },
  );

  const readConfig: () => LiveDelegationConfigRead = deps.readConfig
    ? () => ({ ok: true, config: deps.readConfig!() })
    : readLiveDelegationConfig;
  const executeTask = deps.runTask ?? ((req, opts) => runAgyDelegatedTask(req, opts, deps.runnerDeps));

  server.registerTool(
    "delegate_antigravity_task",
    {
      description:
        "Delegate a complete local development task to the official Antigravity CLI agent inside an authorized workspace or worktree. Antigravity runs its own tools and permission system and returns a structured result with observed git changes and agent-reported summary/verification.",
      inputSchema: DELEGATE_INPUT_SCHEMA,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (input, extra) => {
      if (controller.signal.aborted) {
        return {
          isError: true,
          content: [{
            type: "text" as const,
            text: JSON.stringify({
              status: "cancelled",
              diagnostics: { code: "agy_mcp_closing", message: "Antigravity task delegation MCP server is closing." },
            }),
          }],
        };
      }
      const configRead = readConfig();
      if (!configRead.ok) {
        return {
          isError: true,
          content: [{
            type: "text" as const,
            text: JSON.stringify({
              status: "unavailable",
              diagnostics: { code: "config_unavailable", message: configRead.message },
            }),
          }],
        };
      }
      const liveConfig = configRead.config;
      const combinedSignal = AbortSignal.any([extra.signal, controller.signal]);
      const progressToken = extra._meta?.progressToken;
      let progressCount = 0;
      const announcedStreams = new Set<string>();
      let lastToolCalls = 0;
      let progressTimer: ReturnType<typeof setInterval> | undefined;
      const sendProgressMessage = (message: string): void => {
        if (progressToken === undefined) return;
        progressCount++;
        void extra.sendNotification({
          method: "notifications/progress",
          params: {
            progressToken,
            progress: progressCount,
            message,
          },
        }).catch(() => { /* ignore closed transport during progress */ });
      };
      const sendProgress = (phase: string, toolCallsObserved: number): void => {
        lastToolCalls = toolCallsObserved;
        sendProgressMessage(`Antigravity ${phase} (${toolCallsObserved} tool calls observed)`);
      };
      const useSessionPool = !deps.runTask;
      if (progressToken !== undefined) {
        progressTimer = setInterval(() => sendProgress("running", lastToolCalls), 5_000);
        progressTimer.unref?.();
      }
      const runOptions = {
        config: liveConfig,
        configDir: options.configDir ?? getConfigDir(),
        hostBinaryPath: options.binaryPath,
        extraAllowedWorkspaces: options.allowedWorkspaces,
        signal: combinedSignal,
        onProgress: (info: { phase: string; toolCallsObserved: number }) => {
          lastToolCalls = info.toolCallsObserved;
          if (!useSessionPool) sendProgressMessage(`Antigravity ${info.phase} (${info.toolCallsObserved} tool calls observed)`);
        },
        onEvent: (event: AgyDelegationStreamEvent) => {
          if ("toolCallsObserved" in event) lastToolCalls = event.toolCallsObserved;
          if (event.type === "text_delta" || event.type === "thought_delta") {
            if (announcedStreams.has(event.type)) return;
            announcedStreams.add(event.type);
          }
          sendProgressMessage(formatStreamEventProgressMessage(event));
        },
      };
      const taskPromise = (async () => {
        const result = useSessionPool
          ? await sessionPool.runTurn(input, runOptions, deps.runnerDeps)
          : await executeTask(input, runOptions);
        const sessionToClose = input.closeSession && sessionToCloseAfterTurn(result, input.sessionId);
        if (sessionToClose) {
          await sessionPool.closeSession(sessionToClose, true).catch(() => { /* best effort */ });
        }
        return result;
      })();
      pending.add(taskPromise);
      try {
        const result = await taskPromise;
        return {
          isError: result.status !== "completed" && result.status !== "partial",
          content: [{ type: "text" as const, text: JSON.stringify(result) }],
        };
      } finally {
        clearInterval(progressTimer);
        pending.delete(taskPromise);
      }
    },
  );

  registerTaskDelegationComboMcpTool({
    server,
    sessionPool,
    controller,
    pending,
    configDir: options.configDir,
    binaryPath: options.binaryPath,
    allowedWorkspaces: options.allowedWorkspaces,
    readFullConfig: deps.readFullConfig,
    comboDeps: deps.comboDeps,
  });

  return {
    server,
    stop: () => controller.abort(),
    waitForPending: async () => {
      await Promise.allSettled([...pending]);
      await sessionPool.closeAll().catch(() => { /* best effort */ });
    },
  };
}

/** Explicit stdio MCP host for Codex (`ocx agy-task mcp`). */
export async function serveAgyDelegationMcp(
  options: AgyDelegationMcpOptions = {},
  deps: AgyDelegationMcpDeps = {},
): Promise<void> {
  const host = createAgyDelegationMcpServer(options, deps);
  let closed!: () => void;
  const done = new Promise<void>(resolve => { closed = resolve; });
  const stop = (): void => {
    host.stop();
    closed();
  };

  host.server.server.onclose = stop;
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  process.on("SIGHUP", stop);
  process.stdin.once("end", stop);
  process.stdin.once("close", stop);
  try {
    await host.server.connect(new StdioServerTransport());
    await done;
  } finally {
    stop();
    await host.waitForPending();
    await host.server.close();
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    process.removeListener("SIGHUP", stop);
    process.stdin.removeListener("end", stop);
    process.stdin.removeListener("close", stop);
  }
}
