import type { OcxMessage } from "../../types";
import { developerMessageText } from "../coding-agent/protocol";

type DeveloperMessage = Extract<OcxMessage, { role: "developer" }>;

/** Developer messages that arrived after the conversation started, oldest first. */
export function laterDeveloperMessages(messages: readonly OcxMessage[]): DeveloperMessage[] {
  const start = messages.findIndex(message => message.role !== "developer");
  return start < 0 ? [] : messages.slice(start).filter((message): message is DeveloperMessage =>
    message.role === "developer" && developerMessageText(message).trim().length > 0);
}

/** What a kept session has yet to receive, developer messages first. */
export function undeliveredMessages(
  messages: readonly OcxMessage[],
  kept: { deliveredDeveloperCount: number; deltaMessages: readonly OcxMessage[] } | undefined,
): OcxMessage[] {
  return kept ? [...laterDeveloperMessages(messages).slice(kept.deliveredDeveloperCount), ...kept.deltaMessages] : [];
}
