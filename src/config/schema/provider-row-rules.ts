import type { z } from "zod";
import { providerPersistentConfigError } from "../provider-persistent";

export function refineProviderRow(provider: Record<string, unknown>, ctx: z.RefinementCtx): void {
  const persistentError = providerPersistentConfigError(provider);
  if (persistentError) ctx.addIssue({ code: "custom", path: ["modelPersistent"], message: persistentError });
  if (provider.projectContext !== undefined && provider.adapter !== "command-code") {
    ctx.addIssue({ code: "custom", path: ["projectContext"], message: "projectContext is supported only by the command-code adapter" });
  }
}
