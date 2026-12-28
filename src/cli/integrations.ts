import {
  CliUsageError,
  RuntimeApiError,
  csv,
  printData,
  rejectArgs,
  runCliAction,
  runtimeBaseUrl,
  runtimeRequest,
  summaryLines,
  takeBooleanOption,
  takeFlag,
  takeOption,
  type RuntimeApiDeps,
} from "./runtime-api";
import { clientTarget, integrationFingerprint, integrationFlag, integrationOption, sendClientRequest, validateClientProfile, type ClientOutput } from "./integration-input";
import type { LinkChildContext } from "./link-child";
import { fileClientRequest, fileClientsRequest, fileHistoryRequest, fileRestoreRequest, fileSwitchRequest } from "../integrations/client-contract";
import { EXPORT_CLIENT_IDS, ROUTE_CLIENT_IDS } from "../clients/client-ids";
import { asideProfileRecoveryLines } from "./aside-profile-recovery";
import { CLAUDE_CLASSIFIER_EFFORTS, isClaudeClassifierEffort } from "../claude/classifier-routing";
import type { IntegrationClientId } from "../integrations/registry";
import type { RouteToDeps } from "./route-to";

const CLAUDE_USAGE = `Usage:
  ocx claude config [status] [--json]
  ocx claude config set [--enabled <on|off>] [--auth-mode <auto|proxy|subscription>]
      [--system-env <on|off>] [--fast-mode <on|off>] [--auto-context <on|off>]
      [--compact-window <tokens|default>] [--context-accounting <1m|200k>] [--inject-agents <on|off>]
      [--native-passthrough <on|off>] [--small-fast-model <id|->] [--model-map <from=to,from=to|->]
      [--classifier-model <id|->] [--classifier-fallbacks <id,id|->] [--classifier-stage1 <id|native|->]
      [--classifier-effort <none|minimal|low|medium|high|xhigh|max|->]
      [--classifier-stage1-effort <none|minimal|low|medium|high|xhigh|max|->]
      [--blocked-skills <name,name|->] [--web-model <id|->] [--web-backend <openai|anthropic|xai|gemini|exa|->]
      [--vision-model <id|->] [--vision-backend <openai|anthropic|->] [--json]
  ocx claude config set --first-party <on|off> [--json]
  ocx claude config set --tier-model <opus|sonnet|haiku|fable>=<model|-> [--tier-model ...] [--yes] [--json]
  ocx claude config tier-defaults [--yes [--plan-fingerprint <token>]] [--json]
  --tier-model and tier-defaults show the change and write only with --yes.`;

const GROK_USAGE = `Usage:
  ocx grok [status] [--json]
  ocx grok <exclude|include|set> <model,model...> [--json]
  ocx grok clear [--json]
  ocx grok apply [--json]`;

const CLIENT_USAGE = `Usage:
  ocx integration client [status] [--client <id>] [--profile <id>] [--json]
  ocx integration client <enable|disable> --client <id> [--profile <id>] [--overwrite-conflict] [--json]
  ocx integration client history [--client <id>] [--profile <id>] [--json]
  ocx integration client restore --op <opId> [--client <aside|hermes> --profile <id>] [--confirm-drift] [--json]
  ocx integration client preview --client <id> --operation <apply|overwrite|disable> [--profile <id>] [--json]
  ocx integration client restore --op <opId> --preview [--client <aside|hermes> --profile <id>] [--confirm-drift] [--json]
  ocx integration client history remove --op <opId> --yes [--client <aside|hermes>] [--profile <id>] [--json]
  ocx integration client <on|off|recover> <id> [--profile <id>] [--json]
  ocx integration client profiles <aside|hermes> [--json]
  ocx integration client doctor [<id>] [--profile <id>] [--retry] [--json]
  ocx integration client sync --client aside [--json]
  enable/disable/restore accept --plan-fingerprint <token>; bound Aside operations require one profile.
  Droid enable/preview accept repeatable --reasoning-default <model=effort> or --clear-reasoning-defaults.
  Hermes/Command Code enable and apply/overwrite preview accept --model-names <alias|routed>.
  --profile selects one Aside account-backed profile or one Hermes profile by name.
  Omitted Aside toggles affect all profiles; without it Hermes means its default profile.
  Every subcommand also works as ocx client <subcommand>.`;

