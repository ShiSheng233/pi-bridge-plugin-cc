import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { getReviewSize } from '../scripts/review.mjs';

const exec = promisify(execFile);

async function temp(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'pi-bridge-size-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  return cwd;
}

function git(cwd, ...args) {
  return exec('git', args, { cwd, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
}

async function repository(t) {
  const cwd = await temp(t);
  await git(cwd, 'init', '-q');
  await writeFile(join(cwd, 'staged.txt'), 'base\n');
  await writeFile(join(cwd, 'unstaged.txt'), 'base\n');
  await git(cwd, 'add', '.');
  await git(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base');
  return cwd;
}

test('review size reports a clean worktree as no changes', async t => {
  const cwd = await repository(t);
  assert.deepEqual(await getReviewSize({ cwd, signal: new AbortController().signal }), {
    base: null,
    mergeBase: null,
    files: 0,
    changedFiles: 0,
    untrackedFiles: 0,
    insertions: 0,
    deletions: 0,
    shortstat: '',
    status: '',
    hasChanges: false,
  });
});

test('review size sums staged, unstaged and untracked work relative to the repository root', async t => {
  const cwd = await repository(t);
  await mkdir(join(cwd, 'src'));
  await writeFile(join(cwd, 'staged.txt'), 'base\nstaged\n');
  await git(cwd, 'add', 'staged.txt');
  await writeFile(join(cwd, 'unstaged.txt'), 'changed\n');
  await writeFile(join(cwd, 'src', 'new.txt'), 'untracked\n');
  const size = await getReviewSize({ cwd: join(cwd, 'src'), signal: new AbortController().signal });
  assert.equal(size.base, null);
  assert.equal(size.mergeBase, null);
  assert.equal(size.files, 3);
  assert.equal(size.changedFiles, 2);
  assert.equal(size.untrackedFiles, 1);
  assert.equal(size.insertions, 2);
  assert.equal(size.deletions, 1);
  assert.equal(size.shortstat, '2 files changed, 2 insertions(+), 1 deletion(-)');
  assert.equal(size.hasChanges, true);
  assert.match(size.status, /^M {2}staged\.txt$/mu);
  assert.match(size.status, /^ M unstaged\.txt$/mu);
  assert.match(size.status, /^\?\? src\/new\.txt$/mu);
});

test('review size against a base uses the merge base and still counts untracked files', async t => {
  const cwd = await repository(t);
  await writeFile(join(cwd, 'staged.txt'), 'base\ncommitted\n');
  await git(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qam', 'second');
  const head = (await git(cwd, 'rev-parse', 'HEAD')).stdout.trim();
  await writeFile(join(cwd, 'unstaged.txt'), 'base\nworking\n');
  await writeFile(join(cwd, 'untracked.txt'), 'new\n');
  const size = await getReviewSize({ cwd, base: 'HEAD~1', signal: new AbortController().signal });
  assert.equal(size.base, 'HEAD~1');
  assert.equal(size.mergeBase, (await git(cwd, 'rev-parse', 'HEAD~1')).stdout.trim());
  assert.equal(size.changedFiles, 2);
  assert.equal(size.untrackedFiles, 1);
  assert.equal(size.files, 3);
  assert.equal(size.hasChanges, true);
  assert.match(size.status, /^ M unstaged\.txt$/mu);
  assert.match(size.status, /^\?\? untracked\.txt$/mu);
  const headOnly = await getReviewSize({ cwd, base: 'HEAD', signal: new AbortController().signal });
  assert.equal(headOnly.mergeBase, head);
  assert.equal(headOnly.changedFiles, 1);
  assert.equal(headOnly.untrackedFiles, 1);
  assert.equal(headOnly.files, 2);
});

test('review size treats untracked files as reviewable when the shortstat is empty', async t => {
  const cwd = await repository(t);
  await writeFile(join(cwd, 'new.txt'), 'only untracked\n');
  const size = await getReviewSize({ cwd, signal: new AbortController().signal });
  assert.equal(size.changedFiles, 0);
  assert.equal(size.shortstat, '');
  assert.equal(size.untrackedFiles, 1);
  assert.equal(size.files, 1);
  assert.equal(size.hasChanges, true);
  assert.equal(size.status, '?? new.txt');
});

test('review size rejects invalid refs, non-repositories and an aborted signal', async t => {
  const cwd = await repository(t);
  await assert.rejects(getReviewSize({ cwd, base: '--help', signal: new AbortController().signal }), /Could not prepare Git review size/);
  const outside = await temp(t);
  await assert.rejects(getReviewSize({ cwd: outside, signal: new AbortController().signal }), /Could not prepare Git review size/);
  const controller = new AbortController();
  controller.abort(new Error('size cancelled'));
  await assert.rejects(getReviewSize({ cwd, signal: controller.signal }), /size cancelled/);
});
