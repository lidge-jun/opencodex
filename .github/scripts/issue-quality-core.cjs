"use strict";

const {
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
} = require("./issue-quality-markdown.cjs");
const {
  FEATURE_GOAL_HEADINGS,
  FEATURE_BLOCKER_HEADINGS,
  FEATURE_BEHAVIOUR_HEADINGS,
  FEATURE_EXAMPLE_HEADINGS,
  KIND_TO_LABEL,
  AREA_LABELS,
  AREA_FIELD_TO_LABELS,
  labelForKind,
  mapAreaFieldToLabels,
  bodyForAreaHeuristics,
  heuristicAreaLabels,
  detectAreaLabels,
  countHeadings,
  detectIssueKind,
} = require("./issue-quality-classification.cjs");

function allSameCanonical(sections) {
  const cans = sections.map(canonicalise).filter(Boolean);
  if (cans.length < 2) return false;
  return cans.every((c) => c === cans[0]);
}

function allRepeatTitle(sections, title) {
  const titleCan = canonicalise(title);
  if (!titleCan) return false;
  const cans = sections.map(canonicalise).filter(Boolean);
  if (cans.length === 0) return false;
  return cans.every((c) => c === titleCan);
}

function isPlaceholder(text) {
  return isPlaceholderOnlyValue(text);
}

/**
 * True when Version is an "I don't know" stand-in rather than an install id.
 * Kept separate from PLACEHOLDER_ONLY_RE so legacy N/A / No response soft-pass
 * behaviour is unchanged.
 */
const UNUSABLE_VERSION_RE =
  /^[\s_*~`]*(?:unknown|unkown|uknown|don'?t\s+know|do\s+not\s+know|idk|dunno|not\s+sure|unsure|\?+|모름|잘\s*모름|모르겠(?:습니다|음)?|不明|わからない|分からない|不知道|不清楚|keine\s+ahnung|wei[sß]{1,2}\s+nicht)[\s_*~`]*[.!?]*$/i;

function isUnusableVersion(raw) {
  const value = normalizeRawSectionValue(raw);
  if (value === null) return false;
  return UNUSABLE_VERSION_RE.test(value);
}

const CJK_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;

