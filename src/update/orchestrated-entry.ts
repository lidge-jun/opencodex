import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import type { ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { packageVersion } from "../lib/package-version";
import { getConfigDir } from "../config/paths";
import { readConfigDiagnostics } from "../config";
import { resolveServiceOwnership } from "../service/state";
import type { ServiceOwnershipResolution } from "../service/state";
import { inspectDesktopSupervision, type SupervisionEvidence } from "../service/desktop-supervision.mjs";
import { diagnoseService } from "../service/diagnostics";
import { detectInstallOwnership, defaultUpdateTag, latestVersion, resolveCurrentPnpmGlobalOwner } from "./index";
import { parseOrchestratedUpdateArgs, type OrchestratedUpdateArgs } from "./orchestrated-arguments.mjs";
import { buildOrchestratedPlan, type PlanInputs } from "./orchestrated-plan";
import { inspectLiveOrchestratedIdentity, orchestratedProbeOptions } from "./orchestrated-live-identity";
import type { ServingIdentity } from "./orchestrated-identity";
import { planUpdateRuntimeHandling } from "./runtime-ownership.mjs";
import { isUpdateInFlight } from "./sync-update-mutex.mjs";
import { createOrchestratedResultChannel, encodeOrchestratedExpect, type OrchestratedExpect } from "./orchestrated-session.mjs";
import { waitForOrchestratedChild } from "./orchestrated-child.mjs";
import { classifyOrchestratedOutcome, type Outcome } from "./orchestrated-outcome.mjs";
import { verifyOrchestratedInstall } from "./orchestrated-tree.mjs";
import { decideOrchestratedApply } from "./orchestrated-admission.mjs";
import { createUpdatePlanToken } from "./orchestrated-token.mjs";
import { selfLaunchArgv } from "../lib/self-launch-argv";
import { proxyIdentityAt } from "../server/proxy-liveness";
import { probeSpawn, probeSpawnSync } from "./mutation-guard.mjs";
import { windowsDesktopInstall } from "../desktop-update/install";
import { orchestratedUpdateStderrLine } from "./orchestrated-stderr.mjs";
import { readEffectiveRollbackFloor } from "./state-compatibility.mjs";

type Request = Extract<OrchestratedUpdateArgs, { ok: true }>;
type DetectedInstaller = PlanInputs["installer"] | "standalone";
export interface OrchestratedPlanDeps {
  install(): { installer: DetectedInstaller; cliRoot: string; desktopPath: boolean };
  currentVersion(): string;
  identity(): Promise<ServingIdentity>;
  ownership(identity: ServingIdentity, deadlineAt?: number): { runtimeOwner: PlanInputs["runtimeOwner"]; permits: boolean };
  target(selector: string, installer: PlanInputs["installer"]): string | null;
  inFlight(): boolean;
  /** Whether going down to target would leave linked Children behind; asked only for an explicit downgrade. */
  children(current: string, target: string): Promise<{ blocked: boolean; notice: string | null }>;
  /** Effective rollback floor from home state manifest and live package contract. */
  rollbackFloor?: (cliRoot: string) => string | null;
}

export function classifyPlanRuntimeOwner(identity: ServingIdentity, owner: ServiceOwnershipResolution,
  supervision: SupervisionEvidence, serviceInstalled: boolean | null): { runtimeOwner: PlanInputs["runtimeOwner"]; permits: boolean } {
  const policy = planUpdateRuntimeHandling({ ownership: owner.kind === "owned" ? owner.ownership : null,
    ownershipUnknown: owner.kind === "unknown", serviceInstalled: serviceInstalled === true, supervision });
  const desktop = supervision.kind === "desktop" || (owner.kind === "owned" && owner.ownership.owner !== "cli");
  const uncertain = owner.kind === "unknown" || supervision.kind === "unknown" || supervision.kind === "unsupported" || serviceInstalled === null;
  const identityUnknown = identity.kind !== "live" && identity.kind !== "absent";
  const runtimeOwner = uncertain ? "unknown" : desktop ? "desktop-app" : identityUnknown ? "unknown" : identity.kind === "absent" ? "none"
    : serviceInstalled && owner.kind === "owned" && owner.ownership.owner === "cli" ? "service" : "unmanaged";
  return { runtimeOwner, permits: !uncertain && !identityUnknown && policy.mayReplacePackage };
}

export function classifyOrchestratedInstall(input: { installer: DetectedInstaller; path: string },
  probes: { windowsDesktop?: () => boolean } = {}): ReturnType<OrchestratedPlanDeps["install"]> {
  const desktopPath = /(?:[\\/]\.opencodex-desktop[\\/]|\.app[\\/]Contents[\\/])/i.test(input.path)
    || (input.installer === "standalone" && (probes.windowsDesktop?.() ?? false));
  return { installer: input.installer, cliRoot: input.path, desktopPath };
}

const defaultDeps: OrchestratedPlanDeps = {
  install() {
    const installer = detectInstallOwnership().installer;
    const path = installer === "standalone" ? process.execPath : resolve(dirname(fileURLToPath(import.meta.url)), "../..");
    const classified = classifyOrchestratedInstall({ installer, path }, { windowsDesktop: () => !!windowsDesktopInstall() });
    return { ...classified, cliRoot: realpathSync.native(path) };
  },
  currentVersion: packageVersion,
  async identity() {
    const config = readConfigDiagnostics({ passive: true });
    if (config.source === "fallback") return { kind: "unknown" };
    return inspectLiveOrchestratedIdentity(getConfigDir(), { port: config.config.port ?? 10100, hostname: config.config.hostname });
  },
  ownership(identity, deadlineAt) {
    const owner = resolveServiceOwnership();
    const supervision = identity.kind === "live" ? inspectDesktopSupervision({ targetPid: identity.runtime.pid, deadlineAt }) : { kind: "none" as const };
    let serviceInstalled: boolean | null = false;
    if (identity.kind === "live" && owner.kind === "owned" && owner.ownership.owner === "cli") {
      const service = diagnoseService();
      serviceInstalled = service.supported && !service.conflict ? service.installed : null;
    }
    return classifyPlanRuntimeOwner(identity, owner, supervision, serviceInstalled);
  },
  target: (selector, installer) => {
    if (!["npm", "pnpm", "bun"].includes(installer)) return null;
    const cache = mkdtempSync(join(tmpdir(), "ocx-registry-probe-"));
    const overrides = { npm_config_cache: cache, npm_config_logs_dir: join(cache, "logs"), npm_config_logs_max: "0",
      npm_config_update_notifier: "false", pnpm_config_cache_dir: join(cache, "pnpm-cache"),
      npm_config_cache_dir: join(cache, "pnpm-cache"), pnpm_config_state_dir: join(cache, "pnpm-state"),
      BUN_INSTALL_CACHE_DIR: join(cache, "bun-cache"), XDG_CACHE_HOME: join(cache, "xdg-cache"), XDG_STATE_HOME: join(cache, "xdg-state") };
    const keys = new Set(Object.keys(overrides).map(key => key.toLowerCase()));
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !keys.has(key.toLowerCase()))), ...overrides };
    try {
      if (installer === "pnpm") {
        // Store proof must see the installed package's configured store. Only the version query uses the temporary store.
        const proof = resolveCurrentPnpmGlobalOwner(undefined, { spawn: probeSpawnSync, env });
        if (!proof.ok) return null;
        const storeOverrides = { npm_config_store_dir: join(cache, "pnpm-store"), pnpm_config_store_dir: join(cache, "pnpm-store") };
        const registryEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !Object.hasOwn(storeOverrides, key.toLowerCase())));
        return latestVersion(selector, installer, proof.owner, probeSpawnSync, { ...registryEnv, ...storeOverrides });
      }
      return latestVersion(selector, installer as "npm" | "bun", undefined, probeSpawnSync, env);
    }
    finally { rmSync(cache, { recursive: true, force: true }); }
  },
  inFlight: () => isUpdateInFlight(getConfigDir()),
  children: async (current, target) => {
    const { readHomeDowngradeGuard } = await import("../link/child-replant");
    return readHomeDowngradeGuard(current, target);
  },
  rollbackFloor: cliRoot => {
    const resolved = readEffectiveRollbackFloor({ stateHome: getConfigDir(), currentPackageDir: cliRoot });
    if (!resolved.ok) throw new Error(resolved.reason);
    return resolved.floor;
  },
};

