"use strict";

/**
 * True when the entire meaningful value is a placeholder-only token.
 * Supports harmless Markdown emphasis/code markers and trailing punctuation.
 * Sentences that merely contain a placeholder phrase are not matches.
 */
const PLACEHOLDER_ONLY_RE =
  /^[\s_*~`]*(?:no\s+response|n\/?a|not\s+applicable|not\s+available|none|todo|tbd)[\s_*~`]*[.!?]*$/i;

/**
 * If `text` is exactly one enclosing fenced code block (``` or ~~~), return the
 * inner body; otherwise null. Real multi-statement fences are left alone by
 * the placeholder matcher after unwrap.
 */
function unwrapSingleEnclosingFence(text) {
  const trimmed = text.trim();
  const match = trimmed.match(/^(```|~~~)[^\n]*\r?\n([\s\S]*?)\r?\n\1[ \t]*$/);
  if (!match) return null;
  return match[2];
}

/**
 * Shared strip/trim/unwrap used by placeholder and unusable-stand-in matchers.
 * Returns null when the value is absent after normalisation.
 */
function normalizeRawSectionValue(raw) {
  if (typeof raw !== "string") return null;
  let value = raw.replace(/<!--[\s\S]*?(?:-->|$)/g, "").trim();
  if (!value) return null;

  // A lone fenced block whose entire body is a stand-in is still a stand-in
  // (e.g. ```text\nN/A\n```), not a real example.
  const unwrapped = unwrapSingleEnclosingFence(value);
  if (unwrapped !== null) {
    value = unwrapped.trim();
    if (!value) return null;
  }

  return value;
}

function isPlaceholderOnlyValue(raw) {
  const value = normalizeRawSectionValue(raw);
  if (value === null) return false;
  return PLACEHOLDER_ONLY_RE.test(value);
}

// Preserve captions and reproduction text when stripping embedded media.
function stripMediaTokens(text) {
  if (typeof text !== "string") return "";
  // Fenced and indented code render literally in GitHub Markdown. Protect
  // them first so neither media stripper can remove example syntax. The
  // protector deliberately leaves indented children of an unindented HTML
  // media block visible: those lines are HTML children, not Markdown code.
  const protectedText = protectIndentedCodeLines(text);
  const markdownStripped = stripMarkdownImages(stripHtmlMedia(protectedText.text));
  const referenceStripped = stripReferenceImages(markdownStripped);
  return restoreIndentedCodeLines(referenceStripped, protectedText);
}

/**
 * Replace fenced code and indented code outside HTML media blocks with opaque
 * tokens. Restoration is token-based rather than line-position-based because
 * stripping a multiline media block may collapse or remove lines.
 */
function protectIndentedCodeLines(text) {
  const lines = [];
  let markerPrefix = "\u0000OCX_ISSUE_CODE_";
  while (text.includes(markerPrefix)) markerPrefix += "_";
  let mediaDepth = 0;
  let pendingMediaTag = null;
  let fence = null;

  const mask = (line) => {
    const index = lines.push(line) - 1;
    return `${markerPrefix}${index}\u0000`;
  };

  const masked = text.split("\n").map((line) => {
    if (fence) {
      const closing = new RegExp(`^ {0,3}${fence.char}{${fence.length},}[ \\t]*$`);
      if (closing.test(line)) fence = null;
      return mask(line);
    }

    const fenceStart = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (fenceStart) {
      fence = { char: fenceStart[1][0], length: fenceStart[1].length };
      return mask(line);
    }

    // Four-space/tab lines inside an active unindented HTML media block are
    // child markup or fallback text. Treating them as code would keep an
    // otherwise media-only <picture>/<video> block alive.
    if (mediaDepth === 0 && pendingMediaTag === null && /^(?: {4,}|\t)/.test(line)) {
      return mask(line);
    }

    const mediaScan = htmlMediaDepthDelta(line, pendingMediaTag);
    mediaDepth = Math.max(0, mediaDepth + mediaScan.delta);
    pendingMediaTag = mediaScan.pendingTag;
    return line;
  });
  return { text: masked.join("\n"), lines, markerPrefix };
}

/**
 * Count opening/closing block-media tags while carrying an unfinished opening
 * tag across lines until `>`. Self-closing tags do not create a block. This
 * scanner only decides whether indentation belongs to HTML; stripHtmlMedia
 * remains the authority for removing media.
 */
function htmlMediaDepthDelta(line, pendingTag = null) {
  let delta = 0;
  let cursor = 0;

  const completeTag = (tag) => {
    if (/^<\s*\//.test(tag)) delta -= 1;
    else if (!/\/\s*>$/.test(tag)) delta += 1;
  };

  if (pendingTag !== null) {
    const end = line.indexOf(">");
    if (end === -1) return { delta, pendingTag: `${pendingTag}\n${line}` };
    completeTag(`${pendingTag}\n${line.slice(0, end + 1)}`);
    pendingTag = null;
    cursor = end + 1;
  }

  const opening = /<(\/)?(picture|video|audio)\b/gi;
  opening.lastIndex = cursor;
  for (let match = opening.exec(line); match !== null; match = opening.exec(line)) {
    const end = line.indexOf(">", opening.lastIndex);
    if (end === -1) {
      pendingTag = line.slice(match.index);
      break;
    }
    completeTag(line.slice(match.index, end + 1));
    opening.lastIndex = end + 1;
  }
  return { delta, pendingTag };
}

/** Restore protected code from ordered tokens, independent of line count. */
function restoreIndentedCodeLines(text, protection) {
  const escapedPrefix = protection.markerPrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const token = new RegExp(`${escapedPrefix}(\\d+)\\u0000`, "g");
  return text.replace(token, (_match, rawIndex) => protection.lines[Number(rawIndex)] ?? "");
}

// Keep fallback prose inside media elements.
function stripHtmlMedia(text) {
  if (typeof text !== "string") return "";
  let s = text
    .replace(/<img\b[^>]*>/gi, " ")
    .replace(/<!--[\s\S]*?(?:-->|$)/g, " ");

  // Whole media blocks: replace only when the inner content is not
  // substantive text (no word characters outside tags).
  s = s.replace(
    /<(picture|video|audio)\b[^>]*>([\s\S]*?)<\/\1>/gi,
    (match, tag, inner) => {
      const innerStripped = inner
        .replace(/<[^>]+>/g, " ")
        .replace(/[\s_*~`]+/g, " ")
        .trim();
      // Only GitHub's exact generated "No response" value is empty here.
      // Whole-field stand-ins such as TBD/N/A/None are valid media captions.
      return innerStripped.length === 0 || isGitHubNoResponseMediaPlaceholder(inner) ? " " : match;
    },
  );
  return s;
}

