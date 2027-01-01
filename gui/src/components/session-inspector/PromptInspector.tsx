import { useEffect, useRef, useState, type RefObject } from "react";
import { useI18n } from "../../i18n/translation-context";
import { formatTokens } from "../../format-tokens";
import { IconAlert, IconChevron } from "../../icons";
import { cn } from "@/lib/class-names";
import type { CapturedTurn, PromptBlock, PromptToolDefinition } from "./api";
import { DEFAULT_SESSION_FORMATTING, type SessionFormattingOptions } from "./formatting";
import { MarkdownBlockBody } from "./MarkdownBlockBody";
import { highlightCode } from "./syntax-highlight";

interface StickyScopeRow {
  id: string;
  kind: "block" | "xml";
  label: string;
  attrs?: string;
  role?: string;
  colorIdx?: string;
  hint?: string;
  leftPx: number;
  widthPx: number;
  pushUpPx: number;
}

interface PromptInspectorProps {
  turn: CapturedTurn;
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  collapsedBlocks: ReadonlySet<string>;
  onToggleBlock: (blockId: string) => void;
  onJumpToAnchor: (anchorId: string) => void;
  formatting?: SessionFormattingOptions;
  highlightedBlockId?: string | null;
}

const STICKY_ROW_H = 26;
const MAX_STICKY_ROWS = 6;
const LONG_TEXT_PREVIEW_CHARS = 12_000;
const LONG_PROMPT_TEXT_LIMIT = 120_000;

function formatWireName(wire: CapturedTurn["wireFormat"]): string {
  if (wire === "anthropic") return "Anthropic Messages";
  if (wire === "openai-responses") return "OpenAI Responses";
  if (wire === "openai-chat") return "Chat Completions";
  if (wire === "google") return "Google Gemini";
  return "JSON";
}

function divergenceReasonKey(reason: CapturedTurn["divergence"]["reason"]):
  | "sessions.divReasonSystem"
  | "sessions.divReasonTools"
  | "sessions.divReasonMessageEdited"
  | "sessions.divReasonMessageRemoved"
  | "sessions.divReasonSettings"
  | "sessions.divReasonCompacted"
  | "sessions.divReasonGeneric" {
  if (reason === "system-changed") return "sessions.divReasonSystem";
  if (reason === "tools-changed") return "sessions.divReasonTools";
  if (reason === "message-edited") return "sessions.divReasonMessageEdited";
  if (reason === "message-removed") return "sessions.divReasonMessageRemoved";
  if (reason === "settings-changed") return "sessions.divReasonSettings";
  if (reason === "compacted") return "sessions.divReasonCompacted";
  return "sessions.divReasonGeneric";
}

function ToolRow({
  tool,
  highlight,
  formatting,
}: {
  tool: PromptToolDefinition;
  highlight: boolean;
  formatting: SessionFormattingOptions;
}) {
  const { t, locale } = useI18n();
  const [schemaOpen, setSchemaOpen] = useState(false);

  return (
    <div className={cn("si-tool-item", highlight && "si-tool-item--diverged")}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <code className="text-[12.5px] font-semibold text-fg">{tool.name}</code>
          {tool.cacheControl && (
            <span className="si-pill si-pill--cache si-pill--xs">
              {t("sessions.cacheBreakpointBadge", { ttl: tool.cacheControl.ttl ?? "5m" })}
            </span>
          )}
          {highlight && (
            <span className="si-pill si-pill--danger si-pill--xs">{t("sessions.prefixChangedBadge")}</span>
          )}
        </div>
        <div className="flex items-center gap-2">
          <span className="font-mono text-[11px] text-fg-subtle tabular-nums">
            ~{formatTokens(tool.estimatedTokens, locale)}
          </span>
          {tool.schema !== undefined && (
            <button
              type="button"
              className="si-mini-btn"
              onClick={() => setSchemaOpen(o => !o)}
              aria-expanded={schemaOpen}
            >
              {schemaOpen ? t("sessions.hideSchema") : t("sessions.showSchema")}
            </button>
          )}
        </div>
      </div>
      {tool.description && (
        <div className="si-tool-desc mt-1.5">
          <MarkdownBlockBody text={tool.description} formatting={formatting} compact />
        </div>
      )}
      {schemaOpen && tool.schema !== undefined && (
        <pre className="si-md-pre mt-2">
          <span className="si-md-lang">json</span>
          <code>
            {formatting.syntaxHighlight
              ? highlightCode(JSON.stringify(tool.schema, null, 2), "json")
              : JSON.stringify(tool.schema, null, 2)}
          </code>
        </pre>
      )}
    </div>
  );
}