/** Passive identity and plan-bound fields for a Node update child. */
export async function inspectNodeOrchestratedIdentity(cliRoot: string, targetVersion?: string, installer?: "npm" | "pnpm") {
  // Leave 1 s of the Node launcher's 8 s for overhead. Windows supervision shares the rest with attestation.
  const deadlineAt = Date.now() + 7_000;
  const root = realpathSync.native(cliRoot);
  const identity = await defaultDeps.identity();
  if (!targetVersion || !installer) return { ...identity, cliRoot: root };
  const ownership = defaultDeps.ownership(identity, deadlineAt);
  const live = identity.kind === "live" ? identity : null;
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version?: unknown };
  if (typeof manifest.version !== "string") throw new Error("invalid package version");
  return { ...identity, cliRoot: root, permits: ownership.permits, runtimeOwner: ownership.runtimeOwner, planToken: createUpdatePlanToken({
    currentVersion: manifest.version, targetVersion, installer, cliRoot: root,
    servingRoot: live?.servingRoot ?? null, runtimeOwner: ownership.runtimeOwner, runtime: live?.runtime ?? null,
  }) };
}

const sameInstallPath = (left: string | null, right: string | null): boolean => (
  process.platform === "win32" && typeof left === "string" && typeof right === "string"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right
);