function isGitHubNoResponseMediaPlaceholder(inner) {
  const text = inner.replace(/<[^>]+>/g, " ");
  return /^[\s_*~`]*No response[\s_*~`]*$/.test(text);
}

// Balanced scanning handles nested brackets and parentheses in image destinations.
function stripMarkdownImages(text) {
  if (typeof text !== "string") return "";
  const out = [];
  let i = 0;
  while (i < text.length) {
    // A backslash-escaped or code-fenced `![` is not an image token. We only
    // guard the common `\!` escape here; fenced blocks are handled by the
    // section extractor upstream, which does not include them in sections.
    if (text[i] === "!" && text[i + 1] === "[") {
      const end = scanMarkdownImage(text, i);
      if (end !== -1) {
        out.push(" ");
        i = end;
        continue;
      }
    }
    out.push(text[i]);
    i += 1;
  }
  return out.join("");
}

/**
 * Strip reference-style Markdown images: inline references `![alt][ref]`
 * and the reference definitions `[ref]: https://...` they point at. These
 * are valid image syntax that a media-only section may use to embed a
 * screenshot.
 */
function stripReferenceImages(text) {
  if (typeof text !== "string") return "";
  // Inline reference: ![alt][ref] or ![alt][] (implicit). Alt may contain
  // balanced brackets, so a balanced scan is used for the label part.
  let s = stripInlineReferences(text);
  // Reference definitions: [ref]: url "title" — only when the reference is
  // actually used by an image in the same text. A definition alone (or one
  // used by a text link) is not media and must stay.
  const refs = new Set();
  for (const ref of collectInlineReferenceLabels(text)) {
    refs.add(ref.toLowerCase());
  }
  if (refs.size > 0) {
    s = s.replace(
      /^\s*\[([^\]]+)\]:\s*\S+(?:\s+["'(][^"')]*["')])?\s*$/gm,
      (line, ref) => (refs.has(ref.toLowerCase()) ? " " : line),
    );
  }
  return s;
}

