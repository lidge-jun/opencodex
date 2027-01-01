import { inflateRawSync } from "node:zlib";

export const MAX_ZIP_BYTES = 512 * 1024;
export const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
export const DEFAULT_API_TIMEOUT_MS = 12_000;
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Extract the single JSON manifest from a GitHub Actions artifact ZIP archive.
 * Reads the Central Directory (not local-header sizes) so streaming bit-3 data-descriptor
 * ZIPs produced by `actions/upload-artifact` parse reliably, while enforcing strict
 * compressed/uncompressed caps and IEEE 802.3 CRC-32 validation.
 */
export function parseZipSingleEntry(buffer, options = {}) {
  const maxZipBytes = options.maxZipBytes ?? MAX_ZIP_BYTES;
  const maxManifestBytes = options.maxManifestBytes ?? MAX_MANIFEST_BYTES;
  if (!Buffer.isBuffer(buffer)) throw new Error("ZIP payload must be a Buffer");
  if (buffer.length < 22) throw new Error("ZIP payload too small");
  if (buffer.length > maxZipBytes) throw new Error(`ZIP payload exceeds ${maxZipBytes} byte cap`);

  // Find End of Central Directory record (0x06054b50), scanning backwards up to max 64 KiB comment.
  const minPos = Math.max(0, buffer.length - 22 - 65535);
  let eocdOffset = -1;
  for (let pos = buffer.length - 22; pos >= minPos; pos -= 1) {
    if (buffer.readUInt32LE(pos) === 0x06054b50) {
      const commentLen = buffer.readUInt16LE(pos + 20);
      if (pos + 22 + commentLen === buffer.length) {
        eocdOffset = pos;
        break;
      }
    }
  }
  if (eocdOffset < 0) throw new Error("ZIP End of Central Directory signature not found");

  const entryCount = buffer.readUInt16LE(eocdOffset + 10);
  if (entryCount !== 1) throw new Error(`Expected exactly 1 manifest entry in ZIP, found ${entryCount}`);
  const cdSize = buffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);
  if (cdOffset + cdSize > eocdOffset || cdOffset + 46 > buffer.length) {
    throw new Error("ZIP Central Directory bounds invalid");
  }
  if (buffer.readUInt32LE(cdOffset) !== 0x02014b50) {
    throw new Error("ZIP Central Directory entry signature mismatch");
  }

  const method = buffer.readUInt16LE(cdOffset + 10);
  const expectedCrc = buffer.readUInt32LE(cdOffset + 16);
  const compSize = buffer.readUInt32LE(cdOffset + 20);
  const uncompSize = buffer.readUInt32LE(cdOffset + 24);
  const nameLen = buffer.readUInt16LE(cdOffset + 28);
  const localHeaderOffset = buffer.readUInt32LE(cdOffset + 42);

  if (uncompSize > maxManifestBytes) {
    throw new Error(`Manifest uncompressed size ${uncompSize} exceeds ${maxManifestBytes} byte cap`);
  }
  if (compSize === 0xffffffff || uncompSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
    throw new Error("ZIP64 manifests are not permitted");
  }

  const fileNameEnd = cdOffset + 46 + nameLen;
  if (fileNameEnd > eocdOffset || fileNameEnd > buffer.length) {
    throw new Error("ZIP Central Directory filename exceeds Central Directory bounds");
  }
  const fileName = buffer.subarray(cdOffset + 46, fileNameEnd).toString("utf8");
  if (!fileName.endsWith(".json") || fileName.includes("..") || fileName.startsWith("/")) {
    throw new Error(`Unexpected manifest entry filename: ${fileName}`);
  }

  if (localHeaderOffset + 30 > buffer.length || buffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
    throw new Error("ZIP Local File Header signature invalid");
  }
  const localNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
  const localExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
  const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
  const dataEnd = dataStart + compSize;
  if (dataEnd > buffer.length) {
    throw new Error("ZIP compressed entry exceeds buffer bounds");
  }

  const compressed = buffer.subarray(dataStart, dataEnd);
  let output;
  if (method === 0) {
    if (compSize !== uncompSize) throw new Error("Stored ZIP entry size mismatch");
    output = compressed;
  } else if (method === 8) {
    output = inflateRawSync(compressed, { maxOutputLength: maxManifestBytes });
  } else {
    throw new Error(`Unsupported ZIP compression method ${method}`);
  }

  if (output.length > maxManifestBytes) {
    throw new Error(`Decompressed manifest exceeds ${maxManifestBytes} byte cap`);
  }
  if (output.length !== uncompSize) {
    throw new Error(`Decompressed size mismatch: expected ${uncompSize}, got ${output.length}`);
  }
  const actualCrc = crc32(output);
  if (actualCrc !== expectedCrc) {
    throw new Error(`ZIP CRC-32 mismatch: expected 0x${expectedCrc.toString(16)}, got 0x${actualCrc.toString(16)}`);
  }

  return { fileName, text: output.toString("utf8") };
}

