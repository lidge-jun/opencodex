/**
 * Qwen Cloud Token Plan quota, read through the official `qwencloud` CLI.
 *
 * The plan's `sk-sp-` API key cannot read remaining quota: Qwen Cloud serves it only to a signed-in
 * account, and the CLI holds that sign-in (OAuth device flow, started from the dashboard or with
 * `qwencloud auth login`). OpenCodex
 * never reads the CLI's stored credentials and never calls its gateway itself; it runs one fixed,
 * read-only command and parses the documented `--format json` output.
 *
 * The figures belong to the account the CLI is signed in to, which OpenCodex cannot match against
 * the configured API key. So they are display-only and reported per provider, never per key, and
 * never used for routing.
 */
import { QWEN_CLOUD_TOKEN_PLAN_BASE_URL } from "../base-url-choices";
import { markDisplayOnlyQuota, type ProviderQuota } from "../quota-types";
import { normalizePercent, normalizeResetAt, asRecord } from "../quota-wire";
import type { OcxProviderConfig } from "../../types";
import {
  AUTHORITATIVE_EMPTY_QUOTA,
  report,
  TERMINAL_QUOTA_FAILURE,
  type ProviderQuotaProbeResult,
} from "./report-cache";
import { parseQwenCliJson, qwenAccountEpoch, resolveQwenCli, runQwenCli, type QwenCli, type QwenCliResult } from "./qwen-cli";

const STATUS_ARGS = ["subscription", "tokenplan", "status", "--edition", "individual", "--format", "json"];
/**
 * The CLI starts a runtime and makes several gateway calls, so it gets more room than an HTTP probe,
 * but the quota report waits for it: this stays well under the dashboard's 20-second fetch deadline.
 */
const CLI_TIMEOUT_MS = 12_000;
export const QWEN_CLI_QUOTA_SOURCE = "qwen-cloud:cli-token-plan";
/** The CLI's documented exit code for a missing or expired sign-in. */
const CLI_AUTH_EXIT_CODE = 2;

export type QwenStatusRunner = (cli: QwenCli) => Promise<QwenCliResult | null>;

const running = new Map<string, ReturnType<QwenStatusRunner>>();

/** Forced refreshes skip the report cache, so concurrent ones share the run already in progress. */
export function shareQwenCliRuns(run: QwenStatusRunner): QwenStatusRunner {
  return cli => {
    const epoch = qwenAccountEpoch();
    const key = `${epoch}\0${cli.argv.join("\0")}`;
    const pending = running.get(key);
    if (pending) return pending;
    let next!: Promise<QwenCliResult | null>;
    next = run(cli).then(result => qwenAccountEpoch() === epoch ? result : null).finally(() => {
      if (running.get(key) === next) running.delete(key);
    });
    running.set(key, next);
    return next;
  };
}

const runStatus = shareQwenCliRuns(cli => runQwenCli(cli, STATUS_ARGS, CLI_TIMEOUT_MS));

/**
 * Personal edition windows from `subscription tokenplan status`. Absolute Credits are omitted by
 * the CLI for this edition, so only the used percentage and reset time are read.
 */
export function parseQwenTokenPlanStatus(body: Record<string, unknown> | null): ProviderQuota | null | "not_subscribed" {
  const individual = asRecord(body?.individual);
  if (!individual) return null;
  if (individual.status === "not_subscribed") return "not_subscribed";
  if (individual.status !== "active") return null;
  const quota: ProviderQuota = { updatedAt: Date.now() };
  const tiers = Array.isArray(individual.tiers) ? individual.tiers.map(asRecord) : [];
  for (const window of ["weekly", "monthly"] as const) {
    const tier = tiers.find(row => row?.windowType === window);
    const credits = asRecord(individual[`${window}Credits`]);
    const percent = normalizePercent(tier?.usedPct ?? credits?.usedPct);
    if (percent === undefined) continue;
    const resetAt = normalizeResetAt(tier?.resetAt ?? credits?.resetTime);
    quota[`${window}Percent`] = percent;
    if (resetAt !== undefined) quota[`${window}ResetAt`] = resetAt;
  }
  return quota.weeklyPercent === undefined && quota.monthlyPercent === undefined ? null : quota;
}

export async function fetchQwenTokenPlanQuota(
  provider: string,
  cli: QwenCli,
  run: QwenStatusRunner = runStatus,
): Promise<ProviderQuotaProbeResult> {
  const result = await run(cli);
  if (!result) return null;
  // Signed out: drop the previous reading instead of showing it as current.
  if (result.exitCode === CLI_AUTH_EXIT_CODE) return TERMINAL_QUOTA_FAILURE;
  if (result.exitCode !== 0) return null;
  const quota = parseQwenTokenPlanStatus(parseQwenCliJson(result.stdout));
  if (quota === "not_subscribed") return AUTHORITATIVE_EMPTY_QUOTA;
  if (!quota) return null;
  return report(provider, QWEN_CLI_QUOTA_SOURCE, markDisplayOnlyQuota(quota));
}

/**
 * A key provider pointed at Qwen Cloud's own Token Plan endpoint: its quota is an account figure
 * the key cannot read. Pay-as-you-go, custom and lookalike destinations do not qualify.
 */
export function isQwenTokenPlanProvider(config: OcxProviderConfig): boolean {
  return (config.authMode ?? "key") === "key"
    && config.baseUrl?.replace(/\/+$/, "") === QWEN_CLOUD_TOKEN_PLAN_BASE_URL;
}

/** The CLI reader applies only to such a provider, enabled, on a machine that has the CLI. */
export function qwenTokenPlanQuotaCli(config: OcxProviderConfig): QwenCli | undefined {
  return config.disabled !== true && isQwenTokenPlanProvider(config) ? resolveQwenCli() : undefined;
}
