"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  addedLines,
  assessHygiene,
  collectDeterministicHygieneFailures,
  countHeadRewrites,
  formatApprovalRecord,
  HEAD_BOUND_APPROVAL_LABELS,
  HYGIENE_FAILURE_HINTS,
  HYGIENE_GATE_LABELS,
  hasEmptyCatch,
  needsHeadRewriteCount,
  parseApprovalRecord,
  reconcileHeadBoundApprovals,
  resultLines,
  resultLinesByHunk,
} = require("./pr-hygiene.cjs");

describe("patch parsing", () => {
  it("returns added content without diff headers", () => {
    assert.deepEqual(addedLines("+++ b/a.ts\n+const x = 1;\n-old"), ["const x = 1;"]);
  });

  it("detects empty catch blocks across added lines", () => {
    assert.equal(hasEmptyCatch(["try { work(); } catch (error) {", "}"]), true);
    assert.equal(hasEmptyCatch(["catch (error) {", "report(error);", "}"]), false);
  });

  it("keeps hunk context and added lines for result scanning", () => {
    assert.deepEqual(
      resultLines(" catch (e) {\n-  report(e);\n }"),
      ["catch (e) {", "}"],
    );
  });
});

describe("assessHygiene", () => {
  it("requires regression coverage for behavior changes", () => {
    const failures = assessHygiene({ files: [{ filename: "src/router.ts", patch: "+change" }] });
    assert.equal(failures[0].code, "missing_regression_test");
  });

  it("accepts a prose edit to the source contributor guide", () => {
    const patch = "@@ -1 +1 @@\n-Old guidance\n+Review the mapped documents.";
    const guide = { filename: "src/AGENTS.md", status: "modified", patch };
    assert.deepEqual(assessHygiene({ files: [{ ...guide, filename: "AGENTS.md" }, guide] }), []);
    const runtime = { filename: "src/router.ts", status: "modified", patch: "+dispatch();" };
    assert.deepEqual(assessHygiene({ files: [guide, runtime] }).map(f => f.code), ["missing_regression_test"]);
  });

  it("retains coverage for other source markdown, path changes and unavailable guide diffs", () => {
    const guide = { filename: "src/AGENTS.md", status: "modified", patch: "@@ -1 +1 @@\n-old\n+new" };
    for (const file of [
      { ...guide, filename: "src/prompts/advisor.md" },
      { ...guide, filename: "src/prompts/AGENTS.md" },
      { ...guide, status: "renamed", previous_filename: "src/router.ts" },
      { ...guide, status: "renamed", previous_filename: guide.filename, filename: "docs/old.md" },
      { ...guide, status: "removed" },
      { ...guide, patch: undefined },
    ]) {
      assert.deepEqual(assessHygiene({ files: [file] }).map(f => f.code), ["missing_regression_test"]);
    }
  });

  it("accepts behavior changes with tests or approved exception", () => {
    assert.deepEqual(assessHygiene({ files: [
      { filename: "src/router.ts", patch: "+change" },
      { filename: "tests/routing/router.test.ts", patch: "+test" },
    ] }), []);
    assert.deepEqual(assessHygiene({
      files: [{ filename: "src/router.ts", patch: "+change" }],
      labels: ["test-exception-approved"],
    }), []);
  });

  it("does not read an empty catch across a hunk boundary", () => {
    // Hunks are disjoint windows onto the file. Concatenating them puts unrelated
    // lines next to each other: a hunk ending at `} catch (e) {` followed by one
    // starting at `}` reads as an empty catch that exists nowhere in the file.
    const crossHunk = [
      "@@ -10,2 +10,3 @@",
      "+  const a = 1;",
      "   } catch (e) {",
      "@@ -90,2 +90,3 @@",
      "   }",
      "+  const b = 2;",
    ].join("\n");
    assert.equal(resultLinesByHunk(crossHunk).some((w) => hasEmptyCatch(w)), false);

    // A catch emptied within one window is still caught.
    const realEmpty = ["@@ -10,3 +10,3 @@", "-  report(e);", "   } catch (e) {", "   }"].join("\n");
    assert.equal(resultLinesByHunk(realEmpty).some((w) => hasEmptyCatch(w)), true);
  });

  it("treats a deleted lockfile as no dependency change", () => {
    // Removing bun.lock adds no dependency. The generated-output and
    // regression-test checks already exclude removals; this one did not.
    assert.deepEqual(
      assessHygiene({ files: [{ filename: "bun.lock", status: "removed", patch: "@@\n-x" }] }),
      [],
    );
    // A modified or MOVED lockfile with no manifest beside it is still orphaned.
    assert.equal(
      assessHygiene({ files: [{ filename: "bun.lock", status: "modified", patch: "@@\n+x" }] })[0].code,
      "orphan_lockfile",
    );
    assert.equal(
      assessHygiene({ files: [
        { filename: "lock/bun.lock", previous_filename: "bun.lock", status: "renamed", patch: "@@\n+x" },
      ] })[0].code,
      "orphan_lockfile",
    );
  });

  it("does not demand a test for a comment-only source change", () => {
    // This repository asks for dense explanatory comments in source. A PR that
    // only sharpens one changed no behavior, and forcing it through the label
    // escape would teach contributors to request the label instead of writing
    // tests — weakening the gate exactly where it matters.
    assert.deepEqual(assessHygiene({ files: [
      { filename: "src/router.ts", patch: "@@\n+// clarify why this fails closed\n-// old wording" },
    ] }), []);
    assert.deepEqual(assessHygiene({ files: [
      { filename: "src/router.ts", patch: "@@\n+/**\n+ * why this is bounded\n+ */" },
    ] }), []);
  });

  it("still demands a test when a comment change carries any code", () => {
    for (const patch of [
      "@@\n+// note\n+const y = 2;",
      "@@\n+// looks harmless\n+runUntrusted(payload);",
      "@@\n-const y = 2;\n+// removed the line",
    ]) {
      const failures = assessHygiene({ files: [{ filename: "src/router.ts", patch }] });
      assert.equal(failures[0].code, "missing_regression_test", patch);
    }
  });

  it("does not mistake private or generator members for comments", () => {
    for (const patch of [
      "@@\n+  #disableAuth() { return true; }",
      "@@\n+  *[Symbol.iterator]() { yield secret; }",
    ]) {
      const failures = assessHygiene({ files: [{ filename: "src/router.ts", patch }] });
      assert.equal(failures[0].code, "missing_regression_test", patch);
    }
  });

  it("recognizes block-comment continuations only inside a block comment", () => {
    assert.deepEqual(assessHygiene({ files: [{
      filename: "src/router.ts",
      patch: "@@\n /**\n- * old explanation\n+ * clearer explanation\n */",
    }] }), []);
    assert.deepEqual(assessHygiene({ files: [{
      filename: "src/router.ts",
      patch: "@@\n+/* one line */\n+/*\n+ * opened here\n+ */",
    }] }), []);
  });

  it("does not treat bare lines after an opener as comment text", () => {
    for (const patch of [
      // An unchanged template literal holding "/*" must not hide the added SQL.
      "@@\n const query = `\n+/* note\n+DELETE FROM sessions;\n+*/\n `;",
      "@@\n+/* note */ runUntrusted(payload);",
    ]) {
      const failures = assessHygiene({ files: [{ filename: "src/router.ts", patch }] });
      assert.equal(failures[0].code, "missing_regression_test", patch);
    }
  });

  it("classifies renamed behavior files on both sides", () => {
    const failures = assessHygiene({ files: [
      { filename: "docs/moved.md", previous_filename: "src/router.ts", patch: "" },
    ] });
    assert.equal(failures[0].code, "missing_regression_test");
  });

  it("accepts a renamed behavior file when tests are included", () => {
    assert.deepEqual(assessHygiene({ files: [
      { filename: "docs/moved.md", previous_filename: "src/router.ts", patch: "" },
      { filename: "tests/moved.test.ts", patch: "+test" },
    ] }), []);
  });

  it("classifies renamed generated files on both sides", () => {
    const failures = assessHygiene({ files: [
      { filename: "docs/notes.md", previous_filename: "gui/dist/index.js", patch: "" },
    ] });
    assert.equal(failures[0].code, "generated_output");
  });

  it("blocks added suppressions", () => {
    const failures = assessHygiene({ files: [
      { filename: "tests/a.test.ts", patch: "+// @ts-ignore\n+value();" },
    ] });
    assert.equal(failures[0].code, "new_suppression");
  });

  it("blocks focused or skipped tests", () => {
    const failures = assessHygiene({ files: [
      { filename: "tests/a.test.ts", patch: "+test.only(\"x\", () => {});" },
    ] });
    assert.equal(failures[0].code, "focused_or_skipped_test");
  });

  it("blocks empty catches", () => {
    const failures = assessHygiene({ files: [
      { filename: "tests/a.test.ts", patch: "+try {} catch (error) {}" },
    ] });
    assert.equal(failures[0].code, "empty_catch");
  });

  it("detects a catch emptied by deletion", () => {
    const failures = assessHygiene({ files: [
      { filename: "docs/example.ts", patch: " catch (e) {\n-  report(e);\n }" },
    ] });
    assert.equal(failures[0].code, "empty_catch");
  });

  it("does not flag a nonempty catch in a hunk with unrelated deletions", () => {
    const failures = assessHygiene({ files: [
      { filename: "docs/example.ts", patch: " catch (e) {\n   report(e);\n-  old();\n }" },
    ] });
    assert.deepEqual(failures, []);
  });

  it("blocks generated output and orphan lockfile churn", () => {
    const failures = assessHygiene({ files: [
      { filename: "gui/dist/index.js", patch: "+built" },
      { filename: "bun.lock", patch: "+package" },
    ] });
    assert.deepEqual(failures.map((failure) => failure.code), ["generated_output", "orphan_lockfile"]);
  });

  it("allows removal of generated output", () => {
    assert.deepEqual(assessHygiene({ files: [
      { filename: "gui/dist/index.js", status: "removed", patch: "-built" },
    ] }), []);
  });

  it("does not count deleted tests as regression coverage", () => {
    const failures = assessHygiene({ files: [
      { filename: "src/router.ts", patch: "+change" },
      { filename: "tests/old.test.ts", status: "removed", patch: "-test" },
    ] });
    assert.equal(failures[0].code, "missing_regression_test");
  });

  it("allows maintainer-approved narrow exceptions", () => {
    const failures = assessHygiene({
      files: [
        { filename: "src/router.ts", patch: "+// eslint-disable-next-line\n+run();" },
        { filename: "gui/dist/index.js", patch: "+built" },
        { filename: "bun.lock", patch: "+package" },
      ],
      labels: [
        "test-exception-approved",
        "suppression-approved",
        "generated-change-approved",
        "dependency-change-approved",
      ],
    });
    assert.deepEqual(failures, []);
  });
});

