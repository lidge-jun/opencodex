// Isolated executable fixture: real updater/lease, fake installer and fixed control commands.
import { mock } from "bun:test";
import { EventEmitter } from "node:events";
import * as processTools from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnedNpmOperation } from "./npm-operation";
import { repoPath } from "./repo-root";

const realSpawnSync = processTools.spawnSync;
const realSpawn = processTools.spawn;
const [home, scenario] = process.argv.slice(2) as [string, string];
if (!home || !scenario || process.env.OPENCODEX_HOME !== home) throw new Error("isolated fixture home required");
const authority = join(home, "authority.json");
const runtime = join(home, "runtime-port.json");
const leaseModule = pathToFileURL(repoPath("src/service/ownership-mutation-lease.mjs")).href;
const trace: Array<Record<string, unknown>> = [];
let running = (!scenario.startsWith("home-unknown") && !scenario.startsWith("parent-package-only")) || scenario === "home-unknown-live";
if (scenario.startsWith("parent-package-only")) process.argv.push("--update-package-only");
if (scenario === "parent-package-only-result") process.argv.push("--update-worker-result");
if (scenario === "home-unknown-pending") writeFileSync(join(home, "pending-teardown-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.unreadable.json"), "{broken");
let homeReads = 0;
let packageReplaced = false;
const delegatedHome = scenario.startsWith("delegated-");
if (delegatedHome) {
  running = false;
  const baseline = scenario === "delegated-known-unknown" || scenario === "delegated-post-replacement" ? "same"
    : scenario === "delegated-malformed" ? "invalid-shape" : "unknown";
  process.argv.push("--update-worker-home", baseline, "--update-worker-result");
}
const direct = scenario.startsWith("direct-");
const currentVersion = JSON.parse(readFileSync(repoPath("package.json"), "utf8")).version as string;
const pnpm = scenario === "pnpm-unaccepted";
const reserved = direct ? Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("fixture") }) : undefined;
const port = reserved?.port ?? 23456;
let directChild: ReturnType<typeof realSpawn> | undefined;
let clockOffset = 0;
const realNow = Date.now;

writeFileSync(authority, JSON.stringify({ revision: 1, owner: "cli", installId: "owner-a", consentGeneration: 1 }));
const childScript = `
  const { acquireOwnershipMutationLease } = await import(${JSON.stringify(leaseModule)});
  try { const lease = acquireOwnershipMutationLease([process.env.FIXTURE_AUTHORITY], { waitMs: 0 });
    lease.release(); process.exit(0); } catch { process.exit(17); }
`;
function probe(env: NodeJS.ProcessEnv) {
  return realSpawnSync(process.execPath, ["-e", childScript], {
    env: { ...env, FIXTURE_AUTHORITY: authority }, encoding: "utf8", timeout: 5_000,
  }).status;
}
const tokenKey = "OCX_OWNERSHIP_MUTATION_LEASE_TOKEN";
const unprivileged = () => { const env = { ...process.env }; delete env[tokenKey]; return env; };
process.on("exit", () => {
  if (directChild?.pid) { try { process.kill(directChild.pid, "SIGTERM"); } catch { /* already exited */ } }
  reserved?.stop(true);

  trace.push({ phase: "after", childPid: directChild?.pid, reacquired: probe(unprivileged()) === 0, parentToken: !!process.env[tokenKey] });
  process.stdout.write(`UPDATE_LEASE_PROBE:${JSON.stringify(trace)}\n`);
});

