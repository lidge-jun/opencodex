"use strict";

const path = require("node:path");
const {
  clean,
  isPlaceholderOnlyValue,
  hasSubstantialStructuredContent,
} = require(path.join(__dirname, "issue-quality.cjs"));
// The readiness wording is derived from the threshold the gate enforces, so the
// sentence in the box and the number it promises cannot drift apart (#4443).
const { READINESS_LATEST_DEV_BEHIND_MAX } = require(
  path.join(__dirname, "pr-quality-state.cjs")
);

const MIN_SECTION_LEN = 40;
const MIN_RICH_SECTIONS = 2;
const UNSTRUCTURED_MIN_LEN = 120;
const UNSTRUCTURED_MIN_BLOCKS = 2;

/** HTML markers bounding the bot-managed review-readiness checklist in the PR body. */
const REVIEW_READINESS_START = "<!-- pr-quality-readiness-checklist:start -->";
const REVIEW_READINESS_END = "<!-- pr-quality-readiness-checklist:end -->";

/**
 * The latest-dev box, worded as the condition the gate actually enforces.
 *
 * `readinessClaimViolations` clears this claim while the head is at most
 * `READINESS_LATEST_DEV_BEHIND_MAX` commits behind the base — but the box used
 * to read "I pushed my PR to the latest dev commit", which asks for the exact
 * tip. On a fast-moving `dev` that gap is a treadmill: an author who reads the
 * box literally resyncs for unrelated commits, every resync moves the head,
 * head-drift resets all four boxes, and the previous exact-head CI evidence is
 * invalidated — without reducing merge risk, because the gate was already
 * satisfied (#4443).
 *
 * Deriving the sentence from the constant is the point: the wording and the
 * threshold cannot drift apart again, and raising or lowering the tolerance
 * rewords the box in the same commit.
 *
 * Rewording is safe for open pull requests. `extractReviewReadiness` matches on
 * box count and checked state, never on item text, and
 * `appendReviewReadinessSection` is idempotent — a body that already carries the
 * marker pair is returned untouched. Existing checklists keep their wording and
 * their ticks; only newly appended ones use this sentence.
 */
function latestDevReadinessItem() {
  return (
    "I pushed my PR to a recent dev commit " +
    `(at most ${READINESS_LATEST_DEV_BEHIND_MAX} behind; ` +
    "a maintainer may still ask for the exact tip before merge)."
  );
}

/**
 * The four self-attestation boxes a non-maintainer author must tick before the
 * gate lifts the draft. The final box is intentionally set off by a blank line
 * so the "ready" claim reads as the closing confirmation, not a fourth task.
 */
const REVIEW_READINESS_ITEMS = [
  "Required local validation passed; commands, results, and any full-suite exception are documented.",
  latestDevReadinessItem(),
  "I resolved all correct Codex and CodeRabbit findings.",
  "My PR is ready for review.",
];

/**
 * Which checklist box each bot-verifiable claim maps to. The order must stay
 * in sync with REVIEW_READINESS_ITEMS: index 1 is the latest-dev claim and
 * index 2 is the Codex/CodeRabbit findings claim. Index 0 (local CI) is an
 * author attestation only — fork contributors cannot start repository CI — so
 * the gate never disproves it; head-drift still resets every box.
 */
const REVIEW_READINESS_CLAIM_INDEX = {
  latest_dev: 1,
  review_findings: 2
};

/**
 * Stock instructions and checklist rows from the default and port PR templates.
 * Untouched templates must not count as substance.
 */
