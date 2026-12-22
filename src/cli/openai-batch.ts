import type { OcxConfig } from "../types";
import { createHash } from "node:crypto";
import { isatty } from "node:tty";
import { openaiBatchConfigError, readConfigDiagnostics } from "../config/diagnostics";
import { isDeniedModel } from "../lib/denied-models";
import { resolveBlockedModelRedirect } from "../lib/shadow-call";
import { crossProviderRedirectTarget } from "../router";
import { normalizedBaseUrl } from "../providers/openai-forward-destination";
import { resolveProviderApiKeyPassively, keychainReferenceBelongsToProvider } from "../providers/api-key-resolve";
import { prepareBatch, batchId, isBatchProject } from "./openai-batch-input";
import { batchCreationParameters, BatchCreationUnconfirmedError, createBatchClient } from "./openai-batch-wire";
import { CliUsageError, printData, runCliAction } from "./runtime-api";
import { agentDrivenMarkers, isAgentDriven } from "./agent-driven";
import { resolveProviderEgress } from "../lib/provider-egress";
import { effectiveProxyFor, noProxyMatches, processNoProxyExempts } from "../lib/proxy-env";
import { appendUsageEntry } from "../usage/log";
import { interactiveConfirm } from "./interactive-confirm";
import { readBatchReview } from "./openai-batch-review";

const providerName = "openai-apikey";
const usage = "ocx batch submit --model MODEL (--prompt TEXT | --prompt=TEXT) [--file FILE ...] [--dry-run [--output FILE]] | review --input FILE --project ID | approve --input FILE --receipt FILE --project ID [--dry-run] | list [--after BATCH_ID] [--project ID] | status BATCH_ID [--project ID] | results BATCH_ID [--project ID] [--json]";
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

