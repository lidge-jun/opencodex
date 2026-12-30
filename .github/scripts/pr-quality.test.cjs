"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const {
  REVIEW_READINESS_ITEMS,
  authorHasPushPermission,
  assessPrDescription,
  hasGuiCue,
  guiPathsChanged,
  isChangedFileListTruncated,
  hasGuiOverride,
  hasScreenshotEvidence,
  buildReviewReadinessSection,
  extractReviewReadiness,
  appendReviewReadinessSection,
  reviewReadinessMigrationRequired,
  reviewReadinessUsesCurrentPolicy,
  REVIEW_READINESS_CLAIM_INDEX,
  collectPrQualityFailures,
} = require("./pr-quality.cjs");

describe("authorHasPushPermission", () => {
  it("accepts write/maintain/admin only", () => {
    assert.equal(authorHasPushPermission("admin"), true);
    assert.equal(authorHasPushPermission("maintain"), true);
    assert.equal(authorHasPushPermission("write"), true);
    assert.equal(authorHasPushPermission("triage"), false);
    assert.equal(authorHasPushPermission("read"), false);
    assert.equal(authorHasPushPermission(null), false);
  });
});

describe("assessPrDescription", () => {
  it("rejects empty and comment-only bodies", () => {
    assert.equal(assessPrDescription("").ok, false);
    assert.equal(assessPrDescription("   ").ok, false);
    assert.equal(
      assessPrDescription("<!-- release notes by coderabbit.ai -->\n\n<!-- end -->").reason,
      "empty",
    );
    assert.equal(
      assessPrDescription("<!--\n![proof](https://example.invalid/screenshot.png)").reason,
      "empty",
    );
  });

  it("rejects placeholder-only bodies", () => {
    assert.equal(assessPrDescription("N/A").reason, "placeholder");
    assert.equal(assessPrDescription("TODO").reason, "placeholder");
  });

  it("rejects literal escaped newlines like #644", () => {
    const body =
      "## What changed\\n- make the Windows tray launcher resolve Codex home\\n\\n## Validation\\n- git diff --check";
    assert.equal(assessPrDescription(body).reason, "escaped_newlines");
  });

  it("rejects thin real-newline bodies", () => {
    assert.equal(assessPrDescription("fix stuff").reason, "thin");
  });

  it("rejects an untouched GitHub PR template as empty/thin", () => {
    const body = [
      "## Summary",
      "",
      "- Explain the user-visible or maintainer-facing change.",
      "",
      "## Verification",
      "",
      "- List the commands or checks you ran.",
      "- If this PR changes the GUI, include a screenshot of the UI change in the description.",
      "",
      "## Checklist",
      "",
      "- [ ] Scope stays focused and avoids unrelated cleanup.",
      "- [ ] Docs or release notes were updated when needed.",
      "- [ ] Security-sensitive changes were reviewed for secrets, auth, and unsafe defaults.",
    ].join("\n");
    const result = assessPrDescription(body);
    assert.equal(result.ok, false);
    assert.ok(result.reason === "empty" || result.reason === "thin");
  });

  it("rejects the copied S01–S22 rows alone without any checklist headings", () => {
    const template = readFileSync(join(__dirname, "../PULL_REQUEST_TEMPLATE/port.md"), "utf8");
    const rows = template.match(/^- \[ \] S\d{2} .+$/gm);
    assert.equal(rows.length, 22);
    const body = rows.join("\n");
    assert.equal(assessPrDescription(body).ok, false);
    assert.equal(assessPrDescription(body.replaceAll("[ ]", "[x]")).ok, false);
    assert.equal(assessPrDescription("Small fix.\n\n" + body).ok, false);
    const failures = collectPrQualityFailures({ baseRef: "dev", allowedBases: ["dev"], body });
    assert.deepEqual(failures.map(failure => failure.code), ["bad_description"]);
  });

  const authoredPortAnswers = [
    "- [x] S07 The decoder now counts UTF-16 units when a surrogate pair straddles two input chunks.",
    "- [x] S19 I replayed the split input against both engines and verified the same output bytes.",
  ].join("\n");

  it("ignores copied port rows without headings but preserves authored answers", () => {
    const template = readFileSync(join(__dirname, "../PULL_REQUEST_TEMPLATE/port.md"), "utf8");
    const rows = template.match(/^- \[ \] .+$/gm);
    assert.equal(rows.length, 47);
    for (const row of rows) {
      assert.equal(assessPrDescription(row).reason, "empty", row);
    }
    const copied = rows.map(row => row.replace("- [ ]", "* [X]")).join("\r\n");
    assert.equal(assessPrDescription(copied).ok, false);
    assert.equal(assessPrDescription(authoredPortAnswers).ok, true);
    assert.equal(assessPrDescription(copied + "\n" + authoredPortAnswers).ok, true);
  });

  it("preserves authored checkbox evidence under either port checklist heading", () => {
    for (const heading of ["### Implementer checklist", "### Reviewer checklist"]) {
      for (const section of [heading, heading + "\n#### Evidence"]) {
        const body = section + "\n" + authoredPortAnswers;
        assert.equal(assessPrDescription(body).ok, true, section);
        assert.deepEqual(collectPrQualityFailures({ baseRef: "dev", allowedBases: ["dev"], body }), []);
      }
    }
  });

  it("does not count port checklist boxes as evidence, checked or unchecked", () => {
    const boxes = [
      "## Checklist",
      "### Implementer checklist",
      "- [ ] I verified the TypeScript behavior against source lines or a live run.",
      "### Reviewer checklist",
      "- [x] I compared early returns, defaults, error messages, logs and usage accounting line by line.",
    ].join("\n");
    assert.equal(assessPrDescription(boxes).ok, false);
    const evidence = [
      "## Summary",
      "- [x] Ported the stream cancellation handler and kept the existing usage settlement behavior.",
      "## Verification",
      "- [x] Both engines recorded exactly one usage row after the client disconnected.",
    ].join("\n");
    assert.equal(assessPrDescription(boxes + "\n" + evidence).ok, true);
  });

  it("accepts two rich markdown sections", () => {
    const body = [
      "## Summary",
      "This change updates the Windows tray launcher so it resolves CODEX_HOME through the shared helper instead of a hardcoded path.",
      "",
      "## Test plan",
      "- Launch the tray app after setting CODEX_HOME",
      "- Confirm the listener and launcher use the same workspace root",
    ].join("\n");
    assert.equal(assessPrDescription(body).ok, true);
  });

  it("accepts unstructured bodies that are long enough with multiple blocks", () => {
    const p1 =
      "Updates the Windows tray launcher to resolve the active Codex home through the shared helper so listener and launcher stay aligned.";
    const p2 =
      "Validated with git diff --check on the changed tray module; typecheck was not available in that session so CI must cover it.";
    assert.equal(assessPrDescription(`${p1}\n\n${p2}`).ok, true);
  });
});