const PR_TEMPLATE_BOILERPLATE_LINES = new Set([
  "explain the user-visible or maintainer-facing change.",
  "list the commands or checks you ran.",
  "if this pr changes the gui, include a screenshot of the ui change in the description.",
  "scope stays focused and avoids unrelated cleanup.",
  "docs or release notes were updated when needed.",
  "security-sensitive changes were reviewed for secrets, auth, and unsafe defaults.",

  // The trusted gate has a sparse checkout without PULL_REQUEST_TEMPLATE/port.md.
  // Match its stock rows anywhere, even when copied without a heading. The
  // test reads the template itself so a wording change cannot silently drift.
  // JS semantics
  "S01 Match JS number formatting and precision, including `42.0` printing as `42` and precision loss above 2^53. Choose `u64` for integral counts or IDs, `f64` for rates or milliseconds, and preserve raw literals for pass-through.",
  "S02 Use JS rounding for ties. `Math.round(-2.5)` gives -2 and Rust's `f64::round` gives -3.",
  "S03 Preserve falsy defaults (`||` replaces empty strings, zero, false and NaN) and nullish defaults (`??`). Use a truthiness check or `js_or` for `||` instead of `unwrap_or`.",
  "S04 Distinguish missing or `undefined` fields from explicit `null`. Use presence-aware deserialization for `Option<Option<T>>` where needed. A serde default alone loses the distinction.",
  "S05 Match JSON serialization of `undefined` (omit object fields, emit null in arrays) and NaN (null). Write array-index keys first, then insertion order. Avoid a `serde_json::Value` round trip.",
  "S06 Define JSON parsing at the boundary for lone surrogates like `\\ud800` and duplicate keys (last wins).",
  "S07 Count, slice and sort strings by UTF-16 code units. Reuse the terminal formatting helpers in `ocx-protocol` where applicable.",
  "S08 Match JS whitespace handling for BOM and NBSP in `trim` and `\\s`. Choose ASCII or Unicode case conversion according to the caller.",
  "S09 Check regex lookaround, backreferences and ASCII `\\d`. Use `(?-u:\\d)` or a parser where Rust regex behavior differs.",
  "S10 Preserve Map and Set insertion order, lexicographic default sorting and locale-sensitive `localeCompare`. Keep HashMap iteration order private.",
  "S11 Pass the time zone explicitly and match the TypeScript Date fallback on failure.",
  "S12 Use monotonic time for durations and wall time for persisted timestamps. Preserve any reliance on wall-clock changes.",
  "S13 Match the immediate timeout on overflow beyond 2^31−1 ms. Slow clients must not consume the upstream idle budget. Expect zero callbacks after cancellation.",
  "S14 Promises start eagerly and `Promise.race` leaves losers running. Futures are lazy and `select!` can drop losers. Track work that must finish.",
  "S15 Track spawned tasks and report a panic as one error termination. Avoid raw `tokio::spawn` and silent success.",
  "S16 Settle stream completion, errors and cancellation through one path. Verify one usage row and no leaked sockets. Drop cannot await cleanup.",
  "S17 Use one exec module. Match `windowsHide` with `CREATE_NO_WINDOW`, Job Objects and `.cmd` handling. Verify no console windows or leaked grandchildren. Do not use `pre_exec` on macOS.",
  "S18 Specify whether each environment value is read at startup, per request or on each access. Check implicit library reads such as `HTTPS_PROXY`.",
  "S19 Match TextDecoder with a stateful UTF-8 decoder. Strip the leading BOM and join split characters across chunks. Avoid per-chunk `from_utf8_lossy`.",
  "S20 Compare status and retry counts for malformed URL, base64, compression and JSON-RPC inputs.",
  "S21 Enumerate both sides of storage, notification, memory, cancellation and UI operations before porting.",
  "S22 Keep blocking work such as fsync, SQLite and heavy hashing off Tokio worker threads.",
  // Implementer
  "I matched TypeScript behavior one-to-one before refactoring and listed improvements separately.",
  "I verified the TypeScript behavior against source lines or a live run.",
  "I documented how each applicable semantics ID is handled, explained every N/A and ran the semantics corpus.",
  "Every feature in the capability matrix is marked yes or listed in `blockers[]` if marked no.",
  "I ported both sides of every storage, notification, memory, cancellation and UI operation.",
  "I left existing parity cases, allow-rules, the ledger, required coverage list, frozen areas and gate scripts unchanged.",
  "I documented entry and byte limits and the eviction owner for every new map, queue and cache.",
  "I kept retries and account failover inside the turn coordinator.",
  "I verified that `ocx-host` calls this code and HTTP or WebSocket parity cases reach it. For pure logic, TypeScript calls WASM and I removed the duplicate TypeScript implementation.",
  "Family core crates retain their upstream names and structure.",
  "Each latency or memory claim identifies what shrank and links to its measurement artifact.",
  // Reviewer
  "I opened the original TypeScript source and reviewed it directly.",
  "I compared early returns, defaults, error messages, logs and usage accounting line by line.",
  "I compared the base SHA with current `dev` and verified that Rust reflects intervening TypeScript changes.",
  "I verified that no tests or assertions were deleted or weakened.",
  "I checked for hardcoded outputs and branches tailored to individual cases.",
  "I checked failures before output, after output, while waiting for a tool and during cancellation.",
  "I checked new dependencies for differences in input validation and implicit environment reads.",
  "I checked Windows console windows, paths and file locks or marked them `NOT RUN`.",
  "I confirmed that this PR deletes the scheduled TypeScript code and that `check:arch` passes.",
  "I verified that rollback covers the impact on state files.",
  "I confirmed that M1 and M2 results come from this PR's exact commit.",
].map(normalizeTemplateLine));

