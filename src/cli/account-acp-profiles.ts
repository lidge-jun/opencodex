/** `ocx account codex-app-server` and `ocx account grok-acp`: separate CLI sign-ins kept as profiles on the proxy host. */
import {
  cell, checkedLabel, isRecord, joined, quotaText, records, runProviderAccounts, statusText, table,
  type JsonRecord, type ProviderCall,
} from "./account-local-provider";
import { AccountOperationError } from "./account-usage";
import { CliUsageError, takeOption, type RuntimeApiDeps } from "./runtime-api";

interface ProfileProvider {
  command: "codex-app-server" | "grok-acp";
  title: string;
  /** Whether the CLI's own sign-in is a selectable account named `default`. */
  hasDefault: boolean;
  /** Extra fields of `use`. */
  selection?: JsonRecord;
  /** Why `use` takes one name only. */
  oneNameRule?: string;
  list(answer: JsonRecord): string[];
  quota(answer: JsonRecord): string[];
}

const usage = (command: string, name: string): string => `Usage:
  ocx account ${command} [list] [--json]
  ocx account ${command} add <name> [--label <text>] [--json]
  ocx account ${command} use <${name}> [--json]
  ocx account ${command} label <${name}> <text|-> [--json]
  ocx account ${command} remove <name> --yes [--json]
  ocx account ${command} quota [${name}] [--json]`;

const profileNames = (answer: JsonRecord): unknown[] => records(answer.profiles).map(row => row.name);

function profileRows(answer: JsonRecord): JsonRecord[] {
  if (!Array.isArray(answer.profiles) || !records(answer.profiles).every(row => typeof row.name === "string")) {
    throw new AccountOperationError("The proxy returned an unexpected answer.");
  }
  return records(answer.profiles);
}

const SIGN_IN_TEXT: Readonly<Record<string, string>> = { siwc: "ChatGPT", api_key: "API key", none: "signed out" };

const CODEX: ProfileProvider = {
  command: "codex-app-server",
  title: "Codex (App Server)",
  hasDefault: false,
  selection: { selectionMode: "manual", triggeredBy: "user_selected" },
  oneNameRule: "Select one account. Codex (App Server) does not rotate or fail over between ChatGPT sign-ins.",
  list(answer) {
    const rows = profileRows(answer);
    return [
      `Codex (App Server): ${typeof answer.selected === "string" ? `selected ${cell(answer.selected)}` : "no account selected"}`,
      ...(rows.length === 0 ? ["No accounts yet. Add one with: ocx account codex-app-server add <name>"]
        : table(["ACCOUNT", "LABEL", "SIGN-IN", "EMAIL", "PLAN", "STATUS"], rows.map(row => [
          cell(row.name), cell(row.label), SIGN_IN_TEXT[String(row.authKind)] ?? "unknown", cell(row.email), cell(row.planType),
          row.name === answer.selected ? "selected" : "-",
        ]))),
      ...(answer.siwcRotationBlocked === true ? ["Accounts change only when you select one. There is no automatic rotation or failover."] : []),
      ...(answer.binaryAvailable === false ? ["The codex command was not found on the proxy host."] : []),
    ];
  },
  quota(answer) {
    const credits = isRecord(answer.credits) && answer.credits.unlimited === true ? "unlimited credits"
      : isRecord(answer.credits) && typeof answer.credits.balance === "number" ? `credit balance ${answer.credits.balance}` : "";
    const problem = answer.status === "ok" ? "" : cell(answer.failureCode);
    return [
      `${cell(answer.profile)}: ${statusText(answer.status)}${problem && problem !== "-" && problem !== answer.status ? ` (${problem})` : ""}`,
      `account: ${joined([typeof answer.email === "string" && cell(answer.email), typeof answer.planType === "string" && cell(answer.planType), SIGN_IN_TEXT[String(answer.authKind)]])}`,
      `quota: ${joined([quotaText(answer.quota) === "-" ? "" : quotaText(answer.quota), credits])}`,
    ];
  },
};

