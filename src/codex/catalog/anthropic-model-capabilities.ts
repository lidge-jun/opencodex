import { isListableReasoningLevel, keepReasoningLevels } from "../../reasoning-effort";

/**
 * Capabilities Anthropic publishes per row on GET /v1/models: `max_tokens`, a support record per
 * effort level, and `image_input` (platform.claude.com/docs/en/api/models/list, read 2026-12-22).
 * Without them a Claude model known only from live discovery showed no output limit, no effort
 * control and no image input until a release seeded it.
 */

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/** The support flag of one capability; undefined when the row does not state it. */
function supported(value: unknown): boolean | undefined {
  const flag = record(value)?.supported;
  return typeof flag === "boolean" ? flag : undefined;
}

export interface AnthropicModelCapabilities {
  maxOutputTokens?: unknown;
  /** The supported levels, or false when the model takes no effort at all. */
  efforts?: string[] | false;
  inputModalities?: string[];
}

/**
 * Undefined unless the row has this nested shape. It is matched by shape because renamed Anthropic
 * accounts and compatible gateways serve it too; the row then describes that provider's own model.
 */
export function anthropicModelCapabilities(item: Record<string, unknown>): AnthropicModelCapabilities | undefined {
  const capabilities = record(item.capabilities);
  const effort = record(capabilities?.effort);
  const effortSupported = supported(effort);
  const image = supported(capabilities?.image_input);
  if (item.type !== "model" || (effortSupported === undefined && image === undefined)) return undefined;
  return {
    maxOutputTokens: item.max_tokens,
    ...(effortSupported === undefined ? {} : {
      efforts: effortSupported
        // Not a fixed set of names: a level can be newer than this release (#10031).
        ? keepReasoningLevels(Object.keys(effort!).filter(level => isListableReasoningLevel(level) && supported(effort![level]) === true))
        : false,
    }),
    ...(image === undefined ? {} : { inputModalities: image ? ["text", "image"] : ["text"] }),
  };
}