describe("hasGuiCue", () => {
  it("matches gui as a whole word, case-insensitively, in title or body", () => {
    assert.equal(hasGuiCue("Fix GUI spacing", ""), true);
    assert.equal(hasGuiCue("fix gui spacing", ""), true);
    assert.equal(hasGuiCue("", "This changes gui/src/App.tsx"), true);
    assert.equal(
      hasGuiCue("", "## Summary\nGUI button is misaligned in the dashboard"),
      true,
    );
  });

  it("does not match negated gui phrases", () => {
    assert.equal(hasGuiCue("", "no gui changes in this PR"), false);
    assert.equal(hasGuiCue("", "Without gui changes"), false);
    assert.equal(hasGuiCue("No GUI changes", ""), false);
    assert.equal(
      hasGuiCue("", "This does not change the API. Please add a gui screenshot."),
      true,
    );
  });

  it("does not match gui inside other words", () => {
    assert.equal(hasGuiCue("Add contributor guidance", ""), false);
    assert.equal(hasGuiCue("", "Fix the guild invitation bug"), false);
    assert.equal(hasGuiCue("", "Remove guillotine dead code"), false);
  });

  it("does not match missing or non-string inputs", () => {
    assert.equal(hasGuiCue(undefined, undefined), false);
    assert.equal(hasGuiCue(null, null), false);
  });
});

