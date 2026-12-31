import type { TFn } from "./i18n/translation-context";

export const CREDENTIAL_ALIAS_MAX_LENGTH = 80;

function hasControlCharacter(value: string): boolean {
  return [...value].some((character) => {
    const codePoint = character.codePointAt(0)!;
    return codePoint <= 0x1f || codePoint === 0x7f;
  });
}

/** Returns the message to show, or null when the route would accept the value. */
export function credentialAliasRejection(value: string, t: TFn): string | null {
  const alias = value.trim();
  if (alias.length > CREDENTIAL_ALIAS_MAX_LENGTH || hasControlCharacter(alias)) {
    return t("prov.aliasInvalid");
  }
  return null;
}
