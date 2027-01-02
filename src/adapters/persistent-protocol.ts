import type { OcxParsedRequest, OcxProviderConfig } from "../types";
import { checkPersistentAnthropicRequest } from "./anthropic-persistent";
import { checkPersistentGoogleRequest, persistentGoogleTarget, persistentGoogleView } from "./google-persistent";
import { checkPersistentChatRequest, persistentChatView } from "./openai-chat/persistent";
import { checkPersistentResponsesRequest, persistentResponsesView } from "./openai-responses/persistent";

type Row = Record<string, unknown>;
type Expected = NonNullable<OcxParsedRequest["_providerPersistent"]>;

/** parseStream confirms a whole tool batch before the first call leaves it. */
export interface PersistentProtocol {
  readonly signed: boolean;
  check(body: unknown, expected: Expected, provider: OcxProviderConfig, parsed: OcxParsedRequest): string | undefined;
  target?(provider: OcxProviderConfig, expected: Expected): string;
  view(body: Row, parsed: OcxParsedRequest, provider: OcxProviderConfig): Row;
}

const protocols: Readonly<Record<string, PersistentProtocol>> = {
  anthropic: { signed: true, check: checkPersistentAnthropicRequest, view: body => body },
  "openai-chat": { signed: false, check: checkPersistentChatRequest, view: persistentChatView },
  "openai-responses": { signed: false, check: checkPersistentResponsesRequest, view: persistentResponsesView },
  google: { signed: false, check: checkPersistentGoogleRequest, target: persistentGoogleTarget, view: persistentGoogleView },
};

export const persistentProtocol = (adapter: string): PersistentProtocol | undefined =>
  Object.hasOwn(protocols, adapter) ? protocols[adapter] : undefined;
