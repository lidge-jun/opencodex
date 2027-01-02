/**
 * `ocx export --client <id>` — print a client config for the live proxy.
 *
 * The accepted clients span five formats. The accepted list is `EXPORT_CLIENT_IDS`, not
 * this comment: OpenCode, Pi, Prime, Aside, ZCode, omo and Kilo are JSON; OMP,
 * Hermes, gjc, DSH, MiniMax Code and Raycast are YAML; OpenClaw is JSON5; Kimi
 * is TOML.
 *
 * Two consumers, one payload (devlog 260731_client_config_export/020):
 *
 * - **Agent** (`--json`): stdout is exactly the client config as JSON and nothing else,
 *   so `ocx export --client pi --json > models.json` is safe to pipe. This is JSON for
 *   every client, including the YAML/JSON5/TOML ones — the flag is about machine
 *   readability, not the client's native format. Every diagnostic — including the
 *   `--out` write note — goes to stderr.
 * - **Human** (no flag) and `--out`: the client's NATIVE serialization leads, then the
 *   destination path, the merge warning, the env export line, and the model/degraded
 *   counts.
 *
 * The command never writes the user's real config path. `--out` is an explicit target and
 * refuses to clobber an existing file without `--force`, because the common mistake
 * (`--out ~/.config/opencode/opencode.json`) would silently destroy other providers.
 *
 * Serialization itself belongs to src/clients/config-export.ts; this module only resolves
 * the base URL, filters the catalog, and renders. No secret is ever serialized: the config
 * carries the client's documented env reference — or, for Kimi, which cannot hold one, a
 * loopback placeholder — and the real key stays in the environment.
 */
import { writeFileSync } from "node:fs";
import { loadConfig } from "../config";
import { supportsAliasModelNames } from "../clients/config-export/model-names";
import { captureCatalogInference, KEYLESS_EXPORT_HINT } from "../clients/config-export/inference";
import { ClientPathError } from "../clients/client-path";
import {
  EXPORT_CLIENTS,
  EXPORT_CLIENT_IDS,
  buildClientConfigText,
  isExportClientId,
  opencodeProxyBaseUrl,
  type ExportClientId,
  type ExportModel,
} from "../clients/config-export";
import { opencodeCatalogFromProxyRows, type OpencodeProxyModelRow } from "./opencode";
import { integrationModelNames } from "./integration-input";
import type { OcxConfig } from "../types";
import {
  CliUsageError,
  RuntimeApiError,
  printData,
  rejectArgs,
  runCliAction,
  runtimeBaseUrl,
  runtimeRequest,
  takeFlag,
  takeOption,
  type RuntimeApiDeps,
} from "./runtime-api";

const USAGE = `Usage:
  ocx export --client <${EXPORT_CLIENT_IDS.join("|")}> [--model-names <alias|routed>] [--json] [--out <path>] [--force]`;

interface ExportCommandDeps extends RuntimeApiDeps {
  /** Live config seam; tests inject a fixture instead of reading the user's config. */
  configImpl?: () => OcxConfig;
}

/**
 * Export rows from proxy `/api/models` rows.
 *
 * `opencodeCatalogFromProxyRows` owns the visibility rules (drop `disabled`, drop dupes,
 * drop native under Codex Direct) — the export core does none of that, so a row filtered
 * here is the only thing keeping a disabled model out of a client's picker. It also carries
 * the effort ladder and the effective custom-row projection, so every per-model field a
 * client receives comes from the same filtered, deduped row as the model itself: a second
 * lookup over the raw rows would let a hidden or disabled duplicate donate its ladder to
 * the visible entry.
 *
 * The empty-vs-undefined ladder distinction survives the hop: a row declaring `[]` exports
 * `[]` (explicit "no rungs"), a row declaring nothing exports nothing (unknown).
 */
