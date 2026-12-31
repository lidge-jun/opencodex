import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isStandaloneBinary } from "../../lib/standalone";
import type { AdapterEvent } from "../../types";
import { codeBuddyMcpInvocation } from "../coding-agent/turn-support";
import type { CodingAgentToolBridgeInput } from "../coding-agent/turn-contract";
import type { ClaudeSessionWorkspace } from "./session-pool";

export async function createSessionWorkspace(
  stagedSystemPrompt: string,
  toolBridge: CodingAgentToolBridgeInput | undefined,
  writeToolBridgeFile: typeof writeFile,
): Promise<{ ok: true; workspace: ClaudeSessionWorkspace } | { ok: false; error: Extract<AdapterEvent, { type: "error" }> }> {
  let dir: string | undefined;
  try {
    dir = await mkdtemp(join(tmpdir(), "ocx-claude-cli-session-"));
    const promptFile = join(dir, "system-prompt.txt");
    await writeFile(promptFile, stagedSystemPrompt, { encoding: "utf8", mode: 0o600, flag: "wx" });
    let mcpConfigPath: string | undefined;
    if (toolBridge) {
      if (toolBridge.tools.length === 0 || toolBridge.emittedNameMap.size === 0) {
        await rm(dir, { recursive: true, force: true }).catch(() => {});
        return {
          ok: false,
          error: {
            type: "error",
            message: "Coding-agent tool bridge was supplied without any isolated tools.",
            status: 500,
            errorType: "server_error",
            code: "tool_bridge_empty",
            retryable: false,
          },
        };
      }
      try {
        const catalogPath = join(dir, "catalog.json");
        mcpConfigPath = join(dir, "mcp.json");
        await writeToolBridgeFile(catalogPath, JSON.stringify(toolBridge.tools), { encoding: "utf8", mode: 0o600, flag: "wx" });
        await writeToolBridgeFile(
          mcpConfigPath,
          JSON.stringify({
            mcpServers: {
              [toolBridge.serverName]: {
                type: "stdio",
                command: process.execPath,
                args: toolBridge.standaloneEntrypoint
                  ? (isStandaloneBinary()
                    ? [toolBridge.standaloneEntrypoint, catalogPath]
                    : [toolBridge.serverModulePath, catalogPath])
                  : codeBuddyMcpInvocation(toolBridge.serverModulePath, catalogPath),
                defer_loading: false,
                alwaysLoad: true,
              },
            },
          }),
          { encoding: "utf8", mode: 0o600, flag: "wx" },
        );
      } catch {
        await rm(dir, { recursive: true, force: true }).catch(() => {});
        return {
          ok: false,
          error: {
            type: "error",
            message: "Coding-agent tool bridge could not be staged securely.",
            status: 500,
            errorType: "server_error",
            code: "tool_bridge_setup_failed",
            retryable: false,
          },
        };
      }
    }
    const workspaceDir = dir;
    return {
      ok: true,
      workspace: {
        dir: workspaceDir,
        promptFile,
        mcpConfigPath,
        remove: () => rm(workspaceDir, { recursive: true, force: true }),
      },
    };
  } catch {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
    return {
      ok: false,
      error: {
        type: "error",
        message: "Claude Code system prompt could not be staged securely.",
        status: 500,
        errorType: "upstream_error",
        code: "system_prompt_staging_failed",
        retryable: false,
      },
    };
  }
}
