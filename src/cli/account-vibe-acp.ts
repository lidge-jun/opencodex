/** `ocx account vibe-acp`: the account pool of Mistral Vibe (ACP) on the proxy host. */
import { MAX_LABEL_LEN } from "../adapters/vibe-acp/profiles";
import { ACCOUNT_POOL_STRATEGIES, isAccountPoolStrategy } from "../providers/account-pool/selector";
import { validAcpProfileName } from "../adapters/acp-core/profiles";
import {
  cell, checkedLabel, isRecord, joined, NAME_RULE, records, runProviderAccounts, table, type JsonRecord, type ProviderCall,
} from "./account-local-provider";
import { isoTime } from "./account-table";
import { AccountOperationError } from "./account-usage";
import { CliUsageError, takeBooleanOption, takeOption, type RuntimeApiDeps } from "./runtime-api";

const TITLE = "Mistral Vibe (ACP)";
const ACCOUNTS = "/api/vibe-acp/accounts";
const SETTINGS = "/api/vibe-acp/settings";
const USAGE = `Usage:
  ocx account vibe-acp [list] [--json]
  ocx account vibe-acp add [--label <text>] [--json]
  ocx account vibe-acp use <name|default> [--json]
  ocx account vibe-acp label <name|default> <text|-> [--json]
  ocx account vibe-acp clear-cooldown <name|default> [--json]
  ocx account vibe-acp remove <name> --yes [--json]
  ocx account vibe-acp settings [--strategy <${ACCOUNT_POOL_STRATEGIES.join("|")}>] [--pinned-profile <name|default|->] [--restrict-to-local-interactive <on|off>] [--json]`;

const accountNames = (answer: JsonRecord): unknown[] => records(answer.accounts).map(row => row.name);
const change = (call: ProviderCall, action: string, fields: JsonRecord) => call.send("POST", ACCOUNTS, { action, ...fields });

function settingsLines(answer: JsonRecord): string[] {
  if (!isRecord(answer.settings) || !isRecord(answer.delegation)) throw new AccountOperationError("The proxy returned an unexpected answer.");
  const { settings, delegation } = answer;
  return [
    `strategy: ${cell(settings.poolStrategy)}`,
    `pinned account: ${cell(settings.pinnedProfile)}`,
    `delegation: ${delegation.restricted === true ? "local interactive turns only" : "open"}${delegation.source === "config" ? "" : " (set by OCX_VIBE_ACP_DELEGATION)"}`,
    `pool circuit: ${cell(answer.circuitState)}`,
  ];
}

const ACTIONS: Record<string, (call: ProviderCall) => Promise<void>> = {
  list: async call => {
    call.done();
    const answer = await call.send("GET", ACCOUNTS);
    const rows = records(answer.accounts);
    if (!Array.isArray(answer.accounts) || !rows.every(row => typeof row.name === "string")) {
      throw new AccountOperationError("The proxy returned an unexpected answer.");
    }
    call.print(answer, [
      `${TITLE}: selected ${cell(answer.selected)}`,
      ...table(["ACCOUNT", "LABEL", "STATUS", "CIRCUIT"], rows.map(row => {
        const cooldown = isoTime(row.cooldownUntil);
        return [cell(row.name), cell(row.label), joined([
          row.active === true && "selected", row.signedIn === false && "signed out", row.needsReauth === true && "sign-in needed",
          cooldown !== "-" && `cooldown until ${cooldown}`,
        ]), cell(row.circuitState)];
      })),
      ...rows.filter(row => typeof row.signInCommand === "string").map(row => `Sign in to ${cell(row.name)} on the proxy host with: ${row.signInCommand as string}`),
      ...settingsLines(answer),
    ]);
  },
  add: async call => {
    const label = checkedLabel(takeOption(call.args, "--label"), MAX_LABEL_LEN);
    call.done();
    const answer = await change(call, "add", label === undefined ? {} : { label });
    if (!isRecord(answer.created) || typeof answer.created.name !== "string") throw new AccountOperationError("The proxy did not name the new account.");
    const created = cell(answer.created.name);
    call.print(answer, [
      `Added ${created} to ${TITLE}.`,
      ...(typeof answer.created.signInCommand === "string" ? [`Sign in on the proxy host with: ${answer.created.signInCommand}`] : []),
      `Then select it with: ocx account vibe-acp use ${created}`,
    ]);
  },
  use: async call => {
    const name = call.name(true);
    call.done();
    call.print(await change(call, "use", { name }), [`Selected ${name} for ${TITLE}.`]);
  },
  label: async call => {
    const name = call.name(true);
    const label = call.label(MAX_LABEL_LEN);
    call.done();
    call.print(await change(call, "label", { name, label }), [label === null ? `Cleared the label of ${name}.` : `Labeled ${name}: ${label}`]);
  },
  "clear-cooldown": async call => {
    const name = call.name(true);
    call.done();
    const answer = await change(call, "clear-cooldown", { name });
    call.print(answer, [answer.cleared === true ? `Cleared the cooldown of ${name}.` : `${name} had no cooldown.`]);
  },
  remove: call => call.remove(TITLE, ACCOUNTS, accountNames, name => change(call, "remove", { name })),
  settings: async call => {
    const strategy = takeOption(call.args, "--strategy");
    const pinned = takeOption(call.args, "--pinned-profile");
    const restrict = takeBooleanOption(call.args, "--restrict-to-local-interactive");
    call.done();
    if (strategy !== undefined && !isAccountPoolStrategy(strategy)) {
      throw new CliUsageError(`--strategy must be one of: ${ACCOUNT_POOL_STRATEGIES.join(", ")}`);
    }
    if (pinned !== undefined && pinned !== "-" && pinned !== "default" && !validAcpProfileName(pinned)) {
      throw new CliUsageError(`--pinned-profile takes an account name, default, or - to clear it. ${NAME_RULE}`);
    }
    const patch = {
      ...(strategy === undefined ? {} : { poolStrategy: strategy }),
      ...(pinned === undefined ? {} : { pinnedProfile: pinned === "-" ? null : pinned }),
      ...(restrict === undefined ? {} : { restrictToLocalInteractive: restrict }),
    };
    const answer = Object.keys(patch).length === 0 ? await call.send("GET", SETTINGS) : await call.send("PUT", SETTINGS, patch);
    call.print(answer, settingsLines(answer));
  },
};

export const cmdVibeAcpAccounts = (args: string[], deps: RuntimeApiDeps): Promise<number> =>
  runProviderAccounts("vibe-acp", USAGE, args, deps, ACTIONS);
