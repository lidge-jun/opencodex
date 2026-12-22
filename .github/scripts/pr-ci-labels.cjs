'use strict';

// Make a changed ci:full, ci:windows or ci:macos label count for the CI run of a pull request.
//
// ci.yml reads the labels from the API in its `changes` job, so a run that has not reached that step
// needs nothing. A run that read them before the change is cancelled and run again. The same run is
// reused, so labels set together with a new pull request do not start several runs that cancel each
// other, and other labels never touch a run.

const WORKFLOW = 'ci.yml';
const CHANGES_JOB = 'changes';
const LABELS_STEP = 'Read the opt-in labels';
const CI_LABELS = new Set(['ci:full', 'ci:windows', 'ci:macos']);
// Step times come from the runner and the label time from GitHub, both in whole seconds.
const CLOCK_MARGIN_MS = 3000;
const POLL_MS = 5000;
// `changes` has a five minute limit.
const LABELS_STEP_TRIES = 66;
const CANCEL_TRIES = 48;
const FORCE_CANCEL_AFTER = 6;

async function applyCiLabels({ github, core, owner, repo, pull, sleep = ms => new Promise(done => setTimeout(done, ms)) }) {
  const headSha = pull.head.sha;
  const params = { owner, repo };
  const fork = pull.head.repo?.id !== pull.base.repo.id;

  // The newest change of any of the three labels, so that one job answers for all of them.
  const events = await github.paginate(github.rest.issues.listEvents, { ...params, issue_number: pull.number, per_page: 100 });
  const changed = Math.max(Date.parse(pull.updated_at), ...events
    .filter(event => (event.event === 'labeled' || event.event === 'unlabeled') && CI_LABELS.has(event.label?.name))
    .map(event => Date.parse(event.created_at)));
  if (!Number.isFinite(changed)) throw new Error('the label change has no valid time');

  const headMoved = async () => {
    const { data } = await github.rest.pulls.get({ ...params, pull_number: pull.number });
    return data.state !== 'open' || data.head.sha !== headSha;
  };
  const getRun = async id => (await github.rest.actions.getWorkflowRun({ ...params, run_id: id })).data;

  // Two pull requests can share a commit, so the branch and its repository must match as well.
  const findRun = async () => {
    const { data } = await github.rest.actions.listWorkflowRuns({
      ...params, workflow_id: WORKFLOW, event: 'pull_request', head_sha: headSha, per_page: 100,
    });
    return data.workflow_runs
      .filter(run => run.head_branch === pull.head.ref && run.head_repository?.id === pull.head.repo?.id)
      .sort((a, b) => b.id - a.id)[0];
  };

  // 'before': the labels were read before this change. 'after': the run has the change or will read it.
  // 'unapproved': a maintainer has not let this run start. The approval is what keeps unreviewed code
  // of a fork from running, so a label must never start such a run.
  const labelsRead = async id => {
    for (let attempt = 0; attempt < LABELS_STEP_TRIES; attempt++) {
      const jobs = await github.paginate(github.rest.actions.listJobsForWorkflowRun, { ...params, run_id: id, filter: 'latest', per_page: 100 });
      const job = jobs.find(candidate => candidate.name === CHANGES_JOB);
      const started = Date.parse(job?.steps?.find(step => step.name === LABELS_STEP)?.started_at ?? '');
      if (Number.isFinite(started)) return started >= changed + CLOCK_MARGIN_MS ? 'after' : 'before';
      if (job?.status !== 'in_progress') {
        const state = await getRun(id);
        if (state.conclusion === 'action_required') return 'unapproved';
        if (state.status !== 'completed') return job?.status === 'completed' ? 'before' : 'after';
        // The run ended before it read any label. A fork run gets its jobs only after the approval.
        return fork && jobs.length === 0 ? 'unapproved' : 'before';
      }
      await sleep(POLL_MS);
    }
    throw new Error('the changes job did not reach its labels step');
  };

  let run = await findRun();
  for (let attempt = 0; !run && attempt < 6; attempt++) {
    await sleep(POLL_MS);
    run = await findRun();
  }
  if (!run) {
    // For example a pull request with conflicts. The next run reads the labels itself.
    core.warning(`No ${WORKFLOW} run for ${headSha}. The next run will read the labels.`);
    return 'no-run';
  }
  const read = await labelsRead(run.id);
  if (read === 'after') {
    core.info(`Run ${run.id} reads the labels after this change.`);
    return 'current';
  }
  if (read === 'unapproved') {
    core.warning(`Run ${run.id} needs a maintainer's approval. It reads the labels when it starts.`);
    return 'unapproved';
  }
  if (await headMoved()) {
    core.info('The pull request has a newer head or is closed.');
    return 'head-moved';
  }

  for (let attempt = 0; (run = await getRun(run.id)).status !== 'completed'; attempt++) {
    if (attempt === CANCEL_TRIES) throw new Error(`run ${run.id} did not stop`);
    try {
      if (attempt === 0) await github.rest.actions.cancelWorkflowRun({ ...params, run_id: run.id });
      // The aggregate job runs even when its run is cancelled, and it can wait long for a runner.
      if (attempt === FORCE_CANCEL_AFTER) await github.request('POST /repos/{owner}/{repo}/actions/runs/{run_id}/force-cancel', { ...params, run_id: run.id });
    } catch (error) {
      if (error.status !== 409) throw error; // 409: it has just finished.
    }
    await sleep(POLL_MS);
  }
  // A run of an older head would cancel the run of the newer one, because they share a group.
  if (await headMoved()) {
    core.info('The pull request has a newer head or is closed.');
    return 'head-moved';
  }
  await github.rest.actions.reRunWorkflow({ ...params, run_id: run.id });
  core.notice(`Run ${run.id} starts again with the changed label.`);
  return 'restarted';
}

module.exports = { applyCiLabels, WORKFLOW, CHANGES_JOB, LABELS_STEP };
