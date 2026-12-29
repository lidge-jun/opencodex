export type MultiAgentMode = "v1" | "default" | "v2" | "v2-plaintext";

/** What one model may select instead of the global mode. */
export type MultiAgentModelMode = Exclude<MultiAgentMode, "default">;