/**
 * Strip inline reference-style image tokens `![alt][ref]` / `![alt][]`
 * using a balanced scan for the alt text (which may contain nested brackets).
 */
function stripInlineReferences(text) {
  const out = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] === "!" && text[i + 1] === "[") {
      const end = scanReferenceImage(text, i);
      if (end !== -1) {
        out.push(" ");
        i = end;
        continue;
      }
    }
    out.push(text[i]);
    i += 1;
  }
  return out.join("");
}

/**
 * Scan an inline reference-style image `![alt][ref]` or `![alt][]` starting
 * at `start`. Returns the index just past the closing `]` on success, or -1.
 */
function scanReferenceImage(text, start) {
  const altEnd = scanBalancedBrackets(text, start + 2);
  if (altEnd === -1 || text[altEnd] !== "]") return -1;
  if (text[altEnd + 1] !== "[") return -1;
  const refEnd = scanBalancedBrackets(text, altEnd + 2);
  if (refEnd === -1 || text[refEnd] !== "]") return -1;
  return refEnd + 1;
}

/**
 * Scan balanced bracket content starting at `start` (inside the opening `[`).
 * Returns the index of the matching closing `]`, or -1 when unbalanced.
 */
function scanBalancedBrackets(text, start) {
  let depth = 0;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "[") {
      depth += 1;
    } else if (ch === "]") {
      if (depth === 0) return i;
      depth -= 1;
    }
  }
  return -1;
}

/**
 * Collect the reference labels used by inline reference-style images. For an
 * explicit `![alt][ref]` the label is `ref`; for an implicit `![alt][]` the
 * label is the alt text.
 */
function collectInlineReferenceLabels(text) {
  const labels = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] === "!" && text[i + 1] === "[") {
      const altStart = i + 2;
      const altEnd = scanBalancedBrackets(text, altStart);
      if (altEnd !== -1 && text[altEnd] === "]") {
        const alt = text.slice(altStart, altEnd);
        if (text[altEnd + 1] === "[") {
          const refStart = altEnd + 2;
          const refEnd = scanBalancedBrackets(text, refStart);
          if (refEnd !== -1 && text[refEnd] === "]") {
            const ref = text.slice(refStart, refEnd);
            labels.push(ref ? ref : alt);
            i = refEnd + 1;
            continue;
          }
        }
      }
    }
    i += 1;
  }
  return labels;
}

/**
 * Scan a Markdown image token starting at `start` (which points at `!`).
 * Returns the index just past the closing `)` on success, or -1 when the
 * token is malformed.
 */
function scanMarkdownImage(text, start) {
  // Alt text: `![` ... `]` with balanced nested brackets.
  let i = start + 2;
  let bracketDepth = 0;
  for (; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\\") {
      i += 1; // skip escaped character
      continue;
    }
    if (ch === "[") {
      bracketDepth += 1;
    } else if (ch === "]") {
      if (bracketDepth === 0) break;
      bracketDepth -= 1;
    }
  }
  if (i >= text.length || text[i] !== "]") return -1;

  // Destination: `(` ... `)` with balanced parentheses. An optional
  // whitespace-separated `"title"` may follow the destination.
  if (text[i + 1] !== "(") return -1;
  i += 2;
  let parenDepth = 1;
  let inQuotes = false;
  for (; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\\") {
      i += 1; // skip escaped character
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (inQuotes) continue;
    if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")") {
      parenDepth -= 1;
      if (parenDepth === 0) return i + 1;
    }
  }
  return -1;
}

