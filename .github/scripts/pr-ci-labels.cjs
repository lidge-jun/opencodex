'use strict';

// Make a changed ci:full, ci:train, ci:windows, ci:macos or ci:no-reuse label count for the CI run of a pull request.
//
// ci.yml reads the labels from the API in its `changes` job, so a run that has not reached that step
// needs nothing. A run that read them before the change is cancelled and run again. The same run is
// reused, so labels set together with a new pull request do not start several runs that cancel each
// other, and other labels never touch a run.

const WORKFLOW = 'ci.yml';
const CHANGES_JOB = 'changes';
const LABELS_STEP = 'Read the opt-in labels';
const RUST_WORKFLOW = 'rust-crates.yml';
const RUST_CHANGES_JOB = 'select rust crates';
const CI_LABELS = new Set(['ci:full', 'ci:train', 'ci:windows', 'ci:macos', 'ci:no-reuse']);
const RUST_LABELS = new Set(['ci:no-reuse']);
// Step times come from the runner and the label time from GitHub, both in whole seconds.
const CLOCK_MARGIN_MS = 3000;
// An answer that shows a waiting job counts only this long after the label, because the API can lag. If
// it lags longer, the run stays as it is and its `ci` job fails, because that reads the labels again.
const API_LAG_MS = 30000;
const POLL_MS = 5000;
// `changes` has a five minute limit.
const LABELS_STEP_TRIES = 72;
const CANCEL_TRIES = 48;
const FORCE_CANCEL_AFTER = 6;
// GitHub runs a run again only within 30 days and at most 50 times. An hour is left for this job itself.
const RERUN_AGE_MS = (30 * 24 - 1) * 60 * 60 * 1000;
const RERUN_ATTEMPTS = 50;
// By hand, and by GitHub when the parent of a stacked pull request lands.
const RETARGETED = new Set(['base_ref_changed', 'automatic_base_change_succeeded']);

