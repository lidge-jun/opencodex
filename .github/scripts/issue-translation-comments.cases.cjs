"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  MARKER,
  CONTROL_MARKER,
  DEFAULT_RATE_LIMIT,
  hashTranslationSource,
  stripTranslationBlock,
  mergeTranslationAttemptState,
  persistTranslationControlState,
  isPreparedSourceStillCurrent,
  shouldTranslate,
  commentSourceTitle,
  shouldSkipCommentTranslation,
  shouldTranslateComment,
  buildTranslatedCommentBody,
  missingRequiredTranslationFields,
} = require("./issue-translation.cjs");
const { HASH_A, mockGithub } = require("./issue-translation-fixtures.cjs");

describe("issue comment translation", () => {
  const koreanComment = "관련: #508 (같은 Kiro adapter의 컨텍스트 토큰 보고 문제).";

  it("skips bots, control comments, and pull-request threads", () => {
    assert.equal(
      shouldSkipCommentTranslation({ user: { login: "github-actions[bot]", type: "Bot" }, body: koreanComment }),
      "bot_author",
    );
    assert.equal(
      shouldSkipCommentTranslation({ user: { login: "human", type: "User" }, body: CONTROL_MARKER + "\nx" }),
      "control_comment",
    );
    assert.equal(
      shouldSkipCommentTranslation(
        { id: 1, user: { login: "human", type: "User" }, body: koreanComment },
        { pull_request: { url: "https://example/pr/1" } },
      ),
      "pull_request",
    );
    assert.equal(
      shouldSkipCommentTranslation({ id: 1, user: { login: "human", type: "User" }, body: koreanComment }),
      null,
    );
  });

  it("hashes comments under comment:<id> so they do not collide with issue hashes", () => {
    const issueHash = hashTranslationSource({ title: "t", body: koreanComment });
    const commentHash = hashTranslationSource({
      title: commentSourceTitle(99),
      body: koreanComment,
    });
    assert.notEqual(issueHash, commentHash);
    assert.equal(commentSourceTitle(99), "comment:99");
  });

  it("allows a meaningful non-English comment and builds an in-place translation block", () => {
    const decision = shouldTranslateComment({
      comment: { id: 5084167162, user: { login: "jhste102lab", type: "User" }, body: koreanComment },
      issue: { number: 507 },
      priorState: null,
      now: Date.now(),
    });
    assert.equal(decision.ok, true);
    assert.equal(decision.sourceBody, koreanComment);
    assert.equal(decision.sourceTitle, "comment:5084167162");

    const next = buildTranslatedCommentBody(
      decision.sourceBody,
      "Related: #508 (same Kiro adapter context-token reporting issue).",
      "Korean",
    );
    assert.ok(next.startsWith(koreanComment));
    assert.ok(next.includes(MARKER));
    assert.ok(next.includes("Translated Message"));
    assert.ok(next.includes("Original language: Korean"));
    assert.equal(stripTranslationBlock(next), koreanComment);
  });

  it("rejects comments without a usable numeric id", () => {
    for (const id of [undefined, null, "5084167162", 0, -1, 1.5]) {
      const decision = shouldTranslateComment({
        comment: { id, user: { login: "human", type: "User" }, body: koreanComment },
        priorState: null,
        now: 1_700_000_000_000,
      });
      assert.equal(decision.ok, false, String(id));
      assert.equal(decision.reason, "invalid_comment_id", String(id));
    }
  });

  it("skips unchanged comment bodies via source hash", () => {
    const comment = { id: 7, user: { login: "human", type: "User" }, body: koreanComment };
    const first = shouldTranslateComment({ comment, priorState: null, now: 1_700_000_000_000 });
    assert.equal(first.ok, true);
    const completed = mergeTranslationAttemptState({
      priorState: null,
      attempt: {
        sourceHash: first.sourceHash,
        sourceKey: first.sourceKey,
        requiresTranslation: true,
        detectedLanguage: "Korean",
        sourceComplete: true,
      },
      now: 1_700_000_000_000 - 120_000,
    });
    const second = shouldTranslateComment({
      comment,
      priorState: completed,
      now: 1_700_000_000_000,
    });
    assert.equal(second.ok, false);
    assert.equal(second.reason, "unchanged_source");
  });

  it("keeps issue and comment completed hashes independent", () => {
    const now = 1_700_000_000_000;
    const issueTitle = "Meaningful German title for translation";
    const issueBody = "Ein ausreichend langer deutscher Issue-Text für den Test.";
    const issueHash = hashTranslationSource({ title: issueTitle, body: issueBody });
    const commentKey = commentSourceTitle(42);
    const commentHash = hashTranslationSource({ title: commentKey, body: koreanComment });

    const afterIssue = mergeTranslationAttemptState({
      priorState: null,
      attempt: {
        sourceHash: issueHash,
        sourceKey: "issue",
        requiresTranslation: true,
        detectedLanguage: "German",
        sourceComplete: true,
      },
      now,
    });
    assert.equal(afterIssue.sourceHashes.issue, issueHash);

    const afterComment = mergeTranslationAttemptState({
      priorState: afterIssue,
      attempt: {
        sourceHash: commentHash,
        sourceKey: commentKey,
        requiresTranslation: true,
        detectedLanguage: "Korean",
        sourceComplete: true,
      },
      now: now + 120_000,
    });
    assert.equal(afterComment.sourceHashes.issue, issueHash);
    assert.equal(afterComment.sourceHashes[commentKey], commentHash);

    assert.equal(
      shouldTranslate({
        sourceTitle: issueTitle,
        sourceBody: issueBody,
        sourceKey: "issue",
        priorState: afterComment,
        now: now + 240_000,
      }).reason,
      "unchanged_source",
    );
    assert.equal(
      shouldTranslateComment({
        comment: { id: 42, user: { login: "human", type: "User" }, body: koreanComment },
        priorState: afterComment,
        now: now + 240_000,
      }).reason,
      "unchanged_source",
    );
  });

  it("enforces minSourceChars on stripped comment body only", () => {
    const shortBody = "관련: #508"; // shorter than default minSourceChars (20)
    assert.ok(shortBody.length < DEFAULT_RATE_LIMIT.minSourceChars);
    assert.ok(commentSourceTitle(999999999).length >= 8);

    const decision = shouldTranslateComment({
      comment: { id: 999999999, user: { login: "human", type: "User" }, body: shortBody },
      issue: { number: 507 },
      priorState: null,
      now: Date.now(),
    });
    assert.equal(decision.ok, false);
    assert.equal(decision.reason, "source_too_short");
  });

  it("short comments do not become eligible via comment:<id> namespace padding", () => {
    // Namespace alone is long enough to satisfy a naive title+body length check.
    const id = 123456789012345;
    const title = commentSourceTitle(id);
    assert.ok((title + "\nx").length >= DEFAULT_RATE_LIMIT.minSourceChars);

    const decision = shouldTranslateComment({
      comment: { id, user: { login: "human", type: "User" }, body: "ok" },
      priorState: null,
      now: Date.now(),
    });
    assert.equal(decision.ok, false);
    assert.equal(decision.reason, "source_too_short");
  });

  it("stale-guards comment edits with isPreparedSourceStillCurrent", () => {
    const title = commentSourceTitle(42);
    const prepared = hashTranslationSource({ title, body: koreanComment });
    assert.equal(
      isPreparedSourceStillCurrent({
        preparedHash: prepared,
        liveTitle: title,
        liveBody: koreanComment,
      }),
      true,
    );
    assert.equal(
      isPreparedSourceStillCurrent({
        preparedHash: prepared,
        liveTitle: title,
        liveBody: koreanComment + " edited",
      }),
      false,
    );
  });
});

