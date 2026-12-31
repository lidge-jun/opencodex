/** `ocx colab connect` and `disconnect`, the list in `ocx colab agents`, and the question after the first sign-in. */
import { statSync } from "node:fs";
import { resolve } from "node:path";
import {
  COLAB_CLIENT_IDS, colabClientsDecided, ColabClientError, connectColabClient, disconnectColabClient, isColabClientId,
  listColabClients, rememberColabClientsDecided, type ColabClientChange, type ColabClientId, type ColabClientStatus,
} from "../colab/client-connect";
import type { McpClientOptions } from "../integrations/mcp-client-config";
import { CliUsageError, printData, RuntimeApiError, takeOption } from "./runtime-api";

const STATE_LABELS: Readonly<Record<ColabClientStatus["state"], string>> = {
  connected: "connected", outdated: "needs to be connected again", not_connected: "not connected",
  foreign_entry: "has another opencodex-colab entry", unreadable: "configuration cannot be read",
};

/** Take every `--root <folder>`. The folder has to exist, or the agent would later find no file at all. */
export function takeRoots(args: string[], usage: string): string[] {
  const roots: string[] = [];
  for (let root = takeOption(args, "--root"); root !== undefined; root = takeOption(args, "--root")) {
    if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) throw new CliUsageError("--root needs an existing folder.", usage);
    roots.push(resolve(root));
  }
  return roots;
}

/** Name no argument here: the content of a client file can end up in any of them. */
function clientIds(args: string[], usage: string): ColabClientId[] {
  if (!args.every(isColabClientId)) throw new CliUsageError(`Unknown client. Clients: ${COLAB_CLIENT_IDS.join(", ")}`, usage);
  return [...new Set(args.filter(isColabClientId))];
}

interface ClientOutcome extends Partial<ColabClientChange> {
  id: ColabClientId;
  error?: { code: string; message: string };
}

/** One client that cannot be changed does not keep the others from it. */
function changeClients(ids: readonly ColabClientId[], change: (id: ColabClientId) => ColabClientChange): { outcomes: ClientOutcome[]; failure?: ColabClientError } {
  let failure: ColabClientError | undefined;
  const outcomes = ids.map((id): ClientOutcome => {
    try {
      return { id, ...change(id) };
    } catch (error) {
      if (!(error instanceof ColabClientError)) throw error;
      failure ??= error;
      return { id, error: { code: error.code, message: error.message } };
    }
  });
  return { outcomes, ...(failure ? { failure } : {}) };
}

function outcomeLines(outcomes: readonly ClientOutcome[], done: string, unchanged: string): string[] {
  return outcomes.flatMap(({ client, changed, error }) => {
    if (error) return [error.message];
    if (!client) return [];
    const lines = [`${client.label}: ${changed ? done : unchanged} (${client.configPath})`];
    if (client.shared && client.state !== "connected") return [`${client.label} (${client.configPath}): ${client.note}`];
    return changed && client.state === "connected" ? [...lines, `  ${client.note}`] : lines;
  });
}

function report(result: ReturnType<typeof changeClients>, json: boolean, lines: string[]): void {
  printData({ ok: result.failure === undefined, clients: result.outcomes }, json, lines);
  if (result.failure) throw new RuntimeApiError("Not every client was changed.", result.failure.httpStatus, null);
}

export function connectCommand(args: string[], json: boolean, usage: string): void {
  const roots = takeRoots(args, usage);
  const named = clientIds(args, usage);
  const ids = named.length > 0 ? named : listColabClients().filter(client => client.detected).map(client => client.id);
  if (ids.length === 0) return printData({ ok: true, clients: [] }, json, ["No coding client was found on this computer."]);
  const result = changeClients(ids, id => connectColabClient(id, roots.length > 0 ? { roots } : {}));
  report(result, json, outcomeLines(result.outcomes, "connected", "already connected"));
}

export function disconnectCommand(args: string[], json: boolean, usage: string): void {
  const named = clientIds(args, usage);
  // Also one whose entry somebody changed: its refusal says what is left to do.
  const ids = named.length > 0 ? named : listColabClients().filter(client => client.recorded).map(client => client.id);
  if (ids.length === 0) return printData({ ok: true, clients: [] }, json, ["No client is connected."]);
  const result = changeClients(ids, id => disconnectColabClient(id));
  report(result, json, outcomeLines(result.outcomes, "disconnected", "was not connected"));
}

export function clientLines(clients: readonly ColabClientStatus[]): string[] {
  const shown = clients.filter(client => client.detected || client.state !== "not_connected");
  return shown.length === 0 ? ["No coding client was found on this computer."] : shown.map(client =>
    `${client.label}: ${client.shared && client.state === "not_connected" ? client.note : STATE_LABELS[client.state]} (${client.configPath})`);
}

/**
 * Asked once, after the first sign-in in a terminal. An agent or a script gets only the hint,
 * because writing into the settings of other programs is the user's decision.
 */
export async function offerColabClients(ui: { canAsk: boolean; ask: (question: string) => Promise<string> }, options?: McpClientOptions): Promise<void> {
  const permission = "Installing the tools leaves agent access unchanged. To allow Colab work, use the dashboard or run ocx colab agents on.";
  const later = `${permission}\nTo install the tools, run ocx colab connect`;
  try {
    if (colabClientsDecided(options)) return;
    if (!ui.canAsk) return console.log(later);
    const clients = listColabClients(options).filter(client => client.detected && client.state === "not_connected");
    if (clients.length === 0) return console.log(later);
    const answer = (await ui.ask(`Add the Colab MCP tools to ${clients.map(client => client.label).join(", ")}? This leaves agent access unchanged. [Y/n] `)).trim().toLowerCase();
    if (answer !== "" && answer !== "y" && answer !== "yes") {
      rememberColabClientsDecided(options);
      return console.log(later);
    }
    const { outcomes } = changeClients(clients.map(client => client.id), id => connectColabClient(id, options));
    for (const line of outcomeLines(outcomes, "connected", "already connected")) console.log(line);
    console.log(permission);
  } catch {
    // The sign-in itself worked, so a problem here must not look like a failed one.
    console.log(later);
  }
}