/** Case-insensitive whole-word match for the GUI surface (repo convention: `gui/`). */
const GUI_CUE_RE = /\bgui\b/i;
/** HTML comments, which GitHub never renders. An unclosed comment runs through EOF. */
const HTML_COMMENT_RE = /<!--[\s\S]*?(?:-->|$)/g;
/** Fenced code blocks (``` or ~~~) whose content GitHub does not render. */
const FENCED_CODE_RE = /(?:^|\n)[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?^[ \t]*\1[ \t]*(?=\n|$)/gm;
/** Embedded markdown image (`![alt](url)`), as GitHub renders for dropped images. */
const MARKDOWN_IMAGE_RE = /!\[[^\]]*\]\([^)]+\)/;
/** Reference-style markdown image (`![alt][id]`, collapsed `![alt][]`). */
const MARKDOWN_REFERENCE_IMAGE_RE = /!\[([^\]]*)\]\[([^\]]*)\]/g;
/** Link definitions (`[id]: url`) that reference-style images depend on. */
const MARKDOWN_REFERENCE_DEF_RE = /^\s*\[([^\]]+)\]:\s*\S+/gm;
/** Embedded HTML image with a renderable `src` (`<img ... src="...">`). */
const HTML_IMAGE_RE = /<img\b[^>]*\bsrc\s*=\s*(?:"[^"]+"|'[^']+'|[^\s>"']+)[^>]*>/i;

function authorHasPushPermission(permission) {
  return permission === "admin" || permission === "maintain" || permission === "write";
}

/**
 * True when the body uses literal backslash-n as the dominant line break
 * (agent bug seen on #644) rather than real newlines.
 */
function hasEscapedNewlines(text) {
  const escaped = (text.match(/\\n/g) || []).length;
  if (escaped < 2) return false;
  const real = (text.match(/\n/g) || []).length;
  return escaped > real;
}

function countContentBlocks(text) {
  const blocks = text
    .split(/\n\s*\n/)
    .map((b) => b.trim())
    .filter(Boolean);
  if (blocks.length >= 2) return blocks.length;
  const bullets = text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => /^[-*+]\s+\S/.test(l));
  return Math.max(blocks.length, bullets.length);
}