export async function verifyOrchestratedChildIdentity(expected: OrchestratedExpect, targetVersion: string): Promise<boolean> {
  if (!sameInstallPath(getConfigDir(), expected.home) || expected.pnpmOwner !== undefined) return false;
  const install = defaultDeps.install();
  const identity = await defaultDeps.identity();
  if (install.installer !== "bun" || !sameInstallPath(install.cliRoot, expected.cliRoot) || (identity.kind !== "live" && identity.kind !== "absent")) return false;
  const live = identity.kind === "live" ? identity : null;
  if (!sameInstallPath(live?.servingRoot ?? null, expected.servingRoot) || (live?.runtime.pid ?? null) !== expected.runtimePid) return false;
  const ownership = defaultDeps.ownership(identity);
  return ownership.permits && createUpdatePlanToken({ currentVersion: defaultDeps.currentVersion(), targetVersion,
    installer: install.installer, cliRoot: install.cliRoot, servingRoot: live?.servingRoot ?? null,
    runtimeOwner: ownership.runtimeOwner, runtime: live?.runtime ?? null }) === expected.planToken;
}

/** Observe first, then classify; failures never become permission to update. */
export async function observeOrchestratedPlan(request: Request, deps: OrchestratedPlanDeps = defaultDeps) {
  let install: ReturnType<OrchestratedPlanDeps["install"]> = { installer: "unknown", cliRoot: process.execPath, desktopPath: false };
  let currentVersion = "unknown", targetVersion: string | null = null, identity: ServingIdentity = { kind: "unknown" };
  let runtimeOwner: PlanInputs["runtimeOwner"] = "unknown", permits = false, unavailable = false, updateInFlight = true;
  let rollbackFloor: string | null = null;
  try { install = deps.install(); currentVersion = deps.currentVersion(); } catch { unavailable = true; }
  try { updateInFlight = deps.inFlight(); } catch { /* indeterminate means in flight */ }
  try { identity = await deps.identity(); } catch { unavailable = true; }
  try { const owner = deps.ownership(identity); runtimeOwner = owner.runtimeOwner; permits = owner.permits; } catch { runtimeOwner = "unknown"; }
  const installer = install.installer === "standalone" ? (install.desktopPath || runtimeOwner === "desktop-app" ? "desktop-app" : "unknown") : install.installer;
  if (installer === "npm" || installer === "pnpm" || installer === "bun") {
    try {
      rollbackFloor = deps.rollbackFloor ? deps.rollbackFloor(install.cliRoot) : null;
    } catch { unavailable = true; }
  }
  try {
    const selector = request.version ?? request.tag ?? defaultUpdateTag(currentVersion);
    const resolved = deps.target(selector, installer);
    targetVersion = request.version && resolved !== request.version ? null : resolved;
  } catch { targetVersion = null; }
  const inputs = { currentVersion, targetVersion, installer, runtimeOwner, cliRoot: install.cliRoot, identity, ownershipPermits: permits, updateInFlight, rollbackFloor };
  let plan = buildOrchestratedPlan({ ...inputs, allowDowngrade: request.allowDowngrade === true });
  if (request.allowDowngrade === true && plan.canApply && targetVersion) {
    try {
      const children = await deps.children(currentVersion, targetVersion);
      if (children.notice) console.error(children.notice);
      // The plan document keeps its closed reasons, which older Homes parse; stderr names the Children.
      if (children.blocked) plan = buildOrchestratedPlan({ ...inputs, allowDowngrade: false });
    } catch { unavailable = true; }
  }
  return unavailable ? { ...plan, canApply: false, reason: "plan-unavailable" as const } : plan;
}