function countWords(text) {
  const c = clean(text);
  if (!c) return 0;

  // Count each CJK character as one unit, and non-CJK scripts as Unicode
  // word tokens. Mixing one CJK glyph into a Latin/Cyrillic word must not
  // inflate the count to letter-length.
  const cjkChars = c.match(CJK_RE) || [];
  const nonCjkText = c.replace(CJK_RE, " ");
  const nonCjkTokens = nonCjkText.match(/[\p{L}\p{N}']+/gu) || [];

  return cjkChars.length + nonCjkTokens.length;
}

function hasConcreteDetail(text) {
  const c = clean(text);
  if (!c) return false;
  return (
    /\d/.test(c) ||
    /[`{}\[\]<>/\\]/.test(c) ||
    /\b(ocx|config|api|cli|dashboard|provider|proxy|route|endpoint|workflow|command)\b/i.test(c)
  );
}

function isTooTerseFeatureSection(text) {
  if (isEmpty(text) || isPlaceholder(text)) return false;
  const words = countWords(text);
  if (words >= 8) return false;
  if (words >= 6 && hasConcreteDetail(text)) return false;
  return true;
}

/**
 * Bug Reproduction needs concrete signals that let a maintainer reproduce the
 * failure. Product keywords alone (e.g. "choose model deepseek" or "send a
 * message in the codex plugin") are not actionable: the report must name a
 * command, an error, a file/config path, or an exact observed output.
 */
// Commands and exact technical actions, e.g. "ocx start", "run bun",
// "send a streaming request", "curl https://...".
const REPRO_COMMAND_RE = new RegExp([
    "\\b(?:run|start|stop|restart|install|launch|execute|reproduce|trigger|invoke)\\s+(?:(?:the|an|a)\\s+)?(?:ocx|bun|npm|pnpm|yarn|curl|node|codex|proxy|server|dashboard|plugin)\\b",
    "\\b(?:ocx|bun|npm|pnpm|yarn|curl|node|codex)\\s+(?:start|run|stop|restart|install|config|--[a-z-]+)\\b",
    "\\b(?:send|issue|make|post)\\s+(?:a|an|any)\\s+(?:streaming|api|http|json|completion|chat|config|auth|embedding|post|graphql|grpc)\\s+(?:request|call|command|prompt|query)\\b",
    "\\b(?:send|issue|make|post)\\s+(?:a|an|any)\\s+(?:api|curl|endpoint|url)\\b",
    "\\b(?:send|issue|make|post)\\s+(?:a|an|any)\\s+[\\w.-]+\\s+request\\s+to\\s+(?:the\\s+)?(?:endpoint|url|api|server|proxy|\\S+/\\S+)\\b",
    "\\b(?:pip|npm|bun)\\s+install\\b",
    "\\b(?:curl|wget)\\s+[^\\s]+",
].join("|"), "i");

// Error, exception, and failure tokens, plus status codes in status context
// (bare 3-digit numbers can be ports or version numbers).
const REPRO_FAILURE_RE = new RegExp([
    "\\b(?:segfault|sigsegv|panic|abort|exception|traceback|stack\\s*trace|timeout|timed\\s*out|refused|reset|denied|failed?|error|crash|hang|hangs?|stuck|spinning|empty\\s*response)\\b",
    "\\b(?:status\\s*(?:code\\s*)?|code\\s*|http\\s*)(?:is|of|:)?\\s*[1-5]\\d\\d\\b",
].join("|"), "i");

// File, config, and log paths such as ~/.codex/config.toml or C:\\logs\\ocx.log.
const REPRO_PATH_RE = new RegExp([
    "~?/[\\w.@-]+(?:/[\\w.@-]+)+",
    "[A-Za-z]:\\\\(?:[\\w.@-]+\\\\)+[\\w.@-]+",
    "~?/[\\w.@-]+/[\\w.@-]+\\.(?:json|yaml|yml|toml|conf|log|env|txt|ts|js|tsx|jsx|sh|ps1|py)",
    "(?:^|[^\\w.@-])[\\w.@-]+\\.(?:json|yaml|yml|toml|conf|log|env)\\b",
].join("|"),
  "i",
);


/**
 * True when a bug Reproduction names commands, error tokens, file/config
 * paths, or exact technical actions. Product/model mentions without any of
 * those signals (e.g. #977) are treated as unactionable. Fenced blocks only
 * count as actionable when their body contains non-whitespace content.
 */
function hasActionableReproductionDetail(text) {
  if (typeof text !== "string") return false;
  // Avoid Markdown cleanup and path matching when the raw input cannot contain
  // actionable syntax. Fences remain eligible through their ` / ~ sigils.
  if (!/[./\\`~]/.test(text) && !REPRO_COMMAND_RE.test(text) && !REPRO_FAILURE_RE.test(text)) {
    return false;
  }
  const c = clean(text);
  if (!c) return false;
  if (REPRO_COMMAND_RE.test(c) || REPRO_FAILURE_RE.test(c)) return true;
  // A boundary-anchored filename avoids retrying the same long token from each
  // successive character while preserving case-insensitive extension matches.
  if (/[./\\]/.test(c) && REPRO_PATH_RE.test(c)) return true;
  // Fenced blocks: only count when the body has non-whitespace content.
  if (/```|~~~/.test(c)) {
    const parts = stripFencedActionableContent(c);
    if (parts) return true;
  }
  return false;
}

/**
 * Walk the text looking for a fenced code block whose body contains
 * non-whitespace content. Returns the non-empty body or null.
 */
function stripFencedActionableContent(text) {
  const fenceRe = /^[ \t]{0,3}(`{3,}|~{3,})/;
  const lines = text.split("\n");
  let i = 0;
  while (i < lines.length) {
    const m = lines[i].match(fenceRe);
    if (!m) { i++; continue; }
    const marker = m[1];
    const markerLen = marker.length;
    // Find the closing fence on a later line.
    let j = i + 1;
    const endRe = new RegExp(
      `^[ \\t]{0,3}${marker[0] === "`" ? "`" : "~"}{${markerLen},}[ \\t]*$`,
    );
    while (j < lines.length && !endRe.test(lines[j])) j++;
    if (j > i + 1) {
      const body = lines.slice(i + 1, j).join("\n");
      if (body.trim()) return body;
    }
    i = j + 1;
  }
  return null;
}

function isTooTerseBugReproduction(text) {
  if (isEmpty(text) || isPlaceholder(text)) return false;
  if (hasActionableReproductionDetail(text)) return false;
  return countWords(text) < 12;
}

/**
 * Check if raw section text is a placeholder-only variant without relying on
 * clean() first. Used to distinguish intentionally blank optional fields
 * (legacy "No response" / N/A) from actively cleared required fields.
 */
function isRawPlaceholder(raw) {
  if (raw === null) return false;
  return isPlaceholderOnlyValue(raw);
}

/**
 * Near-miss freeform headings that often appear in API-opened or copy-pasted
 * bug reports instead of the Bug report template (e.g. Description / Log entry).
 */
const FREEFORM_BUG_NEAR_MISS_HEADINGS = [
  "Description",
  "Steps to reproduce",
  "How to reproduce",
  "Log",
  "Logs",
  "Log entry",
  "Error",
  "Error output",
  "Stack trace",
];

/**
 * True when an unclassified body looks like a bug report that skipped the
 * template (near-miss headings and/or repro/error signals).
 *
 * @param {{ title?: string, body?: string }} issue
 * @returns {boolean}
 */
function looksLikeUntemplatedBugReport(issue) {
  const body = typeof issue?.body === "string" ? issue.body : "";
  if (!body.trim()) return false;

  const nearMissCount = countHeadings(body, FREEFORM_BUG_NEAR_MISS_HEADINGS);
  const hasReproduction =
    extractSection(body, "Reproduction") !== null ||
    extractSection(body, "Steps to reproduce") !== null ||
    extractSection(body, "How to reproduce") !== null;
  const hasDescription = extractSection(body, "Description") !== null;
  const hasLogOrError =
    extractSection(body, "Log") !== null ||
    extractSection(body, "Logs") !== null ||
    extractSection(body, "Log entry") !== null ||
    extractSection(body, "Logs or error output") !== null ||
    extractSection(body, "Error") !== null ||
    extractSection(body, "Error output") !== null ||
    extractSection(body, "Stack trace") !== null;

  if (hasDescription && (hasReproduction || hasLogOrError)) return true;
  if (hasReproduction && hasLogOrError) return true;
  if (nearMissCount >= 2) return true;

  // Body-level signals for heading-free freeform dumps.
  const signalRe =
    /\b(repro(?:duce|duction| steps)?|stack\s*traces?|traceback|segfault|panic|exception|error\s*output|ECONNREFUSED|SIGSEGV)\b/i;
  if (signalRe.test(body) && (hasDescription || hasReproduction || hasLogOrError || nearMissCount >= 1)) {
    return true;
  }
  return false;
}

/**
 * Reasons/guidance when no structured issue kind was detected.
 *
 * @param {{ title?: string, body?: string }} issue
 * @returns {{ reasons: string[], guidance: string[] }}
 */
function untemplatedIssueFailure(issue) {
  if (looksLikeUntemplatedBugReport(issue)) {
    return {
      reasons: [
        "This looks like a bug report but it does not use the Bug report template headings (for example Description/Log entry instead of Summary).",
      ],
      guidance: [
        "Use the Bug report template, or edit this issue to include: Client or integration, Summary, Reproduction, Version, and Operating system.",
        "Retitling with `[Bug]:` and applying the `bug` label alone is not enough without those section headings filled in.",
      ],
    };
  }
  return {
    reasons: [
      "This issue does not use a recognized issue template.",
    ],
    guidance: [
      "Open a new issue with the Bug report, Feature request, Documentation, or Provider compatibility template.",
      "Or edit this issue so the body uses the template section headings for the kind of report you are filing.",
    ],
  };
}

/**
 * Validate an issue body for its detected kind.
 *
 * Unclassified (freeform / non-template) issues are invalid so API-opened
 * reports cannot skip the quality gate. Trusted-author exemption is enforced
 * by the workflow, not here.
 *
 * @param {{ title: string, body: string, labels: string[], storedKind?: string|null }} issue
 * @returns {{ kind: string|null, valid: boolean, softPass: boolean, reasons: string[], guidance: string[] }}
 */
function validateIssue(issue) {
  const { title = "", body = "" } = issue;
  const kind = detectIssueKind(issue);
  const reasons = [];
  const guidance = [];
  let softPass = false;

  if (!kind) {
    const failure = untemplatedIssueFailure(issue);
    return {
      kind: null,
      valid: false,
      softPass: false,
      reasons: failure.reasons,
      guidance: failure.guidance,
    };
  }

  if (kind === "feature") {
    const goal = resolveSection(body, FEATURE_GOAL_HEADINGS);
    const blocker = resolveSection(body, FEATURE_BLOCKER_HEADINGS);
    const behaviour = resolveSection(body, FEATURE_BEHAVIOUR_HEADINGS);
    const example = resolveSection(body, FEATURE_EXAMPLE_HEADINGS);

    const coreSections = [goal, blocker, behaviour, example];
    const emptyCore = [];
    if (isEmpty(goal)) emptyCore.push("goal / problem");
    // blocker and example are only required when those headings exist.
    // On the legacy / translated forms these sections may be absent (null).
    if (blocker !== null && isEmpty(blocker)) emptyCore.push("current limitation");
    if (isEmpty(behaviour)) emptyCore.push("expected behaviour");
    if (example !== null && isPlaceholder(example)) {
      reasons.push("Example usage or interface contains placeholder text instead of a concrete example.");
      guidance.push("Add a real CLI command, config snippet, API exchange, or before/after workflow example.");
    } else if (example !== null && isEmpty(example)) {
      emptyCore.push("example usage");
    }

    const mappedHeadingPresent =
      goal !== null || blocker !== null || behaviour !== null || example !== null;

    if (emptyCore.length > 0) {
      // Soft-pass rich non-template bodies once kind is already feature (title
      // prefix, enhancement label, or stored kind). Do not require the title to
      // keep a `[Feature]:` prefix — maintainer retitles must not re-arm closure.
      const canSoftPass =
        !mappedHeadingPresent &&
        hasSubstantialStructuredContent(body);
      if (canSoftPass) {
        softPass = true;
      } else {
        reasons.push(`Required sections are missing or empty: ${emptyCore.join(", ")}.`);
        guidance.push("Fill in each required section with specific detail about your workflow.");
      }
    }

    if (!softPass) {
      const nonEmpty = coreSections.filter((s) => !isEmpty(s));
      if (nonEmpty.length >= 2 && allSameCanonical(nonEmpty)) {
        reasons.push("All core sections contain the same content.");
        guidance.push("Each section should describe a different aspect: goal, limitation, expected behaviour, and a concrete example.");
      }

      if (nonEmpty.length >= 2 && allRepeatTitle(nonEmpty, title)) {
        reasons.push("All core sections merely repeat the issue title.");
        guidance.push("Expand each section with details beyond the title.");
      }

      if (nonEmpty.length > 0 && nonEmpty.every(isPlaceholder)) {
        reasons.push("Required sections contain only placeholder text.");
        guidance.push("Replace placeholder text with your actual proposal.");
      }
    }

    const terseSections = [];
    if (goal !== null && isTooTerseFeatureSection(goal)) terseSections.push("goal / problem");
    if (blocker !== null && isTooTerseFeatureSection(blocker)) terseSections.push("current limitation");
    if (behaviour !== null && isTooTerseFeatureSection(behaviour)) terseSections.push("expected behaviour");
    if (terseSections.length > 0) {
      reasons.push(`Required sections are too vague to act on: ${terseSections.join(", ")}.`);
      guidance.push("Describe the workflow, limitation, and expected behaviour with enough detail for someone to implement or evaluate the request.");
    }
  }

  if (kind === "bug") {
    const summary = extractSection(body, "Summary");
    const repro = extractSection(body, "Reproduction");
    const version = extractSection(body, "Version");
    const os = extractSection(body, "Operating system") ?? extractSection(body, "OS");
    // New Bug report template always includes Client or integration.
    const isNewBugForm = extractSection(body, "Client or integration") !== null;

    if (isEmpty(summary) && isEmpty(repro)) {
      // Soft-pass substantial non-English / freeform structured reports once
      // kind is already bug (label, stored kind, or prior `[Bug]:` detection).
      // Requiring the title to keep a `[Bug]:` prefix caused #545: a maintainer
      // retitle of an already detailed report was treated as empty Summary/
      // Reproduction and auto-closed.
      const canSoftPass =
        summary === null &&
        repro === null &&
        hasSubstantialStructuredContent(body);
      if (canSoftPass) {
        softPass = true;
      } else {
        reasons.push("Both Summary and Reproduction are empty.");
        guidance.push("Describe what happened and how to reproduce it.");
      }
    } else {
      // Each mapped field is required on its own — a filled Summary with an
      // empty / ellipsis Reproduction (e.g. #598) must not pass.
      if (isEmpty(summary)) {
        reasons.push("Summary is empty.");
        guidance.push("Describe what happened (the symptom or error).");
      }
      if (isEmpty(repro)) {
        reasons.push("Reproduction is empty.");
        guidance.push("List the exact steps to reproduce the problem.");
      } else if (!softPass && isTooTerseBugReproduction(repro)) {
        reasons.push("Reproduction is too vague to act on.");
        guidance.push("List exact steps, commands, and the observed failure — not only a short phrase.");
      }
    }

    // Version "Unknown" / "모름" / "idk" is never actionable, on any form.
    if (!softPass && version !== null && isUnusableVersion(version)) {
      reasons.push("Version is missing or unknown.");
      guidance.push("Report the installed `@bitkyc08/opencodex` version (for example `2.7.42`) or a commit SHA from `ocx --version`.");
    } else if (
      !softPass &&
      isNewBugForm &&
      (version === null || isEmpty(version) || isRawPlaceholder(version))
    ) {
      // New form requires Version (including when the heading was removed).
      // Legacy N/A / No response soft-pass stays only for bodies without
      // Client or integration.
      reasons.push("Version is missing.");
      guidance.push("Add your OpenCodex version so we can reproduce the environment.");
    }

    if (!softPass && isNewBugForm && os !== null && isUnusableVersion(os)) {
      reasons.push("Operating system is missing or unknown.");
      guidance.push("Add your OS name and version (for example Windows 11 24H2).");
    } else if (
      !softPass &&
      isNewBugForm &&
      (os === null || isEmpty(os) || isRawPlaceholder(os))
    ) {
      reasons.push("Operating system is missing.");
      guidance.push("Add your OS name and version (for example Windows 11 24H2).");
    }

    // Required environment fields removed after submission on bodies that are
    // not the new form (no Client or integration). Legacy reports never had
    // Version or OS fields, so null means absent, not removed. Skip when the
    // raw value is a "No response" placeholder — the old form had both fields
    // as optional. Only close when the field was actively cleared.
    if (
      !softPass &&
      !isNewBugForm &&
      version !== null &&
      os !== null &&
      isEmpty(version) &&
      isEmpty(os) &&
      !isRawPlaceholder(version) &&
      !isRawPlaceholder(os)
    ) {
      reasons.push("Version and Operating system are both missing.");
      guidance.push("Add your OpenCodex version and OS so we can reproduce the environment.");
    }

    if (!softPass) {
      const nonEmpty = [summary, repro].filter((s) => !isEmpty(s));
      if (nonEmpty.length >= 2 && allSameCanonical(nonEmpty)) {
        reasons.push("Summary and Reproduction contain the same content.");
        guidance.push("Summary should describe the symptom; Reproduction should list the exact steps.");
      }

      if (nonEmpty.length >= 1 && allRepeatTitle(nonEmpty, title)) {
        reasons.push("Summary and Reproduction merely repeat the title.");
        guidance.push("Add detail beyond the title: what you observed, what you expected, and the exact steps.");
      }

      if (nonEmpty.length > 0 && nonEmpty.every(isPlaceholder)) {
        reasons.push("Required sections contain only placeholder text.");
        guidance.push("Replace placeholder text with your actual report.");
      }
    }
  }

  if (kind === "provider-compatibility") {
    const current = extractSection(body, "Current behaviour");
    const expected = extractSection(body, "Expected behaviour");
    const repro = extractSection(body, "Minimal redacted request or reproduction");
    const response = extractSection(body, "Actual response or error");
    const docs = extractSection(body, "Upstream documentation");

    const emptyCore = [];
    if (isEmpty(current)) emptyCore.push("current behaviour");
    if (isEmpty(expected)) emptyCore.push("expected behaviour");
    // Metadata fields: provider, version, endpoint are required on the form.
    const provider = extractSection(body, "Provider or upstream service");
    const version = extractSection(body, "OpenCodex version");
    const endpoint = extractSection(body, "Endpoint or capability");
    if (provider !== null && isEmpty(provider)) emptyCore.push("provider or upstream service");
    if (version !== null && isRawPlaceholder(version) === false && isEmpty(version)) emptyCore.push("OpenCodex version");
    if (endpoint !== null && isEmpty(endpoint)) emptyCore.push("endpoint or capability");
    if (emptyCore.length > 0) {
      // Same soft-pass as bug/feature: label- or maintainer-scoped provider
      // reports often use non-English structured headings after a retitle.
      const mappedHeadingPresent =
        current !== null || expected !== null || repro !== null || response !== null || docs !== null ||
        provider !== null || version !== null || endpoint !== null;
      const canSoftPass =
        !mappedHeadingPresent &&
        hasSubstantialStructuredContent(body);
      if (canSoftPass) {
        softPass = true;
      } else {
        reasons.push(`Required sections are missing or empty: ${emptyCore.join(", ")}.`);
        guidance.push("Describe both the current and expected behaviour.");
      }
    }

    if (!softPass && !isEmpty(current) && !isEmpty(expected) && canonicalise(current) === canonicalise(expected)) {
      reasons.push("Current and expected behaviour are effectively identical.");
      guidance.push("Explain the difference between what happens now and what should happen.");
    }

    const allSections = [current, expected, repro, response].filter((s) => !isEmpty(s));
    if (!softPass && allSections.length >= 2 && allRepeatTitle(allSections, title)) {
      reasons.push("All sections merely repeat the issue title.");
      guidance.push("Add specific detail in each section.");
    }

    if (!softPass && isEmpty(repro) && isEmpty(response)) {
      reasons.push("Both the request/reproduction and the actual response/error are absent.");
      guidance.push("Include at least a minimal redacted request or the actual error output.");
    }

    if (!softPass && isEmpty(docs)) {
      reasons.push("Upstream documentation is empty without stating that no public specification exists.");
      guidance.push("Add a URL to the provider specification, or state that no public spec exists.");
    }
  }

  if (kind === "documentation") {
    const location = extractSection(body, "Documentation location");
    const problem = extractSection(body, "What is wrong or missing?");
    const expected = extractSection(body, "What should the documentation explain instead?");

    if (isEmpty(location) && isEmpty(problem)) {
      reasons.push("Documentation location and problem description are both missing.");
      guidance.push("Point to the exact documentation page and describe what is wrong.");
    }

    const nonEmpty = [location, problem, expected].filter((s) => !isEmpty(s));
    if (nonEmpty.length >= 1 && allRepeatTitle(nonEmpty, title)) {
      reasons.push("The body merely repeats the title.");
      guidance.push("Add detail: the exact URL or path, what is wrong, and what it should say.");
    }

    if (nonEmpty.length > 0 && nonEmpty.every(isPlaceholder)) {
      reasons.push("Required sections contain only placeholder text.");
      guidance.push("Replace placeholder text with the actual documentation problem.");
    }
  }

  return {
    kind,
    valid: reasons.length === 0 && !softPass,
    softPass,
    reasons,
    guidance,
  };
}

/**
 * Decide whether the bot may auto-close an invalid issue.
 *
 * Only an explicit maintainer override disables future closure enforcement.
 * A normal `active: false` state is intentionally re-armable if a later edit
 * makes the issue invalid again.
 *
 * @param {{ maintainerOverride?: boolean }|null|undefined} botState
 * @returns {boolean}
 */
function shouldEnforceClosure(botState) {
  if (botState && botState.maintainerOverride === true) return false;
  return true;
}

/**
 * Decide whether the bot may reopen a closed issue.
 *
 * @param {{ active: boolean, closedAt: string|null, stateReason: string }} botState
 * @param {{ state: string, closed_at: string|null, state_reason: string|null, closed_by?: string|null }} issue
 * @param {boolean} maintainerOverride  True when a maintainer changed the issue state after the bot.
 * @returns {boolean}
 */
function shouldReopen(botState, issue, maintainerOverride) {
  if (!botState || !botState.active) return false;
  if (issue.state !== "closed") return false;
  if (maintainerOverride) return false;
  if (issue.closed_at !== botState.closedAt) return false;
  if (issue.state_reason !== botState.stateReason) return false;
  // Only reopen if the bot itself was the last actor to close the issue.
  // A human closing it (even with the same timestamp) means intentional closure.
  if (issue.closed_by && issue.closed_by !== "github-actions[bot]") return false;
  return true;
}

/**
 * workflow_dispatch accepts a bare issue number, but GitHub reuses the same
 * number namespace for issues and pull requests. Reject PR targets before any
 * validation or mutation runs.
 *
 * @param {{ pull_request?: unknown }} issue
 * @param {number|string} issueNumber
 * @param {string} eventName
 * @returns {string|null}
 */
function rejectsWorkflowDispatchPullRequest(issue, issueNumber, eventName) {
  if (eventName !== "workflow_dispatch") return null;
  if (!issue?.pull_request) return null;
  return `#${issueNumber} is a pull request. This workflow only accepts issue numbers.`;
}

/**
 * workflow_dispatch can be started from a selected branch. Reject runs whose
 * selected ref is not the repository default branch so untrusted branch code
 * cannot drive issue mutations with issues:write.
 *
 * @param {string} eventName
 * @param {string|null|undefined} ref
 * @param {string|null|undefined} defaultBranch
 * @returns {string|null}
 */
function rejectsWorkflowDispatchNonDefaultBranch(eventName, ref, defaultBranch) {
  if (eventName !== "workflow_dispatch") return null;
  if (!defaultBranch || typeof defaultBranch !== "string") {
    return "workflow_dispatch requires repository.default_branch to be available.";
  }
  const expected = `refs/heads/${defaultBranch}`;
  if (ref !== expected) {
    return (
      `workflow_dispatch must run from the default branch (${defaultBranch}); ` +
      `selected ref was ${ref || "(empty)"}.`
    );
  }
  return null;
}

module.exports = {
  clean,
  normalise,
  canonicalise,
  stripMediaTokens,
  isMediaOnly,
  extractSection,
  resolveSection,
  detectIssueKind,
  validateIssue,
  looksLikeUntemplatedBugReport,
  shouldReopen,
  shouldEnforceClosure,
  isPlaceholderOnlyValue,
  isPlaceholder,
  isRawPlaceholder,
  isUnusableVersion,
  countWords,
  hasConcreteDetail,
  hasActionableReproductionDetail,
  labelForKind,
  KIND_TO_LABEL,
  AREA_LABELS,
  AREA_FIELD_TO_LABELS,
  mapAreaFieldToLabels,
  bodyForAreaHeuristics,
  heuristicAreaLabels,
  detectAreaLabels,
  hasSubstantialStructuredContent,
  rejectsWorkflowDispatchPullRequest,
  rejectsWorkflowDispatchNonDefaultBranch,
};
