import { namespacedToolName, type OcxParsedRequest, type OcxThinkingContent, type OcxTool } from "../types";
import type { ReasoningEnvelope } from "./reasoning-envelope";
import { anthropicEnvelopeFingerprint } from "./anthropic-replay-binding";

const isObj = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

function isCompleteToolOutput(output: unknown): boolean {
  return typeof output === "string" || Array.isArray(output) && output.every(part => isObj(part) && (
    (part.type === "text" || part.type === "output_text" || part.type === "input_text") && typeof part.text === "string"
    || part.type === "input_image" && typeof part.image_url === "string" && !!part.image_url.trim()
  ));
}

export class PersistentInputRules {
  readonly persistent: boolean;
  readonly ordered: boolean;
  private replays: Map<string, { tag: string; fingerprint: string }> | undefined;

  constructor(options?: { providerPersistent?: boolean; preserveAssistantOrder?: boolean }) {
    this.persistent = options?.providerPersistent === true;
    this.ordered = this.persistent || options?.preserveAssistantOrder === true;
  }

  checkToolItem(type: string | undefined, item: object): void {
    if (!this.persistent) return;
    const { input, output } = item as { input?: unknown; output?: unknown };
    if ((type === "function_call_output" || type === "custom_tool_call_output") && !isCompleteToolOutput(output)) {
      throw new Error("Persistent requires complete tool results");
    }
    if (type === "custom_tool_call" && typeof input !== "string") throw new Error("Persistent requires complete tool input");
  }

  callArguments(raw: unknown): Record<string, unknown> | undefined {
    if (!this.ordered) return;
    if (typeof raw === "string") {
      try {
        const value: unknown = JSON.parse(raw);
        if (isObj(value)) return value;
      } catch { /* Do not include arguments in the error. */ }
    }
    if (this.persistent) throw new Error("Persistent requires complete tool arguments");
    return undefined;
  }

  /** The serving credential is resolved after parsing. Never import unowned state into Persistent. */
  ownedReplay(encrypted: string | undefined, envelope: ReasoningEnvelope | null, thinking: string): Pick<OcxThinkingContent, "_anthropicReplay"> | undefined {
    if (!envelope || envelope.ant === undefined && !(this.ordered && (envelope.sig || envelope.red))) return;
    const tag = envelope.ant ?? "";
    if (encrypted) (this.replays ??= new Map()).set(encrypted, { tag, fingerprint: anthropicEnvelopeFingerprint(envelope, thinking) });
    return { _anthropicReplay: { tag, checks: envelope.checks } };
  }

  requestFields(): Pick<OcxParsedRequest, "_preserveAssistantOrder" | "_anthropicReasoningReplay"> {
    return {
      ...(this.ordered ? { _preserveAssistantOrder: true } : {}),
      ...(this.replays ? { _anthropicReasoningReplay: this.replays } : {}),
    };
  }
}

export function assertUnambiguousCatalog(tools: readonly OcxTool[], exact: boolean): void {
  const owners = new Map<string, OcxTool>();
  for (const tool of tools) {
    const wireName = namespacedToolName(tool.namespace, tool.name);
    const previous = owners.get(wireName);
    if (previous && exact && JSON.stringify(previous) !== JSON.stringify(tool)) {
      throw new Error("Persistent requires an unambiguous tool catalog");
    }
    if (previous && (previous.namespace !== tool.namespace || previous.name !== tool.name || previous.freeform !== tool.freeform || previous.toolSearch !== tool.toolSearch)) {
      throw new Error("ambiguous tool catalog: multiple logical tools map to wire name " + wireName);
    }
    owners.set(wireName, tool);
  }
}
