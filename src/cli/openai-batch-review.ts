import { readBoundedRegularFileSync } from "../lib/bounded-file-read";
import { batchItemId, batchModel, isBatchProject, MAX_BATCH_BYTES, MAX_BATCH_INPUT_BYTES, MAX_BATCH_ITEMS, MAX_BATCH_PROMPT_BYTES } from "./openai-batch-input";
import { batchCreationParameters } from "./openai-batch-wire";

const MiB = 1024 * 1024;
const { endpoint, completion_window: completionWindow, metadata } = batchCreationParameters;
const rowFields = new Set(["custom_id", "method", "url", "body"]);
const bodyFields = new Set(["model", "input", "instructions", "store"]);

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readArtifact(path: string, kind: "input" | "review receipt", limit: number) {
  try {
    const bytes = readBoundedRegularFileSync(path, limit);
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: kind === "input" }).decode(bytes);
    return { bytes, text };
  } catch {
    throw new Error(`Batch ${kind} must be a readable regular UTF-8 file of at most ${limit / MiB} MiB.`);
  }
}

// JSON.parse validates syntax first. Walk object members separately because it
// otherwise discards earlier values, including keys written with JSON escapes.
function hasDuplicateMembers(json: string): boolean {
  const objects: (Set<string> | undefined)[] = [];
  const colon = /[\t\n\r ]*:/y;
  for (let i = 0; i < json.length; i++) {
    const char = json[i];
    if (char === "{") objects.push(undefined);
    if (char === "}") objects.pop();
    if (char !== '"') continue;
    const start = i;
    while (json[++i] !== '"') {
      if (json[i] === "\\") i++;
    }
    colon.lastIndex = i + 1;
    if (!colon.test(json)) continue;
    const keys = (objects[objects.length - 1] ??= new Set<string>());
    const key = JSON.parse(json.slice(start, i + 1)) as string;
    if (keys.has(key)) return true;
    keys.add(key);
  }
  return false;
}

function parseArtifactJson(json: string, label: string): unknown {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw new Error(`${label} must contain valid JSON.`);
  }
  if (hasDuplicateMembers(json)) throw new Error(`${label} contains a duplicate JSON property.`);
  return value;
}

function readItem(json: string, number: number) {
  const row = parseArtifactJson(json, `Batch item ${number}`);
  if (!isObject(row) || !Object.keys(row).every(field => rowFields.has(field))
    || !batchItemId(row.custom_id)
    || row.method !== "POST" || row.url !== endpoint) {
    throw new Error(`Batch item ${number} must be an OpenCodex Responses request with a compatible custom ID.`);
  }
  const body = row.body;
  if (!isObject(body) || !Object.keys(body).every(field => bodyFields.has(field))
    || !batchModel(body.model)
    || typeof body.input !== "string" || !body.input.trim() || body.store !== false
    || (body.instructions !== undefined && typeof body.instructions !== "string")) {
    throw new Error(`Batch item ${number} must specify a native model, nonempty text input and store: false.`);
  }
  if (Buffer.byteLength(body.input) > MAX_BATCH_INPUT_BYTES || (typeof body.instructions === "string"
    && Buffer.byteLength(body.instructions) > MAX_BATCH_PROMPT_BYTES)) throw new Error(`Batch item ${number} exceeds the text limit.`);
  return { model: body.model, custom_id: row.custom_id };
}

function matchesCreation(value: unknown): boolean {
  return isObject(value) && Object.keys(value).length === 3
    && value.endpoint === endpoint && value.completion_window === completionWindow
    && isObject(value.metadata) && Object.keys(value.metadata).length === 1 && value.metadata.source === metadata.source;
}

export function readBatchReview(inputPath: string, project: string, receiptPath?: string) {
  if (!isBatchProject(project)) throw new Error("Use an explicit OpenAI project ID beginning with proj_ or proj-.");
  const { bytes, text: jsonl } = readArtifact(inputPath, "input", MAX_BATCH_BYTES);
  if (jsonl.startsWith("\uFEFF") || !jsonl.endsWith("\n")) {
    throw new Error("Batch input must be UTF-8 JSONL with a final line feed and no byte order mark.");
  }

  const items: { custom_id: string }[] = [];
  const seen = new Set<string>();
  let model = "";
  for (let start = 0; start < jsonl.length;) {
    if (items.length >= MAX_BATCH_ITEMS) throw new Error(`Batch input exceeds ${MAX_BATCH_ITEMS} requests.`);
    const end = jsonl.indexOf("\n", start);
    const item = readItem(jsonl.slice(start, end), items.length + 1);
    start = end + 1;
    if (model && model !== item.model) throw new Error("Batch input must use one model for all requests.");
    if (seen.has(item.custom_id)) throw new Error("Batch input contains a duplicate custom ID.");
    model = item.model;
    seen.add(item.custom_id);
    items.push({ custom_id: item.custom_id });
  }

  const receipt = {
    submitted: false as const,
    model,
    count: items.length,
    bytes: bytes.length,
    sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
    reviewed_project: project,
    creation: { ...batchCreationParameters, metadata: { ...metadata } },
    items,
  };
  if (receiptPath !== undefined) {
    const reviewed = parseArtifactJson(readArtifact(receiptPath, "review receipt", 4 * MiB).text, "Batch review receipt");
    if (!isObject(reviewed) || reviewed.reviewed_project !== project) {
      throw new Error("Batch review receipt must record the explicit OpenAI project ID.");
    }
    if (reviewed.submitted !== false || reviewed.model !== model || reviewed.count !== receipt.count
      || reviewed.bytes !== receipt.bytes || reviewed.sha256 !== receipt.sha256 || !matchesCreation(reviewed.creation)
      || !Array.isArray(reviewed.items) || reviewed.items.length !== items.length
      || !reviewed.items.every((item, index) => isObject(item) && item.custom_id === items[index].custom_id)) {
      throw new Error("Batch review receipt does not match the input and creation parameters.");
    }
  }
  return { jsonl, receipt };
}
