import { lazy, type ComponentType } from "react";
import { detectInitial } from "./i18n/shared";
import { loadLocaleCatalog } from "./i18n/loader";
import { LanguageProvider } from "./i18n/provider";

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
  const localePromise = loadLocaleCatalog(detectInitial()).catch(() => {});
  const screenPromise = loadScreen();

  return lazy(async () => {
    const [screenModule] = await Promise.all([screenPromise, localePromise]);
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
}
