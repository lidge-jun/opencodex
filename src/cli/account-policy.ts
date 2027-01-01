import { findLiveProxy } from "../server/proxy-liveness";
import { isAnthropicInstanceId } from "../providers/anthropic-instance-id";
import { MAIN_CODEX_ACCOUNT_ID } from "../codex/account-id";
import { isValidProviderName } from "../config/provider-name";
import { resolveCodexAccountTargetFromRows } from "./account-target";
import { AccountNotFoundError, runAccountAction } from "./account-usage";
import { runCatalogAction } from "./catalog-command-result";
import { serializeManagementJson } from "./json-input";
import { creditAllReceipt, creditReceipt, failoverThreshold, grantsSchema, parseDto, poolSchema, record,
  rosterSchema, threshold, thresholdReceipt, remainingQuotaReceipt } from "./account-policy-dto";
import { CliUsageError, printData, runtimeBaseUrl, runtimeRequest, summaryLines,
  takeFlag, takeOptionWithSyntax, type RuntimeApiDeps } from "./runtime-api";

type Subcommand = "pool" | "auto-switch" | "credits" | "quota-activation" | "anthropic-reset-grants" | "use-remaining";
const USAGE = "Usage: ocx account pool <provider> [--enabled on|off] [--threshold 0-100] [--strategy NAME] [--sticky 1-100] [--quota-window NAME] [--native-messages on|off] [--max-concurrent-per-account 1-100|clear] [--cache-affinity auto|session|turn|off] [--failover-threshold 0-20] [--json]\n"
  + "       ocx account auto-switch openai <status|on|off|inherit|threshold N> --account ID [--json]\n"
  + "       ocx account credits openai <ID on|off|--all on|off> [--json]\n"
  + "       ocx account use-remaining openai ID <on|off|status> [--json]\n"
  + "       ocx account quota-activation openai ID --window <fiveHour|weekly> <on|off> [--json]\n"
  + "       ocx account anthropic-reset-grants [ID] [--provider anthropic|anthropic2] [--json]";
const READ_ERRORS = { no_account: "No matching Anthropic OAuth account.", auth_failed: "Sign in to this Anthropic account again.",
  upstream_unavailable: "Anthropic did not return the reset-grant status.", ledger_unavailable: "The reset journal is unavailable.",
  ledger_busy: "The reset journal is busy. No grant was consumed." };
function usage(): never { throw new CliUsageError("Invalid account policy arguments.", USAGE); }
function onOff(value: string | undefined): boolean { if (value !== "on" && value !== "off") usage(); return value === "on"; }
function integer(value: string, min: number, max = 100): number {
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < min || Number(value) > max) usage();
  return Number(value);
}
function selector(value: string | undefined): string {
  if (!value || value.trim() !== value || value.length > 4096 || /[\x00-\x1f\x7f]/.test(value) || value.startsWith("-")) usage();
  return value;
}
function option(args: string[], name: string): string | undefined { return takeOptionWithSyntax(args, name)?.value; }
function done(args: string[]): void { if (args.length) usage(); }
async function request(path: string, deps: RuntimeApiDeps, body?: Record<string, unknown>): Promise<unknown> {
  return runtimeRequest(path, { redirect: "error", ...(body === undefined ? {} : {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: serializeManagementJson(body),
  }) }, deps);
}
async function roster(deps: RuntimeApiDeps) {
  return parseDto(rosterSchema, await request("/api/codex-auth/accounts", deps)).accounts;
}
async function target(deps: RuntimeApiDeps, requested: string) {
  const rows = await roster(deps);
  const selected = resolveCodexAccountTargetFromRows(rows, requested);
  if (!("id" in selected)) {
    if ("error" in selected && selected.kind === "not_found") throw new AccountNotFoundError("No Codex account has that id or alias.");
    throw new CliUsageError("Account selector is reserved, ambiguous or unavailable. Use a unique account ID.");
  }
  return { id: selected.id, rows };
}
function output(data: Record<string, unknown>, json: boolean, note?: string): number {
  printData(data, json, [...(note ? [note] : []), ...summaryLines(data)]);
  return 0;
}
function requireEqual(actual: unknown, expected: unknown): void { if (actual !== expected) throw new Error("Unverified account policy result"); }

