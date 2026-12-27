/**
 * Persisted settings and D7 delegation resolution for Mistral Vibe (ACP).
 *
 * D7 Default-Open Delegation + Opt-Out:
 * - `OCX_VIBE_ACP_DELEGATION=0` forces local-interactive-only restriction (overrides config).
 * - `OCX_VIBE_ACP_DELEGATION=1` forces delegation open (overrides config).
 * - Unset (or any other value) defers to persisted `restrictToLocalInteractive` (default `false`,
 *   i.e., open across local, subagents, combos, Hub, and Child).
 *
 * Pool settings default to `sticky-cache` (matching the unified multi-account pool contract).
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withConfigMutationLockSync } from "../../config/mutation-lock";
import { getConfigDir } from "../../config/paths";
import { DEFAULT_ACCOUNT_POOL_STRATEGY, isAccountPoolStrategy, type AccountPoolStrategy } from "../../providers/account-pool/selector";
import { VIBE_ACP_DELEGATION } from "../agy-acp/delegation";
import { validAcpProfileName } from "../acp-core/profiles";

export const VIBE_ACP_DELEGATION_ENV = "OCX_VIBE_ACP_DELEGATION";
export const VIBE_ACP_SETTINGS_FILE = "vibe-acp-settings.json";

export interface VibeAcpSettings {
  restrictToLocalInteractive: boolean;
  poolStrategy: AccountPoolStrategy;
  pinnedProfile?: string;
}

export const DEFAULT_VIBE_ACP_SETTINGS: Readonly<VibeAcpSettings> = {
  restrictToLocalInteractive: false,
  poolStrategy: DEFAULT_ACCOUNT_POOL_STRATEGY,
};

export function isValidVibePinnedProfile(value: unknown): value is string {
  return typeof value === "string" && (value === "default" || validAcpProfileName(value));
}

export function readVibeAcpSettings(configDir = getConfigDir(), mode: "display" | "mutation" = "display"): VibeAcpSettings {
  try {
    const raw = readFileSync(join(configDir, VIBE_ACP_SETTINGS_FILE), "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Invalid Vibe settings.");
    }
    const restrictToLocalInteractive = parsed.restrictToLocalInteractive === true;
    const poolStrategy = isAccountPoolStrategy(parsed.poolStrategy) ? parsed.poolStrategy : DEFAULT_ACCOUNT_POOL_STRATEGY;
    const pinnedProfile = isValidVibePinnedProfile(parsed.pinnedProfile) ? parsed.pinnedProfile : undefined;
    return {
      restrictToLocalInteractive,
      poolStrategy,
      ...(pinnedProfile ? { pinnedProfile } : {}),
    };
  } catch (error) {
    if (mode === "mutation" && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return { ...DEFAULT_VIBE_ACP_SETTINGS };
  }
}

export function writeVibeAcpSettings(
  patch: Partial<{
    restrictToLocalInteractive: boolean;
    poolStrategy: AccountPoolStrategy;
    pinnedProfile: string | null;
  }>,
  configDir = getConfigDir(),
): VibeAcpSettings {
  return withConfigMutationLockSync(() => {
    const current = readVibeAcpSettings(configDir, "mutation");
    const next: VibeAcpSettings = {
      restrictToLocalInteractive: typeof patch.restrictToLocalInteractive === "boolean"
        ? patch.restrictToLocalInteractive
        : current.restrictToLocalInteractive,
      poolStrategy: isAccountPoolStrategy(patch.poolStrategy) ? patch.poolStrategy : current.poolStrategy,
      ...(patch.pinnedProfile === null
        ? {}
        : patch.pinnedProfile !== undefined
          ? (isValidVibePinnedProfile(patch.pinnedProfile) ? { pinnedProfile: patch.pinnedProfile } : {})
          : (current.pinnedProfile ? { pinnedProfile: current.pinnedProfile } : {})),
    };
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    const file = join(configDir, VIBE_ACP_SETTINGS_FILE);
    const temp = `${file}.${randomUUID()}`;
    try {
      writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, flag: "wx" });
      renameSync(temp, file);
    } finally {
      rmSync(temp, { force: true });
    }
    return next;
  }, configDir);
}

export interface VibeDelegationResolution {
  restricted: boolean;
  source: "env-restrict" | "env-allow" | "config";
  envValue?: string;
}

/**
 * Resolve effective D7 delegation restriction:
 * - `OCX_VIBE_ACP_DELEGATION=0` -> restricted (`true`)
 * - `OCX_VIBE_ACP_DELEGATION=1` -> allowed (`false`)
 * - unset / other -> defers to `options.restrictToLocalInteractive`, else persisted settings (`false` by default)
 */
export function resolveVibeAcpDelegation(options: {
  env?: NodeJS.ProcessEnv;
  configDir?: string;
  restrictToLocalInteractive?: boolean;
} = {}): VibeDelegationResolution {
  const env = options.env ?? process.env;
  const raw = env[VIBE_ACP_DELEGATION_ENV];
  if (raw === "0") {
    return { restricted: true, source: "env-restrict", envValue: "0" };
  }
  if (raw === "1" && (options.env !== undefined || VIBE_ACP_DELEGATION === true)) {
    return { restricted: false, source: "env-allow", envValue: "1" };
  }
  const restricted = options.restrictToLocalInteractive !== undefined
    ? options.restrictToLocalInteractive
    : readVibeAcpSettings(options.configDir).restrictToLocalInteractive;
  return {
    restricted,
    source: "config",
  };
}
