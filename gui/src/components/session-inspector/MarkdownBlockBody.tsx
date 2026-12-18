import { useMemo, useState, type ReactNode } from "react";
import { IconChevron } from "../../icons";
import { cn } from "@/lib/utils";
import type { PromptSectionHeading } from "./api";
import { DEFAULT_SESSION_FORMATTING, type SessionFormattingOptions } from "./formatting";
import {
  decodeXmlEntities,
  parseMarkdownSegments,
  xmlTagColorIndex,
  type MarkdownSegment,
} from "./markdown-parser";
import { highlightCode } from "./syntax-highlight";

export interface MarkdownBlockBodyProps {
  text: string;
  headings?: PromptSectionHeading[];
  formatting?: SessionFormattingOptions;
  compact?: boolean;
  blockId?: string;
}

function isSafeLinkUrl(url: string): boolean {
  return /^https?:\/\/[^\s<>]+$/i.test(url) || /^mailto:[^\s<>]+$/i.test(url);
}

/**
 * Render inline Markdown (code, links, bold, italic, strikethrough) and inline paired XML tags
 * cleanly as React nodes without dangerouslySetInnerHTML.
 */
function renderInline(text: string, options: SessionFormattingOptions, decodeEntities = false): ReactNode {
  const source = decodeEntities ? decodeXmlEntities(text) : text;
  if (!options.markdown && !options.xmlTags) return source;

  const out: ReactNode[] = [];
  let i = 0;
  let key = 0;
  let plain = "";

  const flushPlain = () => {
    if (plain) {
      out.push(plain);
      plain = "";
    }
  };

  while (i < source.length) {
    const ch = source[i]!;

    // Inline code: `...` or ``...``
    if (options.markdown && ch === "`") {
      const tickRun = /^`+/.exec(source.slice(i))![0];
      const closeIdx = source.indexOf(tickRun, i + tickRun.length);
      if (closeIdx !== -1 && !source.slice(i + tickRun.length, closeIdx).includes("\n")) {
        flushPlain();
        const codeText = source.slice(i + tickRun.length, closeIdx).trim();
        out.push(
          <code key={`c-${key++}`} className="si-inline-code">
            {codeText}
          </code>,
        );
        i = closeIdx + tickRun.length;
        continue;
      }
    }

    // Inline paired XML tag: <tag ...>...</tag>
    if (options.xmlTags && ch === "<") {
      const m = /^<([A-Za-z][A-Za-z0-9_.:-]*)(\s+[^<>]*?)?>([^<\n]+?)<\/\1>/.exec(source.slice(i));
      if (m && !(m[2] ?? "").trimEnd().endsWith("/")) {
        flushPlain();
        const tagName = m[1]!;
        const attrs = m[2] ?? "";
        const inner = decodeXmlEntities(m[3]!);
        const colorIdx = xmlTagColorIndex(tagName);
        out.push(
          <span key={`x-${key++}`} className={`si-xml-inline si-xml-c${colorIdx}`}>
            <code className="si-xml-delim">{`<${tagName}${attrs}>`}</code>
            <span className="si-xml-inline-val">
              {options.markdown ? renderInline(inner, { ...options, xmlTags: false }) : inner}
            </span>
            <code className="si-xml-delim">{`</${tagName}>`}</code>
          </span>,
        );
        i += m[0].length;
        continue;
      }
    }

    if (options.markdown) {
      // Markdown link: [label](url)
      if (ch === "[") {
        const m = /^\[([^\]\n]+)\]\(([^)\s]+)\)/.exec(source.slice(i));
        if (m && isSafeLinkUrl(m[2]!)) {
          flushPlain();
          out.push(
            <a
              key={`a-${key++}`}
              href={m[2]!}
              target="_blank"
              rel="noopener noreferrer"
              className="si-md-link"
            >
              {renderInline(m[1]!, options)}
            </a>,
          );
          i += m[0].length;
          continue;
        }
      }

      // Bold + Italic: ***text***
      if (source.startsWith("***", i)) {
        const m = /^\*\*\*([^*\n]+?)\*\*\*/.exec(source.slice(i));
        if (m) {
          flushPlain();
          out.push(
            <strong key={`bi-${key++}`}>
              <em>{renderInline(m[1]!, options)}</em>
            </strong>,
          );
          i += m[0].length;
          continue;
        }
      }

      // Bold: **text** or word-bounded __text__
      if (source.startsWith("**", i)) {
        const m = /^\*\*([^\n]+?)\*\*/.exec(source.slice(i));
        if (m && !m[1]!.startsWith(" ") && !m[1]!.endsWith(" ")) {
          flushPlain();
          out.push(<strong key={`b-${key++}`}>{renderInline(m[1]!, options)}</strong>);
          i += m[0].length;
          continue;
        }
      }
      if (source.startsWith("__", i) && (i === 0 || !/[A-Za-z0-9]/.test(source[i - 1]!))) {
        const m = /^__([^\n]+?)__(?![A-Za-z0-9])/.exec(source.slice(i));
        if (m && !m[1]!.startsWith(" ") && !m[1]!.endsWith(" ")) {
          flushPlain();
          out.push(<strong key={`bu-${key++}`}>{renderInline(m[1]!, options)}</strong>);
          i += m[0].length;
          continue;
        }
      }

      // Strikethrough: ~~text~~
      if (source.startsWith("~~", i)) {
        const m = /^~~([^~\n]+?)~~/.exec(source.slice(i));
        if (m) {
          flushPlain();
          out.push(<del key={`d-${key++}`} className="si-md-del">{renderInline(m[1]!, options)}</del>);
          i += m[0].length;
          continue;
        }
      }

      // Italic: *text* or word-bounded _text_
      if (ch === "*" && source[i + 1] !== "*" && source[i + 1] !== " ") {
        const m = /^\*([^*\n]+?)\*/.exec(source.slice(i));
        if (m && !m[1]!.endsWith(" ")) {
          flushPlain();
          out.push(<em key={`em-${key++}`}>{renderInline(m[1]!, options)}</em>);
          i += m[0].length;
          continue;
        }
      }
      if (ch === "_" && source[i + 1] !== "_" && source[i + 1] !== " " && (i === 0 || !/[A-Za-z0-9]/.test(source[i - 1]!))) {
        const m = /^_([^_\n]+?)_(?![A-Za-z0-9])/.exec(source.slice(i));
        if (m && !m[1]!.endsWith(" ")) {
          flushPlain();
          out.push(<em key={`emu-${key++}`}>{renderInline(m[1]!, options)}</em>);
          i += m[0].length;
          continue;
        }
      }
    }

    plain += ch;
    i++;
  }

  flushPlain();
  return out.length === 1 ? out[0] : out;
}

function XmlBlockView({
  tagName,
  attrs,
  innerText,
  innerOffset,
  innerLineOffsets,
  hint,
  colorIdx,
  anchorId,
  nodeId,
  headingByOffset,
  options,
  depth,
  blockId,
}: {
  tagName: string;
  attrs: string;
  innerText: string;
  innerOffset: number;
  innerLineOffsets?: number[];
  hint?: string;
  colorIdx: number;
  anchorId?: string;
  nodeId: string;
  headingByOffset: ReadonlyMap<number, string>;
  options: SessionFormattingOptions;
  depth: number;
  blockId?: string;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const childSegments = useMemo(
    () => parseMarkdownSegments(innerText, headingByOffset, options, innerOffset, depth + 1, innerLineOffsets, nodeId),
    [innerText, headingByOffset, options, innerOffset, depth, innerLineOffsets, nodeId],
  );
  const lineCount = useMemo(() => innerText.split("\n").length, [innerText]);
  const domId = anchorId ?? nodeId;
  const trimmedAttrs = attrs.trim();

  return (
    <div
      id={domId}
      data-si-anchor={domId}
      data-si-scope-kind={collapsed ? undefined : "xml"}
      data-si-scope-id={domId}
      data-si-scope-label={`<${tagName}>`}
      data-si-scope-attrs={trimmedAttrs || undefined}
      data-si-scope-color={String(colorIdx)}
      data-si-scope-hint={hint}
      className={cn("si-xml-block", `si-xml-c${colorIdx}`, collapsed && "si-xml-block--collapsed")}
    >
      <div className="si-xml-block-head">
        <button
          type="button"
          className="si-xml-toggle"
          aria-expanded={!collapsed}
          onClick={() => setCollapsed(c => !c)}
        >
          <IconChevron className={cn("size-3 shrink-0 transition-transform", !collapsed && "rotate-90")} aria-hidden />
          <code className="si-xml-tag-label">{`<${tagName}${attrs}>`}</code>
        </button>
        {collapsed && (
          <>
            {hint && <span className="si-xml-collapsed-hint">{hint}</span>}
            <span className="si-xml-collapsed-summary">… ({lineCount}) …</span>
            <code className="si-xml-tag-label">{`</${tagName}>`}</code>
          </>
        )}
      </div>

      {!collapsed && (
        <>
          <div className="si-xml-block-body">
            <SegmentList
              segments={childSegments}
              headingByOffset={headingByOffset}
              options={options}
              depth={depth + 1}
              blockId={blockId}
              inXml
            />
          </div>
          <div className="si-xml-block-foot">
            <code className="si-xml-tag-label">{`</${tagName}>`}</code>
          </div>
        </>
      )}
    </div>
  );
}

function ListItemContent({
  content,
  headingByOffset,
  options,
  depth,
  inXml,
}: {
  content: string;
  headingByOffset: ReadonlyMap<number, string>;
  options: SessionFormattingOptions;
  depth: number;
  inXml?: boolean;
}) {
  const hasBlockStructure = content.includes("\n");
  const nestedSegments = useMemo(
    () => (hasBlockStructure ? parseMarkdownSegments(content, headingByOffset, options, 0, depth + 1) : null),
    [content, hasBlockStructure, headingByOffset, options, depth],
  );

  if (!hasBlockStructure || !nestedSegments) {
    return <>{renderInline(content, options, inXml)}</>;
  }
  if (nestedSegments.length === 1 && nestedSegments[0]!.kind === "paragraph") {
    return <>{renderInline(nestedSegments[0]!.text, options, inXml)}</>;
  }
  return (
    <div className="si-md si-md--nested">
      <SegmentList
        segments={nestedSegments}
        headingByOffset={headingByOffset}
        options={options}
        depth={depth + 1}
        inXml={inXml}
      />
    </div>
  );
}

function BlockquoteView({
  innerText,
  headingByOffset,
  options,
  depth,
  inXml,
}: {
  innerText: string;
  headingByOffset: ReadonlyMap<number, string>;
  options: SessionFormattingOptions;
  depth: number;
  inXml?: boolean;
}) {
  const childSegments = useMemo(
    () => parseMarkdownSegments(innerText, headingByOffset, options, 0, depth + 1),
    [innerText, headingByOffset, options, depth],
  );
  return (
    <blockquote className="si-md-quote">
      <SegmentList
        segments={childSegments}
        headingByOffset={headingByOffset}
        options={options}
        depth={depth + 1}
        inXml={inXml}
      />
    </blockquote>
  );
}

/**
 * Content-derived keys for parsed segments: the kind and its identifying text, plus an occurrence
 * count for identical segments. The list is rebuilt from the text, so these stay stable without
 * relying on array positions.
 */
function keyedSegments(segments: readonly MarkdownSegment[]): Array<{ seg: MarkdownSegment; key: string }> {
  const seen = new Map<string, number>();
  return segments.map(seg => {
    const identity = "nodeId" in seg ? seg.nodeId
      : seg.kind === "code" || seg.kind === "paragraph" ? seg.text.slice(0, 80)
        : seg.kind === "blockquote" ? seg.innerText.slice(0, 80)
          : seg.kind === "table" ? seg.headers.join("|")
            : seg.kind === "list" ? `${seg.ordered}:${seg.start}:${seg.items.length}` : "";
    const base = `${seg.kind}:${identity}`;
    const occurrence = seen.get(base) ?? 0;
    seen.set(base, occurrence + 1);
    return { seg, key: `${base}#${occurrence}` };
  });
}

