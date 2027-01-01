/** The authenticated proxy contract. Engine names are display data, never a feature switch. */
export interface RuntimeCapabilities {
  schema: 1;
  component: "proxy";
  version: string;
  buildSha: string | null;
  engine: string;
  protocol: string;
  stateRead: Record<string, [number, number]>;
  required: string[];
  optional: string[];
  abi: Record<string, number>;
}

export const MANAGEMENT_READ = "management-read/1";
export const SYSTEM_RESTART = "system-restart/1";
/** The server refuses a management request that names another build; see src/server/expected-build.ts. */
export const EXPECTED_BUILD = "expected-build/1";
const supported = new Set([MANAGEMENT_READ, SYSTEM_RESTART, EXPECTED_BUILD]);

/** A management write may name the build it was prepared for; see src/server/expected-build.ts. */
export const EXPECTED_BUILD_HEADER = "x-opencodex-expected-build";
export const BUILD_CHANGED_CODE = "server_build_changed";

/** One text per build: the version, and the commit when the build knows it. Compared for equality only. */
export function runtimeBuildKey(build: { version: string | null; buildSha: string | null }): string {
  return build.version + "+" + (build.buildSha ?? "");
}

export interface RuntimeIdentity {
  pid: number | null;
  port: number;
  hostname?: string;
  role?: string;
  version?: string;
  engine?: string;
  buildSha?: string | null;
  /** Random per listener, unrelated to the OS boot identifier. */
  bootId?: string;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function names(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(name => typeof name === "string" && name.length > 0);
}

export function isBuildSha(value: unknown): value is string | null {
  return value === null || (typeof value === "string" && /^[0-9a-f]{40}$/.test(value));
}

/** Null means baseline only. The caller authenticates both the status and the body first. */
export function negotiateRuntimeCapabilities(status: number, body: unknown): RuntimeCapabilities | null {
  if (status === 404) return null;
  if (status !== 200 || !record(body) || body.schema !== 1 || body.component !== "proxy"
    || typeof body.version !== "string" || !body.version || typeof body.engine !== "string" || !body.engine
    || typeof body.protocol !== "string" || !body.protocol || !isBuildSha(body.buildSha)
    || !record(body.stateRead) || !Object.values(body.stateRead).every(range =>
      Array.isArray(range) && range.length === 2 && range.every(positive) && range[0] <= range[1])
    || !record(body.abi) || !Object.values(body.abi).every(positive)
    || !names(body.required) || !names(body.optional)) {
    throw new Error("Invalid runtime capabilities. Update the CLI and proxy before connecting.");
  }
  const unknown = body.required.find(name => !supported.has(name));
  if (unknown) {
    const feature = /^[a-zA-Z0-9._-]{1,100}\/\d{1,10}$/.test(unknown) ? unknown : "(unrecognized)";
    throw new Error(`Unsupported required proxy capability ${feature}. Update the CLI before connecting.`);
  }
  return {
    schema: 1, component: "proxy", version: body.version, engine: body.engine, buildSha: body.buildSha,
    protocol: body.protocol, stateRead: body.stateRead as RuntimeCapabilities["stateRead"],
    required: body.required, optional: body.optional.filter(name => supported.has(name)),
    abi: body.abi as RuntimeCapabilities["abi"],
  };
}

/** Cache only parsing and negotiation. Every observation must first authenticate a fresh response. */
export class RuntimeCapabilityCache {
  private entry?: { key: string; text: string; caps: RuntimeCapabilities };

  clear(): void { this.entry = undefined; }

  readVerified(identity: RuntimeIdentity, status: number, text: string): RuntimeCapabilities | null {
    const { pid, bootId, buildSha, hostname, port, version, engine, role } = identity;
    // An omitted buildSha cannot match a verified source build with an explicit null SHA.
    const key = JSON.stringify({ pid, bootId, buildSha, hostname, port, version, engine, role });
    const previous = this.entry;
    this.clear();
    if (status !== 200) return negotiateRuntimeCapabilities(status, null);
    if (previous?.key === key && previous.text === text) {
      this.entry = previous;
      return previous.caps;
    }

    let body: unknown;
    try { body = JSON.parse(text); }
    catch { throw new Error("Invalid proxy capability document. Update the proxy before connecting."); }
    const caps = negotiateRuntimeCapabilities(status, body);
    if (!caps || caps.engine !== engine || caps.version !== version || caps.buildSha !== buildSha) {
      throw new Error("Cannot verify the running proxy’s capabilities. Reconnect to the intended proxy.");
    }
    if (pid && bootId) this.entry = { key, text, caps };
    return caps;
  }
}
