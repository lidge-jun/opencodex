/**
 * Uploads and downloads of the Google Colab tools. A client ends a tool call after about a minute,
 * so a transfer runs on in this process and is polled like a job.
 */
import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { idleDeadline } from "./clock";
import { createLocalFile, FILE_PART_BYTES, FILE_PART_TIMEOUT_MS, LocalFileError, openLocalFile, type AllowedFolders, type LocalTarget } from "./local-files";
import { prepareFilePublication, ColabToolError, type SendToColab } from "./mcp-proxy";
import { unfinishedFields, type ToolFields } from "./mcp-results";

const MAX_FINISHED = 32;
/** Failures without an answer of the route. Its own refusals say what became of the file. */
const UNANSWERED: ReadonlySet<string> = new Set(["no_answer", "proxy_unreachable"]);

export interface TransferProgress {
  doneBytes: number;
  totalBytes: number | null;
  /** What an upload that ends now leaves on the runtime. */
  unfinished?: { remote_path: string; note: string };
}

interface Transfer extends TransferProgress {
  id: string;
  kind: "upload" | "download";
  runtime: string;
  startedAt: number;
  stop: AbortController;
  finished: boolean;
  outcome: Promise<ToolFields>;
}

const filesPath = (runtime: string, query: Record<string, string | number>): string =>
  `/api/colab/runtimes/${encodeURIComponent(runtime)}/files?${new URLSearchParams(Object.entries(query).map(([name, value]) => [name, String(value)]))}`;

export class Transfers {
  readonly #all = new Map<string, Transfer>();
  #closed = false;

  static owns(jobId: string): boolean {
    return jobId.startsWith("transfer-");
  }

  /** Runs at once. What can be refused without a transfer has to be checked before. */
  async start(
    kind: Transfer["kind"], runtime: string,
    run: (progress: TransferProgress, signal: AbortSignal) => Promise<ToolFields>,
    release: () => Promise<void>,
  ): Promise<string> {
    // A local file can finish opening after close() took its snapshot.
    if (this.#closed) {
      await release();
      throw new ColabToolError("call_ended", "The Colab tools are closing. No transfer was started.");
    }
    const id = `transfer-${randomUUID()}`;
    const stop = new AbortController();
    const transfer: Transfer = { id, kind, runtime, startedAt: performance.now(), stop, finished: false, doneBytes: 0, totalBytes: null, outcome: Promise.resolve({}) };
    transfer.outcome = Promise.resolve().then(() => {
      stop.signal.throwIfAborted();
      return run(transfer, stop.signal);
    }).finally(release).finally(() => { transfer.finished = true; });
    // Whoever waits gets the failure. Without a waiter it must not end the process.
    transfer.outcome.catch(() => undefined);
    const old = [...this.#all.values()].filter(other => other.finished);
    for (const other of old.slice(0, Math.max(0, old.length - MAX_FINISHED + 1))) this.#all.delete(other.id);
    this.#all.set(id, transfer);
    return id;
  }

  #describe(transfer: Transfer): ToolFields {
    return {
      kind: transfer.kind, runtime: transfer.runtime, transferred_bytes: transfer.doneBytes,
      ...(transfer.totalBytes === null ? {} : { total_bytes: transfer.totalBytes }),
    };
  }

