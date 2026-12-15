import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { registerActivity, watchActivity } from '../hooks/activity.mjs';
import { recordActivity } from '../scripts/activity.mjs';

function surface() {
  const hooks = new Map();
  const timers = new Set();
  const files = new Map();
  const activity = { live: new Map(), history: new Map() };
  registerActivity((_, { component, props }, handler) => hooks.set(props?.tool ?? component, handler), activity);
  const api = {
    clock: { every(ms, fn) { timers.add(fn); return { cancel: () => timers.delete(fn) }; } },
    fs: { read: async (path, { offset, length }) => files.get(path).subarray(offset, offset + length).toString() },
    ui: { invalidate() {} },
  };
  const start = (id, backend) => {
    files.set(id, Buffer.alloc(0));
    return watchActivity(api, activity, id, { target: { backend }, toolId: id, description: `Task ${id}` }, undefined, id);
  };
  const append = (id, data) => files.set(id, Buffer.concat([files.get(id), data]));
  const tick = () => Promise.all(Array.from(timers, fn => fn()));
  const draw = (site = 'AbovePrompt', id) => hooks.get(site)(api, { props: { tool_use_id: id } }, () => 'original');
  return { start, append, tick, draw, timers };
}

const delta = text => ({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: text } });

test('split UTF-8 updates stream before completion, exclude private content and reset on retry', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-activity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'turn.events');
  const { start, append, tick, draw, timers } = surface();
  const finish = start('a', 'pi');
  const emit = frame => recordActivity(file, frame);
  emit(delta('first'));
  emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'PRIVATE' } });
  emit(delta('文本'));
  const bytes = await readFile(file);
  const split = bytes.indexOf('文本') + 1;
  append('a', bytes.subarray(0, split));
  await tick();
  assert.match(JSON.stringify(draw()), /first/u);
  append('a', bytes.subarray(split));
  await tick();
  assert.match(JSON.stringify(draw()), /first文本/u);
  emit({ type: 'auto_retry_start' });
  emit(delta('corrected'));
  emit({ type: 'tool_execution_start', toolCallId: 'x', toolName: 'bash', args: { command: 'PRIVATE' } });
  emit({ type: 'tool_execution_end', toolCallId: 'x', isError: true, result: { content: 'PRIVATE' } });
  const all = await readFile(file);
  assert.doesNotMatch(all.toString(), /PRIVATE/u);
  append('a', all.subarray(bytes.length));
  await tick();
  const live = JSON.stringify(draw());
  assert.match(live, /corrected/u);
  assert.doesNotMatch(live, /first/u);
  assert.match(live, /1 failed/u);
  await finish(true);
  assert.equal(timers.size, 0);
  assert.equal(draw(), 'original');
  const history = JSON.stringify(await draw('Agent', 'a'));
  assert.match(history, /bash/u);
  assert.doesNotMatch(history, /corrected/u);
});

test('parallel agents correlate tools by call ID and detach their own cards on cancellation', async () => {
  const { start, append, tick, draw } = surface();
  const finishA = start('a', 'pi');
  const finishB = start('b', 'omp');
  function send(id, event) { append(id, Buffer.from(`${JSON.stringify(event)}\n`)); }
  send('a', { type: 'start', id: '1', tool: 'read', label: 'alpha.js' });
  send('b', { type: 'start', id: '1', tool: 'read', label: 'beta.js' });
  send('b', { type: 'start', id: '2', tool: 'grep' });
  send('b', { type: 'end', id: '2', error: true });
  await tick();
  assert.equal(draw().children.length, 2);
  await finishA(false);
  assert.doesNotMatch(JSON.stringify(draw()), /alpha/u);
  assert.match(JSON.stringify(await draw('Agent', 'a')), /stopped/u);
  send('b', { type: 'end', id: '1', error: false });
  await finishB(true);
  const history = await draw('Agent', 'b');
  assert.match(JSON.stringify(history), /failed.*grep.*done.*beta\.js/u);
  assert.equal(await draw('Agent', 'other'), 'original');
});
