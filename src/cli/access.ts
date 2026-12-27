import {
  CliUsageError,
  printData,
  rejectArgs,
  runCliAction,
  runtimeRequest,
  runtimeBaseUrl,
  takeFlag,
  takeOption,
  type RuntimeApiDeps,
} from "./runtime-api";

import { handleSelectedKeyTest, type SelectedKeyTestDeps } from "./access-data-plane";
import { handleAccessAudioCommand } from "./access-audio";
import { cellWidth, padCell } from "./table-cells";

const USAGE = `Usage:
  ocx access key [list] [--json]
  ocx access key create [name] [--json]
  ocx access key get <id-or-name> [--json]
  ocx access key rename <id-or-name> <name> [--json]
  ocx access key set <id-or-name> [--allow-provider <name>]... [--allow-model <id>]... [--clear] [--disable|--enable] [--expires <instant|never>] [--budget <metric>:<limit>/<period>[@<target>]]... [--clear-budgets] [--accept-missing-usage] [--json]
  ocx access key rotate <id> [--json]
  ocx access key rotate commit <id> <rotation-id> [--json]
  ocx access key rotate abort <id> <rotation-id> [--json]
  ocx access key remove <id> --yes [--json]
  ocx access endpoints [--json]
  ocx access models [--json]
  ocx access test <model> [--protocol <chat|responses|messages>] [--api-key-stdin] [--json]
  ocx access audio transcribe <file> --model <id> --api-key-stdin [--json]
  ocx access audio live-check --model <id> --api-key-stdin [--json]`;

const UTC_ISO_INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

/**
 * The server emits `attributionSince` with `toISOString()`. `Date.parse` alone also accepts
 * strings such as "0", so require the ISO-8601 UTC shape and an instant that round-trips to the
 * same second, which also rejects impossible dates the parser would roll over.
 */
function isUtcIsoInstant(value: unknown): value is string {
  if (typeof value !== "string" || !UTC_ISO_INSTANT_RE.test(value)) return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 19) === value.slice(0, 19);
}

/**
 * Render the key table with the usage fields the API already returns (#2705).
 *
 * `usage` is a DISCRIMINATED UNION server-side (`api-key-usage.ts`): the `{ambiguous:true}`
 * variant carries no numbers at all, because when two config entries share an id there IS no
 * per-key total. The union exists specifically so a consumer cannot print a number beside an
 * ambiguity marker, so this renders the word `ambiguous` across the numeric columns rather
 * than a fabricated 0 -- reporting 0 requests for a key that may be in heavy use is the
 * dangerous answer to hand someone deciding what to delete.
 *
 * `attributionSince` and `historyTruncated` describe the DATA SET, not a key, so they print
 * once as a footer. Without `attributionSince`, an absent `lastUsedAt` is unreadable: it
 * could mean "never used" or "nothing is attributable yet".
 *
 * STATUS is the server's `active`, `disabled` or `expired`. A proxy that predates key
 * lifecycle sends none, which prints `-` rather than a guessed `active`.
 */
function formatKeyRows(payload: Record<string, unknown>, keys: Array<Record<string, unknown>>): string[] {
  const cells: string[][] = [["ID", "NAME", "STATUS", "PREFIX", "REQ 7D", "TOTAL", "LAST USED"]];
  // A string that is not an ISO-8601 UTC instant is not attribution data: treat it like an
  // absent field so malformed payloads still render "unavailable" instead of usage values.
  const attributionSince = isUtcIsoInstant(payload.attributionSince) ? payload.attributionSince : undefined;
  const usageAvailable = attributionSince !== undefined;
  for (const entry of keys) {
    const usage = (entry.usage ?? {}) as Record<string, unknown>;
    const ambiguous = usage.ambiguous === true;
    const num = (value: unknown): string => (typeof value === "number" ? value.toLocaleString("en-US") : "-");
    cells.push([
      String(entry.id ?? ""),
      String(entry.name ?? ""),
      typeof entry.status === "string" ? entry.status : "-",
      String(entry.prefix ?? ""),
      // One marker spanning both numeric columns: the union guarantees neither exists.
      !usageAvailable ? "unavailable" : ambiguous ? "ambiguous" : num(usage.requests7d),
      !usageAvailable || ambiguous ? "" : num(usage.totalRequests),
      !usageAvailable || ambiguous ? "" : (typeof usage.lastUsedAt === "string" ? usage.lastUsedAt : "never"),
    ]);
  }
  const widths = cells[0]!.map((_, column) => Math.max(...cells.map(row => cellWidth(row[column] ?? ""))));
  const lines = cells.map(row => row.map((cell, i) => padCell(cell ?? "", widths[i]!)).join("  ").trimEnd());
  const footer: string[] = [];
  if (attributionSince !== undefined) {
    footer.push(`attribution since ${attributionSince}`);
  }
  if (payload.historyTruncated === true) {
    footer.push("older history truncated");
  }
  if (keys.some(entry => (entry.usage as Record<string, unknown> | undefined)?.ambiguous === true)) {
    footer.push("ambiguous: two configured keys share an id, so per-key totals do not exist");
  }
  return footer.length > 0 ? [...lines, "", ...footer] : lines;
}

