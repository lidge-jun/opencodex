import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import type { AdapterEvent } from "../../types";
import { commandInvocation } from "../../lib/win-exec";
import { isStandaloneBinary } from "../../lib/standalone";
import { isBatchDispatcher, resolveCodingAgentBinary, resolveProfileByBaseUrl, type CodingAgentProviderProfile } from "./profile";
import { inspectBatchDispatcher } from "./batch-dispatcher";
import { codeBuddyMcpInvocation } from "./turn-support";
import type { CodingAgentTurnInput } from "./turn-contract";

type HeadlessTurnSetup = {
  ok: true;
  profile: CodingAgentProviderProfile;
  apiKey: string;
  binary: string;
  args: string[];
  env: Record<string, string>;
  invocation: ReturnType<typeof commandInvocation>;
  platform: NodeJS.Platform;
  toolBridgeDir?: string;
  toolBridgeMcpConfigPath?: string;
  wireToolNames?: Set<string>;
} | {
  ok: false;
  error: Extract<AdapterEvent, { type: "error" }>;
};

function failure(message: string, status: number, errorType: string, code: string): HeadlessTurnSetup {
  return { ok: false, error: { type: "error", message, status, errorType, code, retryable: false } };
}

async function stageToolBridge(input: CodingAgentTurnInput): Promise<
  { ok: true; dir: string; configPath: string } | { ok: false; error: HeadlessTurnSetup }
> {
  const toolBridge = input.toolBridge;
  if (!toolBridge) return { ok: false, error: failure("Coding-agent tool bridge was not supplied.", 500, "server_error", "tool_bridge_missing") };
  if (toolBridge.tools.length === 0 || toolBridge.emittedNameMap.size === 0) {
    return { ok: false, error: failure("Coding-agent tool bridge was supplied without any isolated tools.", 500, "server_error", "tool_bridge_empty") };
  }
  let dir: string | undefined;
  try {
    dir = await mkdtemp(join(tmpdir(), "ocx-coding-agent-tools-"));
    const catalogPath = join(dir, "catalog.json");
    const configPath = join(dir, "mcp.json");
    const write = input.deps.writeToolBridgeFile ?? writeFile;
    await write(catalogPath, JSON.stringify(toolBridge.tools), { encoding: "utf8", mode: 0o600, flag: "wx" });
    await write(configPath, JSON.stringify({
      mcpServers: {
        [toolBridge.serverName]: {
          type: "stdio",
          command: process.execPath,
          args: toolBridge.standaloneEntrypoint
            ? (isStandaloneBinary() ? [toolBridge.standaloneEntrypoint, catalogPath] : [toolBridge.serverModulePath, catalogPath])
            : codeBuddyMcpInvocation(toolBridge.serverModulePath, catalogPath),
          defer_loading: false,
          alwaysLoad: true,
        },
      },
    }), { encoding: "utf8", mode: 0o600, flag: "wx" });
    return { ok: true, dir, configPath };
  } catch {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    return { ok: false, error: failure("Coding-agent tool bridge could not be staged securely.", 500, "server_error", "tool_bridge_setup_failed") };
  }
}

export async function prepareHeadlessTurn(input: CodingAgentTurnInput): Promise<HeadlessTurnSetup> {
  const { profiles, provider, parsed, deps } = input;
  const platform = deps.platform ?? process.platform;
  const profile = resolveProfileByBaseUrl(profiles, provider.baseUrl);
  if (!profile) return failure("Provider base URL is not a canonical region destination; the credential was not sent.", 400, "invalid_request_error", "non_canonical_destination");
  const apiKey = provider.apiKey ?? "";
  if (profile.tokenEnv && !apiKey) return failure(`${profile.label} credential missing — add an API key for this provider (${profile.tokenEnv}).`, 401, "authentication_error", "missing_credential");
  const binary = resolveCodingAgentBinary(profile, deps.which);
  if (!binary) return failure(`${profile.label} CLI not found on PATH. Install it with: ${profile.installHint}`, 500, "upstream_error", "cli_not_found");

  let toolBridgeDir: string | undefined;
  let toolBridgeMcpConfigPath: string | undefined;
  if (input.toolBridge) {
    const staged = await stageToolBridge(input);
    if (!staged.ok) return staged.error;
    toolBridgeDir = staged.dir;
    toolBridgeMcpConfigPath = staged.configPath;
  }

  const args = input.buildArgs(profile, parsed, provider);
  if (platform === "win32" && isBatchDispatcher(binary) && args.includes("")) {
    const verdict = inspectBatchDispatcher(binary, deps.readDispatcher);
    if (!verdict.preservesEmptyArguments) {
      if (toolBridgeDir) await rm(toolBridgeDir, { recursive: true, force: true }).catch(() => undefined);
      const natives = profile.binaryCandidates.map(candidate => `${candidate}.exe`).join(" or ");
      const cause = verdict.reason === "powershell_hop"
        ? "forwards arguments through PowerShell, which drops the empty values"
        : verdict.reason === "indirect_launch"
          ? "hands off to another launcher that could not be checked for the empty values"
          : "could not be read completely to confirm it keeps the empty values";
      return failure(`${profile.label} CLI resolved to the batch dispatcher ${win32.basename(binary)}, which ${cause} this provider passes for tool and settings isolation. Put the CLI's native executable (${natives}) on PATH.`, 500, "upstream_error", "cli_dispatcher_drops_empty_args");
    }
  }
  if (input.toolBridge && toolBridgeMcpConfigPath) {
    args.push(input.toolBridge.allowedToolsFlag ?? "--allowedTools", [...input.toolBridge.emittedNameMap.keys()].join(","), "--mcp-config", toolBridgeMcpConfigPath);
  }
  const env = input.buildEnv(profile, apiKey);
  return {
    ok: true,
    profile,
    apiKey,
    binary,
    args,
    env,
    invocation: commandInvocation(binary, args, platform, { env }),
    platform,
    toolBridgeDir,
    toolBridgeMcpConfigPath,
    wireToolNames: input.toolBridge?.acceptWireToolNames ? new Set(input.toolBridge.emittedNameMap.values()) : undefined,
  };
}
