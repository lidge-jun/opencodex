"use strict";

const { extractSection } = require("./issue-quality-markdown.cjs");

const FEATURE_NEW_HEADINGS = [
  "What are you trying to accomplish?",
  "What prevents this today?",
  "What should OpenCodex do?",
];
const FEATURE_LEGACY_HEADINGS = ["Problem to solve", "Proposed solution"];
const FEATURE_GOAL_HEADINGS = [
  "What are you trying to accomplish?",
  "Goal / Problem",
  "Goal/Problem",
  "Problem to solve",
];
const FEATURE_BLOCKER_HEADINGS = [
  "What prevents this today?",
  "Current limitation",
  "Current workaround",
];
const FEATURE_BEHAVIOUR_HEADINGS = [
  "What should OpenCodex do?",
  "Expected behaviour",
  "Expected behavior",
  "Proposed solution",
];
const FEATURE_EXAMPLE_HEADINGS = [
  "Example usage or interface",
  "Example usage",
  "Example",
];
const FEATURE_ALIAS_DETECT_HEADINGS = [
  "Goal / Problem",
  "Goal/Problem",
  "Expected behaviour",
  "Expected behavior",
  "Current limitation",
  "Current workaround",
  "Example usage",
  // Intentionally omit bare "Example" — too common in freeform/bug reports.
];
const BUG_LEGACY_HEADINGS = ["Summary", "Reproduction"];
const PROVIDER_HEADINGS = [
  "Provider or upstream service",
  "Endpoint or capability",
  "Current behaviour",
  "Expected behaviour",
];
const DOCS_HEADINGS = [
  "Documentation problem type",
  "Documentation location",
  "What is wrong or missing?",
];

const KIND_TO_LABEL = {
  bug: "bug",
  feature: "enhancement",
  documentation: "documentation",
  "provider-compatibility": "provider-compatibility",
};

/**
 * Orthogonal product-area labels (additive beside kind/process labels).
 * Colors/descriptions are used when the workflow ensures labels exist.
 */
const AREA_LABELS = {
  provider: {
    color: "1D76DB",
    description: "Provider adapters, OpenAI-compat presets, upstream API quirks",
  },
  "account-pool": {
    color: "5319E7",
    description: "OAuth, credentials, Codex pool, quota, failover, plans",
  },
  catalog: {
    color: "006B75",
    description: "Model catalog, slugs, visibility, routed entries",
  },
  gui: {
    color: "D93F0B",
    description: "Dashboard, tray, settings UI",
  },
  cli: {
    color: "FBCA04",
    description: "CLI, config inject, packaging flags",
  },
  proxy: {
    color: "0E8A16",
    description: "HTTP proxy, routing, reverse-proxy / management auth",
  },
  platform: {
    color: "BFDADC",
    description: "OS/service/tray/ACL (Windows-heavy, not Windows-only)",
  },
  streaming: {
    color: "C5DEF5",
    description: "SSE, WebSocket, terminal stream frames",
  },
  tools: {
    color: "F9D0C4",
    description: "tool_calls, MCP, web-search / sidecar tools",
  },
  install: {
    color: "EDEDED",
    description: "Installation or packaging",
  },
  service: {
    color: "EDEDED",
    description: "Service lifecycle (WinSW/launchd/scheduler)",
  },
};

/** Canonical Area dropdown text → area label(s). Keys are lowercased. */
const AREA_FIELD_TO_LABELS = {
  cli: ["cli"],
  "proxy and routing": ["proxy"],
  dashboard: ["gui"],
  "provider adapter": ["provider"],
  "provider adapters": ["provider"],
  "authentication and account pool": ["account-pool"],
  "catalog / models": ["catalog"],
  streaming: ["streaming"],
  "tools / mcp / web search": ["tools"],
  "installation or packaging": ["install"],
  "service lifecycle": ["service"],
  "service lifecycle (config injection)": ["service"],
  "platform (windows / macos / linux)": ["platform"],
  // Do not map to kind label `documentation` — that collides with labelBasedKind
  // when a feature/bug form picks Area: Documentation. Docs form already seeds
  // the kind label; Area selection alone does not add an area tag.
  documentation: [],
  // No dedicated label; heuristics still run in detectAreaLabels.
  "multiple areas": [],
  other: [],
};

/** Body headings used for area heuristics (excludes Environment / OS metadata). */
const AREA_HEURISTIC_BODY_HEADINGS = [
  "Summary",
  "Reproduction",
  "What are you trying to accomplish?",
  "What prevents this today?",
  "What should OpenCodex do?",
  "Example usage or interface",
  "Current behaviour",
  "Expected behaviour",
  "Minimal redacted request or reproduction",
  "What is wrong or missing?",
  "Documentation problem type",
  "Documentation location",
];