export function batchCredential(config: OcxConfig, model?: string, resolveKey = resolveProviderApiKeyPassively,
  env: NodeJS.ProcessEnv = process.env, operation: "create" | "read" = "create") {
  const setting = config.openaiBatch;
  const readOnly = Object.hasOwn(config, "openaiBatchAccess") && config.openaiBatchAccess === "read-only";
  const enabled = Object.hasOwn(config, "openaiBatch") && setting?.enabled === true && Object.hasOwn(setting, "enabled");
  if ((!enabled && !readOnly) || openaiBatchConfigError(config)) {
    throw new Error('OpenAI Batch is off. For queries only, set "openaiBatchAccess": "read-only" and omit openaiBatch in config.json.');
  }
  if (readOnly && operation !== "read") throw new Error("OpenAI Batch is read-only. Paid submission is disabled.");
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

type ReviewReceipt = ReturnType<typeof readBatchReview>["receipt"];

function reviewLines(r: ReviewReceipt) {
  return ["Project: " + r.reviewed_project, "Model: " + r.model, "Requests: " + r.count + " (" + r.bytes + " bytes)",
    "Endpoint: " + r.creation.endpoint + ", completion window: " + r.creation.completion_window, "SHA-256: " + r.sha256];
}

async function confirmBatchReview(review: ReviewReceipt) {
  if (!isatty(0) || !isatty(2)) throw new Error("Paid approval requires an operator's interactive terminal.");
  process.stderr.write(reviewLines(review).join("\n") + "\n");
  return interactiveConfirm({ question: "Submit this reviewed Batch and charge the displayed project?", defaultYes: false, output: process.stderr });
}

const directTerminal = {
  isatty,
  write: (text: string) => { process.stderr.write(text); },
  confirm: interactiveConfirm,
};

async function confirmDirectSubmit(prepared: ReturnType<typeof prepareBatch>, terminal: typeof directTerminal) {
  if (!terminal.isatty(0) || !terminal.isatty(2)) {
    throw new Error("Paid Batch submission requires an interactive terminal. Use --dry-run for an offline preview.");
  }
  const { model, count, bytes } = prepared.summary;
  const digest = new Bun.CryptoHasher("sha256").update(prepared.jsonl).digest("hex");
  terminal.write([
    "Direct Batch uses the active openai-apikey project. Use batch approve to specify a reviewed project.",
    "Model: " + model, "Requests: " + count + " (" + bytes + " bytes)",
    "Endpoint: " + batchCreationParameters.endpoint + ", completion window: " + batchCreationParameters.completion_window,
    "SHA-256: " + digest,
  ].join("\n") + "\n");
  return terminal.confirm({ question: "Submit this Batch and spend OpenAI API credit?", defaultYes: false, output: process.stderr });
}

async function submitPrepared(jsonl: string, summary: ReturnType<typeof prepareBatch>["summary"],
  client: ReturnType<typeof createBatchClient>, json: boolean, review?: ReviewReceipt) {
  let job;
  try { job = await client.submit(jsonl); }
  catch (e) {
    if (e instanceof BatchCreationUnconfirmedError && e.possibleSpend) recordBatchSpend(e.inputFileId, summary.model, summary.items, e.status ?? 502);
    throw e;
  }
  recordBatchSpend(job.id, summary.model, summary.items, 200);
  const scope = review ? " --project " + review.reviewed_project : "";
  return printData({ job, ...summary, ...(review ? { reviewed_project: review.reviewed_project, sha256: review.sha256 } : {}) }, json,
    ["Submitted " + summary.count + " request(s): " + job.id + " (" + job.status + "), input file " + job.input_file_id,
     "Check later: ocx batch results " + job.id + scope]);
}

export function handleOpenAiBatchCommand(argv: string[], load: () => OcxConfig = readBatchConfig, fetcher: typeof fetch = fetch,
  env: NodeJS.ProcessEnv = process.env, confirmReview = confirmBatchReview, terminal = directTerminal) {
  return runCliAction(async () => {
    const [verb, ...args] = argv;
    let json = false, dry = false, model: string | undefined, prompt: string | undefined, after: string | undefined;
    let output: string | undefined;
    let input: string | undefined, receiptPath: string | undefined, project: string | undefined;
    const handoff = verb === "review" || verb === "approve";
    const files: string[] = [], operands: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === "--json" && !json) json = true;
      else if ((verb === "submit" || verb === "approve") && a === "--dry-run" && !dry) dry = true;
      else if (a === "--project" && (handoff || verb === "list" || verb === "status" || verb === "results") && project === undefined) {
        project = args[++i];
        if (!isBatchProject(project)) bad();
      }
      else if (a === "--input" && handoff && input === undefined) {
        input = args[++i]; if (!input || input.startsWith("--")) bad();
      }
      else if (a === "--receipt" && verb === "approve" && receiptPath === undefined) {
        receiptPath = args[++i]; if (!receiptPath || receiptPath.startsWith("--")) bad();
      }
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
    const client = (selectedModel = model) => createBatchClient(batchCredential(load(), selectedModel, undefined, env), fetcher, project);
    const readClient = (): Pick<ReturnType<typeof createBatchClient>, "list" | "status" | "results"> =>
      createBatchClient(batchCredential(load(), undefined, undefined, env, "read"), fetcher, project);
    if (handoff) {
      if (!input || !project || operands.length || (verb === "approve" && !receiptPath)) bad();
      const { receipt } = readBatchReview(input, project, receiptPath);
      if (verb === "review" || dry) return printData(receipt, json, ["Offline review. Nothing uploaded.", ...reviewLines(receipt)]);
      if (isAgentDriven(env)) throw new Error("Paid Batch approval requires the operator to confirm in their own terminal.");
      if (!await confirmReview(receipt)) throw new Error("Batch approval cancelled. Nothing uploaded.");
      const confirmed = readBatchReview(input, project, receiptPath);
      if (confirmed.receipt.sha256 !== receipt.sha256) throw new Error("The reviewed input changed during confirmation. Nothing uploaded.");
      const { model: selected, count, bytes, items } = confirmed.receipt;
      return submitPrepared(confirmed.jsonl, { model: selected, count, bytes, items }, client(selected), json, confirmed.receipt);
    }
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
      const initial = load();
      if (initial.openaiBatch?.enabled !== true) throw new Error("OpenAI Batch is off or read-only. Paid submission is disabled.");
      const keyRef = initial.providers[providerName]?.apiKey;
      if (!keyRef) throw new Error("Select an active OpenAI API key before submitting a Batch.");
      if (!await confirmDirectSubmit(prepared, terminal)) throw new Error("Batch submission cancelled. Nothing uploaded.");
      // Recheck the policy and selected key after the operator decides. Keep the exact bytes shown.
      const current = load();
      if (current.providers[providerName]?.apiKey !== keyRef) throw new Error("The selected API key changed during confirmation. Nothing uploaded.");
      const key = batchCredential(current, model, undefined, env);
      return submitPrepared(prepared.jsonl, summary, createBatchClient(key, fetcher, project), json);
    }
    if (verb === "list" && !operands.length && (after === undefined || batchId(after))) {
      const page = await readClient().list(after);
      const scope = project ? " --project " + project : "";
      return printData(page, json, [...(page.jobs.length ? page.jobs.map(j => [j.id, j.status, j.input_file_id].join("  ")) : ["No OpenCodex batches on this page."]), ...(page.next_after ? ["Next: ocx batch list --after " + page.next_after + scope] : [])]);
    }
    if (operands.length === 1 && batchId(operands[0])) {
      const id = operands[0];
      if (verb === "status") { const job = await readClient().status(id); return printData(job, json); }
      if (verb === "results") {
        const r = await readClient().results(id);
        return printData(r, json, [id + ": " + r.job.status + "; returned " + r.returned + " of " + (r.job.total ?? "unknown") + ".", ...r.job.errors.map(e => "Batch error: " + e.code + (e.line ? " at line " + e.line : "")), ...r.items.flatMap(v => [v.custom_id + " [" + v.outcome + "]" + (v.code ? " " + v.code : ""), ...(v.text ? v.text.split("\n") : [])])]);
      }
    }
    bad();
  });
}
