/**
 * `ocx client`: every client the dashboard's Connect page can reach, under one grammar.
 *
 * Reads and requests come from the contract the dashboard uses (src/integrations/client-contract.ts). Writes go
 * through the handlers of the older spellings, so Home and Child decisions, plan binding and refusals have one
 * implementation. This file adds only what none of them had: one list, one switch, recovery and a check.
 */
import {
  canDisconnectClient, clientFamily, clientProfilesRequest, cursorClientState, cursorRequest, fileClientState, fileClientsRequest, fileClientRequest,
  fileRecoverRequest, asideSyncRequest, gatewayClientState, gatewayClientsRequest, nativeClientsRequest,
  type ClientFamily, type ClientRequest, type FileClientTarget, type GatewayClientId, type GatewaySafetyState,
} from "../integrations/client-contract";
import { isUnifiedIntegrationState, type IntegrationSafetyState, type UnifiedIntegrationState } from "../integrations/unified-state";
import { redactUserPath } from "../lib/redact";
import { integrationFlag, integrationOption, sendClientRequest, validateClientProfile } from "./integration-input";
import type { RouteToDeps } from "./route-to";
import {
  CliUsageError, RuntimeApiError, printData, rejectArgs, runCliAction, summaryLines, terminalSafeText, type RuntimeApiDeps,
} from "./runtime-api";

export const CLIENT_COMMAND_USAGE = `Usage:
  ocx client [list] [--json]
  ocx client status [<client>] [--profile <id>] [--json]
  ocx client on <client> [--profile <id>] [--overwrite-conflict] [--preview | --plan-fingerprint <token>] [--json]
  ocx client off <client> [--profile <id>] [--preview | --plan-fingerprint <token>] [--json]
  ocx client doctor [<client>] [--profile <id>] [--retry] [--json]
  ocx client recover <client> [--profile <id>] [--json]
  ocx client profiles <aside|hermes> [--json]
  ocx client history [<client>] [--profile <id>] [--json]
  ocx client history remove --op <opId> --yes [--client aside [--profile <id>] | --client hermes --profile <name>] [--json]
  ocx client restore --op <opId> [--client <aside|hermes> --profile <id>] [--confirm-drift] [--preview | --plan-fingerprint <token>] [--json]
  ocx client preview <client> --operation <apply|overwrite|disable> [--profile <id>] [--json]
  ocx client sync aside [--json]
  ocx client mcp <list|show|add|on|off|remove> [options] [--json]
  ocx client skill <list|show|add|on|off|remove> [options] [--json]
  ocx client prompt <list|show|add|on|off|remove> [options] [--json]
  ocx client import <link> [--dry-run] [--discard-draft] [--json]
  ocx client share <item> [--kind <mcp|skill|prompt>] [--json]
  on and off add or remove only what OpenCodex wrote; everything else in the client's files stays.
  on also accepts --model-names (Hermes, Command Code), --reasoning-default and --clear-reasoning-defaults (Droid), --model (Antigravity).
  --profile is an Aside account ID or a Hermes profile name. A preview or a bound change of Aside needs it.
  Exit codes: 0 done or nothing to fix, 1 needs attention or failed, 2 usage, 4 not found, 5 refused.`;

/** Verbs that `ocx integration client` gained with this command. Its older verbs keep their own output. */
const NEW_VERBS: ReadonlySet<string> = new Set(["on", "off", "recover", "profiles", "doctor", "mcp", "skill", "prompt", "import", "share"]);
export const isClientCommandVerb = (verb: string | undefined): boolean => verb !== undefined && NEW_VERBS.has(verb);

const READ = { readTimeoutMs: 10_000 };

