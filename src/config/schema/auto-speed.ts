import * as z from "zod/v4";
import type { OcxConfig } from "../../types";

export const autoSpeedSchema = z.strictObject({
  enabled: z.boolean(),
  defaultSpeed: z.enum(["inherit", "auto"]).optional(),
  quotaReservePercent: z.number().int().min(0).max(99).optional(),
});

export function autoSpeedSettings(config: Pick<OcxConfig, "autoSpeed">) {
  const speed = config.autoSpeed;
  return {
    enabled: speed?.enabled === true,
    defaultSpeed: speed?.defaultSpeed ?? "inherit",
    quotaReservePercent: speed?.quotaReservePercent ?? 5,
  };
}
