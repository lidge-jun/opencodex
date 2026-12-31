import { useMemo, useState } from "react";
import { useI18n } from "../../i18n/translation-context";
import { formatTokens } from "../../format-tokens";
import { IconChevron } from "../../icons";
import { cn } from "@/lib/class-names";
import type { CapturedTurn, PromptBlock } from "./api";
import { buildBlockOutlineTree, type OutlineTreeItem } from "./markdown-parser";

interface PromptOutlineProps {
  turn: CapturedTurn;
  activeAnchorId: string | null;
  onJumpToAnchor: (anchorId: string, parentBlockId?: string) => void;
}

function treeContainsAnchor(items: readonly OutlineTreeItem[], anchorId: string | null): boolean {
  if (!anchorId) return false;
  for (const item of items) {
    if (item.id === anchorId) return true;
    if (item.children.length > 0 && treeContainsAnchor(item.children, anchorId)) return true;
  }
  return false;
}

function buildBlockTreesMap(blocks: readonly PromptBlock[]): Map<string, OutlineTreeItem[]> {
  const result = new Map<string, OutlineTreeItem[]>();
  for (const block of blocks) {
    if (!block.text || block.kind === "tool-definitions" || block.kind === "image") continue;
    const headingByOffset = new Map<number, string>();
    if (block.headings) {
      for (const h of block.headings) headingByOffset.set(h.charOffset, h.id);
    }
    const tree = buildBlockOutlineTree(block.id, block.text, headingByOffset);
    if (tree.length > 0) result.set(block.id, tree);
  }
  return result;
}

function OutlineTreeBranch({
  items,
  blockId,
  activeAnchorId,
  collapsedNodes,
  onToggleNode,
  locale,
  onJumpToAnchor,
  parentColorIdx,
}: {
  items: readonly OutlineTreeItem[];
  blockId: string;
  activeAnchorId: string | null;
  collapsedNodes: ReadonlySet<string>;
  onToggleNode: (nodeId: string) => void;
  locale: string;
  onJumpToAnchor: (anchorId: string, parentBlockId?: string) => void;
  parentColorIdx?: number;
}) {
  return (
    <ul
      className={cn(
        "si-outline-tree",
        parentColorIdx !== undefined && `si-outline-tree--nested si-xml-c${parentColorIdx}`,
      )}
    >
      {items.map(item => {
        const hasChildren = item.children.length > 0;
        const isCollapsed = collapsedNodes.has(item.id);
        const isActive = activeAnchorId === item.id;
        const isXml = item.kind === "xml";

        return (
          <li key={item.id} className="si-outline-tree-item">
            <div
              className={cn(
                "si-outline-subrow",
                isXml && item.colorIdx !== undefined && `si-xml-c${item.colorIdx}`,
                isActive && "si-outline-subrow--active",
              )}
            >
              {hasChildren ? (
                <button
                  type="button"
                  className="si-outline-subchevron"
                  onClick={() => onToggleNode(item.id)}
                  aria-expanded={!isCollapsed}
                  aria-label={item.label}
                >
                  <IconChevron className={cn("size-2.5 transition-transform", !isCollapsed && "rotate-90")} />
                </button>
              ) : (
                <span className="si-outline-subspacer" aria-hidden />
              )}

              <button
                type="button"
                className="si-outline-sublink"
                onClick={() => onJumpToAnchor(item.id, blockId)}
                title={item.hint ? `${item.label} · ${item.hint}` : item.label}
              >
                <span className="si-outline-sublink-main">
                  {isXml ? (
                    <>
                      <span className="si-outline-xml-bar" aria-hidden />
                      <code className="si-outline-xml-tag">{item.label}</code>
                      {item.hint && <span className="si-outline-xml-hint">{item.hint}</span>}
                    </>
                  ) : (
                    <span className={cn("truncate", item.level === 1 && "font-medium")}>{item.label}</span>
                  )}
                </span>
                {item.estimatedTokens > 0 && (
                  <span className="si-outline-tok">{formatTokens(item.estimatedTokens, locale)}</span>
                )}
              </button>
            </div>

            {hasChildren && !isCollapsed && (
              <OutlineTreeBranch
                items={item.children}
                blockId={blockId}
                activeAnchorId={activeAnchorId}
                collapsedNodes={collapsedNodes}
                onToggleNode={onToggleNode}
                locale={locale}
                onJumpToAnchor={onJumpToAnchor}
                parentColorIdx={item.colorIdx}
              />
            )}
          </li>
        );
      })}
    </ul>
  );
}