describe("missingRequiredTranslationFields", () => {
  it("requires translated title/body only when the matching source field is nonempty", () => {
    assert.deepEqual(
      missingRequiredTranslationFields({
        sourceTitle: "Deutscher Titel",
        sourceBody: "langer Text",
        translatedTitle: "",
        translatedBody: "English",
      }),
      ["title"],
    );
    assert.deepEqual(
      missingRequiredTranslationFields({
        sourceTitle: "Deutscher Titel",
        sourceBody: "langer Text",
        translatedTitle: "English title",
        translatedBody: "",
      }),
      ["body"],
    );
    assert.deepEqual(
      missingRequiredTranslationFields({
        sourceTitle: "Deutscher Titel",
        sourceBody: "langer Text",
        translatedTitle: "",
        translatedBody: "",
      }),
      ["title", "body"],
    );
    assert.deepEqual(
      missingRequiredTranslationFields({
        sourceTitle: "Deutscher Titel",
        sourceBody: "",
        translatedTitle: "English title",
        translatedBody: "",
      }),
      [],
    );
    assert.deepEqual(
      missingRequiredTranslationFields({
        sourceTitle: "",
        sourceBody: "관련: #508 (같은 Kiro adapter의 컨텍스트 토큰 보고 문제).",
        translatedTitle: "",
        translatedBody: "Related: #508",
      }),
      [],
    );
    assert.deepEqual(
      missingRequiredTranslationFields({
        sourceTitle: "",
        sourceBody: "관련: #508 (같은 Kiro adapter의 컨텍스트 토큰 보고 문제).",
        translatedTitle: "",
        translatedBody: "",
      }),
      ["body"],
    );
  });
});

