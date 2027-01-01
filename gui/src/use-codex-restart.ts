import { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "./i18n/translation-context";
import { describeCodexRestart, requestCodexRestart } from "./codex-restart";
import type { CodexRestartCode } from "./codex-restart";
import { confirmAction } from "./action-dialogs";
import type { NoticeTone } from "./ui";

export interface CodexRestartController {
  restarting: boolean;
  restart: () => Promise<CodexRestartCode | null>;
}

interface CodexRestartOptions {
  onSettled?: (code: CodexRestartCode) => void;
  /** Replacement for a reload trigger removed while the consent dialog is open. */
  restoreFocusFallback?: (previouslyFocused: HTMLElement | null) => HTMLElement | null;
  report: (message: string, tone: NoticeTone) => void;
}

/** True when the outcome means nothing stale is left running. */
function isRestartSettled(code: CodexRestartCode): boolean {
  return code === "stopped" || code === "nothing_running";
}

export function useCodexRestart(
  apiBase: string,
  options: CodexRestartOptions,
): CodexRestartController {
  const { t } = useI18n();
  const [restarting, setRestarting] = useState(false);
  // The request outlives a navigation away from the page that started it, so the
  // completion path must not touch state after unmount.
  const mounted = useRef(true);
  const onSettled = useRef(options.onSettled);
  const restoreFocusFallback = useRef(options.restoreFocusFallback);
  const report = useRef(options.report);
  const currentApiBase = useRef(apiBase);
  /** The consent currently on screen, so a changed subject can withdraw it. */
  const pendingConsent = useRef<AbortController | null>(null);

  useEffect(() => {
    // Written in an effect, not during render: a ref assignment in the render
    // body is exactly what the react-compiler lint forbids.
    onSettled.current = options.onSettled;
    restoreFocusFallback.current = options.restoreFocusFallback;
    report.current = options.report;
  }, [options.onSettled, options.report, options.restoreFocusFallback]);

  useEffect(() => {
    // A new base is a new subject: a consent granted for the old one no longer describes
    // what would happen, so it is withdrawn rather than silently re-pointed.
    currentApiBase.current = apiBase;
    return () => {
      pendingConsent.current?.abort();
      pendingConsent.current = null;
    };
  }, [apiBase]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      pendingConsent.current?.abort();
      pendingConsent.current = null;
    };
  }, []);

  const restart = useCallback(async (): Promise<CodexRestartCode | null> => {
    const consent = new AbortController();
    pendingConsent.current?.abort();
    pendingConsent.current = consent;
    const consented = await confirmAction({
      message: t("dash.codexRestartConfirm"),
      confirmLabel: t("dash.codexRestart"),
      tone: "danger",
      signal: consent.signal,
      restoreFocusFallback: previous => restoreFocusFallback.current?.(previous) ?? null,
    });
    if (pendingConsent.current === consent) pendingConsent.current = null;
    if (!consented || !mounted.current || currentApiBase.current !== apiBase) return null;
    setRestarting(true);
    const outcome = await requestCodexRestart(apiBase, {
      formatFailure: status => t("dash.codexRestartFailed", { status: String(status) }),
      formatUnreachable: () => t("dash.codexRestartUnreachable"),
      formatTimeout: () => t("dash.codexRestartTimeout"),
      formatMalformed: () => t("dash.codexRestartMalformed"),
    });
    if (mounted.current) setRestarting(false);

    if (!outcome.ok) {
      report.current(outcome.message, "err");
      return null;
    }

    const result = outcome.result;
    const notice = describeCodexRestart(result, t);
    report.current(notice.message, notice.tone);

    // Only while mounted: a settled callback typically starts a refresh fetch,
    // and firing it from a page the user already left is work nobody reads.
    if (mounted.current && (isRestartSettled(result.code) || result.stopped.length > 0)) onSettled.current?.(result.code);
    return result.code;
  }, [apiBase, t]);

  return { restarting, restart };
}
