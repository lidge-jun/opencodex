import { z } from "zod";
import { dottedIdSchema, jsonObjectSchema, jsonPointerSchema, originSchema, textSchema, uniqueList, utcTimeSchema } from "./common";

/**
 * One question to a pure function and the answer that TypeScript and Rust must both give. There is one
 * vector per file, and both languages read the same file. TypeScript is authoritative.
 */
export const vectorSchema = z.strictObject({
  v: z.literal(1),
  id: dottedIdSchema,
  /** The function that answers, for example "pool.select_account". */
  kernel: dottedIdSchema,
  origin: originSchema,
  /** The only clock the function sees. */
  now: utcTimeSchema,
  /** The random draws, in order, each a 32-bit number in hex. */
  random: z.array(z.string().regex(/^[0-9a-f]{8}$/, "must be 8 lowercase hex digits")),
  input: jsonObjectSchema,
  expect: jsonObjectSchema,
  /** Places whose serialized bytes must match, and not only their value. */
  byteExact: uniqueList(jsonPointerSchema).optional(),
  /** Why the expected answer stands when a second implementation gives another one. */
  adjudication: z.strictObject({ oracle: textSchema, secondOpinion: textSchema, reason: textSchema }).optional(),
});
export type ParityVector = z.infer<typeof vectorSchema>;
