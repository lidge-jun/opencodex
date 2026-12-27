/**
 * A save that was refused before anything was written, because the file holds something this build
 * cannot keep or cannot read. The message says what to do about it, so it belongs in the answer to
 * whoever asked for the change.
 */
const REFUSAL_CODES: ReadonlySet<unknown> = new Set(["CONFIG_NEWER_VERSION", "CONFIG_UNKNOWN_FIELD_CONFLICT", "CONFIG_UNREADABLE_BLOCK"]);

export function isConfigWriteRefusalCode(code: unknown): code is string {
  return REFUSAL_CODES.has(code);
}

export function isConfigWriteRefusal(error: unknown): error is Error & { readonly code: string } {
  return error instanceof Error && isConfigWriteRefusalCode((error as { code?: unknown }).code);
}
