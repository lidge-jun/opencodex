"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  clean,
  normalise,
  canonicalise,
  extractSection,
  detectIssueKind,
  shouldReopen,
  shouldEnforceClosure,
  AREA_LABELS,
  mapAreaFieldToLabels,
  detectAreaLabels,
  isPlaceholderOnlyValue,
  isPlaceholder,
  isRawPlaceholder,
  isUnusableVersion,
  rejectsWorkflowDispatchPullRequest,
  rejectsWorkflowDispatchNonDefaultBranch,
} = require("./issue-quality.cjs");

describe("detectIssueKind", () => {
  it("detects new feature form without [Feature]: prefix", () => {
    const body = [
      "### Area",
      "Proxy and routing",
      "### What are you trying to accomplish?",
      "Route requests to a fallback provider.",
      "### What prevents this today?",
      "No fallback support.",
      "### What should OpenCodex do?",
      "Fall back automatically.",
      "### Example usage or interface",
      "ocx config set routing.fallback anthropic",
    ].join("\n");
    assert.equal(detectIssueKind({ title: "Add fallback routing", body, labels: ["enhancement"] }), "feature");
  });

  it("detects legacy feature form with [Feature]: prefix", () => {
    const body = [
      "### Problem to solve",
      "I want opencodex to support streaming.",
      "### Proposed solution",
      "Add SSE passthrough.",
    ].join("\n");
    assert.equal(detectIssueKind({ title: "[Feature]: streaming support", body, labels: ["enhancement"] }), "feature");
  });

  it("detects new bug form without [Bug]: prefix", () => {
    const body = [
      "### Client or integration",
      "Codex CLI",
      "### Area",
      "Proxy and routing",
      "### Summary",
      "Proxy crashes on startup.",
      "### Reproduction",
      "1. ocx start",
      "### Version",
      "2.7.31",
      "### Operating system",
      "Windows 11",
    ].join("\n");
    assert.equal(detectIssueKind({ title: "Proxy crashes", body, labels: ["bug"] }), "bug");
  });

  it("detects legacy bug form with [Bug]: prefix", () => {
    const body = [
      "### Summary",
      "The proxy returns 502.",
      "### Reproduction",
      "Send a request to /v1/responses.",
    ].join("\n");
    assert.equal(detectIssueKind({ title: "[Bug]: 502 on responses", body, labels: ["bug"] }), "bug");
  });

  it("detects provider compatibility form", () => {
    const body = [
      "### Client or integration",
      "Codex CLI",
      "### Provider or upstream service",
      "anthropic",
      "### OpenCodex version",
      "2.7.31",
      "### Endpoint or capability",
      "/v1/messages",
      "### Current behaviour",
      "Returns 400.",
      "### Expected behaviour",
      "Returns 200 with a message.",
      "### Minimal redacted request or reproduction",
      "curl ...",
      "### Actual response or error",
      "400 Bad Request",
      "### Upstream documentation",
      "https://docs.anthropic.com/en/api/messages",
    ].join("\n");
    assert.equal(detectIssueKind({ title: "Anthropic messages 400", body, labels: ["enhancement"] }), "provider-compatibility");
  });

  it("detects documentation form", () => {
    const body = [
      "### Documentation problem type",
      "Missing documentation",
      "### Documentation location",
      "docs/providers.md",
      "### What is wrong or missing?",
      "No mention of the xai provider.",
      "### What should the documentation explain instead?",
      "How to configure xai.",
    ].join("\n");
    assert.equal(detectIssueKind({ title: "Missing xai docs", body, labels: ["documentation"] }), "documentation");
  });

  it("returns null for unrelated issue with manually applied enhancement label", () => {
    const body = "Just a random question about setup.";
    assert.equal(detectIssueKind({ title: "How do I configure?", body, labels: ["enhancement"] }), null);
  });

  it("uses stored bot kind when headings are removed", () => {
    const body = "Some edited text without headings.";
    assert.equal(detectIssueKind({ title: "My issue", body, labels: [], storedKind: "feature" }), "feature");
  });
});