function parseMap(raw: string): Record<string, string> {
  if (raw === "-") return {};
  const map: Record<string, string> = {};
  for (const pair of raw.split(",")) {
    const index = pair.indexOf("=");
    if (index <= 0 || index === pair.length - 1) throw new CliUsageError(`invalid model map entry "${pair}"; use from=to`, CLAUDE_USAGE);
    map[pair.slice(0, index).trim()] = pair.slice(index + 1).trim();
  }
  return map;
}

export async function handleClaudeConfigCommand(argv: string[], deps: RuntimeApiDeps = {}): Promise<number> {
  return runCliAction(async () => {
    const args = [...argv];
    const action = (args.shift() ?? "status").toLowerCase();
    const wantsJson = takeFlag(args, "--json");
    if (action === "status" || action === "show") {
      rejectArgs(args, CLAUDE_USAGE);
      const result = await runtimeRequest("/api/claude-code", {}, deps);
      printData(result, wantsJson, summaryLines(result));
      return;
    }
    if (action === "tier-defaults") {
      const { claudeTierDefaults } = await import("./claude-tier-models");
      return await claudeTierDefaults(args, wantsJson, deps, CLAUDE_USAGE);
    }
    if (action !== "set") throw new CliUsageError(`unknown Claude config command ${action}`, CLAUDE_USAGE);
    if (args.includes("--tier-model") || args.includes("--yes")) {
      const { setTierModels, takeTierModels } = await import("./claude-tier-models");
      const confirmed = takeFlag(args, "--yes");
      const tierModels = takeTierModels(args, CLAUDE_USAGE);
      if (!tierModels) throw new CliUsageError("--yes confirms only --tier-model", CLAUDE_USAGE);
      if (args.length > 0) throw new CliUsageError("--tier-model must be set on its own, with only --yes and --json beside it", CLAUDE_USAGE);
      return await setTierModels(tierModels, confirmed, wantsJson, deps);
    }
    const body: Record<string, unknown> = {};
    const enabled = takeBooleanOption(args, "--enabled");
    const firstParty = takeBooleanOption(args, "--first-party");
    const authMode = takeOption(args, "--auth-mode");
    const systemEnv = takeBooleanOption(args, "--system-env");
    const fastMode = takeBooleanOption(args, "--fast-mode");
    const autoContext = takeBooleanOption(args, "--auto-context");
    const compact = takeOption(args, "--compact-window");
    const accounting = takeOption(args, "--context-accounting");
    const injectAgents = takeBooleanOption(args, "--inject-agents");
    const nativePassthrough = takeBooleanOption(args, "--native-passthrough");
    const smallFastModel = takeOption(args, "--small-fast-model");
    const modelMap = takeOption(args, "--model-map");
    const classifierModel = takeOption(args, "--classifier-model");
    const classifierFallbacks = takeOption(args, "--classifier-fallbacks");
    const classifierStage1 = takeOption(args, "--classifier-stage1");
    const classifierEffort = takeOption(args, "--classifier-effort");
    const classifierStage1Effort = takeOption(args, "--classifier-stage1-effort");
    const blockedSkills = takeOption(args, "--blocked-skills");
    const webModel = takeOption(args, "--web-model");
    const webBackend = takeOption(args, "--web-backend");
    const visionModel = takeOption(args, "--vision-model");
    const visionBackend = takeOption(args, "--vision-backend");
    rejectArgs(args, CLAUDE_USAGE);
    if (enabled !== undefined) body.enabled = enabled;
    if (authMode !== undefined) body.authMode = authMode;
    if (systemEnv !== undefined) body.systemEnv = systemEnv;
    if (fastMode !== undefined) body.fastMode = fastMode;
    if (autoContext !== undefined) body.autoContext = autoContext;
    if (compact !== undefined) {
      if (compact === "default" || compact === "-") body.autoCompactWindow = null;
      else {
        const value = Number(compact.replace(/[_,]/g, ""));
        if (!Number.isInteger(value) || value <= 0) throw new CliUsageError("--compact-window must be a positive integer or default", CLAUDE_USAGE);
        body.autoCompactWindow = value;
      }
    }
    if (accounting !== undefined) {
      const value = accounting.toLowerCase();
      if (value !== "1m" && value !== "200k") throw new CliUsageError("--context-accounting must be 1m or 200k", CLAUDE_USAGE);
      body.contextAccounting = value;
    }
    if (injectAgents !== undefined) body.injectAgents = injectAgents;
    if (nativePassthrough !== undefined) body.nativePassthrough = nativePassthrough;
    if (smallFastModel !== undefined) body.smallFastModel = smallFastModel === "-" ? "" : smallFastModel;
    if (modelMap !== undefined) body.modelMap = parseMap(modelMap);
    if (classifierModel !== undefined) body.classifierModel = classifierModel === "-" ? "" : classifierModel;
    if (classifierFallbacks !== undefined) body.classifierFallbacks = classifierFallbacks === "-" ? null : csv(classifierFallbacks);
    if (classifierStage1 !== undefined) body.classifierStage1 = classifierStage1 === "-" ? null : classifierStage1;
    if (classifierEffort !== undefined) {
      if (classifierEffort === "-") body.classifierEffort = null;
      else {
        const value = classifierEffort.trim().toLowerCase();
        if (!isClaudeClassifierEffort(value)) {
          throw new CliUsageError(`--classifier-effort must be one of ${CLAUDE_CLASSIFIER_EFFORTS.join(", ")} or -`, CLAUDE_USAGE);
        }
        body.classifierEffort = value;
      }
    }
    if (classifierStage1Effort !== undefined) {
      if (classifierStage1Effort === "-") body.classifierStage1Effort = null;
      else {
        const value = classifierStage1Effort.trim().toLowerCase();
        if (!isClaudeClassifierEffort(value)) {
          throw new CliUsageError(`--classifier-stage1-effort must be one of ${CLAUDE_CLASSIFIER_EFFORTS.join(", ")} or -`, CLAUDE_USAGE);
        }
        body.classifierStage1Effort = value;
      }
    }
    if (blockedSkills !== undefined) body.blockedSkills = blockedSkills === "-" ? null : csv(blockedSkills);
    const sidecar = (model: string | undefined, backend: string | undefined): Record<string, unknown> | undefined => {
      if (model === undefined && backend === undefined) return undefined;
      const result: Record<string, unknown> = {};
      if (model !== undefined) result.model = model === "-" ? "" : model;
      if (backend !== undefined) result.backend = backend === "-" ? null : backend;
      return result;
    };
    const web = sidecar(webModel, webBackend);
    const vision = sidecar(visionModel, visionBackend);
    if (web) body.webSearchSidecar = web;
    if (vision) body.visionSidecar = vision;
    if (firstParty !== undefined) {
      if (Object.keys(body).length > 0) {
        throw new CliUsageError("--first-party must be set on its own (it writes Claude Code's settings file immediately)", CLAUDE_USAGE);
      }
      body.cliFirstParty = firstParty;
    }
    if (Object.keys(body).length === 0) throw new CliUsageError("at least one Claude setting is required", CLAUDE_USAGE);
    let writeDeps = deps;
    if (nativePassthrough !== undefined) {
      writeDeps = { ...deps, baseUrl: await runtimeBaseUrl(deps) };
      const current = await runtimeRequest<{ nativePassthrough?: unknown }>(
        "/api/claude-code", { redirect: "error" }, writeDeps,
      );
      if (typeof current?.nativePassthrough !== "boolean") {
        throw new Error("The running proxy does not report support for --native-passthrough. Upgrade the proxy and retry. No settings were sent.");
      }
    }
    const result = await runtimeRequest<{ nativePassthrough?: unknown; warnings?: unknown }>(
      "/api/claude-code",
      { method: "PUT", body: JSON.stringify(body), redirect: nativePassthrough === undefined ? undefined : "error" },
      writeDeps,
    );
    if (nativePassthrough !== undefined && result?.nativePassthrough !== nativePassthrough) {
      throw new Error("The running proxy did not confirm --native-passthrough. Check the setting with `ocx claude config status`.");
    }
    const { warnings } = result;
    const retained = Array.isArray(warnings) && warnings.includes("shared_proxy_retained");
    printData(result, wantsJson, [
      "Claude Code settings updated.",
      // The route kept the shared proxy env because Claude Desktop may still rely on it. Say so,
      // or an operator who turned first-party off believes the local interception is gone.
      ...(retained ? ["Warning: Claude Desktop still uses the shared proxy settings. Run `ocx claude desktop apply --gateway` to release them."] : []),
    ]);
  });
}

