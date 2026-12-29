import { expect, test } from "bun:test";
import { copyFileSync, createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";
import { repoPath } from "../helpers/repo-root";

const script = await Bun.file(repoPath("scripts", "build-standalone.ts")).text();
const targets = await Bun.file(repoPath("scripts", "standalone-targets.ts")).text();

test("standalone build script exposes supported targets and packaging contract", () => {
  // The target list lives in the shared module the release verifier also reads;
  // the build script consumes it rather than restating it.
  expect(script).toContain("./standalone-targets");
  for (const target of [
    "bun-darwin-arm64",
    "bun-darwin-x64",
    "bun-windows-x64",
    "bun-linux-x64",
    "bun-linux-arm64",
  ]) expect(targets).toContain(target);
  expect(script).toContain("gui/dist");
  expect(script).toContain("stageStandaloneKeyringAddon");
  expect(script).toContain("SHA256SUMS");
});

test("standalone compilation preserves workers, dispatches Advisor stdio, and leaves the checkout untouched", async () => {
  const root = mkdtempSync(join(tmpdir(), "ocx-standalone-workers-"));
  function put(path: string, contents: string): string {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, contents);
    return file;
  }
  function build(directory: string) {
    return Bun.spawnSync([process.execPath, "scripts/build-standalone.ts", "--out", directory], { cwd: root, timeout: SPAWN_BUDGET_MS });
  }
  try {
    put("scripts/build-standalone.ts", script);
    put("scripts/standalone-targets.ts", targets);
    put("scripts/lib/macho-uuid.ts", readFileSync(repoPath("scripts", "lib", "macho-uuid.ts"), "utf8"));
    put("package.json", JSON.stringify({ version: "1.0.0" }));
    put("scripts/standalone-keyring.ts", "export function stageStandaloneKeyringAddon() {}");
    put("src/routing/compatibility/version.ts", "export function parseEmbeddedManifest(value) { return value; }");
    put("src/generated/compatibility-version.json", JSON.stringify({ marker: "embedded-at-build" }));
    put("src/generated/compatibility-embedded.gen.ts", "export const EMBEDDED_COMPATIBILITY_MANIFEST = null;\n");
    put("gui/dist/index.html", "fixture");
    const original = "export const WORKER_BUNDLES = {}; // local edits survive the build\n";
    const generated = put("src/generated/worker-bundles.gen.ts", original);
    for (const worker of ["storage/policy-worker", "storage/restore-worker", "codex/history-worker",
      "codex/cli-update-worker", "routing/history/rebuild-worker", "usage/ledger-compaction-worker", "lib/windows-native-principal-worker"]) {
      put(`src/${worker}.ts`, `postMessage(${JSON.stringify(worker)});\n`);
    }
    put("src/codex/cli-update-worker.ts", `
      import { spawnWorker } from "../lib/worker-embed";
      const identity = spawnWorker(() => new URL("./unavailable.ts", import.meta.url).href, "windows-native-principal-worker");
      identity.onmessage = event => { postMessage(event.data); identity.terminate(); };
    `);
    copyFileSync(repoPath("src", "lib", "worker-embed.ts"), join(root, "src", "lib", "worker-embed.ts"));
    for (const path of [
      "src/cli/standalone-entry.ts", "src/cli/launcher-context.ts",
      "src/config/config-dir.ts", "src/update/codex-cli-update-launch-policy.mjs",
    ]) {
      put(path, readFileSync(repoPath(path), "utf8"));
    }
    put("src/observe-launch.ts", `
      import { trustedNodeLauncherContext } from "./cli/launcher-context";

      export function observeLaunch() {
        return {
          args: process.argv.slice(2),
          managedRelease: trustedNodeLauncherContext()?.managedRelease ?? null,
          launchContextPresent: process.env.OCX_NODE_LAUNCH_CONTEXT !== undefined,
          managedMarkerPresent: process.env.OCX_MANAGED_RELEASE !== undefined,
          preBunMarkerPresent: process.env.OCX_PRE_BUN_ANTHROPIC_ENV !== undefined,
          configHome: process.env.OPENCODEX_HOME,
        };
      }
    `);
    put("src/preflight-events.ts", "export const preflightEvents = [];");
    put("src/lib/process-holder-native.ts", `
      import { preflightEvents } from "../preflight-events";
      preflightEvents.push("load native readers");
    `);
    put("src/cli/root.ts", `
      import { getConfigDir } from "../config/config-dir";
      import { preflightEvents } from "../preflight-events";
      preflightEvents.push("load CLI root");

      export async function runCli(args) {
        preflightEvents.push({ runCli: args, configDir: getConfigDir() });
        await new Promise(resolve => setImmediate(resolve));
        preflightEvents.push("preflight done");
      }
    `);
    put("src/advisor/mcp-server.ts", `
      import { observeLaunch } from "../observe-launch";
      import { preflightEvents } from "../preflight-events";

      export async function serveAdvisorMcp({ prepareRuntime }) {
        if (process.env.OCX_FIXTURE_ADVISOR_FAIL === "1") throw new Error("fixture startup failure");
        const startupEvents = [...preflightEvents];
        let input = "";
        process.stdin.setEncoding("utf8");
        for await (const chunk of process.stdin) input += chunk;
        if (process.env.OCX_FIXTURE_CONSULT_CWD) process.chdir(process.env.OCX_FIXTURE_CONSULT_CWD);
        const requests = input.trim().split("\\n").map(line => JSON.parse(line));
        const toolRequests = requests.filter(request => request.method === "tools/call");
        const readyRequests = await Promise.all(toolRequests.map(async request => {
          try {
            await prepareRuntime();
            return { id: request.id, events: [...preflightEvents] };
          } catch (error) {
            return { id: request.id, error: error.message };
          }
        }));
        console.log(JSON.stringify({ branch: "advisor", ...observeLaunch(), input, startupEvents, preflightEvents, readyRequests }));
      }
    `);
    put("src/cli/runtime-api.ts", `
      export async function runCliAction(action) {
        try {
          await action();
          return 0;
        } catch (error) {
          console.error("Error: " + error.message);
          return 1;
        }
      }
    `);
    const main = put("src/cli/index.ts", `
      import { initializeNodeLauncherContext } from "./launcher-context";
      import { spawnWorker } from "../lib/worker-embed";
      import { EMBEDDED_COMPATIBILITY_MANIFEST } from "../generated/compatibility-embedded.gen";
      import { observeLaunch } from "../observe-launch";

      if (process.argv.length > 2) {
        const incomingArgs = process.argv.slice(2);
        const incomingContextPresent = process.env.OCX_NODE_LAUNCH_CONTEXT !== undefined;
        const restartMarker = process.env.OCX_UPDATE_RESTART_CHILD ?? null;
        initializeNodeLauncherContext();
        console.log(JSON.stringify({ branch: "main", incomingArgs, incomingContextPresent, restartMarker, ...observeLaunch() }));
      } else {
        const guard = setTimeout(() => process.exit(2), 5000);
        const worker = spawnWorker("missing://source-must-not-be-used", "policy-worker");
        worker.onmessage = event => {
          console.log(event.data, JSON.stringify(EMBEDDED_COMPATIBILITY_MANIFEST)); worker.terminate();
          const update = spawnWorker("missing://no-cli-source", "cli-update-worker");
          update.onmessage = result => { console.log(result.data); clearTimeout(guard); update.terminate(); };
        };
      }
    `);
    const built = build("success");
    expect(built.exitCode, built.stderr.toString().slice(-2000)).toBe(0);
    expect(readFileSync(generated, "utf8")).toBe(original);
    const name = process.platform === "win32" ? "ocx.exe" : "ocx";
    const binary = join(root, "success", name);
    const result = Bun.spawnSync([binary], { cwd: root, timeout: 10000 });
    expect(result.exitCode).toBe(0);
    // The production build must inline the validated compatibility manifest (#9950).
    expect(result.stdout.toString().trim().split(/\r?\n/)).toEqual([
      'storage/policy-worker {"marker":"embedded-at-build"}', "lib/windows-native-principal-worker",
    ]);

    const proof = "a".repeat(43);
    const proofArg = `--ocx-internal-launch-proof=${proof}`;
    const configHome = join(root, "selected-home");
    const env = {
      SystemRoot: process.env.SystemRoot,
      OPENCODEX_HOME: configHome,
      OCX_NODE_LAUNCH_CONTEXT: JSON.stringify({ version: 1, proof, anthropicEnvSlots: [], managedRelease: true }),
      OCX_MANAGED_RELEASE: "1",
      OCX_PRE_BUN_ANTHROPIC_ENV: "fixture",
    };
    const sanitized = { launchContextPresent: false, managedMarkerPresent: false, preBunMarkerPresent: false, configHome };
    const input = '{"jsonrpc":"2.0","id":1,"method":"initialize"}\n';
    function runWithInput(args: string[], childEnv: Record<string, string | undefined> = env, stdin = input) {
      const child = Bun.spawnSync([binary, ...args], { cwd: root, env: childEnv, stdin: Buffer.from(stdin), timeout: 10000 });
      expect(child.exitCode, child.stderr.toString().slice(-2000)).toBe(0);
      expect(child.stderr.toString()).toBe("");
      return JSON.parse(child.stdout.toString());
    }

    const advisorArgs = ["advisor", "mcp"];
    const discovery = { branch: "advisor", args: advisorArgs, input, startupEvents: [], preflightEvents: [], readyRequests: [], ...sanitized };
    expect(runWithInput(advisorArgs)).toEqual({ ...discovery, managedRelease: null });
    expect(runWithInput([proofArg, ...advisorArgs])).toEqual({ ...discovery, managedRelease: true });

    const toolCall = (id: number) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call" }) + "\n";
    const concurrentInput = input + toolCall(2) + toolCall(3);
    const preflightWith = (configDir: string) => ["load native readers", "load CLI root", { runCli: advisorArgs, configDir }, "preflight done"];
    const preflightEvents = preflightWith(configHome);
    expect(runWithInput([proofArg, ...advisorArgs], env, concurrentInput)).toEqual({
      ...discovery, managedRelease: true, input: concurrentInput, preflightEvents,
      readyRequests: [{ id: 2, events: preflightEvents }, { id: 3, events: preflightEvents }],
    });
    // Moving away from the launch cwd before a tool call must not rebase a
    // relative home. Windows also exercises this without deleting an open cwd.
    const movedCwd = join(root, "new-cwd");
    mkdirSync(movedCwd);
    const consultInput = input + toolCall(2);
    // The child resolves it against its own cwd. That cwd has no links such as macOS /var but keeps
    // Windows 8.3 names, which realpathSync.native would expand.
    const relativeHomeEvents = preflightWith(join(realpathSync(root), "selected-home"));
    expect(runWithInput(advisorArgs, {
      ...env, OPENCODEX_HOME: "selected-home", OCX_FIXTURE_CONSULT_CWD: movedCwd,
    }, consultInput)).toEqual({
      ...discovery, managedRelease: null, configHome: "selected-home", input: consultInput, preflightEvents: relativeHomeEvents,
      readyRequests: [{ id: 2, events: relativeHomeEvents }],
    });
    const invalidHome = { ...env, OPENCODEX_HOME: "./undefined" };
    expect(runWithInput(advisorArgs, invalidHome)).toEqual({
      ...discovery, managedRelease: null, configHome: "./undefined",
    });
    expect(runWithInput(advisorArgs, invalidHome, consultInput)).toEqual({
      ...discovery, managedRelease: null, configHome: "./undefined", input: consultInput,
      readyRequests: [{ id: 2, error: 'OPENCODEX_HOME resolved to "undefined"; set it to a config directory' }],
    });
    const failedAdvisor = Bun.spawnSync([binary, ...advisorArgs], {
      cwd: root, env: { ...env, OCX_FIXTURE_ADVISOR_FAIL: "1" }, stdin: "ignore", timeout: 10000,
    });
    expect(failedAdvisor.exitCode).toBe(1);
    expect(failedAdvisor.stdout.toString()).toBe("");
    expect(failedAdvisor.stderr.toString().trim()).toBe("Error: fixture startup failure");

    for (const args of [[...advisorArgs, "--help"], [...advisorArgs, "extra"], ["advisor", "status"]]) {
      const incomingArgs = [proofArg, ...args];
      expect(runWithInput(incomingArgs)).toEqual({
        branch: "main", incomingArgs, incomingContextPresent: true, restartMarker: null, args, managedRelease: true, ...sanitized,
      });
    }
    const incomingArgs = [proofArg, ...advisorArgs];
    const restartMarker = "fixture-update-restart-marker";
    expect(runWithInput(incomingArgs, { ...env, OCX_UPDATE_RESTART_CHILD: restartMarker })).toEqual({
      branch: "main", incomingArgs, incomingContextPresent: true, restartMarker, args: advisorArgs, managedRelease: true, ...sanitized,
    });

    const hash = createHash("sha256");
    for await (const chunk of createReadStream(binary)) hash.update(chunk);
    expect(readFileSync(join(root, "success", "SHA256SUMS"), "utf8")).toBe(`${hash.digest("hex")}  ${name}\n`);
    expect(readFileSync(join(root, "success", "gui", "dist", "index.html"), "utf8")).toBe("fixture");

    writeFileSync(main, 'import "./unresolvable-standalone-dependency";');
    expect(build("failure").exitCode).not.toBe(0);
    expect(existsSync(join(root, "failure", "SHA256SUMS"))).toBe(false);
    expect(readFileSync(generated, "utf8")).toBe(original);
  } finally {
    removeTreeWithRetry(root);
  }
}, SPAWN_BUDGET_MS);