describe("guiPathsChanged", () => {
  it("matches gui/ paths with a slash guard", () => {
    assert.equal(guiPathsChanged(["gui/src/App.tsx"]), true);
    assert.equal(guiPathsChanged(["gui"]), true);
    assert.equal(guiPathsChanged(["scripts/foo.ts", "gui/package.json"]), true);
    assert.equal(guiPathsChanged(["scripts/foo.ts"]), false);
    assert.equal(guiPathsChanged(["guitools/x.ts"]), false);
    assert.equal(guiPathsChanged([]), false);
  });
});

describe("isChangedFileListTruncated", () => {
  it("treats head drift, invalid counts, and oversized lists as truncated", () => {
    assert.equal(isChangedFileListTruncated(10, 10, false), true);
    assert.equal(isChangedFileListTruncated(undefined, 10, true), true);
    assert.equal(isChangedFileListTruncated(10.5, 10, true), true);
    assert.equal(isChangedFileListTruncated(11, 10, true), true);
    assert.equal(isChangedFileListTruncated(10, 10, true), false);
    assert.equal(isChangedFileListTruncated(5, 10, true), false);
  });
});

describe("hasGuiOverride", () => {
  const owner = { author_association: "OWNER", body: "Not touching gui here." };
  const collaborator = { author_association: "COLLABORATOR", body: "no gui changes needed" };
  const member = { author_association: "MEMBER", body: "doesn't change the gui" };
  const author = { author_association: "CONTRIBUTOR", body: "Not touching gui here." };
  const outsider = { author_association: "NONE", body: "Not touching gui here." };

  it("matches a maintainer comment with a negation phrase", () => {
    assert.equal(hasGuiOverride({ comments: [owner] }), true);
    assert.equal(hasGuiOverride({ comments: [collaborator] }), true);
    assert.equal(hasGuiOverride({ comments: [member] }), true);
    assert.equal(
      hasGuiOverride({ comments: [{ author_association: "OWNER", body: "I did not change gui" }] }),
      true,
    );
    assert.equal(
      hasGuiOverride({ comments: [{ author_association: "OWNER", body: "Without gui changes" }] }),
      true,
    );
  });

  it("does not let the PR author or a non-collaborator waive the gate", () => {
    assert.equal(hasGuiOverride({ comments: [author] }), false);
    assert.equal(hasGuiOverride({ comments: [outsider] }), false);
  });

  it("does not match a comment that names gui without negating it", () => {
    assert.equal(
      hasGuiOverride({ comments: [{ author_association: "OWNER", body: "This touches gui but only config" }] }),
      false,
    );
    assert.equal(
      hasGuiOverride({ comments: [{ author_association: "OWNER", body: "gui is involved here" }] }),
      false,
    );
  });

  it("does not match a negation that belongs to another sentence or line", () => {
    assert.equal(
      hasGuiOverride({ comments: [{ author_association: "OWNER", body: "This does not change the API. Please add a gui screenshot." }] }),
      false,
    );
    assert.equal(
      hasGuiOverride({ comments: [{ author_association: "OWNER", body: "- no rebase needed\n- gui tweak included" }] }),
      false,
    );
  });

  it("is clean for no comments or a comment without a body", () => {
    assert.equal(hasGuiOverride({ comments: [] }), false);
    assert.equal(hasGuiOverride({ comments: [{ author_association: "OWNER" }] }), false);
    assert.equal(hasGuiOverride({}), false);
  });
});