type GrokState = Record<string, unknown> & { excluded?: string[] };

export async function handleGrokCommand(argv: string[], deps: RuntimeApiDeps = {}): Promise<number> {
  return runCliAction(async () => {
    const args = [...argv];
    const action = (args.shift() ?? "status").toLowerCase();
    const wantsJson = takeFlag(args, "--json");
    if (action === "status" || action === "show") {
      rejectArgs(args, GROK_USAGE);
      const result = await runtimeRequest("/api/grok", {}, deps);
      printData(result, wantsJson, summaryLines(result));
      return;
    }
    if (action === "apply") {
      rejectArgs(args, GROK_USAGE);
      const result = await runtimeRequest("/api/grok/apply", { method: "POST" }, deps);
      printData(result, wantsJson, [String((result as Record<string, unknown>).message ?? "Grok configuration applied.")]);
      return;
    }
    let excluded: string[];
    if (action === "clear") excluded = [];
    else if (["exclude", "include", "set"].includes(action)) {
      const raw = args.shift();
      if (!raw) throw new CliUsageError("comma-separated models are required", GROK_USAGE);
      const requested = csv(raw) ?? [];
      if (action === "set") excluded = requested;
      else {
        const state = await runtimeRequest<GrokState>("/api/grok", {}, deps);
        const current = new Set(state.excluded ?? []);
        for (const model of requested) action === "exclude" ? current.add(model) : current.delete(model);
        excluded = [...current].sort();
      }
    } else throw new CliUsageError(`unknown Grok command ${action}`, GROK_USAGE);
    rejectArgs(args, GROK_USAGE);
    const result = await runtimeRequest("/api/grok/selection", { method: "PUT", body: JSON.stringify({ excluded }) }, deps);
    printData(result, wantsJson, [`Grok exclusions: ${excluded.join(", ") || "none"}`]);
  });
}