describe("normalisation", () => {
  it("treats 'No response' as empty", () => {
    assert.equal(clean("No response"), "");
    assert.equal(clean("_No response_"), "");
  });

  it("treats NA and not applicable as placeholders", () => {
    assert.equal(clean("NA"), "");
    assert.equal(clean("N/A"), "");
    assert.equal(clean("_N/A_"), "");
    assert.equal(clean("NA."), "");
    assert.equal(clean("N/A."), "");
    assert.equal(clean("not applicable"), "");
    assert.equal(clean("Not applicable."), "");
    assert.equal(clean("Not available!"), "");
  });

  it("detects unusable Version stand-ins without treating them as generic placeholders", () => {
    for (const value of ["Unknown", "Uknown", "모름", "idk", "don't know"]) {
      assert.equal(isUnusableVersion(value), true, value);
      assert.equal(isPlaceholderOnlyValue(value), false, value);
    }
    for (const value of ["2.7.42", "N/A", "No response", "main@abc1234"]) {
      assert.equal(isUnusableVersion(value), false, value);
    }
  });

  it("does not treat sentences containing placeholder phrases as empty", () => {
    assert.equal(clean("This is N/A for voice mode today."), "This is N/A for voice mode today.");
    assert.equal(clean("Not applicable to Claude Code."), "Not applicable to Claude Code.");
  });

  it("shares one placeholder matcher across clean, isPlaceholder, and isRawPlaceholder", () => {
    const placeholders = [
      "No response",
      "NA",
      "N/A",
      "_N/A_",
      "NA.",
      "N/A.",
      "None",
      "Todo",
      "TBD",
      "Not applicable",
      "Not applicable.",
      "Not available!",
      "```\nN/A\n```",
      "```text\nN/A\n```",
      "```json\nNot applicable.\n```",
      "~~~text\nN/A\n~~~",
    ];
    for (const value of placeholders) {
      assert.equal(isPlaceholderOnlyValue(value), true, value);
      assert.equal(isPlaceholder(value), true, value);
      assert.equal(isRawPlaceholder(value), true, value);
      assert.equal(clean(value), "", value);
    }
    assert.equal(isPlaceholderOnlyValue("Route voice traffic to provider N/A fallback"), false);
    assert.equal(isPlaceholderOnlyValue("```text\nThe API returns N/A when no provider is configured.\n```"), false);
    assert.equal(isPlaceholderOnlyValue('```json\n{"provider":"N/A","fallback":"anthropic"}\n```'), false);
    assert.equal(isPlaceholder("use CLI"), false);
    assert.equal(isRawPlaceholder(""), false);
    assert.equal(isRawPlaceholder(null), false);
  });

  it("strips HTML comments", () => {
    assert.equal(clean("Hello <!-- hidden --> world"), "Hello  world");
    assert.equal(clean("<!--\nhidden issue text"), "");
    assert.equal(clean("<!-- hidden -->\nVisible text"), "Visible text");
  });

  it("normalises punctuation and capitalisation", () => {
    assert.equal(normalise("Hello, World!"), normalise("hello world"));
  });

  it("removes filler phrases", () => {
    const a = canonicalise("I want to add streaming support");
    const b = canonicalise("add streaming support");
    assert.equal(a, b);
  });
});

describe("extractSection", () => {
  it("extracts content between headings", () => {
    const body = "### Summary\nProxy crashes.\n### Reproduction\nRun ocx start.";
    assert.equal(extractSection(body, "Summary"), "Proxy crashes.");
    assert.equal(extractSection(body, "Reproduction"), "Run ocx start.");
  });

  it("returns null for missing sections", () => {
    assert.equal(extractSection("### Summary\nHello", "Reproduction"), null);
  });
});

