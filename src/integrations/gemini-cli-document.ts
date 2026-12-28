import { UnserializableValueError } from "./serialize";

/**
 * Gemini CLI's two files as one text, the way the journal, the backups and the pending file hold them.
 * Never written into either file.
 */
export interface GeminiCliFiles {
  /** `.env`: the endpoint and the key. Null when there is no such file. */
  env: string | null;
  /** `settings.json`: the sign-in mode. */
  settings: string | null;
}
export const GEMINI_CLI_FILES = ["env", "settings"] as const satisfies readonly (keyof GeminiCliFiles)[];

/** Null when neither file exists, as for a client whose one file is missing. */
export function encodeGeminiCliFiles({ env, settings }: GeminiCliFiles): string | null {
  return env === null && settings === null ? null : JSON.stringify({ env, settings });
}

export function decodeGeminiCliFiles(text: string | null): GeminiCliFiles {
  if (text === null) return { env: null, settings: null };
  let value: unknown;
  try { value = JSON.parse(text); } catch { /* refused below */ }
  const files = (value ?? {}) as Partial<Record<keyof GeminiCliFiles, unknown>>;
  const { env, settings } = files;
  if (Object.keys(files).length !== GEMINI_CLI_FILES.length || !(env === null || typeof env === "string")
    || !(settings === null || typeof settings === "string")) {
    throw new UnserializableValueError("invalid Gemini CLI backup");
  }
  return { env, settings };
}