/**
 * Repeatable option values, in the order given.
 *
 * takeOption removes one occurrence, so a scope with several entries needs the
 * loop: reading it once would silently keep only the first `--allow-model` and
 * write a narrower scope than the operator typed.
 */
function takeAllOptions(args: string[], name: string): string[] {
  const values: string[] = [];
  for (;;) {
    const value = takeOption(args, name);
    if (value === undefined) break;
    values.push(value);
  }
  return values;
}

/**
 * Find a key by id or by name, without ever reading the secret.
 *
 * The management API keys every mutation by id, so a name has to be resolved
 * here. An ambiguous name is refused rather than resolved to the first match:
 * silently scoping one of two keys that share a name is the kind of mistake
 * only discovered when the wrong client stops working.
 */
function findKeyRow(keys: Array<Record<string, unknown>>, selector: string): Record<string, unknown> {
  const wanted = selector.trim().toLowerCase();
  const byId = keys.filter(entry => String(entry.id ?? "").toLowerCase() === wanted);
  if (byId.length === 1) return byId[0]!;
  const byName = keys.filter(entry => String(entry.name ?? "").trim().toLowerCase() === wanted);
  if (byName.length === 1) return byName[0]!;
  if (byName.length > 1) throw new CliUsageError("key name " + selector + " is ambiguous; use the id", USAGE);
  throw new CliUsageError("no API key matches " + selector, USAGE);
}

function scopeLines(entry: Record<string, unknown>): string[] {
  const list = (value: unknown): string =>
    Array.isArray(value) && value.length > 0 ? (value as string[]).join(", ") : "(any)";
  const budgets = Array.isArray(entry.budgets) ? entry.budgets as Array<Record<string, unknown>> : [];
  return [
    "API key " + String(entry.name ?? "") + " (" + String(entry.id ?? "") + ")",
    ...(typeof entry.status === "string" ? ["  status:            " + entry.status] : []),
    ...(typeof entry.expiresAt === "string" ? ["  expires:           " + entry.expiresAt] : []),
    "  allowed providers: " + list(entry.allowedProviders),
    "  allowed models:    " + list(entry.allowedModels),
    ...budgets.map(budget => "  budget:            " + formatBudget(budget)),
  ];
}

/**
 * One budget as `ocx access key get` prints it: what it covers, how much is used, when it resets.
 * A budget can name a provider and a model at once, so both are printed. Unpriced requests count
 * as $0, so a `usd` budget says how many it holds. When its consumption cannot be counted (the
 * history is still being imported, or storage cannot be read), the zero the server reports is no
 * measurement, so the line says the usage is unavailable and why. Ambiguous earlier usage, which
 * the budget does not count, is printed beside it.
 */
function formatBudget(budget: Record<string, unknown>): string {
  const scope = [
    ...(typeof budget.provider === "string" ? ["provider " + budget.provider] : []),
    ...(typeof budget.model === "string" ? ["model " + budget.model] : []),
  ];
  const target = scope.length > 0 ? scope.join(", ") : "all models";
  const amount = (value: unknown): string => typeof value !== "number" ? "?"
    : budget.metric === "usd" ? "$" + value.toFixed(2) : value.toLocaleString("en-US");
  const resets = typeof budget.resetsAt === "string" ? ", resets " + budget.resetsAt : "";
  const unpriced = budget.metric === "usd" && typeof budget.unpricedRequests === "number" && budget.unpricedRequests > 0
    ? ", " + budget.unpricedRequests.toLocaleString("en-US") + " unpriced requests counted as $0" : "";
  const state = budget.exhausted === true ? " (exhausted)" : "";
  const used = budget.unavailable !== undefined ? "unavailable" : amount(budget.used);
  const closed = budget.unavailable === "importing" ? " (counting earlier usage: requests it covers are refused for now)"
    : budget.unavailable === "unrecovered" ? " (usage lost in a restart: requests it covers are refused until --accept-missing-usage)"
    : budget.unavailable !== undefined ? " (storage unreadable: requests it covers are refused)" : state;
  const ambiguous = typeof budget.ambiguous === "number" && budget.ambiguous > 0
    ? ", " + amount(budget.ambiguous) + " of earlier usage not counted (logged provider is ambiguous)" : "";
  return String(budget.metric) + " " + used + " / " + amount(budget.limit)
    + " per " + String(budget.period) + " on " + target + resets + unpriced + ambiguous + closed;
}