export { decideOrchestratedApply } from "./orchestrated-admission.mjs";

type Plan = Awaited<ReturnType<typeof observeOrchestratedPlan>>;
type BunDriverDeps = {
  home: string;
  identity: () => Promise<ServingIdentity>;
  now: () => number;
  spawn: (exe: string, args: string[], options: { env: Record<string, string | undefined>; stdio: ["ignore", number, number] }) => ChildProcess;
};

/** The parent owns stdout and verifies the child-reported outcome independently. */
export async function applyOrchestratedBun(plan: Plan, request: Request, deps: BunDriverDeps) {
  const base = { fromVersion: plan.currentVersion, toVersion: plan.targetVersion, installer: plan.installer,
    childExited: false, childExitCode: null, outcome: null, previousVerified: false, targetVerified: false, runtimeHealthy: false, restarted: false } as const;
  const uncertain = () => classifyOrchestratedOutcome(base);
  let channel: ReturnType<typeof createOrchestratedResultChannel> | undefined;
  let childStarted = false, childEverStarted = false;
  try {
    const before = await deps.identity();
    const live = before.kind === "live" ? before : null;
    const token = createUpdatePlanToken({ currentVersion: plan.currentVersion, targetVersion: plan.targetVersion,
      installer: plan.installer, cliRoot: plan.cliPath, servingRoot: live?.servingRoot ?? null,
      runtimeOwner: plan.runtimeOwner, runtime: live?.runtime ?? null });
    if ((before.kind !== "live" && before.kind !== "absent") || token !== plan.planToken || !plan.targetVersion) {
      return { exitCode: 10 as const, result: { ...uncertain().result, error: "plan-changed" } };
    }
    const started = deps.now();
    channel = createOrchestratedResultChannel();
    const expect = encodeOrchestratedExpect({ home: deps.home, cliRoot: plan.cliPath, servingRoot: live?.servingRoot ?? null,
      runtimePid: live?.runtime.pid ?? null, planToken: plan.planToken });
    const args = ["update", "--version", plan.targetVersion, "--orchestrated-expect", expect, "--orchestrated-result", channel.resultPath,
      ...(request.notAfter === undefined ? [] : ["--not-after", String(request.notAfter)])];
    const child = deps.spawn(process.execPath, selfLaunchArgv(args), { env: { ...process.env, OCX_UPDATE_ORCHESTRATED_CHILD: "1", OCX_UPDATE_RESULT_CAPABILITY: channel.capability }, stdio: ["ignore", 2, 2] });
    childStarted = true; childEverStarted = true;
    const waited = await waitForOrchestratedChild(child, { overrunMs: (request.notAfter ?? started) + plan.mutationBoundMs - deps.now() });
    if (!waited.confirmed) {
      child.unref();
      if (waited.reason === "overrun") return { exitCode: 12 as const, result: { ...uncertain().result, error: "overrun" } };
      return uncertain();
    }
    childStarted = false;
    const outcome = channel.read() as Outcome | null;
    const activeRoot = outcome?.phase === "installed" ? outcome.activeRoot : plan.cliPath;
    const targetVerified = outcome?.phase === "installed" && sameInstallPath(activeRoot, plan.cliPath)
      && verifyOrchestratedInstall(activeRoot, plan.targetVersion, "bun");
    const previousVerified = verifyOrchestratedInstall(plan.cliPath, plan.currentVersion, "bun");
    let runtimeHealthy = !plan.restartRequired, restarted = false;
    if (plan.restartRequired) {
      try {
      const after = await deps.identity();
      if (after.kind === "live" && sameInstallPath(after.servingRoot, activeRoot)) {
        const health = await proxyIdentityAt(after.runtime.port,
          { hostname: after.runtime.hostname, expectedPid: after.runtime.pid }, orchestratedProbeOptions());
        runtimeHealthy = health?.version === (outcome?.phase === "installed" ? plan.targetVersion : plan.currentVersion);
        restarted = after.runtime.pid !== live?.runtime.pid;
      }
      } catch {
        return { exitCode: 12 as const, result: { ...uncertain().result, applied: targetVerified, error: outcome?.phase === "failed" && outcome.stateRestoreFailed === true ? "state-restore-failed" : "runtime-unverified" } };
      }
    }
    return classifyOrchestratedOutcome({ ...base, childExited: true, childExitCode: waited.code, outcome,
      previousVerified, targetVerified, runtimeHealthy, restarted });
  } catch {
    if (childEverStarted) return uncertain();
    return { exitCode: 10 as const, result: { ...uncertain().result, error: "plan-unavailable" } };
  } finally {
    if (channel && !childStarted) channel.dispose();
  }
}

