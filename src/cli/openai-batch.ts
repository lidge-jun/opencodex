import type { OcxConfig } from "../types";
import { createHash } from "node:crypto";
import { readConfigDiagnostics } from "../config/diagnostics";
import { isDeniedModel } from "../lib/denied-models";
import { resolveBlockedModelRedirect } from "../lib/shadow-call";
import { crossProviderRedirectTarget } from "../router";
import { normalizedBaseUrl } from "../providers/openai-forward-destination";
import { resolveProviderApiKeyPassively, keychainReferenceBelongsToProvider } from "../providers/api-key-resolve";
import { prepareBatch, batchId } from "./openai-batch-input";
import { batchCreationParameters, BatchCreationUnconfirmedError, createBatchClient } from "./openai-batch-wire";
import { CliUsageError, printData, runCliAction } from "./runtime-api";
import { agentDrivenMarkers, isAgentDriven } from "./agent-driven";
import { resolveProviderEgress } from "../lib/provider-egress";
import { effectiveProxyFor, noProxyMatches, processNoProxyExempts } from "../lib/proxy-env";
import { appendUsageEntry } from "../usage/log";

const providerName = "openai-apikey";
const usage = "ocx batch submit --model MODEL (--prompt TEXT | --prompt=TEXT) [--file FILE ...] [--dry-run [--output FILE]] | list [--after BATCH_ID] | status BATCH_ID | results BATCH_ID [--json]";
function bad(): never { throw new CliUsageError(usage); }
const batchUrl = new URL("https://api.openai.com/v1/batches");
const directOnly = 'Batch sends the API key only over a direct connection to api.openai.com. Set the openai-apikey provider\'s proxy to "direct", or list api.openai.com in its noProxy.';

/** Refuses every route except a direct one; the wire client also passes proxy: false on each request. */
function assertDirectEgress(config: OcxConfig, provider: NonNullable<OcxConfig["providers"][string]>, env: NodeJS.ProcessEnv): void {
  let route;
  try { route = resolveProviderEgress({ providerName, provider, url: batchUrl }); } catch { throw new Error(directOnly); }
  if (route.kind === "direct") return;
  if (route.kind === "proxy") throw new Error(directOnly);
  const globalProxy = config.proxy?.trim();
  const globalNoProxy = (Array.isArray(config.noProxy) ? config.noProxy.join(",") : config.noProxy ?? "").trim();
  // The proxy merges the global noProxy into NO_PROXY at startup, so it exempts both proxy sources.
  if (globalNoProxy && noProxyMatches(batchUrl, { NO_PROXY: globalNoProxy })) return;
  if (globalProxy && globalProxy.toLowerCase() !== "direct") throw new Error(directOnly);
  if (effectiveProxyFor(batchUrl, env) !== null && !processNoProxyExempts(batchUrl, env)) throw new Error(directOnly);
}

export function batchCredential(config: OcxConfig, model?: string, resolveKey = resolveProviderApiKeyPassively, env: NodeJS.ProcessEnv = process.env) {
  if (config.openaiBatch?.enabled !== true) throw new Error('OpenAI Batch is off. To use it, set "openaiBatch": { "enabled": true } in config.json.');
  const p = config.providers[providerName];
  if (!p || p.disabled || (p.authMode ?? "key") !== "key" || p.adapter !== "openai-responses" || normalizedBaseUrl(p.baseUrl) !== "https://api.openai.com/v1" || (p.responsesPath !== undefined && p.responsesPath !== "/responses")) throw new Error("Batch requires the enabled official OpenAI API provider. Configure it with ocx login openai-apikey.");
  if (config.runtimeRole === "client" || Object.keys(p.headers ?? {}).length || p.tlsProfile || p.forwardClientHeaders?.length) throw new Error("Batch requires a local official API project with no custom transport or headers.");
  assertDirectEgress(config, p, env);
  if (model && (isDeniedModel(config.deniedModels, { providerName, modelId: model })
    || resolveBlockedModelRedirect(config, model)
    || crossProviderRedirectTarget(config, providerName, resolveBlockedModelRedirect(config, `${providerName}/${model}`)))) throw new Error("This model is blocked or redirected. Choose an allowed native Batch model explicitly.");
  const ref = p.apiKey;
  if (!ref || (ref.startsWith("keychain:") && !keychainReferenceBelongsToProvider(ref, providerName)) || (p.apiKeyPool?.length && !p.apiKeyPool.some(e => e.key === ref && !e.disabled))) throw new Error("No eligible active OpenAI API key. Select the same project in OpenCodex; Batch never rotates keys.");
  const key = resolveKey(ref);
  if (!key || !key.trim() || /[\r\n]/.test(key)) throw new Error("The configured OpenAI API key is unavailable.");
  return key;
}

