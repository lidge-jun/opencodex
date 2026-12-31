"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  REVIEW_READINESS_ITEMS,
  assessPrDescription,
  buildReviewReadinessSection,
  extractReviewReadiness,
  appendReviewReadinessSection,
  stripReviewReadinessSection,
  uncheckReviewReadinessBoxes,
  REVIEW_READINESS_CLAIM_INDEX,
  resetReviewReadinessSection,
} = require("./pr-quality.cjs");

describe("review readiness checklist", () => {
  const SECTION = buildReviewReadinessSection();

  it("builds exactly the four required boxes inside the markers", () => {
    assert.ok(SECTION.includes("<!-- pr-quality-readiness-checklist:start -->"));
    assert.ok(SECTION.includes("<!-- pr-quality-readiness-checklist:end -->"));
    assert.equal((SECTION.match(/\[ \]/g) || []).length, 4);
    assert.equal((SECTION.match(/\[x\]/g) || []).length, 0);
    assert.equal(REVIEW_READINESS_ITEMS.length, 4);
  });

  it("keeps the closing 'ready for review' box separated by a blank line", () => {
    const lines = SECTION.split("\n");
    const readyIndex = lines.findIndex((line) =>
      line.includes("My PR is ready for review."),
    );
    assert.ok(readyIndex > 0);
    assert.equal(lines[readyIndex - 1], "");
  });

  it("reports absent when the body has no markers", () => {
    assert.deepEqual(extractReviewReadiness("## Summary\n\nplain body"), {
      present: false,
      complete: false,
      checked: 0,
      total: 0,
      items: [],
    });
    assert.deepEqual(extractReviewReadiness(null), {
      present: false,
      complete: false,
      checked: 0,
      total: 0,
      items: [],
    });
  });

  it("counts checked boxes and requires all four for completion", () => {
    const body = [
      "## Summary",
      "Change.",
      SECTION.replaceAll("- [ ] ", "- [x] "),
    ].join("\n\n");
    assert.deepEqual(extractReviewReadiness(body), {
      present: true,
      complete: true,
      checked: 4,
      total: 4,
      items: [
        { checked: true },
        { checked: true },
        { checked: true },
        { checked: true },
      ],
    });

    const partial = body.replace("- [x] My PR is ready for review.", "- [ ] My PR is ready for review.");
    assert.deepEqual(extractReviewReadiness(partial), {
      present: true,
      complete: false,
      checked: 3,
      total: 4,
      items: [
        { checked: true },
        { checked: true },
        { checked: true },
        { checked: false },
      ],
    });
  });

  it("reports per-item state so the mirror marks the right boxes", () => {
    const body = SECTION.replace(
      "- [ ] My PR is ready for review.",
      "- [x] My PR is ready for review.",
    );
    const result = extractReviewReadiness(body);
    assert.equal(result.checked, 1);
    assert.deepEqual(result.items, [
      { checked: false },
      { checked: false },
      { checked: false },
      { checked: true },
    ]);
  });

  it("treats a reworded but complete section as complete", () => {
    const reworded = SECTION
      .replace("Required local validation passed; commands, results, and any full-suite exception are documented.", "Local suite green.")
      .replaceAll("- [ ] ", "- [x] ");
    const result = extractReviewReadiness(reworded);
    assert.equal(result.present, true);
    assert.equal(result.complete, true);
    assert.equal(result.checked, 4);
  });

  it("stays incomplete for fewer or extra boxes inside the markers", () => {
    const fewer = SECTION.replace("- [ ] My PR is ready for review.", "");
    assert.equal(extractReviewReadiness(fewer).complete, false);
    assert.equal(extractReviewReadiness(fewer).total, 3);
    assert.equal(extractReviewReadiness(fewer).items.length, 3);

    const extra = SECTION.replace(
      "<!-- pr-quality-readiness-checklist:end -->",
      "- [x] An extra box.\n<!-- pr-quality-readiness-checklist:end -->",
    );
    const result = extractReviewReadiness(extra);
    assert.equal(result.complete, false);
    assert.equal(result.total, 5);
    assert.equal(result.items.length, 5);
  });

  it("treats inverted or partial markers as present-but-incomplete, never appends again", () => {
    const inverted = [
      "## Summary",
      "Body.",
      "<!-- pr-quality-readiness-checklist:end -->",
      "residue",
      "<!-- pr-quality-readiness-checklist:start -->",
      "- [x] orphan box",
    ].join("\n");
    const extracted = extractReviewReadiness(inverted);
    assert.equal(extracted.present, true);
    assert.equal(extracted.complete, false);
    assert.equal(appendReviewReadinessSection(inverted), inverted);

    const orphanEnd = "body\n<!-- pr-quality-readiness-checklist:end -->";
    assert.equal(extractReviewReadiness(orphanEnd).present, true);
    assert.equal(extractReviewReadiness(orphanEnd).complete, false);
    assert.equal(appendReviewReadinessSection(orphanEnd), orphanEnd);

    const duplicate = SECTION + SECTION;
    const duplicated = extractReviewReadiness(duplicate);
    assert.equal(duplicated.present, true);
    // A second marker pair is malformed, never complete — even when the first
    // section's boxes would parse as checked (CodeRabbit round 3).
    assert.equal(duplicated.complete, false);
    assert.equal(duplicated.total, 0);
    assert.equal(appendReviewReadinessSection(duplicate), duplicate);
    assert.equal(stripReviewReadinessSection(duplicate), duplicate);
  });

  it("appends once and is idempotent", () => {
    const first = appendReviewReadinessSection("## Summary\n\nBody.");
    assert.equal(extractReviewReadiness(first).present, true);
    assert.equal(extractReviewReadiness(first).total, 4);
    const second = appendReviewReadinessSection(first);
    assert.equal(second, first);
    assert.equal((second.match(/pr-quality-readiness-checklist:start/g) || []).length, 1);
  });

  it("appends cleanly to an empty body", () => {
    const body = appendReviewReadinessSection("");
    assert.equal(extractReviewReadiness(body).present, true);
    assert.ok(body.startsWith("<!-- pr-quality-readiness-checklist:start -->"));
  });

  it("strips the marker-bounded section and leaves the rest intact", () => {
    const body = [
      "## Summary",
      "Author content.",
      "",
      SECTION,
      "",
      "## Test plan",
      "- Ran the suite.",
    ].join("\n");
    const stripped = stripReviewReadinessSection(body);
    assert.equal(extractReviewReadiness(stripped).present, false);
    assert.ok(stripped.includes("Author content."));
    assert.ok(stripped.includes("## Test plan"));
    assert.ok(!stripped.includes("Review readiness checklist"));
  });

  it("strips a section-only body to empty and leaves markerless bodies alone", () => {
    assert.equal(stripReviewReadinessSection(SECTION), "");
    assert.equal(stripReviewReadinessSection("plain body"), "plain body");
    assert.equal(stripReviewReadinessSection(null), null);
  });

  it("resets every checked box to unticked and keeps the surrounding body", () => {
    const body = [
      "## Summary",
      "Author content.",
      "",
      SECTION.replaceAll("- [ ] ", "- [x] "),
      "",
      "## Test plan",
      "- Ran the suite.",
    ].join("\n");
    const reset = resetReviewReadinessSection(body);
    const extracted = extractReviewReadiness(reset);
    assert.equal(extracted.present, true);
    assert.equal(extracted.complete, false);
    assert.equal(extracted.checked, 0);
    assert.equal(extracted.total, 4);
    assert.equal((reset.match(/\[x\]/g) || []).length, 0);
    assert.ok(reset.includes("Author content."));
    assert.ok(reset.includes("## Test plan"));
  });

  it("resets a partially ticked section as well", () => {
    const partial = SECTION.replace(
      "- [ ] My PR is ready for review.",
      "- [x] My PR is ready for review.",
    );
    const reset = resetReviewReadinessSection(partial);
    const extracted = extractReviewReadiness(reset);
    assert.equal(extracted.checked, 0);
    assert.equal(extracted.complete, false);
  });

  it("preserves the surrounding author formatting exactly", () => {
    const body = [
      "## Summary",
      "Author content.",
      "",
      "",
      SECTION.replaceAll("- [ ] ", "- [x] "),
      "",
      "",
      "Trailing note with blank lines above.",
      "",
    ].join("\n");
    const reset = resetReviewReadinessSection(body);
    // Only the bounded section changed; deliberate blank lines and trailing
    // markdown survive byte for byte (no `\n{3,}` collapse, no trimEnd).
    assert.equal(reset, body.replaceAll("- [x] ", "- [ ] "));
  });

  it("is idempotent on an already-unticked section", () => {
    const once = resetReviewReadinessSection(
      SECTION.replaceAll("- [ ] ", "- [x] "),
    );
    assert.equal(resetReviewReadinessSection(once), once);
    assert.equal(extractReviewReadiness(once).checked, 0);
  });

  it("leaves markerless and malformed bodies alone", () => {
    assert.equal(resetReviewReadinessSection("plain body"), "plain body");
    assert.equal(resetReviewReadinessSection(null), null);
    const duplicate = SECTION + SECTION;
    assert.equal(resetReviewReadinessSection(duplicate), duplicate);
    const inverted =
      "<!-- pr-quality-readiness-checklist:end -->\n" +
      "<!-- pr-quality-readiness-checklist:start -->\n" +
      "- [x] orphan box";
    assert.equal(resetReviewReadinessSection(inverted), inverted);
  });
});

