"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { detectIssueKind, validateIssue, looksLikeUntemplatedBugReport } = require("./issue-quality.cjs");

describe("validateIssue - bug", () => {
  it("rejects an empty bug report", () => {
    const body = [
      "### Client or integration",
      "Codex CLI",
      "### Area",
      "CLI",
      "### Summary",
      "No response",
      "### Reproduction",
      "No response",
      "### Version",
      "No response",
      "### Operating system",
      "No response",
    ].join("\n");
    const result = validateIssue({ title: "Bug", body, labels: ["bug"] });
    assert.equal(result.kind, "bug");
    assert.equal(result.valid, false);
  });

  it("rejects a bug with Summary filled but Reproduction empty", () => {
    const body = [
      "### Client or integration",
      "Codex CLI",
      "### Area",
      "CLI",
      "### Summary",
      "The 'gpt-5.6-sol' model is not supported when using Codex with a ChatGPT account.",
      "### Reproduction",
      "No response",
      "### Version",
      "2.7.42",
      "### Operating system",
      "macOS",
    ].join("\n");
    const result = validateIssue({ title: "Open Codex Error", body, labels: ["bug"] });
    assert.equal(result.kind, "bug");
    assert.equal(result.valid, false);
    assert.ok(result.reasons.some((r) => /Reproduction is empty/i.test(r)));
    assert.ok(!result.reasons.some((r) => /Summary is empty/i.test(r)));
  });

  it("rejects a bug whose Reproduction is only an ellipsis (#598)", () => {
    const body = [
      "### Client or integration",
      "Codex CLI",
      "### Area",
      "CLI",
      "### Summary",
      "{\"detail\":\"The 'gpt-5.6-sol' model is not supported when using Codex with a ChatGPT account.\"}",
      "### Reproduction",
      "...",
      "### Version",
      "2.7.42",
      "### Operating system",
      "mac os",
    ].join("\n");
    const result = validateIssue({ title: "Open Codex Error", body, labels: ["bug"] });
    assert.equal(result.kind, "bug");
    assert.equal(result.valid, false);
    assert.ok(result.reasons.some((r) => /Reproduction is empty/i.test(r)));
  });

  it("rejects a bug with Reproduction filled but Summary empty", () => {
    const body = [
      "### Client or integration",
      "Codex CLI",
      "### Area",
      "CLI",
      "### Summary",
      "",
      "### Reproduction",
      "1. Run ocx start\n2. Send a request",
      "### Version",
      "2.7.42",
      "### Operating system",
      "macOS",
    ].join("\n");
    const result = validateIssue({ title: "Crash", body, labels: ["bug"] });
    assert.equal(result.kind, "bug");
    assert.equal(result.valid, false);
    assert.ok(result.reasons.some((r) => /Summary is empty/i.test(r)));
  });

  it("accepts a terse real crash report", () => {
    const body = [
      "### Client or integration",
      "Codex CLI",
      "### Area",
      "Proxy and routing",
      "### Summary",
      "Proxy segfaults on ARM64 when streaming is enabled.",
      "### Reproduction",
      "ocx start on Raspberry Pi 4, send any streaming request.",
      "### Version",
      "2.7.30",
      "### Operating system",
      "Debian 12 aarch64",
      "### Logs or error output",
      "```",
      "SIGSEGV at 0x0000 in bun_runtime",
      "```",
    ].join("\n");
    const result = validateIssue({ title: "Segfault on ARM64 streaming", body, labels: ["bug"] });
    assert.equal(result.kind, "bug");
    assert.equal(result.valid, true);
  });

  it("accepts a valid legacy bug report without version/OS headings", () => {
    const body = [
      "### Summary",
      "The proxy crashes when streaming is enabled.",
      "### Reproduction",
      "Run ocx start and send a streaming request.",
    ].join("\n");
    const result = validateIssue({ title: "[Bug]: crash on streaming", body, labels: ["bug"] });
    assert.equal(result.kind, "bug");
    assert.equal(result.valid, true, `Expected valid but got reasons: ${result.reasons.join(", ")}`);
  });

  it("accepts a legacy bug with _No response_ in old optional env fields", () => {
    const body = [
      "### Summary",
      "Proxy crashes on startup.",
      "### Reproduction",
      "Run ocx start.",
      "### Version",
      "_No response_",
      "### OS",
      "_No response_",
    ].join("\n");
    const result = validateIssue({ title: "[Bug]: crash", body, labels: ["bug"] });
    assert.equal(result.kind, "bug");
    assert.equal(result.valid, true, `Expected valid but got: ${result.reasons.join(", ")}`);
  });

  it("accepts a legacy bug with N/A-style placeholders in Version and Operating system", () => {
    for (const placeholder of ["N/A", "NA", "Not applicable.", "Not available!"]) {
      const body = [
        "### Summary",
        "Proxy crashes on startup when streaming is enabled.",
        "### Reproduction",
        "Run ocx start and send any streaming request.",
        "### Version",
        placeholder,
        "### Operating system",
        placeholder,
      ].join("\n");
      const result = validateIssue({ title: "[Bug]: crash", body, labels: ["bug"] });
      assert.equal(result.kind, "bug");
      assert.equal(
        result.valid,
        true,
        `Expected legacy env placeholder "${placeholder}" to remain valid, got: ${result.reasons.join(", ")}`,
      );
      assert.ok(!result.reasons.some((r) => r.includes("Version")));
    }
  });

  it("rejects a new-form bug where env fields were actively cleared", () => {
    const body = [
      "### Client or integration",
      "Codex CLI",
      "### Summary",
      "Proxy crashes.",
      "### Reproduction",
      "Run ocx start.",
      "### Version",
      "",
      "### Operating system",
      "",
    ].join("\n");
    const result = validateIssue({ title: "Crash", body, labels: ["bug"] });
    assert.equal(result.kind, "bug");
    assert.equal(result.valid, false);
    assert.ok(result.reasons.some((r) => r.includes("Version")));
  });

  it("rejects unknown / don't-know Version values (#624)", () => {
    const versions = [
      "Unknown",
      "Uknown",
      "unkown",
      "Don't know",
      "dont know",
      "idk",
      "모름",
      "잘 모름",
      "?",
      "???",
    ];
    for (const version of versions) {
      const body = [
        "### Client or integration",
        "Codex CLI",
        "### Area",
        "CLI",
        "### Summary",
        "The OpenCodex proxy keeps dropping the Codex CLI connection mid-request.",
        "### Reproduction",
        "1. ocx start --port 10100",
        "2. Send any Codex CLI request through the proxy",
        "3. Observe the connection drop",
        "### Version",
        version,
        "### Operating system",
        "Windows 11",
      ].join("\n");
      const result = validateIssue({
        title: "Unexpected interruption continues to occur",
        body,
        labels: ["bug"],
      });
      assert.equal(result.kind, "bug");
      assert.equal(
        result.valid,
        false,
        `Expected unusable Version "${version}" to be invalid, got: ${result.reasons.join("; ")}`,
      );
      assert.ok(
        result.reasons.some((r) => /Version/i.test(r) && /unknown|missing/i.test(r)),
        `Expected Version unknown/missing reason for "${version}", got: ${result.reasons.join("; ")}`,
      );
    }
  });

  it("rejects issue #624-style low-effort new-form bug", () => {
    const body = [
      "### Client or integration",
      "Codex CLI",
      "### Area",
      "CLI",
      "### Summary",
      "CLI로 확인해봤는데 오픈코덱스 프록시가 중간에 자꾸 연결이 끊어져서 그런거라고 합니다.",
      "",
      "수정 바랍니다.",
      "### Reproduction",
      "예기치않게중단됨",
      "### Version",
      "모름",
      "### Operating system",
      "윈11",
      "### Provider and model",
      "_No response_",
      "### Logs or error output",
      "```shell",
      "",
      "```",
    ].join("\n");
    const result = validateIssue({
      title: "Unexpected interruption continues to occur",
      body,
      labels: ["bug"],
    });
    assert.equal(result.kind, "bug");
    assert.equal(result.valid, false);
    assert.ok(result.reasons.some((r) => /Version/i.test(r)));
    assert.ok(result.reasons.some((r) => /Reproduction/i.test(r) && /vague|empty/i.test(r)));
  });

  it("rejects a new-form bug with a usable Version but placeholder OS", () => {
    const body = [
      "### Client or integration",
      "Codex CLI",
      "### Area",
      "CLI",
      "### Summary",
      "Proxy returns 502 when streaming is enabled on Windows.",
      "### Reproduction",
      "1. ocx start",
      "2. Send a streaming /v1/responses request",
      "### Version",
      "2.7.42",
      "### Operating system",
      "No response",
    ].join("\n");
    const result = validateIssue({ title: "Streaming 502", body, labels: ["bug"] });
    assert.equal(result.kind, "bug");
    assert.equal(result.valid, false);
    assert.ok(result.reasons.some((r) => /Operating system/i.test(r)));
  });

  it("rejects a new-form bug when the Version heading was removed", () => {
    const body = [
      "### Client or integration",
      "Codex CLI",
      "### Area",
      "CLI",
      "### Summary",
      "Proxy returns 502 when streaming is enabled on Windows.",
      "### Reproduction",
      "1. ocx start",
      "2. Send a streaming /v1/responses request",
      "### Operating system",
      "Windows 11",
    ].join("\n");
    const result = validateIssue({ title: "Streaming 502", body, labels: ["bug"] });
    assert.equal(result.kind, "bug");
    assert.equal(result.valid, false);
    assert.ok(result.reasons.some((r) => /Version/i.test(r) && /missing/i.test(r)));
  });

  it("rejects a new-form bug when the Operating system heading was removed", () => {
    const body = [
      "### Client or integration",
      "Codex CLI",
      "### Area",
      "CLI",
      "### Summary",
      "Proxy returns 502 when streaming is enabled on Windows.",
      "### Reproduction",
      "1. ocx start",
      "2. Send a streaming /v1/responses request",
      "### Version",
      "2.7.42",
    ].join("\n");
    const result = validateIssue({ title: "Streaming 502", body, labels: ["bug"] });
    assert.equal(result.kind, "bug");
    assert.equal(result.valid, false);
    assert.ok(result.reasons.some((r) => /Operating system/i.test(r) && /missing/i.test(r)));
  });

  it("rejects a new-form bug whose Reproduction is only a vague phrase", () => {
    const body = [
      "### Client or integration",
      "Codex CLI",
      "### Area",
      "CLI",
      "### Summary",
      "The OpenCodex proxy keeps dropping the Codex CLI connection mid-request.",
      "### Reproduction",
      "Unexpected interruption",
      "### Version",
      "2.7.42",
      "### Operating system",
      "Windows 11",
    ].join("\n");
    const result = validateIssue({
      title: "Unexpected interruption continues to occur",
      body,
      labels: ["bug"],
    });
    assert.equal(result.kind, "bug");
    assert.equal(result.valid, false);
    assert.ok(result.reasons.some((r) => /Reproduction/i.test(r) && /vague/i.test(r)));
  });

  it("rejects a #977-shaped bug with product keywords but no actionable reproduction", () => {
    const body = [
      "### Client or integration",
      "Other",
      "### Area",
      "Proxy and routing",
      "### Summary",
      "I want to work with deepseek in VSCode, but it dont reply,just thinking",
      "### Reproduction",
      "1.choose model deepseek",
      "2.send a message in codex plugin",
      "### Version",
      "2.10.0",
      "### Operating system",
      "Ubuntu 24.04",
      "### Provider and model",
      "deepseek",
    ].join("\n");
    const result = validateIssue({
      title: "Dont work in VSCode Codex plugin",
      body,
      labels: ["bug", "proxy"],
    });
    assert.equal(result.kind, "bug");
    assert.equal(result.valid, false);
    assert.ok(
      result.reasons.some((r) => /Reproduction/i.test(r) && /vague/i.test(r)),
      `Expected a vague Reproduction reason, got: ${result.reasons.join("; ")}`,
    );
    assert.ok(
      result.guidance.some((g) => /commands|steps/i.test(g)),
      `Expected reproduction guidance, got: ${result.guidance.join("; ")}`,
    );
  });

  it("rejects unknown Operating system stand-ins on the new bug form", () => {
    const body = [
      "### Client or integration",
      "Codex CLI",
      "### Area",
      "CLI",
      "### Summary",
      "The OpenCodex proxy keeps dropping the Codex CLI connection mid-request.",
      "### Reproduction",
      "1. ocx start --port 10100",
      "2. Send any Codex CLI request through the proxy",
      "3. Observe the connection drop",
      "### Version",
      "2.7.42",
      "### Operating system",
      "Unknown",
    ].join("\n");
    const result = validateIssue({
      title: "Unexpected interruption continues to occur",
      body,
      labels: ["bug"],
    });
    assert.equal(result.kind, "bug");
    assert.equal(result.valid, false);
    assert.ok(result.reasons.some((r) => /Operating system/i.test(r)));
  });
});

