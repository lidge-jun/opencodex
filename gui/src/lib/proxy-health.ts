/** The latest failed attempt overrides retained data; before the first reply, the loaded dashboard is assumed reachable. */
export function proxyHealthOnline(data: unknown, error: unknown): boolean {
  return error == null && data !== null;
}

export interface ManagementHealth {
  version: string | null;
  /** Seconds the proxy has been up; null when it does not say. */
  uptime: number | null;
}

export function machineHealthPath(connected: boolean): "/healthz" | "/api/system/health" {
  return connected ? "/healthz" : "/api/system/health";
}

function readVersion(body: unknown): string | null {
  const version = body && typeof body === "object" ? (body as { version?: unknown }).version : undefined;
  return typeof version === "string" && version.length > 0 ? version : null;
}

function readUptime(body: unknown): number | null {
  const uptime = body && typeof body === "object" ? (body as { uptime?: unknown }).uptime : undefined;
  return typeof uptime === "number" && Number.isFinite(uptime) && uptime >= 0 ? uptime : null;
}

export async function readManagementHealth(
  base: string,
  path: string,
  signal: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<ManagementHealth | null> {
  const res = await fetchImpl(`${base}${path}`, { signal });
  if (res.status === 401 || res.status === 403) return { version: null, uptime: null };
  if (!res.ok) return null;
  const body: unknown = await res.json();
  return { version: readVersion(body), uptime: readUptime(body) };
}
