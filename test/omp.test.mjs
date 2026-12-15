import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { taskResult } from '../scripts/backends/omp/omp-extension.mjs';
import { runOperation } from '../scripts/pi-bridge-companion.mjs';
import { manageRoles } from '../scripts/roles.mjs';

const dispatch = { details: { results: [], async: { jobId: 'Scout-2' } } };

function managerFor(job) {
  const pending = new Set(['Scout', 'Scout-2']);
  return {
    pending,
    getJob: id => id === 'Scout-2' ? job : undefined,
    acknowledgeDeliveries(ids) { for (const id of ids) pending.delete(id); },
    consumeJobResults(ids) { this.acknowledgeDeliveries(ids); },
  };
}

test('a detached OMP role waits for its own job and resumes by agent id even after a job name collision', async () => {
  const deferred = Promise.withResolvers();
  const job = { agentId: 'Scout', promise: deferred.promise, status: 'running' };
  const asyncJobManager = managerFor(job);
  const registry = new Map([['Scout', { history: { outputPath: '/artifacts/Scout.md' } }]]);
  const pending = taskResult({ asyncJobManager }, dispatch, 'scout', registry);
  assert.deepEqual([...asyncJobManager.pending], ['Scout']);
  Object.assign(job, { status: 'completed', resultText: 'summary with a follow-up hint' });
  deferred.resolve();
  const result = await pending;
  assert.equal(result.id, 'Scout');
  assert.equal(result.outputPath, '/artifacts/Scout.md');
  assert.equal(result.truncated, true);
  job.structured = { data: { summary: 'final answer' } };
  const structured = await taskResult({ asyncJobManager }, dispatch, 'scout', registry);
  assert.deepEqual(structured.structuredOutput.data, { summary: 'final answer' });
  assert.equal(structured.truncated, false);
});

test('OMP inline results and failures never fall through to a successful spawn acknowledgement', async () => {
  const inline = { id: 'Inline', output: 'done' };
  assert.equal(await taskResult({}, { details: { results: [inline] } }, 'inline'), inline);
  await assert.rejects(taskResult({}, { content: [{ type: 'text', text: 'role disabled' }] }, 'scout'), /role disabled/);
  await assert.rejects(taskResult({}, dispatch, 'scout'), /Scout-2 is unavailable/);
  for (const status of ['failed', 'cancelled']) {
    const job = { agentId: 'Scout', promise: Promise.resolve(), status, errorText: 'no result' };
    await assert.rejects(taskResult({ asyncJobManager: managerFor(job) }, dispatch, 'scout'), new RegExp(`${status}: no result`));
  }
});

test('role list keeps the configured model fallback order', async () => {
  const list = async backend => ({ backend, roles: [{ name: 'scout', models: ['provider/b', 'provider/a'] }] });
  const output = await manageRoles({ operation: 'list', value: 'omp', list });
  assert.match(output, /omp:scout .*provider\/b → provider\/a/);
});

test('advisor progress survives the tool event limit and stays ordered until completion', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'pi-bridge-advisor-'));
  const original = process.env.PATH;
  t.after(async () => {
    process.env.PATH = original;
    await rm(cwd, { recursive: true, force: true });
  });
  await writeFile(join(cwd, 'omp'), `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('omp/19.6.1'); process.exit(0); }
const send = frame => console.log(JSON.stringify(frame));
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { type, id } = JSON.parse(line);
  send({ type: 'response', command: type, id, success: true, data: type === 'get_last_assistant_text' ? { text: 'done' } : {} });
  if (type === 'prompt') {
    for (let i = 0; i < 15; ++i) send({ type: 'tool_execution_start' });
    send({ type: 'advisor_catchup_start', advisors: ['audit', 'quality'] });
    send({ type: 'advisor_catchup_end' });
    send({ type: 'prompt_result', status: 'completed', id });
  }
});
`, { mode: 0o700 });
  process.env.PATH = `${cwd}:${original}`;
  const updates = [];
  await runOperation('task', ['--backend', 'omp', '--state-dir', cwd], {
    cwd, owner: '', prompt: 'check', onProgress: update => updates.push(update), signal: AbortSignal.timeout(5000),
  });
  assert.match(updates.at(-3).message, /audit, quality/);
  assert.match(updates.at(-2).message, /advisor wait ended/);
  assert.ok(updates.every(({ progress }, i) => !i || progress > updates[i - 1].progress));
});