async function applyCiLabels({ github, core, owner, repo, pull, changedLabel, now = Date.now, sleep = ms => new Promise(done => setTimeout(done, ms)) }) {
  const params = { owner, repo };
  const fork = pull.head.repo?.id !== pull.base.repo.id;
  const done = (result, message, level = 'info') => { core[level](message); return result; };

  const livePull = async () => (await github.rest.pulls.get({ ...params, pull_number: pull.number })).data;
  const getRun = async id => (await github.rest.actions.getWorkflowRun({ ...params, run_id: id })).data;
  const getJobs = id => github.paginate(github.rest.actions.listJobsForWorkflowRun, { ...params, run_id: id, filter: 'latest', per_page: 100 });

  const events = await github.paginate(github.rest.issues.listEvents, { ...params, issue_number: pull.number, per_page: 100 });
  const retargeted = events.filter(event => RETARGETED.has(event.event)).map(event => Date.parse(event.created_at));
  const sha = pull.head.sha;

  async function applyForWorkflow(workflowId, changesJobName, labelSet, changed) {
    // Workflows end the name of a pull request run with its number, because two pull requests can share a
    // branch and a commit. A run from before that has no number, and then only one open pull request
    // may have this branch.
    const findRun = async headSha => {
      const { data } = await github.rest.actions.listWorkflowRuns({ ...params, workflow_id: workflowId, event: 'pull_request', head_sha: headSha, per_page: 100 });
      const numberOf = run => / pr=(\d+)$/.exec(run.display_title ?? '')?.[1];
      const newest = data.workflow_runs
        .filter(run => run.head_branch === pull.head.ref && run.head_repository?.id === pull.head.repo?.id)
        .filter(run => (numberOf(run) ?? String(pull.number)) === String(pull.number))
        .sort((a, b) => b.id - a.id)[0];
      if (newest && numberOf(newest) === undefined) {
        const { data: pulls } = await github.rest.pulls.list({ ...params, state: 'open', head: pull.head.label, per_page: 100 });
        if (pulls.length !== 1 || pulls[0].number !== pull.number) {
          throw new Error(`run ${newest.id} may belong to another pull request with this branch. Push a commit to start a new run`);
        }
      }
      return newest;
    };

    // A fork run waits for a maintainer's approval and has no job before it. The approval keeps
    // unreviewed code from running, so a label must never start such a run.
    const unapproved = (run, jobs) => run.conclusion === 'action_required' || (fork && run.status === 'completed' && jobs.length === 0);

    // 'before': the labels were read before this change. 'after': the run has the change or will read it.
    const labelsRead = async (id, changedAt) => {
      for (let attempt = 0; attempt < LABELS_STEP_TRIES; attempt++) {
        const observed = now();
        const jobs = await getJobs(id);
        const job = jobs.find(candidate => candidate.name === changesJobName);
        const started = Date.parse(job?.steps?.find(step => step.name === LABELS_STEP)?.started_at ?? '');
        if (Number.isFinite(started)) return started >= changedAt + CLOCK_MARGIN_MS ? 'after' : 'before';
        const run = await getRun(id);
        if (unapproved(run, jobs)) return 'unapproved';
        if (run.status === 'completed' || job?.status === 'completed') return 'before';
        if (job && job.status !== 'in_progress' && observed >= changedAt + API_LAG_MS) return 'after';
        await sleep(POLL_MS);
      }
      throw new Error('the changes job did not reach its labels step');
    };

    const stop = async id => {
      for (let attempt = 0; (await getRun(id)).status !== 'completed'; attempt++) {
        if (attempt === CANCEL_TRIES) throw new Error(`run ${id} did not stop`);
        try {
          if (attempt === 0) await github.rest.actions.cancelWorkflowRun({ ...params, run_id: id });
          // The aggregate job runs even when its run is cancelled, and it can wait long for a runner.
          if (attempt === FORCE_CANCEL_AFTER) await github.request('POST /repos/{owner}/{repo}/actions/runs/{run_id}/force-cancel', { ...params, run_id: id });
        } catch (error) {
          if (error.status !== 409) throw error; // 409: it has just finished.
        }
        await sleep(POLL_MS);
      }
    };

    // This job is a check of the pull request. When it fails, an older green 'ci' does not stand alone.
    const tooOld = id => new Error('GitHub does not start run ' + id + ' again (older than 30 days, or run too often), so the changed label has no effect yet. Push a commit to start a new run');
    const rerun = async id => {
      try {
        await github.rest.actions.reRunWorkflow({ ...params, run_id: id });
      } catch (error) {
        throw new Error('Run ' + id + ' is stopped, and GitHub did not start it again (' + error.message + '). Run it again by hand, or push a commit to start a new run');
      }
    };

    void labelSet;
    let run = await findRun(sha);
    for (let attempt = 0; !run && attempt < 6; attempt++) {
      await sleep(POLL_MS);
      run = await findRun(sha);
    }
    // For example a pull request with conflicts. The next run reads the labels itself.
    if (!run) return done('no-run', `No ${workflowId} run for ${sha}. The next run will read the labels.`, 'warning');

    // Started again, a run tests the merge it was created for. After a new target branch that says nothing.
    const oldTarget = () => new Error('the target branch changed after run ' + run.id + ' was created, and that run would test the old one again. Push a commit to start a new run');
    if (retargeted.some(time => !(time < Date.parse(run.created_at)))) throw oldTarget();

    const { run_attempt: seen } = await getRun(run.id);
    const read = await labelsRead(run.id, changed);
    if (read === 'after') return done('current', `Run ${run.id} (${workflowId}) reads the labels after this change.`);
    if (read === 'unapproved') return done('unapproved', `Run ${run.id} (${workflowId}) needs a maintainer's approval. It reads the labels when it starts.`, 'warning');

    // The target branch can also change while this job waits.
    const isLive = live => live.state === 'open' && live.head.sha === sha && live.base.ref === pull.base.ref;
    const moved = live => {
      if (live.state !== 'open') return done('head-moved', 'The pull request is closed.');
      if (live.head.sha !== sha) return done('head-moved', 'The pull request has a newer head, ' + live.head.sha + '.');
      throw oldTarget();
    };
    const before = await livePull();
    if (!isLive(before)) return moved(before);
    // Asked right before the cancel, to keep the time short in which somebody can start it again by hand. A
    // run that cannot start again is not stopped. An attempt that began since then reads the labels itself,
    // and its aggregate job compares them at the end.
    const { created_at: created, run_attempt: attempts } = await getRun(run.id);
    if (attempts !== seen) return done('current', 'Run ' + run.id + ' was started again by somebody else.');
    if (!(now() - Date.parse(created) <= RERUN_AGE_MS && attempts < RERUN_ATTEMPTS)) throw tooOld(run.id);
    await stop(run.id);

    const stopped = await livePull();
    if (!isLive(stopped)) return moved(stopped);
    await rerun(run.id);
    await sleep(POLL_MS);
    const live = await livePull();
    if (isLive(live)) return done('restarted', 'Run ' + run.id + ' (' + workflowId + ') starts again with the changed label.', 'notice');

    // A push or a new target branch came in between. After a push both runs share a concurrency group, so the
    // old one may have cancelled the new one. That can show up late, so this does not guess: it stops the old
    // run and says what to look at.
    // A cancelled run is never a green check.
    await stop(run.id);
    if (live.state !== 'open' || live.head.sha === sha) return moved(live);
    throw new Error('a push came in while run ' + run.id + ' was starting again. That run is stopped now. If the CI run of ' + live.head.sha + ' was cancelled, run it again by hand');
  }

  // The newest change of any of the five CI labels, so that one job answers for all of them.
  const ciChanged = Math.max(Date.parse(pull.updated_at), ...events
    .filter(event => (event.event === 'labeled' || event.event === 'unlabeled') && CI_LABELS.has(event.label?.name))
    .map(event => Date.parse(event.created_at)));
  if (!Number.isFinite(ciChanged)) throw new Error('the label change has no valid time');

  const ciOutcome = await applyForWorkflow(WORKFLOW, CHANGES_JOB, CI_LABELS, ciChanged);

  // When ci:no-reuse changed, also reconcile rust-crates.yml so it cannot stay green with reused Rust jobs.
  // Include pull.updated_at when the triggering label itself is in RUST_LABELS so issues.listEvents lag cannot skip reconciliation.
  const rustEvents = events
    .filter(event => (event.event === 'labeled' || event.event === 'unlabeled') && RUST_LABELS.has(event.label?.name))
    .map(event => Date.parse(event.created_at))
    .filter(Number.isFinite);
  if (RUST_LABELS.has(changedLabel)) {
    const updatedAt = Date.parse(pull.updated_at);
    if (Number.isFinite(updatedAt)) rustEvents.push(updatedAt);
  }
  if (rustEvents.length > 0 && ciOutcome !== 'head-moved' && ciOutcome !== 'unapproved') {
    const rustChanged = Math.max(...rustEvents);
    const rustOutcome = await applyForWorkflow(RUST_WORKFLOW, RUST_CHANGES_JOB, RUST_LABELS, rustChanged);
    if (rustOutcome === 'restarted') return 'restarted';
  }

  return ciOutcome;
}

module.exports = { applyCiLabels, WORKFLOW, CHANGES_JOB, LABELS_STEP, RUST_WORKFLOW, RUST_CHANGES_JOB };
