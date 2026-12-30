"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { detectIssueKind, validateIssue, labelForKind } = require("./issue-quality.cjs");

describe("validateIssue - provider-compatibility", () => {
  it("rejects when request and response are both absent", () => {
    const body = [
      "### Client or integration",
      "Codex CLI",
      "### Provider or upstream service",
      "mistral",
      "### OpenCodex version",
      "2.7.31",
      "### Endpoint or capability",
      "/v1/chat/completions",
      "### Current behaviour",
      "Returns 500.",
      "### Expected behaviour",
      "Returns 200.",
      "### Minimal redacted request or reproduction",
      "No response",
      "### Actual response or error",
      "No response",
      "### Upstream documentation",
      "https://docs.mistral.ai/api/",
    ].join("\n");
    const result = validateIssue({ title: "Mistral 500", body, labels: ["enhancement"] });
    assert.equal(result.kind, "provider-compatibility");
    assert.equal(result.valid, false);
  });

  it("accepts a complete provider compatibility report", () => {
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
      "Proxy strips the system field from the request.",
      "### Expected behaviour",
      "Proxy preserves the system field as documented.",
      "### Minimal redacted request or reproduction",
      "curl -X POST http://localhost:10100/v1/messages -d '{\"model\":\"claude-sonnet-4-20250514\",\"system\":\"You are helpful.\",\"messages\":[]}'",
      "### Actual response or error",
      "400: system is required",
      "### Upstream documentation",
      "https://docs.anthropic.com/en/api/messages",
    ].join("\n");
    const result = validateIssue({ title: "System field stripped", body, labels: ["enhancement"] });
    assert.equal(result.kind, "provider-compatibility");
    assert.equal(result.valid, true);
  });

  it("rejects provider compat report when provider/endpoint fields are cleared", () => {
    const body = [
      "### Client or integration",
      "Codex CLI",
      "### Provider or upstream service",
      "",
      "### OpenCodex version",
      "2.7.31",
      "### Endpoint or capability",
      "",
      "### Current behaviour",
      "Returns 400.",
      "### Expected behaviour",
      "Returns 200.",
      "### Minimal redacted request or reproduction",
      "curl ...",
      "### Actual response or error",
      "400 Bad Request",
      "### Upstream documentation",
      "https://docs.example.com",
    ].join("\n");
    const result = validateIssue({ title: "400 error", body, labels: ["provider-compatibility"] });
    assert.equal(result.kind, "provider-compatibility");
    assert.equal(result.valid, false);
    assert.ok(result.reasons.some((r) => r.includes("provider")));
  });
});

describe("validateIssue - documentation", () => {
  it("rejects an empty documentation report", () => {
    const body = [
      "### Documentation problem type",
      "Missing documentation",
      "### Documentation location",
      "No response",
      "### What is wrong or missing?",
      "No response",
      "### What should the documentation explain instead?",
      "No response",
    ].join("\n");
    const result = validateIssue({ title: "Docs", body, labels: ["documentation"] });
    assert.equal(result.kind, "documentation");
    assert.equal(result.valid, false);
  });

  it("accepts a complete documentation correction", () => {
    const body = [
      "### Documentation problem type",
      "Incorrect documentation",
      "### Documentation location",
      "https://lidge-jun.github.io/opencodex/providers/",
      "### What is wrong or missing?",
      "The page says kimi uses /v1/chat/completions but it actually uses /v1/responses.",
      "### What should the documentation explain instead?",
      "Update the endpoint to /v1/responses and add a note about the model discovery step.",
    ].join("\n");
    const result = validateIssue({ title: "Wrong kimi endpoint in docs", body, labels: ["documentation"] });
    assert.equal(result.kind, "documentation");
    assert.equal(result.valid, true);
  });
});

