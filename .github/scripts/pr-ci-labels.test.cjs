const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');
const { applyCiLabels, CHANGES_JOB, LABELS_STEP, RUST_CHANGES_JOB, RUST_WORKFLOW } = require('./pr-ci-labels.cjs');

const HEAD = 'a'.repeat(40);
const NEWER = 'b'.repeat(40);
const LABELED = '2026-12-22T10:00:00Z';
const at = seconds => new Date(Date.parse(LABELED) + seconds * 1000).toISOString();
const pull = { number: 7, updated_at: LABELED, base: { ref: 'dev', repo: { id: 1 } }, head: { sha: HEAD, ref: 'feature', label: 'o:feature', repo: { id: 1 } } };
const forkPull = { ...pull, head: { ...pull.head, repo: { id: 2 } } };
const run = (id, over = {}) => ({ id, status: 'in_progress', conclusion: null, head_sha: HEAD, head_branch: 'feature', head_repository: { id: 1 }, display_title: 'ocx pr=7', created_at: at(-600), run_attempt: 1, ...over });
const forkRun = over => run(1, { status: 'completed', head_repository: { id: 2 }, ...over });
const changes = (status, labelsAt) => [{ name: 'gates', status: 'queued' }, { name: CHANGES_JOB, status, steps: labelsAt === undefined ? [] : [{ name: LABELS_STEP, started_at: labelsAt }] }];

/** `heads`, `states` and `bases` answer one call each, and `jobs` too for each run. The last answer repeats.
 * `since` changed after the list, and `attempts` answers one call each. */
function world({ runs = [run(1)], jobs = {}, heads = [HEAD], states = ['open'], bases = ['dev'], since = {}, attempts = [], cancelError, rerunError, ignoresCancel = false, events = [], on = pull, changedLabel, elapsed = 60, open = [7] } = {}) {
  const calls = [];
  const next = list => list.length > 1 ? list.shift() : list[0];
  const live = new Map(runs.map(item => [item.id, { ...item, ...since }]));
  let clock = Date.parse(LABELED) + elapsed * 1000;
  const finish = id => Object.assign(live.get(id), { status: 'completed', conclusion: 'cancelled' });
  const actions = {
    listWorkflowRuns: async options => {
      calls.push(['list', options.workflow_id, options.head_sha]);
      return {
        data: {
          workflow_runs: runs.filter(item =>
            item.head_sha === options.head_sha
            && (!item.workflow_id || item.workflow_id === options.workflow_id)),
        },
      };
    },
    listJobsForWorkflowRun: 'jobs',
    getWorkflowRun: async ({ run_id }) => {
      const item = live.get(run_id);
      if (item.cancelled && !ignoresCancel) finish(run_id);
      return { data: { ...item, ...(attempts.length > 0 && { run_attempt: next(attempts) }) } };
    },
    cancelWorkflowRun: async ({ run_id }) => {
      calls.push(['cancel', run_id]);
      live.get(run_id).cancelled = true;
      if (cancelError) { finish(run_id); throw Object.assign(new Error('refused'), { status: cancelError }); }
    },
    reRunWorkflow: async ({ run_id }) => {
      calls.push(['rerun', run_id]);
      if (rerunError) throw Object.assign(new Error('refused'), { status: rerunError });
      Object.assign(live.get(run_id), { status: 'queued', conclusion: null, cancelled: false });
    },
  };
  return {
    acted: () => calls.filter(([name]) => name !== 'list'),
    calls,
    apply: () => applyCiLabels({
      owner: 'o', repo: 'r', pull: on, changedLabel, now: () => clock, sleep: async ms => { clock += ms; },
      core: { info() {}, notice() {}, warning() {} },
      github: {
        paginate: async (route, options) => {
          if (route === 'events') return events;
          assert.equal(route, 'jobs');
          assert.equal(options.filter, 'latest');
          return next(jobs[options.run_id] ?? [changes('completed', at(-60))]);
        },
        request: async (route, { run_id }) => {
          assert.equal(route, 'POST /repos/{owner}/{repo}/actions/runs/{run_id}/force-cancel');
          calls.push(['force', run_id]);
          finish(run_id);
        },
        rest: { actions, issues: { listEvents: 'events' }, pulls: {
          get: async () => ({ data: { state: next(states), head: { sha: next(heads) }, base: { ref: next(bases) } } }),
          list: async options => { assert.equal(options.head, 'o:feature'); assert.equal(options.state, 'open'); return { data: open.map(number => ({ number })) }; },
        } },
      },
    }),
  };
}
const outcome = async options => { const it = world(options); return [await it.apply(), it.acted()]; };
const RESTARTED = ['restarted', [['cancel', 1], ['rerun', 1]]];

