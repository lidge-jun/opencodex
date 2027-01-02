import { readFileSync } from "node:fs";
import type { HubImportCandidate } from "../hub/client-discovery";
import type { HubImportCollisionPolicy } from "../hub/import";
import { integrationFlag, integrationOption } from "./integration-input";
import {
  CliUsageError,
  RuntimeApiError,
  printData,
  rejectArgs,
  runtimeRequest,
  terminalSafeText,
  type RuntimeApiDeps,
} from "./runtime-api";

type CliHubKind = "mcp" | "skill" | "prompt";

interface HubItemRow {
  readonly id: string;
  readonly kind: string;
  readonly name: string;
  readonly description: string | null;
  readonly enabled: boolean;
  readonly revision: number;
  readonly secretEnvKeys?: readonly string[];
  readonly secretHeaderKeys?: readonly string[];
  readonly spec?: Record<string, unknown>;
  readonly targets?: ReadonlyArray<{
    readonly clientId: string;
    readonly profileId: string;
    readonly desiredEnabled: boolean;
    readonly state: string;
    readonly targetPath: string;
  }>;
}

interface HubItemsResponse {
  readonly items: readonly HubItemRow[];
}

interface HubPlanResponse {
  readonly planFingerprint: string;
  readonly items: ReadonlyArray<{
    readonly itemId: string;
    readonly clientId: string;
    readonly classifiedState: string;
    readonly action: string;
    readonly reason: string;
  }>;
}

interface HubLinkPreviewResponse {
  readonly draftId: string;
  readonly previewFingerprint: string;
  readonly expiresAtMs: number;
  readonly items: ReadonlyArray<{ readonly kind: string; readonly name: string }>;
  readonly collisions: ReadonlyArray<{ readonly kind: string; readonly name: string; readonly status: string }>;
}

interface HubShareResponse {
  readonly itemId: string;
  readonly kind: string;
  readonly name: string;
  readonly link: string;
  readonly strippedSecretCount: number;
}

const HUB_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "--client",
  "--profile",
  "--command",
  "--arg",
  "--cwd",
  "--url",
  "--transport",
  "--env",
  "--env-key",
  "--header",
  "--header-key",
  "--content",
  "--file",
  "--from-client",
  "--description",
  "--on-collision",
  "--kind",
]);

function normalizeValueArgs(args: readonly string[]): string[] {
  return args.flatMap(arg => {
    const split = arg.indexOf("=");
    return split > 0 && HUB_VALUE_OPTIONS.has(arg.slice(0, split))
      ? [arg.slice(0, split), arg.slice(split + 1)]
      : [arg];
  });
}

function takeRepeatedOption(args: string[], flag: string, usage: string, allowLeadingDash = false): string[] {
  const values: string[] = [];
  for (;;) {
    const index = args.indexOf(flag);
    if (index < 0) break;
    const value = args[index + 1];
    if (value === undefined || (!allowLeadingDash && value.startsWith("--"))) {
      throw new CliUsageError(`${flag} requires a value`, usage);
    }
    args.splice(index, 2);
    values.push(value);
  }
  return values;
}

function takePositional(args: string[]): string | undefined {
  const index = args.findIndex(arg => !arg.startsWith("-"));
  if (index < 0) return undefined;
  return args.splice(index, 1)[0];
}

function kindUsage(kind: CliHubKind): string {
  return [
    `Usage:`,
    `  ocx client ${kind} list [--json]`,
    `  ocx client ${kind} show <name|id> [--json]`,
    `  ocx client ${kind} add <name> [options] [--dry-run] [--overwrite] [--json]`,
    `  ocx client ${kind} on <name|id> [--client <id>] [--profile <id>] [--json]`,
    `  ocx client ${kind} off <name|id> [--client <id>] [--profile <id>] [--json]`,
    `  ocx client ${kind} remove <name|id> [--json]`,
  ].join("\n");
}

const IMPORT_USAGE = "Usage:\n  ocx client import <link> [--dry-run] [--on-collision <skip|overwrite|error>] [--json]\n  ocx client import --discard-draft [--json]";
const SHARE_USAGE = "Usage:\n  ocx client share <item> [--kind <mcp|skill|prompt>] [--json]";

function parseKeyValuePairs(entries: readonly string[], flag: string, usage: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of entries) {
    const sep = entry.indexOf("=");
    if (sep < 1) throw new CliUsageError(`${flag} requires KEY=VALUE`, usage);
    const key = entry.slice(0, sep).trim();
    const val = entry.slice(sep + 1);
    if (!key) throw new CliUsageError(`${flag} requires non-empty KEY`, usage);
    out[key] = val;
  }
  return out;
}

