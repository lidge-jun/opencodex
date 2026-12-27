"use strict";

// The deterministic hygiene step of the PR gate (enforce-pr-target.yml). It reads the pull request through the
// API as data, maintains the blocked label and writes the hygiene section of the one gate comment.
const {
  collectDeterministicHygieneFailures,
  countHeadRewrites,
  formatApprovalRecord,
  HYGIENE_FAILURE_HINTS,
  needsHeadRewriteCount,
  parseApprovalRecord,
  reconcileHeadBoundApprovals,
} = require("./pr-hygiene.cjs");
const { authorHasPushPermission, isChangedFileListTruncated } = require("./pr-quality.cjs");
const { resolveReferencedAuthors } = require("./pr-referenced-authors.cjs");
const {
  HYGIENE_MARKER,
  authoritativeHygieneSection,
  escapeControlCharacters,
  isGateComment,
  isStandaloneHygieneComment,
  withHygieneSection,
} = require("./pr-quality-messages.cjs");

async function runHygieneGate({ github, core, context }) {
  const { owner, repo } = context.repo;
  const pull_number = context.payload.pull_request.number;
  const marker = HYGIENE_MARKER;
  const blockedLabel = "intake: hygiene-blocked";
  const labelDefinitions = {
    [blockedLabel]: ["b60205", "Deterministic PR hygiene checks failed"],
    "test-exception-approved": ["5319e7", "Maintainer approved a non-automated regression-test exception"],
    "suppression-approved": ["5319e7", "Maintainer approved a new type or lint suppression"],
    "generated-change-approved": ["5319e7", "Maintainer approved committed generated output"],
    "dependency-change-approved": ["5319e7", "Maintainer approved exceptional dependency or lockfile handling"],
    "attribution-approved": ["5319e7", "Maintainer approved a carry whose original author is not named in a trailer"],
    "maintainer-sponsored": ["5319e7", "Maintainer sponsors this change to an auth, workflow, release, or dependency surface"],
  };

  async function ensureLabel(name) {
    try {
      await github.rest.issues.getLabel({ owner, repo, name });
    } catch (error) {
      if (error.status !== 404) throw error;
      const [color, description] = labelDefinitions[name];
      try {
        await github.rest.issues.createLabel({ owner, repo, name, color, description });
      } catch (createError) {
        if (createError.status !== 422) throw createError;
      }
    }
  }
  for (const name of Object.keys(labelDefinitions)) await ensureLabel(name);

  // Counts head rewrites (force pushes, restored branches); null when
  // the history cannot be read, which confirms no approval.
  async function readHeadRewrites() {
    try {
      return countHeadRewrites(
        await github.paginate(github.rest.issues.listEvents, {
          owner, repo, issue_number: pull_number, per_page: 100,
        }),
      );
    } catch (error) {
      core.warning(`Could not read head rewrite history: ${error.message}`);
      return null;
    }
  }
  // Read before the snapshot so the published record never counts a
  // rewrite that happened after the head it names.
  const headRewritesBefore = await readHeadRewrites();
  const { data: pr } = await github.rest.pulls.get({ owner, repo, pull_number });
  const files = await github.paginate(github.rest.pulls.listFiles, {
    owner, repo, pull_number, per_page: 100,
  });
  // The file list must belong to the head the approvals are judged
  // against; if the head moved while listing, none is confirmed.
  const { data: prAfterFiles } = await github.rest.pulls.get({ owner, repo, pull_number });
  const filesAtHead = prAfterFiles.head?.sha === pr.head.sha;
  const labels = new Set(pr.labels.map((label) => label.name));
  const comments = await github.paginate(github.rest.issues.listComments, {
    owner, repo, issue_number: pull_number, per_page: 100,
  });
  // Exception approvals are head-specific: a new commit invalidates
  // them, so a contributor cannot obtain one narrow exception and
  // then push unreviewed violations under the same label. This is
  // decided on every run from the head this workflow last recorded,
  // not from the triggering action: a queued synchronize run can be
  // replaced by a later event before it executes.
  const approvalInput = {
    labels: [...labels],
    headSha: filesAtHead ? pr.head.sha : null,
    record: parseApprovalRecord(authoritativeHygieneSection(comments)),
    eventAction: context.payload.action,
  };
  const headRewriteCount = needsHeadRewriteCount(approvalInput)
    ? await readHeadRewrites()
    : null;
  const { stale: staleApprovals } = reconcileHeadBoundApprovals({
    ...approvalInput,
    headRewriteCount,
  });
  for (const name of staleApprovals) {
    try {
      await github.rest.issues.removeLabel({
        owner, repo, issue_number: pull_number, name,
      });
    } catch (error) {
      if (error.status !== 404) throw error;
    }
    labels.delete(name);
  }
  // Written last in the hygiene section on every outcome; the next
  // run of this workflow and the PR gate both read it.
  const approvalLines = [
    ...(staleApprovals.length === 0
      ? []
      : [
          "",
          `ℹ️ Removed ${staleApprovals.map((name) => "\x60" + name + "\x60").join(", ")}: these approvals could not be confirmed for this head (\x60${pr.head.sha.slice(0, 7)}\x60). A maintainer can re-apply them after reviewing it.`,
        ]),
    "",
    formatApprovalRecord({ head: pr.head.sha, headRewrites: headRewritesBefore }),
  ];
  // Sponsorship is head-independent: it is about which surfaces the
  // change touches, not about the state of a particular revision, so
  // it is not head-bound.
  // author_association is not enough: a read/triage collaborator can
  // be COLLABORATOR without write access. Match the PR quality gate.
  let authorPermission = null;
  let permissionLookupFailed = false;
  try {
    const { data: permissionData } =
      await github.rest.repos.getCollaboratorPermissionLevel({
        owner,
        repo,
        username: pr.user.login,
      });
    authorPermission = permissionData.permission;
  } catch (error) {
    permissionLookupFailed = true;
    core.warning(
      `Could not look up collaborator permission: ${error.message}`,
    );
  }
  // The squash body is assembled from the description and the
  // branch's commit messages, so a carry's trailer can live in
  // either. Read both, and resolve the authors of whatever the text
  // says it carries.
  const prCommits = await github.paginate(github.rest.pulls.listCommits, {
    owner, repo, pull_number, per_page: 100,
  });
  const commitMessages = prCommits.map((entry) => entry.commit?.message ?? "");
  const referencedAuthors = await resolveReferencedAuthors({
    github, owner, repo, core,
    texts: [pr.title ?? "", pr.body ?? "", ...commitMessages],
  });

  const failures = collectDeterministicHygieneFailures({
    files,
    filesTruncated: isChangedFileListTruncated(pr.changed_files, files.length, filesAtHead),
    labels: [...labels],
    authorHasPushPermission:
      !permissionLookupFailed &&
      authorHasPushPermission(authorPermission),
    prAuthorLogin: pr.user?.login ?? "",
    title: pr.title ?? "",
    body: pr.body ?? "",
    commits: commitMessages,
    referencedAuthors,
  });

  async function setBlocked(blocked) {
    if (blocked && !labels.has(blockedLabel)) {
      await github.rest.issues.addLabels({
        owner, repo, issue_number: pull_number, labels: [blockedLabel],
      });
    } else if (!blocked && labels.has(blockedLabel)) {
      await github.rest.issues.removeLabel({
        owner, repo, issue_number: pull_number, name: blockedLabel,
      });
    }
  }

  async function upsert(body) {
    // The single consolidated bot comment is the one the PR gate
    // owns (GATE_MARKER). Write the hygiene status into that same
    // comment so there is one editable message, not two. Fall back
    // to a standalone hygiene comment only when the gate has not
    // posted yet; the next hygiene run writes into the gate comment.
    // The comment list was read once above, before the approval
    // check; hygiene and the gate are steps of one job, so no gate
    // write lands in between.
    // Classified by the marker each body starts with, the same rule
    // the approval-record reader uses: echoed paths can contain a
    // marker string but never start the comment.
    const gateComment = comments.find(isGateComment);
    if (gateComment) {
      // The hygiene block already carries the marker; strip the
      // standalone body's own marker line before merging.
      const hygieneLines = body
        .split("\n")
        .map(line => line.trim())
        .filter(line => line !== "" && line !== marker);
      const merged = withHygieneSection(gateComment.body, hygieneLines);
      await github.rest.issues.updateComment({ owner, repo, comment_id: gateComment.id, body: merged });
      return;
    }
    const existingHygiene = comments.find(isStandaloneHygieneComment);
    if (existingHygiene) {
      await github.rest.issues.updateComment({ owner, repo, comment_id: existingHygiene.id, body });
    } else {
      await github.rest.issues.createComment({ owner, repo, issue_number: pull_number, body });
    }
  }

  if (failures.length === 0) {
    await setBlocked(false);
    await upsert([marker, "", "✅ **Deterministic PR hygiene checks passed.**", ...approvalLines].join("\n"));
    return;
  }

  const lines = failures.map((failure) => {
    const paths = failure.paths?.length
      ? ` Paths: ${failure.paths.map((p) => `\`${escapeControlCharacters(p)}\``).join(", ")}.`
      : "";
    return `- **${failure.code}** — ${HYGIENE_FAILURE_HINTS[failure.code] ?? failure.code}${paths}`;
  });

  await setBlocked(true);
  await upsert([marker, "", "⚠️ **Deterministic hygiene checks failed.**", "", ...lines, ...approvalLines].join("\n"));
  core.setFailed(`PR hygiene failed: ${failures.map((f) => f.code).join(", ")}`);
}

module.exports = { runHygieneGate };
