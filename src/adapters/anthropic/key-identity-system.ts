/**
 * API-key guard for a system prompt that is nothing but a Claude Code identity line.
 *
 * Anthropic answers an API-key Messages request whose whole `system` is exactly one of the Claude
 * Code / Agent SDK identity lines with `400 invalid_request_error` "Your credit balance is too low
 * to access the Anthropic API", even when the key's organization has credit and the same key
 * serves every other request. Claude Code sends exactly that shape when it checks a model before
 * switching to it mid-session (`max_tokens: 1`, identity-only system once the billing line is
 * stripped), so the switch to an API-key model fails while normal turns, whose system continues
 * past the identity line, succeed.
 *
 * The rejection is an exact match: the same line followed by a newline is served normally. The
 * guard appends that one newline, which changes no instruction the model reads, and only when the
 * request uses an API key and its system is a single identity block. OAuth requests and any longer
 * system prompt are left byte-identical.
 */
import { NATIVE_IDENTITIES } from "./native-client-preamble";

export function padIdentityOnlyKeySystem(system: readonly string[]): string[] {
  if (system.length !== 1 || !NATIVE_IDENTITIES.has(system[0]!)) return [...system];
  return [`${system[0]}\n`];
}