const GROK: ProfileProvider = {
  command: "grok-acp",
  title: "Grok Build (ACP)",
  hasDefault: true,
  list(answer) {
    const migration = isRecord(answer.cursorAcpMigration) ? answer.cursorAcpMigration : undefined;
    return [
      `Grok Build (ACP): selected ${cell(answer.selected)}`,
      ...table(["ACCOUNT", "LABEL", "STATUS"], profileRows(answer).map(row => [
        cell(row.name), cell(row.label),
        joined([row.name === answer.selected && "selected", row.signedIn === true && "signed in", row.signedIn === false && "signed out",
          row.name === "default" && "uses the grok sign-in of this machine"]),
      ])),
      ...(migration ? [`${cell(migration.legacyProviderId)} is deprecated. Move Grok Build rows to ${cell(migration.targetForUnifiedGrokBinary)} and Cursor sign-ins to ${cell(migration.targetForCursorOAuth)}.`] : []),
      ...(answer.binaryAvailable === false ? ["The grok command was not found on the proxy host."] : []),
    ];
  },
  quota(answer) {
    return [
      `${cell(answer.profile)}${typeof answer.label === "string" ? ` (${cell(answer.label)})` : ""}: ${statusText(answer.status)}`,
      `quota: ${quotaText(answer.quota)}`,
      ...(typeof answer.detail === "string" ? [cell(answer.detail)] : []),
    ];
  },
};

function actionsFor(provider: ProfileProvider): Record<string, (call: ProviderCall) => Promise<void>> {
  const accounts = `/api/${provider.command}/accounts`;
  const change = (call: ProviderCall, action: string, name: string, fields: JsonRecord = {}) =>
    call.send("POST", accounts, { action, name, ...fields });
  return {
    list: async call => {
      call.done();
      const answer = await call.send("GET", accounts);
      call.print(answer, provider.list(answer));
    },
    add: async call => {
      const label = checkedLabel(takeOption(call.args, "--label"));
      const name = call.name(false);
      call.done();
      const answer = await change(call, "add", name, label === undefined ? {} : { label });
      const created = isRecord(answer.created) ? answer.created : {};
      call.print(answer, [
        `Added ${name} to ${provider.title}.`,
        ...(typeof created.signInCommand === "string" ? [`Sign in on the proxy host with: ${created.signInCommand}`] : []),
        `Then select it with: ocx account ${provider.command} use ${name}`,
      ]);
    },
    use: async call => {
      const name = call.name(provider.hasDefault);
      if (provider.oneNameRule && call.operand() !== undefined) throw new CliUsageError(provider.oneNameRule);
      call.done();
      call.print(await change(call, "use", name, provider.selection), [`Selected ${name} for new ${provider.title} turns.`]);
    },
    label: async call => {
      const name = call.name(provider.hasDefault);
      const label = call.label();
      call.done();
      call.print(await change(call, "label", name, { label }), [label === null ? `Cleared the label of ${name}.` : `Labeled ${name}: ${label}`]);
    },
    remove: call => call.remove(provider.title, accounts, profileNames, name => change(call, "remove", name)),
    quota: async call => {
      const name = call.optionalName(provider.hasDefault);
      call.done();
      const answer = await call.send("GET", `/api/${provider.command}/quota${name === undefined ? "" : `?profile=${encodeURIComponent(name)}`}`);
      call.print(answer, provider.quota(answer));
    },
  };
}

export const cmdCodexAppServerAccounts = (args: string[], deps: RuntimeApiDeps): Promise<number> =>
  runProviderAccounts("codex-app-server", usage("codex-app-server", "name"), args, deps, actionsFor(CODEX));

export const cmdGrokAcpAccounts = (args: string[], deps: RuntimeApiDeps): Promise<number> =>
  runProviderAccounts("grok-acp", usage("grok-acp", "name|default"), args, deps, actionsFor(GROK));
