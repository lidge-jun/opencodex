import type { OcxParsedRequest } from "../types";

/** True when the parsed request carries at least one inline (data-URL) image. */
export function parsedHasInlineImage(parsed: OcxParsedRequest): boolean {
  const messages = (parsed as { context?: { messages?: unknown[] } }).context?.messages ?? [];
  for (const message of messages) {
    const content = (message as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      const imageUrl = (part as { imageUrl?: unknown })?.imageUrl;
      if (typeof imageUrl === "string" && imageUrl.startsWith("data:")) return true;
    }
  }
  return false;
}

export function shouldAttemptImageTierRetry(args: {
  status: number;
  adapterName: string;
  parsed: OcxParsedRequest;
  alreadyAttempted: boolean;
}): boolean {
  return args.status === 413
    && !args.alreadyAttempted
    && args.adapterName === "anthropic"
    && parsedHasInlineImage(args.parsed);
}
