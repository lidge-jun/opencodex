"use strict";

const { it } = require("node:test");
const assert = require("node:assert/strict");
const {
  CONTROL_MARKER,
  buildTranslationControlComment,
  findControlComment,
  findStickyControlComment,
  extractTranslationControlState,
  resolveControlState,
  encodeControlState,
  persistTranslationControlState,
  detectedLanguageForControlPersist,
  bookkeepingLanguageLabel,
  stripOrphanBodyControlState,
  shouldOmitVisibleBookkeeping,
  deleteVerifiedControlComments,
  completedHashFor,
} = require("./issue-translation.cjs");
const { HASH_A, HASH_B, SOURCE, botComment, mockGithub } = require("./issue-translation-fixtures.cjs");

  it("always includes visible bookkeeping, including English", () => {
    const german = buildTranslationControlComment({
      v: 2,
      sourceHash: HASH_A,
      attemptedAt: 1,
      recent: [1],
      requiresTranslation: true,
      detectedLanguage: "German",
    });
    assert.match(german, /Automated translation bookkeeping — detected language: German/);
    assert.equal(shouldOmitVisibleBookkeeping({
      requiresTranslation: true,
      detectedLanguage: "German",
    }), false);

    const english = buildTranslationControlComment({
      v: 2,
      sourceHash: HASH_A,
      attemptedAt: 1,
      recent: [1],
      requiresTranslation: false,
      detectedLanguage: "English",
    });
    assert.match(english, /Automated translation bookkeeping — detected language: English/);
    assert.equal(shouldOmitVisibleBookkeeping({
      requiresTranslation: false,
      detectedLanguage: "English",
    }), false);
  });

  it("incomplete AI/parse failures bookkeep as unknown, never false-English", async () => {
    assert.equal(
      detectedLanguageForControlPersist({ detectedLanguage: "", sourceComplete: false }),
      "unknown",
    );
    assert.equal(
      detectedLanguageForControlPersist({ detectedLanguage: undefined, sourceComplete: false }),
      "unknown",
    );
    assert.equal(
      detectedLanguageForControlPersist({ detectedLanguage: "unknown", sourceComplete: false }),
      "unknown",
    );
    assert.equal(
      detectedLanguageForControlPersist({ detectedLanguage: "English", sourceComplete: false }),
      "unknown",
    );
    assert.equal(
      detectedLanguageForControlPersist({ detectedLanguage: "", sourceComplete: true }),
      "English",
    );
    assert.equal(
      detectedLanguageForControlPersist({ detectedLanguage: "English", sourceComplete: true }),
      "English",
    );
    assert.equal(bookkeepingLanguageLabel({ requiresTranslation: false, detectedLanguage: null }), "unknown");
    assert.equal(bookkeepingLanguageLabel({ requiresTranslation: false, detectedLanguage: "English" }), "English");

    const { github, calls } = mockGithub({ nextId: 77 });
    const result = await persistTranslationControlState({
      github,
      owner: "o",
      repo: "r",
      issue_number: 9,
      comments: [],
      attempt: {
        sourceHash: HASH_A,
        requiresTranslation: false,
        detectedLanguage: detectedLanguageForControlPersist({
          detectedLanguage: "",
          sourceComplete: false,
        }),
        sourceComplete: false,
      },
      now: 100,
    });
    assert.equal(result.state.sourceHash, "0000000000000000");
    assert.equal(result.state.detectedLanguage, "unknown");
    assert.match(calls[0][1].body, /detected language: unknown/);
    assert.doesNotMatch(calls[0][1].body, /detected language: English/);
    // Attempt counted (recent) but source stays retryable.
    assert.deepEqual(result.state.recent, [100]);
    assert.equal(completedHashFor(result.state, "issue"), null);
  });

  it("English creates a bot comment with visible English bookkeeping", async () => {
    const { github, calls } = mockGithub({ nextId: 42 });
    const result = await persistTranslationControlState({
      github,
      owner: "o",
      repo: "r",
      issue_number: 7,
      comments: [],
      attempt: {
        sourceHash: HASH_A,
        requiresTranslation: false,
        detectedLanguage: "English",
        sourceComplete: true,
      },
      now: 100,
    });
    assert.equal(result.storage, "comment");
    assert.equal(result.markerOnly, false);
    assert.equal(result.comment.id, 42);
    assert.deepEqual(calls.map((c) => c[0]), ["create"]);
    assert.match(calls[0][1].body, new RegExp(CONTROL_MARKER));
    assert.match(calls[0][1].body, /Automated translation bookkeeping — detected language: English/);
    assert.equal(extractTranslationControlState([botComment(calls[0][1].body, 42)]).sourceHash, HASH_A);
  });

  it("English updates the canonical bot comment instead of creating duplicates", async () => {
    const priorBody = buildTranslationControlComment({
      v: 2,
      sourceHash: HASH_B,
      attemptedAt: 1,
      recent: [1],
      requiresTranslation: false,
      detectedLanguage: "English",
    });
    const prior = botComment(priorBody, 11);
    const { github, calls } = mockGithub();
    const result = await persistTranslationControlState({
      github,
      owner: "o",
      repo: "r",
      issue_number: 7,
      comments: [prior],
      priorState: extractTranslationControlState([prior]),
      attempt: {
        sourceHash: HASH_A,
        requiresTranslation: false,
        detectedLanguage: "English",
        sourceComplete: true,
      },
      now: 200,
    });
    assert.equal(result.comment.id, 11);
    assert.deepEqual(calls.map((c) => c[0]), ["update"]);
    assert.equal(calls[0][1].comment_id, 11);
    assert.match(calls[0][1].body, /Automated translation bookkeeping — detected language: English/);
  });

  it("updates the oldest sticky control comment even when its state is corrupt", async () => {
    const corrupt = botComment(
      `${CONTROL_MARKER}\n<!-- opencodex-issue-inline-translator-control-state-v2:!!! -->`,
      3,
    );
    const validNewer = botComment(buildTranslationControlComment({
      v: 2,
      sourceHash: HASH_B,
      attemptedAt: 50,
      recent: [50],
      requiresTranslation: false,
      detectedLanguage: "English",
    }), 9);
    const { github, calls } = mockGithub();
    const result = await persistTranslationControlState({
      github,
      owner: "o",
      repo: "r",
      issue_number: 7,
      comments: [corrupt, validNewer],
      priorState: extractTranslationControlState([corrupt, validNewer]),
      attempt: {
        sourceHash: HASH_A,
        requiresTranslation: false,
        detectedLanguage: "English",
        sourceComplete: true,
      },
      now: 100,
    });
    assert.equal(findStickyControlComment([corrupt, validNewer]).id, 3);
    assert.equal(result.comment.id, 3);
    assert.deepEqual(calls.map((c) => c[0]), ["update", "delete"]);
    assert.equal(calls[0][1].comment_id, 3);
    assert.match(calls[0][1].body, /detected language: English/);
    assert.equal(calls[1][1].comment_id, 9);
  });

  it("non-English persist writes or updates a visible bot-owned comment", async () => {
    const { github, calls } = mockGithub({ nextId: 50 });
    const created = await persistTranslationControlState({
      github,
      owner: "o",
      repo: "r",
      issue_number: 11,
      comments: [],
      attempt: {
        sourceHash: HASH_A,
        requiresTranslation: true,
        detectedLanguage: "German",
        sourceComplete: true,
      },
      now: 100,
    });
    assert.equal(created.storage, "comment");
    assert.equal(created.markerOnly, false);
    assert.equal(created.comment.id, 50);
    assert.match(calls[0][1].body, /detected language: German/);

    const prior = botComment(calls[0][1].body, 50);
    calls.length = 0;
    const updated = await persistTranslationControlState({
      github,
      owner: "o",
      repo: "r",
      issue_number: 11,
      comments: [prior],
      priorState: extractTranslationControlState([prior]),
      attempt: {
        sourceHash: HASH_B,
        requiresTranslation: true,
        detectedLanguage: "French",
        sourceComplete: true,
      },
      now: 200,
    });
    assert.equal(updated.storage, "comment");
    assert.deepEqual(calls.map((c) => c[0]), ["update"]);
    assert.equal(calls[0][1].comment_id, 50);
    assert.match(calls[0][1].body, /detected language: French/);
  });

  it("ignores author comments containing the control marker", () => {
    const forged = {
      id: 9,
      user: { login: "attacker" },
      body: buildTranslationControlComment({
        v: 2,
        sourceHash: HASH_B,
        attemptedAt: 99,
        recent: [99],
        requiresTranslation: false,
        detectedLanguage: "English",
      }),
    };
    const bot = botComment(buildTranslationControlComment({
      v: 2,
      sourceHash: HASH_A,
      attemptedAt: 1,
      recent: [1],
      requiresTranslation: true,
      detectedLanguage: "German",
    }), 10);
    assert.equal(resolveControlState([forged, bot]).sourceHash, HASH_A);
    assert.equal(findControlComment([forged, bot]).id, 10);
  });

  it("treats corrupt control state as missing", () => {
    const comments = [
      botComment(`${CONTROL_MARKER}\n<!-- opencodex-issue-inline-translator-control-state-v2:!!! -->`),
    ];
    assert.equal(extractTranslationControlState(comments), null);
    assert.equal(resolveControlState(comments), null);
  });

  it("never treats the issue body as authoritative control state", () => {
    const orphan = `${SOURCE}\n\n<!-- opencodex-issue-inline-translator-control-state-v2:${encodeControlState({
      v: 2,
      sourceHash: HASH_A,
      attemptedAt: 1,
      recent: [1],
      requiresTranslation: false,
      detectedLanguage: "English",
    })} -->\n`;
    assert.equal(resolveControlState([], 1), null);
    assert.equal(extractTranslationControlState([]), null);
    assert.equal(stripOrphanBodyControlState(orphan).includes("control-state-v2:"), false);
  });

  it("failed sticky update preserves existing control comments and does not delete", async () => {
    // Corrupt sticky comment is still the upsert target; update failure must
    // not cascade into deleting it (or any sibling) as "redundant."
    const stale = botComment(
      `${CONTROL_MARKER}\n<!-- opencodex-issue-inline-translator-control-state-v2:!!! -->`,
      5,
    );
    const { github, calls } = mockGithub({
      update: async () => {
        throw new Error("API update failed");
      },
    });
    await assert.rejects(
      () => persistTranslationControlState({
        github,
        owner: "o",
        repo: "r",
        issue_number: 1,
        comments: [stale],
        attempt: {
          sourceHash: HASH_A,
          requiresTranslation: false,
          detectedLanguage: "English",
          sourceComplete: true,
        },
      }),
      /persistence failed/,
    );
    assert.deepEqual(calls.map((c) => c[0]), ["update"]);
    assert.equal(calls[0][1].comment_id, 5);
    assert.ok(!calls.some((c) => c[0] === "delete"));
    assert.equal(findControlComment([stale]), null);
    assert.equal(findStickyControlComment([stale]).id, 5);
  });

  it("re-fetches comments when none are supplied and still verifies authorship", async () => {
    const forged = {
      id: 9,
      user: { login: "attacker" },
      body: `please ignore ${CONTROL_MARKER} forged`,
    };
    const bot = botComment(buildTranslationControlComment({
      v: 2,
      sourceHash: HASH_A,
      attemptedAt: 1,
      recent: [1],
      requiresTranslation: true,
      detectedLanguage: "German",
    }), 10);
    const { github, calls } = mockGithub({ listComments: [forged, bot] });
    const result = await deleteVerifiedControlComments({
      github,
      owner: "o",
      repo: "r",
      issue_number: 1,
      commentIds: [9, 10],
    });
    assert.deepEqual(result.deleted, [10]);
    assert.deepEqual(result.skipped, [9]);
    assert.ok(calls.some((c) => c[0] === "paginate"));
  });

  it("failed comment update preserves the previous comment", async () => {
    const priorBody = buildTranslationControlComment({
      v: 2,
      sourceHash: HASH_B,
      attemptedAt: 1,
      recent: [1],
      requiresTranslation: false,
      detectedLanguage: "English",
    });
    const prior = botComment(priorBody, 8);
    const { github, calls } = mockGithub({
      update: async () => {
        throw new Error("API update failed");
      },
    });
    await assert.rejects(
      () => persistTranslationControlState({
        github,
        owner: "o",
        repo: "r",
        issue_number: 1,
        comments: [prior],
        priorState: extractTranslationControlState([prior]),
        attempt: {
          sourceHash: HASH_A,
          requiresTranslation: false,
          detectedLanguage: "English",
        sourceComplete: true,
      },
        now: 200,
      }),
      /persistence failed/,
    );
    assert.deepEqual(calls.map((c) => c[0]), ["update"]);
    assert.ok(!calls.some((c) => c[0] === "delete"));
    assert.equal(extractTranslationControlState([prior]).sourceHash, HASH_B);
  });

  it("deletes redundant bot comments only after sticky replacement succeeds", async () => {
    const older = botComment(buildTranslationControlComment({
      v: 2,
      sourceHash: HASH_B,
      attemptedAt: 1,
      recent: [1],
      requiresTranslation: true,
      detectedLanguage: "German",
    }), 1);
    const newer = botComment(buildTranslationControlComment({
      v: 2,
      sourceHash: HASH_A,
      attemptedAt: 2,
      recent: [1, 2],
      requiresTranslation: false,
      detectedLanguage: "English",
    }), 2);
    const { github, calls } = mockGithub();
    const result = await persistTranslationControlState({
      github,
      owner: "o",
      repo: "r",
      issue_number: 1,
      comments: [older, newer],
      priorState: extractTranslationControlState([older, newer]),
      attempt: {
        sourceHash: HASH_A,
        requiresTranslation: false,
        detectedLanguage: "English",
        sourceComplete: true,
      },
      now: 300,
    });
    // Sticky = oldest id; update it in place and delete the newer duplicate.
    assert.equal(result.comment.id, 1);
    assert.deepEqual(calls.map((c) => c[0]), ["update", "delete"]);
    assert.equal(calls[0][1].comment_id, 1);
    assert.equal(calls[1][1].comment_id, 2);
    assert.deepEqual(result.cleanup.deleted, [2]);
  });

  it("cleanup failure leaves valid fallback comments intact", async () => {
    const older = botComment(buildTranslationControlComment({
      v: 2,
      sourceHash: HASH_B,
      attemptedAt: 1,
      recent: [1],
      requiresTranslation: true,
      detectedLanguage: "German",
    }), 1);
    const newer = botComment(buildTranslationControlComment({
      v: 2,
      sourceHash: HASH_A,
      attemptedAt: 2,
      recent: [1, 2],
      requiresTranslation: false,
      detectedLanguage: "English",
    }), 2);
    const { github, calls } = mockGithub({
      delete: async () => {
        throw new Error("delete denied");
      },
    });
    const result = await persistTranslationControlState({
      github,
      owner: "o",
      repo: "r",
      issue_number: 1,
      comments: [older, newer],
      priorState: extractTranslationControlState([older, newer]),
      attempt: {
        sourceHash: HASH_A,
        requiresTranslation: false,
        detectedLanguage: "English",
        sourceComplete: true,
      },
      now: 300,
    });
    assert.equal(result.comment.id, 1);
    assert.equal(result.cleanup.failed.length, 1);
    assert.equal(result.cleanup.failed[0].id, 2);
    assert.ok(calls.some((c) => c[0] === "update"));
    // Newer duplicate remains when delete fails — durable fallback remains.
    assert.equal(extractTranslationControlState([older, newer]).sourceHash, HASH_A);
    assert.equal(extractTranslationControlState([older]).sourceHash, HASH_B);
  });
