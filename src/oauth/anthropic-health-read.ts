export type AnthropicAccountHealthSnapshot = {
  cooldownUntil?: number;
  cooldownSource?: "retry-after" | "reset-derived" | "default";
};

type ReadAnthropicAccountHealth = (
  instance: string,
  accountId: string,
  now: number,
) => AnthropicAccountHealthSnapshot | null;

let readAnthropicAccountHealthImpl: ReadAnthropicAccountHealth | null = null;

export function publishAnthropicAccountHealthRead(read: ReadAnthropicAccountHealth): void {
  readAnthropicAccountHealthImpl = read;
}

export function readAnthropicAccountHealth(
  instance: string,
  accountId: string,
  now: number,
): AnthropicAccountHealthSnapshot | null {
  if (!readAnthropicAccountHealthImpl) throw new Error("Anthropic account health reader is not initialized");
  return readAnthropicAccountHealthImpl(instance, accountId, now);
}
