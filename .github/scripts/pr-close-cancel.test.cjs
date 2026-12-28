'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { cancelClosedRuns } = require('./pr-close-cancel.cjs');

const HEAD = 'a'.repeat(40);
const pull = { number: 42, head: { sha: HEAD, ref: 'fix/x', label: 'owner:fix/x', repo: { id: 1 } } };
const run = (id, change = {}) => ({
  id, name: 'CI', path: '.github/workflows/ci.yml', event: 'pull_request', status: 'in_progress', head_sha: HEAD, head_branch: 'fix/x',
  head_repository: { id: 1 }, display_title: 'ocx-ci-v1 lane=all sha=x pr=42', ...change,
});

async function stop({ runs = [], open = [], state = 'closed', event = pull, fail = {} } = {}) {
  const cancelled = [], queries = [], warnings = [];
  const github = {
    rest: {
      pulls: { get: async () => ({ data: { state } }), list: 'pulls' },
      actions: {
        listWorkflowRunsForRepo: 'runs',
        cancelWorkflowRun: async ({ run_id }) => {
          if (fail[run_id]) throw Object.assign(new Error('refused'), { status: fail[run_id] });
          cancelled.push(run_id);
        },
      },
    },
    paginate: async (method, params) => { queries.push([method, params]); return method === 'runs' ? runs : open; },
  };
  const core = { info() {}, warning: message => warnings.push(message) };
  const result = await cancelClosedRuns({ github, core, owner: 'o', repo: 'r', pull: event });
  return { result, cancelled, queries, warnings };
}

test('cancels every unfinished pull request run of the closed head, in every workflow', async () => {
  const it = await stop({ runs: [run(1), run(2, { status: 'queued', path: '.github/workflows/rust-crates.yml', display_title: 'Rust crates sha=x' }), run(3, { status: 'completed' })] });
  assert.deepEqual(it.cancelled, [1, 2]);
  assert.deepEqual(it.result, [1, 2]);
  assert.deepEqual(it.queries[0], ['runs', { owner: 'o', repo: 'r', event: 'pull_request', head_sha: HEAD, per_page: 100 }]);
});

test('never touches a manual run, another head, another branch or another repository', async () => {
  const it = await stop({ runs: [
    run(1, { event: 'workflow_dispatch' }), run(2, { head_sha: 'b'.repeat(40) }), run(3, { head_branch: 'fix/y' }),
    run(4, { head_repository: { id: 2 } }), run(5, { head_repository: null }), run(6, { display_title: 'ocx-ci-v1 lane=all sha=x pr=421' }),
  ] });
  assert.deepEqual(it.cancelled, []);
});

test('a run without a number stays while another open pull request has the branch', async () => {
  const runs = [run(1), run(2, { path: '.github/workflows/rust-crates.yml', display_title: 'Rust crates sha=x' })];
  assert.deepEqual((await stop({ runs, open: [{ number: 43 }] })).cancelled, [1]);
  assert.deepEqual((await stop({ runs })).cancelled, [1, 2]);
});

test('a title that ends like a run name does not claim the run of another pull request', async () => {
  const titled = run(2, { path: '.github/workflows/react-doctor.yml', display_title: 'fix: a title pr=42' });
  assert.deepEqual((await stop({ runs: [titled], open: [{ number: 43 }] })).cancelled, []);
  // Without another open pull request the run can only belong to the closed one, whatever its title says.
  assert.deepEqual((await stop({ runs: [{ ...titled, display_title: 'fix: a title pr=43' }] })).cancelled, [2]);
});

test('a reopened pull request and a deleted head repository cancel nothing', async () => {
  assert.deepEqual((await stop({ runs: [run(1)], state: 'open' })).cancelled, []);
  const gone = await stop({ runs: [run(1, { head_repository: null })], event: { ...pull, head: { ...pull.head, repo: null } } });
  assert.deepEqual(gone.cancelled, []);
  assert.equal(gone.warnings.length, 1);
});

test('a run that has just finished is fine, and any other refusal fails after the rest was cancelled', async () => {
  assert.deepEqual((await stop({ runs: [run(1), run(2)], fail: { 1: 409 } })).cancelled, [2]);
  await assert.rejects(stop({ runs: [run(1), run(2)], fail: { 1: 403 } }), /could not cancel 1: refused/);
});
