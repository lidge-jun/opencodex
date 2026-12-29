import { z } from "zod";
import { dottedIdSchema, filePathSchema, jsonPointerSchema, originSchema, textSchema } from "./common";
import { parseStrictJson } from "./strict-json";

const releaseVersionSchema = z.string().regex(/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/, "must be a published semantic version");
const platformSchema = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)+$/, "must be a platform name such as linux-x64");

/** A checked-in home written by a published release. The fixture itself is resolved by the driver. */
export const publishedHomeCaseSchema = z.strictObject({
  v: z.literal(1),
  id: dottedIdSchema,
  summary: textSchema,
  origin: originSchema,
  published: z.strictObject({
    version: releaseVersionSchema,
    platform: platformSchema,
    variant: z.enum(["clean", "interrupted"]),
    syntheticOnly: z.literal(true),
  }),
  preserve: z.strictObject({
    accountFiles: z.array(filePathSchema).min(1),
    unknownFields: z.array(z.strictObject({ file: filePathSchema, pointer: jsonPointerSchema })).min(1),
    byteExactFiles: z.array(filePathSchema).min(1),
  }),
  future: z.strictObject({
    manifestFile: filePathSchema,
    storeId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
    currentFormat: z.int().min(1),
    futureFormat: z.int().min(1),
  }).refine((value) => value.futureFormat > value.currentFormat, "futureFormat must be newer than currentFormat"),
});

export type PublishedHomeCase = z.infer<typeof publishedHomeCaseSchema>;

/** Strictly loads a home case with the same duplicate-key and portable-number rules as PH-04. */
export function parsePublishedHomeCase(bytes: Uint8Array): PublishedHomeCase {
  const parsed = parseStrictJson(bytes);
  if (parsed.issues.length > 0) throw new Error(parsed.issues.map((issue) => issue.message).join("; "));
  const result = publishedHomeCaseSchema.safeParse(parsed.value);
  if (!result.success) throw new Error(result.error.issues.map((issue) => issue.path.join(".") + ": " + issue.message).join("; "));
  return result.data;
}
