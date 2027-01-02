import { createAgyAcpAdapter } from "./agy-acp/adapter";
import { createAnthropicAdapter } from "./anthropic";
import { createWorkBuddyAdapter } from "./workbuddy";
import { createDshAccountAdapter } from "./dsh-account";
import { createAzureAdapter } from "./azure";
import type { ProviderAdapter } from "./base";
import { createClaudeCliAdapter } from "./claude-cli/adapter";
import { withClinePassDeepSeekV4ToolReplayCompatibility } from "./cline-pass-deepseek-v4-tool-replay";
import { withUniqueToolCallIds } from "./unique-tool-call-ids";
import { createCodeBuddyAdapter } from "./codebuddy/adapter";
import { createCodexAppServerAdapter } from "./codex-app-server/index";
import { createQoderAdapter } from "./qoder/adapter";
import { createStepCliAdapter } from "./step-cli/adapter";
import { createCommandCodeAdapter } from "./command-code";
import { createCursorAdapter } from "./cursor";
import { createCursorAcpAdapter } from "./cursor-acp/adapter";
import { createGrokAcpAdapter } from "./grok-acp/index";
import { createVibeAcpAdapter } from "./vibe-acp/adapter";
import { createDevinAdapter } from "./devin";
import { createGoogleAdapter } from "./google";
import { createKiroAdapter } from "./kiro/adapter";
import { createMimoFreeAdapter } from "./mimo-free";
import { createM365CopilotAdapter } from "./m365-copilot";
import { createOpenAIChatAdapter } from "./openai-chat";
import { withPersistentChat } from "./openai-chat/persistent";
import { createOllamaNativeAdapter } from "./ollama-native";
import { createResponsesPassthroughAdapter } from "./openai-responses/passthrough";
import { createZedAdapter } from "./zed";
import type { OcxProviderConfig } from "../types";
import { createAdapterTierMetadata } from "../providers/fastwire";
import { withInputMediaGuard } from "./input-media-guard";
import { withCommandCodeDecisionModelGuard } from "./command-code-decision-guard";
import { withEmbeddingModelGuard } from "./embedding-model-guard";
import { withProviderKillSwitch } from "../features/provider-kill-switch";

type AdapterCacheRetention = "none" | "short" | "long";

export interface AdapterFactoryContext {
  cacheRetention?: AdapterCacheRetention;
  /**
   * The configured provider row this adapter serves. Needed when one adapter backs two provider ids
   * whose credentials differ: `devin` and `devin-cli` share a transport and a token format but sign
   * in to different accounts and can sit on different Cognition tenants, and the tenant is recorded
   * on the credential rather than in the registry.
   */
  providerId?: string;
}

export type AdapterWire =
  | "codebuddy"
  | "step-cli"
  | "command-code"
  | "openai-chat"
  | "ollama-native"
  | "anthropic"
  | "openai-responses"
  | "google"
  | "kiro"
  | "cursor"
  | "cursor-acp"
  | "codex-app-server"
  | "grok-acp"
  | "devin"
  | "zed"
  | "agy-acp"
  | "vibe-acp";

type AdapterMutationContract =
  | "codex-owned"
  | "codex-owned-with-gated-native-fallback";

type AdapterFactory = (
  provider: OcxProviderConfig,
  context: AdapterFactoryContext,
) => ProviderAdapter;

type DirectAdapterDefinition = {
  wire: AdapterWire;
  mutation: AdapterMutationContract;
  create: AdapterFactory;
};

type InheritedAdapterDefinition = {
  /** Semantic contract inheritance only. Runtime construction remains independent. */
  contractParent: string;
  create: AdapterFactory;
};

type AdapterDefinition = DirectAdapterDefinition | InheritedAdapterDefinition;