export async function runOrchestratedUpdate(argv: string[]): Promise<number> {
  const parsed = parseOrchestratedUpdateArgs(argv);
  if (!parsed.ok) {
    console.log(JSON.stringify({ error: "usage" }));
    console.error("Usage: ocx update (--plan | --yes) --json [--tag latest|preview | --version <version> [--allow-downgrade]]");
    return 64;
  }
  const plan = await observeOrchestratedPlan(parsed);
  if (parsed.mode === "plan") {
    console.log(JSON.stringify(plan));
    return 0;
  }
  // stdout carries the one JSON result; a non-zero exit also names its reason on stderr.
  const finish = (exitCode: number, result: object) => {
    console.log(JSON.stringify(result));
    const line = orchestratedUpdateStderrLine(exitCode, result as { error?: unknown });
    if (line) console.error(line);
    return exitCode;
  };
  const admission = decideOrchestratedApply(plan, parsed, Date.now());
  if (admission.kind === "done") return finish(admission.exitCode, admission.result);
  if (plan.installer === "bun") {
    const result = await applyOrchestratedBun(plan, parsed, { home: getConfigDir(), identity: defaultDeps.identity,
      now: Date.now, spawn: (exe, args, options) => probeSpawn(exe, args, options) });
    return finish(result.exitCode, result.result);
  }
  return finish(10, { schema: "ocx.update.result/1", applied: false, fromVersion: plan.currentVersion,
    toVersion: null, installer: plan.installer, restarted: false, healthy: false, rolledBack: false, error: plan.reason ?? "plan-unavailable" });
}
