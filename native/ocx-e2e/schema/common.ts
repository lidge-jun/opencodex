import { z } from "zod";

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Any JSON value, null included. The key itself is required: z.unknown() would accept its absence. */
export const jsonValueSchema = z.custom<JsonValue>((value) => value !== undefined, "is required (null is allowed)");

export const jsonObjectSchema = z.custom<JsonObject>(isObject, "must be a JSON object");

/** Identifiers end up in file names and reports, so they stay plain ASCII. The loader compares them without letter case. */
export const idSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/, "must be 1 to 128 letters, digits, dots, underscores or dashes, and start with a letter or digit");

/** The id of a case or vector, such as pool.d12.pre_output_429_switches_once. */
export const dottedIdSchema = z
  .string()
  .max(128, "must be at most 128 characters")
  .regex(/^[a-z0-9_]+(?:\.[a-z0-9_]+)+$/, "must be lowercase words joined by dots, such as pool.select.basic");

export const textSchema = z.string().refine((value) => value.trim().length > 0, "must not be blank");

const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i;

/** A relative path that every platform can create and spells the same way. */
export const filePathSchema = z
  .string()
  .refine(
    (value) => !/[\\:]/.test(value) && value.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
    { error: "must be a relative path with forward slashes and without empty, \".\" or \"..\" segments", abort: true },
  )
  .refine(
    (value) => !/[<>"|?*\u0000-\u001f]/.test(value) && value.split("/").every((part) => !/[. ]$/.test(part) && !WINDOWS_DEVICE.test(part)),
    "must be a name that Windows can create",
  );

export const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/, "must be 64 lowercase hex digits");

/** Canonical base64 only, so one byte sequence has one spelling. */
export const base64Schema = z.string().refine(
  (value) => Buffer.from(value, "base64").toString("base64") === value,
  "must be canonical padded base64",
);

/** A real calendar date. Date.parse alone can roll an impossible day into the next month. */
export const dateSchema = z.string().refine(
  (value) => /^\d{4}-\d{2}-\d{2}$/.test(value) && z.iso.date().safeParse(value).success,
  "must be a real calendar date written as YYYY-MM-DD",
);

export const utcTimeSchema = z.string().refine(
  (value) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value) && z.iso.datetime().safeParse(value).success,
  "must be a UTC time with whole seconds, such as 2026-12-27T00:00:00Z",
);

/** RFC 6901 without the empty pointer, which names the whole document. */
export const jsonPointerSchema = z.string().regex(/^(?:\/(?:[^~/]|~[01])*)+$/, { error: "must be a JSON Pointer such as /client/t1/status", abort: true });

/** Headers as ordered [name, value] pairs: a repeated name such as set-cookie stays visible. */
export const headerListSchema = z.array(
  z.tuple([
    z.string().regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/, "must be an HTTP header name"),
    z.string().regex(/^[^\r\n\0]*$/, "must not contain CR, LF or NUL"),
  ]),
);

export const httpMethodSchema = z.enum(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
export const requestPathSchema = z.string().regex(/^\/(?!\/)[^\s#\\]*$/, "must be an origin-relative path that starts with one slash");
export const statusSchema = z.int().min(100).max(599);

/** Where a case or vector comes from. refs are citations and may point outside this repository. */
export const originSchema = z.strictObject({
  kind: z.enum(["ported-test", "bug-fix", "contract", "recorded"]),
  refs: z.array(textSchema),
  behaviours: z.array(textSchema).optional(),
  license: textSchema.optional(),
});

/**
 * An object whose shape is chosen by which one of these keys it has, such as { "json": ... } or
 * { "file": ... }. A plain z.union would answer a wrong field with "Invalid input" only.
 */
export function oneOf<T extends Record<string, z.ZodType>>(variants: T): z.ZodType<z.infer<T[keyof T]>> {
  const names = Object.keys(variants);
  return z.custom<z.infer<T[keyof T]>>(() => true).check((ctx) => {
    const value: unknown = ctx.value;
    const present = isObject(value) ? names.filter((name) => Object.hasOwn(value, name)) : [];
    if (present.length !== 1) {
      ctx.issues.push({ code: "custom", input: value, path: [], message: "must be an object with exactly one of " + names.join(", ") });
      return;
    }
    for (const issue of variants[present[0]!]!.safeParse(value).error?.issues ?? []) {
      ctx.issues.push({ ...issue, path: [...issue.path], input: value } as (typeof ctx.issues)[number]);
    }
  });
}

const jsonContent = z.strictObject({ json: jsonValueSchema });
const textContent = z.strictObject({ text: z.string() });
const base64Content = z.strictObject({ base64: base64Schema });

export const contentSchema = oneOf({
  json: jsonContent,
  text: textContent,
  base64: base64Content,
  file: z.strictObject({ file: filePathSchema }),
});
export type Content = z.infer<typeof contentSchema>;

const fileMarkSchema = z.string().regex(/^event:[a-z0-9.-]+$/, "must be a mark such as event:first-text-delta");

/** One part of a scripted reply body. A gate holds the rest back until a step releases it. */
export const replyPartSchema = oneOf({
  json: jsonContent,
  text: textContent,
  base64: base64Content,
  file: z.strictObject({
    file: filePathSchema,
    /** Send only the bytes between these marks. */
    from: fileMarkSchema.optional(),
    until: fileMarkSchema.optional(),
    /** Byte offsets at which the part is cut into separate writes. */
    splitAt: z.array(z.int().min(1)).min(1, "must not be empty")
      .refine((offsets) => offsets.every((offset, index) => index === 0 || offset > offsets[index - 1]!), "must be in ascending order")
      .optional(),
  }),
  gate: z.strictObject({ gate: idSchema }),
});
export type ReplyPart = z.infer<typeof replyPartSchema>;

/** A nonempty list without repeats. */
export function uniqueList<T extends z.ZodType<string>>(item: T) {
  return z
    .array(item)
    .min(1, "must not be empty")
    .refine((values) => new Set(values).size === values.length, "must not repeat a value");
}
