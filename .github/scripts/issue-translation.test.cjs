"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  MARKER,
  END_MARKER,
  ISSUE_BODY_MAX,
  hashTranslationSource,
  splitTranslationBlock,
  stripTranslationBlock,
  appendTranslationBlock,
  buildTranslationBlock,
  isPreparedSourceStillCurrent,
  shouldTranslate,
  fitTranslationBody,
} = require("./issue-translation.cjs");
const { SOURCE } = require("./issue-translation-fixtures.cjs");

describe("hashTranslationSource", () => {
  it("changes when only the title changes", () => {
    const bodyOnly = hashTranslationSource({ body: SOURCE });
    const withTitle = hashTranslationSource({ title: "Neuer Titel", body: SOURCE });
    assert.notEqual(bodyOnly, withTitle);
  });

  it("changes when only the body changes", () => {
    const base = hashTranslationSource({ title: "Titel", body: SOURCE });
    const edited = hashTranslationSource({ title: "Titel", body: SOURCE + "\nmehr" });
    assert.notEqual(base, edited);
  });

  it("is stable for unchanged title and body", () => {
    const a = hashTranslationSource({ title: "T", body: SOURCE });
    const b = hashTranslationSource({ title: "T", body: SOURCE });
    assert.equal(a, b);
  });
});

describe("splitTranslationBlock", () => {
  it("handles generated block at end", () => {
    const translated = appendTranslationBlock(SOURCE, "English");
    const split = splitTranslationBlock(translated);
    assert.equal(split.sourceBody, SOURCE);
    assert.ok(split.block.includes(MARKER));
  });

  it("preserves suffix after generated block", () => {
    const suffix = "Extra logs added by contributor.";
    const translated = appendTranslationBlock(SOURCE, "English") + "\n\n" + suffix;
    const split = splitTranslationBlock(translated);
    assert.equal(split.suffix, suffix);
    assert.equal(split.sourceBody, `${SOURCE}\n\n${suffix}`);
  });

  it("preserves prefix before generated block", () => {
    const prefix = "Preface";
    const translated = prefix + "\n\n" + appendTranslationBlock(SOURCE, "English").trimStart();
    const split = splitTranslationBlock(translated);
    assert.equal(split.prefix, `${prefix}\n\n${SOURCE}`);
    assert.equal(split.sourceBody, `${prefix}\n\n${SOURCE}`);
  });

  it("does not remove contributor-authored details elsewhere", () => {
    const contributorDetails = [
      "<details><summary>My notes</summary>",
      "private repro notes",
      "</details>",
    ].join("\n");
    const body = contributorDetails + "\n\n" + appendTranslationBlock(SOURCE, "English").trimStart();
    const split = splitTranslationBlock(body);
    assert.ok(split.sourceBody.includes("private repro notes"));
    assert.ok(split.sourceBody.includes("My notes"));
  });

  it("fails safely when closing details is missing", () => {
    const malformed = `${SOURCE}\n\n${MARKER}\n<details>\n<summary>Translated Message</summary>\n\noops`;
    const split = splitTranslationBlock(malformed);
    assert.ok(split.sourceBody.includes("oops"));
    assert.ok(split.sourceBody.includes(SOURCE));
  });

  it("preserves nested details inside translated content via end marker", () => {
    const nested = [
      "Outer translation",
      "<details><summary>logs</summary>",
      "inner",
      "</details>",
      "still translation",
    ].join("\n");
    const body = appendTranslationBlock(SOURCE, nested) + "\n\nuser suffix";
    assert.ok(body.includes(END_MARKER));
    const split = splitTranslationBlock(body);
    assert.equal(split.suffix, "user suffix");
    assert.equal(split.sourceBody, `${SOURCE}\n\nuser suffix`);
    assert.ok(split.block.includes("inner"));
    assert.ok(split.block.includes("still translation"));
  });

  it("removes multi-level nested details only inside the generated block", () => {
    const before = "<details><summary>before</summary>\nbefore-log\n</details>";
    const after = "<details><summary>after</summary>\nafter-log\n</details>";
    const nested = [
      "top",
      "<details><summary>L1</summary>",
      "<details><summary>L2</summary>",
      "deep",
      "</details>",
      "</details>",
      "tail",
    ].join("\n");
    const body = [
      before,
      "",
      appendTranslationBlock(SOURCE, nested).trimStart(),
      "",
      after,
    ].join("\n");
    const stripped = stripTranslationBlock(body);
    assert.ok(stripped.includes("before-log"));
    assert.ok(stripped.includes("after-log"));
    assert.ok(!stripped.includes("deep"));
    assert.ok(!stripped.includes("top"));
    assert.ok(!stripped.includes(MARKER));
    assert.ok(!stripped.includes(END_MARKER));
  });

  it("migrates legacy blocks that close on first details end", () => {
    const legacy = [
      SOURCE,
      "",
      MARKER,
      "",
      "<details>",
      "",
      "<summary>Translated Message</summary>",
      "",
      "legacy english",
      "",
      "</details>",
      "",
      "user after",
    ].join("\n");
    const split = splitTranslationBlock(legacy);
    assert.equal(split.suffix, "user after");
    assert.equal(split.sourceBody, `${SOURCE}\n\nuser after`);
    const migrated = appendTranslationBlock(split.sourceBody, "fresh");
    assert.ok(migrated.includes(END_MARKER));
    assert.equal((migrated.match(new RegExp(MARKER, "g")) || []).length, 1);
    assert.ok(migrated.includes("user after"));
  });

  it("does not greedily erase across duplicate end markers", () => {
    const block = buildTranslationBlock("one");
    const forged = `${SOURCE}${block}\n${END_MARKER}\nkeep me`;
    const split = splitTranslationBlock(forged);
    assert.ok(split.sourceBody.includes("keep me"));
    assert.ok(!split.block.includes("keep me"));
    assert.equal(split.suffix, `${END_MARKER}\nkeep me`);
  });
});

