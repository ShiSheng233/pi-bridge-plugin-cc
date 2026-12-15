import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { register } from '../hooks/direct-agents.mjs';
import { waitNative } from '../scripts/native.mjs';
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

async function nativeAgent(t, mode = 'auto', detached = false) {
  const { cwd, root } = await fixture(t);
  const hooks = new Map();
  register((name, hook) => hooks.set(name, hook), { agent_execution: mode });
  const ready = join(cwd, 'native.json');
  const controller = new AbortController();
  let calls = 0;
  const api = {
    plugin: { root: fileURLToPath(new URL('../', import.meta.url)), name: 'pi-bridge' },
    session: { id: async () => 'native-owner', root: async () => cwd, surfaces: async () => [] },
    process: { hookEnv: async () => ({ CLAUDE_PLUGIN_DATA: root }), spawn: () => assert.fail('unexpected background') },
    fs: {
      ancestors: async () => [],
      write: async (file, text) => {
        await mkdir(join(root, 'direct'), { recursive: true });
        await writeFile(file, text, { flag: 'wx' });
        return { isSet: true };
      },
      read: file => readFile(file, 'utf8'), remove: file => rm(file),
    },
    agent: { call: ({ tool, input }, { signal }) => {
      assert.equal(tool, 'Bash');
      assert.equal(signal, controller.signal);
      calls++;
      return new Promise((resolve, reject) => {
        execFile('/bin/sh', ['-c', input.command], { cwd, signal: detached ? undefined : signal, timeout: 5000,
          env: { ...process.env, PATH: `${cwd}/bin:${process.env.PATH}`, READY: ready, PI_BRIDGE_STATE_DIR: '', PI_BRIDGE_CC_READ_ONLY: '' } },
        (error, stdout, stderr) => error ? reject(new Error(stderr || error.message)) : resolve({ result: { stdout } }));
      });
    } },
  };
  async function dispatch(prompt, agentId = 'a', extra = {}) {
    const event = { prompt, subagentType: 'pi-bridge:pi', provider: { plugin: 'pi-bridge@inline' }, ...extra };
    const result = await hooks.get('agent.spawn')(api, event, async () => ({ agentId }));
    if (result.deny) return result.deny;
    const next = Object.assign(async function* () { yield { kind: 'text', text: 'Claude handled this' }; }, { signal: controller.signal });
    let text = '';
    for await (const chunk of hooks.get('turn.step')(api, { agentId, index: 0, turnId: randomUUID() }, next)) {
      if (chunk.kind === 'text') text += chunk.text;
    }
    return text;
  }
  return { api, root, cwd, controller, dispatch, calls: () => calls, backend: () => readFile(ready, 'utf8').then(JSON.parse) };
}

test('native turns send literal text, resume by agent identity and never widen read-only access', async t => {
  const { dispatch, backend, calls } = await nativeAgent(t);
  const prompt = "Explain --write and $(exit 1)\n'quoted' COMPLETE";
  const first = await dispatch(prompt);
  assert.match(first, /^Review finished\.\n\npi-bridge session: [a-f0-9-]+$/u);
  const initial = await backend();
  assert.ok(initial.message.endsWith(prompt));
  assert.ok(initial.argv.includes('--no-extensions'));
  const second = await dispatch('--write another COMPLETE', 'b', { background: true });
  assert.notEqual(second, first);
  assert.ok(!(await backend()).argv.includes('--no-extensions'));
  const resume = { resume: { agentId: 'a' } };
  assert.equal(await dispatch('follow-up COMPLETE', 'a', resume), first);
  assert.ok((await backend()).message.endsWith('follow-up COMPLETE'));
  assert.match(await dispatch('--write change COMPLETE', 'a', resume), /write mode/u);
  assert.match(await dispatch('lost COMPLETE', 'lost', { resume: { agentId: 'lost' } }), /no saved/u);
  assert.equal(await dispatch('investigate COMPLETE', 'b', { permissionMode: 'plan', resume: { agentId: 'b' } }), second);
  assert.ok((await backend()).argv.includes('--no-extensions'));
  assert.equal(calls(), 6);
});

test('native routing isolates other agents and refuses unsafe assignments without retry', async t => {
  const { api, cwd, dispatch, calls } = await nativeAgent(t);
  const project = { subagentType: 'reviewer', provider: { plugin: 'project' } };
  assert.equal(await dispatch('unrelated', 'other', project), 'Claude handled this');
  await mkdir(join(cwd, '.claude', 'agents'), { recursive: true });
  await writeFile(join(cwd, '.claude', 'agents', 'reviewer.md'), '---\nname: reviewer\n---\n\n<!-- pi-bridge role {"backend":"omp","role":"reviewer"} -->\n');
  assert.match(await dispatch('--role scout review', 'role', project), /role must match/u);
  assert.match(await dispatch('--write edit', 'a', { permissionMode: 'plan' }), /read-only/u);
  assert.equal(calls(), 0);
  api.agent.call = async () => ({ deny: 'permission denied' });
  assert.equal(await dispatch('do work'), 'pi-bridge: permission denied');
  api.process.hookEnv = async () => ({});
  assert.equal(await dispatch('fallback'), 'Claude handled this');
  const strict = await nativeAgent(t, 'direct');
  strict.api.process.hookEnv = async () => ({});
  assert.match(await strict.dispatch('unavailable'), /requires a plugin data directory/u);
});

test('a backgrounded native Bash call delivers its result once and stops on agent cancellation', async t => {
  const { api, controller, dispatch, backend, cwd, calls } = await nativeAgent(t, 'auto', true);
  const call = api.agent.call;
  let worker;
  api.agent.call = async (request, options) => {
    worker = call(request, options);
    return { result: { backgroundTaskId: 'bash-task' } };
  };
  api.process.spawn = async function* ({ argv }) {
    await waitNative(argv.at(-1), controller.signal);
    return { code: 0 };
  };
  assert.match(await dispatch('task COMPLETE'), /Review finished/u);
  await worker;
  const initialPid = (await backend()).pid;
  const pending = dispatch('hold open', 'b');
  await until(async () => (await backend()).pid !== initialPid);
  controller.abort();
  assert.match(await pending, /aborted|cancelled/iu);
  await worker;
  assert.equal(await readFile(join(cwd, 'native.json.aborted'), 'utf8'), 'aborted');
  assert.equal(calls(), 2);
});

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