describe("hasScreenshotEvidence", () => {
  it("accepts embedded markdown images", () => {
    assert.equal(
      hasScreenshotEvidence("![after](https://example.com/after.png)"),
      true,
    );
    assert.equal(
      hasScreenshotEvidence(
        "Before:\n\n![Screenshot 2026-08-03 at 14.22](https://user-images.githubusercontent.com/1/2.png)",
      ),
      true,
    );
  });

  it("accepts HTML img tags", () => {
    assert.equal(
      hasScreenshotEvidence('<img src="https://example.com/ui.png" width="600">'),
      true,
    );
  });

  it("accepts reference-style images with a matching definition", () => {
    assert.equal(
      hasScreenshotEvidence(
        "After:\n\n![after][shot]\n\n[shot]: https://example.com/after.png",
      ),
      true,
    );
    assert.equal(
      hasScreenshotEvidence(
        "![after][]\n\n[after]: https://example.com/after.png",
      ),
      true,
    );
  });

  it("rejects image syntax inside fenced code and HTML comments", () => {
    assert.equal(
      hasScreenshotEvidence('```\n![after](https://example.com/after.png)\n```'),
      false,
    );
    assert.equal(
      hasScreenshotEvidence('```\n<img src="https://example.com/ui.png">\n```'),
      false,
    );
    assert.equal(
      hasScreenshotEvidence("<!-- ![after](https://example.com/after.png) -->"),
      false,
    );
    assert.equal(
      hasScreenshotEvidence('<!-- <img src="https://example.com/ui.png"> -->'),
      false,
    );
    assert.equal(
      hasScreenshotEvidence("<!--\n![after](https://example.com/after.png)"),
      false,
    );
  });

  it("rejects img tags without a renderable src and references without a definition", () => {
    assert.equal(hasScreenshotEvidence("<img>"), false);
    assert.equal(hasScreenshotEvidence('<img src="">'), false);
    assert.equal(
      hasScreenshotEvidence("![after][shot]"),
      false,
    );
  });

  it("rejects plain links, bare image URLs, and text-only bodies", () => {
    assert.equal(
      hasScreenshotEvidence("[Screenshot](https://example.com/ui.png)"),
      false,
    );
    assert.equal(hasScreenshotEvidence("https://example.com/ui.png"), false);
    assert.equal(hasScreenshotEvidence("No screenshot here."), false);
    assert.equal(hasScreenshotEvidence(undefined), false);
  });
});

require("./pr-quality-readiness.cases.cjs");
require("./pr-quality-failures.cases.cjs");
describe("comment stripping respects fenced code (regression)", () => {
  it("keeps a screenshot that follows a comment-like literal in a fence", () => {
    // GFM treats fence contents as literal text, so `<!--` inside a code sample
    // never opens an HTML comment. Stripping comments before fences let the
    // unclosed literal run to EOF and swallow the real screenshot below it,
    // rejecting a valid GUI PR.
    const body = [
      "Example of a raw HTML comment:",
      "",
      "```html",
      "<!-- literal unclosed-comment example",
      "```",
      "",
      "![after](https://example.invalid/after.png)",
    ].join("\n");

    assert.equal(hasScreenshotEvidence(body), true);
  });

  it("still ignores a screenshot inside a real HTML comment", () => {
    const body = ["<!--", "![hidden](https://example.invalid/hidden.png)", "-->"].join("\n");
    assert.equal(hasScreenshotEvidence(body), false);
  });
});

