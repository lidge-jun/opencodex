/**
 * Sign-ins OpenCodex owns that serve no models.
 *
 * Such an id is a credential slot and nothing else: it never owns a `config.providers` row, and its
 * token is refused by model discovery and by the request path. Pure data, so the router, the store
 * and the management boundary can ask without loading the feature that uses the sign-in.
 */
export const GOOGLE_COLAB_PROVIDER_ID = "google-colab";

const LOGIN_ONLY_PROVIDER_IDS: ReadonlySet<string> = new Set([GOOGLE_COLAB_PROVIDER_ID]);

export function isLoginOnlyProviderId(name: string): boolean {
  return LOGIN_ONLY_PROVIDER_IDS.has(name);
}

/** For a provider the user gave such a name to, perhaps before the name was taken. */
export function reservedProviderNameAdvice(name: string): string {
  return `The name ${name} is reserved for a sign-in of OpenCodex that serves no models. Give this provider another name in config.json.`;
}