interface ClientRow {
  clientId: string;
  family: ClientFamily;
  unifiedState: UnifiedIntegrationState;
  installed: boolean;
  /** What the switch asks for, where that is stored apart from the client's files. */
  desiredEnabled: boolean | null;
  configPath: string | null;
}
/** Facts `doctor` needs beyond the listed row. */
interface ObservedRow extends ClientRow {
  profile?: string | number;
  reason?: string;
  error?: string;
  supersededBy?: string;
  /** The client's settings are there and could not be judged, whether or not its app was detected. */
  unreadable?: boolean;
  /** Aside itself only: an interrupted change belongs to none of its listed profiles. */
  unlistedPending?: boolean;
  /** Switching it off works although its state blocks switching it on. */
  canDisconnect?: boolean;
  /** The conflict is an ordinary choice of a user who never connected this client. */
  ownChoice?: boolean;
}
interface UnreadSource {
  source: ClientFamily | "aside-profiles" | "hermes-profiles";
  status: number | null;
  message: string;
}

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => value !== null && typeof value === "object" && !Array.isArray(value);
const textOf = (value: unknown): string | undefined => typeof value === "string" && value !== "" ? value : undefined;

function rowsOf(value: unknown, key: "clients" | "profiles"): Json[] {
  const rows = isRecord(value) ? value[key] : undefined;
  if (!Array.isArray(rows) || !rows.every(isRecord)) throw new Error("The running proxy sent an unexpected client list. Upgrade it and retry.");
  return rows;
}

function rowOf(family: ClientFamily, row: Json, clientId: unknown, unifiedState: UnifiedIntegrationState, installed: unknown): ObservedRow {
  if (typeof clientId !== "string" || !isUnifiedIntegrationState(unifiedState) || typeof installed !== "boolean") {
    throw new Error("The running proxy sent an unexpected client status. Upgrade it and retry.");
  }
  const desired = row.desiredEnabled ?? row.enabled;
  const profile = typeof row.profileId === "number" ? row.profileId : textOf(row.hermesProfile);
  return {
    clientId, family, unifiedState, installed,
    desiredEnabled: typeof desired === "boolean" ? desired : null,
    configPath: textOf(row.configPath) ?? null,
    ...(profile === undefined ? {} : { profile }),
    ...(textOf(row.reason) ? { reason: textOf(row.reason) } : {}),
    ...(textOf(row.error) ? { error: textOf(row.error) } : {}),
    ...(textOf(row.supersededBy) ? { supersededBy: textOf(row.supersededBy) } : {}),
  };
}

const SAFETY_STATES: ReadonlySet<unknown> = new Set<IntegrationSafetyState>(["absent", "current", "stale", "conflict", "unsafe"]);
const GATEWAY_STATES: ReadonlySet<unknown> = new Set<GatewaySafetyState>(["connected", "disconnected", "drifted"]);
/** The projections read an older server's state. A state they do not know must not pass for "off". */
function requireState(row: Json, known: boolean): void {
  if (row.unifiedState === undefined ? !known : !isUnifiedIntegrationState(row.unifiedState)) {
    throw new Error("The running proxy sent an unexpected client status. Upgrade it and retry.");
  }
}

type Detailed = { unifiedState?: UnifiedIntegrationState; state: IntegrationSafetyState; installed: boolean };
function detailedRow(family: ClientFamily, row: Json): ObservedRow {
  requireState(row, SAFETY_STATES.has(row.state));
  // "unsafe" is also how the server lists an Aside that is not here, so without a profile only its evidence counts.
  const unsafe = (row.safetyState ?? row.state) === "unsafe" && (row.clientId !== "aside" || row.profileId !== undefined);
  // Other clients conflict over an entry named opencodex. Gemini CLI does over its sign-in mode, which every user has.
  const ownChoice = row.clientId === "gemini-cli" && row.reason === "unowned-key" && row.lastOpId === undefined;
  return {
    ...rowOf(family, row, row.clientId, fileClientState(row as unknown as Detailed), row.installed),
    ...(unsafe || row.unavailableEvidence === true ? { unreadable: true } : {}),
    ...(row.unlistedPending === true ? { unlistedPending: true } : {}),
    ...(canDisconnectClient(row as unknown as Parameters<typeof canDisconnectClient>[0]) ? { canDisconnect: true } : {}),
    ...(ownChoice ? { ownChoice } : {}),
  };
}
const fileRow = (row: Json): ObservedRow => detailedRow("file", row);