describe("shouldReopen", () => {
  const baseBotState = {
    version: 2,
    active: true,
    kind: "feature",
    closedAt: "2026-07-20T10:00:00Z",
    stateReason: "not_planned",
  };

  it("allows reopen when timestamps and state match", () => {
    const issue = { state: "closed", closed_at: "2026-07-20T10:00:00Z", state_reason: "not_planned" };
    assert.equal(shouldReopen(baseBotState, issue, false), true);
  });

  it("forbids reopen when timestamp differs", () => {
    const issue = { state: "closed", closed_at: "2026-07-21T12:00:00Z", state_reason: "not_planned" };
    assert.equal(shouldReopen(baseBotState, issue, false), false);
  });

  it("forbids reopen when state reason differs", () => {
    const issue = { state: "closed", closed_at: "2026-07-20T10:00:00Z", state_reason: "completed" };
    assert.equal(shouldReopen(baseBotState, issue, false), false);
  });

  it("forbids reopen when bot state is inactive", () => {
    const inactive = { ...baseBotState, active: false };
    const issue = { state: "closed", closed_at: "2026-07-20T10:00:00Z", state_reason: "not_planned" };
    assert.equal(shouldReopen(inactive, issue, false), false);
  });

  it("returns false when issue is already open", () => {
    const issue = { state: "open", closed_at: null, state_reason: null };
    assert.equal(shouldReopen(baseBotState, issue, false), false);
  });

  it("forbids reopen on maintainer override", () => {
    const issue = { state: "closed", closed_at: "2026-07-20T10:00:00Z", state_reason: "not_planned" };
    assert.equal(shouldReopen(baseBotState, issue, true), false);
  });

  it("forbids reopen when a human closed the issue (closed_by is not the bot)", () => {
    const issue = {
      state: "closed",
      closed_at: "2026-07-20T10:00:00Z",
      state_reason: "not_planned",
      closed_by: "lidge-jun",
    };
    assert.equal(shouldReopen(baseBotState, issue, false), false);
  });

  it("allows reopen when the bot is the recorded closer", () => {
    const issue = {
      state: "closed",
      closed_at: "2026-07-20T10:00:00Z",
      state_reason: "not_planned",
      closed_by: "github-actions[bot]",
    };
    assert.equal(shouldReopen(baseBotState, issue, false), true);
  });
});

describe("shouldEnforceClosure", () => {
  it("enforces when there is no bot state yet", () => {
    assert.equal(shouldEnforceClosure(null), true);
  });

  it("enforces while the bot still owns an active closure", () => {
    assert.equal(
      shouldEnforceClosure({
        version: 2,
        active: true,
        kind: "feature",
        closedAt: "2026-07-20T10:00:00Z",
        stateReason: "not_planned",
      }),
      true,
    );
  });

  it("does not enforce after a maintainer override", () => {
    assert.equal(
      shouldEnforceClosure({
        version: 2,
        active: false,
        kind: "feature",
        closedAt: "2026-07-20T10:00:00Z",
        stateReason: "not_planned",
        maintainerOverride: true,
      }),
      false,
    );
  });

  it("still enforces after a normal active:false without maintainer override", () => {
    assert.equal(
      shouldEnforceClosure({
        version: 2,
        active: false,
        kind: "feature",
        closedAt: "2026-07-20T10:00:00Z",
        stateReason: "not_planned",
      }),
      true,
    );
  });
});

describe("rejectsWorkflowDispatchPullRequest", () => {
  it("rejects pull request numbers on workflow_dispatch", () => {
    assert.equal(
      rejectsWorkflowDispatchPullRequest({ pull_request: {} }, 423, "workflow_dispatch"),
      "#423 is a pull request. This workflow only accepts issue numbers.",
    );
  });

  it("allows issues and non-dispatch events", () => {
    assert.equal(rejectsWorkflowDispatchPullRequest({ pull_request: {} }, 423, "issues"), null);
    assert.equal(rejectsWorkflowDispatchPullRequest({}, 42, "workflow_dispatch"), null);
  });
});

describe("rejectsWorkflowDispatchNonDefaultBranch", () => {
  it("rejects workflow_dispatch runs that are not on the default branch", () => {
    assert.equal(
      rejectsWorkflowDispatchNonDefaultBranch(
        "workflow_dispatch",
        "refs/heads/fix/issue-quality-low-effort-reports",
        "main",
      ),
      "workflow_dispatch must run from the default branch (main); selected ref was refs/heads/fix/issue-quality-low-effort-reports.",
    );
  });

  it("allows default-branch dispatches and normal issue events", () => {
    assert.equal(
      rejectsWorkflowDispatchNonDefaultBranch("workflow_dispatch", "refs/heads/main", "main"),
      null,
    );
    assert.equal(
      rejectsWorkflowDispatchNonDefaultBranch(
        "issues",
        "refs/heads/fix/issue-quality-low-effort-reports",
        "main",
      ),
      null,
    );
  });
});

