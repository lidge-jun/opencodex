const BRACED_REFERENCE = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;
const BARE_REFERENCE = /^\$([A-Za-z_][A-Za-z0-9_]*)$/;
// Values read from the environment are secrets whatever header carries them; error masking asks here.
const resolvedSecrets = new Set<string>();

function referenceName(value: string): string | undefined {
  return BRACED_REFERENCE.exec(value)?.[1] ?? BARE_REFERENCE.exec(value)?.[1];
}

/** Whether a configured header value is an environment reference (its resolved value is a secret). */
export function isProviderHeaderReference(value: string): boolean {
  return referenceName(value) !== undefined;
}

export function resolveProviderHeaderValue(value: string): string | undefined {
  const name = referenceName(value);
  if (name === undefined) return value;
  // Only the environment's own string values count; inherited members such as toString do not.
  const resolved = Object.hasOwn(process.env, name) ? process.env[name] : undefined;
  if (typeof resolved !== "string") return undefined;
  // Headers normalization trims values, so the trimmed spelling is what an upstream can echo.
  if (resolved) resolvedSecrets.add(resolved);
  if (resolved.trim()) resolvedSecrets.add(resolved.trim());
  return resolved;
}

export function isResolvedProviderHeaderSecret(value: string): boolean {
  return resolvedSecrets.has(value);
}

/** Resolved values carried inside a header value, for example after a merge joins it with others. */
export function resolvedProviderHeaderSecretsWithin(value: string): string[] {
  const found: string[] = [];
  for (const secret of resolvedSecrets) if (secret && value.includes(secret)) found.push(secret);
  return found;
}

export function resolveProviderHeaders(headers: Readonly<Record<string, string>> | undefined): Record<string, string> {
  const resolved: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    const next = resolveProviderHeaderValue(value);
    if (next !== undefined) resolved[name] = next;
  }
  return resolved;
}
