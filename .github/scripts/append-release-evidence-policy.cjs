'use strict';

// Appends one approved entry to release-evidence-policy.json after a reviewed change to a
// pinned file. The new entry repeats the newest one of its kind with the current blob IDs.
//
//   node .github/scripts/append-release-evidence-policy.cjs ci
//   node .github/scripts/append-release-evidence-policy.cjs ci linuxShards=4 jobSet=2 +scripts/ci/new-helper.sh
//   node .github/scripts/append-release-evidence-policy.cjs ci -scripts/ci/deleted-helper.sh
//
// To redo an entry that has not been merged, first restore the policy file from dev.
// No workflow runs this script. The reviewer reads the entry and the pins printed here.
const { execFileSync } = require('node:child_process');
const { existsSync, readFileSync, writeFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { CI_SHAPE, blobId, checkPolicyFiles, checkPolicyText, ciShapeOf, serializePolicies } = require('./release-evidence.cjs');

function assertTrackedFile(root, name) {
  const listed = execFileSync('git', ['--literal-pathspecs', 'ls-files', '--stage', '-z', '--', name], {cwd: root, encoding: 'utf8'}).split('\0').filter(Boolean);
  if (listed.length !== 1 || !/^100(?:644|755) [0-9a-f]{40} 0\t/.test(listed[0]) || !listed[0].endsWith(`\t${name}`)) throw new Error(`not a tracked regular file: ${name}`);
}
// checkPolicyFiles needs an entry of each kind. An empty one limits the check to the given kind.
function checkKind(policies, kind, root) {
  checkPolicyFiles([...policies.filter(policy => policy.kind === kind), {kind: kind === 'ci' ? 'service' : 'ci', files: {}}], root);
}
function appendPolicy(text, root, [kind, ...changes]) {
  checkPolicyText(text);
  const policies = JSON.parse(text);
  const newest = policies.filter(policy => policy.kind === kind).at(-1);
  if (!newest) throw new Error('expected ci or service');
  const shape = kind === 'ci' ? ciShapeOf(newest) : {};
  const names = new Set(Object.keys(newest.files));
  for (const change of changes) {
    const field = /^([A-Za-z]+)=([1-9]\d*)$/.exec(change);
    if (field && kind === 'ci' && Object.hasOwn(CI_SHAPE, field[1])) shape[field[1]] = Number(field[2]);
    else if (/^\+./.test(change)) {
      const name = change.slice(1);
      assertTrackedFile(root, name);
      if (names.has(name)) throw new Error(`already pinned: ${name}`);
      names.add(name);
    } else if (/^-[^-]/.test(change)) {
      const name = change.slice(1);
      if (existsSync(resolve(root, name))) throw new Error(`still exists, so it stays pinned: ${name}`);
      if (!names.delete(name)) throw new Error(`not pinned: ${name}`);
    } else throw new Error(`invalid argument: ${change}`);
  }
  const files = Object.fromEntries([...names].map(name => [name, blobId(root, name)]));
  const entry = {kind, version: 1, ...shape, files};
  const pins = [...new Set([...Object.keys(newest.files), ...names])].filter(name => newest.files[name] !== files[name]);
  const fields = Object.keys(shape).filter(field => ciShapeOf(newest)[field] !== shape[field]);
  if (!pins.length && !fields.length) throw new Error('nothing changed since the newest entry');
  const next = serializePolicies([...policies, entry]);
  checkPolicyText(next);
  checkKind([...policies, entry], kind, root);
  // The first entry whose pins all match a commit is the one that is used. Refusing here would
  // block a revert, which needs a new newest entry although an older one matches the commit too.
  const used = policies.findIndex(policy => policy.kind === kind && Object.entries(policy.files).every(([name, digest]) => files[name] === digest));
  const unused = used < 0 ? [] : Object.keys(files).filter(name => !Object.hasOwn(policies[used].files, name));
  // The script cannot tell which jobs a workflow has, so it says what the entry will require.
  const stated = Object.entries(shape).map(([field, value]) => `${field} ${value}`).join(', ');
  return {text: next, policies: [...policies, entry], report: [
    ...unused.map(name => `WARNING: ${name} is not checked for this commit, because entry ${used + 1} matches it without that pin`),
    ...(stated ? [`Required job shape: ${stated}`] : []),
    ...(kind === 'ci' && !fields.length && pins.includes('.github/workflows/ci.yml')
      ? ['WARNING: ci.yml changed and the job shape did not. If a job or shard was added or removed, state it, for example with jobSet=2'] : []),
    ...fields.map(field => `${field}: ${ciShapeOf(newest)[field]} -> ${shape[field]}${shape[field] < ciShapeOf(newest)[field] ? '. WARNING: a run now needs fewer jobs' : ''}`),
    ...pins.map(name => `${name}: ${newest.files[name] ?? 'not pinned'} -> ${files[name] ?? 'dropped. WARNING: this entry matches older revisions whatever that file contained'}`),
  ]};
}
if (require.main === module) {
  try {
    const root = resolve(__dirname, '../..');
    const file = resolve(__dirname, 'release-evidence-policy.json');
    const result = appendPolicy(readFileSync(file, 'utf8'), root, process.argv.slice(2));
    writeFileSync(file, result.text);
    process.stdout.write(`${result.report.join('\n')}\nAppended entry ${result.policies.length}.\n`);
    // Both kinds pin the setup action, so one change can need two entries.
    const other = process.argv[2] === 'ci' ? 'service' : 'ci';
    try { checkKind(result.policies, other, root); }
    catch (error) { process.stdout.write(`The newest ${other} entry is out of date too (${error.message}). Run this command again with ${other}.\n`); }
  } catch (error) {
    process.stderr.write(`append evidence policy: ${error.message}\n`);
    process.exitCode = 1;
  }
}
module.exports = { appendPolicy };