/**
 * Heuristic rules. `scope: "title"` avoids false hits from template Environment /
 * OS fields in the body; `scope: "full"` is for distinctive technical tokens.
 */
const AREA_HEURISTICS = [
  {
    label: "account-pool",
    scope: "full",
    re: /\b(oauth|reauth|needsreauth|account pool|codex.?auth|auto[- ]?switch|account failover|refresh token|plan_type|chatgpt[- ]account|reset credit)\b/i,
  },
  {
    label: "account-pool",
    scope: "title",
    re: /\b(quota|failover|pool account|account switch)\b/i,
  },
  {
    label: "catalog",
    scope: "full",
    re: /\b(model catalog|opencodex-catalog|model list|model visibility|virtual model|routed (catalog|entries|slug)|model slug)\b/i,
  },
  {
    label: "catalog",
    scope: "title",
    re: /\bcatalog\b/i,
  },
  {
    label: "gui",
    scope: "title",
    re: /\b(dashboard|\bgui\b|tray|sidebar|settings (page|tab|ui))\b/i,
  },
  {
    label: "cli",
    scope: "title",
    re: /\b(ocx\b|config\.toml|config inject)\b/i,
  },
  {
    label: "proxy",
    scope: "full",
    re: /\b(reverse[- ]proxy|management api|admin[- ]token|\/api\/\*|bind(s)? the (old )?port)\b/i,
  },
  {
    label: "proxy",
    scope: "title",
    re: /\b(reverse[- ]proxy|management api|admin[- ]token)\b/i,
  },
  {
    label: "platform",
    scope: "full",
    re: /\b(winsw|launchd|schtasks|icacls|windows-latest|tray host|scheduler backend)\b/i,
  },
  {
    label: "platform",
    scope: "title",
    re: /\b(\[windows\]|\[macos\]|windows|macos|darwin|win32|wsl)\b/i,
  },
  {
    label: "streaming",
    scope: "full",
    re: /\b(sse|websocket|\bws\b|stream(ing)?\b.{0,40}\btruncat\w*|stream(ing)?\b.{0,40}\bterminal\b|terminal (sse )?frame|without a terminal)\b/i,
  },
  {
    label: "tools",
    scope: "full",
    re: /\b(tool_calls?|tool[- ]calls?|\bmcp\b|web[- ]search|tool[- ]recall)\b/i,
  },
  {
    label: "install",
    scope: "full",
    re: /\b(npm (global )?install|packaging|release asset|npx ocx)\b/i,
  },
  {
    label: "service",
    scope: "full",
    re: /\b(ocx service|winsw|scheduler backend|launchd service)\b/i,
  },
  {
    label: "provider",
    scope: "full",
    re: /\b(provider adapter|openai[- ]compatible|provider[- ]compat|adapter quirk|built[- ]in provider|provider preset)\b/i,
  },
  {
    label: "provider",
    scope: "title",
    re: /\b(\[provider\]|provider compat|openai[- ]compatible)\b/i,
  },
];

/**
 * Map a detected issue kind to its triage label. Returns null when unknown.
 */
function labelForKind(kind) {
  if (!kind || typeof kind !== "string") return null;
  return KIND_TO_LABEL[kind] || null;
}

function mapAreaFieldToLabels(areaText) {
  if (typeof areaText !== "string") return [];
  const key = areaText.replace(/\s+/g, " ").trim().toLowerCase();
  if (!key) return [];
  return AREA_FIELD_TO_LABELS[key] ? [...AREA_FIELD_TO_LABELS[key]] : [];
}

// Exclude operating system, version and checklist metadata shared by unrelated reports.
function bodyForAreaHeuristics(body) {
  if (typeof body !== "string" || !body.trim()) return "";
  const parts = [];
  for (const heading of AREA_HEURISTIC_BODY_HEADINGS) {
    const section = extractSection(body, heading);
    if (section) parts.push(section);
  }
  return parts.join("\n\n");
}

function heuristicAreaLabels(title, body) {
  const titleText = title || "";
  const fullText = `${titleText}\n${body || ""}`;
  const seen = new Set();
  const out = [];
  for (const { label, re, scope } of AREA_HEURISTICS) {
    const text = scope === "title" ? titleText : fullText;
    if (!re.test(text) || seen.has(label)) continue;
    seen.add(label);
    out.push(label);
  }
  return out;
}