export function exportModelsFromProxyRows(
  rows: readonly OpencodeProxyModelRow[],
  config: OcxConfig,
): ExportModel[] {
  return opencodeCatalogFromProxyRows(rows, config).map(entry => {
    const model: ExportModel = {
      namespaced: entry.namespaced,
      provider: entry.provider ?? (entry.native ? "openai" : "routed"),
      id: entry.id ?? entry.namespaced,
    };
    if (entry.native) model.native = true;
    if (entry.fastRowAvailable !== undefined) model.fastRowAvailable = entry.fastRowAvailable;
    if (entry.displayName) model.displayName = entry.displayName;
    if (entry.contextWindow !== undefined) model.contextWindow = entry.contextWindow;
    // The catalog row's own output limit; dropping it here is what once made every CLI
    // export fall back to the generated-metadata guess the management path never used.
    if (entry.maxTokens !== undefined) model.maxTokens = entry.maxTokens;
    if (entry.defaultMaxTokens !== undefined) model.defaultMaxTokens = entry.defaultMaxTokens;
    if (entry.maxInputTokens !== undefined) model.maxInputTokens = entry.maxInputTokens;
    if (entry.reasoningEfforts !== undefined) model.reasoningEfforts = [...entry.reasoningEfforts];
    if (entry.supportsThinkingToggle !== undefined) model.supportsThinkingToggle = entry.supportsThinkingToggle;
    if (entry.supportsReasoningEffort !== undefined) model.supportsReasoningEffort = entry.supportsReasoningEffort;
    if (entry.defaultThinkingEnabled !== undefined) model.defaultThinkingEnabled = entry.defaultThinkingEnabled;
    if (entry.defaultReasoningEffort) model.defaultReasoningEffort = entry.defaultReasoningEffort;
    if (entry.inputModalities && entry.inputModalities.length > 0) {
      model.inputModalities = [...entry.inputModalities];
    }
    // Explicit booleans survive, false included; nothing infers a negative from absence.
    if (entry.supportsTools !== undefined) model.supportsTools = entry.supportsTools;
    if (entry.supportsReasoning !== undefined) model.supportsReasoning = entry.supportsReasoning;
    if (entry.supportsReasoningSummaries !== undefined) {
      model.supportsReasoningSummaries = entry.supportsReasoningSummaries;
    }
    return model;
  });
}

/**
 * `http://host:port/v1` for the proxy that is actually listening.
 *
 * `runtimeBaseUrl` is the identity-checked `findLiveProxy` probe the launcher uses, and it
 * already throws the "Start it with: ocx start" error when nothing answers — so a config
 * with an empty models block can never be emitted.
 *
 * Resolved ONCE and handed back to `runtimeRequest` as `baseUrl`, so the catalog and the
 * exported endpoint can never come from two different probes.
 */
function proxyV1BaseUrl(root: string): string {
  const url = new URL(root);
  const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  return opencodeProxyBaseUrl(port, url.hostname);
}

function parseClient(args: string[]): ExportClientId {
  const raw = takeOption(args, "--client");
  if (raw === undefined) {
    throw new CliUsageError(`--client is required (${EXPORT_CLIENT_IDS.join(", ")})`, USAGE);
  }
  const client = raw.trim().toLowerCase();
  if (!isExportClientId(client)) {
    throw new CliUsageError(`--client must be one of: ${EXPORT_CLIENT_IDS.join(", ")}`, USAGE);
  }
  return client;
}

/**
 * Write the config, refusing to replace an existing file without `--force`.
 *
 * The `wx` flag does the refusal in the kernel rather than after an `existsSync` check, so
 * a file created between the two can never be truncated. Nothing is printed before this
 * runs: a refusal leaves both the target bytes and stdout untouched.
 */
