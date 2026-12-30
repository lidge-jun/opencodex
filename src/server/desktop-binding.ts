import type { PackageTreeIntegrityGuard } from "../lib/package-tree-integrity";
import { createHash, createHmac } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { DEFAULT_CATALOG_PATH } from "../codex/paths";
import {
  LOCAL_MANAGEMENT_CAPABILITY_EXPIRES_AT_HEADER,
  LOCAL_MANAGEMENT_NONCE_HEADER,
  LOCAL_MANAGEMENT_READ_PATHS,
} from "../lib/local-management-capability";
import type { OcxConfig } from "../types";
import { nativeCompatibilityOwner } from "../codex/desktop-compatibility/routing-binding";
import { LOCAL_ATTESTATION_PROOF_HEADER } from "../lib/local-management-attestation";

type Endpoint = { hostname?: string; port?: number };
const header = "x-opencodex-desktop-binding";

async function catalogDigest() {
  if (await realpath(DEFAULT_CATALOG_PATH) !== DEFAULT_CATALOG_PATH) throw Error();
  const file = await open(DEFAULT_CATALOG_PATH, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || before.uid !== BigInt(process.getuid!()) || (before.mode & 0o022n)
      || before.nlink !== 1n || before.size < 1n || before.size > 16777216n) throw Error();
    const hash = createHash("sha256");
    const chunk = Buffer.alloc(65536);
    let remaining = Number(before.size);
    while (remaining) {
      const { bytesRead } = await file.read(chunk, 0, Math.min(remaining, chunk.length));
      if (!bytesRead) throw Error();
      hash.update(chunk.subarray(0, bytesRead));
      remaining -= bytesRead;
    }
    const after = await stat(DEFAULT_CATALOG_PATH, { bigint: true });
    if (before.dev !== after.dev || before.ino !== after.ino || before.ctimeNs !== after.ctimeNs
      || before.size !== after.size || await realpath(DEFAULT_CATALOG_PATH) !== DEFAULT_CATALOG_PATH) throw Error();
    return hash.digest("hex");
  } finally {
    await file.close();
  }
}

export function createDesktopReadSigner(config: OcxConfig, integrity: PackageTreeIntegrityGuard, secret: string) {
  const managementIngress = config.runtimeRole === "hub" && config.hub?.managementIngress?.enabled;
  return async (req: Request, response: Response, proof: string, main: Endpoint, onMain: boolean, healthy: boolean) => {
    const headers = new Headers(response.headers);
    headers.set(LOCAL_ATTESTATION_PROOF_HEADER, proof);
    const signed = new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    if (onMain && healthy && !managementIngress && req.headers.get(header) === "v1") {
      await attachDesktopBinding(req, signed, integrity, secret, main, config);
    }
    return signed;
  };
}

async function attachDesktopBinding(
  req: Request, response: Response, integrity: PackageTreeIntegrityGuard, secret: string, main: Endpoint, config: OcxConfig,
) {
  const owner = nativeCompatibilityOwner();
  if (!owner || owner.config !== config || owner.hostname !== main.hostname || owner.port !== main.port
    || !response.ok || req.method !== "GET" || req.headers.has("origin")) return;
  const url = new URL(req.url);
  const host = main.hostname;
  const port = main.port;
  const loop = owner.loopbackPort;
  if (url.pathname !== LOCAL_MANAGEMENT_READ_PATHS.systemMemory || url.search
    || !host || !isIPv4(host) || !/^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)
    || !port || !loop || port === loop
    || url.origin !== `http://${host}:${port}` || req.headers.get("host") !== url.host) return;
  const nonce = req.headers.get(LOCAL_MANAGEMENT_NONCE_HEADER);
  const expiry = req.headers.get(LOCAL_MANAGEMENT_CAPABILITY_EXPIRES_AT_HEADER);
  if (!nonce || !expiry) return;
  try {
    if (!integrity.status(true).ok) return;
    const digest = await catalogDigest();
    if (!integrity.status(true).ok) return;
    if (Date.now() >= Number(expiry) || main.port !== port || nativeCompatibilityOwner() !== owner || owner.loopbackPort !== loop || owner.hostname !== host || owner.port !== port) return;
    const payload = ["opencodex-desktop-binding-v1", nonce, expiry, process.pid,
      "main", host, port, "desktop", "127.0.0.1", loop, digest].join("\n");
    response.headers.set("Cache-Control", "no-store");
    response.headers.set(header, createHmac("sha256", secret).update(payload).digest("base64url"));
  } catch {
    return;
  }
}