async function fetchHubItems(kind: string | undefined, deps: RuntimeApiDeps): Promise<readonly HubItemRow[]> {
  const path = kind ? `/api/hub/items?kind=${encodeURIComponent(kind)}` : "/api/hub/items";
  const payload = await runtimeRequest<HubItemsResponse>(path, { method: "GET" }, deps);
  if (!payload || !Array.isArray(payload.items)) {
    throw new Error("The running proxy sent an unexpected Hub item list.");
  }
  return payload.items;
}

async function resolveHubItem(
  selector: string,
  kind: string | undefined,
  deps: RuntimeApiDeps,
  usage: string,
): Promise<HubItemRow> {
  const items = await fetchHubItems(kind, deps);
  const byId = items.find(item => item.id === selector);
  if (byId) return byId;
  const byName = items.filter(item => item.name === selector);
  if (byName.length === 1) return byName[0]!;
  if (byName.length > 1) {
    const kinds = byName.map(item => item.kind).sort().join(", ");
    throw new CliUsageError(`Item "${selector}" matches multiple kinds (${kinds}); pass --kind`, usage);
  }
  throw new RuntimeApiError(`Hub item "${selector}" not found.`, 404, null);
}

function formatItemsTable(items: readonly HubItemRow[]): string[] {
  if (items.length === 0) return ["No Hub items found."];
  const nameWidth = Math.max(4, ...items.map(item => item.name.length)) + 2;
  const header = `${"NAME".padEnd(nameWidth)}KIND    ENABLED  TARGETS  SECRETS`;
  const rows = items.map(item => {
    const secretCount = (item.secretEnvKeys?.length ?? 0) + (item.secretHeaderKeys?.length ?? 0);
    const targetCount = item.targets?.length ?? 0;
    return `${terminalSafeText(item.name).padEnd(nameWidth)}${terminalSafeText(item.kind).padEnd(8)}${(item.enabled ? "on" : "off").padEnd(9)}${String(targetCount).padEnd(9)}${secretCount}`;
  });
  return [header, ...rows];
}

function formatItemDetail(item: HubItemRow): string[] {
  const lines = [
    `id: ${terminalSafeText(item.id)}`,
    `kind: ${terminalSafeText(item.kind)}`,
    `name: ${terminalSafeText(item.name)}`,
    `enabled: ${item.enabled ? "on" : "off"}`,
    `revision: ${item.revision}`,
  ];
  if (item.description) lines.push(`description: ${terminalSafeText(item.description)}`);
  if (item.secretEnvKeys && item.secretEnvKeys.length > 0) {
    lines.push(`envKeys: ${item.secretEnvKeys.map(terminalSafeText).join(", ")}`);
  }
  if (item.secretHeaderKeys && item.secretHeaderKeys.length > 0) {
    lines.push(`headerKeys: ${item.secretHeaderKeys.map(terminalSafeText).join(", ")}`);
  }
  for (const target of item.targets ?? []) {
    lines.push(`target ${terminalSafeText(target.clientId)}/${terminalSafeText(target.profileId)}: ${terminalSafeText(target.state)} (desired=${target.desiredEnabled ? "on" : "off"})`);
  }
  return lines;
}

function buildAddCandidate(kind: CliHubKind, name: string, args: string[], usage: string): HubImportCandidate {
  const description = integrationOption(args, "--description");
  if (kind === "mcp") {
    const command = integrationOption(args, "--command");
    const url = integrationOption(args, "--url");
    const cwd = integrationOption(args, "--cwd");
    const transport = integrationOption(args, "--transport") ?? (url ? "http" : "stdio");
    const cmdArgs = takeRepeatedOption(args, "--arg", usage, true);
    const envPairs = parseKeyValuePairs(takeRepeatedOption(args, "--env", usage), "--env", usage);
    const headerPairs = parseKeyValuePairs(takeRepeatedOption(args, "--header", usage), "--header", usage);
    const envKeys = takeRepeatedOption(args, "--env-key", usage);
    const headerKeys = takeRepeatedOption(args, "--header-key", usage);
    if (!command && !url) throw new CliUsageError("mcp add requires --command or --url", usage);
    const spec: Record<string, unknown> = { transport };
    if (command) spec.command = command;
    if (cmdArgs.length > 0) spec.args = cmdArgs;
    if (cwd) spec.cwd = cwd;
    if (url) spec.url = url;
    return {
      kind,
      name,
      ...(description !== undefined ? { description } : {}),
      spec,
      envSecrets: envPairs,
      headerSecrets: headerPairs,
      envKeys,
      headerKeys,
    };
  }
  const inlineContent = integrationOption(args, "--content");
  const filePath = integrationOption(args, "--file");
  if (inlineContent !== undefined && filePath !== undefined) {
    throw new CliUsageError("Pass either --content or --file, not both", usage);
  }
  const content = inlineContent ?? (filePath ? readFileSync(filePath, "utf8") : undefined);
  if (content === undefined) throw new CliUsageError(`${kind} add requires --content or --file`, usage);
  return {
    kind,
    name,
    ...(description !== undefined ? { description } : {}),
    spec: { format: kind === "skill" ? "skill-md" : "markdown", content },
  };
}