const FAMILIES: Record<ClientFamily, { request: () => ClientRequest; rows: (body: unknown) => ObservedRow[] }> = {
  native: {
    request: nativeClientsRequest,
    rows: body => rowsOf(body, "clients").map(row => detailedRow("native", row)),
  },
  gateway: {
    request: gatewayClientsRequest,
    rows: body => rowsOf(body, "clients").map(row => {
      requireState(row, GATEWAY_STATES.has(row.state));
      const unifiedState = gatewayClientState(row as unknown as { unifiedState?: UnifiedIntegrationState; state: GatewaySafetyState });
      const [file] = Array.isArray(row.files) ? row.files : [];
      // Settings that cannot be read are there all the same.
      const installed = unifiedState !== "unavailable" || row.unavailableEvidence === true;
      return { ...rowOf("gateway", row, row.id, unifiedState, installed), configPath: textOf(isRecord(file) ? file.path : undefined) ?? null };
    }),
  },
  observed: {
    request: cursorRequest,
    rows: body => {
      if (!isRecord(body) || !isRecord(body.privateInference)) throw new Error("The running proxy sent an unexpected Cursor status. Upgrade it and retry.");
      requireState(body, body.lastSeen === null || (isRecord(body.lastSeen) && typeof body.lastSeen.at === "number"));
      const state = cursorClientState(body as unknown as Parameters<typeof cursorClientState>[0]);
      return [rowOf("observed", {}, "cursor", state, body.privateInference.installed)];
    },
  },
  file: { request: fileClientsRequest, rows: body => rowsOf(body, "clients").map(row => ({ ...fileRow(row), profile: undefined })) },
};
const FAMILY_ORDER = ["native", "gateway", "observed", "file"] as const satisfies readonly ClientFamily[];

interface Reading { rows: ObservedRow[]; unavailable: UnreadSource[] }

function unread(source: UnreadSource["source"], error: unknown): UnreadSource {
  return {
    source, status: error instanceof RuntimeApiError ? error.status : null,
    message: error instanceof Error ? error.message : String(error),
  };
}

/** One source that cannot be read does not hide the others. When none can, its own error explains why. */
async function readFamilies(families: readonly ClientFamily[], deps: RuntimeApiDeps): Promise<Reading> {
  const results = await Promise.allSettled(families.map(async family =>
    FAMILIES[family].rows(await sendClientRequest(FAMILIES[family].request(), deps, {}, READ))));
  const [first] = results;
  if (first?.status === "rejected" && results.every(result => result.status === "rejected")) throw first.reason;
  return {
    rows: results.flatMap(result => result.status === "fulfilled" ? result.value : []),
    unavailable: results.flatMap((result, index) => result.status === "rejected" ? [unread(families[index]!, result.reason)] : []),
  };
}

/** Repairs are addressed by what a row says it is, so a row about another client or profile must not pass. */
function profileRow(clientId: string, value: unknown, profile?: string): ObservedRow {
  const row = isRecord(value) ? fileRow(value) : undefined;
  if (row?.clientId !== clientId || typeof row.profile !== (clientId === "aside" ? "number" : "string")
    || (profile !== undefined && String(row.profile) !== profile)) {
    throw new Error("The running proxy answered for another client or profile. Upgrade it and retry.");
  }
  return row;
}
const profileRowsOf = (clientId: "aside" | "hermes", body: unknown): ObservedRow[] =>
  rowsOf(body, "profiles").map(row => profileRow(clientId, row));

function table(rows: readonly ClientRow[]): string[] {
  const width = Math.max(6, ...rows.map(row => row.clientId.length)) + 2;
  return [`${"CLIENT".padEnd(width)}STATE        INSTALLED  CONFIG`, ...rows.map(row =>
    `${row.clientId.padEnd(width)}${row.unifiedState.padEnd(13)}${(row.installed ? "yes" : "no").padEnd(11)}${row.configPath ?? ""}`.trimEnd())];
}
const unreadLines = (unavailable: readonly UnreadSource[]): string[] =>
  unavailable.map(entry => `Could not read ${entry.source}: ${entry.message}`);

