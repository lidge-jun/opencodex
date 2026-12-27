/** A text of the run that must stay where it belongs, such as the admin token or a provider key. */
export interface Secret {
  /** Shown in reports instead of the text. */
  name: string;
  text: string;
  /** The upstreams that need it in the path or a header of their requests, as they need their own provider key. */
  allowedUpstreams?: readonly string[];
}

export interface SecretPlace {
  name: string;
  text: string;
  /** The upstream that receives this path and these headers. A request body is a place of its own without it. */
  upstream?: string | undefined;
}

const ESCAPES: Readonly<Record<string, string>> = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f" };

/** The text, and the text with the escapes of JSON strings decoded, once for each level of JSON inside a JSON string. */
function spellings(text: string): string[] {
  const all = [text];
  // Every pass with an escape makes the text shorter, so this ends.
  for (;;) {
    const next = all.at(-1)!.replace(/\\(?:u([0-9a-f]{4})|([^u]))/gi, (_match, code: string | undefined, char: string) =>
      (code === undefined ? ESCAPES[char] ?? char : String.fromCharCode(parseInt(code, 16))));
    if (next === all.at(-1)) return all;
    all.push(next);
  }
}

const holds = (text: string, secret: Secret): boolean => spellings(text).some((spelling) => spelling.toLowerCase().includes(secret.text.toLowerCase()));

/**
 * Every place that shows a secret, as it is or with JSON escapes. A copy that was encoded, such as Base64, is not
 * found. The ledger never excuses one. The reports do not repeat the secret.
 */
export function findSecrets(secrets: readonly Secret[], places: readonly SecretPlace[]): string[] {
  return secrets.flatMap((secret) => places
    .filter((place) => !(place.upstream !== undefined && secret.allowedUpstreams?.includes(place.upstream)) && holds(place.text, secret))
    .map((place) => "secret " + JSON.stringify(secret.name) + " appears in " + (secrets.some((other) => holds(place.name, other)) ? "a place that is named after a secret" : place.name)));
}

/**
 * The secrets of both sides, because one engine could also show those of the other. A secret that both sides know may
 * only go where both allow it.
 */
export function bothSecrets(a: readonly Secret[], b: readonly Secret[]): Secret[] {
  const merged = a.map((secret) => {
    const same = b.find(({ text }) => text === secret.text);
    return same ? { ...secret, allowedUpstreams: secret.allowedUpstreams?.filter((name) => same.allowedUpstreams?.includes(name)) ?? [] } : secret;
  });
  return [...merged, ...b.filter(({ text }) => !a.some((secret) => secret.text === text))];
}

/** A result without its secrets. A request may carry its key, so it can hold some without a leak. */
export function maskSecrets<T>(value: T, secrets: readonly Secret[]): T {
  const mask = (text: string): string => {
    // The longest first, because one secret can begin with another.
    const masked = [...secrets].sort((one, other) => other.text.length - one.text.length).reduce((rest, { name, text: secret }) =>
      rest.replace(new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), () => "<" + name + ">"), text);
    // What is left is spelled with escapes.
    return secrets.some((secret) => holds(masked, secret)) ? "<text with a secret>" : masked;
  };
  const visit = (inner: unknown): unknown => {
    if (typeof inner === "string") return mask(inner);
    if (Array.isArray(inner)) return inner.map(visit);
    if (typeof inner !== "object" || inner === null) return inner;
    return Object.fromEntries(Object.entries(inner).map(([key, child]) => [mask(key), visit(child)]));
  };
  return visit(value) as T;
}

/** What a comparison reports instead of its results when an output leaked a secret, because they could repeat it. */
export function withheld(leaksA: readonly string[], leaksB: readonly string[]): string[] {
  return [...leaksA.map((leak) => "A: " + leak), ...leaksB.map((leak) => "B: " + leak), "everything else is left out of this report, because it could show the secret"];
}
