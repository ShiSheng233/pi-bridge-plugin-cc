import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { selectionFor, withModelOverride } from '../scripts/models.mjs';
import { getReview } from '../scripts/review.mjs';
import { manageRoles } from '../scripts/roles.mjs';
import { withRpc } from '../scripts/rpc.mjs';
import { listSessions, withSession } from '../scripts/state.mjs';

const exec = promisify(execFile);

async function temp(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'pi-bridge-test-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  return cwd;
}

function git(cwd, ...args) {
  return exec('git', args, { cwd, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
}

test('same-role continuations use their own token and reject a concurrent lease', async t => {
  const cwd = await temp(t);
  const options = { root: cwd, cwd, backend: 'omp', role: 'reviewer', readOnly: true };
  const start = value => withSession(options, async () => ({ text: value, resumeToken: { value } }));
  const [first, second] = await Promise.all([start('first'), start('second')]);
  const recently = await withSession({ ...options, id: second.id }, async ({ resumeToken }) => ({ text: resumeToken.value }));
  assert.equal(recently.text, 'second');
  await withSession({ ...options, id: first.id }, async ({ resumeToken }) => {
    assert.equal(resumeToken.value, 'first');
    await assert.rejects(withSession({ ...options, id: first.id }, () => assert.fail('double run')), /already running/);
    return { text: 'first again', resumeToken };
  });
  await assert.rejects(withSession({ ...options, id: first.id, readOnly: false }, () => assert.fail('mode widened')), /write mode/);
});

test('role wrappers preserve existing agents and refresh the selected backend description', async t => {
  const cwd = await temp(t);
  let description = 'Original role description';
  const list = async backend => ({ backend, roles: [{ name: 'reviewer', description: `${backend} ${description}` }] });
  const manage = (operation, value, alias) => manageRoles({ cwd, operation, value, alias, list });
  await manage('import', 'pi:reviewer');
  await manage('import', 'omp:reviewer');
  await assert.rejects(manage('import', 'omp:reviewer', 'pi-reviewer'), /already exists/);
  const file = join(cwd, '.claude', 'agents', 'omp-reviewer.md');
  description = 'Updated role description';
  await manage('refresh');
  assert.match(await readFile(file, 'utf8'), /omp Updated role description/);
  const handWritten = join(cwd, '.claude', 'agents', 'handwritten.md');
  await writeFile(handWritten, 'My own agent');
  await assert.rejects(manage('remove', 'handwritten'), /is not a pi-bridge wrapper/);
  assert.equal(await readFile(handWritten, 'utf8'), 'My own agent');
  await manage('remove', 'omp-reviewer');
  await assert.rejects(readFile(file), { code: 'ENOENT' });
});

test('review covers staged, unstaged and untracked files from a repository worktree', async t => {
  const repository = await temp(t);
  const cwd = join(repository, 'linked-worktree');
  await git(repository, 'init', '-q');
  await writeFile(join(repository, 'tracked.txt'), 'baseline\n');
  await git(repository, 'add', 'tracked.txt');
  await git(repository, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base');
  await git(repository, 'worktree', 'add', '-q', '--detach', cwd, 'HEAD');
  const nested = join(cwd, 'src');
  await mkdir(nested);
  const signal = new AbortController().signal;
  assert.equal(await getReview({ cwd, signal }), null);
  await writeFile(join(cwd, 'tracked.txt'), 'stage this\n');
  await git(cwd, 'add', 'tracked.txt');
  await writeFile(join(cwd, 'tracked.txt'), 'leave this unstaged\n');
  await writeFile(join(cwd, 'untracked.txt'), 'untracked changes\n');
  const current = await getReview({ cwd: nested, signal });
  assert.match(current, /Staged changes:[\s\S]*\+stage this/);
  assert.match(current, /Unstaged changes[\s\S]*\+leave this unstaged/);
  assert.match(current, /"untracked.txt"/);
  assert.equal(await readFile(join(repository, 'tracked.txt'), 'utf8'), 'baseline\n');
  const againstHead = await getReview({ cwd, base: 'HEAD', adversarial: true, signal });
  assert.match(againstHead, /Challenge the change/);
  assert.match(againstHead, /-baseline\n\+leave this unstaged/);
  await assert.rejects(getReview({ cwd, base: '--help', signal }), /Could not prepare Git review/);
});

test('RPC correlates fast events and delegates cancellation to the live process', async t => {
  const cwd = await temp(t);
  const program = `
    import { createInterface } from 'node:readline';
    import { writeFileSync } from 'node:fs';
    const send = frame => console.log(JSON.stringify(frame));
    createInterface({ input: process.stdin }).on('line', line => {
      const { id, type } = JSON.parse(line);
      if (type === 'abort') writeFileSync('cancelled', 'abort received');
      if (type === 'prompt') send({ type: 'completed', text: 'fast\\u2028output\\u2029end' });
      send({ id, type: 'response', command: type, success: true });
    });
  `;
  const controller = new AbortController();
  await assert.rejects(withRpc(process.execPath, ['--input-type=module', '-e', program], { cwd, signal: controller.signal }, async rpc => {
    const completion = rpc.waitFor(frame => frame.type === 'completed');
    await rpc.command('prompt');
    assert.equal((await completion).text, 'fast\u2028output\u2029end');
    const pending = rpc.waitFor(frame => frame.type === 'never');
    controller.abort(new Error('cancelled by test'));
    await pending;
  }), /cancelled by test/);
  assert.equal(await readFile(join(cwd, 'cancelled'), 'utf8'), 'abort received');
});

test('history finds older sessions and cross-worktree resume inherits the saved target', async t => {
  const root = await temp(t);
  const cwd = join(root, 'first-worktree');
  const other = join(root, 'other-worktree');
  const oldId = '00000000-0000-0000-0000-000000000099';
  const legacy = join(root, 'sessions', oldId);
  await mkdir(legacy, { recursive: true });
  await writeFile(join(legacy, 'session.json'), JSON.stringify({ cwd, backend: 'pi', readOnly: true, token: { old: true } }));
  const fresh = await withSession({ root, cwd, backend: 'omp', role: 'reviewer', readOnly: true, title: 'Review upstream changes' },
    () => ({ text: 'review', resumeToken: { current: true } }));
  assert.deepEqual((await listSessions({ root, cwd, limit: 10 })).map(item => item.id).sort(), [oldId, fresh.id].sort());
  assert.deepEqual(await listSessions({ root, cwd: other, limit: 10 }), []);
  const [item] = await listSessions({ root, cwd: other, all: true, backend: 'omp', query: 'UPSTREAM', limit: 10 });
  assert.equal(item.id, fresh.id);
  await withSession({ root, id: item.id, cwd: other, useSavedTarget: true }, saved => {
    assert.equal(saved.cwd, cwd);
    assert.equal(saved.backend, 'omp');
    assert.equal(saved.role, 'reviewer');
    assert.equal(saved.readOnly, true);
    assert.deepEqual(saved.resumeToken, { current: true });
    return { text: 'continued', resumeToken: saved.resumeToken };
  });
  assert.equal((await listSessions({ root, cwd, limit: 1 }))[0].title, 'Review upstream changes');
});

test('model override resolves exact IDs, restores the session selection, and refuses an unsupported effort', async () => {
  const original = { provider: 'one', id: 'assistant' };
  const requested = { provider: 'two', id: 'assistant' };
  const state = { model: original, thinkingLevel: 'low' };
  const rpc = { async command(type, params) {
    switch (type) {
      case 'get_state': return { ...state };
      case 'set_model': {
        const model = [original, requested].find(item => item.provider === params.provider && item.id === params.modelId);
        if (!model) throw new Error('Model unavailable');
        state.model = model;
        return model;
      }
      case 'set_thinking_level': state.thinkingLevel = params.level === 'max' ? 'high' : params.level; break;
      default: assert.fail(`Unexpected command ${type}`);
    }
  } };
  const options = { model: 'two/assistant', thinking: 'high', signal: new AbortController().signal };
  await withModelOverride(rpc, options, () => {
    assert.deepEqual(state, { model: requested, thinkingLevel: 'high' });
  });
  assert.deepEqual(state, { model: original, thinkingLevel: 'low' });
  await assert.rejects(withModelOverride(rpc, { ...options, thinking: 'max' }, () => assert.fail('ran with wrong effort')), /resolved to high/);
  await assert.rejects(withModelOverride(rpc, { ...options, model: 'missing/assistant' }, () => assert.fail('ran with missing model')), /unavailable/);
  assert.deepEqual(state, { model: original, thinkingLevel: 'low' });
});

test('inherit leaves thinking unchanged while off is an explicit override', () => {
  for (const backend of ['pi', 'omp']) {
    assert.equal(selectionFor(backend, { thinking: 'inherit' }).thinking, undefined);
    assert.equal(selectionFor(backend, { thinking: 'off' }).thinking, 'off');
  }
});