/** The Raycast-only block the single-client route adds; see IntegrationStateEnvelope. */
interface RaycastStatusBlock {
  plan: string;
  aiDirPresent: boolean;
}

function raycastBlock(result: unknown): RaycastStatusBlock | null {
  if (!result || typeof result !== "object") return null;
  const block = (result as { raycast?: unknown }).raycast;
  if (!block || typeof block !== "object") return null;
  const { plan, aiDirPresent } = block as Partial<RaycastStatusBlock>;
  return typeof plan === "string" && typeof aiDirPresent === "boolean" ? { plan, aiDirPresent } : null;
}

/**
 * Text view of one client's status.
 *
 * Raycast carries an extra block, and the generic summary would print it as
 * three dotted keys. A `current` file that Raycast ignores for want of a Pro
 * subscription is the one fact this view must not bury, so `plan` gets its own
 * line and a missing `ai` folder gets the instruction that creates it.
 */
function singleClientStatusLines(result: unknown): string[] {
  const normalized = result && typeof result === "object" && typeof (result as { unifiedState?: unknown }).unifiedState === "string"
    ? Object.fromEntries(Object.entries(result as Record<string, unknown>).filter(([key]) => key !== "state"))
    : result;
  const raycast = raycastBlock(result);
  if (!raycast) {
    const aside = (normalized as { clientId?: unknown } | null)?.clientId === "aside";
    return [...summaryLines(normalized), ...(aside ? asideProfileRecoveryLines([result]) : [])];
  }
  const rest = Object.fromEntries(Object.entries(normalized as Record<string, unknown>).filter(([key]) => key !== "raycast"));
  const lines = [...summaryLines(rest), `plan: ${raycast.plan}`];
  if (!raycast.aiDirPresent) {
    lines.push('On macOS or Windows, open Raycast → Settings → AI → "Reveal Providers Config" once so the ai folder exists.');
  }
  return lines;
}

