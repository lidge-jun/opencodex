import { createHash, randomUUID, type Hash } from "node:crypto";
import { posix } from "node:path";
import { readBoundedResponseBytes } from "../lib/bounded-body";
import { idleDeadline } from "./clock";
import { REQUEST_TIMEOUT_MS, RuntimeUnreachableError, type ColabConnections } from "./connection";
import { ColabRequestError } from "./errors";
import type { ColabRuntimes, OwnRuntime } from "./runtimes";

export const FILE_PART_MAX_BYTES = 16 * 1024 * 1024;

interface FilePart {
  bytes: Uint8Array;
  continuation?: string;
  verification?: string;
  publication?: string;
  fileSize: number | null;
}

interface SentPart {
  part: number;
  last: boolean;
  bytes: Uint8Array;
  upload: string | null;
  client: string | null;
  continuation?: string | null;
  caller: AbortSignal;
}

export function remotePath(path: string): string {
  const absolute = posix.normalize(posix.isAbsolute(path) ? path : `/content/${path}`);
  if (path.trim() === "" || path.length > 4_096 || /[\u0000-\u001f\u007f]/.test(path) || absolute.endsWith("/")) {
    throw new ColabRequestError("invalid_body", "The remote path must name a file, for example data/table.csv, which means /content/data/table.csv.");
  }
  return absolute;
}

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

type DownloadVersion = { size: number | null } & ({ etag: string; digest?: never } | { digest: Hash; etag?: never });

function changedFile(): ColabRequestError {
  return new ColabRequestError("transfer_failed", "The runtime file changed or its version could not be verified. Try again when nothing writes to it.");
}

interface Continuation {
  runtime: WeakRef<OwnRuntime>;
  scope: string;
  next: number;
  expires: number;
  download?: DownloadVersion;
}

export class ColabFiles {
  readonly #continuations = new Map<string, Continuation>();
  readonly #publications = new Map<string, { client: string; account: string; registrationId: string; expires: number }>();