// #4443: the box used to ask for the exact `dev` tip while the gate cleared the
// claim at up to READINESS_LATEST_DEV_BEHIND_MAX behind. On a fast-moving dev an
// author reading the box literally resyncs for unrelated commits, every resync
// moves the head, head-drift unticks all four boxes, and the exact-head CI
// evidence is thrown away — with no reduction in merge risk, because the gate
// was already satisfied.
describe("the latest-dev readiness box states the condition the gate enforces", () => {
  const {
    READINESS_LATEST_DEV_BEHIND_MAX,
    readinessClaimViolations,
  } = require("./pr-quality-state.cjs");

  const latestDevItem = () =>
    REVIEW_READINESS_ITEMS[REVIEW_READINESS_CLAIM_INDEX.latest_dev];

  it("no longer demands the exact tip", () => {
    assert.ok(!/latest dev commit/i.test(latestDevItem()));
  });

  it("names the threshold the gate actually uses", () => {
    // Derived, not transcribed: the sentence carries the same number
    // `readinessClaimViolations` compares against.
    assert.ok(latestDevItem().includes(String(READINESS_LATEST_DEV_BEHIND_MAX)));
  });

  it("promises exactly what the gate clears", () => {
    // The sentence is only honest if the gate agrees at the boundary.
    assert.deepEqual(
      readinessClaimViolations({ behindBase: READINESS_LATEST_DEV_BEHIND_MAX }),
      []
    );
    assert.deepEqual(
      readinessClaimViolations({ behindBase: READINESS_LATEST_DEV_BEHIND_MAX + 1 }),
      ["latest_dev"]
    );
  });

  it("still leaves the exact tip available to a maintainer", () => {
    assert.match(latestDevItem(), /maintainer/i);
  });

  it("keeps the four-box contract", () => {
    assert.equal(REVIEW_READINESS_ITEMS.length, 4);
    const section = buildReviewReadinessSection();
    assert.equal((section.match(/^\s*[-*]\s+\[[ xX]\]\s+/gm) || []).length, 4);
  });

  it("does not disturb a checklist that already carries the old wording", () => {
    // The compatibility contract: `extractReviewReadiness` reads box count and
    // checked state, never item text, and appending is idempotent. An open PR
    // keeps its sentence and its ticks.
    const legacy = [
      "Body.",
      "",
      "<!-- pr-quality-readiness-checklist:start -->",
      "## Review readiness checklist",
      "",
      "- [x] All CI tests are green on my local testing.",
      "- [x] I pushed my PR to the latest dev commit.",
      "- [x] I resolved all correct Codex and CodeRabbit findings.",
      "- [x] My PR is ready for review.",
      "<!-- pr-quality-readiness-checklist:end -->",
    ].join("\n");

    const readiness = extractReviewReadiness(legacy);
    assert.equal(readiness.complete, true);
    assert.equal(readiness.total, 4);
    assert.equal(appendReviewReadinessSection(legacy), legacy);
  });
});

describe("managed checklist wording classification", () => {
  const oldItem = "All CI tests are green on my local testing.";
  const legacy = buildReviewReadinessSection().replace(REVIEW_READINESS_ITEMS[0], oldItem);
  for (const mark of [" ", "x", "X"]) {
    for (const ending of ["\n", "\r\n"]) {
      it(`recognizes old first item with ${JSON.stringify(mark)} and ${JSON.stringify(ending)}`, () => {
        const body = legacy.replace(`- [ ] ${oldItem}`, ` * [${mark}] ${oldItem}  `).replaceAll("\n", ending);
        assert.equal(reviewReadinessMigrationRequired(body), true);
        assert.equal(reviewReadinessUsesCurrentPolicy(body), false);
      });
    }
  }
  it("preserves custom later labels and refuses malformed or displaced first items", () => {
    assert.equal(reviewReadinessMigrationRequired(legacy.replace(REVIEW_READINESS_ITEMS[1], "Author's branch attestation.")), true);
    for (const body of [null, "", oldItem, legacy + legacy,
      legacy.replace("<!-- pr-quality-readiness-checklist:end -->", ""),
      legacy.replace(oldItem, oldItem + " Extra"),
      legacy.replace(oldItem, "Custom").replace(REVIEW_READINESS_ITEMS[1], oldItem),
      legacy.replace(`- [ ] ${REVIEW_READINESS_ITEMS[3]}`, ""),
    ]) assert.equal(reviewReadinessMigrationRequired(body), false);
    assert.equal(reviewReadinessUsesCurrentPolicy(buildReviewReadinessSection()), true);
  });
});