/**
 * The headless half of the client-integration toggle.
 *
 * Every safety property lives behind the management API — ownership, the
 * pre-write snapshot, the journal, the drift refusal — so this command is a
 * thin caller and deliberately re-implements none of it. That is also why
 * `restore` surfaces the drift refusal as an error telling the user to pass
 * `--confirm-drift` rather than retrying on their behalf: replacing edits a
 * user made after the snapshot is exactly the decision they have to make.
 */
export async function handleClientIntegrationCommand(
  argv: string[],
  deps: RuntimeApiDeps = {},
  expectedClientId?: IntegrationClientId,
  output: ClientOutput = {},
): Promise<number> {
  if (expectedClientId !== undefined && argv.some(arg => ["--client", "--profile"].some(flag => arg === flag || arg.startsWith(`${flag}=`)))) {
    return runCliAction(async () => { throw new CliUsageError("client-specific restore does not accept --client or --profile", CLIENT_USAGE); });
  }
  if ((argv[0] === "history" || argv[0] === "journal") && argv[1] === "remove") {
    const { handleIntegrationJournalRemove } = await import("./integration-journal");
    return handleIntegrationJournalRemove(argv.slice(2), deps, output);
  }
  if (argv[0] === "sync") {
    const { handleIntegrationAsideSync } = await import("./integration-aside-sync");
    return handleIntegrationAsideSync(argv.slice(1), deps);
  }
  // Enable and disable are the Home's own decision, like the dashboard toggle: the server records
  // it so ocx sync keeps it, and linked Children keep their defaults (ocx route to <client> on|off
  // changes those). On a Child the Home decides, so a plain toggle goes to route-to, which refuses
  // and prints the Home command.
  const toggle = ["enable", "disable"].includes(argv[0] ?? "");
  if (toggle && !hasOption(argv, ["--preview"])) {
    const { readLinkChildContext } = await import("./link-child");
    const child = ((deps as RouteToDeps).readChildContext ?? readLinkChildContext)();
    // The older spelling leaves these options of a routed client to the general refusal of a Child.
    const plain = !hasOption(argv, ["--plan-fingerprint", ...HOME_FILE_OPTIONS]);
    if (child && (plain || output.serverPayload || outsideRemoteLink(namedClient(argv)))) return runCliAction(() => switchOnChild(argv, child, deps));
  }
  if (argv[0] === "preview" || argv.some(arg => ["--preview", "--plan-fingerprint", "--reasoning-default", "--clear-reasoning-defaults", "--model-names"]
    .some(flag => arg === flag || arg.startsWith(`${flag}=`)))) {
    const { handleIntegrationPreviewCommand } = await import("./integration-preview");
    const code = await handleIntegrationPreviewCommand(argv, deps, expectedClientId, output);
    if (code === 0 && toggle && childrenHaveOwnDefault(argv)) console.error(HOME_ONLY_NOTE);
    return code;
  }
  return runCliAction(async () => {
    const args = [...argv];
    const action = (args.shift() ?? "status").toLowerCase();
    const wantsJson = takeFlag(args, "--json");
    const profile = takeOption(args, "--profile");

    if (action === "status" || action === "show" || action === "list") {
      const client = takeOption(args, "--client");
      validateClientProfile(profile, client, CLIENT_USAGE);
      rejectArgs(args, CLIENT_USAGE);
      const request = client ? fileClientRequest(clientTarget(client, profile)) : fileClientsRequest();
      const result = await sendClientRequest(request, deps, {}, { readTimeoutMs: 10_000 });
      const rows = (result as { clients?: Array<Record<string, unknown>> }).clients;
      const profiles = (result as { profiles?: Array<Record<string, unknown>> }).profiles;
      const aggregateState = (result as { unifiedState?: unknown }).unifiedState;
      const aggregateLines = typeof aggregateState === "string" ? [`Aside aggregate: ${aggregateState}`] : [];
      printData(result, wantsJson, profiles
        ? profiles.length > 0
          ? [
            ...aggregateLines,
            ...profiles.map(row => `${String(row.profileId)}  ${String(row.name ?? "Aside")}: ${row.enabled ? "on" : "off"} (${String(row.unifiedState ?? row.state)})${row.current ? " [current]" : ""}`),
            ...asideProfileRecoveryLines(profiles),
          ]
          : [...aggregateLines, String((result as { error?: string }).error ?? "No Aside profiles found.")]
        : rows
        /*
         * `supersededBy` is named here and not only in the single-client view
         * because this list is where a user looks to see that everything is
         * connected, and "current" alone is exactly the reassurance that hid a
         * client reading a file opencodex does not write.
         */
        ? rows.map(row => `${String(row.clientId)}: ${String(row.unifiedState ?? row.state)}${row.installed === false ? " (not installed)" : ""}${row.supersededBy ? " (client reads another file)" : ""}`)
        : singleClientStatusLines(result));
      return;
    }

    if (action === "history" || action === "journal") {
      const client = takeOption(args, "--client");
      validateClientProfile(profile, client, CLIENT_USAGE);
      rejectArgs(args, CLIENT_USAGE);
      const result = await sendClientRequest(fileHistoryRequest(clientTarget(client || undefined, profile)), deps);
      const operations = (result as { operations?: Array<Record<string, unknown>> }).operations ?? [];
      printData(result, wantsJson, operations.length === 0
        ? ["No integration operations recorded yet."]
        : operations.map(row => {
          // `snapshot` is resolved against the disk by the route, so "expired"
          // here means the bytes are genuinely gone, not merely old.
          const backup = row.snapshot === "expired" ? "backup expired" : `op ${String(row.opId)}`;
          const owner = row.profileId === undefined ? String(row.clientId) : `${String(row.clientId)}:${String(row.profileId)}`;
          return `${String(row.at)}  ${owner}  ${String(row.kind)}  (${backup})`;
        }));
      return;
    }

    if (action === "restore") {
      const opId = takeOption(args, "--op");
      const confirmDrift = takeFlag(args, "--confirm-drift");
      const client = takeOption(args, "--client");
      validateClientProfile(profile, client, CLIENT_USAGE);
      if (client !== undefined && profile === undefined) throw new CliUsageError("restore --client requires --profile", CLIENT_USAGE);
      rejectArgs(args, CLIENT_USAGE);
      if (!opId) throw new CliUsageError("--op <opId> is required", CLIENT_USAGE);
      const request = fileRestoreRequest(clientTarget(client, profile), { opId, confirmDrift, ...(expectedClientId === undefined ? {} : { expectedClientId }) });
      const result = await sendClientRequest(request, deps, expectedClientId === undefined ? {} : { redirect: "error" });
      printData(result, wantsJson, [String((result as Record<string, unknown>).message ?? "Restored.")]);
      return;
    }

    if (action !== "enable" && action !== "disable") {
      throw new CliUsageError(`unknown client integration command ${action}`, CLIENT_USAGE);
    }
    const client = takeOption(args, "--client");
    validateClientProfile(profile, client, CLIENT_USAGE);
    /*
     * The conflict escape hatch, spelled the way `restore --confirm-drift` is: the
     * refusal is the default and the waiver has to be typed.
     *
     * Without it the dashboard could resolve a conflict and the CLI could not,
     * which strands exactly the user who cannot open a browser -- an SSH session,
     * or an agent driving the proxy. That dead end is the reason the overwrite
     * path exists at all.
     */
    const overwriteConflict = takeFlag(args, "--overwrite-conflict");
    rejectArgs(args, CLIENT_USAGE);
    if (!client) throw new CliUsageError("--client <id> is required", CLIENT_USAGE);
    /*
     * Refused here rather than forwarded. The route answers 400 for this pair, but
     * a local usage error names the flag that is wrong, where the route's reply
     * arrives as a generic failed request.
     */
    if (overwriteConflict && action === "disable") {
      throw new CliUsageError("--overwrite-conflict applies only to enable", CLIENT_USAGE);
    }
    const result = await sendClientRequest(fileSwitchRequest(clientTarget(client, profile), { enabled: action === "enable", overwriteConflict }), deps);
    const batch = result as { ok?: boolean; message?: string; results?: Array<Record<string, unknown>> };
    printData(result, wantsJson, batch.results
      ? batch.results.map(row => `aside:${String(row.profileId)}  ${String(row.message ?? (row.ok ? "updated" : "refused"))}${row.residual === true ? " Recovery did not finish." : ""}${typeof row.snapshotPath === "string" ? ` Backup: ${row.snapshotPath}` : ""}`)
      : output.serverPayload ? [switchLine(result, client, profile, action === "enable")]
      : [String(batch.message ?? `${client} ${action}d.`)]);
    if (batch.ok === false) throw new RuntimeApiError(batch.message ?? "Some Aside profiles could not be updated", 207, result);
    if (childrenHaveOwnDefault(argv)) console.error(HOME_ONLY_NOTE);
  });
}

