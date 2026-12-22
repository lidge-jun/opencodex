import { useCallback, useRef, useState } from "react";

export interface SessionFormattingOptions {
  /** Automatically render Markdown (headings, lists, blockquotes, tables, code blocks, tool docs). */
  markdown: boolean;
  /** Highlight syntax in fenced code blocks, tool calls, tool schemas, and JSON payloads. */
  syntaxHighlight: boolean;
  /** Pair matching opening/closing XML tags and color-code them consistently. */
  xmlTags: boolean;
}

export const DEFAULT_SESSION_FORMATTING: SessionFormattingOptions = {
  markdown: true,
  syntaxHighlight: true,
  xmlTags: true,
};

const STORAGE_KEY = "ocx.sessionInspector.formatting.v1";

export function loadSessionFormatting(): SessionFormattingOptions {
  if (typeof window === "undefined") return { ...DEFAULT_SESSION_FORMATTING };
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SESSION_FORMATTING };
    const parsed = JSON.parse(raw) as Partial<Record<keyof SessionFormattingOptions, unknown>>;
    return {
      markdown: typeof parsed.markdown === "boolean" ? parsed.markdown : DEFAULT_SESSION_FORMATTING.markdown,
      syntaxHighlight: typeof parsed.syntaxHighlight === "boolean" ? parsed.syntaxHighlight : DEFAULT_SESSION_FORMATTING.syntaxHighlight,
      xmlTags: typeof parsed.xmlTags === "boolean" ? parsed.xmlTags : DEFAULT_SESSION_FORMATTING.xmlTags,
    };
  } catch {
    return { ...DEFAULT_SESSION_FORMATTING };
  }
}

export function saveSessionFormatting(next: SessionFormattingOptions): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* ignore quota/private-mode storage errors */
  }
}

export function useSessionFormatting(): [
  SessionFormattingOptions,
  (patch: Partial<SessionFormattingOptions>) => void,
] {
  const [options, setOptions] = useState<SessionFormattingOptions>(() => loadSessionFormatting());
  // The latest options, so an update computes and saves its result outside the state updater.
  const latest = useRef(options);

  const update = useCallback((patch: Partial<SessionFormattingOptions>) => {
    const next: SessionFormattingOptions = { ...latest.current, ...patch };
    latest.current = next;
    setOptions(next);
    saveSessionFormatting(next);
  }, []);

  return [options, update];
}