export function PromptOutline({ turn, activeAnchorId, onJumpToAnchor }: PromptOutlineProps) {
  const { t, locale } = useI18n();
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => new Set());
  const [collapsedTreeNodes, setCollapsedTreeNodes] = useState<Set<string>>(() => new Set());

  const toggleGroup = (id: string) => {
    setCollapsedGroups(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleTreeNode = (id: string) => {
    setCollapsedTreeNodes(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const diverged = turn.divergence.status === "diverged";
  const divergentIdx = diverged ? turn.divergence.firstDivergentBlockIndex : undefined;
  const cutoffIdx = turn.cacheCutoff.estimatedCutoffBlockIndex;
  const cachedTokens = turn.cacheCutoff.cachedTokens;
  const responseBlocks = turn.responseBlocks ?? [];
  const maxBlockTokens = Math.max(
    1,
    ...turn.blocks.map(b => b.estimatedTokens),
    ...responseBlocks.map(b => b.estimatedTokens),
  );

  const blockTrees = useMemo(
    () => buildBlockTreesMap([...turn.blocks, ...(turn.responseBlocks ?? [])]),
    [turn.blocks, turn.responseBlocks],
  );

  return (
    <aside className="si-col si-col-outline" aria-label={t("sessions.outlineTitle")}>
      <div className="si-col-head">
        <span className="si-col-title">{t("sessions.outlineTitle")}</span>
        <span className="font-mono text-[11px] text-fg-subtle tabular-nums">
          ~{formatTokens(turn.totalEstimatedTokens, locale)}
        </span>
      </div>

      {/* Quick Jump Actions for Cache Break, Cutoff, and Model Response */}
      {(divergentIdx !== undefined || (cutoffIdx !== undefined && cachedTokens > 0) || responseBlocks.length > 0) && (
        <div className="si-outline-jumps">
          {divergentIdx !== undefined && turn.blocks[divergentIdx] && (
            <button
              type="button"
              className="si-mini-btn si-mini-btn--danger"
              onClick={() => onJumpToAnchor(turn.blocks[divergentIdx]!.id)}
            >
              {t("sessions.jumpToBreak")}
            </button>
          )}
          {cutoffIdx !== undefined && cachedTokens > 0 && turn.blocks[cutoffIdx] && (
            <button
              type="button"
              className="si-mini-btn si-mini-btn--cache"
              onClick={() => onJumpToAnchor("si-cache-cutoff-marker")}
            >
              {t("sessions.jumpToCutoff")}
            </button>
          )}
          {responseBlocks.length > 0 && (
            <button
              type="button"
              className="si-mini-btn si-mini-btn--response"
              onClick={() => onJumpToAnchor(responseBlocks[0]!.id)}
            >
              {t("sessions.jumpToResponse")}
            </button>
          )}
        </div>
      )}

      <nav className="si-col-scroll si-outline-scroll" aria-label={t("sessions.outlineTitle")}>
        <ul className="si-outline-list">
          {turn.blocks.map(block => {
            const treeItems = blockTrees.get(block.id) ?? [];
            const hasTree = treeItems.length > 0;
            const hasTools = block.kind === "tool-definitions" && (block.tools?.length ?? 0) > 0;
            const hasChildren = hasTree || hasTools;
            const defaultCollapsed = hasTools && (block.tools?.length ?? 0) > 8;
            const isGroupCollapsed = collapsedGroups.has(block.id) ? !defaultCollapsed : defaultCollapsed;
            const isDivergent = divergentIdx === block.index;
            const isCutoff = cutoffIdx === block.index;
            const isActive = activeAnchorId === block.id || treeContainsAnchor(treeItems, activeAnchorId);
            const widthPct = Math.min(100, Math.max(4, Math.round((block.estimatedTokens / maxBlockTokens) * 100)));

            return (
              <li key={block.id} className="si-outline-node">
                <div
                  className={cn(
                    "si-outline-row",
                    isActive && "si-outline-row--active",
                    isDivergent && "si-outline-row--diverged",
                  )}
                >
                  {hasChildren ? (
                    <button
                      type="button"
                      className="si-outline-chevron"
                      onClick={() => toggleGroup(block.id)}
                      aria-expanded={!isGroupCollapsed}
                      aria-label={block.label}
                    >
                      <IconChevron className={cn("size-3 transition-transform", !isGroupCollapsed && "rotate-90")} />
                    </button>
                  ) : (
                    <span className="si-outline-spacer" aria-hidden />
                  )}

                  <button
                    type="button"
                    className="si-outline-link"
                    onClick={() => onJumpToAnchor(block.id)}
                    title={block.preview}
                  >
                    <span className={cn("si-outline-dot", `si-outline-dot--${block.kind}`)} aria-hidden />
                    <span className="si-outline-label">{block.label}</span>

                    {isDivergent && (
                      <span className="si-outline-badge si-outline-badge--danger" title={t("sessions.prefixChangedBadge")}>
                        !
                      </span>
                    )}
                    {block.cacheControl && (
                      <span
                        className="si-outline-badge si-outline-badge--cache"
                        title={t("sessions.cacheBreakpointBadge", { ttl: block.cacheControl.ttl ?? "5m" })}
                      >
                        {block.cacheControl.ttl ?? "5m"}
                      </span>
                    )}
                    <span className="si-outline-tok">{formatTokens(block.estimatedTokens, locale)}</span>
                  </button>

                  <span
                    aria-hidden
                    className={cn(
                      "si-outline-bar",
                      isDivergent && "si-outline-bar--danger",
                      block.cacheControl && "si-outline-bar--cache",
                    )}
                    style={{ width: `${widthPct}%` }}
                  />
                </div>

                {/* Real Nested XML Tag & Markdown Heading Tree */}
                {hasTree && !isGroupCollapsed && (
                  <div className="si-outline-subwrap">
                    <OutlineTreeBranch
                      items={treeItems}
                      blockId={block.id}
                      activeAnchorId={activeAnchorId}
                      collapsedNodes={collapsedTreeNodes}
                      onToggleNode={toggleTreeNode}
                      locale={locale}
                      onJumpToAnchor={onJumpToAnchor}
                    />
                  </div>
                )}

                {/* Nested Tool Names */}
                {hasTools && !isGroupCollapsed && (
                  <ul className="si-outline-sublist">
                    {block.tools!.map((tool, ti) => (
                      <li key={`${tool.name}-${ti}`}>
                        <button
                          type="button"
                          className={cn(
                            "si-outline-sublink si-outline-lvl-2",
                            isDivergent && turn.divergence.firstDivergentToolName === tool.name && "text-danger font-semibold",
                          )}
                          onClick={() => onJumpToAnchor(block.id)}
                          title={tool.description ?? tool.name}
                        >
                          <span className="truncate font-mono text-[11.5px]">{tool.name}</span>
                          {tool.cacheControl && (
                            <span className="si-outline-badge si-outline-badge--cache">{tool.cacheControl.ttl ?? "5m"}</span>
                          )}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}

                {isCutoff && cachedTokens > 0 && (
                  <div className="si-outline-cutoff" title={t("sessions.cacheCutoffLabel", { tokens: formatTokens(cachedTokens, locale), pct: "" })}>
                    <span className="si-outline-cutoff-rule" />
                    <span className="si-outline-cutoff-text">~{formatTokens(cachedTokens, locale)}</span>
                    <span className="si-outline-cutoff-rule" />
                  </div>
                )}
              </li>
            );
          })}

          {responseBlocks.length > 0 && (
            <li className="si-outline-response-divider">
              <span className="si-outline-response-rule" />
              <span className="si-outline-response-text">{t("sessions.responseOutputBadge")}</span>
              <span className="si-outline-response-rule" />
            </li>
          )}

          {responseBlocks.map(block => {
            const treeItems = blockTrees.get(block.id) ?? [];
            const hasTree = treeItems.length > 0;
            const isGroupCollapsed = collapsedGroups.has(block.id);
            const isActive = activeAnchorId === block.id || treeContainsAnchor(treeItems, activeAnchorId);
            const widthPct = Math.min(100, Math.max(4, Math.round((block.estimatedTokens / maxBlockTokens) * 100)));

            return (
              <li key={block.id} className="si-outline-node">
                <div className={cn("si-outline-row", isActive && "si-outline-row--active")}>
                  {hasTree ? (
                    <button
                      type="button"
                      className="si-outline-chevron"
                      onClick={() => toggleGroup(block.id)}
                      aria-expanded={!isGroupCollapsed}
                      aria-label={block.label}
                    >
                      <IconChevron className={cn("size-3 transition-transform", !isGroupCollapsed && "rotate-90")} />
                    </button>
                  ) : (
                    <span className="si-outline-spacer" aria-hidden />
                  )}

                  <button
                    type="button"
                    className="si-outline-link"
                    onClick={() => onJumpToAnchor(block.id)}
                    title={block.preview}
                  >
                    <span className={cn("si-outline-dot", `si-outline-dot--${block.kind}`)} aria-hidden />
                    <span className="si-outline-label">{block.label}</span>
                    <span className="si-outline-tok">{formatTokens(block.estimatedTokens, locale)}</span>
                  </button>

                  <span aria-hidden className="si-outline-bar si-outline-bar--response" style={{ width: `${widthPct}%` }} />
                </div>

                {hasTree && !isGroupCollapsed && (
                  <div className="si-outline-subwrap">
                    <OutlineTreeBranch
                      items={treeItems}
                      blockId={block.id}
                      activeAnchorId={activeAnchorId}
                      collapsedNodes={collapsedTreeNodes}
                      onToggleNode={toggleTreeNode}
                      locale={locale}
                      onJumpToAnchor={onJumpToAnchor}
                    />
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </nav>
    </aside>
  );
}
