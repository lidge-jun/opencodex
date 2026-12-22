const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');
const { applyCiLabels, CHANGES_JOB, LABELS_STEP } = require('./pr-ci-labels.cjs');

const HEAD = 'a'.repeat(40);
const LABELED = '2026-12-22T10:00:00Z';
const at = seconds => new Date(Date.parse(LABELED) + seconds * 1000).toISOString();
const pull = { number: 7, updated_at: LABELED, base: { repo: { id: 1 } }, head: { sha: HEAD, ref: 'feature', repo: { id: 1 } } };
const forkPull = { ...pull, head: { ...pull.head, repo: { id: 2 } } };
const forkRun = over => run(1, { status: 'completed', head_repository: { id: 2 }, ...over });
const run = (id, over = {}) => ({ id, status: 'in_progress', head_branch: 'feature', head_repository: { id: 1 }, ...over });
const changes = (status, labelsAt) => [{ name: 'gates', status: 'queued' }, { name: CHANGES_JOB, status, steps: labelsAt === undefined ? [] : [{ name: LABELS_STEP, started_at: labelsAt }] }];

/** `jobs` and `heads` answer one call each, and the last answer repeats. */
function world({ runs = [run(1)], jobs = [changes('completed', at(-60))], heads = [HEAD], state = 'open', stopsAfter = 1, cancelError, forceStops = false, events = [], on = pull } = {}) {
  const calls = [];
  const next = list => list.length > 1 ? list.shift() : list[0];
  const live = new Map(runs.map(item => [item.id, { ...item }]));
  let polls = 0;
  const actions = {
    listWorkflowRuns: async options => { calls.push(['list', options.workflow_id, options.head_sha]); return { data: { workflow_runs: runs } }; },
    listJobsForWorkflowRun: 'jobs',
    getWorkflowRun: async ({ run_id }) => {
      const item = live.get(run_id);
      if (item.cancelled && ++polls >= stopsAfter && !forceStops) item.status = 'completed';
      return { data: { ...item } };
    },
    cancelWorkflowRun: async ({ run_id }) => {
      calls.push(['cancel', run_id]);
      live.get(run_id).cancelled = true;
      if (cancelError) { live.get(run_id).status = 'completed'; throw Object.assign(new Error('refused'), { status: cancelError }); }
    },
    reRunWorkflow: async ({ run_id }) => { calls.push(['rerun', run_id]); },
  };
  return {
    calls,
    acted: () => calls.filter(([name]) => name !== 'list'),
    apply: () => applyCiLabels({
      owner: 'o', repo: 'r', pull: on, sleep: async () => {},
      core: { info() {}, notice() {}, warning() {} },
      github: {
        paginate: async (route, options) => {
          if (route === 'events') return events;
          assert.equal(route, 'jobs');
          assert.equal(options.filter, 'latest');
          return next(jobs);
        },
        request: async (route, { run_id }) => {
          assert.equal(route, 'POST /repos/{owner}/{repo}/actions/runs/{run_id}/force-cancel');
          calls.push(['force', run_id]);
          live.get(run_id).status = 'completed';
        },
        rest: { actions, issues: { listEvents: 'events' }, pulls: { get: async () => ({ data: { state, head: { sha: next(heads) } } }) } },
      },
    }),
  };
}

test('labels set together with the pull request do not touch its run', async () => {
  for (const jobs of [[changes('queued')], [[]], [changes('in_progress'), changes('in_progress', at(8))], [changes('completed', at(3))]]) {
    const it = world({ jobs });
    assert.equal(await it.apply(), 'current');
    assert.deepEqual(it.acted(), []);
  }
});

test('a run that read the labels before the change is cancelled and run again', async () => {
  const it = world();
  assert.equal(await it.apply(), 'restarted');
  assert.deepEqual(it.acted(), [['cancel', 1], ['rerun', 1]]);
  // Too close to tell counts as before.
  assert.equal(await world({ jobs: [changes('completed', at(2))] }).apply(), 'restarted');
});

