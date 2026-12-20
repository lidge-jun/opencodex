const BRACED_REFERENCE = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;
const BARE_REFERENCE = /^\$([A-Za-z_][A-Za-z0-9_]*)$/;
// Values read from the environment are secrets whatever header carries them; error masking asks here.
const resolvedSecrets = new Set<string>();

export function resolveProviderHeaderValue(value: string): string | undefined {
  const name = BRACED_REFERENCE.exec(value)?.[1] ?? BARE_REFERENCE.exec(value)?.[1];
  if (name === undefined) return value;
  const resolved = process.env[name];
  if (resolved) resolvedSecrets.add(resolved);
  return resolved;
}

export function isResolvedProviderHeaderSecret(value: string): boolean {
  return resolvedSecrets.has(value);
}

export function resolveProviderHeaders(headers: Readonly<Record<string, string>> | undefined): Record<string, string> {
  const resolved: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    const next = resolveProviderHeaderValue(value);
    if (next !== undefined) resolved[name] = next;
  }
  return resolved;
}