async function useRemaining(args: string[], json: boolean, deps: RuntimeApiDeps): Promise<number> {
  if (args.shift() !== "openai") usage();
  const requested = selector(args.shift()), action = args.shift();
  if (!["on", "off", "status"].includes(action ?? "")) usage();
  done(args);
  const pinned = { ...deps, baseUrl: await runtimeBaseUrl(deps) };
  const { id } = await target(pinned, requested);
  const path = "/api/codex-auth/accounts/use-remaining";
  const result = parseDto(remainingQuotaReceipt, await request(
    action === "status" ? path + "?id=" + encodeURIComponent(id) : path,
    pinned, action === "status" ? undefined : { id, useRemainingQuota: action === "on" },
  ));
  requireEqual(result.id, id);
  if (action !== "status") requireEqual(result.useRemainingQuota, action === "on");
  if (result.useRemainingQuota) {
    requireEqual(result.autoSwitchThreshold, 0);
    if (id === MAIN_CODEX_ACCOUNT_ID) {
      // Use-remaining bypasses the local main-account lock explicitly; it does not raise thresholds.
      const lock = result.mainAccountHardLock;
      requireEqual(lock?.state === "blocked", false);
      requireEqual(lock?.windows?.every(window => window.state !== "blocked"
        && (window.state !== "unlocked" || window.unlockedBy !== undefined)) ?? true, true);
    }
  }
  return output(result, json, result.useRemainingQuota
    ? "Use remaining included quota: on. Paid-credit permission is unchanged."
    : "Use remaining included quota: off. Configured usage thresholds apply.");
}

async function pool(args: string[], json: boolean, deps: RuntimeApiDeps): Promise<number> {
  const provider = selector(args.shift()).toLowerCase();
  if (!isValidProviderName(provider)) usage();
  const patch: Record<string, unknown> = {};
  const enabled = option(args, "--enabled"), limit = option(args, "--threshold"), sticky = option(args, "--sticky");
  const strategy = option(args, "--strategy"), window = option(args, "--quota-window");
  const native = option(args, "--native-messages"), cap = option(args, "--max-concurrent-per-account");
  const affinity = option(args, "--cache-affinity"), failover = option(args, "--failover-threshold");
  if (native !== undefined) {
    if (!isAnthropicInstanceId(provider)) usage();
    patch.nativeMessages = onOff(native);
  }
  if (cap !== undefined) {
    if (provider !== "kiro") usage();
    patch.maxConcurrentPerAccount = cap === "clear" ? null : integer(cap, 1);
  }
  if (affinity !== undefined) {
    if (provider === "openai" || isAnthropicInstanceId(provider) || !["auto", "session", "turn", "off"].includes(affinity)) usage();
    patch.cacheAffinity = affinity;
  }
  if (failover !== undefined) {
    if (provider !== "openai") usage();
    patch.upstreamFailoverThreshold = integer(failover, 0, 20);
  }
  if (enabled !== undefined) patch.enabled = onOff(enabled);
  if (limit !== undefined) patch.autoSwitchThreshold = integer(limit, 0);
  if (sticky !== undefined) patch.stickyLimit = integer(sticky, 1);
  if (strategy !== undefined) {
    // reset-first is a Codex and generic-pool strategy; reset-near-weighted is Codex and Anthropic.
    const strategies = ["quota", "round-robin", "fill-first"];
    if (!isAnthropicInstanceId(provider)) strategies.push("reset-first");
    if (provider !== "openai" && !isAnthropicInstanceId(provider)) strategies.push("sticky-cache");
    if (provider === "openai" || isAnthropicInstanceId(provider)) strategies.push("reset-near-weighted");
    if (provider === "openai") strategies.push("preserve-long-quota");
    if (provider === "kiro") strategies.push("least-loaded");
    if (!strategies.includes(strategy)) usage();
    patch.strategy = strategy;
  }
  if (window !== undefined) {
    if (!isAnthropicInstanceId(provider) || !["five-hour", "weekly", "max-utilization"].includes(window)) usage();
    patch.quotaWindow = window;
  }
  done(args);
  const after = await applyPoolPolicy(provider, patch, deps);
  return output(after, json, !Object.keys(patch).length ? undefined : after.warning === "config_bookkeeping_failed"
    ? "Pool policy saved, but configuration bookkeeping failed. Re-read the pool policy to confirm the current state."
    : "Pool policy saved.");
}

