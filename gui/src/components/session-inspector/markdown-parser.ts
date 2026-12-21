import type { SessionFormattingOptions } from "./formatting";

export const XML_PALETTE_SIZE = 8;
export const MAX_PARSE_DEPTH = 10;

export type TableAlign = "left" | "center" | "right";

export interface ListItemNode {
  content: string;
  checked?: boolean;
}

export interface OutlineTreeItem {
  id: string;
  kind: "heading" | "xml";
  label: string;
  tagName?: string;
  hint?: string;
  level: 1 | 2 | 3;
  colorIdx?: number;
  estimatedTokens: number;
  children: OutlineTreeItem[];
}

export type MarkdownSegment =
  | { kind: "heading"; nodeId: string; level: 1 | 2 | 3 | 4 | 5 | 6; text: string; anchorId?: string }
  | { kind: "hr" }
  | { kind: "xml-tag"; nodeId: string; text: string; tagName: string; colorIdx: number; anchorId?: string }
  | { kind: "xml-inline-pair"; nodeId: string; tagName: string; attrs: string; innerText: string; colorIdx: number; anchorId?: string }
  | {
    kind: "xml-block";
    nodeId: string;
    tagName: string;
    attrs: string;
    innerText: string;
    innerOffset: number;
    innerLineOffsets?: number[];
    hint?: string;
    colorIdx: number;
    anchorId?: string;
  }
  | { kind: "code"; lang?: string; text: string }
  | { kind: "blockquote"; innerText: string }
  | { kind: "table"; headers: string[]; alignments: TableAlign[]; rows: string[][] }
  | { kind: "list"; ordered: boolean; start: number; items: ListItemNode[] }
  | { kind: "paragraph"; text: string };

