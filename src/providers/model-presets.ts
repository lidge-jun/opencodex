/** Shipped per-provider "latest/core" model presets. */

import type { OcxProviderConfig } from "../types";

export interface ModelPresetRule {
  readonly pattern: RegExp;
}

export interface ModelPreset {
  /** Bumped whenever this provider's rules change; drives upgrade reconciliation. */
  readonly version: number;
  readonly rules: readonly ModelPresetRule[];
}

/** Curated on the same release train as the provider registry. */
export const MODEL_PRESETS: Readonly<Record<string, ModelPreset>> = Object.freeze({
  openrouter: {
    version: 1,
    rules: [
      { pattern: /^anthropic\/claude-(opus|sonnet|haiku)-[45]/ },
      { pattern: /^google\/gemini-3(\.\d+)?-(pro|flash)/ },
      { pattern: /^openai\/gpt-5(\.\d+)?/ },
      { pattern: /^deepseek\/deepseek-(v4|r2)/ },
      { pattern: /^x-ai\/grok-4(\.\d+)?/ },
      { pattern: /^moonshotai\/kimi-k[23]/ },
      { pattern: /^z-ai\/glm-[45]/ },
    ],
  },
  anthropic: {
    version: 1,
    rules: [
      { pattern: /^claude-opus-[45]/ },
      { pattern: /^claude-sonnet-[45]/ },
      { pattern: /^claude-haiku-[45]/ },
      { pattern: /^claude-fable-5/ },
    ],
  },
  "anthropic-apikey": {
    version: 1,
    rules: [
      { pattern: /^claude-opus-[45]/ },
      { pattern: /^claude-sonnet-[45]/ },
      { pattern: /^claude-haiku-[45]/ },
      { pattern: /^claude-fable-5/ },
    ],
  },
});

/** The preset for a provider, or undefined when none is shipped. */
export function modelPresetFor(providerName: string): ModelPreset | undefined {
  return MODEL_PRESETS[providerName];
}

/** True when a provider has a shipped preset at all. */
export function hasModelPreset(providerName: string): boolean {
  return modelPresetFor(providerName) !== undefined;
}

/** Evaluate a provider's rules against concrete catalog ids. */
export function materializeModelPreset(
  providerName: string,
  catalogModelIds: Iterable<string>,
): string[] {
  const preset = modelPresetFor(providerName);
  if (!preset) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of catalogModelIds) {
    if (seen.has(id)) continue;
    // `RegExp.test` on a shared literal is safe here because no rule uses the `g` flag; a
    // sticky/global pattern would carry lastIndex between calls and skip rows.
    if (preset.rules.some(rule => rule.pattern.test(id))) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}


/** Flip a provider out of preset mode when the user edits its selection. */
export function markModelPresetDiverged(provider: OcxProviderConfig): void {
  const marker = provider.modelPreset;
  if (marker?.mode !== "preset") return;
  provider.modelPreset = { ...marker, mode: "custom" };
}

