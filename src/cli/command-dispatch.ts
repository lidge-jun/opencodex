import { homedir } from "node:os";
import { join } from "node:path";
import { admitUpdateRestartChild } from "./update-restart-child";
import { HEALTH_SENTINEL_STANDALONE_ARG } from "../service/health-sentinel-launch";
import { getConfigDir, loadConfig } from "../config";
import { runStatusCommand } from "./status-command";
import { parseStartOptions, StartArgsError } from "./start-args";
import { clearSocks5Proxy, saveSocks5Proxy } from "./start-config-write";
import { redactUrlForLog } from "../lib/redact";
import { dispatchCommand, type CliDispatchDeps } from "./dispatch";
import { findLiveProxy, probeHostname, type LiveProxy } from "../server/proxy-liveness";
import { runReady } from "./ready";
import { runResolve } from "./resolve";
import { serviceCommand } from "../service";
import { waitForLiveProxy } from "./ensure-readiness";
import { startArgv } from "../lib/self-launch-argv";
import { initializeNodeLauncherContext } from "./launcher-context";
import { startServiceLogging } from "../service/logging";
import { restartWhenStopped } from "./restart-command";

export function reportShellHookFailure(result: { state: "installed" | "absent" | "failed"; reason?: string }): void {
  if (result.state !== "failed") return;
  console.warn(`   Claude shell hook not reconciled${result.reason ? `: ${result.reason}` : ""}`);
  console.warn("   Check ~/.zshrc for the '# opencodex claude-env hook' block.");
}

export function prepareCliProcess(): void {
  try {
    process.cwd();
  } catch {
    try {
      process.chdir(homedir());
    } catch {
      /* best-effort */
    }
  }
}

async function runInternalMcp(): Promise<never> {
  if (process.argv[2] === "__codebuddy-mcp") {
    const { runCodeBuddyMcpServer } = await import("../adapters/codebuddy/mcp-server");
    await runCodeBuddyMcpServer(process.argv[3] ?? "");
  } else {
    const { runCodingAgentMcpServer } = await import("../adapters/coding-agent/mcp-server");
    await runCodingAgentMcpServer(process.argv[3] ?? "");
  }
  return new Promise<never>(() => {});
}

function readStartOptions(args: string[]) {
  try {
    return parseStartOptions(args.slice(1));
  } catch (error) {
    console.error(error instanceof StartArgsError ? error.message : String(error));
    process.exit(1);
  }
}

export function parseStartOptionsForCli(args: string[]) {
  const startOpts = readStartOptions(args);
  if (startOpts.socks5Off) {
    const outcome = clearSocks5Proxy();
    if (outcome === "not-socks5") {
      console.error("Cannot use --socks5-off: config.proxy is not a SOCKS5 URL; it was left unchanged.");
      process.exit(1);
    }
    if (outcome === "cleared") console.log("Cleared config.proxy (outbound SOCKS5 proxy off).");
  } else if (startOpts.socks5 !== undefined) {
    saveSocks5Proxy(startOpts.socks5);
    console.log(`Outbound SOCKS5: ${redactUrlForLog(startOpts.socks5)} (saved to config.proxy)`);
  }
  return startOpts;
}

export async function waitForProxy(timeoutMs = 8_000, keepWaiting?: () => boolean): Promise<LiveProxy | null> {
  return waitForLiveProxy({ find: findLiveProxy, timeoutMs, keepWaiting });
}

type Handlers = Pick<CliDispatchDeps, "spawnDetached" | "handleStart" | "handleStop" | "handleEnsure" |
  "handleTrayProxyStart" | "handleTrayProxyRestart" | "handleProxyRestart" | "handleUninstall" | "handleRecoverHistory">;

export function dispatchCli(head: CliDispatchDeps["head"], handlers: Handlers) {
  return dispatchCommand(head, {
    head, args: head.args, command: head.command, loadConfig, findLiveProxy, probeHostname, waitForProxy, startArgv,
    handleResolve: runResolve, handleReady: runReady, handleStatus: () => runStatusCommand(head.args), serviceCommand,
    handleRestartStartWhenStopped: recovering => restartWhenStopped(handlers.handleEnsure, recovering),
    ...handlers,
  });
}

export function bootstrapCli(): ReturnType<typeof admitUpdateRestartChild> {
  if (process.argv[2] === "start" && process.env.OCX_SERVICE) startServiceLogging(join(getConfigDir(), "service.log"));
  const updateRestartChild = admitUpdateRestartChild(process.argv.slice(2));
  initializeNodeLauncherContext();
  return updateRestartChild;
}

export function runInternalService() {
  if (process.argv[2] === HEALTH_SENTINEL_STANDALONE_ARG) {
    return import("../service/health-sentinel-main").then(entry => entry.runHealthSentinelProcess()).then(code => process.exit(code));
  }
  if (process.argv[2] === "__codebuddy-mcp" || process.argv[2] === "__qoder-mcp") return runInternalMcp();
}
