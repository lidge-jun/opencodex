/** Child process only: the parent supplies isolated OCX, Codex and client homes. */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { saveConfig } from "../../src/config";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { updateAccountQuota } from "../../src/codex/auth-api";
import { registerUpstreamRewriter } from "../../src/plugins/upstream-hooks";
import { startServer } from "../../src/server";
import type { OcxConfig } from "../../src/types";
import { clientEnv, collectClientRun, openCodeHarness } from "../helpers/client-export-live-wire";
import { startCommittedStreamUpstream, type StreamScenario } from "../helpers/committed-stream-upstream";

async function main() {
  const taskHome = process.env.OCX_TEST_STREAM_HOME;
  assert(taskHome && process.env.OPENCODEX_HOME === join(taskHome, "ocx"), "An isolated parent-created OCX home is required");
  assert(process.env.CODEX_HOME === join(taskHome, "codex"), "An isolated Codex home is required");
  const scenario = process.argv[2] as StreamScenario;
  assert(["partial-text", "partial-tool", "completed-tool", "cancel", "active-text"].includes(scenario));
  const bin = process.env.OCX_TEST_OPENCODE_BIN;
  assert(bin, "OCX_TEST_OPENCODE_BIN is required");
  const client = openCodeHarness(bin, `stream-${scenario}`);
  const project = client.freshProject("marker");
  const marker = join(project, "fixture-marker.txt");
  const upstream = await startCommittedStreamUpstream(scenario, marker);
  const removeRewriter = registerUpstreamRewriter("interrupted-stream-live-fixture", target => {
    const url = new URL(target.url);
    target.url = `${target.transport === "websocket" ? "ws" : "http"}://127.0.0.1:${upstream.port}${url.pathname}${url.search}`;
  });
  // The committed watchdog belongs to canonical ChatGPT transport. A normal API-key
  // endpoint would miss that path; the existing plugin rewriter keeps its real socket local.
  const config: OcxConfig = {
    port: 0, hostname: "127.0.0.1", defaultProvider: "openai", openaiProviderTierVersion: 2,
    clientIntegrations: { codex: false }, codexAutoStart: false,
    providers: { openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward", codexAccountMode: "pool" } },
    activeCodexAccountId: "stream-fixture", autoSwitchThreshold: 0,
    codexAccounts: [{ id: "stream-fixture", email: "stream-fixture@example.com", alias: "Stream fixture", isMain: false, chatgptAccountId: "stream-fixture" }],
  };
  saveConfig(config);
  saveCodexAccountCredential("stream-fixture", { accessToken: "stream-fixture-access", refreshToken: "stream-fixture-refresh", expiresAt: Date.now() + 3_600_000, chatgptAccountId: "stream-fixture" });
  updateAccountQuota("stream-fixture", 5);
  const proxy = startServer(0);
  client.writeGlobalConfig({ providers: { fixture: {
    package: "@opencode/ai/providers/openai-compatible-responses", name: "OCX stream fixture",
    settings: { baseURL: new URL("/v1", proxy.url).href, apiKey: "local-fixture-no-secret" },
    models: { "gpt-5.5": { modelID: "gpt-5.5", name: "Stream fixture", limit: { context: 65536, output: 512 } } },
  } } });
  // Suppress auxiliary title inference so it cannot consume the scripted fault.
  const args = ["--log-level", "error", "run", "--standalone", "--archived", "--auto", "--format", "json",
    "--title", `OCX ${scenario} stream acceptance`, "--model", "fixture/gpt-5.5",
    "Perform only the fixture's harmless local marker step if requested, then reply OCX_FULL_PATH_OK."];
  upstream.mark("native-start", { timeoutMs: 150_000 });
  const proc = Bun.spawn([bin, ...args], { cwd: project, env: clientEnv(join(client.root, "home")), stdout: "pipe", stderr: "pipe" });
  const run = collectClientRun(proc, 150_000);
  const started = Date.now();
  let result: Awaited<typeof run> | undefined;
  let failure: string | undefined;
  let markerContent = "";
  let socketsAfterClient = -1;
  let createsAtCancel: number | undefined;
  let createsAfterCancel: number | undefined;
  try {
    if (scenario === "cancel") {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          upstream.firstRequest,
          run.then(() => { throw new Error("Native client exited before the cancellation point"); }),
          new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("No native request before cancellation deadline")), 60_000); }),
        ]);
      } finally { clearTimeout(timer); }
      await Bun.sleep(500);
      createsAtCancel = upstream.requests.length;
      upstream.mark("client-cancel", { signal: "SIGINT", creates: createsAtCancel });
      proc.kill(2);
      result = await run;
      // Keep OCX and the fixture alive beyond the native client's first retry delay.
      await Bun.sleep(5_000);
      createsAfterCancel = upstream.requests.length;
    } else result = await run;
    upstream.mark("native-finished", { code: result.code, timedOut: result.timedOut });
    socketsAfterClient = upstream.openSockets();
    markerContent = existsSync(marker) ? readFileSync(marker, "utf8") : "";
  } catch (error) {
    failure = String(error);
    try { proc.kill(2); } catch { /* The process may already be gone. */ }
    result = await run;
  } finally {
    upstream.mark("cleanup-start");
    await proxy.stop(true);
    await upstream.stop();
    removeRewriter();
    client.cleanup();
  }
  console.log(`OCX_STREAM_RESULT ${JSON.stringify({ scenario, result, failure, markerContent,
    markerExecutions: markerContent.split("\n").filter(line => line === "OCX_TOOL_EXECUTED").length,
    requests: upstream.requests, httpRequests: upstream.httpRequests, timeline: upstream.timeline, fixtureErrors: upstream.fixtureErrors,
    advertisedTools: upstream.advertisedTools, socketsAfterClient, createsAtCancel, createsAfterCancel,
    elapsedMs: Date.now() - started })}`);
  const failed = failure || upstream.fixtureErrors.length > 0 || !result || result.timedOut
    || (scenario !== "cancel" && result.code !== 0);
  process.exit(failed ? 1 : 0);
}

main().catch(error => { console.error(error); process.exit(1); });