describe("uncheckReviewReadinessBoxes", () => {
  const checkedBody = [
    "## Summary",
    "",
    "Substantive summary text for the author's own description.",
    "",
    "## Test plan",
    "",
    "- [x] Run the suite",
    "",
    "<!-- pr-quality-readiness-checklist:start -->",
    "## Review readiness checklist",
    "",
    "- [x] Required local validation passed; commands, results, and any full-suite exception are documented.",
    "- [x] I pushed my PR to the latest dev commit.",
    "- [x] I resolved all correct Codex and CodeRabbit findings.",
    "- [x] My PR is ready for review.",
    "<!-- pr-quality-readiness-checklist:end -->",
  ].join("\n");

  it("unchecks only the requested boxes", () => {
    const body = uncheckReviewReadinessBoxes(checkedBody, [
      REVIEW_READINESS_CLAIM_INDEX.latest_dev,
    ]);
    assert.ok(body.includes("- [x] Required local validation passed; commands, results, and any full-suite exception are documented."));
    assert.ok(body.includes("- [ ] I pushed my PR to the latest dev commit."));
    assert.ok(body.includes("- [x] My PR is ready for review."));
  });

  it("can uncheck several boxes at once", () => {
    const body = uncheckReviewReadinessBoxes(checkedBody, [
      0,
      REVIEW_READINESS_CLAIM_INDEX.latest_dev,
    ]);
    assert.ok(body.includes("- [ ] Required local validation passed; commands, results, and any full-suite exception are documented."));
    assert.ok(body.includes("- [ ] I pushed my PR to the latest dev commit."));
    assert.ok(body.includes("- [x] I resolved all correct Codex and CodeRabbit findings."));
    assert.ok(body.includes("- [x] My PR is ready for review."));
  });

  it("preserves the surrounding author content exactly", () => {
    const body = uncheckReviewReadinessBoxes(checkedBody, [0]);
    assert.ok(body.startsWith("## Summary\n"));
    assert.ok(body.includes("- [x] Run the suite\n"));
    assert.ok(body.endsWith("<!-- pr-quality-readiness-checklist:end -->"));
    // The three untouched checklist boxes keep their ticks; only the CI box
    // flipped. The author's own box in the Test plan is untouched too.
    const checklist = body.split("<!-- pr-quality-readiness-checklist:start -->")[1];
    assert.equal((checklist.match(/- \[x\]/g) || []).length, 3);
  });

  it("is idempotent on an already-unchecked box", () => {
    const once = uncheckReviewReadinessBoxes(checkedBody, [0]);
    const twice = uncheckReviewReadinessBoxes(once, [0]);
    assert.equal(twice, once);
  });

  it("leaves markerless and malformed bodies alone", () => {
    assert.equal(uncheckReviewReadinessBoxes("plain body", [0]), "plain body");
    const malformed = checkedBody + "<!-- pr-quality-readiness-checklist:start -->\n<!-- pr-quality-readiness-checklist:end -->";
    assert.equal(uncheckReviewReadinessBoxes(malformed, [0]), malformed);
  });
});

describe("assessPrDescription with the readiness section", () => {
  const SUBSTANTIAL = [
    "## Summary",
    "",
    "This change adds enough substantive detail for reviewers to understand the motivation and approach taken.",
    "",
    "## Test plan",
    "",
    "- Ran bun test tests/ci-workflows/ci-workflows.test.ts",
  ].join("\n");

  it("never counts the injected checklist as description substance", () => {
    // The bot's own injected section must not clear the description gate for
    // an author who wrote nothing (Codex review round 2).
    assert.equal(assessPrDescription(buildReviewReadinessSection()).ok, false);
    assert.equal(
      assessPrDescription("fix stuff\n\n" + buildReviewReadinessSection()).reason,
      "thin",
    );
    assert.equal(
      assessPrDescription(SUBSTANTIAL + "\n\n" + buildReviewReadinessSection()).ok,
      true,
    );
  });
});