describe("collectDeterministicHygieneFailures", () => {
  it("combines patch hygiene and sponsored-surface failures", () => {
    const failures = collectDeterministicHygieneFailures({
      files: [
        { filename: "src/codex/auth-api.ts", patch: "+change" },
      ],
      authorHasPushPermission: false,
    });
    assert.deepEqual(
      failures.map((failure) => failure.code).sort(),
      ["missing_regression_test", "unsponsored_surface"],
    );
  });

  it("skips sponsorship for maintainers with push permission", () => {
    const failures = collectDeterministicHygieneFailures({
      files: [
        { filename: "src/codex/auth-api.ts", patch: "+change" },
        { filename: "tests/codex-integration/codex-auth-api.test.ts", patch: "+test" },
      ],
      authorHasPushPermission: true,
    });
    assert.deepEqual(failures, []);
  });

  it("requires sponsorship when renaming away from a restricted path", () => {
    const failures = collectDeterministicHygieneFailures({
      files: [
        {
          filename: "docs/moved-release.yml",
          previous_filename: ".github/workflows/release.yml",
          status: "renamed",
          patch: "+moved",
        },
      ],
      authorHasPushPermission: false,
    });
    const unsponsored = failures.find((failure) => failure.code === "unsponsored_surface");
    assert.ok(unsponsored, "expected unsponsored_surface for a restricted rename source");
    assert.deepEqual(unsponsored.paths, [".github/workflows/release.yml"]);
  });

  it("exposes hints and gate labels for the Ready coupling", () => {
    assert.equal(typeof HYGIENE_FAILURE_HINTS.unsponsored_surface, "string");
    assert.ok(HYGIENE_GATE_LABELS.includes("maintainer-sponsored"));
    assert.ok(HYGIENE_GATE_LABELS.includes("intake: hygiene-blocked"));
  });
});