const service = await import("../../src/service");
mock.module(repoPath("src/service.ts"), () => ({ ...service,
  serviceStatePaths: () => [authority],
  isServiceInstalled: () => !direct,
  isServiceViable: () => true,
  serviceReinstallArgs: () => ["service", "repair"],
  resolveServiceOwnership: () => {
    const row = JSON.parse(readFileSync(authority, "utf8"));
    return { kind: "owned", revision: row.revision,
      ownership: { owner: row.owner, installId: row.installId, consentGeneration: row.consentGeneration } };
  },
}));
mock.module(repoPath("src/update/service-home-authority.ts"), () => ({
  inspectUpdateServiceHome: () => {
    homeReads++;
    if (scenario === "delegated-post-replacement") return { kind: packageReplaced ? "unknown" : "same" };
    if (delegatedHome) return { kind: scenario === "delegated-unknown-known" ? "same" : "unknown" };
    if (scenario === "home-changed-after-stop" && !running) return { kind: "unknown" };
    if (scenario === "home-unknown-changed" && homeReads > 2) return { kind: "same" };
    if (scenario === "home-changed" && homeReads > 2) return { kind: "unknown" };
    if (scenario.startsWith("home-unknown")) return { kind: "unknown" };
    return { kind: direct ? "absent" : "same" };
  },
}));
const state = await import("../../src/config/process-state");
mock.module(repoPath("src/config/process-state.ts"), () => ({ ...state,
  readPid: () => running ? 4321 : null,
  readRuntimePort: () => running ? { pid: 4321, port, hostname: "127.0.0.1" } : null,
  getRuntimePortPath: () => runtime,
}));
// runUpdate reads ownership (installer plus any external owner) rather than the bare installer.
mock.module(repoPath("src/update/install-detection.mjs"), () => ({
  detectInstallFromPath: () => pnpm ? "pnpm" : "bun",
  detectInstallOwnershipFromPath: () => ({ installer: pnpm ? "pnpm" : "bun" }),
}));
if (pnpm) {
  // pnpm switched to another package folder, but that folder could not be accepted afterwards.
  const global = await import("../../src/update/pnpm-global-install.mjs");
  const owner = { globalRoot: home, globalDir: home, globalBinDir: home, commandPath: join(home, "pnpm"), packagePath: repoPath(), version: "0.0.0" };
  mock.module(repoPath("src/update/pnpm-global-install.mjs"), () => ({ ...global,
    resolvePnpmGlobalOwner: () => ({ ok: true, owner }),
    pnpmOwnerInvocation: (_owner: unknown, args: string[]) => ({ file: owner.commandPath, args, options: {} }),
    runPnpmGlobalUpdate: () => ({ ok: true, phase: "done", version: "99.0.0", path: join(home, "next"), globalDir: home, globalBinDir: home }),
  }));
}
mock.module(repoPath("src/update/registry-integrity.mjs"), () => ({ checkRegistryPackageIntegrity: () => ({ ok: true, integrity: "sha512-fixture" }) }));
// The package root here is the checkout, so the real probe would write beside it and refuse the
// update when that folder is read-only (for example a checkout directly under the drive root).
const installDirAccess = await import("../../src/update/install-dir-access.mjs");
mock.module(repoPath("src/update/install-dir-access.mjs"), () => ({ ...installDirAccess,
  probeInstallDirectoryWritable: (dir: string) => ({ ok: true, dir }),
}));
// The fake installer leaves the checkout as it is, so a real check of the new files cannot pass.
const activation = await import("../../src/update/managed-activation.mjs");
const actualActivation = activation.openManagedActivation;
mock.module(repoPath("src/update/managed-activation.mjs"), () => ({ ...activation,
  openManagedActivation: (options: Parameters<typeof actualActivation>[0]) => {
    if (pnpm) return { beforeSpawn() {}, finishBun: () => undefined, finishPnpm() { throw new Error("the new package was not accepted"); }, release() {} };
    const managed = actualActivation(options);
    return { ...managed, finishBun: (status: number | null) => {
      const verified = managed.finishBun(status);
      return status === 0 && scenario !== "package-unverified" ? options.packageDir : verified;
    } };
  },
}));
const liveness = await import("../../src/server/proxy-liveness");
const actualIdentity = liveness.proxyIdentityAt;
mock.module(repoPath("src/server/proxy-liveness.ts"), () => ({ ...liveness, proxyIdentityAt: async (targetPort: number, options: { hostname?: string; expectedPid?: number }, io: Parameters<typeof actualIdentity>[2]) => {
  if (!directChild || options.expectedPid === undefined) return running ? { pid: 4321 } : null;
  const result = scenario === "direct-timeout" ? null : await actualIdentity(targetPort, options, io);
  trace.push({ phase: "health", contenderBlocked: probe(unprivileged()) === 17,
    pidBound: options.expectedPid === directChild.pid, healthy: result?.pid === directChild.pid });
  if (scenario === "direct-timeout" || scenario === "direct-foreign") clockOffset += 15_001;
  return result;
} }));
mock.module(repoPath("src/update/proxy-liveness-probe.mjs"), () => ({ probeProxyLiveness: () => running ? "live" : "dead" }));
mock.module("node:child_process", () => ({ ...processTools,
  spawn: (_bin: string, args: string[], options: { env?: NodeJS.ProcessEnv }) => {
    if (!direct || !args.includes("start")) throw new Error("fixture does not authorize this spawn");
    const env = options.env ?? process.env;
    trace.push({ phase: "direct", contenderBlocked: probe(unprivileged()) === 17,
      delegated: !!env[tokenKey], canJoin: probe(env) === 0 });
    if (scenario === "direct-spawn-error") {
      const emitter = Object.assign(new EventEmitter(), { unref() { return this; } });
      queueMicrotask(() => emitter.emit("error", new Error("injected spawn failure")));
      return emitter;
    }
    const script = `
      const { acquireOwnershipMutationLease } = await import(${JSON.stringify(leaseModule)});
      const { writeFileSync } = await import("node:fs");
      const lease = acquireOwnershipMutationLease([process.env.FIXTURE_AUTHORITY]);
      const server = Bun.serve({hostname:"127.0.0.1",port:Number(process.env.FIXTURE_PORT),fetch:()=>Response.json({service:"opencodex",pid:process.pid+(process.env.FIXTURE_SCENARIO==="direct-foreign"?1:0)})});
      writeFileSync(process.env.FIXTURE_RUNTIME,JSON.stringify({pid:process.pid,port:server.port,hostname:"127.0.0.1"}));
      process.on("SIGTERM",()=>{server.stop(true);lease.release();process.exit(0)});
    `;
    directChild = realSpawn(process.execPath, ["-e", script], { stdio: "ignore",
      env: { ...env, FIXTURE_AUTHORITY: authority, FIXTURE_RUNTIME: runtime, FIXTURE_PORT: String(port), FIXTURE_SCENARIO: scenario } });
    const ready = realSpawnSync(process.execPath, ["-e", `
      const {existsSync}=await import("node:fs");const end=Date.now()+5000;
      while(!existsSync(process.env.FIXTURE_RUNTIME)&&Date.now()<end)await Bun.sleep(10);
      process.exit(existsSync(process.env.FIXTURE_RUNTIME)?0:1);
    `], { env: { ...unprivileged(), FIXTURE_RUNTIME: runtime }, timeout: 6_000 });
    if (ready.status !== 0) throw new Error("fixture recovery child did not become ready");
    Date.now = () => realNow() + clockOffset;
    return directChild;
  },
  spawnSync: (_bin: string, args: string[], options: { env?: NodeJS.ProcessEnv; windowsVerbatimArguments?: boolean; input?: string } = {}) => {
    if (spawnedNpmOperation(args, options) === "view") return { status: 0, stdout: (scenario === "up-to-date" ? currentVersion : "99.0.0") + "\n", stderr: "" };
    const posixSupervisor = args[0] === repoPath("src/update/posix-install-supervisor-entry.mjs") && args[1] === "supervise";
    // Windows routes the same transaction through runWindowsInstallerSync: an inline module reading
    // { invocation, timeoutMs } from stdin (src/update/npm-install.mjs).
    const windowsBridge = _bin === process.execPath && args.length === 3 && args[0] === "--input-type=module" && args[1] === "-e"
      && args[2]!.includes("import {runNpmInstall} from ") && args[2]!.includes("JSON.parse(readFileSync(0,'utf8'))");
    const supervisor = posixSupervisor || windowsBridge;
    if (supervisor) {
      const request = JSON.parse(options.input ?? "null");
      const installerArgs: unknown = posixSupervisor ? request?.args : request?.invocation?.args;
      const marker = JSON.parse(readFileSync(join(home, "update-orchestrated.json"), "utf8"));
      if ((posixSupervisor ? request?.markerPath !== join(home, "update-orchestrated.json")
        : typeof request?.invocation?.file !== "string" || !Number.isSafeInteger(request?.timeoutMs) || request.timeoutMs <= 0)
        || marker.phase !== "mutating" || marker.pid !== process.pid || !Array.isArray(installerArgs)
        || !installerArgs.some((arg: unknown) => typeof arg === "string" && arg.includes("@bitkyc08/opencodex"))) {
        throw new Error("invalid installer supervisor request");
      }
    }
    const env = options.env ?? process.env;
    const phase = args.includes("stop") ? "stop" : args.includes("service") ? "recovery"
      : supervisor || args.some(arg => arg.includes("@bitkyc08/opencodex")) ? "replacement" : "ancillary";
    trace.push({ phase, contenderBlocked: probe(unprivileged()) === 17,
      delegated: !!env[tokenKey], canJoin: probe(env) === 0 });
    if (phase === "stop") {
      running = false;
      reserved?.stop(true);
      if (scenario === "stop-throw") throw new Error("injected stop failure");
      if (scenario === "unknown-runtime") writeFileSync(runtime, "{malformed");
    }
    if (phase === "replacement") {
      packageReplaced = true;
      // The real supervisor converts an installer exception into a confirmed nonzero exit.
      if (scenario === "replacement-throw" && !supervisor) throw new Error("injected replacement failure");
      if (scenario === "foreign-owner") writeFileSync(authority, JSON.stringify({ revision: 2, owner: "desktop", installId: "owner-b", consentGeneration: 2 }));
      const status = direct || ["home-unknown-fail", "package-fail", "foreign-owner", "recovery-throw", "replacement-throw"].includes(scenario) ? 1 : 0;
      const confirmed = posixSupervisor ? { status, signal: null, groupExited: true, groupKilled: false } : { status, processTreeExited: true };
      if (supervisor) return { status: 0, stdout: scenario === "supervisor-unconfirmed" ? "" : JSON.stringify(confirmed), stderr: "" };
      if (status) return { status };
    }
    if (phase === "recovery") {
      if (scenario === "recovery-throw") throw new Error("injected recovery failure");
      running = true;
    }
    return { status: 0, stdout: "", stderr: "" };
  },
}));
try {
  const { runUpdate } = await import(process.env.FIXTURE_UPDATE_MODULE ?? "../../src/update/index");
  await runUpdate();
} catch (error) {
  const code = error && typeof error === "object" && "code" in error && error.code ? ` (code=${String(error.code)})` : "";
  const detail = error instanceof Error ? `${error.stack ?? error.message}${code}` : String(error);
  process.stderr.write(`UPDATE_FIXTURE_THROWN: ${detail}\n`);
  trace.push({ phase: "thrown" });
  process.exitCode = 73;
}