function detectAreaLabels(issue) {
  const title = typeof issue?.title === "string" ? issue.title : "";
  const body = typeof issue?.body === "string" ? issue.body : "";
  const labels = Array.isArray(issue?.labels) ? issue.labels : [];
  const heuristicSource = typeof issue?.heuristicBody === "string" ? issue.heuristicBody : body;

  const areaSection = extractSection(body, "Area");
  const fromArea = mapAreaFieldToLabels(areaSection);
  const fromHeur = heuristicAreaLabels(title, bodyForAreaHeuristics(heuristicSource));
  const fromForm = [];
  if (labels.includes("provider-compatibility")) fromForm.push("provider");
  // Provider-compat form uses this heading instead of Area.
  if (extractSection(body, "Provider or upstream service") !== null) {
    fromForm.push("provider");
  }

  const seen = new Set();
  const out = [];
  for (const label of [...fromArea, ...fromForm, ...fromHeur]) {
    if (!label || seen.has(label)) continue;
    if (!AREA_LABELS[label]) continue;
    seen.add(label);
    out.push(label);
  }
  return out;
}

function countHeadings(body, headings) {
  let n = 0;
  for (const h of headings) {
    if (extractSection(body, h) !== null) n++;
  }
  return n;
}

function detectIssueKindFromContent(issue) {
  const { title = "", body = "", labels = [] } = issue;
  const titleLower = title.toLowerCase();

  // Provider compatibility: distinct headings.
  if (countHeadings(body, PROVIDER_HEADINGS) >= 3) return "provider-compatibility";

  // Documentation: distinct headings.
  if (countHeadings(body, DOCS_HEADINGS) >= 2) return "documentation";

  // New feature form: at least 2 of the 3 core headings.
  if (countHeadings(body, FEATURE_NEW_HEADINGS) >= 2) return "feature";

  // Translated / alternate feature headings (e.g. after issue-triage).
  // Require a feature-specific goal heading so common headings like
  // "Expected behaviour" cannot reclassify bug/freeform reports as features.
  // ([Feature]: prefix and enhancement labels are handled elsewhere.)
  if (
    countHeadings(body, FEATURE_ALIAS_DETECT_HEADINGS) >= 2 &&
    countHeadings(body, FEATURE_GOAL_HEADINGS) >= 1
  ) {
    return "feature";
  }

  // New bug form: Client or integration + Summary + Reproduction.
  if (
    extractSection(body, "Client or integration") !== null &&
    extractSection(body, "Summary") !== null &&
    extractSection(body, "Reproduction") !== null
  ) {
    return "bug";
  }

  // Legacy feature form: title prefix or old headings.
  if (titleLower.startsWith("[feature]:") || countHeadings(body, FEATURE_LEGACY_HEADINGS) >= 2) {
    return "feature";
  }

  // Legacy bug form: title prefix or old headings (Summary + Reproduction).
  if (titleLower.startsWith("[bug]:") || countHeadings(body, BUG_LEGACY_HEADINGS) >= 2) {
    // Only classify as bug when there is supporting evidence (label or prefix)
    // to avoid false positives on generic issues that happen to have those words.
    if (titleLower.startsWith("[bug]:") || labels.includes("bug")) return "bug";
  }

  return null;
}

/**
 * True when body evidence for `kind` is a full structured form, not merely a
 * title prefix or leftover label. Used to decide whether detected kind may
 * override a stored bot kind.
 */
function hasStrongKindEvidence(kind, issue) {
  const { body = "" } = issue;
  switch (kind) {
    case "provider-compatibility":
      return countHeadings(body, PROVIDER_HEADINGS) >= 3;
    case "documentation":
      return countHeadings(body, DOCS_HEADINGS) >= 2;
    case "feature":
      return (
        countHeadings(body, FEATURE_NEW_HEADINGS) >= 2 ||
        countHeadings(body, FEATURE_LEGACY_HEADINGS) >= 2 ||
        (countHeadings(body, FEATURE_ALIAS_DETECT_HEADINGS) >= 2 &&
          countHeadings(body, FEATURE_GOAL_HEADINGS) >= 1)
      );
    case "bug":
      return (
        extractSection(body, "Client or integration") !== null &&
        extractSection(body, "Summary") !== null &&
        extractSection(body, "Reproduction") !== null
      );
    default:
      return false;
  }
}

// A stored kind wins unless the current template provides strong evidence of a change.
function detectIssueKind(issue) {
  const { storedKind } = issue;
  const detected = detectIssueKindFromContent(issue);

  if (storedKind) {
    if (
      detected &&
      detected !== storedKind &&
      hasStrongKindEvidence(detected, issue)
    ) {
      return detected;
    }
    return storedKind;
  }

  return detected;
}

module.exports = {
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
};