/**
 * True when a section contains no substantive text after removing media
 * tokens and whitespace. Used to decide whether a media-only section should
 * count as empty for quality validation.
 */
function isMediaOnly(text) {
  if (typeof text !== "string") return false;
  const stripped = stripMediaTokens(text);
  return stripped.replace(/\s+/g, "").length === 0;
}

/**
 * Strip HTML comments, placeholder-only values, and trim whitespace.
 */
function stripHtmlCommentsOutsideCode(raw) {
  const text = String(raw);
  // Scan once to bound work on user input. GFM allows longer closing fences and multiline code spans.
  let out = "";
  let i = 0;
  let atLineStart = true;

  const lineEnd = (from) => {
    const nl = text.indexOf("\n", from);
    return nl === -1 ? text.length : nl;
  };

  while (i < text.length) {
    const ch = text[i];

    // Fenced block: at most three leading spaces, then >= 3 backticks or tildes.
    if (atLineStart && (ch === "`" || ch === "~" || ch === " " || ch === "\t")) {
      let j = i;
      let indent = 0;
      while (j < text.length && (text[j] === " " || text[j] === "\t") && indent < 4) { j++; indent++; }
      const marker = text[j];
      if (indent < 4 && (marker === "`" || marker === "~")) {
        let run = 0;
        while (text[j + run] === marker) run++;
        if (run >= 3) {
          // Copy the opening line verbatim, then everything up to a closing
          // fence of the SAME character and AT LEAST the same length.
          // `cursor` is the index of the newline ending the current line, so the
          // next line starts at cursor + 1.
          let cursor = lineEnd(j + run);
          let closed = false;
          while (cursor < text.length) {
            const start = cursor + 1;
            let p = start;
            let ind = 0;
            while (p < text.length && (text[p] === " " || text[p] === "\t") && ind < 4) { p++; ind++; }
            let closeRun = 0;
            while (text[p + closeRun] === marker) closeRun++;
            const after = p + closeRun;
            const rest = text.slice(after, lineEnd(after));
            if (ind < 4 && closeRun >= run && rest.trim() === "") {
              const end = lineEnd(after);
              out += text.slice(i, end);
              i = end;
              closed = true;
              break;
            }
            const next = lineEnd(start);
            if (next <= cursor) break;
            cursor = next;
          }
          if (closed) { atLineStart = true; continue; }
          // Unclosed fence runs to end of input, per GFM.
          out += text.slice(i);
          return out;
        }
      }
    }

    // Inline code span: a run of N backticks closed by the next run of exactly N.
    if (ch === "`") {
      let run = 0;
      while (text[i + run] === "`") run++;
      let p = i + run;
      let close = -1;
      while (p < text.length) {
        if (text[p] === "`") {
          let r = 0;
          while (text[p + r] === "`") r++;
          if (r === run) { close = p + r; break; }
          p += r;
          continue;
        }
        p++;
      }
      if (close !== -1) {
        out += text.slice(i, close);
        atLineStart = false;
        i = close;
        continue;
      }
    }

    // HTML comment outside any code region. An unclosed one runs to EOF.
    if (ch === "<" && text.startsWith("<!--", i)) {
      const end = text.indexOf("-->", i + 4);
      if (end === -1) return out;
      i = end + 3;
      continue;
    }

    out += ch;
    atLineStart = ch === "\n";
    i++;
  }
  return out;
}

/**
 * Strip HTML comments, placeholder-only values, and trim whitespace.
 */
/**
 * Strip HTML comments, placeholder-only values, and trim whitespace.
 */
function clean(raw) {
  if (typeof raw !== "string") return "";
  // Comment markers in fenced examples are literal reproduction evidence.
  let s = stripHtmlCommentsOutsideCode(raw);
  // An image alone must count as empty during duplicate detection.
  if (isMediaOnly(s)) {
    s = stripMediaTokens(s).replace(/\s+/g, " ").trim();
  }
  // Whole-value placeholders first (including a single enclosing fence), so
  // line-by-line stripping cannot leave bare fence markers behind.
  if (isPlaceholderOnlyValue(s)) return "";
  // Treat placeholder-only lines (GitHub "No response", N/A, etc.) as empty.
  s = s
    .split("\n")
    .map((line) => (isPlaceholderOnlyValue(line) ? "" : line))
    .join("\n");
  if (isPlaceholderOnlyValue(s)) return "";
  return s.trim();
}

