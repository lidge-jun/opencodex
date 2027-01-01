/**
 * Merge the retired `devin-cli` provider id and auth slot into `devin` at startup. Fail-closed:
 * creates an immutable copy-verify-link backup before writing `auth.json` and refuses collisions.
 */
import { copyFileSync, existsSync, linkSync, readFileSync, rmSync } from "node:fs";
import { getConfigPath, saveConfig } from "../config";
import { codexAccountNamespaceProviderCollisionError } from "../codex/account-namespace-match";
import { DEVIN_DEFAULT_API_SERVER } from "../oauth/devin/api-base";
import { carryProviderSpend } from "../server/provider-spend-limits";
import { carryApiKeyBudgetUsage, recordApiKeyBudgetMigrationIntent } from "../server/api-key-budgets/runtime";
import {
  getAuthStorePath,
  peekAuthStore,
  rekeyProviderCredentials,
  type ProviderCredentialRekeyOutcome,
} from "../oauth/store";
import { isRetiredDevinAcpIdentityUrl } from "./devin-cli-authmode-migration";
import { rewriteProviderReferences } from "./provider-id-rewrite";
import type { OcxConfig } from "../types";

const FROM_ID = "devin-cli";
const TO_ID = "devin";

// One snapshot suffix covers both files: the migration is not repeatable per file, and two suffixes would
// only say which file happened to snapshot first.
const BACKUP_SUFFIX = ".pre-devin-provider-merge-v1.bak";

/** Immutable pre-migration snapshot, published by copy-verify-link. */
function snapshotOnce(path: string): "absent" | "created" | "reused" {
  if (!existsSync(path)) return "absent";
  const backup = `${path}${BACKUP_SUFFIX}`;
  if (existsSync(backup)) return "reused";
  const source = readFileSync(path);
  const temp = `${backup}.${process.pid}.tmp`;
  try {
    copyFileSync(path, temp);
    if (!readFileSync(temp).equals(source)) {
      throw new Error(`failed to write a complete backup to ${temp}`);
    }
    linkSync(temp, backup);
    return "created";
  } catch (error) {
    // A concurrent process won the publish race with the same verified copy.
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return "reused";
    throw error;
  } finally {
    rmSync(temp, { force: true });
  }
}

function backupConfigBeforeDevinProviderMerge(configPath = getConfigPath()): "absent" | "created" | "reused" {
  return snapshotOnce(configPath);
}

function backupAuthBeforeDevinProviderMerge(authPath = getAuthStorePath()): "absent" | "created" | "reused" {
  return snapshotOnce(authPath);
}

interface DevinProviderMergeProjection {
  config: OcxConfig;
  changed: boolean;
  warnings: string[];
}

/** Move `providers["devin-cli"]` to `providers["devin"]` and re-point every cross-config reference. */
export function projectDevinProviderMerge(config: OcxConfig): DevinProviderMergeProjection {
  const source = config.providers?.[FROM_ID];
  if (!source) return { config, changed: false, warnings: [] };

  if (codexAccountNamespaceProviderCollisionError(config.codexAccountNamespaces, TO_ID)) {
    return {
      config,
      changed: false,
      warnings: [
        `provider "${FROM_ID}" needs to move to "${TO_ID}", but that destination is reserved `
        + "by a configured Codex account namespace. Nothing was changed. Rename the account "
        + "selector or move the provider manually, then restart.",
      ],
    };
  }
  if (config.providers[TO_ID]) {
    return {
      config,
      changed: false,
      warnings: [
        `provider "${FROM_ID}" is merged into "${TO_ID}", but "${TO_ID}" already exists. Both `
        + "were left untouched: merging two provider rows can merge two different accounts, "
        + "which is not a decision this migration can make. Move any devin-cli-only settings "
        + `onto "${TO_ID}" and delete the unused entry.`,
      ],
    };
  }

  const projected = structuredClone(config);
  const moved = projected.providers[FROM_ID]!;
  delete projected.providers[FROM_ID];
  moved.adapter = "devin";
  moved.authMode = "oauth";
  if (isRetiredDevinAcpIdentityUrl(moved.baseUrl)) {
    moved.baseUrl = DEVIN_DEFAULT_API_SERVER;
  }
  projected.providers[TO_ID] = moved;

  const { changed: rewritten, collisions } = rewriteProviderReferences(projected, FROM_ID, TO_ID);
  // The rewriter is not transactional, so the clone is already partly
  // rewritten here. Returning the ORIGINAL config discards it.
  if (collisions.length > 0) {
    return {
      config,
      changed: false,
      warnings: [
        `provider "${FROM_ID}" needs to move to "${TO_ID}", but ${collisions.join(", ")} `
        + "already hold values for the destination. Nothing was changed: choosing which value "
        + "survives is not a decision this migration can make. Resolve those entries and restart.",
      ],
    };
  }

  return {
    config: projected,
    changed: true,
    warnings: [
      `moved provider "${FROM_ID}" to "${TO_ID}": the two registry entries were merged and `
      + `"${FROM_ID}" is now a deprecated alias. ${rewritten} reference(s) were re-pointed.`,
    ],
  };
}