export const ADAPTER_REGISTRY = {
  "m365-copilot": {
    contractParent: "openai-chat",
    create: (provider: OcxProviderConfig) => withUniqueToolCallIds(createM365CopilotAdapter(provider)),
  },
  "workbuddy-ai": {
    contractParent: "openai-chat",
    create: (provider: OcxProviderConfig) => withUniqueToolCallIds(createWorkBuddyAdapter(provider)),
  },
  codebuddy: {
    wire: "codebuddy",
    mutation: "codex-owned",
    create: (provider: OcxProviderConfig, _context: AdapterFactoryContext) => createCodeBuddyAdapter(provider),
  },
  "command-code": {
    wire: "command-code",
    mutation: "codex-owned",
    create: (provider: OcxProviderConfig, _context: AdapterFactoryContext) => createCommandCodeAdapter(provider),
  },
  "openai-chat": {
    wire: "openai-chat",
    mutation: "codex-owned",
    create: (provider: OcxProviderConfig, _context: AdapterFactoryContext) =>
      withPersistentChat(withUniqueToolCallIds(withClinePassDeepSeekV4ToolReplayCompatibility(createOpenAIChatAdapter(provider)))),
  },
  "ollama-native": {
    wire: "ollama-native",
    mutation: "codex-owned",
    create: (provider: OcxProviderConfig, _context: AdapterFactoryContext) => createOllamaNativeAdapter(provider),
  },
  anthropic: {
    wire: "anthropic",
    mutation: "codex-owned",
    create: (provider: OcxProviderConfig, context: AdapterFactoryContext) =>
      createAnthropicAdapter(provider, context.cacheRetention),
  },
  "openai-responses": {
    wire: "openai-responses",
    mutation: "codex-owned",
    create: (provider: OcxProviderConfig, _context: AdapterFactoryContext) =>
      createResponsesPassthroughAdapter(provider),
  },
  google: {
    wire: "google",
    mutation: "codex-owned",
    create: (provider: OcxProviderConfig, _context: AdapterFactoryContext) => withPersistentChat(createGoogleAdapter(provider)),
  },
  kiro: {
    wire: "kiro",
    mutation: "codex-owned",
    create: (provider: OcxProviderConfig, _context: AdapterFactoryContext) => createKiroAdapter(provider),
  },
  azure: {
    contractParent: "openai-responses",
    create: (provider: OcxProviderConfig, _context: AdapterFactoryContext) => createAzureAdapter(provider),
  },
  "azure-openai": {
    contractParent: "openai-responses",
    create: (provider: OcxProviderConfig, _context: AdapterFactoryContext) => createAzureAdapter(provider),
  },
  cursor: {
    wire: "cursor",
    mutation: "codex-owned-with-gated-native-fallback",
    create: (provider: OcxProviderConfig, _context: AdapterFactoryContext) => createCursorAdapter(provider),
  },
  "cursor-acp": {
    // The official Cursor CLI over the Agent Client Protocol (`cursor-agent --disable-auto-update acp`),
    // keeping the existing Connect/protobuf `cursor` adapter intact.
    wire: "cursor-acp",
    mutation: "codex-owned",
    create: (provider: OcxProviderConfig, _context: AdapterFactoryContext) => createCursorAcpAdapter(provider),
  },
  devin: {
    wire: "devin",
    mutation: "codex-owned",
    create: (provider: OcxProviderConfig, context: AdapterFactoryContext) => createDevinAdapter(provider, context),
  },
  zed: {
    wire: "zed",
    mutation: "codex-owned",
    create: (provider: OcxProviderConfig, context: AdapterFactoryContext) => createZedAdapter(provider, context.cacheRetention),
  },
  "mimo-free": {
    contractParent: "openai-chat",
    create: (provider: OcxProviderConfig, _context: AdapterFactoryContext) => createMimoFreeAdapter(provider),
  },
  qoder: {
    contractParent: "codebuddy",
    create: (provider: OcxProviderConfig, _context: AdapterFactoryContext) => createQoderAdapter(provider),
  },
  "agy-acp": {
    // The official Antigravity CLI over the Agent Client Protocol (`agy acp`): one local child per
    // turn, the CLI owns its sign-in, and the adapter is runTurn-only (plan 080, #8480).
    wire: "agy-acp",
    mutation: "codex-owned",
    create: (provider: OcxProviderConfig, _context: AdapterFactoryContext) => createAgyAcpAdapter(provider),
  },
  "vibe-acp": {
    // Mistral Vibe over the Agent Client Protocol (`vibe-acp`): one local child per turn, Vibe owns its
    // sign-in, the child never receives a Mistral API key, and the adapter is runTurn-only.
    wire: "vibe-acp",
    mutation: "codex-owned",
    create: (provider: OcxProviderConfig, _context: AdapterFactoryContext) => createVibeAcpAdapter(provider),
  },
  "claude-cli": {
    // Claude Code speaks the same stream-json contract this repo already parses for CodeBuddy and
    // Qoder, so the contract is inherited rather than restated. The family owns its args and env,
    // and the CLI owns the credential: the adapter stores and injects none.
    contractParent: "codebuddy",
    create: (provider: OcxProviderConfig, _context: AdapterFactoryContext) => createClaudeCliAdapter(provider),
  },
  "step-cli": {
    // StepCode's SDK stdio host speaks its own length-prefixed envelope rather than the Anthropic
    // stream-json this repo parses for CodeBuddy, Qoder and Claude Code, so it states its own wire
    // contract. The family owns its args, env and framing, and the CLI owns the credential: the
    // adapter stores and injects none.
    wire: "step-cli",
    mutation: "codex-owned",
    create: (provider: OcxProviderConfig, _context: AdapterFactoryContext) => createStepCliAdapter(provider),
  },
  "dsh-account": {
    contractParent: "anthropic",
    create: (provider: OcxProviderConfig, context: AdapterFactoryContext) => createDshAccountAdapter(provider, context),
  },
  "codex-app-server": {
    // Official `codex app-server` JSON-RPC over stdio as a standalone provider separate from `openai`
    // (Codex OAuth): isolated named CODEX_HOME profiles, D8 SIWC no-rotation guard, and runTurn-only
    // dispatch.
    wire: "codex-app-server",
    mutation: "codex-owned",
    create: (provider: OcxProviderConfig, _context: AdapterFactoryContext) => createCodexAppServerAdapter(provider),
  },
  "grok-acp": {
    // Official Grok Build CLI (`grok`) over ACP v1 stdio with multi-profile GROK_HOME isolation,
    // parked/live session reuse, and runTurn-only dispatch.
    wire: "grok-acp",
    mutation: "codex-owned",
    create: (provider: OcxProviderConfig, _context: AdapterFactoryContext) => createGrokAcpAdapter(provider),
  },
} as const satisfies Record<string, AdapterDefinition>;