async function applyPoolPolicy(provider: string, patch: Record<string, unknown>, deps: RuntimeApiDeps) {
  const pinned = { ...deps, baseUrl: await runtimeBaseUrl(deps) };
  const read = async () => parseDto(poolSchema, await request(`/api/pool/settings?provider=${encodeURIComponent(provider)}`, pinned));
  const before = await read();
  requireEqual(before.provider, provider);
  if (provider === "openai") requireEqual(before.kind, "codex");
  else if (isAnthropicInstanceId(provider)) requireEqual(before.kind, "anthropic");
  else if (before.kind !== "generic" && before.kind !== "api-key") throw new Error("Unverified account policy result");
  // N-1 clients parse supported as a closed enum, so failover uses numeric evidence.
  const supportsPatch = (dto: typeof before) => Object.keys(patch).every(key => key === "upstreamFailoverThreshold"
    ? dto.kind === "codex" && typeof dto.upstreamFailoverThreshold === "number"
    : (dto.supported as string[]).includes(key));
  if (!supportsPatch(before)
    || (before.kind === "api-key" && Object.keys(patch).some(key => key !== "strategy" && key !== "cacheAffinity"))
    || (before.kind === "codex" && patch.enabled !== undefined)
    || (patch.cacheAffinity !== undefined && before.kind !== "api-key") || (patch.maxConcurrentPerAccount !== undefined && before.kind !== "generic")
    || (before.kind === "api-key" && patch.strategy !== undefined && !["quota", "round-robin", "fill-first"].includes(String(patch.strategy)))) {
    throw new CliUsageError("The selected pool does not support a requested field.");
  }
  if (!Object.keys(patch).length) return before;
  function confirm(dto: typeof before) {
    requireEqual(dto.provider, provider); requireEqual(dto.kind, before.kind);
    requireEqual(supportsPatch(dto), true);
    for (const [key, value] of Object.entries(patch)) requireEqual(record(dto)[key], value);
  }
  const saved = parseDto(poolSchema, await request("/api/pool/settings", pinned, { provider, ...patch }));
  confirm(saved);
  const after = await read();
  confirm(after);
  if (saved.warning) after.warning = saved.warning;
  return after;
}

/** A Link Child can already read the Home's active Codex state. Never relay a pool edit. */
async function readCodexThresholds(deps: RuntimeApiDeps) {
  if (!deps.baseUrl) {
    const live = await (deps.findLiveProxy ?? findLiveProxy)();
    deps = { ...deps, findLiveProxy: async () => live };
    if (live?.role === "client") {
      const active = record(await request("/api/codex-auth/active", deps));
      return { autoSwitchThreshold: active.autoSwitchThreshold, upstreamFailoverThreshold: active.upstreamFailoverThreshold };
    }
  }
  return applyPoolPolicy("openai", {}, deps);
}

function genericThresholdOffReason(dto: Awaited<ReturnType<typeof applyPoolPolicy>>): string | null {
  if (dto.autoSwitchThreshold === 0) return "usage-based switching disabled";
  if (!dto.enabledEffective) return "proactive switching is off";
  if (dto.strategy !== "fill-first") return "requires the fill-first strategy";
  return null;
}

