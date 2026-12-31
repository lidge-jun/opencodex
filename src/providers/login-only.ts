export const GOOGLE_COLAB_PROVIDER_ID = "google-colab";

const LOGIN_ONLY_PROVIDER_IDS: ReadonlySet<string> = new Set([GOOGLE_COLAB_PROVIDER_ID]);

export function isLoginOnlyProviderId(name: string): boolean {
  return LOGIN_ONLY_PROVIDER_IDS.has(name);
}

export function reservedProviderNameAdvice(name: string): string {
  return `The name ${name} is reserved for a sign-in of OpenCodex that serves no models. Give this provider another name in config.json.`;
}

export function collectReservedProviderNames(providers: Record<string, unknown> = {}): string[] {
  return Object.keys(providers).filter(isLoginOnlyProviderId).map(name => `provider ${name}: ${reservedProviderNameAdvice(name)}`);
}