/** Tools keyed by name, with an occurrence count when a request repeats a name. */
function keyedTools<T extends { name: string }>(tools: readonly T[]): Array<{ tool: T; key: string }> {
  const seen = new Map<string, number>();
  return tools.map(tool => {
    const occurrence = seen.get(tool.name) ?? 0;
    seen.set(tool.name, occurrence + 1);
    return { tool, key: `${tool.name}#${occurrence}` };
  });
}

function ToolsBlockContent({
  block,
  divergedToolName,
  formatting,
}: {
  block: PromptBlock;
  divergedToolName?: string;
  formatting: SessionFormattingOptions;
}) {
  const { t } = useI18n();
  const [filter, setFilter] = useState("");
  const tools = block.tools ?? [];
  const filtered = filter.trim()
    ? tools.filter(tool =>
      tool.name.toLowerCase().includes(filter.trim().toLowerCase())
      || (tool.description?.toLowerCase().includes(filter.trim().toLowerCase()) ?? false))
    : tools;

  return (
    <div className="flex flex-col gap-2">
      {tools.length > 6 && (
        <input
          type="text"
          className="input h-[var(--ocx-control-h-sm)] w-full max-w-xs text-[12px] text-fg"
          value={filter}
          onChange={e => setFilter(e.target.value)}
          placeholder={t("sessions.filterToolsPlaceholder")}
          aria-label={t("sessions.filterToolsPlaceholder")}
        />
      )}
      <div className="si-tools-list">
        {keyedTools(filtered).map(({ tool, key }) => (
          <ToolRow
            key={key}
            tool={tool}
            highlight={divergedToolName !== undefined && tool.name === divergedToolName}
            formatting={formatting}
          />
        ))}
      </div>
    </div>
  );
}

function looksLikeJsonText(text: string): boolean {
  const trimmed = text.trim();
  return (trimmed.startsWith("{") && trimmed.endsWith("}"))
    || (trimmed.startsWith("[") && trimmed.endsWith("]"));
}