/** What the switch did. The server's own message is a bare "ok". */
function switchLine(result: unknown, client: string, profile: string | undefined, on: boolean): string {
  const { changed, opId } = result as { changed?: unknown; opId?: unknown };
  const name = profile === undefined ? client : `${client} (${profile})`;
  if (changed === false) return `${name}: already ${on ? "connected" : "disconnected"}.`;
  return `${name}: ${on ? "connected" : "disconnected"}.${typeof opId === "string" ? ` To undo: ocx client restore --op ${opId}${profile === undefined ? "" : ` --client ${client} --profile ${profile}`}` : ""}`;
}

const hasOption = (argv: readonly string[], flags: readonly string[]): boolean =>
  argv.some(arg => flags.some(flag => arg === flag || arg.startsWith(`${flag}=`)));
const namedClient = (argv: readonly string[]): string | undefined =>
  argv.find((_, index) => argv[index - 1] === "--client") ?? argv.find(arg => arg.startsWith("--client="))?.slice("--client=".length);

/** Clients with a managed file that Remote Link's route intent does not name, so no Child has a setting for them. */
const outsideRemoteLink = (client: string | undefined): client is string =>
  (EXPORT_CLIENT_IDS as readonly unknown[]).includes(client) && !(ROUTE_CLIENT_IDS as readonly unknown[]).includes(client);

