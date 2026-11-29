import * as z from "zod/v4";

/**
 * Hard model denylist.
 *
 * `disabledModels` answers a presentation question: which rows a client's picker and
 * catalog should show. It is deliberately NOT a permission boundary, because a client
 * that already knows an id can still name it (and a Codex surface that pins a slug in a
 * profile, an agent config or a wrapper script keeps working after the row disappears
 * from the list).
 *
 * `deniedModels` answers the other question: which destinations this proxy refuses to
 * reach at all. A denied model fails closed at the routing boundary, so an alias, a
 * combo child, a policy candidate, a sub-agent fallback, a compact/helper call and a
 * hand-written `provider/model` selector are all refused with one stable error. The
 * started-request path never rewrites a denied model into a substitute; an operator who
 * wants substitution configures `blockedModelRedirects` instead, which is evaluated
 * before this list.
 *
 * Entries accept both spellings a routed model is addressed by:
 * - `provider/model` — the raw, provider-qualified selector;
 * - `provider/encoded-model` — the Codex-facing one-slash slug (`inner/slashes` folded
 *   to `-`), so a value copied out of a catalog or picker matches;
 * - a bare id — a native, slash-free slug on any provider (e.g. a vendor id that has
 *   no provider segment on the wire).
 */
export const deniedModelsSchema = z.array(
  z.string().refine(entry => entry.trim().length > 0),
);

/** Keep invalid hand edits out of the live list without losing the rest of config.json. */
export function deniedModelsError(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = (value as Record<string, unknown>).deniedModels;
  if (raw === undefined) return undefined;
  return deniedModelsSchema.safeParse(raw).success
    ? undefined
    : "schema_invalid: deniedModels requires an array of nonempty model selectors";
}