test('a finished run, green or cancelled before it read any label, runs again without a cancel', async () => {
  for (const jobs of [[changes('completed', at(-600))], [changes('completed')], [[]]]) {
    const it = world({ runs: [run(1, { status: 'completed' })], jobs });
    assert.equal(await it.apply(), 'restarted');
    assert.deepEqual(it.acted(), [['rerun', 1]]);
  }
});

test('a label never starts a fork run that nobody has approved', async () => {
  for (const [state, jobs] of [
    [forkRun({ conclusion: 'action_required' }), []],
    [forkRun({ conclusion: 'cancelled' }), []],
  ]) {
    const it = world({ on: forkPull, runs: [state], jobs: [jobs] });
    assert.equal(await it.apply(), 'unapproved');
    assert.deepEqual(it.acted(), []);
  }
  // A fork run that has jobs was approved for this commit.
  for (const jobs of [changes('completed', at(-60)), changes('completed')]) {
    assert.equal(await world({ on: forkPull, runs: [forkRun({ conclusion: 'cancelled' })], jobs: [jobs] }).apply(), 'restarted');
  }
});

test('the newest change of a CI label counts, and other labels do not', async () => {
  const label = (event, name, seconds) => ({ event, label: { name }, created_at: at(seconds) });
  const jobs = [changes('completed', at(30))];
  assert.equal(await world({ jobs, events: [label('labeled', 'ci:full', 0), label('labeled', 'bug', 60)] }).apply(), 'current');
  assert.equal(await world({ jobs, events: [label('labeled', 'ci:full', 0), label('unlabeled', 'ci:full', 60)] }).apply(), 'restarted');
});

test('only the newest run of this branch and repository counts', async () => {
  const it = world({ runs: [run(3), run(9, { head_branch: 'other' }), run(8, { head_repository: { id: 2 } }), run(5)] });
  assert.equal(await it.apply(), 'restarted');
  assert.deepEqual(it.calls[0], ['list', 'ci.yml', HEAD]);
  assert.deepEqual(it.acted(), [['cancel', 5], ['rerun', 5]]);
});

test('a newer head or a closed pull request is left alone, also when it changes during the cancel', async () => {
  const newer = world({ heads: ['b'.repeat(40)] });
  assert.equal(await newer.apply(), 'head-moved');
  assert.deepEqual(newer.acted(), []);
  assert.equal(await world({ state: 'closed' }).apply(), 'head-moved');
  const during = world({ heads: [HEAD, 'b'.repeat(40)] });
  assert.equal(await during.apply(), 'head-moved');
  assert.deepEqual(during.acted(), [['cancel', 1]]);
});

test('a run that does not stop is forced to, and a run that has just finished is no error', async () => {
  const slow = world({ forceStops: true });
  assert.equal(await slow.apply(), 'restarted');
  assert.deepEqual(slow.acted(), [['cancel', 1], ['force', 1], ['rerun', 1]]);
  assert.equal(await world({ cancelError: 409 }).apply(), 'restarted');
  await assert.rejects(world({ cancelError: 403 }).apply(), /refused/);
});

test('no run is not an error, and a labels step that never starts is one', async () => {
  const none = world({ runs: [] });
  assert.equal(await none.apply(), 'no-run');
  assert.deepEqual(none.acted(), []);
  await assert.rejects(world({ jobs: [changes('in_progress')] }).apply(), /did not reach/);
});

test('the job and step names exist in ci.yml', () => {
  const ci = readFileSync(join(__dirname, '..', 'workflows', 'ci.yml'), 'utf8');
  assert.match(ci, new RegExp(`\\n  ${CHANGES_JOB}:\\n    name: ${CHANGES_JOB}\\n`));
  assert.equal(ci.split(`- name: ${LABELS_STEP}\n`).length, 2);
});
