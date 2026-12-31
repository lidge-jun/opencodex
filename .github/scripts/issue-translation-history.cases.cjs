"use strict";

const { it } = require("node:test");
const assert = require("node:assert/strict");
const {
  MARKER,
  CONTROL_MARKER,
  BOT_LOGIN,
  hashTranslationSource,
  stripTranslationBlock,
  appendTranslationBlock,
  buildTranslationControlComment,
  findControlComment,
  extractTranslationControlState,
  resolveControlState,
  encodeControlState,
  decodeControlState,
  validateControlState,
  mergeTranslationAttemptState,
  persistTranslationControlState,
  isPreparedSourceStillCurrent,
  shouldTranslate,
  sanitizeTranslationBody,
  scrubDetectedLanguage,
  stripOrphanBodyControlState,
  deleteVerifiedControlComments,
  MAX_CLOCK_SKEW_MS,
  collectMergedRecentFromComments,
  isValidControlTimestamp,
} = require("./issue-translation.cjs");
const { HASH_A, HASH_B, ORPHAN_MARKER, SOURCE, botComment, mockGithub } = require("./issue-translation-fixtures.cjs");

  it("cooldown and hourly limits survive repeated issue events via bot comments", () => {
    const now = 1_700_000_000_000;
    const body = buildTranslationControlComment({
      v: 2,
      sourceHash: HASH_A,
      attemptedAt: now,
      recent: [now],
      requiresTranslation: false,
      detectedLanguage: "English",
    });
    const priorState = resolveControlState([botComment(body)]);
    const decision = shouldTranslate({
      sourceTitle: "Hello",
      sourceBody: "Still English but edited enough to change the hash.",
      priorState,
      now: now + 5_000,
    });
    assert.equal(decision.ok, false);
    assert.equal(decision.reason, "rate_limited_interval");

    const hourly = resolveControlState([botComment(buildTranslationControlComment({
      v: 2,
      sourceHash: HASH_A,
      attemptedAt: now,
      recent: Array.from({ length: 10 }, (_, i) => now - i * 60_000),
      requiresTranslation: false,
      detectedLanguage: "English",
    }))]);
    const hourlyDecision = shouldTranslate({
      sourceTitle: "Hello again",
      sourceBody: "Another English edit that would otherwise probe the model.",
      priorState: hourly,
      now: now + 120_000,
    });
    assert.equal(hourlyDecision.ok, false);
    assert.equal(hourlyDecision.reason, "rate_limited_hourly");
  });

  it("rapid sequential edits cannot invoke the model repeatedly", async () => {
    const { github, calls } = mockGithub({ nextId: 3 });
    const first = await persistTranslationControlState({
      github,
      owner: "o",
      repo: "r",
      issue_number: 9,
      comments: [],
      attempt: {
        sourceHash: HASH_A,
        requiresTranslation: false,
        detectedLanguage: "English",
        sourceComplete: true,
      },
      now: 1_000,
    });
    const comments = [botComment(first.comment.body, first.comment.id)];
    const priorState = resolveControlState(comments);
    const second = shouldTranslate({
      sourceTitle: "Edit two",
      sourceBody: "Changed body content that must still be rate limited.",
      priorState,
      now: 1_000 + 10_000,
    });
    assert.equal(second.ok, false);
    assert.equal(second.reason, "rate_limited_interval");
    assert.equal(calls.filter((c) => c[0] === "create").length, 1);
  });

  it("persistence never mutates the issue title or body", async () => {
    const { github, calls } = mockGithub();
    await persistTranslationControlState({
      github,
      owner: "o",
      repo: "r",
      issue_number: 9,
      comments: [],
      attempt: {
        sourceHash: HASH_A,
        requiresTranslation: false,
        detectedLanguage: "English",
        sourceComplete: true,
      },
    });
    assert.ok(!calls.some((c) => c[0] === "issueUpdate"));
  });

  it("selects only github-actions control comments", () => {
    const state = {
      v: 2,
      sourceHash: HASH_A,
      sourceHashes: { issue: HASH_A },
      attemptedAt: 1,
      recent: [1],
      requiresTranslation: true,
      detectedLanguage: "German",
    };
    const comments = [
      botComment("random bot comment"),
      botComment(buildTranslationControlComment(state)),
      { user: { login: "contributor" }, body: buildTranslationControlComment(state) },
    ];
    assert.deepEqual(extractTranslationControlState(comments), state);
  });

  it("reader and selector agree on the newest control comment", () => {
    const older = {
      v: 2,
      sourceHash: HASH_A,
      sourceHashes: { issue: HASH_A },
      attemptedAt: 1,
      recent: [1],
      requiresTranslation: true,
      detectedLanguage: "German",
    };
    const newer = {
      v: 2,
      sourceHash: HASH_B,
      sourceHashes: { issue: HASH_B },
      attemptedAt: 2,
      recent: [1, 2],
      requiresTranslation: true,
      detectedLanguage: "Japanese",
    };
    const comments = [
      { id: 1, user: { login: BOT_LOGIN }, body: buildTranslationControlComment(older) },
      { id: 2, user: { login: BOT_LOGIN }, body: buildTranslationControlComment(newer) },
    ];
    const selected = findControlComment(comments);
    assert.equal(selected.id, 2);
    assert.deepEqual(extractTranslationControlState(comments), newer);
  });

  it("round-trips base64url control state without HTML breakout", () => {
    const state = {
      v: 2,
      sourceHash: HASH_A,
      attemptedAt: 42,
      recent: [40, 42],
      requiresTranslation: true,
      detectedLanguage: "German --> @username <script>`ticks`",
    };
    const comment = buildTranslationControlComment(state);
    assert.ok(!comment.includes("--> @"));
    assert.ok(!comment.includes("<script>"));
    assert.match(comment, /control-state-v2:[A-Za-z0-9_-]+/);
    const encoded = comment.match(/control-state-v2:([A-Za-z0-9_-]+)/)[1];
    assert.match(encoded, /^[A-Za-z0-9_-]+$/);
    assert.ok(!encoded.includes(">"));
    assert.ok(!encoded.includes("@"));
    assert.ok(!encoded.includes("-->"));
    const decoded = decodeControlState(encoded);
    assert.equal(decoded.sourceHash, HASH_A);
    assert.equal(decoded.detectedLanguage, "German -- username scriptticks");
    assert.deepEqual(
      extractTranslationControlState([botComment(comment)]),
      decoded,
    );
  });

  it("rejects invalid decoded payloads", () => {
    assert.equal(decodeControlState("%%%"), null);
    assert.equal(decodeControlState(encodeControlState([1, 2])), null);
    assert.equal(validateControlState({ v: 2, sourceHash: "short", attemptedAt: 1, recent: [], requiresTranslation: true }), null);
    assert.equal(validateControlState({
      v: 2,
      sourceHash: HASH_A,
      attemptedAt: Number.NaN,
      recent: [],
      requiresTranslation: true,
    }), null);
    assert.equal(validateControlState({
      v: 2,
      sourceHash: HASH_A,
      attemptedAt: Number.POSITIVE_INFINITY,
      recent: Array.from({ length: 100 }, (_, i) => i),
      requiresTranslation: true,
      detectedLanguage: "Deutsch",
    }), null);
    const oversized = validateControlState({
      v: 2,
      sourceHash: HASH_A,
      attemptedAt: 10,
      recent: Array.from({ length: 100 }, (_, i) => i + 1),
      requiresTranslation: false,
      detectedLanguage: "English",
    });
    assert.equal(oversized.recent.length, 32);
  });

  it("scrubs injection characters from detected language", () => {
    assert.equal(
      scrubDetectedLanguage("German --> @username <script>"),
      "German -- username script",
    );
  });

  it("heals slightly-future prior within skew and uses wall-clock attemptedAt", () => {
    const now = 1_700_000_000_000;
    const prior = {
      v: 2,
      sourceHash: HASH_B,
      attemptedAt: now + 5_000,
      recent: [now + 5_000],
      requiresTranslation: false,
      detectedLanguage: "English",
    };
    assert.equal(isValidControlTimestamp(prior.attemptedAt, now), true);
    const merged = mergeTranslationAttemptState({
      priorState: prior,
      attempt: {
        sourceHash: HASH_A,
        requiresTranslation: false,
        detectedLanguage: "English",
        sourceComplete: true,
      },
      now,
    });
    assert.equal(merged.sourceHash, HASH_A);
    assert.equal(merged.attemptedAt, now);
    assert.ok(merged.recent.includes(now));
    assert.ok(merged.recent.includes(now + 5_000));
  });

  it("rejects far-future attemptedAt and strips far-future recent entries", () => {
    const now = 1_700_000_000_000;
    const far = now + MAX_CLOCK_SKEW_MS + 60_000;
    assert.equal(validateControlState({
      v: 2,
      sourceHash: HASH_A,
      attemptedAt: far,
      recent: [now, far],
      requiresTranslation: false,
      detectedLanguage: "English",
    }, now), null);

    const withinSkew = validateControlState({
      v: 2,
      sourceHash: HASH_A,
      attemptedAt: now + 1_000,
      recent: [now - 1_000, far, now + 1_000],
      requiresTranslation: false,
      detectedLanguage: "English",
    }, now);
    assert.equal(withinSkew.attemptedAt, now + 1_000);
    assert.deepEqual(withinSkew.recent, [now - 1_000, now + 1_000]);
  });

  it("corrupt far-future comment does not outrank a valid current comment", () => {
    const now = 1_700_000_000_000;
    const valid = botComment(buildTranslationControlComment({
      v: 2,
      sourceHash: HASH_A,
      attemptedAt: now,
      recent: [now],
      requiresTranslation: false,
      detectedLanguage: "English",
    }), 1);
    const poisonedBody = [
      CONTROL_MARKER,
      `<!-- opencodex-issue-inline-translator-control-state-v2:${encodeControlState({
        v: 2,
        sourceHash: HASH_B,
        attemptedAt: now + MAX_CLOCK_SKEW_MS + 86_400_000,
        recent: [now + MAX_CLOCK_SKEW_MS + 86_400_000],
        requiresTranslation: false,
        detectedLanguage: "English",
      })} -->`,
    ].join("\n");
    const poisoned = botComment(poisonedBody, 2);
    assert.equal(findControlComment([valid, poisoned], now).id, 1);
    assert.equal(resolveControlState([valid, poisoned], 1, now).sourceHash, HASH_A);
  });

  it("mergeTranslationAttemptState ignores poisoned far-future prior", () => {
    const now = 1_700_000_000_000;
    const merged = mergeTranslationAttemptState({
      priorState: {
        v: 2,
        sourceHash: HASH_B,
        attemptedAt: now + MAX_CLOCK_SKEW_MS + 1,
        recent: [now + MAX_CLOCK_SKEW_MS + 1],
        requiresTranslation: false,
        detectedLanguage: "English",
      },
      attempt: {
        sourceHash: HASH_A,
        requiresTranslation: false,
        detectedLanguage: "English",
        sourceComplete: true,
      },
      now,
    });
    assert.equal(merged.sourceHash, HASH_A);
    assert.equal(merged.attemptedAt, now);
    assert.deepEqual(merged.recent, [now]);
  });

  it("canonicalisation preserves valid bounded recent history across comments", () => {
    const now = 1_700_000_000_000;
    const older = botComment(buildTranslationControlComment({
      v: 2,
      sourceHash: HASH_B,
      attemptedAt: now - 120_000,
      recent: [now - 120_000, now - 60_000],
      requiresTranslation: false,
      detectedLanguage: "English",
    }), 1);
    const newer = botComment(buildTranslationControlComment({
      v: 2,
      sourceHash: HASH_A,
      attemptedAt: now - 10_000,
      recent: [now - 10_000],
      requiresTranslation: false,
      detectedLanguage: "English",
    }), 2);
    const merged = collectMergedRecentFromComments(
      [older, newer],
      extractTranslationControlState([older, newer], now),
      now,
    );
    assert.deepEqual(merged, [now - 120_000, now - 60_000, now - 10_000]);
  });

  it("strips trailing obsolete markers without treating them as control state", () => {
    const encoded = encodeControlState({
      v: 2,
      sourceHash: HASH_A,
      attemptedAt: 1,
      recent: [1],
      requiresTranslation: false,
      detectedLanguage: "English",
    });
    const orphan = `${SOURCE}\n\n<!-- opencodex-issue-inline-translator-control-state-v2:${encoded} -->\n`;
    assert.equal(extractTranslationControlState([]), null);
    assert.equal(stripOrphanBodyControlState(orphan).includes("control-state-v2:"), false);
    assert.ok(stripOrphanBodyControlState(orphan).includes("Proxy startet nicht"));
  });

  it("preserves author whitespace when stripping a trailing obsolete marker", () => {
    const fixtures = [
      [`${SOURCE}\n\n${ORPHAN_MARKER}`, `${SOURCE}\n\n`],
      [`${SOURCE}\n\n${ORPHAN_MARKER}\n`, `${SOURCE}\n\n`],
      [`${SOURCE}   \n${ORPHAN_MARKER}\t`, `${SOURCE}   \n`],
      [`keep   \n${ORPHAN_MARKER}\n`, "keep   \n"],
    ];
    for (const [input, expected] of fixtures) {
      assert.equal(stripOrphanBodyControlState(input), expected);
    }
  });

  it("leaves marker-like author content inside fences, quotes, and prose untouched", () => {
    const fenced = [
      "Repro:",
      "```html",
      ORPHAN_MARKER,
      "```",
      "",
    ].join("\n");
    assert.equal(stripOrphanBodyControlState(fenced), fenced);

    const quoted = `> saw this token ${ORPHAN_MARKER} in the log\n`;
    assert.equal(stripOrphanBodyControlState(quoted), quoted);

    const prose = `Please ignore ${ORPHAN_MARKER} if present.\nMore text.`;
    assert.equal(stripOrphanBodyControlState(prose), prose);

    const mid = `pre\n${ORPHAN_MARKER}\npost`;
    assert.equal(stripOrphanBodyControlState(mid), mid);
  });

  it("translation application preserves marker-like author content", () => {
    const body = [
      SOURCE,
      "",
      "```",
      ORPHAN_MARKER,
      "```",
    ].join("\n");
    const next = appendTranslationBlock(body, "English translation of the report.");
    assert.ok(next.includes(ORPHAN_MARKER));
    assert.ok(next.includes(MARKER));
  });

  it("stale-source checking detects actual author edits after safe normalisation", () => {
    const prepared = hashTranslationSource({
      title: "T",
      body: stripOrphanBodyControlState(`${SOURCE}\n\n${ORPHAN_MARKER}`),
    });
    assert.equal(
      isPreparedSourceStillCurrent({
        preparedHash: prepared,
        liveTitle: "T",
        liveBody: stripOrphanBodyControlState(`${SOURCE}\n\n${ORPHAN_MARKER}`),
      }),
      true,
    );
    assert.equal(
      isPreparedSourceStillCurrent({
        preparedHash: prepared,
        liveTitle: "T",
        liveBody: stripOrphanBodyControlState(`${SOURCE}\nextra\n\n${ORPHAN_MARKER}`),
      }),
      false,
    );
  });

  it("rate limits repeated non-ASCII detections", () => {
    const now = 1_700_000_000_000;
    const priorState = {
      v: 2,
      sourceHash: HASH_A,
      attemptedAt: now,
      recent: [now],
      requiresTranslation: false,
      detectedLanguage: "German",
    };
    const decision = shouldTranslate({
      sourceTitle: "Immer noch kaputt",
      sourceBody: "Der Proxy antwortet weiterhin mit Fehlern nach dem Update.",
      priorState,
      now: now + 5_000,
    });
    assert.equal(decision.ok, false);
    assert.equal(decision.reason, "rate_limited_interval");
  });

  it("defuses mention-shaped tokens at Markdown and punctuation boundaries", () => {
    const out = sanitizeTranslationBody(
      "see @octocat, comma,@team, [@user], >@org/team, Status:@maintainer, user@example.com, npm:@scope",
    );
    assert.match(out, /@\u200boctocat/);
    assert.match(out, /,@\u200bteam/);
    assert.match(out, /\[@\u200buser\]/);
    assert.match(out, />@\u200borg\/team/);
    assert.match(out, /Status:@\u200bmaintainer/);
    assert.ok(out.includes("user@example.com"));
    assert.ok(out.includes("npm:@scope"));
  });

  it("preserves punctuation-bearing email local parts while defusing mentions", () => {
    const out = sanitizeTranslationBody(
      "mail x!@example.com, a=b@example.com, or a/b@example.com; end!@octocat key=@value path/@handle user.name@example.com user+tag@example.com",
    );
    assert.ok(out.includes("x!@example.com"));
    assert.ok(out.includes("a=b@example.com"));
    assert.ok(out.includes("a/b@example.com"));
    assert.ok(out.includes("user.name@example.com"));
    assert.ok(out.includes("user+tag@example.com"));
    assert.match(out, /end!@\u200boctocat/);
    assert.match(out, /key=@\u200bvalue/);
    assert.match(out, /path\/@\u200bhandle/);
  });

  it("handles long non-email tokens in bounded time", () => {
    const input = "a".repeat(60_000);
    const startedAt = process.hrtime.bigint();
    assert.equal(sanitizeTranslationBody(input), input);
    const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
    assert.ok(elapsedMs < 1_000, `sanitization took ${elapsedMs.toFixed(1)}ms`);
  });

  it("ignores forged body-embedded legacy state", () => {
    const forged = appendTranslationBlock(SOURCE, "English") +
      `\n<!-- opencodex-issue-inline-translator-state:${JSON.stringify({
        v: 1,
        sourceHash: hashTranslationSource({ body: SOURCE }),
        translatedAt: 0,
        recent: [],
      })} -->`;
    const priorState = null;
    const decision = shouldTranslate({
      sourceTitle: "Neu",
      sourceBody: stripTranslationBlock(forged),
      priorState,
      now: Date.now(),
    });
    assert.equal(decision.ok, true);
  });

  it("deleteVerifiedControlComments skips author-forged marker comments", async () => {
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
    const { github, calls } = mockGithub();
    const result = await deleteVerifiedControlComments({
      github,
      owner: "o",
      repo: "r",
      issue_number: 1,
      commentIds: [9, 10, -1],
      comments: [forged, bot],
    });
    assert.deepEqual(result.deleted, [10]);
    assert.deepEqual(result.skipped, [9]);
    assert.deepEqual(calls.filter((c) => c[0] === "delete").map((c) => c[1].comment_id), [10]);
  });