/** Deterministic color bucket (0..7) so matching <tag> and </tag> always share one color. */
export function xmlTagColorIndex(tagName: string): number {
  const lower = tagName.toLowerCase();
  let hash = 2166136261;
  for (let i = 0; i < lower.length; i++) {
    hash ^= lower.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % XML_PALETTE_SIZE;
}

export function decodeXmlEntities(text: string): string {
  if (!text.includes("&")) return text;
  return text
    .replace(/&apos;|&#39;|&#x27;/gi, "'")
    .replace(/&quot;|&#34;|&#x22;/gi, '"')
    .replace(/&lt;|&#60;/gi, "<")
    .replace(/&gt;|&#62;/gi, ">")
    .replace(/&amp;|&#38;/gi, "&");
}

function splitLinesWithOffsets(
  text: string,
  baseOffset: number,
  explicitLineOffsets?: readonly number[],
): Array<{ text: string; offset: number; rawLen: number }> {
  const out: Array<{ text: string; offset: number; rawLen: number }> = [];
  let pos = 0;
  let lineIdx = 0;
  while (pos <= text.length) {
    const nl = text.indexOf("\n", pos);
    if (nl === -1) {
      out.push({
        text: text.slice(pos),
        offset: explicitLineOffsets?.[lineIdx] ?? (baseOffset + pos),
        rawLen: text.length - pos,
      });
      break;
    }
    const rawLine = text.slice(pos, nl);
    const clean = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    out.push({
      text: clean,
      offset: explicitLineOffsets?.[lineIdx] ?? (baseOffset + pos),
      rawLen: nl - pos + 1,
    });
    pos = nl + 1;
    lineIdx++;
    if (pos === text.length) break;
  }
  return out;
}

function peekInnerXmlHint(lines: readonly string[]): string | undefined {
  for (let i = 0; i < Math.min(lines.length, 3); i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    const m = /^<(?:name|id|title)>([^<\n]{1,64})<\/(?:name|id|title)>\s*$/i.exec(trimmed);
    if (m) return decodeXmlEntities(m[1]!.trim());
    break;
  }
  return undefined;
}

function extractAttrHint(attrs: string): string | undefined {
  if (!attrs) return undefined;
  const m = /\b(?:name|path|file|id|title)\s*=\s*(?:"([^"\n]{1,160})"|'([^'\n]{1,160})')/i.exec(attrs);
  const raw = (m?.[1] ?? m?.[2])?.trim();
  if (!raw) return undefined;
  // Shorten long file paths to last 2 segments for compact outline/sticky display
  const parts = raw.split(/[\\/]/).filter(Boolean);
  if (parts.length > 2) return parts.slice(-2).join("/");
  return raw;
}

function dedentCommon(lines: string[]): string {
  let minIndent = Infinity;
  for (const line of lines) {
    if (!line.trim()) continue;
    const indent = line.length - line.trimStart().length;
    if (indent < minIndent) minIndent = indent;
  }
  if (!Number.isFinite(minIndent) || minIndent <= 0) return lines.join("\n");
  return lines.map(line => (line.trim() ? line.slice(minIndent) : "")).join("\n");
}

function isFenceOpen(line: string): { char: "`" | "~"; count: number; lang?: string; indent: number } | null {
  const match = /^(\s*)(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return null;
  const fence = match[2]!;
  const rest = match[3]!.trim();
  if (fence[0] === "`" && rest.includes("`")) return null;
  return {
    char: fence[0] as "`" | "~",
    count: fence.length,
    lang: rest || undefined,
    indent: match[1]!.length,
  };
}

function isFenceClose(line: string, char: "`" | "~", minCount: number): boolean {
  const trimmed = line.trim();
  if (trimmed.length < minCount) return false;
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] !== char) return false;
  }
  return true;
}

function isHorizontalRule(trimmed: string): boolean {
  return /^(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/.test(trimmed);
}

function parseTableCells(line: string): string[] {
  let src = line.trim();
  if (src.startsWith("|")) src = src.slice(1);
  if (src.endsWith("|") && !src.endsWith("\\|")) src = src.slice(0, -1);
  const cells: string[] = [];
  let cur = "";
  let inCode = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (ch === "\\" && src[i + 1] === "|") {
      cur += "|";
      i++;
      continue;
    }
    if (ch === "`") {
      inCode = !inCode;
      cur += ch;
      continue;
    }
    if (ch === "|" && !inCode) {
      cells.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function parseTableSeparator(line: string): TableAlign[] | null {
  const trimmed = line.trim();
  if (!trimmed.includes("-") || !trimmed.includes("|")) return null;
  const cells = parseTableCells(trimmed);
  if (cells.length === 0) return null;
  const aligns: TableAlign[] = [];
  for (const cell of cells) {
    if (!/^:?-{3,}:?$/.test(cell)) return null;
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    aligns.push(left && right ? "center" : right ? "right" : "left");
  }
  return aligns;
}

interface XmlOpenInfo {
  tagName: string;
  attrs: string;
  afterOpen: string;
}

function matchStandaloneXmlOpen(trimmed: string): XmlOpenInfo | null {
  const m = /^<([A-Za-z][A-Za-z0-9_.:-]*)(\s+[^<>]*?)?>([\s\S]*)$/.exec(trimmed);
  if (!m) return null;
  const attrs = m[2] ?? "";
  if (attrs.trimEnd().endsWith("/")) return null;
  return { tagName: m[1]!, attrs, afterOpen: m[3] ?? "" };
}

function isTagBoundary(ch: string | undefined): boolean {
  return ch === undefined || ch === ">" || ch === "/" || ch === " " || ch === "\t";
}

function endsWithClosingTag(text: string, tagName: string): { matched: boolean; before: string } {
  const trimmed = text.trimEnd();
  if (!trimmed.endsWith(">")) return { matched: false, before: text };
  const closeIdx = trimmed.lastIndexOf("</");
  if (closeIdx === -1) return { matched: false, before: text };
  const inside = trimmed.slice(closeIdx + 2, -1).trim();
  if (inside !== tagName) return { matched: false, before: text };
  return { matched: true, before: trimmed.slice(0, closeIdx) };
}

function countTagEvents(line: string, tagName: string): { opens: number; closes: number } {
  let opens = 0;
  let closes = 0;
  const openPrefix = `<${tagName}`;
  const closePrefix = `</${tagName}`;
  let pos = 0;
  while (pos < line.length) {
    const idx = line.indexOf("<", pos);
    if (idx === -1) break;
    if (line.startsWith(closePrefix, idx) && isTagBoundary(line[idx + closePrefix.length])) {
      const gt = line.indexOf(">", idx + closePrefix.length);
      if (gt !== -1 && line.slice(idx + closePrefix.length, gt).trim() === "") {
        closes++;
        pos = gt + 1;
        continue;
      }
    } else if (line.startsWith(openPrefix, idx) && isTagBoundary(line[idx + openPrefix.length])) {
      const gt = line.indexOf(">", idx + openPrefix.length);
      if (gt !== -1) {
        const inner = line.slice(idx + openPrefix.length, gt);
        if (!inner.includes("<") && !inner.trimEnd().endsWith("/")) {
          opens++;
        }
        pos = gt + 1;
        continue;
      }
    }
    pos = idx + 1;
  }
  return { opens, closes };
}

function findMatchingClosingTag(
  lines: ReadonlyArray<{ text: string }>,
  startIdx: number,
  tagName: string,
): number {
  let depth = 1;
  let activeFence: { char: "`" | "~"; count: number } | null = null;

  for (let j = startIdx; j < lines.length; j++) {
    const line = lines[j]!.text;
    if (activeFence) {
      if (isFenceClose(line, activeFence.char, activeFence.count)) activeFence = null;
      continue;
    }
    const fence = isFenceOpen(line);
    if (fence) {
      activeFence = { char: fence.char, count: fence.count };
      continue;
    }
    const { opens, closes } = countTagEvents(line, tagName);
    depth += opens - closes;
    if (depth <= 0) {
      if (endsWithClosingTag(line, tagName).matched) return j;
      return -1;
    }
  }
  return -1;
}

function matchListStart(line: string): { indent: number; ordered: boolean; start: number; text: string; checked?: boolean } | null {
  const ul = /^(\s*)[-*+]\s+(.*)$/.exec(line);
  if (ul) {
    const body = ul[2]!;
    const task = /^\[([ xX])\]\s+(.*)$/.exec(body);
    if (task) {
      return {
        indent: ul[1]!.length,
        ordered: false,
        start: 1,
        text: task[2]!,
        checked: task[1]!.toLowerCase() === "x",
      };
    }
    return { indent: ul[1]!.length, ordered: false, start: 1, text: body };
  }
  const ol = /^(\s*)(\d+)[.)]\s+(.*)$/.exec(line);
  if (ol) {
    return {
      indent: ol[1]!.length,
      ordered: true,
      start: Number.parseInt(ol[2]!, 10) || 1,
      text: ol[3]!,
    };
  }
  return null;
}

export function parseMarkdownSegments(
  text: string,
  headingByOffset: ReadonlyMap<number, string>,
  options: SessionFormattingOptions,
  baseOffset = 0,
  depth = 0,
  explicitLineOffsets?: readonly number[],
  idPrefix = "md",
): MarkdownSegment[] {
  const lines = splitLinesWithOffsets(text, baseOffset, explicitLineOffsets);
  const segments: MarkdownSegment[] = [];
  let i = 0;
  let seq = 0;
  const nextId = () => `${idPrefix}-${seq++}`;

  while (i < lines.length) {
    const entry = lines[i]!;
    const line = entry.text;
    const trimmed = line.trim();

    if (trimmed === "") {
      i++;
      continue;
    }

    // 1. Fenced code blocks
    if (options.markdown) {
      const fence = isFenceOpen(line);
      if (fence) {
        const codeLines: string[] = [];
        i++;
        while (i < lines.length && !isFenceClose(lines[i]!.text, fence.char, fence.count)) {
          const rawCodeLine = lines[i]!.text;
          codeLines.push(
            fence.indent > 0 && rawCodeLine.startsWith(" ".repeat(fence.indent))
              ? rawCodeLine.slice(fence.indent)
              : rawCodeLine,
          );
          i++;
        }
        if (i < lines.length) i++;
        segments.push({ kind: "code", lang: fence.lang, text: codeLines.join("\n") });
        continue;
      }
    }

    // 2. Paired XML tags
    if (options.xmlTags && depth < MAX_PARSE_DEPTH) {
      const xmlOpen = matchStandaloneXmlOpen(trimmed);
      if (xmlOpen) {
        const sameLineClose = endsWithClosingTag(xmlOpen.afterOpen, xmlOpen.tagName);
        if (sameLineClose.matched) {
          const inner = sameLineClose.before;
          if (countTagEvents(inner, xmlOpen.tagName).opens === 0) {
            segments.push({
              kind: "xml-inline-pair",
              nodeId: nextId(),
              tagName: xmlOpen.tagName,
              attrs: xmlOpen.attrs,
              innerText: inner,
              colorIdx: xmlTagColorIndex(xmlOpen.tagName),
              anchorId: headingByOffset.get(entry.offset),
            });
            i++;
            continue;
          }
        }
        if (xmlOpen.afterOpen === "" || !sameLineClose.matched) {
          const closeIdx = findMatchingClosingTag(lines, i + 1, xmlOpen.tagName);
          if (closeIdx > i) {
            const innerLines: string[] = [];
            const innerLineOffsets: number[] = [];
            if (xmlOpen.afterOpen.trim()) {
              innerLines.push(xmlOpen.afterOpen);
              innerLineOffsets.push(entry.offset);
            }
            for (let k = i + 1; k < closeIdx; k++) {
              innerLines.push(lines[k]!.text);
              innerLineOffsets.push(lines[k]!.offset);
            }
            const closeLineBeforeTag = endsWithClosingTag(lines[closeIdx]!.text, xmlOpen.tagName).before;
            if (closeLineBeforeTag.trim()) {
              innerLines.push(closeLineBeforeTag);
              innerLineOffsets.push(lines[closeIdx]!.offset);
            }
            const innerOffset = innerLineOffsets[0] ?? entry.offset;
            const hint = peekInnerXmlHint(innerLines) ?? extractAttrHint(xmlOpen.attrs);
            segments.push({
              kind: "xml-block",
              nodeId: nextId(),
              tagName: xmlOpen.tagName,
              attrs: xmlOpen.attrs,
              innerText: dedentCommon(innerLines),
              innerOffset,
              innerLineOffsets,
              ...(hint ? { hint } : {}),
              colorIdx: xmlTagColorIndex(xmlOpen.tagName),
              anchorId: headingByOffset.get(entry.offset),
            });
            i = closeIdx + 1;
            continue;
          }
        }
      }
    }

    // 3. Outline-anchored standalone XML tag fallback
    if (headingByOffset.has(entry.offset) && /^<([A-Za-z][A-Za-z0-9_.:-]*)[^>]*>$/.test(trimmed)) {
      const m = /^<([A-Za-z][A-Za-z0-9_.:-]*)/.exec(trimmed);
      const tagName = m ? m[1]! : "tag";
      segments.push({
        kind: "xml-tag",
        nodeId: nextId(),
        text: trimmed,
        tagName,
        colorIdx: xmlTagColorIndex(tagName),
        anchorId: headingByOffset.get(entry.offset),
      });
      i++;
      continue;
    }

    if (options.markdown) {
      // 4. ATX Headings (# through ######)
      const mdHeading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(trimmed);
      if (mdHeading) {
        const level = mdHeading[1]!.length as 1 | 2 | 3 | 4 | 5 | 6;
        segments.push({
          kind: "heading",
          nodeId: nextId(),
          level,
          text: mdHeading[2]!.trim(),
          anchorId: headingByOffset.get(entry.offset),
        });
        i++;
        continue;
      }

      // 5. Horizontal Rule
      if (isHorizontalRule(trimmed)) {
        segments.push({ kind: "hr" });
        i++;
        continue;
      }

      // 6. Blockquote (> ...)
      if (trimmed.startsWith(">")) {
        const quoteLines: string[] = [];
        while (i < lines.length && lines[i]!.text.trim().startsWith(">")) {
          quoteLines.push(lines[i]!.text.replace(/^\s*>\s?/, ""));
          i++;
        }
        segments.push({ kind: "blockquote", innerText: quoteLines.join("\n") });
        continue;
      }

      // 7. GFM Table
      if (trimmed.includes("|") && i + 1 < lines.length) {
        const aligns = parseTableSeparator(lines[i + 1]!.text);
        if (aligns) {
          const headers = parseTableCells(line);
          if (headers.length > 0 && aligns.length > 0) {
            const colCount = Math.max(headers.length, aligns.length);
            while (headers.length < colCount) headers.push("");
            while (aligns.length < colCount) aligns.push("left");
            i += 2;
            const rows: string[][] = [];
            while (i < lines.length) {
              const rowTrim = lines[i]!.text.trim();
              if (!rowTrim || !rowTrim.includes("|") || isFenceOpen(lines[i]!.text) || /^#{1,6}\s+/.test(rowTrim)) {
                break;
              }
              const rowCells = parseTableCells(lines[i]!.text);
              while (rowCells.length < colCount) rowCells.push("");
              rows.push(rowCells.slice(0, colCount));
              i++;
            }
            segments.push({ kind: "table", headers: headers.slice(0, colCount), alignments: aligns.slice(0, colCount), rows });
            continue;
          }
        }
      }

      // 8. Lists (unordered, ordered, task, nested sub-content & continuation code blocks)
      const firstList = matchListStart(line);
      if (firstList) {
        const baseIndent = firstList.indent;
        const ordered = firstList.ordered;
        const start = firstList.start;
        const items: ListItemNode[] = [];

        while (i < lines.length) {
          const curLine = lines[i]!.text;
          const m = matchListStart(curLine);
          if (!m || m.indent !== baseIndent || m.ordered !== ordered) break;

          const itemLines: string[] = [m.text];
          const checked = m.checked;
          i++;

          let inItemFence: { char: "`" | "~"; count: number } | null = null;
          while (i < lines.length) {
            const nextRaw = lines[i]!.text;
            const nextTrim = nextRaw.trim();
            if (inItemFence) {
              itemLines.push(nextRaw.slice(Math.min(baseIndent + 2, nextRaw.length - nextRaw.trimStart().length)));
              if (isFenceClose(nextRaw, inItemFence.char, inItemFence.count)) inItemFence = null;
              i++;
              continue;
            }
            if (nextTrim === "") {
              const peek = lines[i + 1]?.text;
              if (peek && peek.trim() !== "" && peek.length - peek.trimStart().length > baseIndent) {
                itemLines.push("");
                i++;
                continue;
              }
              break;
            }
            const nextIndent = nextRaw.length - nextRaw.trimStart().length;
            if (nextIndent > baseIndent) {
              const stripped = nextRaw.slice(Math.min(baseIndent + 2, nextIndent));
              const f = isFenceOpen(stripped);
              if (f) inItemFence = { char: f.char, count: f.count };
              itemLines.push(stripped);
              i++;
              continue;
            }
            break;
          }
          items.push({ content: itemLines.join("\n"), ...(checked !== undefined ? { checked } : {}) });
        }

        segments.push({ kind: "list", ordered, start, items });
        continue;
      }
    }

    // 9. Paragraph
    const paraLines: string[] = [];
    while (i < lines.length) {
      const curEntry = lines[i]!;
      const cur = curEntry.text;
      const curTrim = cur.trim();
      if (curTrim === "") break;
      if (paraLines.length > 0) {
        if (options.markdown) {
          if (
            isFenceOpen(cur)
            || /^#{1,6}\s+/.test(curTrim)
            || curTrim.startsWith(">")
            || isHorizontalRule(curTrim)
            || matchListStart(cur) !== null
            || (curTrim.includes("|") && i + 1 < lines.length && parseTableSeparator(lines[i + 1]!.text) !== null)
          ) {
            break;
          }
        }
        if (options.xmlTags && depth < MAX_PARSE_DEPTH) {
          const nextXml = matchStandaloneXmlOpen(curTrim);
          if (nextXml) {
            if (
              endsWithClosingTag(nextXml.afterOpen, nextXml.tagName).matched
              || findMatchingClosingTag(lines, i + 1, nextXml.tagName) > i
            ) {
              break;
            }
          }
        }
        if (headingByOffset.has(curEntry.offset) && /^<[^>]+>$/.test(curTrim)) {
          break;
        }
      }
      paraLines.push(cur);
      i++;
    }
    if (paraLines.length > 0) {
      segments.push({ kind: "paragraph", text: paraLines.join("\n") });
    }
  }

  return segments;
}

const OUTLINE_DEFAULT_OPTIONS: SessionFormattingOptions = {
  markdown: true,
  syntaxHighlight: false,
  xmlTags: true,
};

function estimateBlockTokens(text: string): number {
  return text ? Math.max(1, Math.ceil(text.length / 4)) : 0;
}

/**
 * Build a nested outline tree (XML tag hierarchy + Markdown headings) from a prompt block's text
 * using the exact same deterministic node IDs rendered by MarkdownBlockBody, so every outline item
 * displays true nesting and jumps accurately to its DOM node in the center pane.
 */
export function buildBlockOutlineTree(
  blockId: string,
  text: string,
  headingByOffset: ReadonlyMap<number, string> = new Map(),
  options: SessionFormattingOptions = OUTLINE_DEFAULT_OPTIONS,
): OutlineTreeItem[] {
  if (!text) return [];
  const walk = (
    src: string,
    baseOffset: number,
    depth: number,
    lineOffsets: readonly number[] | undefined,
    prefix: string,
  ): OutlineTreeItem[] => {
    const segments = parseMarkdownSegments(src, headingByOffset, options, baseOffset, depth, lineOffsets, prefix);
    const items: OutlineTreeItem[] = [];
    for (const seg of segments) {
      if (seg.kind === "xml-block") {
        const id = seg.anchorId ?? seg.nodeId;
        const children = depth < MAX_PARSE_DEPTH - 1
          ? walk(seg.innerText, seg.innerOffset, depth + 1, seg.innerLineOffsets, seg.nodeId)
          : [];
        items.push({
          id,
          kind: "xml",
          label: `<${seg.tagName}>`,
          tagName: seg.tagName,
          ...(seg.hint ? { hint: seg.hint } : {}),
          level: Math.min(3, depth + 1) as 1 | 2 | 3,
          colorIdx: seg.colorIdx,
          estimatedTokens: estimateBlockTokens(seg.innerText),
          children,
        });
      } else if (seg.kind === "heading" && seg.level <= 3) {
        const id = seg.anchorId ?? seg.nodeId;
        items.push({
          id,
          kind: "heading",
          label: seg.text.slice(0, 96),
          level: seg.level as 1 | 2 | 3,
          estimatedTokens: 0,
          children: [],
        });
      } else if (seg.kind === "xml-tag") {
        const id = seg.anchorId ?? seg.nodeId;
        items.push({
          id,
          kind: "xml",
          label: seg.text,
          tagName: seg.tagName,
          level: Math.min(3, depth + 1) as 1 | 2 | 3,
          colorIdx: seg.colorIdx,
          estimatedTokens: 0,
          children: [],
        });
      }
    }
    return items;
  };

  return walk(text, 0, 0, undefined, blockId);
}
