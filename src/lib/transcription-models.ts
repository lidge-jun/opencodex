/** Model IDs `POST /v1/audio/transcriptions` accepts, shared with the CLI and MCP clients of that route. */
export const TRANSCRIPTION_MODEL = "gpt-4o-transcribe";
export const LIST_TRANSCRIPTION_MODEL = "gpt-transcribe";
export const GEMINI_TRANSCRIPTION_MODEL = "gemini-transcribe-1";
export const TRANSCRIPTION_MODELS: ReadonlySet<string> = new Set([
  TRANSCRIPTION_MODEL, "gpt-4o-mini-transcribe", "whisper-1", LIST_TRANSCRIPTION_MODEL, GEMINI_TRANSCRIPTION_MODEL,
]);
/** Models that take repeated `keywords[]` and `languages[]` fields. */
export const LIST_FIELD_MODELS: ReadonlySet<string> = new Set([LIST_TRANSCRIPTION_MODEL, GEMINI_TRANSCRIPTION_MODEL]);
