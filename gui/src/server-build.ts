/**
 * Which build answers at an address, read from the capability document or the health routes.
 * Used by the version guard (runtime-compatibility.ts) and by the recovery of missing files
 * (lib/chunk-recovery.ts), which runs before the dashboard itself has loaded.
 */
import { EXPECTED_BUILD, negotiateRuntimeCapabilities } from "../../src/protocols/runtime-capabilities";
import { discardResponseBody } from "./bounded-fetch";

export interface BuildIdentity {
  version: string | null;
  /** Null for a build that does not know its commit (source checkout, Docker, standalone). */
  buildSha: string | null;
}

export type ServerContract =
  /** The capability document was read and understood. */
  | "current"
  /** 404: v2.100.38 or older, baseline behavior only. */
  | "legacy"
  /** The document names a requirement this dashboard does not know, or cannot be read. */
  | "unsupported"
  /** The session was refused (401 or 403). At most the public health route named the build. */
  | "denied"
  /** Read from /healthz alone, where no such document exists. */
  | "health-only";

export interface ServerRuntime extends BuildIdentity {
  contract: ServerContract;
  deniedStatus?: number;
  /** The server advertises that it refuses a write prepared for another build. */
  comparesBuilds?: boolean;
}

export const NO_BUILD: BuildIdentity = { version: null, buildSha: null };

class ServerCheckError extends Error {
  constructor(status: number) {
    super("server version check failed (" + status + ")");
    this.name = "ServerCheckError";
  }
}

function buildIdentity(body: unknown): BuildIdentity {
  const row = body && typeof body === "object" ? body as { version?: unknown; buildSha?: unknown } : {};
  return {
    version: typeof row.version === "string" && row.version ? row.version : null,
    buildSha: typeof row.buildSha === "string" && /^[0-9a-f]{40}$/.test(row.buildSha) ? row.buildSha : null,
  };
}

type ServerRequest = (url: string, init: RequestInit) => Promise<Response>;

/** Null when the route is not served here, or another program answers on this address. */
async function readHealthBuild(url: string, signal: AbortSignal, request: ServerRequest): Promise<BuildIdentity | null> {
  const response = await request(url, { cache: "no-store", signal });
  if (!response.ok) {
    discardResponseBody(response);
    if (response.status >= 500) throw new ServerCheckError(response.status);
    return null;
  }
  const body = await response.json().catch(() => null) as { service?: unknown } | null;
  if (body?.service !== "opencodex") return null;
  const build = buildIdentity(body);
  return build.version === null ? null : build;
}

async function readOptionalHealthBuild(url: string, signal: AbortSignal, request: ServerRequest): Promise<BuildIdentity | null> {
  try { return await readHealthBuild(url, signal, request); }
  catch (error) {
    if (signal.aborted) throw error;
    return null;
  }
}

/**
 * "management" reads the authenticated capability document and falls back to the health routes.
 * "health" reads only /healthz, for the machine listener of a connected Child, which serves no other
 * /api route.
 */
export type RuntimeSource = "management" | "health";

/**
 * Null: the server answered, but did not say which build it is. Throws when it did not answer.
 * The default request is the dashboard's own fetch, which renews an expired session.
 */
export async function readServerRuntime(
  base: string, source: RuntimeSource, signal: AbortSignal, request: ServerRequest = (url, init) => fetch(url, init),
): Promise<ServerRuntime | null> {
  if (source === "health") {
    const build = await readHealthBuild(base + "/healthz", signal, request);
    return build && { ...build, contract: "health-only" };
  }
  const response = await request(base + "/api/system/capabilities", { cache: "no-store", signal });
  if (response.status === 200) {
    const body: unknown = await response.json().catch(() => null);
    try {
      const capabilities = negotiateRuntimeCapabilities(200, body)!;
      return { version: capabilities.version, buildSha: capabilities.buildSha, contract: "current", comparesBuilds: capabilities.optional.includes(EXPECTED_BUILD) };
    } catch {
      return { ...buildIdentity(body), contract: "unsupported" };
    }
  }
  discardResponseBody(response);
  if (response.status === 404) {
    // A Hub's management ingress answers /healthz with 404 and has the authenticated route instead.
    const build = await readOptionalHealthBuild(base + "/healthz", signal, request)
      ?? await readOptionalHealthBuild(base + "/api/system/health", signal, request);
    // Every release names itself on one of them. Without a name, a 404 can come from anything in between.
    return build && { ...build, contract: "legacy" };
  }
  if (response.status === 401 || response.status === 403) {
    const build = await readOptionalHealthBuild(base + "/healthz", signal, request);
    return { ...(build ?? NO_BUILD), contract: "denied", deniedStatus: response.status };
  }
  throw new ServerCheckError(response.status);
}