test('labels set together with the pull request do not touch its run', async () => {
  for (const jobs of [[changes('queued')], [changes('in_progress'), changes('in_progress', at(8))], [changes('completed', at(3))], [[], changes('queued')]]) {
    assert.deepEqual(await outcome({ jobs: { 1: jobs } }), ['current', []]);
  }
});

test('a run that read the labels before the change is cancelled and run again', async () => {
  assert.deepEqual(await outcome(), RESTARTED);
  // Too close to tell counts as before.
  assert.deepEqual(await outcome({ jobs: { 1: [changes('completed', at(2))] } }), RESTARTED);
});

test('an answer that may be outdated does not count as a waiting job', async () => {
  // Right after the label the API still shows the job as queued, although it has read the old labels.
  const jobs = [changes('queued'), changes('queued'), changes('in_progress', at(-1))];
  assert.deepEqual(await outcome({ jobs: { 1: jobs }, elapsed: 2 }), RESTARTED);
  // A missing job proves nothing, however late it is.
  await assert.rejects(world({ jobs: { 1: [[]] }, elapsed: 600 }).apply(), /did not reach/);
});

test('a finished run, green or cancelled before it read any label, runs again without a cancel', async () => {
  for (const jobs of [[changes('completed', at(-600))], [changes('completed')], [[]]]) {
    assert.deepEqual(await outcome({ runs: [run(1, { status: 'completed' })], jobs: { 1: jobs } }), ['restarted', [['rerun', 1]]]);
  }
});

test('a run that GitHub does not start again fails with the way out, and is not cancelled', async () => {
  const day = 24 * 60 * 60;
  // Also when the list still had an older attempt, and when the answer lacks the values.
  for (const options of [{ runs: [run(1, { created_at: at(-30 * day) })] }, { since: { run_attempt: 50 } }, { since: { created_at: undefined } }, { since: { run_attempt: undefined } }]) {
    const it = world(options);
    await assert.rejects(it.apply(), /Push a commit to start a new run/);
    assert.deepEqual(it.acted(), []);
  }
  assert.deepEqual(await outcome({ runs: [run(1, { created_at: at(-29 * day), run_attempt: 49 })] }), RESTARTED);
  // GitHub has the last word. The run is stopped by then, and the message has to say so whatever the reason was.
  for (const rerunError of [403, 500]) {
    await assert.rejects(world({ rerunError }).apply(), /Run 1 is stopped, and GitHub did not start it again \(.+\)\. .*push a commit/);
  }
});

test('a label never starts a fork run that nobody has approved', async () => {
  for (const conclusion of ['action_required', 'cancelled']) {
    assert.deepEqual(await outcome({ on: forkPull, runs: [forkRun({ conclusion })], jobs: { 1: [[]] } }), ['unapproved', []]);
  }
  // A fork run that has jobs was approved for this commit.
  for (const jobs of [changes('completed', at(-60)), changes('completed')]) {
    assert.deepEqual(await outcome({ on: forkPull, runs: [forkRun({ conclusion: 'cancelled' })], jobs: { 1: [jobs] } }), ['restarted', [['rerun', 1]]]);
  }
});

test('the newest change of a CI label counts, and other labels do not', async () => {
  const label = (event, name, seconds) => ({ event, label: { name }, created_at: at(seconds) });
  const jobs = { 1: [changes('completed', at(30))] };
  assert.deepEqual(await outcome({ jobs, events: [label('labeled', 'ci:full', 0), label('labeled', 'bug', 60)] }), ['current', []]);
  assert.deepEqual(await outcome({ jobs, events: [label('labeled', 'ci:full', 0), label('unlabeled', 'ci:full', 60)] }), RESTARTED);
});

