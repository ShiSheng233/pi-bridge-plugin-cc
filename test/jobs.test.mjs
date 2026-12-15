import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { endOwner, interruptOwner, ownerContext, updateOwner } from '../scripts/jobs.mjs';
import { processIdentity } from '../scripts/process.mjs';
import { withTranscript } from '../scripts/transcript.mjs';

const companion = fileURLToPath(new URL('../scripts/pi-bridge-companion.mjs', import.meta.url));

async function fixture(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'pi-bridge-jobs-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const root = join(cwd, 'state');
  const bin = join(cwd, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'pi'), `#!/usr/bin/env node
const { createInterface } = require('node:readline');
const { writeFileSync } = require('node:fs');
if (process.argv.includes('--version')) { console.log('fixture-pi'); process.exit(0); }
const send = frame => console.log(JSON.stringify(frame));
createInterface({ input: process.stdin }).on('line', line => {
  const { type, id, message } = JSON.parse(line);
  function reply(data) { send({ type: 'response', command: type, id, success: true, data }); }
  if (type === 'get_state') reply({});
  if (type === 'prompt') {
    reply({ disposition: 'started' });
    writeFileSync(process.env.READY, JSON.stringify({ pid: process.pid, argv: process.argv.slice(2), message }));
    if (message.endsWith('COMPLETE')) {
      send({ type: 'message_end', message: { role: 'assistant', content: 'Review finished.' } });
      send({ type: 'agent_settled' });
    } else {
      setInterval(() => {}, 1000);
    }
  }
  if (type === 'abort') writeFileSync(process.env.READY + '.aborted', 'aborted');
});
`, { mode: 0o700 });
  let count = 0;
  function start(owner, args, prompt = '') {
    const ready = join(cwd, `backend-${++count}.json`);
    let child;
    const result = new Promise(resolve => {
      child = execFile(process.execPath, [companion, ...args, '--state-dir', root, '--json'], {
        cwd, env: { ...process.env, PI_BRIDGE_CC_SESSION_ID: owner, PI_BRIDGE_CC_READ_ONLY: '',
          PATH: `${bin}:${process.env.PATH}`, READY: ready },
      }, (error, stdout, stderr) => resolve({ error, stdout, stderr }));
    });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
    child.stdin.end(prompt);
    return { child, ready, result };
  }
  async function call(owner, args, prompt) {
    const result = await start(owner, args, prompt).result;
    assert.ifError(result.error);
    return JSON.parse(result.stdout);
  }
  async function backend(run) {
    return until(async () => {
      try {
        return JSON.parse(await readFile(run.ready, 'utf8'));
      } catch (error) {
        if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
        assert.equal(run.child.exitCode, null, 'companion exited before starting the backend');
      }
    });
  }
  return { cwd, root, start, call, backend };
}

async function until(read) {
  const deadline = Date.now() + 4500;
  for (;;) {
    const value = await read();
    if (value) return value;
    assert.ok(Date.now() < deadline, 'timed out waiting for fixture');
    await delay(25);
  }
}

test('plan mode constrains backend tools and cancel only sees jobs from the calling Claude session', async t => {
  const { root, start, call, backend } = await fixture(t);
  const owner = 'plan-owner';
  await updateOwner({ root, owner, readOnly: true });
  const run = start(owner, ['task', '--backend', 'pi', '--write'], 'Read the repo.');
  const spawned = await backend(run);
  const { jobs: [job] } = await call(owner, ['status']);
  assert.equal(job.status, 'running');
  assert.equal(job.operation, 'task');
  assert.ok(spawned.argv.includes('--no-extensions'));
  assert.ok(spawned.argv.includes('read,grep,find,ls'));
  assert.deepEqual(await call('different-owner', ['status']), { jobs: [] });
  const unrelated = await start('different-owner', ['cancel', job.id]).result;
  assert.match(unrelated.stderr, /belongs to this Claude Code session/u);
  assert.equal((await call(owner, ['cancel', job.id])).status, 'cancelling');
  assert.match((await run.result).stderr, /job cancelled/u);
  assert.equal(await readFile(`${run.ready}.aborted`, 'utf8'), 'aborted');
  assert.equal((await call(owner, ['status', job.id])).jobs[0].status, 'cancelled');
  assert.equal(await processIdentity(spawned.pid), null);
});