/** Keep the two task-specific command receipts while sharing the pool read, write and confirmation. */
export function cmdPoolThreshold(command: "failover" | "auto-switch", args: string[], deps: RuntimeApiDeps): Promise<number> {
  return runAccountAction(command, args, async () => {
    const rest = [...args], json = takeFlag(rest, "--json");
    const provider = rest.shift()?.toLowerCase();
    const action = rest.shift();
    const failover = command === "failover";
    const syntax = failover ? "Usage: ocx account failover openai [status|<0-20>] [--json]"
      : "Usage: ocx account auto-switch <provider> <status|on|off|threshold <0-100>> [--json]";
    if (!provider || !isValidProviderName(provider) || isAnthropicInstanceId(provider) || (failover && provider !== "openai") || (!failover && !action)) {
      throw new CliUsageError("Invalid provider or action.", syntax);
    }
    let value: number | undefined;
    if (!failover && action === "on") value = 80;
    else if (!failover && action === "off") value = 0;
    else if (action !== undefined && action !== "status") {
      const raw = failover ? action : action === "threshold" ? rest.shift() : undefined;
      const max = failover ? 20 : 100;
      if (!raw || !/^\d+$/.test(raw) || Number(raw) > max) {
        throw new CliUsageError(`Threshold must be an integer 0-${max}`, syntax);
      }
      value = Number(raw);
    }
    if (rest.length) throw new CliUsageError("Unexpected threshold arguments.", syntax);
    const key = failover ? "upstreamFailoverThreshold" : "autoSwitchThreshold";
    const patch = value === undefined ? {} : { [key]: value };
    if (provider === "openai") {
      const dto = value === undefined ? await readCodexThresholds(deps) : await applyPoolPolicy(provider, patch, deps);
      if (failover) {
        const n = parseDto(failoverThreshold, dto.upstreamFailoverThreshold);
        printData({ ok: true, provider, upstreamFailoverThreshold: n, enabled: n > 0 }, json, [n > 0
          ? `openai: new sessions fail over after ${n} consecutive transient failure${n === 1 ? "" : "s"}`
          : "openai: failover after transient failures is off"]);
      } else {
        if ("supported" in dto && !dto.supported.includes("autoSwitchThreshold")) {
          throw new CliUsageError("This pool does not support auto-switch.", syntax);
        }
        const n = parseDto(threshold, dto.autoSwitchThreshold);
        printData({ provider, autoSwitchThreshold: n, enabled: n > 0 }, json,
          [n > 0 ? `auto-switch: on (threshold ${n}%)` : "auto-switch: off"]);
      }
      return;
    }
    const dto = await applyPoolPolicy(provider, patch, deps);
    if (dto.kind === "api-key" || !dto.supported.includes("autoSwitchThreshold")) throw new CliUsageError("This pool does not support auto-switch.", syntax);
    const { autoSwitchThreshold: stored, inert = null } = dto;
    const enabled = inert === false && stored !== null && stored > 0;
    const offReason = genericThresholdOffReason(dto);
    const state = inert === null ? "unavailable" : inert ? "inactive" : offReason ? "off" : "configured";
    const why = inert === null ? "threshold support is unknown" : inert ? "not applied by this pool"
      : offReason ?? (stored === null ? "fill-first defaults to 80%" : "fill-first strategy");
    printData({ provider, autoSwitchThreshold: stored, enabled, poolEnabled: dto.enabled, inert }, json,
      [`auto-switch: ${state} (stored threshold ${stored === null ? "unset" : stored + "%"}; ${why})`]);
  }, runCatalogAction);
}