/** Options of a switch that ocx route to has no words for, because they belong to the Home's own file. */
const HOME_FILE_OPTIONS = ["--profile", "--reasoning-default", "--clear-reasoning-defaults"];

/** Model IDs may hold characters a shell expands, such as the brackets of a context suffix. */
const shellWord = (word: string): string => /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;

/** Always refuses, with a command that works on the Home: for this Child where it has a setting, else for the Home itself. */
async function switchOnChild(argv: readonly string[], child: LinkChildContext, deps: RuntimeApiDeps): Promise<void> {
  const [verb, ...args] = argv;
  const client = integrationOption(args, "--client");
  if (!client) throw new CliUsageError("--client <id> is required", CLIENT_USAGE);
  const bound = hasOption(argv, ["--plan-fingerprint"]);
  const outside = outsideRemoteLink(client);
  const ownFile = outside || hasOption(argv, HOME_FILE_OPTIONS);
  if (bound || ownFile) (await import("./integration-preview")).parseIntegrationIntent([...argv]);
  integrationFingerprint(args);
  const state = verb === "enable" ? "on" : "off";
  if (!ownFile) return (await import("./route-to")).routeToAction([client, state, ...args], deps);
  integrationFlag(args, "--json");
  const { linkChildRefusal } = await import("./link-child");
  const command = ["ocx client", state, client, ...args.map(shellWord)].join(" ");
  throw new RuntimeApiError([
    linkChildRefusal(child),
    `${outside ? `Remote Link does not set up ${client} on a Child.` : "These options change the Home's own file, not this Child's."} To switch it for the Home itself, run on the Home: ${command}`,
    ...(bound ? ["A preview counts only on the machine it was made on. Make it again there first, with --preview."] : []),
  ].join("\n"), 409, null);
}

