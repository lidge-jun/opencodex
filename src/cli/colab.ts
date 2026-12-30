/** `ocx colab`: setup, status, and the use by agents. Signing in and out are `ocx login` and `ocx logout`. */
import { readFileSync, statSync } from "node:fs";
import type { ColabRuntimeSpec } from "../colab/google-api";
import type { ColabClientSummary, ColabSettingsChange, ColabState } from "../colab/state";
import type { ColabStatus } from "../colab/status";
import type { ColabAccountDeps } from "./colab-accounts";
import { isAgentDriven } from "./agent-driven";
import { operatorRequest, PLAN_LABELS, viaProxy } from "./colab-proxy-requests";
import { CliUsageError, printData, runCliAction, RuntimeApiError, runtimeRequest, takeFlag } from "./runtime-api";

/** Runtimes of saved accounts that are not in use. The running proxy may predate the field. */
type FullStatus = Omit<ColabStatus, "savedAccountRuntimes"> & Partial<Pick<ColabStatus, "savedAccountRuntimes">>;
type ColabSettings = Pick<ColabState, "agentAccess" | "limits">;

const USAGE = `Usage:
  ocx colab [status] [--json]
  ocx colab setup [<client-json-path> | --remove] [--json]
  ocx colab accounts [--json]
  ocx colab use [<number> | <alias> | <part of the address>] [--json]
  ocx colab agents [on|off] [--json]
  ocx colab connect [<client>...] [--root <folder>]... [--json]
  ocx colab disconnect [<client>...] [--json]
  ocx colab stop [<runtime>] [--json]
  ocx colab mcp [--root <folder>]...`;

/** Needed only while neither an imported nor a built-in Google client exists. */
const SETUP_STEPS = [
  "Google Colab needs a Google client. Create it once, with the Google account whose Colab plan you want to use:",
  "  1. Open Google's Personal mode and create a new project: https://console.cloud.google.com/auth/overview/personal",
  "  2. Choose the application type \"Desktop app\", accept Google's terms and continue.",
  "  3. Choose \"Download JSON\" in the last window. Google shows the full secret only there.",
  "  4. Enable the Colab API in the same project: https://console.cloud.google.com/apis/library/colaboratory.googleapis.com",
  "  5. Import the file: ocx colab setup <client-json-path>",
  "  6. Sign in: ocx login google-colab",
  "  7. Set any limits you want in the dashboard, then allow agents with ocx colab agents on.",
  "If Google says that the app is only for its organization (org_internal), open Audience in the same project (https://console.cloud.google.com/auth/audience), set it to External and add the account as a test user. The sign-in then ends after 7 days. Or create the client in Personal mode as above, where it does not.",
  "The file holds a secret. Never paste it into a chat, not even with an AI assistant: the import needs only its path.",
];

function specLabel(spec: ColabRuntimeSpec): string {
  return `${spec.accelerator ? `${spec.variant} ${spec.accelerator}` : spec.variant}${spec.highMemory ? " (high memory)" : ""}`;
}

function clientLabel({ source, projectNumber }: ColabClientSummary): string {
  const label = { imported: "imported", built_in: "built in", none: "none" }[source];
  return projectNumber ? `${label} (project ${projectNumber})` : label;
}

function nextStep(status: Pick<ColabStatus, "problem" | "client" | "signIn">): string | undefined {
  if (status.problem) return undefined;
  if (status.client.source === "none") return "Next: ocx colab setup";
  return status.signIn.state === "signed_out" ? "Next: ocx login google-colab" : undefined;
}

function runtimeLabel({ id, variant, accelerator, highMemory, runningJobs }: ColabStatus["runtimes"][number]): string {
  return `${id} (${accelerator ?? variant}${highMemory ? ", high memory" : ""}, ${runningJobs === 0 ? "idle" : `${runningJobs} running job${runningJobs === 1 ? "" : "s"}`})`;
}

