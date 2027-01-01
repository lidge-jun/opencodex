/** Codex-facing slug codec for routed models whose NATIVE ids contain "/". */

/** Separator standing in for "/" inside the model-id portion of a Codex-facing slug. */
const SLUG_ALIAS_SEPARATOR = "-";

/** Native model id -> Codex-facing alias id. No-op for ids without "/". */
export function encodeRoutedModelId(id: string): string {
  return id.includes("/") ? id.replaceAll("/", SLUG_ALIAS_SEPARATOR) : id;
}

/** True when `modelId` shares a Codex-facing encoded form with a different known id. */
export function encodedModelIdCollides(modelId: string, knownIds: Iterable<string>): boolean {
  const encoded = encodeRoutedModelId(modelId);
  for (const id of knownIds) {
    if (id === modelId) continue;
    if (encodeRoutedModelId(id) === encoded) return true;
  }
  return false;
}

/** Codex-facing routed slug: exactly one "/" — `<provider>/<encoded id>`. */
export function routedSlug(provider: string, id: string): string {
  return `${provider}/${encodeRoutedModelId(id)}`;
}

/** Map a Codex-supplied model id back to the provider's native id. */
export function decodeRoutedModelId(requested: string, knownIds: Iterable<string>): string {
  let aliasMatch: string | undefined;
  for (const id of knownIds) {
    if (id === requested) return requested; // native exact (raw selector back-compat)
    if (id.includes("/") && encodeRoutedModelId(id) === requested) {
      // Ambiguous alias (e.g. both `a/b` and `a-b` exist): refuse to guess.
      if (aliasMatch !== undefined && aliasMatch !== id) return requested;
      aliasMatch = id;
    }
  }
  return aliasMatch ?? requested;
}

/** Decode a Codex-facing id. An encoded form shared by several known ids fails, unless the request is an exact known slash id. */
export function decodeRoutedModelIdOrThrow(requested: string, knownIds: Iterable<string>): string {
  const ids = [...knownIds];
  // Encoded forms never contain "/", so an exact known slash id can only mean itself.
  if (requested.includes("/") && ids.includes(requested)) return requested;
  const encodedRequested = encodeRoutedModelId(requested);
  const matches = new Set<string>();
  for (const id of ids) {
    if (id === requested || encodeRoutedModelId(id) === encodedRequested) matches.add(id);
  }
  if (matches.size > 1) throw new Error(`ambiguous model id "${requested}"`);
  return decodeRoutedModelId(requested, ids);
}

/** Does a stored config slug name this routed model, in either raw or encoded form? */
export function slugEquals(stored: string, provider: string, id: string): boolean {
  return stored === `${provider}/${id}` || stored === routedSlug(provider, id);
}

/** The same raw-or-encoded match as slugEquals, using a caller's existing index. */
export function hasRoutedSlug(slugs: ReadonlySet<string>, provider: string, id: string): boolean {
  return slugs.has(`${provider}/${id}`) || (id.includes("/") && slugs.has(routedSlug(provider, id)));
}

/** Stable key for the exact equivalence relation used by catalog/config slug matching. */
export function slugEquivalenceKey(slug: string): string {
  const slash = slug.indexOf("/");
  return slash <= 0
    ? JSON.stringify(["exact", slug])
    : JSON.stringify([
      "routed",
      slug.slice(0, slash),
      encodeRoutedModelId(slug.slice(slash + 1)),
    ]);
}

/** Equivalence between two routed slugs regardless of raw/encoded mix. */
export function slugsEquivalent(a: string, b: string): boolean {
  return a === b || slugEquivalenceKey(a) === slugEquivalenceKey(b);
}

/** Resolve one config selection against a provider's known native ids. */
interface SlugSelectionMatch {
  /** Native ids this selection admits. */
  readonly matched: readonly string[];
  /** The id whose raw form the selection names exactly, when one exists. */
  readonly exact: string | undefined;
  /** True when more than one known id shares the selection's encoded form. */
  readonly ambiguous: boolean;
}

export function resolveSlugSelection(
  provider: string,
  selection: string,
  knownIds: Iterable<string>,
): SlugSelectionMatch {
  // A slash in the selection is ambiguous on its own: `p/a-b` is provider-qualified, while `a/b` is a
  // bare NATIVE id that happens to contain a slash.
  const matched: string[] = [];
  let exact: string | undefined;
  const ids = [...knownIds];
  // A selection that starts with `<provider>/` is genuinely ambiguous: it reads as the provider-qualified
  // form of `b`, but it is ALSO the native spelling of a self-namespaced id `provider/b`.
  const namesNativeId = ids.some(id => id === selection);
  const qualified = !namesNativeId && selection.startsWith(`${provider}/`)
    ? selection
    : routedSlug(provider, selection);
  const selectionKey = slugEquivalenceKey(qualified);
  for (const id of ids) {
    if (slugEquivalenceKey(routedSlug(provider, id)) !== selectionKey) continue;
    matched.push(id);
    if (id === selection || `${provider}/${id}` === selection) exact = id;
  }
  return { matched, exact, ambiguous: matched.length > 1 };
}