/** Runs an action that reports its own exit code inside the shared error boundary. */
async function run(action: () => Promise<number>): Promise<number> {
  let exit = 0;
  const failed = await runCliAction(async () => { exit = await action(); });
  return failed || exit;
}

function usageError(message: string): CliUsageError { return new CliUsageError(message, CLIENT_COMMAND_USAGE); }

/** The client directly after the verb, or --client as the older spelling has it. */
function takeClient(args: string[]): string | undefined {
  const positional = args[0] !== undefined && !args[0].startsWith("-") ? args.shift() : undefined;
  const named = integrationOption(args, "--client");
  if (positional !== undefined && named !== undefined) throw usageError("Name the client once");
  const client = positional ?? named;
  if (client !== undefined && clientFamily(client) === undefined) throw usageError(`Unknown client "${client}". List them with: ocx client list`);
  return client;
}

async function list(args: string[], deps: RuntimeApiDeps): Promise<number> {
  const json = integrationFlag(args, "--json");
  rejectArgs(args, CLIENT_COMMAND_USAGE);
  const { rows, unavailable } = await readFamilies(FAMILY_ORDER, deps);
  const clients = rows.map(({ clientId, family, unifiedState, installed, desiredEnabled, configPath }): ClientRow =>
    ({ clientId, family, unifiedState, installed, desiredEnabled, configPath }));
  printData({ schema: "ocx.clients/1", clients, unavailable }, json, table(clients));
  for (const line of json ? [] : unreadLines(unavailable)) console.error(terminalSafeText(line));
  return unavailable.length === 0 ? 0 : 1;
}

async function nativeStatus(client: string, args: string[], deps: RuntimeApiDeps): Promise<number> {
  const json = integrationFlag(args, "--json");
  rejectArgs(args, CLIENT_COMMAND_USAGE);
  const row = rowsOf(await sendClientRequest(nativeClientsRequest(), deps, {}, READ), "clients").find(entry => entry.clientId === client);
  if (!row) throw new RuntimeApiError(`The running proxy did not report ${client}.`, 404, null);
  printData(row, json, summaryLines(row));
  return 0;
}

const fileHandler = async (argv: string[], deps: RouteToDeps): Promise<number> =>
  (await import("./integrations")).handleClientIntegrationCommand(argv, deps, undefined, { serverPayload: true });

async function status(args: string[], deps: RouteToDeps): Promise<number> {
  const client = takeClient(args);
  if (client === undefined) return list(args, deps);
  switch (clientFamily(client)) {
    case "native": return nativeStatus(client, args, deps);
    case "gateway": return (await import("./gateway-client-command")).runGatewayClientCommand("status", client as GatewayClientId, args, deps);
    case "observed": return (await import("./integration-cursor")).handleCursorIntegrationCommand(["status", ...args], deps, { serverPayload: true });
    default: return fileHandler(["status", "--client", client, ...args], deps);
  }
}

/** Refuses an option of another family before a handler sees it, so nothing was sent and the message fits. */
function allowOnly(args: readonly string[], allowed: readonly string[], client: string): void {
  const foreign = args.find(arg => arg.startsWith("--") && !allowed.includes(arg.split("=", 1)[0]!));
  if (foreign !== undefined) throw usageError(`${foreign.split("=", 1)[0]} does not apply to ${client}`);
}

/** On a Child the switch is handed to ocx route to, whose further options change something else, such as a local override. */
const FILE_SWITCH_OPTIONS = {
  off: ["--json", "--profile", "--preview", "--plan-fingerprint"],
  on: ["--json", "--profile", "--preview", "--plan-fingerprint", "--overwrite-conflict", "--model-names", "--reasoning-default", "--clear-reasoning-defaults"],
} as const;

