import { initializeNodeLauncherContext, NODE_LAUNCH_PROOF_PREFIX } from "./launcher-context";

// The Node launcher can insert a private proof argument. Leave the original
// argv and environment intact for every command handled by the full CLI.
const args = process.argv.slice(2).filter(arg => !arg.startsWith(NODE_LAUNCH_PROOF_PREFIX));
if (args.length === 2 && args[0] === "advisor" && args[1] === "mcp"
  && process.env.OCX_UPDATE_RESTART_CHILD === undefined) {
  initializeNodeLauncherContext();
  try {
    const { getConfigDir } = await import("../config/config-dir");
    // Cache the config home while the launch directory is still available.
    try { getConfigDir(); } catch { /* Report path resolution failures through the tool call. */ }
    const { serveAdvisorMcp } = await import("../advisor/mcp-server");
    const preflight = async () => {
      getConfigDir();
      await import("../lib/process-holder-native");
      const { runCli } = await import("./root");
      await runCli(args);
    };
    let ready: Promise<void> | undefined;
    await serveAdvisorMcp({
      prepareRuntime: () => ready ??= preflight().catch(error => {
        ready = undefined;
        throw error;
      }),
    }, "cli");
  } catch (error) {
    const { runCliAction } = await import("./runtime-api");
    process.exitCode = await runCliAction(async () => { throw error; });
  }
} else {
  await import("./index");
}
