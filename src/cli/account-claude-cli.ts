/** `ocx account claude-cli`: the account pool of Claude Code (SDK) on the proxy host. */
import { MAX_LABEL_CHARS, VALID_CLAUDE_CLI_DELEGATION_MODES, VALID_CLAUDE_CLI_STRATEGIES } from "../adapters/claude-cli/account-profiles";
import {
  cell, checkedLabel, isRecord, joined, quotaText, records, runProviderAccounts, statusText, table,
  type JsonRecord, type ProviderCall,
} from "./account-local-provider";
import { isoTime } from "./account-table";
import { AccountOperationError } from "./account-usage";
import { CliUsageError, takeBooleanOption, takeOption, type RuntimeApiDeps } from "./runtime-api";

const TITLE = "Claude Code (SDK)";
const ACCOUNTS = "/api/claude-cli/accounts";
const USAGE = `Usage:
  ocx account claude-cli [list] [--json]
  ocx account claude-cli add [name] [--label <text>] [--json]
  ocx account claude-cli use <name|default> [--json]
  ocx account claude-cli label <name|default> <text|-> [--json]
  ocx account claude-cli remove <name> --yes [--json]
  ocx account claude-cli refresh-quota [name|default] [--json]
  ocx account claude-cli settings [--strategy <${[...VALID_CLAUDE_CLI_STRATEGIES].join("|")}>] [--delegation-mode <${[...VALID_CLAUDE_CLI_DELEGATION_MODES].join("|")}>] [--auto-quota-probe <on|off>] [--json]`;

const accountNames = (answer: JsonRecord): unknown[] => records(answer.accounts).map(row => row.name);

function settingsLines(answer: JsonRecord): string[] {
  const forced = answer.delegationEnvState === "restrict" || answer.delegationEnvState === "allow";
  return [
    `strategy: ${cell(answer.strategy)}`,
    `delegation: ${answer.delegationEffectiveOpen === false ? "local interactive turns only" : "open"}${forced ? " (set by OCX_CLAUDE_CLI_DELEGATION)" : ""}`,
    `automatic quota checks: ${answer.autoQuotaProbe === false ? "off" : "on"}`,
  ];
}

function listLines(answer: JsonRecord): string[] {
  const rows = records(answer.accounts);
  if (!Array.isArray(answer.accounts) || !rows.every(row => typeof row.name === "string")) {
    throw new AccountOperationError("The proxy returned an unexpected answer.");
  }
  return [
    `${TITLE}: selected ${cell(answer.selected)}`,
    ...table(["ACCOUNT", "LABEL", "EMAIL", "PLAN", "STATUS", "QUOTA"], rows.map(row => {
      const identity = isRecord(row.identity) ? row.identity : {};
      const cooldown = isoTime(row.cooldownUntil);
      return [
        cell(row.name), cell(row.label), cell(identity.email), cell(identity.subscriptionTier),
        joined([row.selected === true && "selected", statusText(row.status), cooldown !== "-" && `cooldown until ${cooldown}`]),
        quotaText(row.quota),
      ];
    })),
    ...settingsLines(answer),
  ];
}

const print = (call: ProviderCall, answer: JsonRecord, line: string): void => call.print(answer, [line]);

const ACTIONS: Record<string, (call: ProviderCall) => Promise<void>> = {
  list: async call => {
    call.done();
    const answer = await call.send("GET", ACCOUNTS);
    call.print(answer, listLines(answer));
  },
  add: async call => {
    const label = checkedLabel(takeOption(call.args, "--label"), MAX_LABEL_CHARS);
    const name = call.optionalName(false);
    call.done();
    const answer = await call.send("POST", ACCOUNTS, { action: "add", ...(name === undefined ? {} : { name }), ...(label === undefined ? {} : { label }) });
    if (!isRecord(answer.created) || typeof answer.created.name !== "string") throw new AccountOperationError("The proxy did not name the new account.");
    const created = cell(answer.created.name);
    call.print(answer, [
      `Added ${created} to ${TITLE}.`,
      ...(typeof answer.loginCommand === "string" ? [`Sign in on the proxy host with: ${answer.loginCommand}`] : []),
      `Then read its quota with: ocx account claude-cli refresh-quota ${created}`,
    ]);
  },
  use: async call => {
    const name = call.name(true);
    call.done();
    print(call, await call.send("POST", ACCOUNTS, { action: "select", name }), `Selected ${name} for ${TITLE}.`);
  },
  label: async call => {
    const name = call.name(true);
    const label = call.label(MAX_LABEL_CHARS);
    call.done();
    await call.pin();
    // The settings route stores a label for any valid name, so an unknown one is refused here.
    call.requireListed(TITLE, name, accountNames(await call.send("GET", ACCOUNTS)));
    print(call, await call.send("PUT", `${ACCOUNTS}/settings`, { profileLabels: { [name]: label } }),
      label === null ? `Cleared the label of ${name}.` : `Labeled ${name}: ${label}`);
  },
  remove: call => call.remove(TITLE, ACCOUNTS, accountNames, name => call.send("DELETE", `${ACCOUNTS}?name=${encodeURIComponent(name)}`)),
  "refresh-quota": async call => {
    const name = call.optionalName(true);
    call.done();
    const answer = await call.send("POST", `${ACCOUNTS}/refresh-quota`, name === undefined ? {} : { name });
    if (!Array.isArray(answer.probed)) throw new AccountOperationError("The proxy returned an unexpected answer.");
    call.print(answer, table(["ACCOUNT", "STATUS", "EMAIL", "PLAN", "QUOTA", "DETAIL"], records(answer.probed).map(row => {
      const identity = isRecord(row.identity) ? row.identity : {};
      return [cell(row.profileName), statusText(row.status), cell(identity.email), cell(identity.subscriptionTier), quotaText(row.quota), cell(row.detail)];
    })));
  },
  settings: async call => {
    const strategy = takeOption(call.args, "--strategy");
    const delegationMode = takeOption(call.args, "--delegation-mode");
    const autoQuotaProbe = takeBooleanOption(call.args, "--auto-quota-probe");
    call.done();
    const choice = (flag: string, value: string | undefined, allowed: ReadonlySet<string>): void => {
      if (value !== undefined && !allowed.has(value)) throw new CliUsageError(`${flag} must be one of: ${[...allowed].join(", ")}`);
    };
    choice("--strategy", strategy, VALID_CLAUDE_CLI_STRATEGIES);
    choice("--delegation-mode", delegationMode, VALID_CLAUDE_CLI_DELEGATION_MODES);
    const patch = {
      ...(strategy === undefined ? {} : { strategy }), ...(delegationMode === undefined ? {} : { delegationMode }),
      ...(autoQuotaProbe === undefined ? {} : { autoQuotaProbe }),
    };
    const answer = Object.keys(patch).length === 0 ? await call.send("GET", ACCOUNTS) : await call.send("PUT", `${ACCOUNTS}/settings`, patch);
    call.print(answer, settingsLines(answer));
  },
};

export const cmdClaudeCliAccounts = (args: string[], deps: RuntimeApiDeps): Promise<number> =>
  runProviderAccounts("claude-cli", USAGE, args, deps, ACTIONS);