async function toggle(on: boolean, args: string[], deps: RouteToDeps): Promise<number> {
  const client = takeClient(args);
  if (client === undefined) throw usageError("Name a client");
  switch (clientFamily(client)) {
    case "native":
      allowOnly(args, ["--json"], client);
      return (await import("./inspect")).handleIntegrationCommand(["native", client, on ? "on" : "off", ...args], deps);
    case "gateway":
      allowOnly(args, on && client === "antigravity" ? ["--json", "--model"] : ["--json"], client);
      return (await import("./gateway-client-command")).runGatewayClientCommand(on ? "connect" : "disconnect", client as GatewayClientId, args, deps);
    case "observed":
      throw usageError("Cursor is connected inside Cursor, so OpenCodex cannot switch it. See what it needs with: ocx client status cursor");
    default:
      allowOnly(args, FILE_SWITCH_OPTIONS[on ? "on" : "off"], `${client} ${on ? "on" : "off"}`);
  }
  if (!integrationFlag(args, "--preview")) return fileHandler([on ? "enable" : "disable", "--client", client, ...args], deps);
  const overwrite = integrationFlag(args, "--overwrite-conflict");
  if (overwrite && !on) throw usageError("--overwrite-conflict applies only to on");
  return fileHandler(["preview", "--client", client, "--operation", !on ? "disable" : overwrite ? "overwrite" : "apply", ...args], deps);
}

async function profiles(args: string[], deps: RuntimeApiDeps): Promise<number> {
  const client = takeClient(args);
  if (client !== "aside" && client !== "hermes") throw usageError("Only aside and hermes have profiles");
  const json = integrationFlag(args, "--json");
  rejectArgs(args, CLIENT_COMMAND_USAGE);
  const result = await sendClientRequest(clientProfilesRequest(client), deps, {}, READ);
  const own = profileRowsOf(client, result);
  const rows = rowsOf(result, "profiles");
  const width = Math.max(7, ...own.map(row => String(row.profile).length)) + 2;
  printData(result, json, rows.length === 0
    ? [textOf((result as Json).error) ?? "No profiles found."]
    : [`${"PROFILE".padEnd(width)}STATE        CONFIG`, ...own.map((row, index) =>
      `${String(row.profile).padEnd(width)}${row.unifiedState.padEnd(13)}${row.configPath ?? ""}${textOf(rows[index]!.error) ? `  (${String(rows[index]!.error)})` : ""}`)]);
  return 0;
}

const profileFlag = ({ profile }: { profile?: string | number }): string => profile === undefined ? "" : ` --profile ${profile}`;

/** The command that repeats an operation that did not take effect. A person decides whether to run it. */
function resumeCommand(target: FileClientTarget, resume: unknown): string | undefined {
  if (!isRecord(resume)) return undefined;
  const scope = `${target.clientId}${profileFlag(target)}`;
  switch (resume.operation) {
    case "apply": return `ocx client on ${scope}`;
    case "overwrite": return `ocx client on ${scope} --overwrite-conflict`;
    case "disable": return `ocx client off ${scope}`;
    case "restore": return textOf(resume.opId) && `ocx client restore --op ${resume.opId}${target.profile === undefined ? "" : ` --client ${target.clientId}${profileFlag(target)}`}`;
    default: return undefined;
  }
}

/** Settles one interrupted change and starts no other one. */
async function settleOne(target: FileClientTarget, deps: RuntimeApiDeps): Promise<Json> {
  try {
    const result = await sendClientRequest(fileRecoverRequest(target), deps, { redirect: "error" });
    if (!isRecord(result) || result.ok !== true || result.clientId !== target.clientId || typeof result.changed !== "boolean"
      || (target.clientId === "aside" && result.profileId !== Number(target.profile))) {
      throw new Error("The running proxy sent an unexpected recovery result. Read the state with: ocx client status " + target.clientId);
    }
    return result;
  } catch (error) {
    // Only the server's sentence names the record that is in the way, and without it nobody can remove it.
    const detail = error instanceof RuntimeApiError && isRecord(error.body) ? textOf(error.body.message) : undefined;
    if (!(error instanceof RuntimeApiError) || detail === undefined || error.message.includes(detail)) throw error;
    throw new RuntimeApiError(`${error.message}\n${terminalSafeText(redactUserPath(detail))}`, error.status, error.body, error.code);
  }
}

