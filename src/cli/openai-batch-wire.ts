import { readBoundedResponseBytes } from "../lib/bounded-body";
import { batchId, batchItemId, isBatchProject, MAX_BATCH_ITEMS } from "./openai-batch-input";

const api = "https://api.openai.com/v1";
const endpoint = "/v1/responses";
const tag = "ocx-responses-v1";
export const batchCreationParameters = { endpoint, completion_window: "24h", metadata: { source: tag } } as const;
const fileId = (s: unknown): s is string => typeof s === "string" && /^file[-_][A-Za-z0-9_-]{1,180}$/.test(s);
type Obj = Record<string, unknown>;
function obj(x: unknown): Obj { return x !== null && typeof x === "object" && !Array.isArray(x) ? x as Obj : {}; }
const array = (x: unknown): unknown[] => Array.isArray(x) ? x : [];
function fail(message: string): never { throw new Error(message); }
class BatchHttpError extends Error { constructor(readonly status: number) { super("OpenAI returned HTTP " + status + "."); } }
/** The upload succeeded but creation was not confirmed; possibleSpend is false only for a 4xx refusal. */
export class BatchCreationUnconfirmedError extends Error {
  constructor(message: string, readonly inputFileId: string, readonly possibleSpend: boolean, readonly status?: number) { super(message); }
}
const code = (v: unknown) => typeof v === "string" && /^[a-z0-9_.-]{1,90}$/i.test(v) ? v : "unknown";
const nat = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined;
const terminal = new Set(["completed", "expired", "failed", "cancelled"]);
function batch(x: unknown) {
  const b = obj(x), c = obj(b.request_counts);
  if (!batchId(b.id) || b.endpoint !== endpoint || obj(b.metadata).source !== tag || typeof b.status !== "string") fail("Not an OpenCodex Responses batch in this project.");
  for (const k of ["output_file_id", "error_file_id", "input_file_id"]) if (b[k] != null && !fileId(b[k])) fail("Invalid batch file ID.");
  return { id: b.id, status: code(b.status), terminal: terminal.has(b.status), input_file_id: b.input_file_id as string | undefined,
    output_file_id: b.output_file_id as string | undefined, error_file_id: b.error_file_id as string | undefined,
    total: nat(c.total), completed: nat(c.completed), failed: nat(c.failed),
    errors: array(obj(b.errors).data).map(e => ({ code: code(obj(e).code), line: nat(obj(e).line) })) };
}
type Item = { custom_id: string; outcome: string; text?: string; code?: string; http?: number };
function item(x: unknown): Item {
  const row = obj(x), resp = obj(row.response), body = obj(resp.body);
  const id = row.custom_id;
  if (!batchItemId(id)) fail("Unexpected or missing result custom_id.");
  const http = nat(resp.status_code);
  if (row.error || body.error || http !== 200) return { custom_id: id, outcome: "error", code: code(obj(row.error ?? body.error).code), http };
  const content = array(body.output).flatMap(o => obj(o).type === "message" ? array(obj(o).content).map(obj) : []);
  const text = content.filter(p => p.type === "output_text" && typeof p.text === "string").map(p => p.text).join("\n");
  const refusal = content.filter(p => p.type === "refusal" && typeof p.refusal === "string").map(p => p.refusal).join("\n");
  if (body.status === "incomplete") return { custom_id: id, outcome: "incomplete", code: code(obj(body.incomplete_details).reason), text };
  if (body.status !== "completed") return { custom_id: id, outcome: "error", code: code(body.status) };
  if (refusal) return { custom_id: id, outcome: "refusal", text: refusal };
  return text ? { custom_id: id, outcome: "ok", text } : { custom_id: id, outcome: "no_text" };
}

