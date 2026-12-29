import * as z from "zod/v4";

/** Hard model denylist. */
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