async function handleKindAdd(kind: CliHubKind, args: string[], deps: RuntimeApiDeps, usage: string): Promise<number> {
  const json = integrationFlag(args, "--json");
  const dryRun = integrationFlag(args, "--dry-run");
  const overwrite = integrationFlag(args, "--overwrite");
  const fromClient = integrationOption(args, "--from-client");
  const onCollision: HubImportCollisionPolicy = overwrite ? "overwrite" : "skip";

  let requestBody: Record<string, unknown>;
  if (fromClient) {
    rejectArgs(args, usage);
    requestBody = { clientIds: [fromClient], kind, onCollision, dryRun };
  } else {
    const name = takePositional(args);
    if (!name) throw new CliUsageError(`Name the ${kind} item to add (or pass --from-client <client>)`, usage);
    const candidate = buildAddCandidate(kind, name, args, usage);
    rejectArgs(args, usage);
    requestBody = { candidates: [candidate], onCollision, dryRun };
  }

  const result = await runtimeRequest<Record<string, unknown>>(
    "/api/hub/import",
    { method: "POST", body: JSON.stringify(requestBody) },
    deps,
  );
  const imported = Array.isArray(result.imported) ? result.imported.length : 0;
  const updated = Array.isArray(result.updated) ? result.updated.length : 0;
  const skipped = Array.isArray(result.skipped) ? result.skipped.length : 0;
  const collisions = Array.isArray(result.collisions) ? result.collisions.length : 0;
  const summary = dryRun
    ? [`Dry-run preview: ${collisions} collision(s). No Hub items or client files were modified.`]
    : [`Hub import complete: ${imported} imported, ${updated} updated, ${skipped} skipped (${collisions} collision(s)).`];
  printData(result, json, summary);
  return 0;
}

async function handleKindToggle(
  kind: CliHubKind,
  desiredEnabled: boolean,
  args: string[],
  deps: RuntimeApiDeps,
  usage: string,
): Promise<number> {
  const json = integrationFlag(args, "--json");
  const clientId = integrationOption(args, "--client");
  const profileId = integrationOption(args, "--profile");
  const selector = takePositional(args);
  rejectArgs(args, usage);
  if (!selector) throw new CliUsageError(`Name the ${kind} item to switch ${desiredEnabled ? "on" : "off"}`, usage);

  const item = await resolveHubItem(selector, kind, deps, usage);
  const planPayload = {
    itemIds: [item.id],
    desiredEnabled,
    ...(clientId ? { clientId } : {}),
    ...(profileId ? { profileId } : {}),
  };
  const plan = await runtimeRequest<HubPlanResponse>(
    "/api/hub/plan",
    { method: "POST", body: JSON.stringify(planPayload) },
    deps,
  );
  const applied = await runtimeRequest<Record<string, unknown>>(
    "/api/hub/apply",
    { method: "POST", body: JSON.stringify({ ...planPayload, planFingerprint: plan.planFingerprint }) },
    deps,
  );
  printData(applied, json, [
    `${terminalSafeText(kind)} "${terminalSafeText(item.name)}" switched ${desiredEnabled ? "on" : "off"} (fingerprint ${terminalSafeText(plan.planFingerprint.slice(0, 12))}).`,
  ]);
  return 0;
}

export async function handleClientHubKindCommand(
  kind: CliHubKind,
  rawArgs: string[],
  deps: RuntimeApiDeps = {},
): Promise<number> {
  const usage = kindUsage(kind);
  const args = normalizeValueArgs(rawArgs);
  const bare = args[0] === undefined || args[0].startsWith("-");
  const action = bare ? "list" : args.shift()!.toLowerCase();

  if (action === "list") {
    const json = integrationFlag(args, "--json");
    rejectArgs(args, usage);
    const items = await fetchHubItems(kind, deps);
    printData({ schema: "ocx.hub-items/1", kind, items }, json, formatItemsTable(items));
    return 0;
  }
  if (action === "show") {
    const json = integrationFlag(args, "--json");
    const selector = takePositional(args);
    rejectArgs(args, usage);
    if (!selector) throw new CliUsageError(`Name the ${kind} item to show`, usage);
    const item = await resolveHubItem(selector, kind, deps, usage);
    printData(item, json, formatItemDetail(item));
    return 0;
  }
  if (action === "add") return handleKindAdd(kind, args, deps, usage);
  if (action === "on") return handleKindToggle(kind, true, args, deps, usage);
  if (action === "off") return handleKindToggle(kind, false, args, deps, usage);
  if (action === "remove") {
    const json = integrationFlag(args, "--json");
    const selector = takePositional(args);
    rejectArgs(args, usage);
    if (!selector) throw new CliUsageError(`Name the ${kind} item to remove`, usage);
    const item = await resolveHubItem(selector, kind, deps, usage);
    const result = await runtimeRequest<Record<string, unknown>>(
      `/api/hub/items/${encodeURIComponent(item.id)}`,
      { method: "DELETE" },
      deps,
    );
    printData(result, json, [`Removed ${terminalSafeText(kind)} "${terminalSafeText(item.name)}" (${terminalSafeText(item.id)}).`]);
    return 0;
  }
  throw new CliUsageError(`Unknown ${kind} action "${action}"`, usage);
}

