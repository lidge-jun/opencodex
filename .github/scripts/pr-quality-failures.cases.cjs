"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { collectPrQualityFailures } = require("./pr-quality.cjs");

describe("collectPrQualityFailures", () => {
  const allowed = ["dev"];

  const richBody = [
    "## Summary",
    "This change fixes the provider list spacing in the dashboard.",
    "",
    "## Test plan",
    "- Ran bun test tests/ci-workflows/ci-workflows.test.ts",
  ].join("\n");

  it("reports wrong_base without requiring ancestry inputs", () => {
    const failures = collectPrQualityFailures({
      baseRef: "main",
      allowedBases: allowed,
      body: "## Summary\n" + "x".repeat(50) + "\n\n## Test plan\n" + "y".repeat(50),
    });
    assert.ok(failures.some((f) => f.code === "wrong_base"));
  });

  it("reports wrong_base and bad_description together for main + empty body", () => {
    const failures = collectPrQualityFailures({
      baseRef: "main",
      allowedBases: allowed,
      body: "",
    });
    assert.ok(failures.some((f) => f.code === "wrong_base"));
    assert.ok(failures.some((f) => f.code === "bad_description"));
  });

  it("no longer fails a contributor for sitting on the deleted main tip", () => {
    // The old `main...head` heuristic flagged a head that was level with
    // `main` but far behind `dev`. `main` no longer exists, so there is no tip
    // to compare against and no ancestry failure to raise. Being far behind
    // `dev` is handled by the review-readiness latest-dev claim instead.
    const failures = collectPrQualityFailures({
      baseRef: "dev",
      allowedBases: allowed,
      body: [
        "## Summary",
        "This change updates the Windows tray launcher so it resolves CODEX_HOME through the shared helper instead of a hardcoded path.",
        "",
        "## Test plan",
        "- Launch the tray app after setting CODEX_HOME",
        "- Confirm the listener and launcher use the same workspace root",
      ].join("\n"),
    });
    assert.deepEqual(failures, []);
  });

  it("still flags a bad description for a contributor head", () => {
    const failures = collectPrQualityFailures({
      baseRef: "dev",
      allowedBases: allowed,
      body: "",
    });
    assert.deepEqual(failures.map((f) => f.code), ["bad_description"]);
  });

  it("skips wrong_base when stackedBase is set", () => {
    const failures = collectPrQualityFailures({
      baseRef: "feature/parent",
      allowedBases: allowed,
      body: [
        "## Summary",
        "This change updates the Windows tray launcher so it resolves CODEX_HOME through the shared helper instead of a hardcoded path.",
        "",
        "## Test plan",
        "- Launch the tray app after setting CODEX_HOME",
        "- Confirm the listener and launcher use the same workspace root",
      ].join("\n"),
      stackedBase: true,
    });
    assert.ok(!failures.some((f) => f.code === "wrong_base"));
  });

  it("still flags wrong_base for non-allow-list bases without stackedBase", () => {
    const failures = collectPrQualityFailures({
      baseRef: "main",
      allowedBases: allowed,
      body: "fix stuff",
      stackedBase: false,
    });
    assert.ok(failures.some((f) => f.code === "wrong_base"));
  });

  it("flags gui/ file changes without a screenshot", () => {
    const failures = collectPrQualityFailures({
      baseRef: "dev",
      allowedBases: allowed,
      title: "Fix dashboard spacing",
      body: richBody,
      changedFilePaths: ["gui/src/App.tsx"],
    });
    assert.ok(failures.some((f) => f.code === "missing_ui_screenshot"));
  });

  it("does not flag a gui title when no gui/ files changed", () => {
    const failures = collectPrQualityFailures({
      baseRef: "dev",
      allowedBases: allowed,
      title: "GUI: fix provider list spacing",
      body: richBody,
      changedFilePaths: ["scripts/foo.ts"],
    });
    assert.ok(!failures.some((f) => f.code === "missing_ui_screenshot"));
  });

  it("flags truncated file lists even when gui/ is not in the partial list", () => {
    const truncatedPaths = Array.from({ length: 3000 }, (_, index) => `scripts/file-${index}.ts`);
    const failures = collectPrQualityFailures({
      baseRef: "dev",
      allowedBases: allowed,
      title: "Large refactor",
      body: richBody,
      changedFilePaths: truncatedPaths,
      filesTruncated: true,
    });
    assert.ok(failures.some((f) => f.code === "missing_ui_screenshot"));
  });

  it("flags truncated file lists when gui/ appears in the partial list", () => {
    const truncatedPaths = Array.from({ length: 2999 }, (_, index) => `scripts/file-${index}.ts`);
    truncatedPaths.push("gui/src/App.tsx");
    const failures = collectPrQualityFailures({
      baseRef: "dev",
      allowedBases: allowed,
      title: "Large refactor with gui tweak",
      body: richBody,
      changedFilePaths: truncatedPaths,
      filesTruncated: true,
    });
    assert.ok(failures.some((f) => f.code === "missing_ui_screenshot"));
  });

  it("does not flag no gui changes text without gui/ file changes", () => {
    const failures = collectPrQualityFailures({
      baseRef: "dev",
      allowedBases: allowed,
      title: "Fix proxy routing",
      body: [
        "## Summary",
        "No gui changes in this PR; proxy routing only.",
        "",
        "## Test plan",
        "- Ran bun test tests/ci-workflows/ci-workflows.test.ts",
      ].join("\n"),
      changedFilePaths: ["scripts/foo.ts"],
    });
    assert.ok(!failures.some((f) => f.code === "missing_ui_screenshot"));
  });

  it("flags a gui mention in the body without a screenshot when gui/ changed", () => {
    const failures = collectPrQualityFailures({
      baseRef: "dev",
      allowedBases: allowed,
      title: "Fix dashboard spacing",
      body: [
        "## Summary",
        "This change adjusts gui/ spacing tokens used by the dashboard.",
        "",
        "## Test plan",
        "- Ran bun test tests/ci-workflows/ci-workflows.test.ts",
      ].join("\n"),
      changedFilePaths: ["gui/src/styles.css"],
    });
    assert.ok(failures.some((f) => f.code === "missing_ui_screenshot"));
  });

  it("waives the screenshot gate for a maintainer override comment", () => {
    const failures = collectPrQualityFailures({
      baseRef: "dev",
      allowedBases: allowed,
      title: "GUI: fix provider list spacing",
      body: [
        "## Summary",
        "This change adjusts gui/ spacing tokens used by the dashboard.",
        "",
        "## Test plan",
        "- Ran bun test tests/ci-workflows/ci-workflows.test.ts",
      ].join("\n"),
      changedFilePaths: ["gui/src/App.tsx"],
      guiOverrideComments: [
        { author_association: "OWNER", body: "no gui changes here" },
      ],
    });
    assert.ok(!failures.some((f) => f.code === "missing_ui_screenshot"));
  });

  it("keeps the screenshot gate when only the PR author claims no gui change", () => {
    const failures = collectPrQualityFailures({
      baseRef: "dev",
      allowedBases: allowed,
      title: "GUI: fix provider list spacing",
      body: [
        "## Summary",
        "This change adjusts gui/ spacing tokens used by the dashboard.",
        "",
        "## Test plan",
        "- Ran bun test tests/ci-workflows/ci-workflows.test.ts",
      ].join("\n"),
      changedFilePaths: ["gui/src/App.tsx"],
      guiOverrideComments: [
        { author_association: "CONTRIBUTOR", body: "no gui changes here" },
      ],
    });
    assert.ok(failures.some((f) => f.code === "missing_ui_screenshot"));
  });

  it("accepts a gui title when a screenshot image is embedded", () => {
    const failures = collectPrQualityFailures({
      baseRef: "dev",
      allowedBases: allowed,
      title: "GUI: fix provider list spacing",
      body: [
        "## Summary",
        "This change fixes the provider list spacing in the dashboard.",
        "",
        "![after](https://example.com/after.png)",
        "",
        "## Test plan",
        "- Ran bun test tests/ci-workflows/ci-workflows.test.ts",
      ].join("\n"),
      changedFilePaths: ["gui/src/App.tsx"],
    });
    assert.ok(!failures.some((f) => f.code === "missing_ui_screenshot"));
  });

  it("accepts a gui title when the screenshot uses reference-style markdown", () => {
    const failures = collectPrQualityFailures({
      baseRef: "dev",
      allowedBases: allowed,
      title: "GUI: fix provider list spacing",
      body: [
        "## Summary",
        "This change fixes the provider list spacing in the dashboard.",
        "",
        "![after][shot]",
        "",
        "[shot]: https://example.com/after.png",
        "",
        "## Test plan",
        "- Ran bun test tests/ci-workflows/ci-workflows.test.ts",
      ].join("\n"),
      changedFilePaths: ["gui/src/App.tsx"],
    });
    assert.ok(!failures.some((f) => f.code === "missing_ui_screenshot"));
  });

  it("still flags gui/ changes when image syntax is only inside a code fence", () => {
    const failures = collectPrQualityFailures({
      baseRef: "dev",
      allowedBases: allowed,
      title: "GUI: fix provider list spacing",
      body: [
        "## Summary",
        "This change fixes the provider list spacing in the dashboard.",
        "",
        "```",
        "![after](https://example.com/after.png)",
        "```",
        "",
        "## Test plan",
        "- Ran bun test tests/ci-workflows/ci-workflows.test.ts",
      ].join("\n"),
      changedFilePaths: ["gui/src/App.tsx"],
    });
    assert.ok(failures.some((f) => f.code === "missing_ui_screenshot"));
  });

  it("ignores the template's own gui/screenshot instruction", () => {
    const failures = collectPrQualityFailures({
      baseRef: "dev",
      allowedBases: allowed,
      title: "Add a thing",
      body: [
        "## Summary",
        "This change touches the proxy only; no UI surface changed.",
        "",
        "## Verification",
        "- List the commands or checks you ran.",
        "- If this PR changes the GUI, include a screenshot of the UI change in the description.",
        "",
        "## Checklist",
        "- [ ] Scope stays focused and avoids unrelated cleanup.",
        "- [ ] Docs or release notes were updated when needed.",
        "- [ ] Security-sensitive changes were reviewed for secrets, auth, and unsafe defaults.",
      ].join("\n"),
    });
    assert.ok(!failures.some((f) => f.code === "missing_ui_screenshot"));
  });
});