function looksLikeRichMarkup(text: string): boolean {
  return /(?:^|\n)\s*(?:#{1,6}\s|>\s?|```|~~~|\|[^|\n]+\|)/.test(text)
    || /<([A-Za-z][A-Za-z0-9_.:-]*)(?:\s[^<>]*)?>[\s\S]*?<\/\1>/.test(text);
}

function BlockBody({
  block,
  divergedToolName,
  formatting,
}: {
  block: PromptBlock;
  divergedToolName?: string;
  formatting: SessionFormattingOptions;
}) {
  const { t } = useI18n();
  const [showFull, setShowFull] = useState(false);

  if (block.kind === "tool-definitions") {
    return <ToolsBlockContent block={block} divergedToolName={divergedToolName} formatting={formatting} />;
  }

  const text = block.text ?? "";
  if (!text) {
    return <p className="m-0 text-[12.5px] italic text-fg-subtle">{t("sessions.emptyBlock")}</p>;
  }

  if (block.kind === "tool-call" || block.kind === "tool-result") {
    const isLong = text.length > LONG_TEXT_PREVIEW_CHARS && !showFull;
    const shown = isLong ? text.slice(0, LONG_TEXT_PREVIEW_CHARS) : text;
    const isJson = looksLikeJsonText(shown);

    if (
      block.kind === "tool-result"
      && !isJson
      && (formatting.markdown || formatting.xmlTags)
      && looksLikeRichMarkup(shown)
    ) {
      return (
        <div className="flex flex-col gap-2">
          <div className="si-tool-result-rich">
            <MarkdownBlockBody text={shown} formatting={formatting} compact />
          </div>
          {isLong && (
            <button type="button" className="si-mini-btn self-start" onClick={() => setShowFull(true)}>
              {t("sessions.showFullContent", { chars: text.length })}
            </button>
          )}
        </div>
      );
    }

    return (
      <div className="flex flex-col gap-2">
        <pre className="si-md-pre si-tool-pre">
          <code>
            {formatting.syntaxHighlight
              ? highlightCode(shown, isJson ? "json" : undefined)
              : shown}
          </code>
        </pre>
        {isLong && (
          <button type="button" className="si-mini-btn self-start" onClick={() => setShowFull(true)}>
            {t("sessions.showFullContent", { chars: text.length })}
          </button>
        )}
      </div>
    );
  }

  if (block.kind === "thinking") {
    return (
      <div className="si-thinking-body">
        <MarkdownBlockBody text={text} formatting={formatting} compact />
      </div>
    );
  }

  if (block.kind === "image") {
    return <div className="font-mono text-[12.5px] text-fg-muted">{text}</div>;
  }

  const isLong = text.length > LONG_PROMPT_TEXT_LIMIT && !showFull;
  const shown = isLong ? text.slice(0, LONG_PROMPT_TEXT_LIMIT) : text;

  return (
    <div className="flex flex-col gap-2">
      <MarkdownBlockBody text={shown} headings={block.headings} formatting={formatting} blockId={block.id} />
      {isLong && (
        <button type="button" className="si-mini-btn self-start" onClick={() => setShowFull(true)}>
          {t("sessions.showFullContent", { chars: text.length })}
        </button>
      )}
    </div>
  );
}

export function PromptInspector({
  turn,
  scrollContainerRef,
  collapsedBlocks,
  onToggleBlock,
  onJumpToAnchor,
  formatting = DEFAULT_SESSION_FORMATTING,
  highlightedBlockId = null,
}: PromptInspectorProps) {
  const { t, locale } = useI18n();
  const [metaOpen, setMetaOpen] = useState(false);
  const [rawOpen, setRawOpen] = useState(false);
  const [copiedRaw, setCopiedRaw] = useState(false);
  const [stickyScopes, setStickyScopes] = useState<StickyScopeRow[]>([]);
  const lastScopeSigRef = useRef("");

  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;

    const computeScopes = () => {
      const containerRect = container.getBoundingClientRect();
      const elements = container.querySelectorAll<HTMLElement>("[data-si-scope-kind]");
      const active: StickyScopeRow[] = [];
      for (const el of elements) {
        if (active.length >= MAX_STICKY_ROWS) break;
        const rect = el.getBoundingClientRect();
        if (rect.height < STICKY_ROW_H * 1.6) continue;
        const dockTop = containerRect.top + active.length * STICKY_ROW_H;
        // Dock once opening tag/header scrolls past the bottom of the parent sticky stack,
        // and unpin smoothly as the closing tag scrolls past this row.
        if (rect.top < dockTop - 1 && rect.bottom > dockTop + 2) {
          const kind = el.dataset.siScopeKind === "xml" ? "xml" : "block";
          const id = el.dataset.siScopeId ?? el.id;
          const label = el.dataset.siScopeLabel ?? "";
          if (id && label) {
            const pushUpPx = Math.min(0, Math.round(rect.bottom - (dockTop + STICKY_ROW_H)));
            active.push({
              id,
              kind,
              label,
              attrs: el.dataset.siScopeAttrs,
              role: el.dataset.siScopeRole,
              colorIdx: el.dataset.siScopeColor,
              hint: el.dataset.siScopeHint,
              leftPx: Math.max(0, Math.round(rect.left - containerRect.left)),
              widthPx: Math.max(80, Math.round(rect.width)),
              pushUpPx,
            });
          }
        }
      }
      const sig = active.map(s => `${s.id}:${s.leftPx}:${s.widthPx}:${s.pushUpPx}`).join("|");
      if (sig !== lastScopeSigRef.current) {
        lastScopeSigRef.current = sig;
        setStickyScopes(active);
      }
    };

    computeScopes();
    let raf = 0;
    const scheduleCompute = () => {
      if (raf) return;
      raf = window.requestAnimationFrame(() => {
        raf = 0;
        computeScopes();
      });
    };
    container.addEventListener("scroll", scheduleCompute, { passive: true });
    window.addEventListener("resize", scheduleCompute, { passive: true });
    return () => {
      container.removeEventListener("scroll", scheduleCompute);
      window.removeEventListener("resize", scheduleCompute);
      if (raf) window.cancelAnimationFrame(raf);
    };
  }, [scrollContainerRef, turn, collapsedBlocks, formatting]);

  const jumpToScope = (scopeId: string, rowIdx: number) => {
    const container = scrollContainerRef.current;
    if (!container) {
      onJumpToAnchor(scopeId);
      return;
    }
    let target: HTMLElement | null;
    try {
      target = container.querySelector<HTMLElement>(`#${CSS.escape(scopeId)}`);
    } catch {
      target = document.getElementById(scopeId);
    }
    if (target) {
      const containerTop = container.getBoundingClientRect().top;
      const targetTop = target.getBoundingClientRect().top;
      const offsetTop = Math.max(0, targetTop - containerTop + container.scrollTop - rowIdx * STICKY_ROW_H - 2);
      container.scrollTo({ top: offsetTop, behavior: "smooth" });
    } else {
      onJumpToAnchor(scopeId);
    }
  };

  const cachedTokens = turn.cacheCutoff.cachedTokens;
  const hitPct = turn.cacheCutoff.hitRate !== undefined ? Math.round(turn.cacheCutoff.hitRate * 100) : null;
  const diverged = turn.divergence.status === "diverged";
  const divergentIdx = diverged ? turn.divergence.firstDivergentBlockIndex : undefined;
  const cutoffIdx = turn.cacheCutoff.estimatedCutoffBlockIndex;
  const metaKeys = Object.keys(turn.requestMetadata);

  const handleCopyRaw = async () => {
    if (!turn.rawBodyJson) return;
    try {
      await navigator.clipboard.writeText(turn.rawBodyJson);
      setCopiedRaw(true);
      window.setTimeout(() => setCopiedRaw(false), 1800);
    } catch { /* clipboard unavailable */ }
  };

  return (
    <section className="si-col si-col-main" aria-label={t("sessions.promptTitle")}>
      {/* Compact Turn Header & Metrics Strip */}
      <div className="si-turn-header">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="font-mono text-[13px] font-semibold text-fg">#{turn.turnNumber}</span>
            <span className="si-pill si-pill--mono">{turn.wireModel ?? turn.model}</span>
            <span className="si-pill">{turn.provider}</span>
            <span className="si-pill si-pill--subtle">{formatWireName(turn.wireFormat)}</span>
            {turn.payloadSource === "inbound-fallback" && (
              <span className="si-pill si-pill--warn">{t("sessions.inboundFallbackBadge")}</span>
            )}
            {turn.cacheCutoff.automaticCacheControl && (
              <span className="si-pill si-pill--cache">
                {t("sessions.automaticCacheBadge", { ttl: turn.cacheCutoff.automaticCacheControl.ttl ?? "5m" })}
              </span>
            )}
            {turn.continuation?.incomplete && (
              <span className="si-pill si-pill--warn">{t("sessions.incompleteContext")}</span>
            )}
            {turn.continuation?.mode === "inferred-delta" && turn.continuation.parentTurnId && (
              <span className="si-pill si-pill--subtle">{t("sessions.inferredContext")}</span>
            )}
            {turn.continuation && !turn.continuation.incomplete && (
              <span
                className="si-pill si-pill--subtle"
                title={t("sessions.threadDeltaTooltip", {
                  inherited: turn.continuation.inheritedBlockCount,
                  added: turn.continuation.deltaBlockCount,
                })}
              >
                {t("sessions.threadDeltaBadge", { added: turn.continuation.deltaBlockCount })}
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-3 font-mono text-[12px] text-fg-muted tabular-nums">
            <span>
              {turn.usage?.inputTokens !== undefined
                ? t("sessions.inTokens", { tokens: formatTokens(turn.usage.inputTokens, locale) })
                : t("sessions.estTokens", { tokens: formatTokens(turn.totalEstimatedTokens, locale) })}
            </span>
            {cachedTokens > 0 && (
              <span className={cn("font-semibold", (hitPct ?? 0) >= 70 ? "text-success" : "text-warning")}>
                {formatTokens(cachedTokens, locale)} {t("sessions.cachedShort")}
                {hitPct !== null ? ` (${hitPct}%)` : ""}
              </span>
            )}
            {turn.usage?.cacheCreationInputTokens !== undefined && turn.usage.cacheCreationInputTokens > 0 && (
              <span className="text-fg-subtle">+{formatTokens(turn.usage.cacheCreationInputTokens, locale)} w</span>
            )}
            {turn.usage?.outputTokens !== undefined && (
              <span>{t("sessions.outTokens", { tokens: formatTokens(turn.usage.outputTokens, locale) })}</span>
            )}
            {turn.durationMs !== undefined && (
              <span className="text-fg-subtle">{t("sessions.durationSec", { value: (turn.durationMs / 1000).toFixed(1) })}</span>
            )}
          </div>
        </div>

        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-fg-subtle">
          <span>
            {turn.wireFormat === "anthropic"
              ? t("sessions.wireOrderAnthropic")
              : turn.wireFormat === "openai-responses"
                ? t("sessions.wireOrderResponses")
                : t("sessions.wireOrderGeneric")}
          </span>

          {/* Tiny unobtrusive metadata disclosure toggle */}
          <div className="flex items-center gap-2">
            <button
              type="button"
              className="si-meta-toggle"
              aria-expanded={metaOpen}
              onClick={() => setMetaOpen(o => !o)}
            >
              <IconChevron className={cn("size-3 transition-transform", metaOpen && "rotate-90")} />
              <span>{t("sessions.metadataToggle", { count: metaKeys.length })}</span>
            </button>
          </div>
        </div>

        {metaOpen && (
          <div className="si-meta-drawer">
            <div className="si-meta-grid">
              {turn.endpointPath && (
                <div><span className="si-meta-k">{t("sessions.metaEndpoint")}</span> <code className="si-meta-v">{turn.endpointPath}</code></div>
              )}
              {turn.status !== undefined && (
                <div><span className="si-meta-k">{t("sessions.metaStatus")}</span> <code className="si-meta-v">{turn.status}</code></div>
              )}
              {turn.firstOutputMs !== undefined && (
                <div><span className="si-meta-k">{t("logs.detail.ttft")}</span> <code className="si-meta-v">{turn.firstOutputMs}ms</code></div>
              )}
              {metaKeys.map(k => (
                <div key={k} className="truncate">
                  <span className="si-meta-k">{k}</span>{" "}
                  <code className="si-meta-v">
                    {typeof turn.requestMetadata[k] === "object"
                      ? JSON.stringify(turn.requestMetadata[k])
                      : String(turn.requestMetadata[k])}
                  </code>
                </div>
              ))}
            </div>
            {turn.rawBodyJson && (
              <div className="mt-2 flex flex-col gap-2 border-t border-line pt-2">
                <div className="flex items-center gap-2">
                  <button type="button" className="si-mini-btn" onClick={() => setRawOpen(o => !o)}>
                    {rawOpen ? t("sessions.hideRawJson") : t("sessions.showRawJson")}
                  </button>
                  <button type="button" className="si-mini-btn" onClick={() => { void handleCopyRaw(); }}>
                    {copiedRaw ? t("sessions.copied") : t("sessions.copyRawJson")}
                  </button>
                </div>
                {rawOpen && (
                  <pre className="si-md-pre max-h-80 overflow-auto">
                    <code>
                      {formatting.syntaxHighlight
                        ? highlightCode(turn.rawBodyJson, "json")
                        : turn.rawBodyJson}
                    </code>
                  </pre>
                )}
              </div>
            )}
          </div>
        )}

        {/* RED Prefix Divergence Banner */}
        {diverged && (
          <div className="si-divergence-banner" role="status">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="flex min-w-0 items-start gap-2">
                <IconAlert className="mt-0.5 size-4 shrink-0 text-danger" aria-hidden />
                <div className="min-w-0">
                  <div className="text-[12.5px] font-semibold text-danger">
                    {t("sessions.divergenceBannerTitle", {
                      parent: turn.divergence.parentTurnNumber ?? 0,
                      reason: t(divergenceReasonKey(turn.divergence.reason)),
                    })}
                  </div>
                  <div className="mt-0.5 text-[12px] text-fg-muted">
                    {turn.divergence.firstDivergentLabel && (
                      <span>
                        {t("sessions.divergenceAtBlock", {
                          label: turn.divergence.firstDivergentLabel,
                          index: (turn.divergence.firstDivergentBlockIndex ?? 0) + 1,
                        })}
                      </span>
                    )}
                    {turn.divergence.firstDivergentToolName && (
                      <span className="ml-1.5 font-mono text-danger">
                        ({turn.divergence.firstDivergentToolName})
                      </span>
                    )}
                    {turn.divergence.settingsChanged && turn.divergence.settingsDiff?.length ? (
                      <span className="ml-1.5">
                        · {t("sessions.divergenceSettingsFields", {
                          fields: turn.divergence.settingsDiff.map(d => d.field).join(", "),
                        })}
                      </span>
                    ) : null}
                  </div>
                </div>
              </div>

              {divergentIdx !== undefined && turn.blocks[divergentIdx] && (
                <button
                  type="button"
                  className="si-mini-btn si-mini-btn--danger shrink-0"
                  onClick={() => onJumpToAnchor(turn.blocks[divergentIdx]!.id)}
                >
                  {t("sessions.jumpToBreak")}
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Main Scrollable Prompt Document with VS Code-style Aligned Sticky Scroll */}
      <div className="si-prompt-viewport">
        {stickyScopes.length > 0 && (
          <nav className="si-sticky-stack" aria-label={t("sessions.stickyScopeLabel")}>
            {stickyScopes.map((scope, idx) => {
              const rootScope = stickyScopes[0]!;
              const ancestors = stickyScopes.slice(0, idx);
              const tagDisplay = scope.kind === "xml" && scope.attrs
                ? `<${scope.label.slice(1, -1)} ${scope.attrs}>`
                : scope.label;
              return (
                <div
                  key={scope.id}
                  className="si-sticky-slot"
                  style={{ height: `${STICKY_ROW_H}px` }}
                >
                  <div
                    className="si-sticky-line"
                    style={{
                      left: `${rootScope.leftPx}px`,
                      width: `${rootScope.widthPx}px`,
                      height: `${STICKY_ROW_H}px`,
                      transform: scope.pushUpPx < 0 ? `translateY(${scope.pushUpPx}px)` : undefined,
                    }}
                  >
                    {/* Pixel-aligned vertical border continuations for every ancestor scope */}
                    {ancestors.map(anc => (
                      <span
                        key={anc.id}
                        aria-hidden
                        className={cn(
                          "si-sticky-guide",
                          anc.kind === "block" && anc.role && `si-sticky-guide--block-${anc.role}`,
                          anc.kind === "xml" && anc.colorIdx !== undefined && `si-sticky-guide--xml si-xml-c${anc.colorIdx}`,
                        )}
                        style={{ left: `${Math.max(0, anc.leftPx - rootScope.leftPx)}px` }}
                      />
                    ))}

                    <button
                      type="button"
                      onClick={() => jumpToScope(scope.id, idx)}
                      className={cn(
                        "si-sticky-row-btn",
                        scope.kind === "block" && scope.role && `si-sticky-row-btn--block-${scope.role}`,
                        scope.kind === "xml" && "si-sticky-row-btn--xml",
                        scope.kind === "xml" && scope.colorIdx !== undefined && `si-xml-c${scope.colorIdx}`,
                      )}
                      style={{
                        left: `${Math.max(0, scope.leftPx - rootScope.leftPx)}px`,
                        width: `${scope.widthPx}px`,
                      }}
                      title={scope.hint ? `${tagDisplay} · ${scope.hint}` : tagDisplay}
                    >
                      {scope.kind === "block" && scope.role && (
                        <span className={cn("si-outline-dot", `si-outline-dot--${scope.role}`)} aria-hidden />
                      )}
                      <span className={scope.kind === "xml" ? "si-sticky-tag" : "si-sticky-block-label"}>
                        {scope.label}
                      </span>
                      {scope.kind === "xml" && scope.attrs && (
                        <span className="si-sticky-attrs">{scope.attrs}</span>
                      )}
                      {scope.hint && (!scope.attrs || !scope.attrs.includes(scope.hint)) && (
                        <span className="si-sticky-hint">· {scope.hint}</span>
                      )}
                    </button>
                  </div>
                </div>
              );
            })}
          </nav>
        )}

        <div ref={scrollContainerRef} className="si-col-scroll si-prompt-scroll">
          <div className="si-blocks-flow">
          {turn.blocks.map(block => {
            const isCollapsed = collapsedBlocks.has(block.id);
            const isDivergent = divergentIdx === block.index;
            const isCutoff = cutoffIdx === block.index;

            return (
              <div key={block.id} className="si-block-wrapper">
                <article
                  id={block.id}
                  data-si-anchor={block.id}
                  data-si-scope-kind="block"
                  data-si-scope-id={block.id}
                  data-si-scope-label={block.label}
                  data-si-scope-role={block.kind}
                  className={cn(
                    "si-block",
                    `si-block--${block.kind}`,
                    isDivergent && "si-block--diverged",
                    block.cacheControl && "si-block--cached-bp",
                    highlightedBlockId === block.id && "si-block--jump-flash",
                  )}
                >
                  <header className="si-block-head">
                    <button
                      type="button"
                      className="si-block-toggle"
                      aria-expanded={!isCollapsed}
                      onClick={() => onToggleBlock(block.id)}
                    >
                      <IconChevron className={cn("size-3.5 shrink-0 transition-transform", !isCollapsed && "rotate-90")} />
                      <span className="si-block-role">{block.label}</span>
                      {block.toolCallId && (
                        <code className="text-[11px] font-normal text-fg-subtle">{block.toolCallId.slice(0, 14)}</code>
                      )}
                    </button>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {turn.continuation && !block.inheritedFromThread && !block.volatileHeader && (
                        <span className="si-pill si-pill--cache si-pill--xs">
                          {t("sessions.deltaNewBadge")}
                        </span>
                      )}
                      {isDivergent && (
                        <span className="si-pill si-pill--danger si-pill--xs">
                          {t("sessions.prefixChangedBadge")}
                        </span>
                      )}
                      {block.cacheControl && (
                        <span className="si-pill si-pill--cache si-pill--xs">
                          {t("sessions.cacheBreakpointBadge", { ttl: block.cacheControl.ttl ?? "5m" })}
                        </span>
                      )}
                      <span className="font-mono text-[11px] text-fg-subtle tabular-nums">
                        ~{formatTokens(block.estimatedTokens, locale)}
                      </span>
                    </div>
                  </header>

                  {isDivergent && (turn.divergence.beforePreview || turn.divergence.afterPreview) && !isCollapsed && (
                    <div className="si-block-diff-note">
                      {turn.divergence.beforePreview && (
                        <div className="truncate">
                          <span className="font-semibold text-danger">− #{turn.divergence.parentTurnNumber}:</span>{" "}
                          <span className="font-mono text-fg-muted">{turn.divergence.beforePreview}</span>
                        </div>
                      )}
                      {turn.divergence.afterPreview && (
                        <div className="truncate">
                          <span className="font-semibold text-success">+ #{turn.turnNumber}:</span>{" "}
                          <span className="font-mono text-fg-muted">{turn.divergence.afterPreview}</span>
                        </div>
                      )}
                    </div>
                  )}

                  {!isCollapsed && (
                    <div className="si-block-body">
                      <BlockBody
                        block={block}
                        divergedToolName={isDivergent ? turn.divergence.firstDivergentToolName : undefined}
                        formatting={formatting}
                      />
                    </div>
                  )}
                </article>

                {/* Estimated Cache Cutoff Line right after the cutoff block */}
                {isCutoff && cachedTokens > 0 && (
                  <div id="si-cache-cutoff-marker" className="si-cutoff-line" role="note">
                    <span className="si-cutoff-rule" aria-hidden />
                    <span className="si-cutoff-label">
                      {t("sessions.cacheCutoffLabel", {
                        tokens: formatTokens(cachedTokens, locale),
                        pct: hitPct !== null ? `${hitPct}%` : "",
                      })}
                    </span>
                    <span className="si-cutoff-rule" aria-hidden />
                  </div>
                )}
              </div>
            );
          })}

          {/* Captured Model Response (Thinking, Assistant text, Tool calls) for this turn */}
          {turn.responseBlocks && turn.responseBlocks.length > 0 && (
            <>
              <div id="si-response-section" data-si-anchor="si-response-section" className="si-response-divider" role="separator">
                <span className="si-response-rule" aria-hidden />
                <span className="si-response-label">
                  {t("sessions.responseSectionLabel", { count: turn.responseBlocks.length })}
                </span>
                <span className="si-response-rule" aria-hidden />
              </div>

              {turn.responseBlocks.map(block => {
                const isCollapsed = collapsedBlocks.has(block.id);
                return (
                  <div key={block.id} className="si-block-wrapper">
                    <article
                      id={block.id}
                      data-si-anchor={block.id}
                      data-si-scope-kind="block"
                      data-si-scope-id={block.id}
                      data-si-scope-label={block.label}
                      data-si-scope-role={block.kind}
                      className={cn(
                        "si-block si-block--response",
                        `si-block--${block.kind}`,
                        highlightedBlockId === block.id && "si-block--jump-flash",
                      )}
                    >
                      <header className="si-block-head">
                        <button
                          type="button"
                          className="si-block-toggle"
                          aria-expanded={!isCollapsed}
                          onClick={() => onToggleBlock(block.id)}
                        >
                          <IconChevron className={cn("size-3.5 shrink-0 transition-transform", !isCollapsed && "rotate-90")} />
                          <span className="si-block-role">{block.label}</span>
                          {block.toolCallId && (
                            <code className="text-[11px] font-normal text-fg-subtle">{block.toolCallId.slice(0, 14)}</code>
                          )}
                        </button>

                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="si-pill si-pill--response si-pill--xs">
                            {t("sessions.responseOutputBadge")}
                          </span>
                          <span className="font-mono text-[11px] text-fg-subtle tabular-nums">
                            ~{formatTokens(block.estimatedTokens, locale)}
                          </span>
                        </div>
                      </header>

                      {!isCollapsed && (
                        <div className="si-block-body">
                          <BlockBody block={block} formatting={formatting} />
                        </div>
                      )}
                    </article>
                  </div>
                );
              })}
            </>
          )}
        </div>
        </div>
      </div>
    </section>
  );
}