test('a run from before a new target branch is not started again', async () => {
  for (const event of ['base_ref_changed', 'automatic_base_change_succeeded']) {
    // The run is from 600 seconds before the label.
    for (const seconds of [-600, -300]) {
      const it = world({ events: [{ event, created_at: at(seconds) }] });
      await assert.rejects(it.apply(), /target branch changed after run 1 .* Push a commit/);
      assert.deepEqual(it.acted(), []);
    }
    assert.deepEqual(await outcome({ events: [{ event, created_at: at(-601) }] }), RESTARTED);
  }
  assert.deepEqual(await outcome({ events: [{ event: 'base_ref_force_pushed', created_at: at(-300) }] }), RESTARTED);
});

test('a target branch that changes while the job waits stops the restart', async () => {
  const cases = [[['old'], []], [['dev', 'old'], [['cancel', 1]]], [['dev', 'dev', 'old'], [['cancel', 1], ['rerun', 1], ['cancel', 1]]]];
  for (const [bases, acted] of cases) {
    const it = world({ bases: [...bases] });
    await assert.rejects(it.apply(), /target branch changed after run 1 .* Push a commit/);
    assert.deepEqual(it.acted(), acted);
  }
});

test('an attempt that somebody else started in between is not cancelled', async () => {
  assert.deepEqual(await outcome({ attempts: [1, 2] }), ['current', []]);
  assert.deepEqual(await outcome({ attempts: [2, 2] }), RESTARTED);
});

test('only the newest run of this pull request counts', async () => {
  const it = world({ runs: [run(3), run(9, { head_branch: 'other' }), run(8, { head_repository: { id: 2 } }), run(7, { display_title: 'ocx pr=70' }), run(5)] });
  assert.equal(await it.apply(), 'restarted');
  assert.deepEqual(it.calls[0], ['list', 'ci.yml', HEAD]);
  assert.deepEqual(it.acted(), [['cancel', 5], ['rerun', 5]]);
});

test('a run from before the number was part of the name counts only without a second pull request', async () => {
  const runs = [run(1, { display_title: 'ocx' })];
  assert.deepEqual(await outcome({ runs }), RESTARTED);
  for (const open of [[7, 8], [8], []]) {
    const it = world({ runs, open });
    await assert.rejects(it.apply(), /may belong to another pull request/);
    assert.deepEqual(it.acted(), []);
  }
  // A numbered run needs no such check.
  assert.deepEqual(await outcome({ open: [7, 8] }), RESTARTED);
});

test('a newer head or a closed pull request is left alone, also when it changes during the cancel', async () => {
  assert.deepEqual(await outcome({ heads: [NEWER] }), ['head-moved', []]);
  assert.deepEqual(await outcome({ states: ['closed'] }), ['head-moved', []]);
  assert.deepEqual(await outcome({ heads: [HEAD, NEWER] }), ['head-moved', [['cancel', 1]]]);
});

test('a push right at the restart stops the old run and says which run to look at', async () => {
  const old = [['cancel', 1], ['rerun', 1], ['cancel', 1]];
  // Whatever the API says about the run of the newer head by then: it is never touched.
  for (const over of [{}, { status: 'completed', conclusion: 'cancelled' }]) {
    const it = world({ heads: [HEAD, HEAD, NEWER], runs: [run(1), run(2, { head_sha: NEWER, ...over })] });
    await assert.rejects(it.apply(), new RegExp('push came in while run 1 .* stopped now.* CI run of ' + NEWER + ' was cancelled, run it again'));
    assert.deepEqual(it.acted(), old);
  }
  assert.deepEqual(await outcome({ states: ['open', 'open', 'closed'] }), ['head-moved', old]);
});

test('a run that does not stop is forced to, and a run that has just finished is no error', async () => {
  assert.deepEqual(await outcome({ ignoresCancel: true }), ['restarted', [['cancel', 1], ['force', 1], ['rerun', 1]]]);
  assert.deepEqual(await outcome({ cancelError: 409 }), RESTARTED);
  await assert.rejects(world({ cancelError: 403 }).apply(), /refused/);
});