export async function handleClientImportCommand(
  rawArgs: string[],
  deps: RuntimeApiDeps = {},
): Promise<number> {
  const args = normalizeValueArgs(rawArgs);
  const json = integrationFlag(args, "--json");
  const dryRun = integrationFlag(args, "--dry-run");
  const discardDraft = integrationFlag(args, "--discard-draft");
  const onCollisionRaw = integrationOption(args, "--on-collision");
  if (onCollisionRaw !== undefined && onCollisionRaw !== "skip" && onCollisionRaw !== "overwrite" && onCollisionRaw !== "error") {
    throw new CliUsageError("--on-collision must be skip, overwrite, or error", IMPORT_USAGE);
  }

  if (discardDraft) {
    if (dryRun) throw new CliUsageError("--discard-draft cannot be combined with --dry-run", IMPORT_USAGE);
    rejectArgs(args, IMPORT_USAGE);
    const result = await runtimeRequest<Record<string, unknown>>(
      "/api/hub/link/draft",
      { method: "DELETE" },
      deps,
    );
    printData(result, json, [result.cleared ? "Discarded active Hub import draft." : "No active Hub import draft."]);
    return 0;
  }

  const link = takePositional(args);
  rejectArgs(args, IMPORT_USAGE);
  if (!link) throw new CliUsageError("Provide an ocx://v1/import?data=... link (or --discard-draft)", IMPORT_USAGE);

  const preview = await runtimeRequest<HubLinkPreviewResponse>(
    "/api/hub/link/preview",
    { method: "POST", body: JSON.stringify({ link }) },
    deps,
  );

  if (dryRun) {
    await runtimeRequest<Record<string, unknown>>("/api/hub/link/draft", { method: "DELETE" }, deps);
    const out = { dryRun: true, ...preview, draftCleared: true };
    printData(out, json, [
      `Dry-run preview (${preview.items.length} item(s), ${preview.collisions.length} collision(s), fingerprint ${terminalSafeText(preview.previewFingerprint.slice(0, 12))}).`,
      ...preview.items.map(item => `  ${terminalSafeText(item.kind)}/${terminalSafeText(item.name)} (desired=off)`),
    ]);
    return 0;
  }

  const confirmed = await runtimeRequest<Record<string, unknown>>(
    "/api/hub/link/confirm",
    {
      method: "POST",
      body: JSON.stringify({
        fingerprint: preview.previewFingerprint,
        ...(onCollisionRaw ? { onCollision: onCollisionRaw } : {}),
      }),
    },
    deps,
  );
  const imported = Array.isArray(confirmed.imported) ? confirmed.imported.length : 0;
  const skipped = Array.isArray(confirmed.skipped) ? confirmed.skipped.length : 0;
  printData(confirmed, json, [
    `Imported ${imported} Hub item(s) with desired=off across all clients (${skipped} skipped).`,
  ]);
  return 0;
}

export async function handleClientShareCommand(
  rawArgs: string[],
  deps: RuntimeApiDeps = {},
): Promise<number> {
  const args = normalizeValueArgs(rawArgs);
  const json = integrationFlag(args, "--json");
  const kind = integrationOption(args, "--kind");
  const selector = takePositional(args);
  rejectArgs(args, SHARE_USAGE);
  if (!selector) throw new CliUsageError("Name the Hub item (id or name) to share", SHARE_USAGE);

  const item = await resolveHubItem(selector, kind, deps, SHARE_USAGE);
  const shared = await runtimeRequest<HubShareResponse>(
    `/api/hub/items/${encodeURIComponent(item.id)}/share`,
    { method: "GET" },
    deps,
  );
  printData(shared, json, [terminalSafeText(shared.link)]);
  return 0;
}