describe("validateIssue - freeform / non-template", () => {
  it("rejects a plain freeform body that previously skipped validation", () => {
    const result = validateIssue({
      title: "How do I configure?",
      body: "Just a random question about setup.",
      labels: [],
    });
    assert.equal(result.kind, null);
    assert.equal(result.valid, false);
    assert.equal(result.softPass, false);
    assert.ok(result.reasons.some((r) => /recognized issue template/i.test(r)));
    assert.ok(result.guidance.some((g) => /Bug report|Feature request/i.test(g)));
  });

  it("rejects a #521-shaped Description/Reproduction/Log entry body with a clear message", () => {
    const body = [
      "### Description",
      "Proxy returns 502 when streaming is enabled on Windows.",
      "### Reproduction",
      "1. ocx start",
      "2. Send a streaming request",
      "3. Observe 502",
      "### Log entry",
      "```",
      "upstream connect error or disconnect/reset before headers",
      "```",
    ].join("\n");
    assert.equal(
      detectIssueKind({ title: "Proxy 502 on streaming", body, labels: [] }),
      null,
      "near-miss headings must not silently classify as a structured bug",
    );
    assert.equal(looksLikeUntemplatedBugReport({ title: "Proxy 502 on streaming", body }), true);

    const result = validateIssue({
      title: "Proxy 502 on streaming",
      body,
      labels: [],
    });
    assert.equal(result.kind, null);
    assert.equal(result.valid, false);
    assert.ok(
      result.reasons.some((r) => /bug report/i.test(r) && /template/i.test(r)),
      `Expected bug-template reason, got: ${result.reasons.join("; ")}`,
    );
    assert.ok(
      result.guidance.some((g) => /Client or integration|Summary|Reproduction/i.test(g)),
      `Expected template-heading guidance, got: ${result.guidance.join("; ")}`,
    );
  });

  it("still detects and validates a real structured bug as before", () => {
    const body = [
      "### Client or integration",
      "Codex CLI",
      "### Summary",
      "Proxy segfaults on ARM64 when streaming is enabled.",
      "### Reproduction",
      "ocx start on Raspberry Pi 4, send any streaming request.",
      "### Version",
      "2.7.30",
      "### Operating system",
      "Debian 12 aarch64",
    ].join("\n");
    const result = validateIssue({
      title: "Segfault on ARM64 streaming",
      body,
      labels: ["bug"],
    });
    assert.equal(result.kind, "bug");
    assert.equal(result.valid, true);
  });

  it("does not treat Summary+Reproduction alone as a bug without prefix or label", () => {
    // Existing anti-false-positive rule; freeform gate still fails these as untemplated.
    const body = [
      "### Summary",
      "Something went wrong in the proxy.",
      "### Reproduction",
      "Run ocx start.",
    ].join("\n");
    assert.equal(detectIssueKind({ title: "Something went wrong", body, labels: [] }), null);
    const result = validateIssue({ title: "Something went wrong", body, labels: [] });
    assert.equal(result.kind, null);
    assert.equal(result.valid, false);
  });

  it("keeps label-backed storedKind validation for enhancement freeform", () => {
    // Workflow passes storedKind from the enhancement label; empty feature form still fails.
    const result = validateIssue({
      title: "How do I configure?",
      body: "Just a random question about setup.",
      labels: ["enhancement"],
      storedKind: "feature",
    });
    assert.equal(result.kind, "feature");
    assert.equal(result.valid, false);
    assert.ok(result.reasons.some((r) => /missing or empty/i.test(r)));
  });
});