describe("sourceComplete vs rate-limit attempts", () => {
  const TITLE = "Meaningful German title for translation";
  const BODY = "Ein ausreichend langer deutscher Issue-Text für den Test.";

  function attemptOutcome({ sourceComplete, sourceHash = HASH_A, now = 1_000 }) {
    return mergeTranslationAttemptState({
      priorState: null,
      attempt: {
        sourceHash,
        requiresTranslation: true,
        detectedLanguage: "Korean",
        sourceComplete,
      },
      now,
    });
  }

  it("incomplete attempts count toward rate limits but stay retryable after cooldown", () => {
    const now = 1_700_000_000_000;
    const hash = hashTranslationSource({ title: TITLE, body: BODY });

    for (const label of ["invalid_json", "empty_translation_body", "update_failure"]) {
      const incomplete = mergeTranslationAttemptState({
        priorState: null,
        attempt: {
          sourceHash: hash,
          requiresTranslation: label === "invalid_json" ? false : true,
          detectedLanguage: label === "invalid_json" ? "unknown" : "Korean",
          sourceComplete: false,
        },
        now,
      });
      assert.equal(incomplete.sourceHash, "0000000000000000", label);
      assert.equal(incomplete.attemptedAt, now, label);
      assert.ok(incomplete.recent.includes(now), label);

      const duringCooldown = shouldTranslate({
        sourceTitle: TITLE,
        sourceBody: BODY,
        priorState: incomplete,
        now: now + 10_000,
      });
      assert.equal(duringCooldown.ok, false, label);
      assert.equal(duringCooldown.reason, "rate_limited_interval", label);

      const afterCooldown = shouldTranslate({
        sourceTitle: TITLE,
        sourceBody: BODY,
        priorState: incomplete,
        now: now + 120_000,
      });
      assert.equal(afterCooldown.ok, true, label);
      assert.equal(afterCooldown.sourceHash, hash, label);
    }
  });

  it("completed no-translation and successful apply mark the source hash", () => {
    const now = 1_700_000_000_000;
    const hash = hashTranslationSource({ title: TITLE, body: BODY });

    const english = mergeTranslationAttemptState({
      priorState: null,
      attempt: {
        sourceHash: hash,
        sourceKey: "issue",
        requiresTranslation: false,
        detectedLanguage: "English",
        sourceComplete: true,
      },
      now,
    });
    assert.equal(english.sourceHash, hash);
    assert.equal(english.sourceHashes.issue, hash);
    assert.equal(
      shouldTranslate({
        sourceTitle: TITLE,
        sourceBody: BODY,
        priorState: english,
        now: now + 120_000,
      }).reason,
      "unchanged_source",
    );

    const applied = attemptOutcome({ sourceComplete: true, sourceHash: hash, now: now + 200_000 });
    assert.equal(applied.sourceHash, hash);
    assert.equal(
      shouldTranslate({
        sourceTitle: TITLE,
        sourceBody: BODY,
        priorState: applied,
        now: now + 320_000,
      }).reason,
      "unchanged_source",
    );
  });

  it("incomplete issue and comment attempts preserve a prior completed hash", async () => {
    const now = 1_700_000_000_000;
    const issueHash = hashTranslationSource({ title: TITLE, body: BODY });
    const commentBody = "관련: #508 (같은 Kiro adapter의 컨텍스트 토큰 보고 문제).";
    const commentHash = hashTranslationSource({
      title: commentSourceTitle(42),
      body: commentBody,
    });

    const completedIssue = mergeTranslationAttemptState({
      priorState: null,
      attempt: {
        sourceHash: issueHash,
        requiresTranslation: true,
        detectedLanguage: "German",
        sourceComplete: true,
      },
      now,
    });

    const failedCommentApply = mergeTranslationAttemptState({
      priorState: completedIssue,
      attempt: {
        sourceHash: commentHash,
        requiresTranslation: true,
        detectedLanguage: "Korean",
        sourceComplete: false,
      },
      now: now + 120_000,
    });
    assert.equal(failedCommentApply.sourceHash, issueHash);
    assert.equal(failedCommentApply.attemptedAt, now + 120_000);

    const retryComment = shouldTranslateComment({
      comment: { id: 42, user: { login: "human", type: "User" }, body: commentBody },
      priorState: failedCommentApply,
      now: now + 240_000,
    });
    assert.equal(retryComment.ok, true);
    assert.equal(retryComment.sourceHash, commentHash);

    const { github } = mockGithub({ nextId: 9 });
    const persisted = await persistTranslationControlState({
      github,
      owner: "o",
      repo: "r",
      issue_number: 1,
      comments: [],
      priorState: failedCommentApply,
      attempt: {
        sourceHash: commentHash,
        requiresTranslation: true,
        detectedLanguage: "Korean",
        sourceComplete: false,
      },
      now: now + 240_000,
    });
    assert.equal(persisted.state.sourceHash, issueHash);
  });
});