interface DevinProviderMergeStartupDeps {
  project: typeof projectDevinProviderMerge;
  /** config.json snapshot; runs only when the projection changed something. */
  backupConfig: () => void;
  /** auth.json snapshot; runs only when a `devin-cli` credential slot exists. */
  backupAuth: () => void;
  save: (config: OcxConfig) => void;
  /** Sync peek so the auth backup is not taken for a slot that is not there. */
  hasAuthSlot: (provider: string) => boolean;
  rekey: (from: string, to: string) => Promise<ProviderCredentialRekeyOutcome>;
}

const DEFAULT_DEPS: DevinProviderMergeStartupDeps = {
  project: projectDevinProviderMerge,
  backupConfig: () => { backupConfigBeforeDevinProviderMerge(); },
  backupAuth: () => { backupAuthBeforeDevinProviderMerge(); },
  save: saveConfig,
  hasAuthSlot: provider => peekAuthStore()[provider] !== undefined,
  rekey: rekeyProviderCredentials,
};

/**
 * Run the merge at startup, before `reconcileOAuthProviders` in the `startServer` chain. The config
 * half is synchronous and fail-closed like the Alibaba migration: the snapshot is taken strictly
 * before the save, and a backup failure throws rather than writing without a rollback point.
 */
export function runDevinProviderMergeStartupMigration(
  config: OcxConfig,
  deps: DevinProviderMergeStartupDeps = DEFAULT_DEPS,
): OcxConfig {
  const projection = deps.project(config);
  const hasSourceConfig = config.providers?.[FROM_ID] !== undefined;
  const hasSourceAuth = deps.hasAuthSlot(FROM_ID);
  const hasDestinationAuth = deps.hasAuthSlot(TO_ID);

  // A configured provider and its credentials are one account-bound unit. Do
  // not move either half if the config projection refused, or if the target
  // credential slot could belong to another account.
  if (hasSourceConfig && (!projection.changed || hasDestinationAuth)) {
    // Projection warnings still matter on a no-op: a config collision is the warning.
    for (const warning of projection.warnings) console.warn(`[devin-provider-merge] ${warning}`);
    if (projection.changed && hasDestinationAuth) {
      console.warn(
        `[devin-provider-merge] auth.json already has a "${TO_ID}" credential slot; `
        + `provider "${FROM_ID}" and both credential slots were left untouched. Remove the `
        + "unused destination credential manually, then restart.",
      );
    }
    return config;
  }

  for (const warning of projection.warnings) console.warn(`[devin-provider-merge] ${warning}`);

  let result = config;
  if (projection.changed) {
    // Snapshot both account-bound files before changing either one.
    if (hasSourceAuth) deps.backupAuth();
    deps.backupConfig();
    recordApiKeyBudgetMigrationIntent(config, projection.config);
    deps.save(projection.config);
    carryApiKeyBudgetUsage(config, projection.config);
    carryProviderSpend(config.providerSpendLimits, projection.config.providerSpendLimits);
    result = projection.config;
  }

  // With no legacy config row, a `devin-cli` credential slot is orphaned and
  // can still be rekeyed under the helper's refuse-on-occupied rule. A refused
  // config migration returned above so its account-bound slot stays put.
  if (!hasSourceAuth) return result;
  if (!projection.changed) deps.backupAuth();
  void deps.rekey(FROM_ID, TO_ID).then(outcome => {
    if (outcome === "conflict") {
      console.warn(
        `[devin-provider-merge] auth.json already has a "${TO_ID}" credential slot; the `
        + `"${FROM_ID}" slot was left in place. Merging two credential sets is not a decision `
        + "this migration can make — remove the unused slot manually.",
      );
    }
  }).catch((error: unknown) => {
    console.warn(
      `[devin-provider-merge] credential rekey failed and will retry on the next start: `
      + `${error instanceof Error ? error.message : String(error)}`,
    );
  });
  return result;
}