function writeExport(path: string, text: string, force: boolean): void {
  try {
    writeFileSync(path, text, force ? { encoding: "utf8" } : { encoding: "utf8", flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new CliUsageError(
        `${path} already exists. Re-run with --force to replace it, or print the config and merge it yourself.`,
        USAGE,
      );
    }
    throw error;
  }
}

export async function handleExportCommand(argv: string[], deps: ExportCommandDeps = {}): Promise<number> {
  return runCliAction(async () => {
    const args = [...argv];
    const client = parseClient(args);
    const modelNames = integrationModelNames(args, client, "export", USAGE);
    const wantsJson = takeFlag(args, "--json");
    const force = takeFlag(args, "--force");
    const out = takeOption(args, "--out");
    rejectArgs(args, USAGE);
    if (client === "github-copilot-app" && out !== undefined && (force || !out.toLowerCase().endsWith(".json"))) {
      throw new CliUsageError("Copilot Desktop export can only create a new .json reference file; use the managed integration to write data.db.", USAGE);
    }

    const spec = EXPORT_CLIENTS[client];
    const root = await runtimeBaseUrl(deps);
    // Resolve the human-facing destination BEFORE writing anything. A client whose
    // config location cannot be determined (a relative override, or ZCode bootstrap
    // settings naming an unknown data root) still exports the document: the export
    // writes nothing into the client and the destination is advisory text.
    let destination: string;
    let advisory = false;
    try {
      destination = spec.destination(process.env);
    } catch (error) {
      if (!(error instanceof ClientPathError)) throw error;
      advisory = true;
      destination = `unknown (${error.message})`;
    }

    let built: { document: unknown; text: string };
    let hint = spec.exportHint;
    if (modelNames !== undefined || (spec.loopbackOnly && !supportsAliasModelNames(client))) {
      // The dial address alone cannot distinguish a wildcard authenticated bind
      // from loopback. Let the live server resolve its admission/listener policy;
      // saved config can differ from the process serving this request.
      const preview = modelNames === undefined ? "" : `&preview=1&modelNames=${modelNames}`;
      const query = `client=${client}${advisory ? "&advisoryDestination=1" : ""}${preview}`;
      const exported = await runtimeRequest<{
        client: string; format: string; config: unknown; text: string; keylessInference?: boolean;
      }>(`/api/client-config?${query}`, { redirect: "error" }, { ...deps, baseUrl: root });
      if (!exported || exported.client !== client || exported.format !== spec.format
        || typeof exported.text !== "string" || exported.config === undefined) {
        throw new RuntimeApiError(`Management API returned an unexpected ${client} export payload.`, 502, null);
      }
      if (spec.loopbackOnly && exported.keylessInference !== true) {
        throw new RuntimeApiError("The proxy did not confirm a keyless listener. Upgrade or restart the proxy before exporting.", 502, null);
      }
      if (exported.keylessInference === true && spec.apiKeyEnv) hint = KEYLESS_EXPORT_HINT;
      built = { document: exported.config, text: exported.text };
    } else {
      const listener = captureCatalogInference(deps.fetchImpl ?? fetch);
      const rows = await runtimeRequest<OpencodeProxyModelRow[]>("/api/models", {}, { ...deps, baseUrl: root, fetchImpl: listener.fetchImpl });
      if (!Array.isArray(rows)) {
        throw new RuntimeApiError("Management API returned an unexpected /api/models payload.", 502, rows);
      }
      // Discovery can persist selection; preserve the existing exporters' flow.
      const config = (deps.configImpl ?? loadConfig)();
      const models = exportModelsFromProxyRows(rows, config);
      const target = listener.resolve(proxyV1BaseUrl(root));
      if (spec.loopbackOnly && !target.keylessInference) {
        throw new RuntimeApiError(`${client} requires a confirmed keyless listener (non_loopback).`, 400, null);
      }
      if (target.keylessInference && spec.apiKeyEnv) hint = KEYLESS_EXPORT_HINT;
      built = buildClientConfigText(client, { ...target, models, config });
    }
    const clientConfig = built.document;
    const text = built.text;

    // Every serializer already ends with exactly one newline.
    if (out !== undefined) writeExport(out, text, force);
    // stderr, so `--json` stdout stays a standalone JSON document.
    if (out !== undefined && wantsJson) console.error(`Wrote ${out}`);

    const { modelCount, modelsWithoutLimits } = spec.summarize(clientConfig);
    // `--json` keeps emitting the DOCUMENT at the top level as JSON for scripts;
    // `--out` is the path that writes the selected client's native format.
    // Format metadata rides in the human lines below.
    printData(clientConfig, wantsJson, [
      // `lines` entries print one console line each and are control-escaped, so
      // the document goes in as individual lines rather than one multi-line blob.
      ...text.trimEnd().split("\n"),
      "",
      ...(out !== undefined ? [`Wrote ${out}`] : []),
      `Destination: ${destination}`,
      client === "github-copilot-app" ? "Reference only; this JSON is not a SQLite database." : "Merge this generated configuration into that file; do not replace it.",
      `Before launching: ${hint}`,
      `${modelCount} model${modelCount === 1 ? "" : "s"}; ${modelsWithoutLimits} omit context limits (the client applies its own defaults).`,
    ]);
  });
}
