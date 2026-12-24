/**
 * Files of a runtime, one part per call. The bytes come from and go to the MCP process of the
 * agent, so nothing here opens a local file.
 */
import { createHash } from "node:crypto";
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

/** An absolute path on the runtime. A relative one means `/content/...`, where Colab starts. */
export function remotePath(path: string): string {
  const absolute = posix.normalize(posix.isAbsolute(path) ? path : `/content/${path}`);
  if (path.trim() === "" || path.length > 4_096 || /[\u0000-\u001f\u007f]/.test(path) || absolute.endsWith("/")) {
    throw new ColabRequestError("invalid_body", "The remote path must name a file, for example data/table.csv, which means /content/data/table.csv.");
  }
  return absolute;
}

/** Where the parts of an upload are collected. The same upload tried again starts it anew, and two clients never share one. */
function partialPath(path: string, client: string | null): string {
  return posix.join(posix.dirname(path), `.ocx-upload-${createHash("sha256").update(JSON.stringify([client, path])).digest("hex").slice(0, 16)}`);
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
  upload(id: string, path: string, part: number, last: boolean, bytes: Uint8Array, client: string | null = null): Promise<void> {
    if (bytes.byteLength > FILE_PART_MAX_BYTES) throw new ColabRequestError("file_too_large");
    return this.runtimes.transfer(id, { client, kind: "upload", begun: part > 1 }, async runtime => {
      const whole = part === 1 && last;
      const written = whole ? path : partialPath(path, client);
      if (part === 1) await this.#makeFolders(runtime, posix.dirname(path));
      const content = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
      const response = await this.#contents(runtime, "PUT", written, { type: "file", format: "base64", content, ...(whole ? {} : { chunk: last ? -1 : part }) });
      if (!response.ok) throw new ColabRequestError("transfer_failed", `The runtime did not accept the file (HTTP ${response.status}). Nothing at the remote path was changed.`);
      if (last && !whole) await this.#rename(runtime, written, path);
    });
  }

  /** Give a complete file its name. The file that has it now goes only when the new one can take its place. */
  async #rename(runtime: OwnRuntime, from: string, to: string): Promise<void> {
    const rename = (): Promise<Response> => this.#contents(runtime, "PATCH", from, { path: to.slice(1) });
    let response = await rename();
    // The name is taken. Deleting a folder would delete everything in it.
    const taken = response.status === 409;
    if (taken && await this.#isFile(runtime, to)) {
      await this.#contents(runtime, "DELETE", to);
      response = await rename();
    }
    if (response.ok) return;
    const reason = response.status === 409 ? "something else has its name" : `the runtime could not rename it (HTTP ${response.status})`;
    throw new ColabRequestError("transfer_failed", `The whole file arrived, but ${reason}. It is in the same folder as ${posix.basename(from)}: rename it with code, or upload it under another name.`);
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
