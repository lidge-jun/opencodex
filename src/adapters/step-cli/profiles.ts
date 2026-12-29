import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  clearCodingAgentBinaryCache,
  resolveProfileByBaseUrl,
  whichFromPath,
  type CodingAgentProviderProfile,
  type WhichFn,
} from "../coding-agent/profile";

/**
 * Official StepCode CLI (阶跃星辰) as a transport for a Step Plan subscription. The registry therefore
 * selects the profile by provider id, not by URL, and fails closed on any destination the CLI does
 * not own.
 */
export interface StepCliProfile extends CodingAgentProviderProfile {
  family: "step";
}

export const STEP_CLI_PROFILE: StepCliProfile = {
  providerId: "step-cli",
  family: "step",
  region: "global",
  label: "StepCode CLI (subscription)",
  /**
   * The destination the subscription's traffic actually reaches. OpenCodex never sends this host:
   * the CLI performs every request, so the value exists to fail closed when a row is repointed at
   * something this adapter cannot speak to.
   */
  canonicalBaseUrl: "https://api.stepfun.com/step_plan",
  /**
   * StepCode installs itself to `~/.stepcode/bin/step` rather than onto PATH, so the PATH scan is
   * only the first attempt — see {@link findStepCliBinary}.
   */
  binaryCandidates: ["step"],
  /**
   * Deliberately absent: the CLI owns its sign-in (`step login`), so this provider neither requires
   * nor injects a credential and has no secret to redact. Mirrors the `claude-cli` row.
   */
  installHint: "install the StepCode CLI, then sign in once with `step login`",
  documentationUrl: "https://platform.stepfun.com/docs/zh/step-plan/quick-start",
};

export const STEP_CLI_PROFILES: readonly StepCliProfile[] = [STEP_CLI_PROFILE];

export function resolveStepCliProfile(baseUrl: string | undefined): StepCliProfile | undefined {
  return resolveProfileByBaseUrl(STEP_CLI_PROFILES, baseUrl) as StepCliProfile | undefined;
}

export const clearStepCliBinaryCache = clearCodingAgentBinaryCache;

/** Locate the StepCode executable before any request is dispatched. */
export function findStepCliBinary(
  candidate: string,
  pathLookup: WhichFn = whichFromPath,
  userHome = homedir(),
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const onPath = pathLookup(candidate);
  if (onPath) return resolve(onPath);
  if (candidate !== "step") return undefined;
  const installed = join(userHome, ".stepcode", "bin", platform === "win32" ? "step.exe" : "step");
  return existsSync(installed) ? installed : undefined;
}

/** Flags that make one headless turn independent of the operator's StepCode setup. */
export const STEP_CLI_ISOLATION_ARGS: readonly string[] = Object.freeze([
  "--no-tools",
  "--no-extensions",
  "--no-skills",
  "--no-prompt-templates",
  "--no-themes",
  "--no-context-files",
  "--no-session",
  "--no-update-check",
]);

/** Spawn arguments for one `step` process. Isolated by construction, not by post-hoc filtering. */
export function buildStepCliArgs(model: string | undefined, thinkingLevel: string | undefined): string[] {
  const args = ["--sdk-stdio", ...STEP_CLI_ISOLATION_ARGS];
  if (model) args.push("--model", model);
  if (thinkingLevel) args.push("--thinking", thinkingLevel);
  return args;
}

/**
 * Per-turn working directory for the state this proxy owns. The CLI's own config directory — and with
 * it `auth.json` — is deliberately left where StepCode put it: copying a credential into
 * `~/.opencodex` to satisfy a convenience would put a second copy of a live subscription token on
 * disk and hand this adapter a secret to redact, which is the exact posture the `claude-cli` row
 * refuses (§三十一).
 */
export function stepCliStateRoot(openCodexHome: string): string {
  return join(openCodexHome, "step-cli");
}

/** Directory holding proxied session files. */
export function stepCliSessionDir(openCodexHome: string): string {
  return join(stepCliStateRoot(openCodexHome), "sessions");
}

/** Default state root when the proxy has not published one. */
export function defaultStepCliStateRoot(): string {
  return join(tmpdir(), "opencodex-step-cli");
}
