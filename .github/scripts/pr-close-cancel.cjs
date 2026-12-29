'use strict';

// Stop the unfinished `pull_request` runs of a pull request that was merged or closed.
//
// Only runs of the event `pull_request` for this head, branch and head repository count. A manual run is
// never touched, so release evidence is safe even when it tests the same commit. Two pull requests can share
// a branch and a commit. ci.yml ends its run name with the number, which tells them apart. The name of any
// other workflow's run can be the pull request title, which its author writes, so it is never read. Those
// runs are left alone while another open pull request has this branch.

const NUMBERED_WORKFLOW = '.github/workflows/ci.yml';
const NUMBERED = / pr=(\d+)$/;

async function cancelClosedRuns({ github, core, owner, repo, pull }) {
  const params = { owner, repo };
  const { data: live } = await github.rest.pulls.get({ ...params, pull_number: pull.number });
  if (live.state !== 'closed') {
    core.info('The pull request is open again, so its runs go on.');
    return [];
  }
  const headRepository = pull.head.repo?.id;
  if (headRepository === undefined) {
    core.warning('The head repository is gone, so the runs of this pull request cannot be told apart. None is cancelled.');
    return [];
  }

  const runs = await github.paginate(github.rest.actions.listWorkflowRunsForRepo, {
    ...params, event: 'pull_request', head_sha: pull.head.sha, per_page: 100,
  });
  const own = runs.filter(run => run.event === 'pull_request' && run.status !== 'completed'
    && run.head_sha === pull.head.sha && run.head_branch === pull.head.ref && run.head_repository?.id === headRepository);
  const numberOf = run => run.path === NUMBERED_WORKFLOW ? NUMBERED.exec(run.display_title ?? '')?.[1] : undefined;
  const numbered = own.filter(run => numberOf(run) === String(pull.number));
  let unnumbered = own.filter(run => numberOf(run) === undefined);
  if (unnumbered.length > 0) {
    const open = await github.paginate(github.rest.pulls.list, { ...params, state: 'open', head: pull.head.label, per_page: 100 });
    if (open.length > 0) {
      core.info(`Left ${unnumbered.length} run(s) alone, because #${open[0].number} is open with the same branch.`);
      unnumbered = [];
    }
  }

  const cancelled = [];
  const failed = [];
  for (const run of [...numbered, ...unnumbered]) {
    try {
      await github.rest.actions.cancelWorkflowRun({ ...params, run_id: run.id });
      cancelled.push(run.id);
      core.info(`Cancelled ${run.name} (${run.id}).`);
    } catch (error) {
      // 409: it has just finished.
      if (error.status !== 409) failed.push(`${run.id}: ${error.message}`);
    }
  }
  if (failed.length > 0) throw new Error(`could not cancel ${failed.join(', ')}`);
  if (cancelled.length === 0) core.info('No unfinished run belongs to this pull request.');
  return cancelled;
}

module.exports = { cancelClosedRuns };