describe("mapAreaFieldToLabels", () => {
  it("maps canonical Area dropdown values", () => {
    assert.deepEqual(mapAreaFieldToLabels("CLI"), ["cli"]);
    assert.deepEqual(mapAreaFieldToLabels("Proxy and routing"), ["proxy"]);
    assert.deepEqual(mapAreaFieldToLabels("Dashboard"), ["gui"]);
    assert.deepEqual(mapAreaFieldToLabels("Provider adapter"), ["provider"]);
    assert.deepEqual(mapAreaFieldToLabels("Provider adapters"), ["provider"]);
    assert.deepEqual(mapAreaFieldToLabels("Authentication and account pool"), ["account-pool"]);
    assert.deepEqual(mapAreaFieldToLabels("Catalog / models"), ["catalog"]);
    assert.deepEqual(mapAreaFieldToLabels("Streaming"), ["streaming"]);
    assert.deepEqual(mapAreaFieldToLabels("Tools / MCP / web search"), ["tools"]);
    assert.deepEqual(mapAreaFieldToLabels("Installation or packaging"), ["install"]);
    assert.deepEqual(mapAreaFieldToLabels("Service lifecycle"), ["service"]);
    assert.deepEqual(mapAreaFieldToLabels("Platform (Windows / macOS / Linux)"), ["platform"]);
    assert.deepEqual(mapAreaFieldToLabels("Documentation"), []);
  });

  it("maps legacy Service lifecycle wording and ignores Other / Multiple areas", () => {
    assert.deepEqual(mapAreaFieldToLabels("Service lifecycle (config injection)"), ["service"]);
    assert.deepEqual(mapAreaFieldToLabels("Other"), []);
    assert.deepEqual(mapAreaFieldToLabels("Multiple areas"), []);
    assert.deepEqual(mapAreaFieldToLabels(""), []);
    assert.deepEqual(mapAreaFieldToLabels(null), []);
  });

  it("exposes metadata for every non-documentation area label", () => {
    for (const name of Object.keys(AREA_LABELS)) {
      assert.ok(AREA_LABELS[name].color, name);
      assert.ok(AREA_LABELS[name].description, name);
    }
  });
});

