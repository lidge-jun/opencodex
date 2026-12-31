/**
 * MCP tool registration for `delegate_task_combo` on the `opencodex-agy-task` server.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import { resolve } from "node:path";
import { readConfigDiagnostics } from "../config/diagnostics";
import { getConfigDir } from "../config/paths";
import { formatStreamEventProgressMessage } from "../agy-delegation/stream-events";
import type { AgyDelegationSessionPool } from "./agy-session-pool";
import type { AgyDelegationTaskResult } from "../agy-delegation/types";
import { runTaskDelegationCombo, type RunTaskDelegationComboDeps } from "./runner";
import type { OcxConfig } from "../types";

// A rejected request can echo an existing session ID without having acquired that session.
export function sessionToCloseAfterTurn(result: AgyDelegationTaskResult, requested?: string): string | undefined {
  if (result.status === "busy" || result.status === "invalid_request") return;
  if (requested && !result.sessionReused && result.status !== "completed" && result.status !== "partial") return;
  return result.sessionId ?? requested?.trim();
}

const TASK_COMBO_INPUT_SCHEMA = {
  comboId: z.string().min(1).optional().describe("Optional taskDelegationCombos ID (defaults to the first configured combo)."),
  task: z.string().min(1).describe("Complete engineering task description, or a concise follow-up instruction when sessionId is provided."),
  workspace: z.string().min(1).describe("Absolute path to an authorized workspace or git worktree directory."),
  sessionId: z.string().min(1).optional().describe("Optional Antigravity delegation sessionId to continue without re-calling GPT or JEV."),
  closeSession: z.boolean().optional().describe("Close the returned or requested session after this call unless another turn is active."),
  constraints: z.array(z.string().min(1)).max(32).optional().describe("Optional explicit constraints for the initial task."),
  acceptanceCriteria: z.array(z.string().min(1)).max(32).optional().describe("Optional explicit acceptance criteria for the initial task."),
  timeoutMs: z.number().int().min(5_000).max(1_800_000).optional().describe("Optional bounded execution timeout in milliseconds."),
  mode: z.enum(["default", "plan", "accept-edits", "auto"]).optional().describe("Optional execution mode. Omitted mode defaults to default, or plan when the configured ceiling is plan."),
};

export interface RegisterTaskComboToolOptions {
  server: McpServer;
  sessionPool: AgyDelegationSessionPool;
  controller: AbortController;
  pending: Set<Promise<unknown>>;
  configDir?: string;
  binaryPath?: string;
  allowedWorkspaces?: readonly string[];
  readFullConfig?: () => { ok: true; config: OcxConfig } | { ok: false; message: string };
  comboDeps?: Omit<RunTaskDelegationComboDeps, "sessionPool">;
}

function defaultReadFullConfig(): { ok: true; config: OcxConfig } | { ok: false; message: string } {
  const diag = readConfigDiagnostics();
  if (diag.source === "fallback" || diag.error) {
    return { ok: false, message: diag.error ?? "Configuration could not be read safely." };
  }
  return { ok: true, config: diag.config };
}

/**
 * Register the `delegate_task_combo` tool on the existing `opencodex-agy-task` MCP server.
 */
export function registerTaskDelegationComboMcpTool(options: RegisterTaskComboToolOptions): void {
  const { server, sessionPool, controller, pending } = options;
  const configDirMismatch = options.configDir !== undefined
    && resolve(options.configDir) !== resolve(getConfigDir());
  const readConfig = options.readFullConfig ?? (configDirMismatch
    ? () => ({ ok: false as const, message: "The MCP config directory differs from the process config. Supply a matching full-config reader." })
    : defaultReadFullConfig);

  server.registerTool(
    "delegate_task_combo",
    {
      description:
        "Delegate a complete engineering task using a taskDelegationCombos entry: prefers GPT when quota has headroom, otherwise calls JEV once at task entry to pick model and reasoning effort for unmodified Antigravity (`agy acp --sandbox`). Follow-up instructions with `sessionId` continue the existing Antigravity session without re-calling GPT or JEV.",
      inputSchema: TASK_COMBO_INPUT_SCHEMA,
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
      const combinedSignal = AbortSignal.any([extra.signal, controller.signal]);
      const progressToken = extra._meta?.progressToken;
      let progressCount = 0;
      const announcedStreams = new Set<string>();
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
        }).catch(() => { /* ignore closed transport */ });
      };

      const taskPromise = (async () => {
        const result = await runTaskDelegationCombo(
          {
            ...(input.comboId ? { comboId: input.comboId } : {}),
            task: input.task,
            workspace: input.workspace,
            ...(input.sessionId ? { sessionId: input.sessionId } : {}),
            ...(input.constraints ? { constraints: input.constraints } : {}),
            ...(input.acceptanceCriteria ? { acceptanceCriteria: input.acceptanceCriteria } : {}),
            ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
            ...(input.mode ? { mode: input.mode } : {}),
          },
          {
            config: configRead.config,
            configDir: options.configDir ?? getConfigDir(),
            hostBinaryPath: options.binaryPath,
            extraAllowedWorkspaces: options.allowedWorkspaces,
            signal: combinedSignal,
            onEvent: event => {
              if (event.type === "text_delta" || event.type === "thought_delta") {
                if (announcedStreams.has(event.type)) return;
                announcedStreams.add(event.type);
              }
              sendProgressMessage(formatStreamEventProgressMessage(event));
            },
          },
          {
            ...options.comboDeps,
            sessionPool,
          },
        );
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
        pending.delete(taskPromise);
      }
    },
  );
}
