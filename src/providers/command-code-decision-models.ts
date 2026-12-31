/** Codex-facing slugs fold the slash in typesafe/jev to a dash. */
const ENCODED_DECISION_MODEL_ID_FRAGMENT = "typesafe-jev";

/** Where Command Code serves the decision models. */
const COMMAND_CODE_SYSTEMONE_ENDPOINT = "https://api.commandcode.ai/provider/v1/systemone";

/** Command Code's API host, shared by the OAuth (`command-code`) and API-key (`commandcode`) presets. */
export const COMMAND_CODE_API_HOST = "api.commandcode.ai";

/**
 * True for a Command Code decision model id: the id, with every slash folded to a dash, contains
 * `typesafe-jev` (case-insensitive).
 */
export function isCommandCodeDecisionModel(modelId: string): boolean {
  return modelId.toLowerCase().replaceAll("/", "-").includes(ENCODED_DECISION_MODEL_ID_FRAGMENT);
}

/** True when a provider's baseUrl points at Command Code, whatever the provider is named. */
export function isCommandCodeHost(baseUrl: string | undefined): boolean {
  try {
    return new URL(baseUrl ?? "").hostname.toLowerCase() === COMMAND_CODE_API_HOST;
  } catch {
    return false;
  }
}

/** True when this provider/model pair is a Command Code decision model, whatever the provider is named. */
export function isCommandCodeDecisionRoute(provider: { baseUrl?: string }, modelId: string): boolean {
  return isCommandCodeHost(provider.baseUrl) && isCommandCodeDecisionModel(modelId);
}

/** Client copy for a chat request that named a decision model. */
export const COMMAND_CODE_DECISION_MODEL_MESSAGE = "Command Code serves its typesafe/jev System One decision models only at POST "
  + COMMAND_CODE_SYSTEMONE_ENDPOINT + "; they cannot answer chat requests. Use one as the decision service of a "
  + "JEV combo (a jev-decision provider pointed at that endpoint), or choose a chat model.";
