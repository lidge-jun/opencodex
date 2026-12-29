/** Microsoft 365 Copilot refusals raised while collecting an answer, after the chat request was already sent. */
export const M365_RESPONSE_LIMIT_MESSAGES = {
  answer: "Microsoft 365 Copilot answer exceeded the buffer limit",
  reasoning: "Microsoft 365 Copilot reasoning exceeded the buffer limit",
  messages: "Microsoft 365 Copilot returned too many messages",
  frame: "Microsoft 365 Copilot frame buffer exceeded its limit",
} as const;