  #ready(runtime: OwnRuntime, client: string, receipt: string = randomUUID()): string {
    if (this.#publications.size >= 128) this.#publications.delete(this.#publications.keys().next().value!);
    this.#publications.set(receipt, {
      client, account: runtime.account, registrationId: runtime.registrationId, expires: this.clock.now() + 15 * 60_000,
    });
    return receipt;
  }

  assertPublication(receipt: string, client: string | null): void {
    const origin = this.#publications.get(receipt);
    if (!origin || this.clock.now() >= origin.expires) {
      this.#publications.delete(receipt);
      throw new ColabRequestError("runtime_not_found");
    }
    if (origin.client !== client) throw new ColabRequestError("runtime_not_found");
    this.runtimes.assertRegistered(origin);
  }

  constructor(readonly runtimes: ColabRuntimes, readonly connections: ColabConnections, readonly clock: { now(): number } = Date) {}

  #issue(runtime: OwnRuntime, scope: string, next: number, download?: DownloadVersion): string {
    const key = randomUUID();
    if (this.#continuations.size >= 128) this.#continuations.delete(this.#continuations.keys().next().value!);
    this.#continuations.set(key, { runtime: new WeakRef(runtime), scope, next, download, expires: this.clock.now() + 15 * 60_000 });
    return key;
  }

  #take(key: string | null | undefined, scope: string, next: number): { runtime: OwnRuntime; download?: DownloadVersion } | undefined {
    if (key == null) return undefined;
    const entry = this.#continuations.get(key);
    const runtime = entry?.runtime.deref();
    if (!entry || !runtime || this.clock.now() >= entry.expires) {
      this.#continuations.delete(key);
      throw new ColabRequestError("runtime_not_found");
    }
    if (entry.scope !== scope || entry.next !== next) throw new ColabRequestError("runtime_not_found");
    this.#continuations.delete(key);
    return { runtime, download: entry.download };
  }

  upload(id: string, path: string, { part, last, bytes, upload, client, caller, continuation }: SentPart): Promise<string | undefined> {
    if (bytes.byteLength > FILE_PART_MAX_BYTES) throw new ColabRequestError("file_too_large");
    const whole = part === 1 && last;
    const written = whole ? path : partialPath(path, upload);
    const scope = JSON.stringify(["upload", id, path, client, upload]);
    const previous = this.#take(continuation, scope, part)?.runtime;
    return this.runtimes.transfer(id, { client, kind: "upload", previous }, async runtime => {
      if (part === 1) await this.#makeFolders(runtime, posix.dirname(path));
      const content = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
      try {
        const response = await this.#contents(runtime, "PUT", written, { type: "file", format: "base64", content, ...(whole ? {} : { chunk: last ? -1 : part }) });
        if (!response.ok) throw new ColabRequestError("transfer_failed", `The runtime did not accept the file (HTTP ${response.status}). Nothing at the remote path was changed.`);
        if (caller.aborted) throw new ColabRequestError("transfer_failed");
      } catch (error) {
        if (!whole) void this.#contents(runtime, "DELETE", written).catch(() => undefined);
        throw error;
      }
      if (last && !whole) await this.#rename(runtime, written, path, caller);
      return last || (part !== 1 && !previous) ? undefined : this.#issue(runtime, scope, part + 1);
    });
  }

  async #rename(runtime: OwnRuntime, from: string, to: string, caller: AbortSignal): Promise<void> {
    const name = posix.basename(from);
    const backup = `.ocx-previous-${randomUUID()}`;
    const saved = posix.join(posix.dirname(to), backup);
    const move = async (source: string, destination: string, saving = false): Promise<Response> => {
      try {
        return await this.#contents(runtime, "PATCH", source, { path: destination.slice(1) });
      } catch (error) {
        if (runtime.gone.signal.aborted) throw error;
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
      const reason = published ? `HTTP ${published.status}` : "cancelled";
      throw new ColabRequestError("transfer_failed", `The completed upload is at ${name} (${reason}). The previous file is at ${backup}. Check the requested path before restoring either file.`);
    }
    const removed = await this.#contents(runtime, "DELETE", saved).catch(() => null);
    if (!removed?.ok && removed?.status !== 404) {
      throw new ColabRequestError("transfer_failed", `The new file is in place. Do not upload it again. Check for the previous file at ${backup} in the same folder.`);
    }
  }

  async #isFile(runtime: OwnRuntime, path: string): Promise<boolean> {
    const response = await this.#send(runtime, "files", path, { headers: { Range: "bytes=0-0" } });
    await response.body?.cancel();
    return response.ok || response.status === 416;
  }

  download(id: string, path: string, offset: number, length: number, client: string | null = null, continuation?: string | null,
    options: { deferVerification?: boolean; caller?: AbortSignal } = {}): Promise<FilePart> {
    const scope = JSON.stringify(["download", id, path, client]);
    const receipt = this.#take(continuation, scope, offset);
    const version = receipt?.download;
    return this.runtimes.transfer(id, { client, kind: "download", previous: receipt?.runtime }, async runtime => {
      const { bytes, fileSize, etag, eof } = await this.#readPart(runtime, path, offset, length, version, options.caller);
      const complete = (): FilePart => {
        if (!options.deferVerification || !client || (offset !== 0 && !version)) return { bytes, fileSize };
        return { bytes, fileSize, publication: this.#ready(runtime, client) };
      };
      if (eof) {
        if (version?.digest && options.deferVerification) {
          version.size = fileSize;
          return { bytes, fileSize, verification: this.#issue(runtime, JSON.stringify(["verify", id, path, client]), offset, version) };
        }
        if (version?.digest) await this.#verifyDownload(runtime, path, version.digest, offset, fileSize === offset, options.caller);
        return complete();
      }
      const next = offset + bytes.byteLength;
      if (offset !== 0 && !version) return { bytes, fileSize };
      if (fileSize !== null && (next > fileSize || (!bytes.byteLength && next < fileSize))) throw changedFile();
      const more = bytes.byteLength > 0 && (fileSize === null || next < fileSize);
      if (!more && !version) return complete();
      const pinned: DownloadVersion = version ?? (etag && /^"[\x21\x23-\x7e]*"$/.test(etag)
        ? { size: fileSize, etag } : { size: fileSize, digest: createHash("sha256") });
      pinned.size = fileSize;
      pinned.digest?.update(bytes);
      if (more) return { bytes, fileSize, continuation: this.#issue(runtime, scope, next, pinned) };
      if (pinned.digest && options.deferVerification) {
        return { bytes, fileSize, verification: this.#issue(runtime, JSON.stringify(["verify", id, path, client]), next, pinned) };
      }
      if (pinned.digest) await this.#verifyDownload(runtime, path, pinned.digest, next, fileSize === next, options.caller);
      return complete();
    });
  }

  async #readPart(runtime: OwnRuntime, path: string, offset: number, length: number, version?: DownloadVersion, caller?: AbortSignal) {
    const headers = new Headers({ Range: `bytes=${offset}-${offset + length - 1}`, "Accept-Encoding": "identity" });
    if (version?.etag) headers.set("If-Match", version.etag);
    const timeout = idleDeadline(REQUEST_TIMEOUT_MS);
    try {
      const response = await this.#send(runtime, "files", path, { headers, signal: caller }, timeout.signal);
      const fileSize = totalSize(response) ?? version?.size ?? null;
      const etag = response.headers.get("etag");
      if (response.status === 416) {
        await response.body?.cancel();
        if (version && ((fileSize !== null && offset !== fileSize) || (version.size !== null && version.size !== fileSize))) throw changedFile();
        if (version?.etag) {
          if (etag === null && totalSize(response) === offset) {
            await this.#checkTag(runtime, path, version.etag, offset, caller);
          } else if (etag !== version.etag || fileSize !== offset) throw changedFile();
        }
        return { bytes: new Uint8Array(0), fileSize, etag, eof: true };
      }
      if (response.status !== 206 && response.status !== 200) {
        await response.body?.cancel();
        if (response.status === 404) throw new ColabRequestError("file_not_found");
        if (response.status === 412) throw changedFile();
        throw new ColabRequestError("transfer_failed", `The runtime did not send the file (HTTP ${response.status}).`);
      }
      if ((version?.etag && etag !== version.etag) || (version?.size != null && version.size !== fileSize) ||
          (response.status === 206 && !response.headers.get("content-range")?.startsWith(`bytes ${offset}-`))) {
        await response.body?.cancel();
        throw changedFile();
      }
      const bytes = await this.#read(response, response.status === 200 ? offset : 0, length, timeout.progress);
      return { bytes, fileSize, etag, eof: false };
    } finally { timeout.close(); }
  }

  async #checkTag(runtime: OwnRuntime, path: string, etag: string, size: number, signal?: AbortSignal): Promise<void> {
    const probe = await this.#send(runtime, "files", path, {
      headers: { Range: "bytes=0-0", "If-Match": etag, "Accept-Encoding": "identity" }, signal,
    });
    await probe.body?.cancel();
    const range = probe.headers.get("content-range");
    if (probe.headers.get("etag") !== etag || (probe.status === 206
      ? range !== `bytes 0-0/${size}` && range !== "bytes 0-0/*"
      : probe.status !== 200 || totalSize(probe) !== size)) throw changedFile();
  }

  verification(id: string, path: string, size: number, client: string | null, ticket: string | null) {
    const receipt = this.#take(ticket, JSON.stringify(["verify", id, path, client]), size);
    const digest = receipt?.download?.digest;
    if (!receipt || !digest) throw new ColabRequestError("runtime_not_found");
    const knownEnd = receipt.download?.size === size;
    return async (caller: AbortSignal, progress: () => void): Promise<void> => {
      await this.runtimes.transfer(id, {
        client, kind: "download", previous: receipt.runtime,
      }, runtime => this.#verifyDownload(runtime, path, digest, size, knownEnd, caller, progress));
      caller.throwIfAborted();
      if (client && ticket) this.#ready(receipt.runtime, client, ticket);
    };
  }

  async #verifyDownload(runtime: OwnRuntime, path: string, assembled: Hash, size: number, knownEnd: boolean,
    caller?: AbortSignal, progress?: () => void): Promise<void> {
    const timeout = idleDeadline(REQUEST_TIMEOUT_MS);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      caller?.throwIfAborted();
      const response = await this.#send(runtime, "files", path, {
        headers: { Range: `bytes=0-${size}`, "Accept-Encoding": "identity" }, signal: caller,
      }, timeout.signal);
      reader = response.body?.getReader();
      const total = totalSize(response);
      const range = response.headers.get("content-range");
      const fullRange = range === `bytes 0-${size - 1}/${size}` || (knownEnd && range === `bytes 0-${size - 1}/*`);
      if (!reader || (total !== null && total !== size) ||
          (response.status !== 200 && !(response.status === 206 && fullRange))) {
        throw changedFile();
      }
      const current = createHash("sha256");
      let seen = 0;
      for (;;) {
        const { value, done } = await reader.read();
        caller?.throwIfAborted();
        timeout.signal.throwIfAborted();
        if (done) break;
        if (value.byteLength === 0) continue;
        timeout.progress();
        progress?.();
        seen += value.byteLength;
        if (seen > size) throw changedFile();
        current.update(value);
      }
      if (seen !== size || !current.digest().equals(assembled.digest())) throw changedFile();
    } catch (error) {
      throw error instanceof ColabRequestError ? error : new ColabRequestError("transfer_failed");
    } finally {
      timeout.close();
      void reader?.cancel().catch(() => undefined);
    }
  }

  async #read(response: Response, skip: number, length: number, progress: () => void): Promise<Uint8Array> {
    const reader = response.body?.getReader();
    const kept = new Uint8Array(length);
    let position = 0;
    let filled = 0;
    try {
      while (reader && filled < length) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value.byteLength > 0) progress();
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
    await readBoundedResponseBytes(response, { maxBytes: 64 * 1024 }).catch(() => undefined);
    return response;
  }

  async #send(runtime: OwnRuntime, service: string, path: string, init: RequestInit, readDeadline?: AbortSignal): Promise<Response> {
    try {
      return await this.connections.send(runtime, `/${service}${path.split("/").map(encodeURIComponent).join("/")}`, init, readDeadline);
    } catch (error) {
      throw error instanceof RuntimeUnreachableError ? new ColabRequestError("transfer_failed") : error;
    }
  }
}