const BUDGET_SPEC_RE = /^(usd|tokens|requests):([0-9]+(?:\.[0-9]+)?)\/(day|week|month|total)(?:@(.+))?$/;

/**
 * Parse `<metric>:<limit>/<period>[@<target>]`. The target is a model, bare or `provider/model`,
 * or `provider=<name>` for every model of one provider. The server validates the result again.
 */
function parseBudgetSpec(spec: string): Record<string, unknown> {
  const match = BUDGET_SPEC_RE.exec(spec.trim());
  if (!match) throw new CliUsageError("invalid --budget " + spec + "; expected <usd|tokens|requests>:<limit>/<day|week|month|total>[@<model>|@provider=<name>]", USAGE);
  const [, metric, limit, period, target] = match;
  const scope = target === undefined ? {}
    : target.startsWith("provider=") ? { provider: target.slice("provider=".length) } : { model: target };
  return { metric, limit: Number(limit), period, ...scope };
}

async function key(argv: string[], deps: RuntimeApiDeps): Promise<void> {
  const args = [...argv];
  const action = (args.shift() ?? "list").toLowerCase();
  const wantsJson = takeFlag(args, "--json");
  if (action === "list") {
    rejectArgs(args, USAGE);
    const result = await runtimeRequest<Record<string, unknown>>("/api/keys", {}, deps);
    const keys = Array.isArray(result.keys) ? result.keys as Array<Record<string, unknown>> : [];
    printData(result, wantsJson, keys.length ? formatKeyRows(result, keys) : ["No API access keys configured."]);
    return;
  }
  if (action === "create") {
    const name = args.shift() ?? "default";
    rejectArgs(args, USAGE);
    const result = await runtimeRequest<Record<string, unknown>>("/api/keys", {
      method: "POST",
      body: JSON.stringify({ name }),
    }, deps);
    // The plaintext key is returned once. Keep text output explicit so callers know to store it.
    printData(result, wantsJson, [
      `Created API key ${String(result.name ?? name)} (${String(result.id ?? "")}).`,
      `Key (shown once): ${String(result.key ?? "")}`,
    ]);
    return;
  }
  if (action === "get") {
    const selector = args.shift();
    if (!selector) throw new CliUsageError("key id or name is required", USAGE);
    rejectArgs(args, USAGE);
    const result = await runtimeRequest<Record<string, unknown>>("/api/keys", {}, deps);
    const entry = findKeyRow(Array.isArray(result.keys) ? result.keys as Array<Record<string, unknown>> : [], selector);
    // The list response carries the masked prefix and never the secret, so the
    // row is safe to print as-is under --json.
    printData(entry, wantsJson, scopeLines(entry));
    return;
  }
  if (action === "set") {
    const selector = args.shift();
    if (!selector) throw new CliUsageError("key id or name is required", USAGE);
    const clear = takeFlag(args, "--clear");
    const providers = takeAllOptions(args, "--allow-provider");
    const models = takeAllOptions(args, "--allow-model");
    const disable = takeFlag(args, "--disable");
    const enable = takeFlag(args, "--enable");
    const expires = takeOption(args, "--expires");
    const budgets = takeAllOptions(args, "--budget").map(parseBudgetSpec);
    const clearBudgets = takeFlag(args, "--clear-budgets");
    const acceptMissingUsage = takeFlag(args, "--accept-missing-usage");
    rejectArgs(args, USAGE);
    if (disable && enable) throw new CliUsageError("--disable and --enable cannot be combined", USAGE);
    if (budgets.length > 0 && clearBudgets) throw new CliUsageError("--budget and --clear-budgets cannot be combined", USAGE);
    if (!clear && providers.length === 0 && models.length === 0 && !disable && !enable && expires === undefined
      && budgets.length === 0 && !clearBudgets && !acceptMissingUsage) {
      throw new CliUsageError("set requires a scope, lifecycle or budget option", USAGE);
    }
    const listed = await runtimeRequest<Record<string, unknown>>("/api/keys", {}, deps);
    const target = findKeyRow(Array.isArray(listed.keys) ? listed.keys as Array<Record<string, unknown>> : [], selector);
    // A set REPLACES the named dimension rather than appending to it, and
    // --clear removes both. Naming one dimension leaves the other alone, so
    // narrowing providers cannot accidentally widen models.
    const body: Record<string, unknown> = { id: target.id };
    if (clear) {
      body.allowedProviders = null;
      body.allowedModels = null;
    }
    if (providers.length > 0) body.allowedProviders = providers;
    if (models.length > 0) body.allowedModels = models;
    if (disable || enable) body.disabled = disable;
    if (expires !== undefined) body.expiresAt = expires === "never" ? null : expires;
    // Budgets are replaced as a whole list, like the scope dimensions.
    if (budgets.length > 0) body.budgets = budgets;
    if (clearBudgets) body.budgets = null;
    if (acceptMissingUsage) body.acceptMissingBudgetUsage = true;
    const result = await runtimeRequest<Record<string, unknown>>("/api/keys", {
      method: "PATCH",
      body: JSON.stringify(body),
    }, deps);
    printData(result, wantsJson, scopeLines(result));
    return;
  }
  if (action === "rotate") {
    const operation = args[0] === "commit" || args[0] === "abort" ? args.shift()! : "start";
    const id = args.shift();
    if (!id) throw new CliUsageError("key id is required", USAGE);
    if (operation === "start") {
      rejectArgs(args, USAGE);
      const result = await runtimeRequest<Record<string, unknown>>("/api/keys/rotate", {
        method: "POST",
        body: JSON.stringify({ id }),
      }, deps);
      printData(result, wantsJson, [
        `Started rotation for API key ${id}.`,
        `New key (shown once): ${String(result.key ?? "")}`,
        `After the client accepts it, commit with rotation id ${String(result.rotationId ?? "")}.`,
      ]);
      return;
    }
    const rotationId = args.shift();
    if (!rotationId) throw new CliUsageError("rotation id is required", USAGE);
    rejectArgs(args, USAGE);
    const result = await runtimeRequest(operation === "commit" ? "/api/keys/rotate/commit" : "/api/keys/rotate", {
      method: operation === "commit" ? "POST" : "DELETE",
      body: JSON.stringify({ id, rotationId }),
    }, deps);
    printData(result, wantsJson, [`${operation === "commit" ? "Committed" : "Aborted"} rotation for API key ${id}.`]);
    return;
  }
  if (action === "remove" || action === "delete") {
    const id = args.shift();
    const yes = takeFlag(args, "--yes");
    if (!id) throw new CliUsageError("key id is required", USAGE);
    if (!yes) throw new CliUsageError("remove requires --yes", USAGE);
    rejectArgs(args, USAGE);
    const result = await runtimeRequest("/api/keys", { method: "DELETE", body: JSON.stringify({ id }) }, deps);
    printData(result, wantsJson, [`Removed API key ${id}.`]);
    return;
  }
  throw new CliUsageError(`unknown key command ${action}`, USAGE);
}