test('Interrupt reaps an orphaned foreground resume and leaves a background job cancellable', async t => {
  const { root, start, call, backend } = await fixture(t);
  const owner = 'interrupted-owner';
  const { sessionId } = await call(owner, ['task', '--backend', 'pi'], 'Save this message. COMPLETE');
  const background = start(owner, ['task', '--backend', 'pi', '--background'], 'Continue in the background.');
  await backend(background);
  const foreground = start(owner, ['resume', sessionId], 'Start a long turn.');
  const spawned = await backend(foreground);
  const exit = once(foreground.child, 'exit');
  foreground.child.kill('SIGKILL');
  await exit;

  await interruptOwner({ root, owner });
  await assert.rejects(access(join(root, 'sessions', sessionId, 'running.lock')), { code: 'ENOENT' });
  assert.equal(await processIdentity(spawned.pid), null);
  const { jobs } = await call(owner, ['status']);
  assert.equal(jobs.find(job => job.operation === 'resume').status, 'interrupted');
  const running = jobs.find(job => job.background);
  assert.equal(running.status, 'running');
  assert.equal((await call(owner, ['cancel', running.id])).status, 'cancelling');
  assert.match((await background.result).stderr, /job cancelled/u);
  const followUp = await call(owner, ['resume', sessionId], 'New turn. COMPLETE');
  assert.equal(followUp.sessionId, sessionId);
});

test('SessionEnd reaps a hard-killed continuation and keeps the saved conversation', async t => {
  const { root, start, call, backend } = await fixture(t);
  const owner = 'ended-owner';
  const saved = await call(owner, ['task', '--backend', 'pi', '--write'], 'Save this message. COMPLETE');
  const id = saved.sessionId;
  assert.deepEqual((await ownerContext({ root, owner })).sessionIds, [id]);
  const run = start(owner, ['resume', id], 'Start a long turn.');
  const spawned = await backend(run);
  const exit = once(run.child, 'exit');
  run.child.kill('SIGKILL');
  await exit;
  assert.equal((await call(owner, ['status'])).jobs.find(item => item.operation === 'resume').status, 'interrupted');
  await endOwner({ root, owner });
  await assert.rejects(access(join(root, 'sessions', id, 'running.lock')), { code: 'ENOENT' });
  assert.equal(await processIdentity(spawned.pid), null);
  assert.deepEqual(await call(owner, ['status']), { jobs: [] });
  await updateOwner({ root, owner: 'new-owner', readOnly: true });
  const followUp = start('new-owner', ['resume', id], 'Read-only continuation. COMPLETE');
  assert.ok((await backend(followUp)).argv.includes('--no-extensions'));
  const result = await followUp.result;
  assert.ifError(result.error);
  assert.equal(JSON.parse(result.stdout).sessionId, id);
  assert.equal((await call('new-owner', ['sessions'])).sessions[0].readOnly, false);
});

test('transcript forwarding keeps the active branch and omits private thinking', async t => {
  const { cwd, root, start, backend } = await fixture(t);
  const owner = 'transcript-owner';
  const path = join(cwd, 'conversation.jsonl');
  const line = (uuid, parentUuid, type, content) => JSON.stringify({ uuid, parentUuid, type, message: { content } });
  await writeFile(path, [line('start', null, 'user', 'Original request.'),
    line('old', 'start', 'assistant', 'Abandoned branch.'),
    line('actual', 'start', 'assistant', [{ type: 'thinking', thinking: 'Private thought.' }, { type: 'text', text: 'Actual reply.' }]),
    line('tool', 'actual', 'user', [{ type: 'tool_result', content: 'Genuine tool output.' }]), '{'].join('\n'));
  await updateOwner({ root, owner, transcriptPath: path });
  const run = start(owner, ['task', '--backend', 'pi', '--with-transcript'], 'Continue from the excerpt. COMPLETE');
  const spawned = await backend(run);
  assert.match(spawned.message, /Original request\.[\s\S]*Actual reply\.[\s\S]*Genuine tool output\.[\s\S]*Current delegated task\nContinue from the excerpt\./u);
  assert.doesNotMatch(spawned.message, /Abandoned branch|Private thought/u);
  assert.ifError((await run.result).error);
  await assert.rejects(withTranscript('The task'), /No Claude Code transcript/u);
});