async function codex(sub: "auto-switch" | "credits" | "quota-activation", args: string[], json: boolean, deps: RuntimeApiDeps): Promise<number> {
  if (args.shift() !== "openai") usage();
  let requested: string | undefined, action: string | undefined, all = false, window: string | undefined;
  let value: number | null | undefined, enabled: boolean | undefined;
  if (sub === "auto-switch") {
    requested = selector(option(args, "--account")); action = args.shift();
    if (action === "threshold") value = integer(args.shift() ?? "", 0);
    else if (action === "on") value = 80;
    else if (action === "off") value = 0;
    else if (action === "inherit") value = null;
    else if (action !== "status") usage();
  } else if (sub === "credits") {
    all = takeFlag(args, "--all");
    if (!all) requested = selector(args.shift());
    enabled = onOff(args.shift());
  } else {
    window = option(args, "--window");
    if (window !== "fiveHour" && window !== "weekly") usage();
    requested = selector(args.shift()); enabled = onOff(args.shift());
  }
  done(args);
  const pinned = { ...deps, baseUrl: await runtimeBaseUrl(deps) };
  if (all) {
    const result = parseDto(creditAllReceipt, await request("/api/codex-auth/accounts/credits", pinned, { all: enabled }));
    requireEqual(result.all, enabled);
    if ((!enabled && result.ids.length !== 0) || (enabled && !result.ids.includes(MAIN_CODEX_ACCOUNT_ID))) throw new Error("Invalid credit scope");
    return output(result, json, enabled ? "Paid-credit use enabled for the returned current accounts." : "Paid-credit use disabled for all accounts.");
  }
  const { id, rows } = await target(pinned, requested!);
  if (sub === "auto-switch") {
    if (action === "status") {
      const selected = rows.find(row => row.id === id);
      const override = selected?.autoSwitchThresholdOverride;
      if (override === undefined) throw new Error("Missing account threshold evidence");
      const active = record(await request("/api/codex-auth/active", pinned));
      const effective = selected?.useRemainingQuota ? 0 : override ?? parseDto(threshold, active.autoSwitchThreshold);
      return output({ ok: true, id, autoSwitchThresholdOverride: override, autoSwitchThreshold: effective }, json);
    }
    const result = parseDto(thresholdReceipt, await request("/api/codex-auth/auto-switch", pinned, { id, threshold: value }));
    requireEqual(result.id, id); requireEqual(result.autoSwitchThresholdOverride, value);
    if (value !== null && !rows.find(row => row.id === id)?.useRemainingQuota) requireEqual(result.autoSwitchThreshold, value);
    return output(result, json, "Account threshold saved.");
  }
  if (sub === "credits") {
    const result = parseDto(creditReceipt, await request("/api/codex-auth/accounts/credits", pinned, { id, creditsAfterLimit: enabled }));
    requireEqual(result.id, id); requireEqual(result.creditsAfterLimit, enabled);
    return output(result, json, enabled ? "Paid-credit use enabled for this account." : "Paid-credit use disabled for this account.");
  }
  const reply = record(await request("/api/settings", pinned, { codexQuotaAutoRefresh: { id, window, enabled } }));
  requireEqual(reply.ok, true);
  const settings = record(reply.codexQuotaAutoRefresh);
  // Disabling the last window removes the settings entry, by the existing server contract.
  const setting = Object.hasOwn(settings, id) ? record(settings[id]) : { fiveHour: false, weekly: false };
  if (typeof setting.fiveHour !== "boolean" || typeof setting.weekly !== "boolean") throw new Error("Invalid window settings");
  requireEqual(setting[window!], enabled);
  const selected = (await roster(pinned)).find(row => row.id === id);
  if (!selected || selected.quota === undefined) throw new Error("Missing quota evidence after save");
  const available = selected.quotaAutoRefresh
    ? selected.quotaAutoRefresh[window === "fiveHour" ? "fiveHourAvailable" : "weeklyAvailable"]
    : window === "fiveHour" ? selected.quota?.shortWindowSeconds === 18000 && typeof selected.quota.shortResetAt === "number"
      : typeof selected.quota?.weeklyResetAt === "number";
  return output({ ok: true, id, window, enabled: setting[window!], available }, json, "Quota activation setting saved; scheduled refresh is separate.");
}

/** Pool policy and per-account overrides use the selected runtime. */
export async function handleAccountPolicyCommand(sub: Subcommand, args: string[], deps: RuntimeApiDeps = {}): Promise<number> {
  return runAccountAction(sub, args, async () => {
    const rest = [...args], json = takeFlag(rest, "--json");
    if (rest.includes("--json")) usage();
    if (sub === "pool") return pool(rest, json, deps);
    if (sub === "use-remaining") return useRemaining(rest, json, deps);
    if (sub !== "anthropic-reset-grants") return codex(sub, rest, json, deps);
    const selectedProvider = option(rest, "--provider");
    const provider = selectedProvider ?? "anthropic";
    if (!isAnthropicInstanceId(provider)) usage();
    const id = rest.length ? selector(rest.shift()) : undefined;
    done(rest);
    const pinned = { ...deps, baseUrl: await runtimeBaseUrl(deps) };
    // Omission preserves legacy A request syntax; explicit calls verify the echoed instance.
    const query = new URLSearchParams();
    if (id) query.set("accountId", id);
    if (selectedProvider !== undefined) query.set("provider", provider);
    const result = parseDto(grantsSchema, await request(`/api/anthropic/reset-grants${query.size ? `?${query}` : ""}`, pinned));
    if (selectedProvider !== undefined || result.provider !== undefined) requireEqual(result.provider, provider);
    if (id) requireEqual(result.accountId, id);
    return output(result, json, "Reset-grant status read; no grant was consumed.");
  }, action => runCatalogAction(action, READ_ERRORS));
}