async function recover(args: string[], deps: RuntimeApiDeps): Promise<number> {
  const client = takeClient(args);
  const json = integrationFlag(args, "--json");
  const profile = integrationOption(args, "--profile");
  rejectArgs(args, CLIENT_COMMAND_USAGE);
  if (client === undefined) throw usageError("Name a client");
  if (clientFamily(client) !== "file") throw usageError(`${client} keeps no record of an interrupted change. Repeat it with on or off`);
  validateClientProfile(profile, client, CLIENT_COMMAND_USAGE);
  if (client === "aside" && profile === undefined) throw usageError("Aside is recovered one profile at a time; pass --profile");
  const target = { clientId: client, ...(profile === undefined ? {} : { profile }) };
  const result = await settleOne(target, deps);
  const next = resumeCommand(target, result.resume);
  printData(result, json, [
    result.changed ? "The interrupted change was settled." : "Nothing was interrupted.",
    ...(next ? [`It did not take effect. To make it now: ${next}`] : []),
  ]);
  return 0;
}

interface Finding {
  clientId: string;
  profile?: string | number;
  unifiedState: UnifiedIntegrationState;
  problem: "interrupted" | "conflict" | "modified" | "unreadable" | "superseded" | "not_installed";
  /** The server's own code for the state, where it sent one. */
  reason?: string;
  message: string;
  command?: string;
}

function findingFor(row: ObservedRow, named: boolean): Finding | null {
  const scope = `${row.clientId}${profileFlag(row)}`;
  const inspect = `ocx client status ${scope}`;
  const found = (problem: Finding["problem"], message: string, command?: string): Finding => ({
    clientId: row.clientId, ...(row.profile === undefined ? {} : { profile: row.profile }), unifiedState: row.unifiedState,
    problem, ...(row.reason ? { reason: row.reason } : {}), message, ...(command ? { command } : {}),
  });
  const orOff = row.canDisconnect ? ` Or take out only what OpenCodex wrote with: ocx client off ${scope}` : "";
  switch (row.unifiedState) {
    case "recovering":
      if (row.family !== "file") return found("interrupted", "A change to its settings did not finish. Repeat it with on, or take it back with off.", `ocx client on ${scope}`);
      // Aside is recovered by profile. What is left on the whole client is in a store no listed profile uses.
      if (row.clientId === "aside" && row.profile === undefined) return found("interrupted", "A change that no listed Aside profile shows did not finish. OpenCodex settles it when it starts while that account is signed in to Aside.");
      return found("interrupted", "A change to its file did not finish.", `ocx client recover ${scope}`);
    case "conflict":
      if (row.ownChoice && !named) return null;
      return row.family === "file" && row.reason !== "candidate-conflict"
        ? found("conflict", `Its file holds settings OpenCodex did not write or no longer recognizes. See what replacing them would change.${orOff}`, `ocx client on ${scope} --overwrite-conflict --preview`)
        : found("conflict", `Its files hold settings that compete with OpenCodex.${orOff}`, inspect);
    case "modified":
      return row.desiredEnabled === false
        ? found("modified", "It is switched off, but settings from OpenCodex are still in its file.", `ocx client off ${scope}`)
        : found("modified", "Its settings differ from what OpenCodex would write now.", `ocx client on ${scope}`);
    case "unavailable":
      if (row.installed || row.unreadable) return found("unreadable", `Its settings cannot be read or changed safely.${row.error ? ` ${row.error}` : ""}${orOff}`, inspect);
      return named ? found("not_installed", `It is not installed here.${row.error ? ` ${row.error}` : ""}`) : null;
    default:
      return row.supersededBy ? found("superseded", `It reads ${row.supersededBy} instead of the file OpenCodex writes.`, inspect) : null;
  }
}

