/**
 * ACP's prompt turn has no field that forces a tool call, so a forced `tool_choice` (a named tool,
 * "required", or allowed tools in required mode) could only be checked after the model had already
 * streamed its answer, and then failed as a generic 502 the client cannot recover from (#10009).
 * Refusing it before the turn gives clients the 400 they already handle by retrying with "auto".
 * Registered in client-error-body so Chat and Messages clients see this text, not the generic one.
 */
export const AGY_FORCED_TOOL_CHOICE_MESSAGE = "The Antigravity CLI (ACP) provider cannot force a tool call. Send tool_choice \"auto\" (or omit it) and the model decides whether to call a tool.";