function statusLines(status: FullStatus): string[] {
  const { signIn, plan, runtimeSpecs, runtimes, savedAccountRuntimes = [], retiredRuntimes = [], problem } = status;
  const signedIn = { signed_in: "yes", signed_out: "no", sign_in_again: "expired, sign in again" }[signIn.state];
  const eligible = runtimeSpecs?.filter(spec => spec.eligible).map(specLabel) ?? [];
  const next = nextStep(status);
  return [
    `Google client: ${clientLabel(status.client)}`,
    `Signed in:     ${signedIn}${signIn.email ? ` (${signIn.email})` : ""}`,
    ...(plan ? [`Colab plan:    ${PLAN_LABELS[plan]}`] : []),
    ...(runtimeSpecs ? [`Hardware:      ${eligible.join(", ") || "none available to this account"}`] : []),
    ...(signIn.state !== "signed_out" && status.agentAccess === false ? ["Agents:        may not use Google Colab. Change it with: ocx colab agents on"] : []),
    ...(runtimes.length > 0 ? [`Runtimes:      ${runtimes.map(runtimeLabel).join(", ")}`] : []),
    ...savedAccountRuntimes.map(runtime => `Other account: ${runtimeLabel(runtime)} in ${runtime.account}`),
    ...retiredRuntimes.map(runtime => `Unconfirmed:   ${runtime.id} in ${runtime.account}`),
    ...(runtimes.length + savedAccountRuntimes.length + retiredRuntimes.length > 0 ? ["               Stop them with: ocx colab stop [<runtime>]"] : []),
    ...(status.localCleanupOnly ? ["Cleanup:       Google confirmed the stop. OpenCodex will retry removing the local record."]
      : status.cleanupIncomplete ? ["Warning:       A runtime may still use Colab units. Check Manage sessions in Colab with the account that started it."] : []),
    ...(problem ? [`Problem:       ${problem.message}`] : []),
    ...(problem?.enableUrl ? [`               ${problem.enableUrl}`] : []),
    ...(next ? [next] : []),
  ];
}

/** The content of a client file can end up in any argument, so no error repeats one. */
function rejectRest(args: string[]): void {
  if (args.length > 0) throw new CliUsageError("Unexpected arguments.", USAGE);
}

type StatusReply = FullStatus | { agentAccess: false | null };

async function localStatus(agent: boolean): Promise<StatusReply> {
  const { collectAgentColabStatus, collectColabStatus } = await import("../colab/status");
  const { readConfigDiagnostics } = await import("../config");
  const { emailMaskingEnabled } = await import("../lib/privacy");
  const options = { maskEmails: emailMaskingEnabled(readConfigDiagnostics({ passive: true }).config) };
  if (!agent) return collectColabStatus(options);
  try { return await collectAgentColabStatus(options); }
  catch (error) {
    const known = (await import("../colab/errors")).describeColabError(error);
    if (known) throw new RuntimeApiError(known.failure.message, known.httpStatus, null);
    throw error;
  }
}

/** A client file is under 1 KB; the import itself has the exact rules. */
function readClientFile(path: string): string {
  try {
    if (statSync(path).size <= 64 * 1024) return readFileSync(path, "utf8");
  } catch {
    // The reason is always one of: absent, a folder, or not readable by this user.
    throw new RuntimeApiError("Could not read the client file. Give the path of the file, not its content.", 404, null);
  }
  throw new RuntimeApiError("This file is too large to be a Google client file.", 400, null);
}

interface ClientChange {
  ok: true;
  changed: boolean;
  client: ColabClientSummary;
}

/** `text` is a client file to import and null forgets the stored client. Without it nothing changes. */
async function localClient(text?: string | null): Promise<ClientChange> {
  const state = await import("../colab/state");
  try {
    const changed = text === undefined ? false : text === null ? state.removeColabClient() : state.importColabClient(text);
    return { ok: true, changed, client: state.summarizeColabClient(state.readColabClient()) };
  } catch (error) {
    if (error instanceof state.ColabSettingsError) throw new RuntimeApiError(error.message, error.httpStatus, null);
    throw error;
  }
}

async function setup(args: string[], json: boolean, deps: ColabAccountDeps): Promise<void> {
  const remove = takeFlag(args, "--remove");
  const file = args[0]?.startsWith("-") ? undefined : args.shift();
  rejectRest(args);
  if (remove && file) throw new CliUsageError("Give a client file or --remove, not both.", USAGE);
  if (!remove && !file) {
    // Read here and not through the proxy, because `ocx login google-colab` runs in this process too.
    const { client } = await localClient();
    if (client.source === "none") return printData({ client, steps: SETUP_STEPS }, json, SETUP_STEPS);
    return printData({ client, steps: [] }, json, [`Google client: ${clientLabel(client)}. There is nothing to set up.`, "Sign in with: ocx login google-colab"]);
  }
  if ((deps.agentDriven ?? isAgentDriven)()) {
    throw new RuntimeApiError("Only the user can change the Google client (agent_consent_required). Run ocx colab setup in your own terminal.", 403, null);
  }
  const path = "/api/colab/client";
  const clientFile = remove ? null : readClientFile(file!);
  const method = remove ? "DELETE" : "PUT";
  const target = await operatorRequest(deps, method, path);
  const result = await viaProxy(target.deps, path, {
    method, headers: target.headers, redirect: "error",
    ...(clientFile === null ? {} : { body: JSON.stringify({ clientFile }) }),
  }, () => localClient(clientFile));
  if (remove) return printData(result, json, [result.changed ? "Imported Google client removed." : "No Google client was imported."]);
  printData(result, json, [`Google client ${result.changed ? "" : "already "}${clientLabel(result.client)}.`, "Next: ocx login google-colab"]);
}

