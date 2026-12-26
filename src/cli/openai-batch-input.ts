import { basename, resolve } from "node:path";
import { readBoundedRegularFileSync } from "../lib/bounded-file-read";

const MiB = 1024 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
export const MAX_BATCH_ITEMS = 500;
export const MAX_BATCH_BYTES = 16 * MiB;
export const MAX_BATCH_INPUT_BYTES = 2 * MiB;
export const MAX_BATCH_PROMPT_BYTES = 65536;
export const batchId = (s: unknown): s is string => typeof s === "string" && /^batch_[A-Za-z0-9_-]{1,180}$/.test(s);
export const batchItemId = (s: unknown): s is string => typeof s === "string" && /^item-\d{4}(?:-[\p{L}\p{N}._-]{1,20})?$/u.test(s);
export const batchModel = (s: unknown): s is string => typeof s === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,150}$/.test(s);
export const isBatchProject = (s: unknown): s is string => typeof s === "string" && s.length <= 60 * 1024
  && /^proj[_-][A-Za-z0-9][A-Za-z0-9_-]*$/.test(s);

export function prepareBatch(model: string, prompt: string, files: readonly string[]) {
  if (!batchModel(model) || !prompt.trim()) throw new Error("Supply a native OpenAI model ID and a non-empty prompt.");
  if (encoder.encode(prompt).length > MAX_BATCH_PROMPT_BYTES || files.length > MAX_BATCH_ITEMS) throw new Error("Use at most 64 KiB of instructions and 500 explicitly named files per batch.");
  const paths = files.map(p => resolve(p));
  if (new Set(paths.map(p => process.platform === "win32" ? p.toLowerCase() : p)).size !== files.length) throw new Error("The same file was specified twice.");
  const rows: string[] = [], items: { custom_id: string; file?: string }[] = [];
  let bytes = 0;
  for (const [index, path] of (paths.length ? paths : [undefined]).entries()) {
    let input = prompt;
    const name = path && basename(path);
    // Number identifies the item even when basenames collide; never upload directory names.
    const custom_id = "item-" + String(index + 1).padStart(4, "0") + (name ? "-" + Array.from(name.normalize("NFC").replace(/[^\p{L}\p{N}._-]/gu, "_")).slice(0, 20).join("") : "");
    if (path) {
      try { input = decoder.decode(readBoundedRegularFileSync(path, MAX_BATCH_INPUT_BYTES)); }
      catch { throw new Error("Item " + (index + 1) + " must be a readable regular UTF-8 text file of at most 2 MiB."); }
      if (!input.trim() || input.includes("\0")) throw new Error("Empty or binary input at item " + (index + 1) + ".");
    }
    const body = path ? { model, instructions: prompt, input, store: false } : { model, input, store: false };
    const line = JSON.stringify({ custom_id, method: "POST", url: "/v1/responses", body });
    bytes += encoder.encode(line).length + 1;
    if (bytes > MAX_BATCH_BYTES) throw new Error("Split this submission: the OpenCodex input limit is 16 MiB.");
    rows.push(line); items.push({ custom_id, ...(name ? { file: name } : {}) });
  }
  return { jsonl: rows.join("\n") + "\n", summary: { model, count: items.length, bytes, items } };
}