/** Each submitted item is a billable request; its token cost is unknown until OpenAI completes the job. */
function recordBatchSpend(prefix: string, model: string, items: readonly { custom_id: string }[], status: number): void {
  const timestamp = Date.now();
  try {
    for (const item of items) appendUsageEntry({ requestId: prefix + ":" + item.custom_id, timestamp, provider: providerName, model,
      client: "unknown", clientName: "ocx-batch", status, durationMs: 0, usageStatus: "unreported" });
  } catch { console.error("Warning: the Batch submission could not be recorded in the usage log."); }
}

function readBatchConfig(): OcxConfig {
  const snapshot = readConfigDiagnostics({ passive: true });
  if (snapshot.source !== "file") throw new Error("No readable OpenCodex configuration. Configure the official OpenAI API provider first.");
  return snapshot.config;
}

export function handleOpenAiBatchCommand(argv: string[], load: () => OcxConfig = readBatchConfig, fetcher: typeof fetch = fetch, env: NodeJS.ProcessEnv = process.env) {
  return runCliAction(async () => {
    const [verb, ...args] = argv;
    let json = false, dry = false, model: string | undefined, prompt: string | undefined, after: string | undefined;
    let output: string | undefined;
    const files: string[] = [], operands: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === "--json" && !json) json = true;
      else if (verb === "submit" && a === "--dry-run" && !dry) dry = true;
      else if (verb === "submit" && a.startsWith("--prompt=") && prompt === undefined) {
        prompt = a.slice("--prompt=".length); if (!prompt) bad();
      }
      else if ((verb === "submit" && ["--model", "--prompt", "--file", "--output"].includes(a)) || (verb === "list" && a === "--after")) {
        const value = args[++i]; if (!value || value.startsWith("--")) bad();
        if (a === "--file") files.push(value);
        else if (a === "--output" && output === undefined) output = value;
        else if (a === "--model" && model === undefined) model = value;
        else if (a === "--prompt" && prompt === undefined) prompt = value;
        else if (a === "--after" && after === undefined) after = value;
        else bad();
      } else if (!a.startsWith("-")) operands.push(a); else bad();
    }
    if (output !== undefined && !dry) throw new CliUsageError("--output requires --dry-run.");
    const client = () => createBatchClient(batchCredential(load(), model, undefined, env), fetcher);
    if (verb === "submit" && model && prompt && !operands.length) {
      const prepared = prepareBatch(model, prompt, files);
      const { summary } = prepared;
      if (dry) {
        const sha256 = createHash("sha256").update(prepared.jsonl, "utf8").digest("hex");
        const path = output === undefined ? undefined : await (await import("./openai-batch-export")).exportBatchFile(output, prepared.jsonl);
        return printData({ submitted: false, ...summary, sha256, creation: batchCreationParameters, output: path }, json, [
          "Preview only: " + summary.count + " request(s), " + summary.bytes + " bytes, model " + model + ". Nothing uploaded.",
          "SHA-256: " + sha256, ...(path ? ["JSONL file: " + path] : []), ...summary.items.map(v => v.custom_id),
        ]);
      }
      // A coding agent cannot consent to spending the user's API credit; ask before any config read.
      if (isAgentDriven(env)) throw new Error("Paid Batch submission refuses agent-driven runs (" + agentDrivenMarkers(env).join(", ") + "). Preview with --dry-run, then run the same command yourself in a terminal.");
      let job;
      try { job = await client().submit(prepared.jsonl); }
      catch (e) {
        if (e instanceof BatchCreationUnconfirmedError && e.possibleSpend) recordBatchSpend(e.inputFileId, model, summary.items, e.status ?? 502);
        throw e;
      }
      recordBatchSpend(job.id, model, summary.items, 200);
      return printData({ job, ...summary }, json, ["Submitted " + summary.count + " request(s): " + job.id + " (" + job.status + "), input file " + job.input_file_id, "Check later: ocx batch results " + job.id]);
    }
    if (verb === "list" && !operands.length && (after === undefined || batchId(after))) {
      const page = await client().list(after);
      return printData(page, json, [...(page.jobs.length ? page.jobs.map(j => [j.id, j.status, j.input_file_id].join("  ")) : ["No OpenCodex batches on this page."]), ...(page.next_after ? ["Next: ocx batch list --after " + page.next_after] : [])]);
    }
    if (operands.length === 1 && batchId(operands[0])) {
      const id = operands[0];
      if (verb === "status") { const job = await client().status(id); return printData(job, json); }
      if (verb === "results") {
        const r = await client().results(id);
        return printData(r, json, [id + ": " + r.job.status + "; returned " + r.returned + " of " + (r.job.total ?? "unknown") + ".", ...r.job.errors.map(e => "Batch error: " + e.code + (e.line ? " at line " + e.line : "")), ...r.items.flatMap(v => [v.custom_id + " [" + v.outcome + "]" + (v.code ? " " + v.code : ""), ...(v.text ? v.text.split("\n") : [])])]);
      }
    }
    bad();
  });
}
