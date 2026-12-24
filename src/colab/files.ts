/**
 * Files of a runtime, one part per call, through the address Google returns for it.
 *
 * That address takes a token of its own. It is fetched when needed, kept in memory only and sent
 * to the origin Google named and nowhere else: a redirect is an error. The bytes come from and go
 * to the MCP process of the agent, so nothing here opens a local file.
 */
import { posix } from "node:path";
import { readBoundedResponseBytes } from "../lib/bounded-body";
import type { ColabClock } from "./clock";
import { ColabRequestError } from "./errors";
import { ColabApiError, getColabConnection, type ColabConnection } from "./google-api";
import type { ColabRuntimes, OwnRuntime } from "./runtimes";

export const FILE_PART_MAX_BYTES = 16 * 1024 * 1024;
const TOKEN_HEADER = "X-Colab-Runtime-Proxy-Token";
/** A token that ends sooner than this is replaced before it is used. */
const TOKEN_MARGIN_MS = 2 * 60_000;
const TRANSFER_TIMEOUT_MS = 180_000;
/** What a runtime does when it does not know the token, besides not knowing the file. */
const REFUSED = new Set([401, 403, 404]);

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

/** `path` is normalized, so it cannot climb out of the part of the address it is put behind. */
function address({ url }: ColabConnection, service: string, path: string): string {
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}/${service}${path.split("/").map(encodeURIComponent).join("/")}`;
}

function totalSize(response: Response): number | null {
  const range = /\/(\d+)$/.exec(response.headers.get("content-range") ?? "")?.[1];
  const size = Number(range ?? (response.status === 200 ? response.headers.get("content-length") ?? NaN : NaN));
  return Number.isSafeInteger(size) ? size : null;
}

export class ColabFiles {
  readonly #connections = new WeakMap<OwnRuntime, ColabConnection>();

  constructor(readonly runtimes: ColabRuntimes, readonly clock: ColabClock) {}

  /** Write part `part` of a file. The first one replaces the file, the others are added to it. */
  upload(id: string, path: string, part: number, last: boolean, bytes: Uint8Array, client: string | null = null): Promise<void> {
    if (bytes.byteLength > FILE_PART_MAX_BYTES) throw new ColabRequestError("file_too_large");
    return this.runtimes.transfer(id, { client, kind: "upload", begun: part > 1 }, async runtime => {
      if (part === 1) await this.#makeFolders(runtime, posix.dirname(path));
      const chunk = last ? part === 1 ? undefined : -1 : part;
      const content = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
      const response = await this.#putContents(runtime, path, { type: "file", format: "base64", content, ...(chunk === undefined ? {} : { chunk }) });
      if (!response.ok) throw new ColabRequestError("transfer_failed", `The runtime did not accept the file (HTTP ${response.status}).`);
    });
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
      await (await this.#putContents(runtime, path, { type: "directory" })).body?.cancel();
    }
  }

  async #putContents(runtime: OwnRuntime, path: string, body: Record<string, unknown>): Promise<Response> {
    const response = await this.#send(runtime, "api/contents", path, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    // The answer describes the file, which nobody asked for.
    await readBoundedResponseBytes(response, { maxBytes: 64 * 1024 }).catch(() => undefined);
    return response;
  }

  async #connection(runtime: OwnRuntime): Promise<ColabConnection> {
    const known = this.#connections.get(runtime);
    if (known && known.expiresAt - this.clock.now() > TOKEN_MARGIN_MS) return known;
    try {
      const connection = await getColabConnection(runtime.id, runtime.account);
      this.#connections.set(runtime, connection);
      return connection;
    } catch (error) {
      if (error instanceof ColabApiError && error.status === "NOT_FOUND" && await this.runtimes.confirmGone(runtime)) throw runtime.gone.signal.reason;
      throw error;
    }
  }

  /** A refused token looks like a missing file, so the request is made once more with a new one. */
  async #send(runtime: OwnRuntime, service: string, path: string, init: RequestInit): Promise<Response> {
    const first = await this.#connection(runtime);
    const response = await this.#sendOnce(runtime, first, service, path, init);
    if (!REFUSED.has(response.status)) return response;
    this.#connections.delete(runtime);
    const second = await this.#connection(runtime);
    if (second.token === first.token) return response;
    await response.body?.cancel();
    return this.#sendOnce(runtime, second, service, path, init);
  }

  async #sendOnce(runtime: OwnRuntime, connection: ColabConnection, service: string, path: string, init: RequestInit): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set(TOKEN_HEADER, connection.token);
    try {
      return await fetch(address(connection, service, path), {
        ...init, headers, redirect: "manual", signal: AbortSignal.any([runtime.gone.signal, AbortSignal.timeout(TRANSFER_TIMEOUT_MS)]),
      });
    } catch {
      if (runtime.gone.signal.aborted) throw runtime.gone.signal.reason;
      // The system's own text can describe the request, and that carries the token.
      throw new ColabRequestError("transfer_failed");
    }
  }
}