describe("translated feature headings and soft-pass", () => {
  it("accepts Goal / Problem + Expected behaviour as a valid feature", () => {
    const body = [
      "### Goal / Problem",
      "Codex App rejects image paste for noVisionModels before the vision sidecar can run.",
      "### Expected behaviour",
      "Catalog should advertise image input when the vision sidecar covers the model.",
      "### Environment",
      "opencodex 2.7.36 on macOS with Codex App.",
    ].join("\n");
    const result = validateIssue({
      title: "[Feature]: Auto-advertise image inputModalities for noVisionModels",
      body,
      labels: [],
    });
    assert.equal(result.kind, "feature");
    assert.equal(result.valid, true, `Expected valid but got: ${result.reasons.join("; ")}`);
    assert.equal(result.softPass, false);
  });

  it("soft-passes [Feature]: with rich custom headings outside the alias map", () => {
    const body = [
      "### Concrete user workflow that fails",
      "User pastes an image in Codex App while a text-only routed model is selected and the App blocks upload.",
      "### Why this matters",
      "Vision sidecar is advertised but never reached from the App client path.",
      "### Verification",
      "Same proxy config works end-to-end in Claude Code with the sidecar describing the image.",
    ].join("\n");
    const result = validateIssue({
      title: "[Feature]: Vision sidecar unusable from Codex App",
      body,
      labels: [],
    });
    assert.equal(result.kind, "feature");
    assert.equal(result.softPass, true);
    assert.equal(result.valid, false);
  });

  it("soft-passes retitled feature reports that drop the [Feature]: prefix", () => {
    const body = [
      "### Concrete user workflow that fails",
      "User pastes an image in Codex App while a text-only routed model is selected and the App blocks upload.",
      "### Why this matters",
      "Vision sidecar is advertised but never reached from the App client path.",
      "### Verification",
      "Same proxy config works end-to-end in Claude Code with the sidecar describing the image.",
    ].join("\n");
    const result = validateIssue({
      title: "Vision sidecar unusable from Codex App",
      body,
      labels: ["enhancement"],
      storedKind: "feature",
    });
    assert.equal(result.kind, "feature");
    assert.equal(result.softPass, true);
  });

  it("soft-passes retitled bug reports with substantial non-English structure (#545)", () => {
    // Maintainer retitle removed `[Bug]:`; Korean structured body has no English
    // Summary/Reproduction headings but is clearly actionable.
    const body = [
      "## 환경",
      "- opencodex 2.7.41 (launchd, port 10100)",
      "- Claude Desktop 3P + Anthropic OAuth (Pro/Max)",
      "- Auto Mode classifier model = `claude-sonnet-5`",
      "",
      "## 증상",
      "Auto Mode classifier requests truncate at outputTokens=64 with max_output_tokens,",
      "then retry the same payload up to 5 times. Dashboard previously showed 502.",
      "",
      "## 재현",
      "1. `ocx login anthropic` and enable Claude Desktop 3P gateway key mode",
      "2. Enable Auto Mode and trigger a tool permission classifier turn",
      "3. Observe five identical 64-token incomplete terminals for one approval",
      "",
      "## 증거",
      "Inbound+outbound correlated captures show max_tokens:64 and stop_sequences preserved.",
    ].join("\n");
    const result = validateIssue({
      title: "Claude Desktop 3P Auto Mode classifier retries after 64-token Anthropic OAuth outputs",
      body,
      labels: ["bug", "provider-compatibility"],
      storedKind: "bug",
    });
    assert.equal(result.kind, "bug");
    assert.equal(result.softPass, true, `Expected soft-pass but got: ${result.reasons.join("; ")}`);
    assert.equal(result.valid, false);
  });

  it("does not soft-pass a single arbitrary rich heading (Codex #564)", () => {
    const result = validateIssue({
      title: "Something broke after upgrade",
      body: [
        "## Notes",
        "x".repeat(80),
      ].join("\n"),
      labels: ["bug"],
      storedKind: "bug",
    });
    assert.equal(result.kind, "bug");
    assert.equal(result.softPass, false);
    assert.equal(result.valid, false);
    assert.match(result.reasons.join(" "), /Summary and Reproduction are empty/);
  });

  it("does not soft-pass provider reports that only fill mapped metadata headings", () => {
    const result = validateIssue({
      title: "Provider X fails on Responses",
      body: [
        "### Provider or upstream service",
        "custom-openai-compatible gateway hosted on our internal mesh",
        "### OpenCodex version",
        "2.7.41",
        "### Endpoint or capability",
        "`POST /v1/responses` with streaming tool calls",
        "## Extra notes",
        "We see intermittent 502s after rotating the upstream API key for this gateway.",
      ].join("\n"),
      labels: ["provider-compatibility"],
      storedKind: "provider-compatibility",
    });
    assert.equal(result.kind, "provider-compatibility");
    assert.equal(result.softPass, false);
    assert.equal(result.valid, false);
    assert.match(result.reasons.join(" "), /current behaviour|expected behaviour/i);
  });

  it("still rejects empty [Feature]: bodies", () => {
    const result = validateIssue({
      title: "[Feature]: do something cool",
      body: "please add this",
      labels: [],
    });
    assert.equal(result.kind, "feature");
    assert.equal(result.valid, false);
    assert.equal(result.softPass, false);
  });

  it("does not treat a title containing problem as a bug", () => {
    assert.equal(
      detectIssueKind({
        title: "Problem with documentation wording",
        body: "The docs are confusing about install.",
        labels: [],
      }),
      null,
    );
  });

  it("does not soft-pass long unstructured bodies without headings", () => {
    const result = validateIssue({
      title: "[Feature]: please add thing",
      body: "x".repeat(250),
      labels: [],
    });
    assert.equal(result.kind, "feature");
    assert.equal(result.softPass, false);
    assert.equal(result.valid, false);
  });

  it("does not classify Expected behaviour + Example as feature without a feature hint", () => {
    assert.equal(
      detectIssueKind({
        title: "Something broke in the proxy",
        body: [
          "### Expected behaviour",
          "Proxy should return 200.",
          "### Example",
          "curl localhost:10100/v1/responses",
        ].join("\n"),
        labels: [],
      }),
      null,
    );
  });

  it("classifies alias headings as feature when a goal heading is present", () => {
    assert.equal(
      detectIssueKind({
        title: "Advertise image input for sidecar models",
        body: [
          "### Goal / Problem",
          "App blocks images before the sidecar runs.",
          "### Expected behaviour",
          "Catalog should advertise image input.",
        ].join("\n"),
        labels: [],
      }),
      "feature",
    );
  });

  it("lets a strong bug form override a stale stored feature kind", () => {
    const result = validateIssue({
      title: "Crash on start",
      body: [
        "### Client or integration",
        "Codex CLI",
        "### Summary",
        "Proxy segfaults on ARM64 when streaming is enabled.",
        "### Reproduction",
        "ocx start on Raspberry Pi 4, send any streaming request.",
        "### Version",
        "2.7.36",
        "### Operating system",
        "Linux",
      ].join("\n"),
      labels: ["bug"],
      storedKind: "feature",
    });
    assert.equal(result.kind, "bug");
    assert.equal(result.valid, true, `Expected valid bug but got: ${result.reasons.join("; ")}`);
  });

  it("accepts US spelling Expected behavior as a behaviour alias", () => {
    const result = validateIssue({
      title: "[Feature]: Auto-advertise image inputModalities",
      body: [
        "### Goal / Problem",
        "App blocks images before the vision sidecar can run.",
        "### Expected behavior",
        "Catalog should advertise image input when the sidecar covers the model.",
      ].join("\n"),
      labels: [],
    });
    assert.equal(result.kind, "feature");
    assert.equal(result.valid, true, `Expected valid but got: ${result.reasons.join("; ")}`);
  });

  it("does not treat enhancement + non-goal aliases as a feature detect hit", () => {
    assert.equal(
      detectIssueKind({
        title: "Something odd in the proxy",
        body: [
          "### Current limitation",
          "No fallback provider today for upstream 5xx responses.",
          "### Expected behaviour",
          "Auto failover to a backup provider.",
        ].join("\n"),
        labels: ["enhancement"],
      }),
      null,
    );
  });

  it("does not let a weak title-prefix detection override stored documentation kind", () => {
    assert.equal(
      detectIssueKind({
        title: "[Feature]: rewrite the docs",
        body: "Still working on the write-up.",
        labels: [],
        storedKind: "documentation",
      }),
      "documentation",
    );
  });
});

describe("labelForKind", () => {
  it("maps kinds to triage labels", () => {
    assert.equal(labelForKind("bug"), "bug");
    assert.equal(labelForKind("feature"), "enhancement");
    assert.equal(labelForKind("documentation"), "documentation");
    assert.equal(labelForKind("provider-compatibility"), "provider-compatibility");
    assert.equal(labelForKind(null), null);
    assert.equal(labelForKind("unknown"), null);
  });
});