  /** Wait for the end, but no longer than `waitMs`. */
  async wait(id: string, waitMs: number, signal?: AbortSignal): Promise<ToolFields> {
    const transfer = this.#find(id);
    const pause = Promise.withResolvers<null>();
    const timer = setTimeout(() => pause.resolve(null), waitMs);
    const leave = (): void => pause.resolve(null);
    if (signal?.aborted) leave();
    else signal?.addEventListener("abort", leave, { once: true });
    try {
      const outcome = await Promise.race([transfer.outcome, pause.promise]);
      if (outcome) return { status: "done", job_id: id, ...outcome };
      return unfinishedFields(id, Math.round(performance.now() - transfer.startedAt), this.#describe(transfer));
    } catch (error) {
      if (transfer.stop.signal.aborted) {
        const warning = transfer.kind === "download" && error instanceof LocalFileError && error.code === "file_not_saved"
          ? { note: error.message } : transfer.unfinished;
        return { status: "cancelled", job_id: id, ...this.#describe(transfer), ...warning };
      }
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", leave);
    }
  }

  cancel(id: string): void {
    this.#find(id).stop.abort();
  }

  #find(id: string): Transfer {
    const transfer = this.#all.get(id);
    if (!transfer) throw new ColabToolError("job_not_found", "There is no such transfer in this session. Start it again.");
    return transfer;
  }

  running(): ToolFields[] {
    return [...this.#all.values()].filter(transfer => !transfer.finished).map(transfer => ({
      job_id: transfer.id, status: "in_progress", ...this.#describe(transfer), elapsed_ms: Math.round(performance.now() - transfer.startedAt),
    }));
  }

  /** The process ends: cancel transfers and wait for local cleanup to finish. */
  async close(): Promise<void> {
    this.#closed = true;
    const all = [...this.#all.values()];
    for (const transfer of all) transfer.stop.abort();
    await Promise.allSettled(all.map(transfer => transfer.outcome));
  }
}

/** `client` tells the proxy which agent prepares the runtime. */
export interface UploadRequest { path: string; remotePath?: string; runtime: string; client: string }
export interface DownloadRequest { remotePath: string; path: string; runtime: string; overwrite: boolean; client: string }

/** Send a local file part by part. The proxy gives a file of several parts its name with the last one. */
export async function startUpload(transfers: Transfers, send: SendToColab, { path, remotePath, runtime, client }: UploadRequest, allowed: AllowedFolders): Promise<string> {
  const file = await openLocalFile(path, allowed);
  return transfers.start("upload", runtime, async (progress, signal) => {
    try {
      progress.totalBytes = file.size;
      const remote = remotePath === undefined ? file.name : remotePath.endsWith("/") ? `${remotePath}${file.name}` : remotePath;
      const parts = Math.max(1, Math.ceil(file.size / FILE_PART_BYTES));
      const buffer = new Uint8Array(Math.min(file.size, FILE_PART_BYTES));
      /** Keeps the parts apart from those of any other upload, also of the same file. */
      const upload = randomUUID();
      let continuation: string | null = null;
      let stored = remote;
      for (let part = 1; part <= parts; part += 1) {
        signal.throwIfAborted();
        const bytes = buffer.subarray(0, Math.min(FILE_PART_BYTES, file.size - progress.doneBytes));
        await file.read(bytes, progress.doneBytes);
        signal.throwIfAborted();
        progress.unfinished = {
          remote_path: remote,
          note: part < parts ? "The upload did not finish. remote_path does not hold the new file, and one that stood there before is unchanged. Upload it again before you use it."
            : "The upload ended without an answer, so remote_path may or may not hold the new file. Check the remote file before retrying.",
        };
        const response = await send(filesPath(runtime, { path: remote, part, last: part === parts ? 1 : 0, upload, client }), { method: "PUT", bytes, continuation, signal, timeoutMs: FILE_PART_TIMEOUT_MS });
        continuation = response.headers.get("x-ocx-colab-next");
        // The PUT may have committed before a success body was lost or truncated.
        // Explicit refusals are thrown by send and keep their own error codes.
        const answer: unknown = await response.json().catch(() => null);
        if (!answer || typeof answer !== "object" || !("path" in answer)
          || typeof answer.path !== "string" || !answer.path.trim()) {
          throw new ColabToolError("no_answer", "OpenCodex did not confirm where the upload was stored.");
        }
        stored = answer.path;
        progress.doneBytes += bytes.byteLength;
      }
      return { remote_path: stored, bytes: file.size };
    } catch (error) {
      if (progress.unfinished && (error instanceof LocalFileError || (error instanceof ColabToolError && UNANSWERED.has(error.code)))) {
        error.message += ` ${progress.unfinished.note}`;
      }
      throw error;
    }
  }, () => file.close());
}

