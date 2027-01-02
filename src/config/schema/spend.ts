import * as z from "zod/v4";
import { spendSchema } from "./leaf-validators";

export const spendFields = {
  // A malformed token spend section
  // degrades to "no ceiling", which means observe-only accounting rather than an outage. That
  // is the safe degrade for traffic and the dangerous one for the operator, so the write path
  // rejects it and loadConfig warns -- the same pair codexPool uses below.
  spend: spendSchema.optional().catch(undefined),
  providerSpendLimits: z.array(z.object({
    provider: z.string().trim().min(1).max(256),
    period: z.enum(["day", "week", "month", "total"]),
    limitUsd: z.number().min(0.000001).max(1e9),
    warnAtPercent: z.array(z.number().int().min(1).max(100)).max(100)
      .refine(values => new Set(values).size === values.length, { message: "Warning percentages must be unique" }).optional(),
  }).strict()).max(128).optional(),
};
