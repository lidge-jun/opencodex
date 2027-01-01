import type { ProviderAdapter } from "./base";
import { resolveAntigravityEffortWireModel } from "../providers/antigravity-models";
import { untranslatedInputMediaMessage, untranslatedResponsesInputMedia } from "../responses/input-media";
import { unrepresentableDeclaration } from "./declaration-carrier";
import { unrepresentableVideo } from "./video-input-carrier";
import type { AdapterWire } from "./registry";
import type { OcxParsedRequest, OcxProviderConfig } from "../types";

/** Refuse unrepresentable input at the final translated-adapter boundary. */
/** A builder-path video refusal. */
export class UnsupportedInputModalityError extends Error {
  override readonly name = "UnsupportedInputModalityError";
}

/**
 * Gemini takes WAV and MP3 as inline_data. Claude on Antigravity gets an Anthropic message, which
 * has no audio block; its wire id decides, because a discovered picker id can leave `claude-` out.
 */
export function googleCarriesUserAudio(provider: OcxProviderConfig | undefined, modelId: string): boolean {
  return provider?.googleMode !== "cloud-code-assist"
    || !/^claude-/i.test(resolveAntigravityEffortWireModel(modelId, undefined, provider.baseUrl).wireModelId);
}

/** The adapter of a settled route with a native input for user audio on a translated Chat turn. */
export function chatUserAudioAdapter(
  route: { provider: OcxProviderConfig; modelId: string } | null,
  mayChangeTarget: boolean,
): "codex-app-server" | "google" | undefined {
  if (!route || mayChangeTarget) return undefined;
  if (route.provider.adapter === "codex-app-server") return "codex-app-server";
  return route.provider.adapter === "google" && googleCarriesUserAudio(route.provider, route.modelId) ? "google" : undefined;
}

/** Why this wire cannot hold the request's input, or `undefined` when it can hold all of it. */
export function inputMediaRefusal(
  parsed: OcxParsedRequest,
  wire: AdapterWire,
  provider?: OcxProviderConfig,
): { message: string; video: boolean } | undefined {
  // Chat Completions has a native input_audio user-content part.
  const kind = untranslatedResponsesInputMedia(parsed._rawBody, {
    allowUserAudio: wire === "openai-chat" || wire === "codex-app-server"
      || (wire === "google" && googleCarriesUserAudio(provider, parsed.modelId)),
    allowToolOutputAudio: wire === "openai-chat",
    describeToolOutputAudio: wire === "anthropic",
  });
  if (kind) return { message: untranslatedInputMediaMessage(kind), video: kind === "video" };
  const declaration = unrepresentableDeclaration(parsed, wire);
  if (declaration) return { message: declaration, video: false };
  const video = unrepresentableVideo(parsed, wire, provider);
  return video ? { message: video, video: true } : undefined;
}

export function withInputMediaGuard<T extends ProviderAdapter>(adapter: T, wire: AdapterWire, provider?: OcxProviderConfig): T {
  const refusal = (parsed: OcxParsedRequest) => inputMediaRefusal(parsed, wire, provider);
  const build = adapter.buildRequest.bind(adapter);
  adapter.buildRequest = (parsed, incoming) => {
    const refused = refusal(parsed);
    // Audio, file and declaration refusals keep their established generic builder 400.
    if (refused) throw refused.video ? new UnsupportedInputModalityError(refused.message) : new Error(refused.message);
    return build(parsed, incoming);
  };

  const runTurn = adapter.runTurn?.bind(adapter);
  if (runTurn) {
    adapter.runTurn = async (parsed, incoming, emit) => {
      const refused = refusal(parsed);
      if (refused) {
        emit({
          type: "error",
          status: 400,
          errorType: "invalid_request_error",
          code: "unsupported_input_modality",
          retryable: false,
          message: refused.message,
        });
        return;
      }
      await runTurn(parsed, incoming, emit);
    };
  }

  const localTerminal = adapter.localTerminal?.bind(adapter);
  if (localTerminal) {
    // This hook is outside the builder's error catch. Decline its success shortcut;
    // the ordinary buildRequest path then returns the established client-safe 400.
    adapter.localTerminal = parsed => refusal(parsed) ? undefined : localTerminal(parsed);
  }
  return adapter;
}