/** A staged result stays private until a single full-file read has matched the parts. */
async function confirmDownload(send: SendToColab, path: string, ticket: string, signal: AbortSignal, target: LocalTarget) {
  const timeout = idleDeadline(FILE_PART_TIMEOUT_MS);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const response = await send(path, {
      method: "GET", continuation: ticket, signal, timeoutMs: FILE_PART_TIMEOUT_MS, readDeadline: timeout.signal,
    });
    reader = response.body?.getReader();
    if (!reader || response.status !== 200 || response.headers.get("x-ocx-colab-verified") !== "v1") throw unverifiable();
    const expected = new TextEncoder().encode("true");
    let matched = 0;
    let lastTouch = performance.now();
    for (;;) {
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      timeout.signal.throwIfAborted();
      if (done) break;
      if (value.byteLength === 0) continue;
      timeout.progress();
      for (const byte of value) {
        if (!matched && byte === 32) continue;
        if (byte !== expected[matched++]) throw unverifiable();
      }
      if (performance.now() - lastTouch >= 60_000) {
        await target.touch();
        lastTouch = performance.now();
      }
    }
    if (matched !== expected.length) throw unverifiable();
  } catch (error) {
    if (error instanceof ColabToolError || error instanceof LocalFileError) throw error;
    throw unverifiable();
  } finally {
    timeout.close();
    void reader?.cancel().catch(() => undefined);
  }
}

const unverifiable = () => new ColabToolError("transfer_failed", "The source file changed or verification did not finish. The local file was not replaced.");

/** Fetch a file part by part into a temporary file, which takes its name only when it is complete. */
export async function startDownload(transfers: Transfers, send: SendToColab, { remotePath, path, runtime, overwrite, client }: DownloadRequest, allowed: AllowedFolders): Promise<string> {
  const target = await createLocalFile(path, posix.basename(remotePath), overwrite, allowed);
  return transfers.start("download", runtime, async (progress, signal) => {
    let continuation: string | null = null;
    let receipt: string | null = null;
    for (;;) {
      signal.throwIfAborted();
      const offset = progress.doneBytes;
      const response = await send(filesPath(runtime, { path: remotePath, offset, length: FILE_PART_BYTES, client, verification: "defer" }), { method: "GET", continuation, signal, timeoutMs: FILE_PART_TIMEOUT_MS });
      continuation = response.headers.get("x-ocx-colab-next");
      const ticket = response.headers.get("x-ocx-colab-verify");
      if ((response.status === 202) !== !!ticket || (ticket && continuation)) {
        await response.body?.cancel();
        throw unverifiable();
      }
      const header = response.headers.get("x-colab-file-size");
      const size = header !== null && /^\d{1,15}$/.test(header) ? Number(header) : progress.totalBytes;
      const bytes = new Uint8Array(await response.arrayBuffer());
      signal.throwIfAborted();
      const end = offset + bytes.byteLength;
      const changed = progress.totalBytes !== null && size !== null && size !== progress.totalBytes;
      if (changed || bytes.byteLength > FILE_PART_BYTES || (size !== null && (end > size || (bytes.byteLength === 0 && end < size)))) {
        throw new ColabToolError("transfer_failed", "The file changed on the runtime while it was fetched. Try again when nothing writes to it.");
      }
      progress.totalBytes = size;
      await target.write(bytes);
      progress.doneBytes = end;
      const finished = bytes.byteLength === 0 || end === size;
      if (ticket) {
        if (!finished) throw unverifiable();
        await confirmDownload(send, filesPath(runtime, { path: remotePath, offset: end, client, verification: "check" }), ticket, signal, target);
      }
      if (finished) {
        receipt = ticket ?? response.headers.get("x-ocx-colab-publish");
        break;
      }
    }
    signal.throwIfAborted();
    if (!receipt) throw unverifiable();
    const origin = { receipt, client };
    await target.commit(signal, await prepareFilePublication(send, signal, origin));
    return { path: target.path, bytes: progress.doneBytes };
  }, () => target.discard());
}