describe("detectAreaLabels", () => {
  it("applies Area mapping plus orthogonal heuristics", () => {
    const labels = detectAreaLabels({
      title: "Pool failover stalls on SSE without terminal frame",
      body: [
        "### Area",
        "Authentication and account pool",
        "### Summary",
        "Account pool failover waits forever when the upstream SSE stream ends without a terminal frame.",
      ].join("\n"),
      labels: ["bug"],
    });
    assert.ok(labels.includes("account-pool"));
    assert.ok(labels.includes("streaming"));
  });

  it("adds provider for provider-compatibility form and label", () => {
    const fromLabel = detectAreaLabels({
      title: "AgentRouter Anthropic streams can end without terminal SSE frames",
      body: "### Summary\nStream ends early.",
      labels: ["provider-compatibility"],
    });
    assert.ok(fromLabel.includes("provider"));
    assert.ok(fromLabel.includes("streaming"));

    const fromHeading = detectAreaLabels({
      title: "Custom relay rejects tool_calls",
      body: [
        "### Provider or upstream service",
        "Volcengine Ark",
        "### Current behaviour",
        "tool_calls with empty content return 400.",
      ].join("\n"),
      labels: [],
    });
    assert.ok(fromHeading.includes("provider"));
    assert.ok(fromHeading.includes("tools"));
  });

  it("runs heuristics for Multiple areas / Other without inventing per-provider labels", () => {
    const labels = detectAreaLabels({
      title: "Dashboard ACL hardening blocks management API on Windows",
      body: [
        "### Area",
        "Multiple areas",
        "### Summary",
        "Management API fails closed when icacls hardening cannot be verified.",
      ].join("\n"),
      labels: ["bug"],
    });
    assert.ok(labels.includes("gui"), `got ${labels.join(",")}`);
    assert.ok(labels.includes("platform"), `got ${labels.join(",")}`);
    assert.ok(labels.includes("proxy"), `got ${labels.join(",")}`);
    assert.equal(labels.includes("kiro"), false);
    assert.equal(labels.includes("gemini"), false);
    assert.equal(labels.includes("windows"), false);
  });

  it("does not map Documentation Area onto the documentation kind label", () => {
    const labels = detectAreaLabels({
      title: "Codex Auth UI/docs conflate usage-based switching",
      body: ["### Area", "Documentation", "### Summary", "Docs misdefine new session."].join("\n"),
      labels: ["enhancement"],
    });
    assert.equal(labels.includes("documentation"), false);
    assert.equal(labels.includes("docs"), false);
  });

  it("ignores Operating system metadata for platform heuristics", () => {
    const labels = detectAreaLabels({
      title: "Dashboard shows empty providers tab",
      body: [
        "### Area",
        "Dashboard",
        "### Summary",
        "Providers tab is blank after login.",
        "### Operating system",
        "Windows 11",
        "### Reproduction",
        "1. Open the dashboard",
      ].join("\n"),
      labels: ["bug"],
    });
    assert.ok(labels.includes("gui"));
    assert.equal(labels.includes("platform"), false);
  });

  it("uses heuristicBody translation text when Area is Other", () => {
    const labels = detectAreaLabels({
      title: "问题报告",
      body: ["### Area", "Other", "### Summary", "原始描述"].join("\n"),
      heuristicBody: [
        "### Area",
        "Other",
        "### Summary",
        "Account pool failover fails when refresh token is already used.",
      ].join("\n"),
      labels: ["bug"],
    });
    assert.ok(labels.includes("account-pool"), `got ${labels.join(",")}`);
  });

  it("matches truncated streaming wording via truncat stem", () => {
    const labels = detectAreaLabels({
      title: "Upstream streaming response truncated mid-turn",
      body: ["### Area", "Other", "### Summary", "The streaming response was truncated."].join("\n"),
      labels: ["bug"],
    });
    assert.ok(labels.includes("streaming"), `got ${labels.join(",")}`);
  });
});

describe("clean() respects fenced code (regression)", () => {
  it("keeps section text that follows a comment-like literal in a fence", () => {
    // A `<!--` inside a code sample is literal text under GFM. Stripping
    // comments before fences let it run to EOF and swallow the rest of the
    // section, so a valid issue was rejected as too vague to act on.
    const goal = [
      "```html",
      "<!-- literal unclosed-comment example",
      "```",
      "",
      "The provider catalog fails to load on startup and blocks routing.",
    ].join("\n");

    assert.ok(clean(goal).includes("provider catalog fails to load"));
  });

  it("still strips a real HTML comment outside code", () => {
    assert.equal(clean("<!-- hidden -->").trim(), "");
  });
});

describe("code-region scanning is GFM-correct and linear (regression)", () => {
  it("honors a closing fence longer than its opener", () => {
    // GFM allows the closing fence to be longer. Requiring an exact-length
    // match left the block unterminated, so the comment inside it ran to EOF
    // and swallowed the visible section below.
    const goal = ["```html", "<!-- literal example", "````", "", "The catalog fails to load."].join("\n");
    assert.ok(clean(goal).includes("The catalog fails to load."));
  });

  it("honors a code span containing a line ending", () => {
    const goal = ["`first", "second`", "", "The catalog fails to load."].join("\n");
    assert.ok(clean(goal).includes("The catalog fails to load."));
  });

  it("stays linear on adversarial input", () => {
    // The previous masker combined a variable-length delimiter capture, a lazy
    // whole-input scan and a backreference. A 60k-character body took ~10.5s
    // inside an automation trust boundary anyone can post to.
    const started = Date.now();
    clean("```html\n" + "x".repeat(60000) + "\n");
    clean("`a`".repeat(20000));
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 2000, `code-region scan took ${elapsed}ms; expected a linear scan`);
  });
});