export function createGitHubClient({ token, apiBase = "https://api.github.com", fetchImpl = fetch, timeoutMs = DEFAULT_API_TIMEOUT_MS }) {
  const baseHeaders = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    Authorization: `Bearer ${token}`,
    "User-Agent": "opencodex-slice-reuse/1",
  };

  async function withTimeoutFetch(url, init, consume, opts = {}) {
    const parentSignal = opts?.signal;
    if (parentSignal?.aborted) {
      throw parentSignal.reason instanceof Error
        ? parentSignal.reason
        : new Error("Slice reuse lookup deadline exceeded");
    }
    const controller = new AbortController();
    const onParentAbort = () => controller.abort(parentSignal.reason ?? new Error("Slice reuse lookup deadline exceeded"));
    if (parentSignal) parentSignal.addEventListener("abort", onParentAbort, { once: true });
    const timer = setTimeout(() => controller.abort(new Error(`Request timeout (${timeoutMs}ms)`)), timeoutMs);
    try {
      const res = await fetchImpl(url, { ...init, signal: controller.signal });
      return await consume(res, controller.signal);
    } finally {
      clearTimeout(timer);
      if (parentSignal) parentSignal.removeEventListener("abort", onParentAbort);
    }
  }

  async function getJson(path, opts = {}) {
    const url = path.startsWith("http") ? path : `${apiBase}${path}`;
    return await withTimeoutFetch(url, { headers: baseHeaders, redirect: "manual" }, async res => {
      if (!res.ok) {
        throw new Error(`GitHub API ${res.status} for ${path}`);
      }
      return await res.json();
    }, opts);
  }

  async function listPaginated(path, arrayKey, maxPages = 5, opts = {}) {
    const items = [];
    for (let page = 1; page <= maxPages; page += 1) {
      if (opts?.signal?.aborted) {
        throw opts.signal.reason instanceof Error
          ? opts.signal.reason
          : new Error("Slice reuse lookup deadline exceeded");
      }
      const sep = path.includes("?") ? "&" : "?";
      const data = await getJson(`${path}${sep}per_page=100&page=${page}`, opts);
      const batch = Array.isArray(data?.[arrayKey]) ? data[arrayKey] : [];
      items.push(...batch);
      if (batch.length < 100) break;
    }
    return items;
  }

  async function readBoundedZipResponse(finalRes, artifactId, signal) {
    if (!finalRes.ok) {
      throw new Error(`Artifact download failed (${finalRes.status}) for artifact ${artifactId}`);
    }
    const contentLength = Number(finalRes.headers.get("content-length") ?? "0");
    if (Number.isFinite(contentLength) && contentLength > MAX_ZIP_BYTES) {
      throw new Error(`Artifact ${artifactId} content-length ${contentLength} exceeds ${MAX_ZIP_BYTES} cap`);
    }
    if (finalRes.body && typeof finalRes.body.getReader === "function") {
      const reader = finalRes.body.getReader();
      const chunks = [];
      let total = 0;
      try {
        while (true) {
          if (signal?.aborted) {
            await reader.cancel().catch(() => {});
            throw signal.reason instanceof Error ? signal.reason : new Error("Artifact stream aborted");
          }
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > MAX_ZIP_BYTES) {
            await reader.cancel().catch(() => {});
            throw new Error(`Artifact ${artifactId} stream exceeds ${MAX_ZIP_BYTES} cap`);
          }
          chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
        }
      } finally {
        reader.releaseLock();
      }
      return Buffer.concat(chunks, total);
    }
    const buf = Buffer.from(await finalRes.arrayBuffer());
    if (buf.length > MAX_ZIP_BYTES) {
      throw new Error(`Artifact ${artifactId} size ${buf.length} exceeds ${MAX_ZIP_BYTES} cap`);
    }
    return buf;
  }

  /**
   * Download an artifact ZIP archive. Uses `redirect: "manual"` and strips the `Authorization`
   * header before following the 302 redirect to Azure Blob Storage so the GitHub token is
   * never leaked cross-origin. Timeout covers both headers and body/stream consumption.
   */
  async function downloadArtifactZip(repo, artifactId, opts = {}) {
    const url = `${apiBase}/repos/${repo}/actions/artifacts/${artifactId}/zip`;
    const firstResult = await withTimeoutFetch(url, { headers: baseHeaders, redirect: "manual" }, async (first, signal) => {
      if (first.status >= 300 && first.status < 400) {
        const location = first.headers.get("location");
        if (!location || !/^https:\/\//i.test(location)) {
          throw new Error(`Unsafe or missing artifact redirect URL for artifact ${artifactId}`);
        }
        return { redirect: location };
      }
      return { buf: await readBoundedZipResponse(first, artifactId, signal) };
    }, opts);
    if (firstResult.buf) return firstResult.buf;
    // Deliberately omit Authorization header on cross-origin Azure Blob redirect.
    return await withTimeoutFetch(
      firstResult.redirect,
      { headers: { "User-Agent": "opencodex-slice-reuse/1" }, redirect: "error" },
      (finalRes, signal) => readBoundedZipResponse(finalRes, artifactId, signal),
      opts,
    );
  }

  return { getJson, listPaginated, downloadArtifactZip };
}
