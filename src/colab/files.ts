/**
 * Files of a runtime, one part per call. The bytes come from and go to the MCP process of the
 * agent, so nothing here opens a local file.
 */
import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { readBoundedResponseBytes } from "../lib/bounded-body";
import { RuntimeUnreachableError, type ColabConnections } from "./connection";
import { ColabRequestError } from "./errors";
import type { ColabRuntimes, OwnRuntime } from "./runtimes";

export const FILE_PART_MAX_BYTES = 16 * 1024 * 1024;

export interface FilePart {
  bytes: Uint8Array;
  /** Size of the whole file when the runtime says it. */
  fileSize: number | null;
}

/** One part of an upload as its sender hands it over. */
export interface SentPart {
  part: number;
  last: boolean;
  bytes: Uint8Array;
  /** The ID its sender gave this upload. A file in one part needs none. */
  upload: string | null;
  client: string | null;
  /** Aborts when the sender stops waiting. It sends no further part then. */
  caller: AbortSignal;
}

/** An absolute path on the runtime. A relative one means `/content/...`, where Colab starts. */
export function remotePath(path: string): string {
  const absolute = posix.normalize(posix.isAbsolute(path) ? path : `/content/${path}`);
  if (path.trim() === "" || path.length > 4_096 || /[\u0000-\u001f\u007f]/.test(path) || absolute.endsWith("/")) {
    throw new ColabRequestError("invalid_body", "The remote path must name a file, for example data/table.csv, which means /content/data/table.csv.");
  }
  return absolute;
}

/** Where the parts of an upload are collected. No two uploads share it, also not when one is sent again while it still runs. */
function partialPath(path: string, upload: string | null): string {
  if (upload === null || !/^[A-Za-z0-9-]{1,64}$/.test(upload)) {
    throw new ColabRequestError("invalid_body", "upload must be an ID of this upload, the same for each of its parts: 1 to 64 letters, digits or hyphens.");
  }
  return posix.join(posix.dirname(path), `.ocx-upload-${upload}`);
}

function totalSize(response: Response): number | null {
  const range = /\/(\d+)$/.exec(response.headers.get("content-range") ?? "")?.[1];
  const size = Number(range ?? (response.status === 200 ? response.headers.get("content-length") ?? NaN : NaN));
  return Number.isSafeInteger(size) ? size : null;
}

export class ColabFiles {
  constructor(readonly runtimes: ColabRuntimes, readonly connections: ColabConnections) {}

  /**
   * Write part `part` of a file. Several parts are collected beside the target, whose name they get
   * with the last one. So an upload that breaks off leaves what was there before, and never half a file.
   */
  upload(id: string, path: string, { part, last, bytes, upload, client, caller }: SentPart): Promise<void> {
    if (bytes.byteLength > FILE_PART_MAX_BYTES) throw new ColabRequestError("file_too_large");
    const whole = part === 1 && last;
    const written = whole ? path : partialPath(path, upload);
    return this.runtimes.transfer(id, { client, kind: "upload", begun: part > 1 }, async runtime => {
      if (part === 1) await this.#makeFolders(runtime, posix.dirname(path));
      const content = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
      try {
        const response = await this.#contents(runtime, "PUT", written, { type: "file", format: "base64", content, ...(whole ? {} : { chunk: last ? -1 : part }) });
        if (!response.ok) throw new ColabRequestError("transfer_failed", `The runtime did not accept the file (HTTP ${response.status}). Nothing at the remote path was changed.`);
        if (caller.aborted) throw new ColabRequestError("transfer_failed");
      } catch (error) {
        // The upload ends here, and the next one collects its parts elsewhere.
        if (!whole) void this.#contents(runtime, "DELETE", written).catch(() => undefined);
        throw error;
      }
      if (last && !whole) await this.#rename(runtime, written, path, caller);
    });
  }

