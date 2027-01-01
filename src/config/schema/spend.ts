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
    reserveUsd: z.number().min(0.000001).max(1e9).optional(),
  }).strict().refine(rule => (rule.reserveUsd ?? 0) <= rule.limitUsd, {
    message: "reserveUsd cannot exceed limitUsd",
  })).max(128).optional(),
};
