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

/** JSON inside a JSON string takes one level. Real answers have a few, and each level costs a pass over the text. */
const MAX_LEVELS = 64;

function decodeEscapes(text: string): string {
  return text.replace(/\\(?:u([0-9a-f]{4})|([^u]))/gi, (_match, code: string | undefined, char: string) =>
    (code === undefined ? ESCAPES[char] ?? char : String.fromCharCode(parseInt(code, 16))));
}

/** The secrets that a text shows, as it is or on any level of JSON escapes. null when it has too many levels to search. */
function shownIn(text: string, secrets: readonly Secret[]): ReadonlySet<Secret> | null {
  const shown = new Set<Secret>();
  let spelling = text;
  for (let level = 0; level <= MAX_LEVELS; level++) {
    const lower = spelling.toLowerCase();
    for (const secret of secrets) if (lower.includes(secret.text.toLowerCase())) shown.add(secret);
    const next = decodeEscapes(spelling);
    if (next === spelling) return shown;
    spelling = next;
  }
  return null;
}

/**
 * Every place that shows a secret, as it is or with JSON escapes. A copy that was encoded, such as Base64, is not
 * found. A text that cannot be searched counts like a leak. The ledger never excuses either, and the reports do not
 * repeat the text.
 */
export function findSecrets(secrets: readonly Secret[], places: readonly SecretPlace[]): string[] {
  return places.flatMap((place) => {
    const inName = shownIn(place.name, secrets);
    const name = inName === null || inName.size > 0 ? "a place that is named after a secret" : place.name;
    const shown = shownIn(place.text, secrets);
    if (shown === null) return ["the escapes in " + name + " are nested too deeply to search them for secrets"];
    return secrets.filter((secret) => shown.has(secret) && !(place.upstream !== undefined && secret.allowedUpstreams?.includes(place.upstream)))
      .map((secret) => "secret " + JSON.stringify(secret.name) + " appears in " + name);
  });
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
    // Found in the original text, because two secrets can overlap.
    const matches = secrets.flatMap(({ name, text: secret }) =>
      [...text.matchAll(new RegExp("(?=(" + secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "))", "gi"))]
        .map((match) => ({ name, start: match.index, end: match.index + match[1]!.length })));
    matches.sort((one, other) => one.start - other.start || other.end - one.end);
    let masked = "";
    let end = 0;
    for (const match of matches) {
      if (match.start >= end) masked += text.slice(end, match.start) + "<" + match.name + ">";
      end = Math.max(end, match.end);
    }
    masked += text.slice(end);
    // What is left is spelled with escapes.
    return shownIn(masked, secrets)?.size === 0 ? masked : "<text with a secret>";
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