/** Rename never sends or prints a secret, and cannot silently choose duplicate ids. */
async function renameKey(argv: string[], deps: RuntimeApiDeps): Promise<number> {
  const args = [...argv];
  const wantsJson = takeFlag(args, "--json");
  const [selector, rawName] = args;
  if (args.length !== 2 || !selector?.trim() || selector.startsWith("-") || !rawName
    || /[\u0000-\u001f\u007f]/.test(rawName) || !rawName.trim() || rawName.trim().length > 64) {
    console.error("Error: Supply one key id or unambiguous name and a new name of 1–64 characters without controls.");
    return 2;
  }
  const name = rawName.trim();
  try {
    const pinned = { ...deps, baseUrl: await runtimeBaseUrl(deps) };
    const before = await runtimeRequest<unknown>("/api/keys", { redirect: "error", credentials: "omit" }, pinned);
    if (!before || typeof before !== "object" || !("keys" in before) || !Array.isArray(before.keys)
      || before.keys.some(row => !row || typeof row !== "object" || Array.isArray(row)
        || typeof row.id !== "string" || !row.id || typeof row.name !== "string")) throw new Error();
    const rows = before.keys as Array<Record<string, unknown>>;
    const wanted = selector.trim().toLowerCase();
    if (rows.filter(row => (row.id as string).toLowerCase() === wanted).length > 1) {
      throw new CliUsageError("Ambiguous key identity.");
    }
    const target = findKeyRow(rows, selector);
    if (rows.filter(row => (row.id as string).toLowerCase() === (target.id as string).toLowerCase()).length !== 1) {
      throw new CliUsageError("Ambiguous key identity.");
    }
    const result = await runtimeRequest<Record<string, unknown>>("/api/keys", {
      method: "PATCH", body: JSON.stringify({ id: target.id, name }), redirect: "error", credentials: "omit",
    }, pinned);
    if (!result || typeof result !== "object" || Array.isArray(result) || result.id !== target.id || result.name !== name
      || typeof result.createdAt !== "string" || !isUtcIsoInstant(result.createdAt)) throw new Error();
    const projected: Record<string, unknown> = { id: result.id, name: result.name, createdAt: result.createdAt };
    for (const scope of ["allowedProviders", "allowedModels"] as const) {
      if (result[scope] === undefined) continue;
      const value = result[scope];
      if (!Array.isArray(value) || value.some(item => typeof item !== "string" || !item.trim() || item.length > 256)) throw new Error();
      projected[scope] = [...value];
    }
    printData(projected, wantsJson, ["API key renamed.", ...scopeLines(projected)]);
    return 0;
  } catch (error) {
    if (error instanceof CliUsageError) {
      console.error("Error: API key selector is missing or ambiguous. List keys and use a unique id.");
      return 2;
    }
    console.error("Error: API key rename was not confirmed. List keys to check the current name before retrying.");
    return 1;
  }
}

