/**
 * Where each GUI locale key lives. A key belongs to the domain that lists its longest matching
 * dotted prefix, and the domain is the module name under `gui/src/i18n/locales/<locale>/`.
 *
 * Adding a key under a listed prefix needs no change here. A new prefix needs one line, and
 * `bun run check:i18n` names the keys that are missing one. When a module reaches the size limit,
 * move one of its prefixes, or a longer prefix such as `pws.completion`, to another domain and run
 * `bun run check:i18n --fix-layout`.
 */
export type LocaleDomainTable = Readonly<Record<string, readonly string[]>>;

export const LOCALE_DOMAINS: LocaleDomainTable = {
  // Window chrome, navigation, start page and words shared by every page.
  "shell": [
    "app", "auth", "common", "errorBoundary", "hardLockBanner", "lang", "nav", "onboarding",
    "protocolLinks", "sidebar", "startup", "theme", "time", "tray", "uptime", "zoom",
  ],
  "dashboard": ["dash", "memoryModels", "sidecar", "workflowBudget"],
  // Adding a provider and signing in to it.
  "providers": ["kiroLogin", "kiroSelection", "modal", "oauthTos", "prov", "provider"],
  "provider-workspace": ["pws"],
  // Panels inside the provider workspace that have their own state.
  "provider-workspace-tools": ["pws.autoReview", "pws.completion", "pws.firstResponse", "pws.orRouting"],
  "models": ["models"],
  "combos": ["comboSuggest", "cws"],
  "routing": [
    "compactionRecovery", "compactionRouting", "fallback", "nativeReasoningRetention", "plaintextV2",
    "reasoningRetention", "routing", "shadowCall",
  ],
  "subagents": ["advisor", "sub", "subagentSurface"],
  "accounts": [
    "accountPause", "accountPool", "anthropicGrant", "anthropicPool", "grok", "grokCoupon", "quota",
    "quotaLive", "quotaSummary", "resetSession",
  ],
  "codex-auth": ["codexAuth"],
  "codex-settings": ["codexSet"],
  "claude": ["claude", "claudeDesktop"],
  "integrations": ["integrations"],
  // Settings that belong to one client.
  "integration-clients": [
    "integrations.aside", "integrations.codex", "integrations.cursor", "integrations.droidReasoning",
    "integrations.hermes", "integrations.lazycodexRoles", "integrations.native", "integrations.orca",
    "integrations.raycast",
  ],
  "remote-link": ["remoteLink"],
  "connections": ["connection", "link", "remote"],
  "api": ["api", "audio"],
  "logs": ["debug", "logs"],
  "sessions": ["sessions"],
  "usage": ["pricing", "usage"],
  "storage": ["storage"],
  "compatibility-lab": ["compatProtocol", "lab"],
};

/** Prefix to domain. Throws when two domains claim one prefix, because placement would be ambiguous. */
export function domainByPrefix(domains: LocaleDomainTable): Map<string, string> {
  const owners = new Map<string, string>();
  for (const [domain, prefixes] of Object.entries(domains)) {
    if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(domain)) {
      throw new Error(`Invalid i18n domain name "${domain}": use lower-case words joined by "-".`);
    }
    for (const prefix of prefixes) {
      const owner = owners.get(prefix);
      if (owner !== undefined) {
        throw new Error(`i18n prefix "${prefix}" is listed under both "${owner}" and "${domain}".`);
      }
      owners.set(prefix, domain);
    }
  }
  return owners;
}

/** The domain of `key`, or null when no listed prefix covers it. */
export function domainOfKey(key: string, owners: ReadonlyMap<string, string>): string | null {
  const segments = key.split(".");
  for (let length = segments.length; length > 0; length--) {
    const domain = owners.get(segments.slice(0, length).join("."));
    if (domain !== undefined) return domain;
  }
  return null;
}

/** `codex-auth` exports `codexAuth`. */
export function domainExportName(domain: string): string {
  return domain.replace(/-([a-z0-9])/g, (_, letter: string) => letter.toUpperCase());
}
