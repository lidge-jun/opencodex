import type { OcxConfig } from "../types";
import { readConfigDiagnostics } from "../config/diagnostics";
import { isDeniedModel } from "../lib/denied-models";
import { resolveBlockedModelRedirect } from "../lib/shadow-call";
import { crossProviderRedirectTarget } from "../router";
import { normalizedBaseUrl } from "../providers/openai-forward-destination";
import { resolveProviderApiKeyPassively, keychainReferenceBelongsToProvider } from "../providers/api-key-resolve";
import { prepareBatch, batchId } from "./openai-batch-input";
import { createBatchClient } from "./openai-batch-wire";
import { CliUsageError, printData, runCliAction } from "./runtime-api";

const providerName = "openai-apikey";
const usage = "ocx batch submit --model MODEL (--prompt TEXT | --prompt=TEXT) [--file FILE ...] [--dry-run] | list [--after BATCH_ID] | status BATCH_ID | results BATCH_ID [--json]";
function bad(): never { throw new CliUsageError(usage); }
export function batchCredential(config: OcxConfig, model?: string, resolveKey = resolveProviderApiKeyPassively) {
  const p = config.providers[providerName];
  if (!p || p.disabled || (p.authMode ?? "key") !== "key" || p.adapter !== "openai-responses" || normalizedBaseUrl(p.baseUrl) !== "https://api.openai.com/v1" || (p.responsesPath !== undefined && p.responsesPath !== "/responses")) throw new Error("Batch requires the enabled official OpenAI API provider. Configure it with ocx login openai-apikey.");
  if (config.runtimeRole === "client" || (p.proxy === undefined ? config.proxy : p.proxy) || Object.keys(p.headers ?? {}).length || p.tlsProfile || p.forwardClientHeaders?.length) throw new Error("Batch requires a local official API project with no custom transport or headers.");
  if (model && (isDeniedModel(config.deniedModels, { providerName, modelId: model })
    || resolveBlockedModelRedirect(config, model)
    || crossProviderRedirectTarget(config, providerName, resolveBlockedModelRedirect(config, `${providerName}/${model}`)))) throw new Error("This model is blocked or redirected. Choose an allowed native Batch model explicitly.");
  const ref = p.apiKey;
  if (!ref || (ref.startsWith("keychain:") && !keychainReferenceBelongsToProvider(ref, providerName)) || (p.apiKeyPool?.length && !p.apiKeyPool.some(e => e.key === ref && !e.disabled))) throw new Error("No eligible active OpenAI API key. Select the same project in OpenCodex; Batch never rotates keys.");
  const key = resolveKey(ref);
  if (!key || !key.trim() || /[\r\n]/.test(key)) throw new Error("The configured OpenAI API key is unavailable.");
  return key;
}

function readBatchConfig(): OcxConfig {
  const snapshot = readConfigDiagnostics({ passive: true });
  if (snapshot.source !== "file") throw new Error("No readable OpenCodex configuration. Configure the official OpenAI API provider first.");
  return snapshot.config;
}

export function handleOpenAiBatchCommand(argv: string[], load: () => OcxConfig = readBatchConfig, fetcher: typeof fetch = fetch) {
  return runCliAction(async () => {
    const [verb, ...args] = argv;
    let json = false, dry = false, model: string | undefined, prompt: string | undefined, after: string | undefined;
    const files: string[] = [], operands: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === "--json" && !json) json = true;
      else if (verb === "submit" && a === "--dry-run" && !dry) dry = true;
      else if (verb === "submit" && a.startsWith("--prompt=") && prompt === undefined) {
        prompt = a.slice("--prompt=".length); if (!prompt) bad();
      }
      else if ((verb === "submit" && ["--model", "--prompt", "--file"].includes(a)) || (verb === "list" && a === "--after")) {
        const value = args[++i]; if (!value || value.startsWith("--")) bad();
        if (a === "--file") files.push(value);
        else if (a === "--model" && model === undefined) model = value;
        else if (a === "--prompt" && prompt === undefined) prompt = value;
        else if (a === "--after" && after === undefined) after = value;
        else bad();
      } else if (!a.startsWith("-")) operands.push(a); else bad();
    }
    const client = () => createBatchClient(batchCredential(load(), model), fetcher);
    if (verb === "submit" && model && prompt && !operands.length) {
      const prepared = prepareBatch(model, prompt, files);
      const { summary } = prepared;
      if (dry) return printData({ submitted: false, ...summary }, json, ["Preview only: " + summary.count + " request(s), " + summary.bytes + " bytes, model " + model + ". Nothing uploaded.", ...summary.items.map(v => v.custom_id)]);
      const job = await client().submit(prepared.jsonl);
      return printData({ job, ...summary }, json, ["Submitted " + summary.count + " request(s): " + job.id + " (" + job.status + ")", "Check later: ocx batch results " + job.id]);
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
