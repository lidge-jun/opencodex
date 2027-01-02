import { useEffect, type ComponentType } from "react";
import ErrorBoundary from "./components/ErrorBoundary";
import { detectInitial } from "./i18n/translation-context";
import { catalogValue, loadLocaleCatalog } from "./i18n/loader";
import { LanguageProvider } from "./i18n/provider";
import { retryableLazy } from "./lib/retryable-lazy";

interface BootWatchdogBridge {
  handOffToReact?: () => void;
  markFailed?: () => void;
  markReady?: () => void;
}

function bootWatchdog(): BootWatchdogBridge | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as Window & { __OCX_BOOT__?: BootWatchdogBridge }).__OCX_BOOT__;
}

function isTrayBootRoute(): boolean {
  return typeof window !== "undefined" && window.location.hash.split("?")[0] === "#/tray";
}

export function createBootScreen(loadScreen: () => Promise<{ default: ComponentType }>) {
  bootWatchdog()?.handOffToReact?.();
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
      useEffect(() => {
        bootWatchdog()?.markReady?.();
      }, []);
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
        recoveryHref="/recovery"
        recoveryLabel={catalogValue(locale, "runtimeCompat.openRecovery")}
        recoveryNewTab={isTrayBootRoute()}
        onErrorCaught={() => { bootWatchdog()?.markFailed?.(); }}
      >
        <ScreenLoader />
      </ErrorBoundary>
    );
  };
}
