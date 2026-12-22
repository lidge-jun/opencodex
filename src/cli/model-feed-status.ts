import { modelFeedStatus, type ModelFeedConfig, type ModelFeedStatus } from "../model-feed/reader";
import type { LiveProxy } from "../server/proxy-liveness";
import { runtimeRequest, type RuntimeApiDeps } from "./runtime-api";

const MODEL_FEED_STATUS_READ_TIMEOUT_MS = 500;
const MODEL_FEED_STATES = new Set(["off", "no-key", "none", "current", "stale", "unchecked"]);

export interface ModelFeedStatusReadOptions {
  readonly live?: LiveProxy | null;
  readonly readLocal?: () => ModelFeedStatus;
}

function isModelFeedStatus(value: unknown): value is ModelFeedStatus {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.state === "string"
    && MODEL_FEED_STATES.has(candidate.state)
    && (candidate.revision === null || Number.isSafeInteger(candidate.revision))
    && (candidate.issuedAt === null || typeof candidate.issuedAt === "string")
    && (candidate.ageMs === null || typeof candidate.ageMs === "number" && Number.isFinite(candidate.ageMs) && candidate.ageMs >= 0)
    && (candidate.lastSuccessfulCheck === null || typeof candidate.lastSuccessfulCheck === "string")
    && (candidate.lastError === null || typeof candidate.lastError === "string")
    && candidate.ignored !== null && typeof candidate.ignored === "object";
}

function unchecked(local: ModelFeedStatus): ModelFeedStatus {
  return local.state === "current" || local.state === "stale" ? { ...local, state: "unchecked" } : local;
}

/** Read the running proxy's projection, falling back to local storage without calling the network. */
export async function resolveModelFeedStatus(
  config: ModelFeedConfig | undefined,
  deps: RuntimeApiDeps = {},
  options: ModelFeedStatusReadOptions = {},
): Promise<ModelFeedStatus> {
  const local = options.readLocal?.() ?? modelFeedStatus(config);
  if (options.live === null && !deps.baseUrl) return unchecked(local);
  try {
    const body = await runtimeRequest<{ readonly modelFeed?: unknown }>(
      "/api/model-feed/status", {},
      options.live === undefined ? deps : { ...deps, findLiveProxy: async () => options.live ?? null },
      { readTimeoutMs: MODEL_FEED_STATUS_READ_TIMEOUT_MS },
    );
    if (isModelFeedStatus(body.modelFeed)) return body.modelFeed;
  } catch {
    // Status is diagnostic: a stopped proxy must not make the CLI command fail.
  }
  return unchecked(local);
}

export function formatModelFeedStatus(status: ModelFeedStatus): string {
  const revision = status.revision === null ? "" : ` (revision ${status.revision})`;
  const issue = status.issuedAt === null ? "" : `; issued ${status.issuedAt}, age ${Math.floor((status.ageMs ?? 0) / 3600000)}h`;
  return `Model feed: ${status.state}${revision}${issue}; last check ${status.lastSuccessfulCheck ?? "never"}`;
}