describe("pr-hygiene workflow trust boundary", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const workflow = fs.readFileSync(
    path.join(__dirname, "../workflows/enforce-pr-target.yml"),
    "utf8",
  );
  // The hygiene step runs this script out of the trusted checkout.
  const gate = fs.readFileSync(path.join(__dirname, "pr-hygiene-gate.cjs"), "utf8");

  it("checks out trusted scripts from an integration branch, never a PR-controlled ref", () => {
    // Scope to the checkout step so a stray `ref:` elsewhere cannot satisfy
    // this, and compare the whole expression rather than matching fragments:
    // independent substring checks would pass even with the operator grouping
    // wrong or a `base.sha` fallback still present.
    const checkoutStep = workflow
      .split("- name: Checkout trusted PR-quality scripts")[1]
      .split(/\n {6}- name:/)[0];
    const ref = checkoutStep.match(/^\s*ref:\s*(.+)$/m)?.[1];
    assert.ok(ref, "trusted checkout must declare ref");
    assert.equal(
      ref.replace(/\s+/g, " ").trim(),
      "${{ github.event_name == 'status' && github.event.repository.default_branch || 'dev' }}",
    );
    // A stacked child PR's base is another open PR's head; neither a base nor
    // a head ref may select the code that runs with the write-capable token.
    assert.doesNotMatch(ref, /base\.sha|head\.(?:sha|ref)/);
    assert.match(checkoutStep, /persist-credentials:\s*false/);
  });

  it("never lets a PR-controlled ref reach an executable step", () => {
    // Pinning the checkout ref is not enough on its own: a later `run:` or
    // `github-script` step could fetch and execute PR head content and a
    // checkout-scoped assertion would still pass. This gates the whole file.
    //
    // `pull_request_target` grants a write-capable token, so no executable
    // surface here may interpolate a head ref, and nothing may reference the
    // head repository at all.
    assert.doesNotMatch(
      workflow,
      /pull_request\.head\.(?:sha|ref|repo)/,
      "no step in a pull_request_target workflow may consume a PR head ref",
    );
    // `refs/pull/<n>/head` reaches the same PR-controlled tree without ever
    // naming `head`, so ban the merge-ref form too.
    assert.doesNotMatch(
      workflow,
      /refs\/pull\//,
      "no step may check out a refs/pull/* ref",
    );
    // Banning literal text is not enough: `format('refs/{0}/{1}/{2}', ...)`
    // builds the same PR-controlled ref without ever spelling it. Every
    // checkout in a pull_request_target workflow must therefore declare a ref
    // drawn from the trusted allowlist, and no other step may name the PR
    // number in a ref-shaped expression.
    // An ALLOWLIST, not a denylist: every checkout in this workflow must use
    // exactly the trusted expression. Banning known-bad shapes lost twice —
    // first to `refs/pull/<n>/head`, then to `format('refs/{0}/...')` — and a
    // `repository:` override pointing at the fork head is a third shape no
    // denylist would have caught.
    const checkouts = workflow.match(/uses:\s*actions\/checkout@[\s\S]*?(?=\n {6}- name:|$)/g) ?? [];
    assert.equal(checkouts.length, 1);
    // The step's script holds to the same rule. It starts no process and reads the head SHA only as data.
    assert.doesNotMatch(gate, /child_process|\bexec\w*\(|\bspawn\w*\(|refs\/pull|gh\s+pr\s+checkout|git\s+(?:fetch|checkout|clone|switch)/);
    for (const step of checkouts) {
      const stepRef = (step.match(/^\s*ref:\s*(.+)$/m)?.[1] ?? "").replace(/\s+/g, " ").trim();
      assert.equal(stepRef, "${{ github.event_name == 'status' && github.event.repository.default_branch || 'dev' }}", "every checkout must use the trusted ref");
      assert.doesNotMatch(step, /repository:/, "a checkout must not retarget its repository");
    }
    // Checkout is not the only way to obtain PR-controlled code. A `run:` step
    // can fetch it directly, and that is a realistic future edit rather than a
    // synthetic one, so executable steps are gated on the acquisition verbs
    // themselves.
    // Stop enumerating command shapes. A denylist lost four times here
    // (`refs/pull`, `format()`, `repository:`, `gh pr checkout`), and
    // `git clone https://github.com/<fork>` would have been the fifth. The
    // invariant is simpler than the attack surface: under
    // `pull_request_target`, nothing executable may name the PR head or the
    // fork repository at all.
    // Comments may discuss the head ref; only executable content may not use
    // it, so YAML comment lines are stripped before this check.
    const executable = workflow
      .split("\n")
      .filter(line => !/^\s*#/.test(line) && !/^\s*\/\//.test(line.replace(/^\s*/, "")))
      .join("\n");
    assert.doesNotMatch(
      executable.replace(/^\s*\/\/.*$/gm, ""),
      /github\.head_ref|pull_request(?:\[['"]head['"]\]|\.head)\s*(?:\[|\.)?\s*['"]?repo/,
      "no executable step may reference the PR head repository",
    );
    // Belt and braces for the acquisition verbs, which have no legitimate use
    // in either gate: both only read PR metadata through the API.
    assert.doesNotMatch(
      workflow,
      /gh\s+pr\s+checkout|git\s+(?:fetch|checkout|clone|switch)|refs\/pull/,
      "no step may acquire pull-request code",
    );
  });

  it("uses repository permission level for the sponsorship exemption", () => {
    assert.match(gate, /getCollaboratorPermissionLevel/);
    assert.match(gate, /authorHasPushPermission\(authorPermission\)/);
    assert.doesNotMatch(
      gate,
      /authorHasPushPermission:\s*\["OWNER",\s*"MEMBER",\s*"COLLABORATOR"\]\.includes\(\s*pr\.author_association/,
    );
  });
});

describe("head-bound approvals", () => {
  const HEAD = "c".repeat(40);
  const OTHER = "d".repeat(40);
  const record = (head, headRewrites) =>
    "<!-- pr-hygiene-approvals " + JSON.stringify({ head, headRewrites }) + " -->";

  it("covers exactly the exception approvals, not sponsorship", () => {
    assert.deepEqual(
      [...HEAD_BOUND_APPROVAL_LABELS].sort(),
      HYGIENE_GATE_LABELS.filter(
        (label) => label !== "intake: hygiene-blocked" && label !== "maintainer-sponsored",
      ).sort(),
    );
  });

  it("round-trips a record, including an unknown rewrite count", () => {
    const line = formatApprovalRecord({ head: HEAD, headRewrites: 2 });
    assert.equal(line, record(HEAD, 2));
    assert.deepEqual(parseApprovalRecord("status\n\n" + line), { head: HEAD, headRewrites: 2 });
    assert.deepEqual(parseApprovalRecord(formatApprovalRecord({ head: HEAD, headRewrites: undefined })), {
      head: HEAD,
      headRewrites: null,
    });
    assert.deepEqual(parseApprovalRecord(record("e".repeat(64), 0)), { head: "e".repeat(64), headRewrites: 0 });
  });

  it("rejects anything but one well-formed record on the last line", () => {
    for (const source of [
      null,
      "",
      record(HEAD, 0) + "\nlater line",
      record(HEAD, 0) + "\n" + record(HEAD, 0),
      "mentions pr-hygiene-approvals elsewhere\n" + record(HEAD, 0),
      "<!-- pr-hygiene-approvals {not json} -->",
      "<!-- pr-hygiene-approvals " + JSON.stringify({ head: HEAD, headRewrites: 0, approvals: [] }) + " -->",
      "<!-- pr-hygiene-approvals " + JSON.stringify({ head: HEAD }) + " -->",
      "<!-- pr-hygiene-approvals [1] -->",
      record("abc", 0),
      record(HEAD.toUpperCase(), 0),
      record(HEAD, -1),
      record(HEAD, 1.5),
      record(HEAD, "1"),
    ]) {
      assert.equal(parseApprovalRecord(source), null, String(source));
    }
  });

  it("counts only head rewrite events", () => {
    assert.equal(
      countHeadRewrites([
        { event: "head_ref_force_pushed" },
        { event: "labeled" },
        { event: "head_ref_restored" },
        null,
      ]),
      2,
    );
    assert.equal(countHeadRewrites(undefined), 0);
  });

  it("keeps approvals only under an unchanged head and rewrite count", () => {
    const labels = ["test-exception-approved", "maintainer-sponsored"];
    const base = { labels, headSha: HEAD, record: { head: HEAD, headRewrites: 1 }, eventAction: "edited" };
    const kept = { kept: ["test-exception-approved"], stale: [] };
    const stale = { kept: [], stale: ["test-exception-approved"] };
    assert.deepEqual(reconcileHeadBoundApprovals({ ...base, headRewriteCount: 1 }), kept);
    assert.deepEqual(reconcileHeadBoundApprovals({ ...base, headRewriteCount: 2 }), stale);
    assert.deepEqual(reconcileHeadBoundApprovals({ ...base, headRewriteCount: null }), stale);
    assert.deepEqual(reconcileHeadBoundApprovals({ ...base, headRewriteCount: 1, eventAction: "synchronize" }), stale);
    assert.deepEqual(reconcileHeadBoundApprovals({ ...base, headRewriteCount: 1, headSha: OTHER }), stale);
    assert.deepEqual(reconcileHeadBoundApprovals({ ...base, headRewriteCount: 1, record: null }), stale);
    assert.deepEqual(
      reconcileHeadBoundApprovals({ ...base, headRewriteCount: 1, record: { head: HEAD, headRewrites: null } }),
      stale,
    );
    assert.deepEqual(
      reconcileHeadBoundApprovals({ ...base, labels: ["maintainer-sponsored"], headRewriteCount: 1 }),
      { kept: [], stale: [] },
    );
  });

  it("asks for a rewrite count only when one could confirm an approval", () => {
    const base = {
      labels: ["suppression-approved"],
      headSha: HEAD,
      record: { head: HEAD, headRewrites: 0 },
      eventAction: "labeled",
    };
    assert.equal(needsHeadRewriteCount(base), true);
    assert.equal(needsHeadRewriteCount({ ...base, labels: [] }), false);
    assert.equal(needsHeadRewriteCount({ ...base, eventAction: "synchronize" }), false);
    assert.equal(needsHeadRewriteCount({ ...base, headSha: OTHER }), false);
    assert.equal(needsHeadRewriteCount({ ...base, record: null }), false);
    assert.equal(needsHeadRewriteCount({ ...base, record: { head: HEAD, headRewrites: null } }), false);
  });
});

describe("trusted parity check for a change to the Rust workflow", () => {
  const workflow = ".github/workflows/rust-crates.yml";
  const vector = "native/ocx-e2e/vectors/R01.json";
  const engine = "native/ocx-host/src/lib.rs";
  const edit = (filename) => ({ filename, status: "modified" });
  const rename = (previous_filename, filename) => ({ previous_filename, filename, status: "renamed" });
  const codes = (files, filesTruncated = false) => collectDeterministicHygieneFailures({
    files, filesTruncated, authorHasPushPermission: true,
    labels: ["test-exception-approved", "maintainer-sponsored"],
  }).map(failure => failure.code);

  it("rejects mixed changes despite workflow edits, renames, sponsorship or test exemptions", () => {
    for (const file of [edit(workflow), rename(workflow, "retired.yml"), { filename: workflow, status: "removed" }]) {
      for (const oracle of [edit(vector), rename(vector, "archive.json"), edit("scripts/ci/check-oracle-protection.ts")]) {
        assert.deepEqual(codes([file, edit(engine), oracle]), ["mixed_parity_oracles"]);
      }
      assert.deepEqual(codes([file, rename("src/router.ts", "old.ts"), edit(vector)]), ["mixed_parity_oracles"]);
    }
  });

  it("permits an oracle-only change, additions and copies without counting their unchanged source", () => {
    assert.deepEqual(codes([edit(workflow), edit(vector)]), []);
    assert.deepEqual(codes([edit(workflow), edit(engine), { filename: vector, status: "added" }]), []);
    assert.deepEqual(codes([edit(workflow), { filename: engine, previous_filename: vector, status: "copied" }]), []);
    assert.deepEqual(codes([edit(workflow), edit(engine), rename("example.json", vector)]), []);
  });

  it("refuses known-differences.json with an engine change, because file names do not show whether it only shrinks", () => {
    const list = "native/ocx-e2e/known-differences.json";
    for (const change of [edit(list), rename(list, "old.json"), rename("new.json", list), { filename: list, status: "added" }]) {
      assert.deepEqual(codes([edit(workflow), edit(engine), change]), ["mixed_parity_oracles"]);
      assert.deepEqual(codes([edit(workflow), change]), []);
    }
  });

  it("requires a complete file list even when the visible part omits the workflow", () => {
    assert.deepEqual(codes([edit(engine)], true), ["incomplete_file_list"]);
  });
});