export function createBatchClient(key: string, send: typeof fetch = fetch, project?: string) {
  if (project !== undefined && !isBatchProject(project)) throw new Error("Invalid OpenAI project ID.");
  async function read(path: string, init: RequestInit = {}, limit = 1024 * 1024) {
    const signal = AbortSignal.timeout(60000);
    const headers = new Headers(init.headers); headers.set("authorization", "Bearer " + key);
    if (project !== undefined) headers.set("OpenAI-Project", project);
    let res: Response;
    // proxy: false comes last on every call, so the bearer key never takes an environment proxy route.
    try { res = await send(api + path, { ...init, headers, redirect: "error", signal, proxy: false } as RequestInit); }
    catch { return fail("OpenAI did not return a usable HTTP response."); }
    if (!res.ok) { void res.body?.cancel().catch(() => {}); throw new BatchHttpError(res.status); }
    const result = await readBoundedResponseBytes(res, { maxBytes: limit, signal });
    if (result.oversized) fail("Response exceeds the CLI read limit; use the OpenAI project dashboard to retrieve the file.");
    return new TextDecoder("utf-8", { fatal: true }).decode(result.bytes);
  }
  async function json(path: string, init?: RequestInit) {
    const data = await read(path, init);
    try { return obj(JSON.parse(data)); } catch { return fail("OpenAI returned invalid JSON."); }
  }
  async function status(id: string) {
    if (!batchId(id)) fail("Use the batch_ID from the submission receipt.");
    const result = batch(await json("/batches/" + id));
    if (result.id !== id) fail("Unexpected batch ID in response.");
    return result;
  }
  return { status,
    async submit(jsonl: string) {
      const data = new FormData(); data.set("purpose", "batch"); data.set("file", new Blob([jsonl], { type: "application/jsonl" }), "requests.jsonl");
      const id = (await json("/files", { method: "POST", body: data })).id;
      if (!fileId(id)) fail("Upload receipt has no valid file ID; no batch creation attempted.");
      try {
        const result = batch(await json("/batches", { method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ input_file_id: id, ...batchCreationParameters }) }));
        if (result.input_file_id !== id) fail("Mismatched input file receipt.");
        return result;
      } catch (e) {
        // A 4xx answer is a refusal, so no job exists. Anything else may have created one.
        const status = e instanceof BatchHttpError ? e.status : undefined;
        const list = project === undefined ? "ocx batch list" : "ocx batch list --project " + project;
        throw new BatchCreationUnconfirmedError((e instanceof Error ? e.message : "No creation receipt.") + " Creation unconfirmed. Use " + list + " and match input_file_id " + id + " before considering another submission.",
          id, !(status !== undefined && status >= 400 && status < 500), status);
      }
    },
    async list(after?: string) {
      if (after !== undefined && !batchId(after)) fail("Invalid --after batch ID.");
      const page = await json("/batches?limit=100" + (after ? "&after=" + after : ""));
      if (!Array.isArray(page.data) || typeof page.has_more !== "boolean" || (page.has_more && !batchId(page.last_id))) fail("Incomplete batch list response.");
      return { jobs: page.data.filter(x => obj(obj(x).metadata).source === tag && obj(x).endpoint === endpoint).map(batch), next_after: page.has_more ? page.last_id : null };
    },
    async results(id: string) {
      const job = await status(id), rows = new Map<string, Item>();
      for (const fid of [job.output_file_id, job.error_file_id]) {
        if (!fid) continue;
        const text = await read("/files/" + fid + "/content", {}, 32 * 1024 * 1024);
        for (const line of text.split("\n")) {
          if (!line.trim()) continue;
          let raw: unknown; try { raw = JSON.parse(line); } catch { fail("Malformed result JSONL; no partial success reported."); }
          const r = item(raw);
          if (rows.has(r.custom_id) || rows.size >= MAX_BATCH_ITEMS) fail("Unexpected duplicate or excessive batch results.");
          rows.set(r.custom_id, r);
        }
      }
      const missing = job.total === undefined ? null : job.total - rows.size;
      if (missing !== null && missing < 0) fail("More results than declared requests.");
      return { job, returned: rows.size, missing, complete: job.status === "completed" && missing === 0,
        items: [...rows.values()].sort((a,b) => a.custom_id < b.custom_id ? -1 : a.custom_id > b.custom_id ? 1 : 0) };
    },
  };
}