export type AdapterId = keyof typeof ADAPTER_REGISTRY;
type RegisteredAdapterDefinition = typeof ADAPTER_REGISTRY[AdapterId];

export function adapterDefinitions(): Array<[AdapterId, RegisteredAdapterDefinition]> {
  return Object.entries(ADAPTER_REGISTRY) as Array<[AdapterId, RegisteredAdapterDefinition]>;
}

export function getAdapterDefinition(adapterId: unknown): RegisteredAdapterDefinition | undefined {
  if (typeof adapterId !== "string" || !Object.hasOwn(ADAPTER_REGISTRY, adapterId)) return undefined;
  return ADAPTER_REGISTRY[adapterId as AdapterId];
}

export function effectiveAdapterContract(adapterId: string): Readonly<{
  wire: AdapterWire;
  mutation: AdapterMutationContract;
}> {
  const visited = new Set<string>();
  let current = adapterId;

  while (true) {
    if (visited.has(current)) {
      throw new Error(`Adapter contract cycle detected at ${current}`);
    }
    visited.add(current);

    const definition = getAdapterDefinition(current);
    if (!definition) throw new Error(`Unknown adapter: ${current}`);
    if ("wire" in definition) {
      return { wire: definition.wire, mutation: definition.mutation };
    }
    current = definition.contractParent;
  }
}

export function createRegisteredAdapter(
  provider: OcxProviderConfig,
  context: AdapterFactoryContext = {},
): ProviderAdapter {
  const definition = getAdapterDefinition(provider.adapter);
  if (!definition) throw new Error(`Unknown adapter: ${provider.adapter}`);
  const adapter = definition.create(provider, context);
  const wire = effectiveAdapterContract(provider.adapter).wire;
  if (wire !== "openai-responses") {
    withInputMediaGuard(adapter, wire, provider);
  }
  withCommandCodeDecisionModelGuard(adapter, provider);
  withEmbeddingModelGuard(adapter, provider);
  withProviderKillSwitch(adapter, provider.adapter);
  const buildRequest = adapter.buildRequest.bind(adapter);
  adapter.buildRequest = (parsed, incoming) => {
    const attachTierMetadata = (request: Awaited<ReturnType<ProviderAdapter["buildRequest"]>>) => {
      // OpenAI-family adapters report the exact emitted field themselves. Other adapters
      // still report an exact absence at this serialization boundary, which makes a routed
      // Fast downgrade observable without asking core to infer an outbound body shape.
      request.tierLog ??= createAdapterTierMetadata(
        parsed.options.tierObservation,
        parsed.options.tierDecision,
        null,
        null,
      );
      return request;
    };
    const request = buildRequest(parsed, incoming);
    return request instanceof Promise
      ? request.then(attachTierMetadata)
      : attachTierMetadata(request);
  };
  if (adapter.runTurn && !adapter.tierLogForRunTurn) {
    adapter.tierLogForRunTurn = parsed => createAdapterTierMetadata(
      parsed.options.tierObservation,
      parsed.options.tierDecision,
      null,
      null,
    );
  }
  return adapter;
}