/** The rows to judge: a client with profiles is judged by profile, because that is how it is changed. */
async function examine(client: string | undefined, profile: string | undefined, deps: RuntimeApiDeps): Promise<Reading> {
  if (client !== undefined && profile !== undefined) {
    const row = await sendClientRequest(fileClientRequest({ clientId: client, profile }), deps, {}, READ);
    return { rows: [profileRow(client, row, profile)], unavailable: [] };
  }
  const { rows, unavailable } = await readFamilies(client === undefined ? FAMILY_ORDER : [clientFamily(client)!], deps);
  const judged: ObservedRow[] = [];
  for (const row of rows) {
    if (client !== undefined && row.clientId !== client) continue;
    if (row.clientId !== "aside" && row.clientId !== "hermes") { judged.push(row); continue; }
    try {
      const own = profileRowsOf(row.clientId, await sendClientRequest(clientProfilesRequest(row.clientId), deps, {}, READ));
      // Hermes's default profile is the client itself, and every command means it when none is named.
      judged.push(...own.map(entry => entry.profile === "default" ? { ...entry, profile: undefined } : entry));
      const interrupted = row.unifiedState === "recovering";
      const explained = !row.unlistedPending && own.some(entry => entry.unifiedState === row.unifiedState && (interrupted || !row.unreadable || entry.unreadable));
      const kept = own.length === 0 || ((interrupted || row.unifiedState === "unavailable") && !explained);
      if (kept) judged.push(row);
      // Aside itself is "unreadable" when a record can be one no listed profile shows, so neither a profile nor an interrupted change explains that.
      if (row.clientId === "aside" && row.unreadable && (interrupted || !kept)) judged.push({ ...row, unifiedState: "unavailable" });
    } catch (error) {
      judged.push(row);
      unavailable.push(unread(`${row.clientId}-profiles`, error));
    }
  }
  if (client !== undefined && judged.length === 0) throw new RuntimeApiError(`The running proxy did not report ${client}.`, 404, null);
  return { rows: judged, unavailable };
}

async function doctor(args: string[], deps: RuntimeApiDeps): Promise<number> {
  const client = takeClient(args);
  const json = integrationFlag(args, "--json");
  const retry = integrationFlag(args, "--retry");
  const profile = integrationOption(args, "--profile");
  rejectArgs(args, CLIENT_COMMAND_USAGE);
  validateClientProfile(profile, client, CLIENT_COMMAND_USAGE);

  let reading = await examine(client, profile, deps);
  const recovered: Array<FileClientTarget & { result: Json; next?: string }> = [];
  const failed: Array<FileClientTarget & { status: number | null; message: string }> = [];
  if (retry) {
    for (const row of reading.rows) {
      if (row.unifiedState !== "recovering" || row.family !== "file" || (row.clientId === "aside" && row.profile === undefined)) continue;
      const target = { clientId: row.clientId, ...(row.profile === undefined ? {} : { profile: row.profile }) };
      try {
        const result = await settleOne(target, deps);
        const next = resumeCommand(target, result.resume);
        recovered.push({ ...target, result, ...(next ? { next } : {}) });
      } catch (error) {
        failed.push({ ...target, status: error instanceof RuntimeApiError ? error.status : null, message: error instanceof Error ? error.message : String(error) });
      }
    }
    if (recovered.length > 0) {
      // What was settled is reported even when the state cannot be read again.
      try { reading = await examine(client, profile, deps); }
      catch (error) {
        const settled = (row: ObservedRow) => recovered.some(entry => entry.clientId === row.clientId && entry.profile === row.profile);
        reading = { rows: reading.rows.filter(row => !settled(row)), unavailable: [...reading.unavailable, unread("file", error)] };
      }
    }
  }
  const findings = reading.rows.map(row => findingFor(row, client !== undefined)).filter(finding => finding !== null);
  const ok = findings.length === 0 && failed.length === 0 && reading.unavailable.length === 0;
  const name = (entry: { clientId: string; profile?: string | number }) => entry.profile === undefined ? entry.clientId : `${entry.clientId} (${entry.profile})`;
  printData({ schema: "ocx.client-doctor/1", ok, recovered, failed, findings, unavailable: reading.unavailable }, json, [
    ...recovered.map(entry => `${name(entry)}: the interrupted change was settled.${entry.next ? ` It did not take effect. To make it now: ${entry.next}` : ""}`),
    ...failed.map(entry => `${name(entry)}: recovery failed. ${entry.message.replaceAll("\n", " ")}`),
    ...findings.flatMap(finding => [`${name(finding)}: ${finding.message}`, ...(finding.command ? [`  ${finding.command}`] : [])]),
    ...unreadLines(reading.unavailable),
    ...(ok ? ["No client needs attention."] : []),
  ]);
  if (failed.some(entry => entry.status === 409)) return 5;
  return ok ? 0 : 1;
}