describe("isPreparedSourceStillCurrent", () => {
  it("detects body changes between prepare and apply", () => {
    const prepared = hashTranslationSource({ title: "T", body: SOURCE });
    assert.equal(
      isPreparedSourceStillCurrent({
        preparedHash: prepared,
        liveTitle: "T",
        liveBody: SOURCE + "\nnew logs",
      }),
      false,
    );
  });

  it("detects title changes between prepare and apply", () => {
    const prepared = hashTranslationSource({ title: "Alt", body: SOURCE });
    assert.equal(
      isPreparedSourceStillCurrent({
        preparedHash: prepared,
        liveTitle: "Neu",
        liveBody: SOURCE,
      }),
      false,
    );
  });

  it("allows apply when only generated translation changed", () => {
    const prepared = hashTranslationSource({ title: "T", body: SOURCE });
  const withBlock = appendTranslationBlock(SOURCE, "English");
    assert.equal(
      isPreparedSourceStillCurrent({
        preparedHash: prepared,
        liveTitle: "T",
        liveBody: stripTranslationBlock(withBlock),
      }),
      true,
    );
  });
});

describe("bot-owned control state", () => {
  require("./issue-translation-persistence.cases.cjs");
  require("./issue-translation-history.cases.cjs");
});

describe("eligibility", () => {
  it("allows meaningful title with short body", () => {
    const decision = shouldTranslate({
      sourceTitle: "Ein sehr langer deutscher Titel für das Problem",
      sourceBody: "kurz",
      priorState: null,
      now: Date.now(),
    });
    assert.equal(decision.ok, true);
  });

  it("re-translates after title-only edits", () => {
    const now = 1_700_000_000_000;
    const priorState = {
      v: 2,
      sourceHash: hashTranslationSource({ title: "Alt", body: SOURCE }),
      attemptedAt: now - 120_000,
      recent: [now - 120_000],
      requiresTranslation: true,
      detectedLanguage: "German",
    };
    const decision = shouldTranslate({
      sourceTitle: "Neuer deutscher Titel",
      sourceBody: SOURCE,
      priorState,
      now,
    });
    assert.equal(decision.ok, true);
  });
});

describe("appendTranslationBlock", () => {
  it("replaces an existing generated block exactly once", () => {
    const first = appendTranslationBlock(SOURCE, "First");
    const second = appendTranslationBlock(first, "Second");
    assert.equal((second.match(new RegExp(MARKER, "g")) || []).length, 1);
    assert.ok(second.includes("Second"));
  });

  it("truncates translations that would exceed the issue body limit", () => {
    const big = "x".repeat(60_000);
    const fitted = fitTranslationBody(big, "y".repeat(80_000));
    const next = appendTranslationBlock(big, fitted);
    assert.ok(next.length <= ISSUE_BODY_MAX);
    assert.match(fitted, /truncated to fit GitHub issue body limit/);
  });
});

require("./issue-translation-comments.cases.cjs");
