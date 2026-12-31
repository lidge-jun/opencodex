import * as z from "zod/v4";

/** Strict write contract; file-load recovery is applied only by the enclosing schema. */
export const protocolConfigSchema = z.object({
  unrepresentable: z.enum(["legacy", "reject"]).optional(),
  forcedToolChoice: z.enum(["refuse", "auto"]).optional(),
  rollout: z.object({
    nativeChatCombos: z.boolean().optional(),
    managedMessagesNative: z.boolean().optional(),
    managedMessagesNativeOAuth: z.boolean().optional(),
    directEncoders: z.boolean().optional(),
    antigravityDirect: z.boolean().optional(),
    geminiNativeAntigravity: z.boolean().optional(),
    shadowPlan: z.boolean().optional(),
  }).strict().optional(),
}).strict();