/** Without a change it only reads. The stored client never leaves this function. */
async function localSettings(change?: ColabSettingsChange): Promise<ColabSettings> {
  const state = await import("../colab/state");
  try {
    const { agentAccess, limits } = change ? state.updateColabSettings(change) : state.readColabState();
    return { agentAccess, limits };
  } catch (error) {
    if (error instanceof state.ColabSettingsError) throw new RuntimeApiError(error.message, error.httpStatus, null);
    throw error;
  }
}

/** Without on or off: whether agents may use Colab, and which clients have the tools. */
async function agents(args: string[], json: boolean, deps: ColabAccountDeps): Promise<void> {
  const value = args.shift();
  rejectRest(args);
  if (value !== undefined && value !== "on" && value !== "off") throw new CliUsageError("agents takes on or off.", USAGE);
  if (value === undefined) {
    const { listColabClients } = await import("../colab/client-connect");
    const { clientLines } = await import("./colab-clients");
    const { agentAccess } = await localSettings();
    const clients = listColabClients();
    return printData({ agentAccess, clients }, json, [`Agents may use Google Colab: ${agentAccess ? "yes" : "no"}`, ...clientLines(clients)]);
  }
  if (value === "on" && (deps.agentDriven ?? isAgentDriven)()) {
    throw new RuntimeApiError("Only the user may enable Google Colab for agents (agent_consent_required). Run ocx colab agents on in your own terminal.", 403, null);
  }
  const change = { agentAccess: value === "on" };
  const path = "/api/colab/settings";
  const target = change.agentAccess ? await operatorRequest(deps, "PUT", path) : { deps, headers: undefined };
  const { agentAccess, limits } = await viaProxy(target.deps, path, {
    method: "PUT", body: JSON.stringify(change), headers: target.headers, redirect: "error",
  }, () => localSettings(change));
  printData({ ok: true, agentAccess, limits }, json, agentAccess
    ? ["Agents may use Google Colab.", "Give them the tools with: ocx colab connect"]
    : ["Agents can no longer use Google Colab.", "Stop running machines with: ocx colab stop"]);
}

/** User commands can also release a saved account's machines. Agent commands stay on the active account. */
async function stop(args: string[], json: boolean, deps: ColabAccountDeps): Promise<void> {
  const named = args.shift();
  rejectRest(args);
  const agent = (deps.agentDriven ?? isAgentDriven)();
  const prefix = agent ? "/api/colab/agent/runtimes/" : "/api/colab/runtimes/";
  const target = agent || named !== undefined ? { deps, headers: undefined } : await operatorRequest(deps, "GET", "/api/colab");
  const { runtimes = [], savedAccountRuntimes = [], retiredRuntimes = [] } = named === undefined
    ? await runtimeRequest<Partial<FullStatus>>("/api/colab", { method: "GET", headers: target.headers, redirect: "error" }, target.deps) : {};
  const ids = named === undefined ? (agent ? runtimes : [...runtimes, ...savedAccountRuntimes, ...retiredRuntimes]).map(runtime => runtime.id) : [named];
  const stopped: string[] = [];
  let cleanupIncomplete = false;
  let failure: unknown;
  for (const id of ids) {
    try {
      const path = prefix + encodeURIComponent(id);
      const stopTarget = agent ? { deps, headers: undefined } : await operatorRequest(deps, "DELETE", path);
      const result = await runtimeRequest<{ stopped?: boolean; cleanupIncomplete?: boolean }>(path, { method: "DELETE", headers: stopTarget.headers, redirect: "error" }, stopTarget.deps);
      if (result?.stopped !== true) throw new RuntimeApiError("The stop was not confirmed. Check ocx colab status before trying again.", 502, null);
      if (result.cleanupIncomplete === true) cleanupIncomplete = true;
      stopped.push(id);
    } catch (error) {
      failure ??= error;
    }
  }
  if (!failure || stopped.length > 0) {
    const lines = stopped.length ? stopped.map(id => `Stopped ${id}.`) : [agent ? "No OpenCodex runtime is running on the active Colab account." : "OpenCodex has no Google Colab runtime running."];
    if (cleanupIncomplete) lines.push("Google confirmed the stop. OpenCodex will retry removing the local record.");
    printData({ ok: !failure, stopped, ...(cleanupIncomplete ? { cleanupIncomplete: true } : {}) }, json, lines);
  }
  if (failure) throw failure;
}

