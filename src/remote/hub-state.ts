export const HUB_STATE_SCHEMA_VERSION = 1;

/** Hard caps, so the serialized body is bounded by construction rather than by hope. */
export const MAX_HUB_STATE_PROVIDERS = 200;
export const MAX_HUB_STATE_SUBAGENT_MODELS = 32;
export const MAX_HUB_STATE_OAUTH_PROVIDERS = 200;
export const MAX_HUB_STATE_STRING_CHARS = 200;
/** Response/transfer ceiling. The caps above keep a realistic body two orders below this. */
export const MAX_HUB_STATE_BYTES = 64 * 1024;

export const HUB_STATE_AUTH_MODES = ["key", "forward", "oauth", "local"] as const;
export type HubStateAuthMode = (typeof HUB_STATE_AUTH_MODES)[number] | null;

export interface HubStateProvider {
  name: string;
  adapter: string;
  authMode: HubStateAuthMode;
  /** Presence only — the same `!!p.apiKey` projection `GET /api/providers` ships. */
  hasCredential: boolean;
  /**
   * Always `false` from a hub of this version, which does not export a disabled provider at all.
   * The field stays in the contract because an OLDER hub does send `true`, and a client reading
   * one must still be able to label the row rather than present it as routable.
   */
  disabled: boolean;
}

export interface HubStateOAuthEntry {
  provider: string;
  /** `oauthLoginSummary().loggedIn`. The email and account id are dropped, not masked. */
  loggedIn: boolean;
}

export interface HubStateDTO {
  schemaVersion: typeof HUB_STATE_SCHEMA_VERSION;
  /** Always "hub": the route 404s on any other role, so a client can trust what it reads. */
  runtimeRole: "hub";
  hubVersion: string;
  /** `hub.dataPublicOrigin` when the operator set one; null rather than a guess. */
  origin: string | null;
  providers: HubStateProvider[];
  oauth: HubStateOAuthEntry[];
  /** The hub's effective featured subagent roster — what a client should delegate to. */
  subagentModels: string[];
  /**
   * At least one row was dropped to fit a cap above, so the arrays are a prefix rather than the
   * whole truth. Silent truncation is what this flag exists to prevent: a client that lists 200
   * of 240 providers and says nothing has told the reader the other 40 do not exist, which is
   * the same class of confident-and-wrong report #4236 is about.
   */
  truncated: boolean;
  claudeCode: { enabled: boolean };
}

function boundedString(value: unknown, max = MAX_HUB_STATE_STRING_CHARS): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max || /[\x00-\x1f\x7f]/.test(trimmed)) return null;
  return trimmed;
}

/** Validate a hub-state body received over the wire. */
export function parseHubStateBody(value: unknown): HubStateDTO | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (raw.schemaVersion !== HUB_STATE_SCHEMA_VERSION) return null;
  if (raw.runtimeRole !== "hub") return null;
  const hubVersion = boundedString(raw.hubVersion, 64);
  if (!hubVersion) return null;
  const origin = raw.origin === null || raw.origin === undefined ? null : boundedString(raw.origin, 512);
  if (raw.origin !== null && raw.origin !== undefined && origin === null) return null;
  if (!Array.isArray(raw.providers) || raw.providers.length > MAX_HUB_STATE_PROVIDERS) return null;
  if (!Array.isArray(raw.oauth) || raw.oauth.length > MAX_HUB_STATE_OAUTH_PROVIDERS) return null;
  if (!Array.isArray(raw.subagentModels) || raw.subagentModels.length > MAX_HUB_STATE_SUBAGENT_MODELS) return null;
  const claudeCode = raw.claudeCode;
  if (!claudeCode || typeof claudeCode !== "object" || Array.isArray(claudeCode)) return null;
  const enabled = (claudeCode as Record<string, unknown>).enabled;
  if (typeof enabled !== "boolean") return null;
  // Absent means false: a hub that predates the flag truncated nothing this client can detect,
  // and refusing its document would turn a new honesty field into a compatibility break. A
  // present non-boolean is still refused, like every other field here.
  if (raw.truncated !== undefined && typeof raw.truncated !== "boolean") return null;
  const truncated = raw.truncated === true;

  const providers: HubStateProvider[] = [];
  for (const row of raw.providers) {
    if (!row || typeof row !== "object" || Array.isArray(row)) return null;
    const entry = row as Record<string, unknown>;
    const name = boundedString(entry.name);
    const adapter = boundedString(entry.adapter);
    if (!name || !adapter) return null;
    if (typeof entry.hasCredential !== "boolean" || typeof entry.disabled !== "boolean") return null;
    const authMode = entry.authMode;
    const normalizedAuthMode = typeof authMode === "string" && (HUB_STATE_AUTH_MODES as readonly string[]).includes(authMode)
      ? authMode as NonNullable<HubStateAuthMode>
      : null;
    // An unrecognized authMode is refused rather than nulled: nulling it would let a newer hub's
    // new mode read as "unset", which is a different claim about the provider.
    if (authMode !== null && authMode !== undefined && normalizedAuthMode === null) return null;
    providers.push({
      name,
      adapter,
      authMode: normalizedAuthMode,
      hasCredential: entry.hasCredential,
      disabled: entry.disabled,
    });
  }

  const oauth: HubStateOAuthEntry[] = [];
  for (const row of raw.oauth) {
    if (!row || typeof row !== "object" || Array.isArray(row)) return null;
    const entry = row as Record<string, unknown>;
    const provider = boundedString(entry.provider);
    if (!provider || typeof entry.loggedIn !== "boolean") return null;
    oauth.push({ provider, loggedIn: entry.loggedIn });
  }

  const subagentModels: string[] = [];
  for (const row of raw.subagentModels) {
    const model = boundedString(row);
    if (!model) return null;
    subagentModels.push(model);
  }

  return {
    schemaVersion: HUB_STATE_SCHEMA_VERSION,
    runtimeRole: "hub",
    hubVersion,
    origin,
    providers,
    oauth,
    subagentModels,
    truncated,
    claudeCode: { enabled },
  };
}