test('no run is not an error, and a labels step that never starts is one', async () => {
  assert.deepEqual(await outcome({ runs: [] }), ['no-run', []]);
  await assert.rejects(world({ jobs: { 1: [changes('in_progress')] } }).apply(), /did not reach/);
});

test('the names this script looks for exist in ci.yml', () => {
  const ci = readFileSync(join(__dirname, '..', 'workflows', 'ci.yml'), 'utf8');
  assert.match(ci, new RegExp(`\\n  ${CHANGES_JOB}:\\n    name: ${CHANGES_JOB}\\n`));
  assert.equal(ci.split(`- name: ${LABELS_STEP}\n`).length, 2);
  assert.match(ci, /^run-name: .*\$\{\{ github\.event_name == 'pull_request' && format\(' pr=\{0\}', github\.event\.pull_request\.number\) \|\| '' \}\}$/m);

  const rust = readFileSync(join(__dirname, '..', 'workflows', RUST_WORKFLOW), 'utf8');
  assert.match(rust, new RegExp(`\\n  changes:\\n    name: ${RUST_CHANGES_JOB}\\n`));
  assert.equal(rust.split(`- name: ${LABELS_STEP}\n`).length, 2);
  assert.match(rust, /^run-name: .*\$\{\{ github\.event_name == 'pull_request' && format\(' pr=\{0\}', github\.event\.pull_request\.number\) \|\| '' \}\}$/m);
});

test('ci:no-reuse also reconciles rust-crates.yml (including under issues.listEvents lag)', async () => {
  const label = (event, name, seconds) => ({ event, label: { name }, created_at: at(seconds) });
  const it = world({
    runs: [run(1, { workflow_id: 'ci.yml' }), run(2, { workflow_id: RUST_WORKFLOW })],
    jobs: {
      1: [changes('completed', at(-60))],
      2: [[{ name: RUST_CHANGES_JOB, status: 'completed', steps: [{ name: LABELS_STEP, started_at: at(-60) }] }]],
    },
    events: [label('labeled', 'ci:no-reuse', 0)],
  });
  assert.equal(await it.apply(), 'restarted');
  assert.deepEqual(it.calls.filter(([name]) => name === 'list').map(([, wf]) => wf), ['ci.yml', RUST_WORKFLOW]);
  assert.deepEqual(it.acted().filter(([op]) => op === 'rerun'), [['rerun', 1], ['rerun', 2]]);

  // Even if issues.listEvents lags and omits the label event, changedLabel + pull.updated_at still restarts rust-crates.yml.
  const lagged = world({
    runs: [run(1, { workflow_id: 'ci.yml' }), run(2, { workflow_id: RUST_WORKFLOW })],
    jobs: {
      1: [changes('completed', at(-60))],
      2: [[{ name: RUST_CHANGES_JOB, status: 'completed', steps: [{ name: LABELS_STEP, started_at: at(-60) }] }]],
    },
    events: [],
    changedLabel: 'ci:no-reuse',
  });
  assert.equal(await lagged.apply(), 'restarted');
  assert.deepEqual(lagged.calls.filter(([name]) => name === 'list').map(([, wf]) => wf), ['ci.yml', RUST_WORKFLOW]);
  assert.deepEqual(lagged.acted().filter(([op]) => op === 'rerun'), [['rerun', 1], ['rerun', 2]]);

  // An unrelated CI label (ci:train) with no rust label events does not touch rust-crates.yml.
  const trainOnly = world({
    runs: [run(1, { workflow_id: 'ci.yml' }), run(2, { workflow_id: RUST_WORKFLOW })],
    jobs: {
      1: [changes('completed', at(-60))],
      2: [[{ name: RUST_CHANGES_JOB, status: 'completed', steps: [{ name: LABELS_STEP, started_at: at(-60) }] }]],
    },
    events: [],
    changedLabel: 'ci:train',
  });
  assert.equal(await trainOnly.apply(), 'restarted');
  assert.deepEqual(trainOnly.calls.filter(([name]) => name === 'list').map(([, wf]) => wf), ['ci.yml']);
  assert.deepEqual(trainOnly.acted().filter(([op]) => op === 'rerun'), [['rerun', 1]]);
});