/** The saved accounts, and the switch to another one. Only the user switches. */
async function accounts(sub: "accounts" | "use", args: string[], json: boolean, deps: ColabAccountDeps): Promise<void> {
  const wanted = sub === "use" ? args.shift() : undefined;
  // An option or an empty text is no account, and an unknown one must not be looked for in the addresses.
  if (wanted !== undefined && (wanted.trim() === "" || wanted.startsWith("-"))) throw new CliUsageError("use takes the number, the alias or a part of the address of one account.", USAGE);
  rejectRest(args);
  const { accountsCommand, useAccount } = await import("./colab-accounts");
  return sub === "accounts" ? accountsCommand(json, deps.agentDriven) : useAccount(wanted, json, deps, USAGE);
}

/** The management response is for a person. Select the agent's fields before either renderer sees it. */
function printAgentStatus(status: StatusReply, json: boolean): void {
  if (status.agentAccess !== true) {
    const off = status.agentAccess === false;
    return printData({ agentAccess: off ? false : null }, json, [off
      ? "Google Colab is off for agents. Only the user can enable it."
      : "Could not verify agent access to Google Colab."]);
  }
  // Without an active account the management list can contain orphaned machines and jobs from any account.
  const active = status.signIn.state === "signed_in";
  const visible: FullStatus = {
    agentAccess: true,
    client: { source: status.client.source, projectNumber: null },
    signIn: { state: status.signIn.state, email: null },
    limits: status.limits,
    plan: active ? status.plan : null,
    runtimeSpecs: active ? status.runtimeSpecs : null,
    runtimes: active ? status.runtimes : [],
    jobs: active ? status.jobs.map(({ jobId, kind, status, elapsedMs, phase, runtime }) => ({ jobId, kind, status, elapsedMs, phase, runtime, client: null })) : [],
    otherRuntimes: active ? status.otherRuntimes : null,
    problem: status.problem ? { code: status.problem.code, message: status.problem.message } : null,
  };
  printData(visible, json, statusLines(visible));
}

async function mcp(args: string[]): Promise<void> {
  const { takeRoots } = await import("./colab-clients");
  const roots = takeRoots(args, USAGE);
  rejectRest(args);
  const { serveColabMcp } = await import("../colab/mcp-server");
  await serveColabMcp({ roots });
}

export async function handleColabCommand(argv: string[], deps: ColabAccountDeps = {}): Promise<number> {
  return runCliAction(async () => {
    const args = [...argv];
    const json = takeFlag(args, "--json");
    const sub = args.shift() ?? "status";
    if (sub === "setup") return setup(args, json, deps);
    if (sub === "accounts" || sub === "use") return accounts(sub, args, json, deps);
    if (sub === "agents") return agents(args, json, deps);
    if (sub === "stop") return stop(args, json, deps);
    if (sub === "mcp") return mcp(args);
    if (sub === "connect" || sub === "disconnect") {
      if ((deps.agentDriven ?? isAgentDriven)()) {
        throw new RuntimeApiError("Only the user can change Colab client connections (agent_consent_required). Use the dashboard or your own terminal.", 403, null);
      }
      const { connectCommand, disconnectCommand } = await import("./colab-clients");
      return (sub === "connect" ? connectCommand : disconnectCommand)(args, json, USAGE);
    }
    if (sub !== "status") throw new CliUsageError("Unknown colab command.", USAGE);
    rejectRest(args);
    const agent = (deps.agentDriven ?? isAgentDriven)();
    const target = agent ? { deps, headers: undefined } : await operatorRequest(deps, "GET", "/api/colab");
    const status = await viaProxy<StatusReply>(target.deps, "/api/colab", { method: "GET", headers: target.headers, redirect: "error" }, () => localStatus(agent));
    if (agent) return printAgentStatus(status, json);
    if (!("signIn" in status)) throw new RuntimeApiError("Use the dashboard to inspect this proxy's Google Colab settings.", 403, null);
    printData(status, json, statusLines(status));
  });
}