/** Of Hermes, Remote Link routes only the default profile. */
function childrenHaveOwnDefault(argv: readonly string[]): boolean {
  const args = [...argv];
  const profile = integrationOption(args, "--profile");
  const client = integrationOption(args, "--client");
  return !(client === "hermes" && profile !== undefined && profile !== "default") && !outsideRemoteLink(client);
}

const HOME_ONLY_NOTE = "This changed this machine only; linked Children keep their route defaults (ocx route to <client> on|off changes those).";

export const INTEGRATION_USAGE = { claude: CLAUDE_USAGE, grok: GROK_USAGE, client: CLIENT_USAGE };

const ZCODE_USAGE = `Usage:
  ocx zcode [status] [--json]
  ocx zcode <enable|disable> [--json]
  ocx zcode history [--json]
  ocx zcode restore --op <opId> [--confirm-drift] [--json]`;

/**
 * Thin alias over the client-integration surface for ZCode (Z.ai's desktop
 * client). ZCode is a GUI app with no launch surface to wrap, so unlike
 * `ocx mcode` there is no exec step: connecting the managed provider block is
 * the whole integration, and every safety property (ownership, snapshots,
 * journal, drift refusal) stays behind the shared management API. ZCode reads
 * its config at startup, so enable/disable print a restart reminder.
 */
export async function handleZcodeCommand(argv: string[], deps: RuntimeApiDeps = {}): Promise<number> {
  const args = [...argv];
  // Find the first non-flag token so `ocx zcode --json enable` still enables.
  const verbIndex = args.findIndex(arg => !arg.startsWith("-"));
  const action = (verbIndex === -1 ? "status" : args[verbIndex]).toLowerCase();
  const known = ["status", "show", "list", "enable", "disable", "history", "journal", "restore"];
  if (!known.includes(action)) {
    console.error(`unknown zcode command ${action}`);
    console.error(ZCODE_USAGE);
    return 2;
  }
  const rest = verbIndex === -1 ? args : [...args.slice(0, verbIndex), ...args.slice(verbIndex + 1)];
  // `restore` addresses an operation id, not a client, so nothing is injected.
  const forwarded = action === "restore" ? [action, ...rest] : [action, ...rest, "--client", "zcode"];
  const code = await handleClientIntegrationCommand(forwarded, deps);
  if (code === 0 && (action === "enable" || action === "disable")) {
    console.error("Restart ZCode to pick up the provider change.");
  }
  return code;
}

export async function handleClaudeInterceptCommand(argv: string[], deps: RuntimeApiDeps = {}): Promise<number> {
  return runCliAction(async () => {
    const args = [...argv];
    const action = args.shift();
    const wantsJson = takeFlag(args, "--json");
    const usage = "Usage: ocx claude intercept start [--json]";
    rejectArgs(args, usage);
    if (action !== "start") throw new CliUsageError("Expected start", usage);
    const result = await runtimeRequest("/api/claude-intercept/start", { method: "POST" }, deps);
    printData(result, wantsJson, summaryLines(result));
  });
}

const COMMANDCODE_USAGE = "Usage: ocx commandcode [status|show|list|enable|disable|history|journal|restore] [--json]";

export async function handleCommandcodeCommand(argv: string[], deps: RuntimeApiDeps = {}): Promise<number> {
  const args = [...argv];
  const verbIndex = args.findIndex(arg => !arg.startsWith("-"));
  const action = (verbIndex === -1 ? "status" : args[verbIndex]).toLowerCase();
  const known = ["status", "show", "list", "enable", "disable", "history", "journal", "restore"];
  if (!known.includes(action)) {
    console.error(`unknown commandcode command ${action}`);
    console.error(COMMANDCODE_USAGE);
    return 2;
  }
  const rest = verbIndex === -1 ? args : [...args.slice(0, verbIndex), ...args.slice(verbIndex + 1)];
  const forwarded = action === "restore" ? [action, ...rest] : [action, ...rest, "--client", "commandcode"];
  const code = await handleClientIntegrationCommand(forwarded, deps, action === "restore" ? "commandcode" : undefined);
  if (code === 0 && (action === "enable" || action === "disable")) {
    console.error("Command Code reads providers on startup.");
  }
  return code;
}