  /** PATCH never replaces an existing name. Keep both files recoverable until publication is confirmed. */
  async #rename(runtime: OwnRuntime, from: string, to: string, caller: AbortSignal): Promise<void> {
    const name = posix.basename(from);
    const backup = `.ocx-previous-${randomUUID()}`;
    const saved = posix.join(posix.dirname(to), backup);
    const move = async (source: string, destination: string, saving = false): Promise<Response> => {
      try {
        return await this.#contents(runtime, "PATCH", source, { path: destination.slice(1) });
      } catch (error) {
        if (runtime.gone.signal.aborted) throw error;
        // A lost answer does not tell us which name the runtime kept. Never retry it or delete either file.
        const previous = saving ? ` The previous file may be at the requested path or at ${backup}.` : "";
        throw new ColabRequestError("transfer_failed", `The runtime did not confirm the rename. Check the requested path and ${name} in the same folder before continuing.${previous}`);
      }
    };
    const first = await move(from, to);
    if (first.ok) return;
    if (first.status !== 409 || caller.aborted || !await this.#isFile(runtime, to)) {
      throw new ColabRequestError("transfer_failed", `The runtime could not rename the upload (HTTP ${first.status}). The completed upload is beside the requested path as ${name}.`);
    }
    if (caller.aborted || !(await move(to, saved, true)).ok) {
      throw new ColabRequestError("transfer_failed", `The previous file could not be set aside. Check the requested path before using the upload at ${name}.`);
    }
    const published = caller.aborted ? null : await move(from, to, true);
    if (!published?.ok) {
      // A concurrent writer may have taken the destination. A refused restore preserves both files.
      const restored = await move(saved, to, true);
      const reason = published ? `HTTP ${published.status}` : "cancelled";
      const previous = restored.ok ? "The previous file was restored." : `The previous file is at ${backup}. Check the requested path before restoring it.`;
      throw new ColabRequestError("transfer_failed", `The completed upload is at ${name} (${reason}). ${previous}`);
    }
    const removed = await this.#contents(runtime, "DELETE", saved).catch(() => null);
    if (!removed?.ok && removed?.status !== 404) {
      throw new ColabRequestError("transfer_failed", `The new file is in place. Do not upload it again. Check for the previous file at ${backup} in the same folder.`);
    }
  }

  async #isFile(runtime: OwnRuntime, path: string): Promise<boolean> {
    const response = await this.#send(runtime, "files", path, { headers: { Range: "bytes=0-0" } });
    await response.body?.cancel();
    // An empty file has no first byte.
    return response.ok || response.status === 416;
  }

  /** Read up to `length` bytes from `offset`. No bytes mean that the file ends before it. */
  download(id: string, path: string, offset: number, length: number, client: string | null = null): Promise<FilePart> {
    return this.runtimes.transfer(id, { client, kind: "download", begun: offset > 0 }, async runtime => {
      const response = await this.#send(runtime, "files", path, { headers: { Range: `bytes=${offset}-${offset + length - 1}`, "Accept-Encoding": "identity" } });
      if (response.status === 416) {
        await response.body?.cancel();
        return { bytes: new Uint8Array(0), fileSize: totalSize(response) };
      }
      if (response.status !== 206 && response.status !== 200) {
        await response.body?.cancel();
        if (response.status === 404) throw new ColabRequestError("file_not_found");
        throw new ColabRequestError("transfer_failed", `The runtime did not send the file (HTTP ${response.status}).`);
      }
      const fileSize = totalSize(response);
      // A whole file in place of a range starts at its beginning.
      const skip = response.status === 200 ? offset : 0;
      return { bytes: await this.#read(response, skip, length), fileSize };
    });
  }

  async #read(response: Response, skip: number, length: number): Promise<Uint8Array> {
    const reader = response.body?.getReader();
    const kept = new Uint8Array(length);
    let position = 0;
    let filled = 0;
    try {
      while (reader && filled < length) {
        const { value, done } = await reader.read();
        if (done) break;
        const wanted = value.subarray(Math.max(0, skip - position)).subarray(0, length - filled);
        kept.set(wanted, filled);
        filled += wanted.byteLength;
        position += value.byteLength;
      }
    } catch {
      throw new ColabRequestError("transfer_failed");
    } finally {
      void reader?.cancel().catch(() => undefined);
    }
    return kept.subarray(0, filled);
  }

  /** The runtime makes one level per request and accepts one that exists. The upload itself shows whether they are there. */
  async #makeFolders(runtime: OwnRuntime, folder: string): Promise<void> {
    const names = folder.split("/").filter(Boolean);
    for (const [index] of names.entries()) {
      const path = `/${names.slice(0, index + 1).join("/")}`;
      if (path === "/content") continue;
      await this.#contents(runtime, "PUT", path, { type: "directory" });
    }
  }

  async #contents(runtime: OwnRuntime, method: "PUT" | "PATCH" | "DELETE", path: string, body?: Record<string, unknown>): Promise<Response> {
    const response = await this.#send(runtime, "api/contents", path, { method, ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}) });
    // The answer describes the file, which nobody asked for.
    await readBoundedResponseBytes(response, { maxBytes: 64 * 1024 }).catch(() => undefined);
    return response;
  }

  /** `path` is normalized, so it cannot climb out of the service it is put behind. */
  async #send(runtime: OwnRuntime, service: string, path: string, init: RequestInit): Promise<Response> {
    try {
      return await this.connections.send(runtime, `/${service}${path.split("/").map(encodeURIComponent).join("/")}`, init);
    } catch (error) {
      throw error instanceof RuntimeUnreachableError ? new ColabRequestError("transfer_failed") : error;
    }
  }
}