function normalizeTemplateLine(line) {
  return line
    .replace(/^\s*[-*+]\s+/, "")
    .replace(/^\s*\[[ xX]\]\s+/, "")
    .replace(/^\s*#{1,6}\s+/, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/** Drop stock PR template headings, instructions, and checklist lines. */
function stripPrTemplateBoilerplate(text) {
  // The port template's two checklists attest to work. Only the author's
  // answers should count as a description, even after every box is checked.
  let portChecklist = false;
  return text
    .split("\n")
    .filter((line) => {
      if (/^#{1,3}\s+/.test(line)) {
        portChecklist = /^### (?:Implementer|Reviewer) checklist\s*$/i.test(line);
        if (portChecklist) return false;
      }
      if (portChecklist && /^\s*[-*+]\s+\[[ xX]\]\s+/.test(line)) return false;
      const normalized = normalizeTemplateLine(line);
      if (!normalized) return true;
      if (PR_TEMPLATE_BOILERPLATE_LINES.has(normalized)) return false;
      if (/^(summary|verification|checklist)$/.test(normalized)) return false;
      return true;
    })
    .join("\n");
}

function assessPrDescription(body) {
  const withoutReadiness = stripReviewReadinessSection(body);
  if (typeof withoutReadiness !== "string" || !withoutReadiness.trim()) {
    return { ok: false, reason: "empty" };
  }
  if (hasEscapedNewlines(withoutReadiness)) {
    return { ok: false, reason: "escaped_newlines" };
  }
  const withoutTemplate = stripPrTemplateBoilerplate(withoutReadiness);
  const cleaned = clean(withoutTemplate);
  if (!cleaned) {
    const strippedComments = withoutTemplate.replace(HTML_COMMENT_RE, "").trim();
    if (!strippedComments) return { ok: false, reason: "empty" };
    if (isPlaceholderOnlyValue(strippedComments)) {
      return { ok: false, reason: "placeholder" };
    }
    return { ok: false, reason: "empty" };
  }
  if (isPlaceholderOnlyValue(cleaned)) {
    return { ok: false, reason: "placeholder" };
  }
  if (hasSubstantialStructuredContent(cleaned, MIN_SECTION_LEN, MIN_RICH_SECTIONS)) {
    return { ok: true };
  }
  if (
    cleaned.length >= UNSTRUCTURED_MIN_LEN &&
    countContentBlocks(cleaned) >= UNSTRUCTURED_MIN_BLOCKS
  ) {
    return { ok: true };
  }
  return { ok: false, reason: "thin" };
}

/**
 * True when any changed path is the gui directory or inside it (slash-guarded).
 * Mirrors `guiPathsChanged` in `scripts/doctor-gui-if-changed.ts`.
 */
function guiPathsChanged(files) {
  return files.some(
    (file) => file === "gui" || file.startsWith("gui/")
  );
}

/**
 * True when the changed-file list from `pulls.listFiles` cannot be trusted to
 * be complete for screenshot gating. Missing or non-integer counts, a head
 * mismatch between the count snapshot and the paginated list, or a count above
 * the returned list length all fail closed.
 */
function isChangedFileListTruncated(changedFilesCount, listedLength, headMatches = true) {
  if (!headMatches) return true;
  if (!Number.isInteger(changedFilesCount) || changedFilesCount < 0) return true;
  return changedFilesCount > listedLength;
}

/**
 * True when the PR title or description names the GUI surface as a whole word.
 * The description is template-stripped first so the template's own screenshot
 * instruction cannot arm the gate on its own. Negated phrases such as "no gui
 * changes" are not treated as cues (see `segmentHasAffirmativeGuiCue`).
 */
function segmentHasAffirmativeGuiCue(text) {
  if (typeof text !== "string" || !text.trim()) return false;
  const segments = text.split(/(?<=[.!?\n])/);
  return segments.some((segment) => {
    if (!GUI_CUE_RE.test(segment)) return false;
    const withoutNegated = segment.replace(GUI_OVERRIDE_RE, "");
    return GUI_CUE_RE.test(withoutNegated);
  });
}

function hasGuiCue(title, body) {
  return segmentHasAffirmativeGuiCue(title) || segmentHasAffirmativeGuiCue(body);
}

/**
 * Phrases in a maintainer comment that waive the GUI-screenshot gate. A
 * comment saying the change does not touch the GUI means the `gui` cue in the
 * title/description is a false positive and a screenshot is not required. The
 * negation word must appear within a short window before `gui`, so a comment
 * like "this touches gui but only the config" (no negation) keeps the gate.
 * The window cannot cross a sentence or line boundary: "This does not change
 * the API. Please add a gui screenshot." must not waive the gate.
 */
const GUI_OVERRIDE_RE =
  /\b(?:no|not|doesn'?t|does not|never|without)\b[^.!?\n]{0,40}?\bgui\b/i;

/**
 * True when a maintainer (OWNER / COLLABORATOR / MEMBER) issue comment waives
 * the GUI-screenshot requirement. Only the comment author's association
 * counts: the PR author (`CONTRIBUTOR`/`NONE`) cannot override their own
 * screenshot requirement.
 */
function hasGuiOverride({ comments = [] }) {
  return comments.some(
    comment =>
      (comment?.author_association === "OWNER" ||
        comment?.author_association === "COLLABORATOR" ||
        comment?.author_association === "MEMBER") &&
      typeof comment?.body === "string" &&
      GUI_OVERRIDE_RE.test(comment.body)
  );
}

/**
 * Drop the regions GitHub does not render as Markdown: HTML comments and
 * fenced code blocks. Image syntax there is literal text, not evidence.
 */
function stripNonRenderedRegions(body) {
  // Fenced code MUST be removed first. GFM treats fence contents as literal
  // text, so a `<!--` inside a fence never opens an HTML comment. Stripping
  // comments first let an unclosed comment-like literal in a code sample run
  // through EOF and swallow the real body after it, which rejected valid
  // descriptions: a GUI PR whose screenshot followed such an example lost its
  // evidence, and an issue lost the sections it was validated on.
  return body.replace(FENCED_CODE_RE, "").replace(HTML_COMMENT_RE, "");
}

/**
 * True when the description contains a reference-style image (`![alt][id]` or
 * collapsed `![alt][]`) backed by a matching `[id]: url` definition — GitHub
 * renders only those reference images, so a bare token is not evidence.
 */
function hasRenderableReferenceImage(visible) {
  const definitions = new Set();
  for (const match of visible.matchAll(MARKDOWN_REFERENCE_DEF_RE)) {
    definitions.add(match[1].trim().toLowerCase());
  }
  if (definitions.size === 0) return false;
  for (const match of visible.matchAll(MARKDOWN_REFERENCE_IMAGE_RE)) {
    const id = (match[2] || match[1]).trim().toLowerCase();
    if (id && definitions.has(id)) return true;
  }
  return false;
}

/**
 * True when the rendered description embeds a screenshot image: an inline
 * markdown image, a reference-style image with a definition, or an `<img>` tag
 * with a non-empty `src`. A plain link to an image is not visual evidence.
 */
function hasScreenshotEvidence(body) {
  if (typeof body !== "string") return false;
  const visible = stripNonRenderedRegions(body);
  if (MARKDOWN_IMAGE_RE.test(visible)) return true;
  if (HTML_IMAGE_RE.test(visible)) return true;
  return hasRenderableReferenceImage(visible);
}

/**
 * The tickable checklist section injected into the PR description. It lives in
 * the body (the author can tick it) and is bounded by HTML markers so the gate
 * can find exactly this section and ignore any other task list in the body.
 */
function buildReviewReadinessSection() {
  const items = REVIEW_READINESS_ITEMS.flatMap((item, index) =>
    index === REVIEW_READINESS_ITEMS.length - 1
      ? ["", `- [ ] ${item}`]
      : [`- [ ] ${item}`],
  );
  return [
    REVIEW_READINESS_START,
    "## Review readiness checklist",
    "",
    "This PR stays in draft until every box below is ticked. Tick all four boxes once the requirements are met:",
    "",
    ...items,
    REVIEW_READINESS_END,
  ].join("\n");
}

/**
 * Read the checklist section the bot manages. `present` means the marker pair
 * exists; `complete` means the section contains exactly the four boxes and all
 * of them are checked. Anything else (missing markers, fewer or extra boxes,
 * unchecked boxes) keeps the gate closed. The author can reword an item, but
 * the box count and the checked state are the contract.
 */
function extractReviewReadiness(body) {
  if (typeof body !== "string") {
    return {
      present: false,
      complete: false,
      checked: 0,
      total: 0,
      items: [],
    };
  }
  const start = body.indexOf(REVIEW_READINESS_START);
  const end = body.indexOf(REVIEW_READINESS_END);
  const startCount = body.split(REVIEW_READINESS_START).length - 1;
  const endCount = body.split(REVIEW_READINESS_END).length - 1;
  // Any marker presence counts as present: an author-edited section that is
  // inverted or partial must never trigger another append, or every `edited`
  // event would stack a second checklist (and a second body write). Exactly
  // one marker pair is required: duplicates are malformed, not complete.
  if (
    start === -1 ||
    end === -1 ||
    end <= start ||
    startCount !== 1 ||
    endCount !== 1
  ) {
    return {
      present: start !== -1 || end !== -1,
      complete: false,
      checked: 0,
      total: 0,
      items: [],
    };
  }
  const section = body.slice(start + REVIEW_READINESS_START.length, end);
  const boxes = [...section.matchAll(/^\s*[-*]\s+\[([ xX])\]\s+/gm)];
  const total = boxes.length;
  const items = boxes.map((match) => ({ checked: match[1] !== " " }));
  const checked = items.filter((item) => item.checked).length;
  return {
    present: true,
    complete:
      total === REVIEW_READINESS_ITEMS.length && checked === total,
    checked,
    total,
    items,
  };
}

/**
 * Append the checklist section to a PR body. Idempotent: a body that already
 * carries the marker pair is returned unchanged, so a re-run can never stack a
 * second checklist (or feed the `edited` event endless body churn).
 */
function appendReviewReadinessSection(body) {
  if (extractReviewReadiness(body).present) return body;
  const section = buildReviewReadinessSection();
  if (typeof body !== "string" || !body.trim()) return `${section}\n`;
  return `${body.trimEnd()}\n\n${section}\n`;
}

/** Read only the first label in a structurally valid managed four-box section. */
function firstReviewReadinessItem(body) {
  const readiness = extractReviewReadiness(body);
  if (!readiness.present || readiness.total !== REVIEW_READINESS_ITEMS.length) return null;
  const start = body.indexOf(REVIEW_READINESS_START) + REVIEW_READINESS_START.length;
  const end = body.indexOf(REVIEW_READINESS_END);
  return /^[ \t]*[-*][ \t]+\[[ xX]\][ \t]+([^\r\n]*?)[ \t]*\r?$/m
    .exec(body.slice(start, end))?.[1] ?? null;
}

function reviewReadinessMigrationRequired(body) {
  return firstReviewReadinessItem(body) === "All CI tests are green on my local testing.";
}

function reviewReadinessUsesCurrentPolicy(body) {
  return firstReviewReadinessItem(body) === REVIEW_READINESS_ITEMS[0];
}

/**
 * Remove the bot-managed readiness section from a body. Used so the bot's own
 * checklist never counts as author-written description substance, and so a
 * confirmed maintainer's body can retire the injected section.
 */
function stripReviewReadinessSection(body) {
  if (typeof body !== "string") return body;
  const start = body.indexOf(REVIEW_READINESS_START);
  const end = body.indexOf(REVIEW_READINESS_END);
  if (start === -1 || end === -1 || end <= start) return body;
  // Malformed marker sets (duplicates, extra pairs) stay untouched: removing
  // only one section would leave the body half-cleaned and still marked.
  if (
    body.split(REVIEW_READINESS_START).length - 1 !== 1 ||
    body.split(REVIEW_READINESS_END).length - 1 !== 1
  ) {
    return body;
  }
  const stripped =
    body.slice(0, start) + body.slice(end + REVIEW_READINESS_END.length);
  return stripped.replace(/\n{3,}/g, "\n\n").trimEnd();
}

/**
 * Replace the bot-managed readiness section with a fresh unticked copy.
 * Used when new commits land after the checklist was completed: the old
 * attestation covered a different head, so every box resets and the author
 * must re-tick against the latest code. Malformed marker sets (duplicates,
 * extra pairs) stay untouched, matching `stripReviewReadinessSection`.
 */

/**
 * Untick only the given 0-based checklist boxes inside the bot-managed
 * section, leaving every other box and the surrounding body byte-for-byte
 * unchanged. Used when the gate's own claim check disproves a ticked box
 * (CI not green, head too far behind dev): the false claim is removed while
 * the still-true boxes survive. Malformed marker sets stay untouched.
 */
function uncheckReviewReadinessBoxes(body, indexes) {
  if (typeof body !== "string") return body;
  const start = body.indexOf(REVIEW_READINESS_START);
  const end = body.indexOf(REVIEW_READINESS_END);
  if (start === -1 || end === -1 || end <= start) return body;
  if (
    body.split(REVIEW_READINESS_START).length - 1 !== 1 ||
    body.split(REVIEW_READINESS_END).length - 1 !== 1
  ) {
    return body;
  }
  const wanted = new Set(indexes);
  let boxIndex = 0;
  const section = body.slice(
    start + REVIEW_READINESS_START.length,
    end
  );
  const updatedSection = section.replace(
    /^([ \t]*[-*]\s+)\[([ xX])\](?=\s)/gm,
    (match, lead, mark) => {
      const current = boxIndex;
      boxIndex += 1;
      if (wanted.has(current) && mark !== " ") {
        return lead + "[ ]";
      }
      return match;
    }
  );
  if (updatedSection === section) return body;
  return (
    body.slice(0, start + REVIEW_READINESS_START.length) +
    updatedSection +
    body.slice(end)
  );
}

function resetReviewReadinessSection(body) {
  if (typeof body !== "string") return body;
  const start = body.indexOf(REVIEW_READINESS_START);
  const end = body.indexOf(REVIEW_READINESS_END);
  if (start === -1 || end === -1 || end <= start) return body;
  if (
    body.split(REVIEW_READINESS_START).length - 1 !== 1 ||
    body.split(REVIEW_READINESS_END).length - 1 !== 1
  ) {
    return body;
  }
  const section = buildReviewReadinessSection();
  // Splice only the bounded section: the author's surrounding content —
  // including deliberate blank lines and trailing markdown — stays byte for
  // byte identical to what they wrote.
  return (
    body.slice(0, start) +
    section +
    body.slice(end + REVIEW_READINESS_END.length)
  );
}

function collectPrQualityFailures({
  baseRef,
  allowedBases,
  title = "",
  body,
  /** True when baseRef is another open PR's head (stacked child). */
  stackedBase = false,
  /** Issue comments; a maintainer comment waives the GUI-screenshot gate. */
  guiOverrideComments = [],
  /** Changed file paths from `pulls.listFiles` (repo-relative). */
  changedFilePaths = [],
  /**
   * True when `pulls.listFiles` returned fewer paths than `pulls.get`
   * `changed_files` (GitHub caps the file list at 3,000 entries).
   */
  filesTruncated = false
}) {
  const failures = [];
  const wrongBase = !allowedBases.includes(baseRef) && !stackedBase;
  if (wrongBase) {
    failures.push({ code: "wrong_base" });
  }

  const desc = assessPrDescription(body);
  if (!desc.ok) {
    failures.push({ code: "bad_description", reason: desc.reason });
  }

  // PRs that change gui/ must prove the UI change visually. Text cues in the
  // title or description are not enough — "no gui changes" in the body must
  // not arm the gate when the diff is backend-only. A maintainer comment saying
  // the change does not touch the GUI still waives a gui/ diff false positive.
  if (
    (guiPathsChanged(changedFilePaths) || filesTruncated) &&
    !hasScreenshotEvidence(body) &&
    !hasGuiOverride({ comments: guiOverrideComments })
  ) {
    failures.push({ code: "missing_ui_screenshot" });
  }
  return failures;
}

module.exports = {
  REVIEW_READINESS_ITEMS,
  REVIEW_READINESS_START,
  REVIEW_READINESS_END,
  authorHasPushPermission,
  assessPrDescription,
  guiPathsChanged,
  isChangedFileListTruncated,
  hasGuiCue,
  hasGuiOverride,
  hasScreenshotEvidence,
  buildReviewReadinessSection,
  extractReviewReadiness,
  appendReviewReadinessSection,
  reviewReadinessMigrationRequired,
  reviewReadinessUsesCurrentPolicy,
  stripReviewReadinessSection,
  REVIEW_READINESS_CLAIM_INDEX,
  uncheckReviewReadinessBoxes,
  resetReviewReadinessSection,
  collectPrQualityFailures,
  hasEscapedNewlines,
  stripPrTemplateBoilerplate,
};