async function endpoints(argv: string[], deps: RuntimeApiDeps): Promise<void> {
  const args = [...argv];
  const wantsJson = takeFlag(args, "--json");
  rejectArgs(args, USAGE);
  const result = await runtimeRequest<Record<string, unknown>>("/api/keys", {}, deps);
  const view = Object.fromEntries(Object.entries(result).filter(([key]) => key.endsWith("Endpoint") || key === "baseUrl" || key === "endpoint"));
  printData(view, wantsJson, Object.entries(view).map(([name, value]) => `${name}: ${String(value)}`));
}

async function models(argv: string[], deps: RuntimeApiDeps): Promise<void> {
  const args = [...argv];
  const wantsJson = takeFlag(args, "--json");
  rejectArgs(args, USAGE);
  const result = await runtimeRequest<Record<string, unknown>>("/v1/models", {}, deps);
  const rows = Array.isArray(result.data) ? result.data as Array<Record<string, unknown>> : [];
  printData(result, wantsJson, rows.map(row => `${String(row.id)}  ${String(row.owned_by ?? "")}`.trimEnd()));
}

async function testModel(argv: string[], deps: RuntimeApiDeps): Promise<void> {
  const args = [...argv];
  const model = args.shift();
  const wantsJson = takeFlag(args, "--json");
  const protocol = takeOption(args, "--protocol") ?? "chat";
  if (!model) throw new CliUsageError("model is required", USAGE);
  if (!(["chat", "responses", "messages"] as const).includes(protocol as "chat" | "responses" | "messages")) {
    throw new CliUsageError("--protocol must be chat, responses, or messages", USAGE);
  }
  rejectArgs(args, USAGE);
  const request = protocol === "responses"
    ? { path: "/v1/responses", body: { model, input: "Reply with OK.", max_output_tokens: 16 } }
    : protocol === "messages"
      ? { path: "/v1/messages", body: { model, messages: [{ role: "user", content: "Reply with OK." }], max_tokens: 16 } }
      : { path: "/v1/chat/completions", body: { model, messages: [{ role: "user", content: "Reply with OK." }], max_tokens: 16, stream: false } };
  const result = await runtimeRequest(request.path, { method: "POST", body: JSON.stringify(request.body) }, deps);
  printData(result, wantsJson, [`${model}: ${protocol} request succeeded.`]);
}

export async function handleAccessCommand(argv: string[], deps: SelectedKeyTestDeps = {}): Promise<number> {
  const [command, ...args] = argv;
  if (command === "audio") return handleAccessAudioCommand(args, deps);
  if (command === "test" && args.some(arg => arg === "--api-key-stdin" || arg.startsWith("--api-key-stdin="))) {
    return handleSelectedKeyTest(args, deps);
  }
  if ((command === "key" || command === "keys") && args[0] === "rename") return renameKey(args.slice(1), deps);
  return runCliAction(async () => {
    const [sub = "key", ...rest] = argv;
    if (sub === "key" || sub === "keys") await key(rest, deps);
    else if (sub === "endpoints") await endpoints(rest, deps);
    else if (sub === "models") await models(rest, deps);
    else if (sub === "test") await testModel(rest, deps);
    else throw new CliUsageError(`unknown access command ${sub}`, USAGE);
  });
}

export const ACCESS_USAGE = USAGE;
