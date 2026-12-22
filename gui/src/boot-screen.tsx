import { type ComponentType } from "react";
import ErrorBoundary from "./components/ErrorBoundary";
import { detectInitial } from "./i18n/shared";
import { catalogValue, loadLocaleCatalog } from "./i18n/loader";
import { LanguageProvider } from "./i18n/provider";
import { retryableLazy } from "./lib/retryable-lazy";

/**
 * Starts loading the active locale catalog and the initial screen chunk (`App` or `Tray`) in
 * parallel, and mounts `<LanguageProvider><Screen /></LanguageProvider>` only once both have
 * settled.
 *
 * Awaiting both in parallel prevents non-English initial loads from flashing English copy,
 * avoids re-running `t`-dependent effects (such as `Tray` data fetches), and ensures early
 * imperative auth dialogs read the active locale catalog synchronously. English resolves
 * immediately from cache, and dynamic import failures fall back cleanly to `EN_CATALOG`.
 */
export function createBootScreen(loadScreen: () => Promise<{ default: ComponentType }>) {
  const locale = detectInitial();
  const localePromise = loadLocaleCatalog(locale).catch(() => {});
  let screenPromise: ReturnType<typeof loadScreen> | undefined = loadScreen();
  // The import starts before React renders; attach a handler immediately.
  void screenPromise.catch(() => {});

  const ScreenLoader = retryableLazy(async () => {
    const pending = screenPromise ?? loadScreen();
    screenPromise = undefined;
    const [screenModule] = await Promise.all([pending, localePromise]);
    const Screen = screenModule.default;
    function BootedScreen() {
      return (
        <LanguageProvider>
          <Screen />
        </LanguageProvider>
      );
    }
    return { default: BootedScreen };
  });
  return function BootScreen() {
    return (
      <ErrorBoundary
        pageName="OpenCodex"
        title={catalogValue(locale, "errorBoundary.title")}
        message={catalogValue(locale, "errorBoundary.message")}
        detailsLabel={catalogValue(locale, "errorBoundary.details")}
        reloadLabel={catalogValue(locale, "errorBoundary.reload")}
      >
        <ScreenLoader />
      </ErrorBoundary>
    );
  };
}