/**
 * Lowercase, strip punctuation (Unicode-aware), collapse whitespace.
 */
function normalise(raw) {
  return clean(raw)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Canonical form for duplicate detection: normalise + strip common filler
 * phrases that do not add semantic content.
 */
function canonicalise(raw) {
  let s = normalise(raw);
  const fillers = [
    /^i want to\s+/,
    /^we need to\s+/,
    /^would like to\s+/,
    /^i would like to\s+/,
    /^we would like to\s+/,
    /^please\s+/,
  ];
  for (const re of fillers) s = s.replace(re, "");
  return s.trim();
}

/**
 * Extract the text content of a markdown ### section by heading name.
 * Returns null when the heading is absent.
 */
function extractSection(body, heading) {
  if (typeof body !== "string") return null;
  const lines = body.split("\n");
  const headingLower = heading.toLowerCase().trim();
  let capturing = false;
  let sectionDepth = 0;
  let fence = null;
  const out = [];
  for (const line of lines) {
    if (fence) {
      if (new RegExp(`^[ \\t]{0,3}${fence.marker}{${fence.length},}[ \\t]*$`).test(line)) {
        fence = null;
      }
      if (capturing) out.push(line);
      continue;
    }

    const fenceMatch = line.match(/^[ \t]{0,3}(`{3,}|~{3,})/);
    if (fenceMatch) {
      fence = { marker: fenceMatch[1][0], length: fenceMatch[1].length };
      if (capturing) out.push(line);
      continue;
    }

    const m = line.match(/^(#{2,4})\s+(.*)/);
    if (m) {
      const depth = m[1].length;
      if (capturing && depth <= sectionDepth) break;
      if (!capturing && m[2].toLowerCase().trim() === headingLower) {
        capturing = true;
        sectionDepth = depth;
        continue;
      }
    }
    if (capturing) out.push(line);
  }
  if (!capturing) return null;
  return out.join("\n").trim();
}

/**
 * Resolve a logical section from the first matching heading.
 * Prefers the first non-empty match; if every present heading is empty,
 * returns that empty string so callers can distinguish "missing" (null)
 * from "present but blank".
 */
function resolveSection(body, headings) {
  let firstPresent = null;
  for (const heading of headings) {
    const section = extractSection(body, heading);
    if (section === null) continue;
    if (firstPresent === null) firstPresent = section;
    if (!isEmpty(section)) return section;
  }
  return firstPresent;
}

/**
 * True when the body has multiple non-empty h2–h4 sections with enough detail.
 * Soft-pass only — unstructured length alone is not enough, and a single
 * arbitrary heading must not bypass the quality gate (Codex on #564).
 */
function hasSubstantialStructuredContent(body, minSectionLen = 40, minRichSections = 2) {
  if (typeof body !== "string") return false;
  const lines = body.split("\n");
  let capturing = false;
  let bucket = [];
  let richSections = 0;
  const flush = () => {
    if (clean(bucket.join("\n")).length >= minSectionLen) richSections += 1;
    bucket = [];
  };
  for (const line of lines) {
    const m = line.match(/^#{2,4}\s+(.*)/);
    if (m) {
      if (capturing) flush();
      capturing = true;
      continue;
    }
    if (capturing) bucket.push(line);
  }
  if (capturing) flush();
  return richSections >= minRichSections;
}
function isEmpty(text) {
  const c = clean(text);
  if (c.length === 0) return true;
  // Stand-ins like "...", "…", "---" are not actionable report content.
  return /^[\p{P}\p{S}\s]+$/u.test(c);
}

module.exports = {
  normalizeRawSectionValue,
  isPlaceholderOnlyValue,
  stripMediaTokens,
  isMediaOnly,
  clean,
  normalise,
  canonicalise,
  extractSection,
  resolveSection,
  hasSubstantialStructuredContent,
  isEmpty,
};