async function sync(args: string[], deps: RuntimeApiDeps): Promise<number> {
  const client = takeClient(args);
  const json = integrationFlag(args, "--json");
  rejectArgs(args, CLIENT_COMMAND_USAGE);
  if (client !== "aside") throw usageError("Only aside is synchronized on its own. ocx sync refreshes every client");
  const result = await sendClientRequest(asideSyncRequest(), deps, { redirect: "error" });
  if (!isRecord(result) || typeof result.ok !== "boolean" || !Array.isArray(result.results) || !result.results.every(isRecord)) {
    throw new Error("The running proxy sent an unexpected synchronization result. Read the state with: ocx client profiles aside");
  }
  printData(result, json, result.results.length === 0 ? ["No Aside profile is switched on."]
    : result.results.map(row => `Aside profile ${row.profileId}: ${row.ok ? row.changed ? "updated" : "unchanged" : `failed${textOf(row.refusalReason) ? ` (${row.refusalReason})` : ""}`}`));
  return result.ok ? 0 : 1;
}

/** Older verbs keep their handler. The client may follow the verb there as well. */
async function forward(argv: string[], deps: RouteToDeps): Promise<number> {
  const verb = argv[0]!;
  const split = argv[1] === "remove" ? 2 : 1;
  const args = argv.slice(split);
  const client = takeClient(args);
  if (client !== undefined && clientFamily(client) !== "file") throw usageError(`${client} has no ${verb}; only clients with a managed file have one`);
  return fileHandler([...argv.slice(0, split), ...(client === undefined ? [] : ["--client", client]), ...args], deps);
}

/** Options that take a value. The handlers below disagree on --name=value, so every one gets two words. */
const VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "--client", "--profile", "--op", "--operation", "--plan-fingerprint", "--model", "--model-names", "--reasoning-default",
]);
function separateValues(args: readonly string[]): string[] {
  return args.flatMap(arg => {
    const split = arg.indexOf("=");
    return split > 0 && VALUE_OPTIONS.has(arg.slice(0, split)) ? [arg.slice(0, split), arg.slice(split + 1)] : [arg];
  });
}

/** `argv` starts after `ocx client`. */
export async function handleClientCommand(argv: string[], deps: RouteToDeps = {}): Promise<number> {
  const bare = argv[0] === undefined || argv[0].startsWith("-");
  const verb = bare ? "list" : argv[0]!.toLowerCase();
  const args = separateValues(bare ? argv : argv.slice(1));
  // Commands that read several sources look for the proxy once.
  let live: ReturnType<NonNullable<RuntimeApiDeps["findLiveProxy"]>> | undefined;
  const { findLiveProxy } = deps;
  const shared = findLiveProxy ? { ...deps, findLiveProxy: () => live ??= findLiveProxy() } : deps;
  return run(async () => {
    switch (verb) {
      case "list": return list(args, shared);
      case "status": case "show": return status(args, shared);
      case "on": case "enable": return toggle(true, args, shared);
      case "off": case "disable": return toggle(false, args, shared);
      case "doctor": return doctor(args, shared);
      case "recover": return recover(args, shared);
      case "profiles": return profiles(args, shared);
      case "sync": return sync(args, shared);
      case "mcp": case "skill": case "prompt":
        return (await import("./client-hub")).handleClientHubKindCommand(verb, args, shared);
      case "import":
        return (await import("./client-hub")).handleClientImportCommand(args, shared);
      case "share":
        return (await import("./client-hub")).handleClientShareCommand(args, shared);
      case "history": case "journal": case "restore": case "preview": return forward([verb, ...args], shared);
      default: throw usageError(`Unknown client command ${verb}`);
    }
  });
}