function SegmentList({
  segments,
  headingByOffset,
  options,
  depth,
  blockId,
  inXml,
}: {
  segments: readonly MarkdownSegment[];
  headingByOffset: ReadonlyMap<number, string>;
  options: SessionFormattingOptions;
  depth: number;
  blockId?: string;
  inXml?: boolean;
}) {
  return (
    <>
      {keyedSegments(segments).map(({ seg, key }) => {
        if (seg.kind === "heading") {
          const visualLevel = Math.min(3, seg.level);
          const Tag = seg.level === 1 ? "h4" : seg.level === 2 ? "h5" : "h6";
          const domId = seg.anchorId ?? seg.nodeId;
          return (
            <Tag
              key={key}
              id={domId}
              data-si-anchor={domId}
              className={`si-md-h si-md-h${visualLevel}`}
            >
              {renderInline(seg.text, options, inXml)}
            </Tag>
          );
        }
        if (seg.kind === "hr") {
          return <hr key={key} className="si-md-hr" />;
        }
        if (seg.kind === "xml-tag") {
          const domId = seg.anchorId ?? seg.nodeId;
          return (
            <div
              key={key}
              id={domId}
              data-si-anchor={domId}
              className={`si-md-xml-tag si-xml-c${seg.colorIdx}`}
            >
              <code>{seg.text}</code>
            </div>
          );
        }
        if (seg.kind === "xml-inline-pair") {
          const domId = seg.anchorId ?? seg.nodeId;
          return (
            <div
              key={key}
              id={domId}
              data-si-anchor={domId}
              className={`si-xml-pair-row si-xml-c${seg.colorIdx}`}
            >
              <code className="si-xml-delim">{`<${seg.tagName}${seg.attrs}>`}</code>
              <span className="si-xml-pair-content">
                {renderInline(seg.innerText, options, true)}
              </span>
              <code className="si-xml-delim">{`</${seg.tagName}>`}</code>
            </div>
          );
        }
        if (seg.kind === "xml-block") {
          return (
            <XmlBlockView
              key={key}
              tagName={seg.tagName}
              attrs={seg.attrs}
              innerText={seg.innerText}
              innerOffset={seg.innerOffset}
              innerLineOffsets={seg.innerLineOffsets}
              hint={seg.hint}
              colorIdx={seg.colorIdx}
              anchorId={seg.anchorId}
              nodeId={seg.nodeId}
              headingByOffset={headingByOffset}
              options={options}
              depth={depth}
              blockId={blockId}
            />
          );
        }
        if (seg.kind === "code") {
          return (
            <pre key={key} className="si-md-pre">
              {seg.lang && <span className="si-md-lang">{seg.lang}</span>}
              <code>
                {options.syntaxHighlight ? highlightCode(seg.text, seg.lang) : seg.text}
              </code>
            </pre>
          );
        }
        if (seg.kind === "blockquote") {
          return (
            <BlockquoteView
              key={key}
              innerText={seg.innerText}
              headingByOffset={headingByOffset}
              options={options}
              depth={depth}
              inXml={inXml}
            />
          );
        }
        if (seg.kind === "table") {
          return (
            <div key={key} className="si-md-table-wrap">
              <table className="si-md-table">
                <thead>
                  <tr>
                    {seg.headers.map((h, col) => (
                      <th key={col} style={{ textAlign: seg.alignments[col] ?? "left" }}>
                        {renderInline(h, options, inXml)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {seg.rows.map((row, r) => (
                    <tr key={r}>
                      {row.map((cell, col) => (
                        <td key={col} style={{ textAlign: seg.alignments[col] ?? "left" }}>
                          {renderInline(cell, options, inXml)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }
        if (seg.kind === "list") {
          const ListTag = seg.ordered ? "ol" : "ul";
          return (
            <ListTag
              key={key}
              start={seg.ordered && seg.start !== 1 ? seg.start : undefined}
              className={cn("si-md-list", seg.ordered && "si-md-list--ordered")}
            >
              {seg.items.map((item, j) => (
                <li key={j} className={item.checked !== undefined ? "si-md-task-item" : undefined}>
                  {item.checked !== undefined && (
                    <span
                      className={cn("si-md-checkbox", item.checked && "si-md-checkbox--checked")}
                      aria-hidden
                    >
                      {item.checked ? "✓" : ""}
                    </span>
                  )}
                  <ListItemContent
                    content={item.content}
                    headingByOffset={headingByOffset}
                    options={options}
                    depth={depth}
                    inXml={inXml}
                  />
                </li>
              ))}
            </ListTag>
          );
        }
        return (
          <p key={key} className="si-md-p">
            {renderInline(seg.text, options, inXml)}
          </p>
        );
      })}
    </>
  );
}

export function MarkdownBlockBody({
  text,
  headings,
  formatting = DEFAULT_SESSION_FORMATTING,
  compact = false,
  blockId,
}: MarkdownBlockBodyProps) {
  const headingByOffset = useMemo(() => {
    const map = new Map<number, string>();
    if (headings) {
      for (const h of headings) map.set(h.charOffset, h.id);
    }
    return map;
  }, [headings]);

  const segments = useMemo(
    () => (
      formatting.markdown || formatting.xmlTags
        ? parseMarkdownSegments(text, headingByOffset, formatting, 0, 0, undefined, blockId ?? "md")
        : []
    ),
    [text, headingByOffset, formatting, blockId],
  );

  if (!formatting.markdown && !formatting.xmlTags) {
    return (
      <pre className={cn("si-raw-text", compact && "si-raw-text--compact")}>
        {text}
      </pre>
    );
  }

  return (
    <div className={cn("si-md", compact && "si-md--compact")}>
      <SegmentList
        segments={segments}
        headingByOffset={headingByOffset}
        options={formatting}
        depth={0}
        blockId={blockId}
      />
    </div>
  );
}
