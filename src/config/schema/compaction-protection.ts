import * as z from "zod/v4";
import { validCompactionSourceModels } from "./compaction-triggers";

/** Explicit model scope; omission preserves the existing wire and compaction policy. */
export const compactionProtectionSchema = z.object({
  sourceModels: z.array(z.string()).refine(validCompactionSourceModels),
  historyMaxTokens: z.number().int().min(256).max(100_000),
  maxRapidCompactions: z.number().int().min(1).max(10).optional(),
}).strict();

export function compactionProtectionConfigError(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const protection = (value as Record<string, unknown>).compactionProtection;
  return protection === undefined || compactionProtectionSchema.safeParse(protection).success ? null
    : "schema_invalid: compactionProtection: requires nonempty sourceModels, historyMaxTokens (256..100000), and optional maxRapidCompactions (1..10)";
}
