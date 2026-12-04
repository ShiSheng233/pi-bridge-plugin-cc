import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';

import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createMcpServer } from '../scripts/mcp-server.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const OWNER = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const SESSION = '11111111-2222-4333-8444-555555555555';
const CLI_JOB = '99999999-9999-4999-8999-999999999999';

async function harness(t, options = {}) {
  const root = options.root ?? await mkdtemp(join(tmpdir(), 'pi-bridge-mcp-'));
  const frames = [];
  const server = createMcpServer({ write: frame => frames.push(frame), jobs: {}, root, ...options });
  t.after(async () => {
    await server.close().catch(() => {});
    if (!options.root) await rm(root, { recursive: true, force: true });
  });
  return { server, frames, root };
}

async function initialize(server, { elicitation = false } = {}) {
  await server.receive({
    jsonrpc: '2.0',
    id: 'init',
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: elicitation ? { elicitation: {} } : {},
      clientInfo: { name: 'pi-bridge-test', version: '1' },
    },
  });
  await server.receive({ jsonrpc: '2.0', method: 'notifications/initialized' });
}

function response(frames, id) {
  return frames.find(frame => frame.id === id && (frame.result !== undefined || frame.error !== undefined));
}

function callTool(server, id, name, args, meta) {
  return server.receive({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) },
  });
}

function tick(ms = 15) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeout = 2000) {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeout) throw new Error('Timed out waiting for the expected frame.');
    await tick(5);
  }
}

function deferred() {
  let resolvePromise;
  let rejectPromise;
  const promise = new Promise((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  return { promise, resolve: resolvePromise, reject: rejectPromise };
}

async function pollResource(server, frames, uri, expected, timeout = 2000) {
  const startedAt = Date.now();
  for (let sequence = 0; Date.now() - startedAt < timeout; sequence++) {
    const id = `poll-${sequence}`;
    await server.receive({ jsonrpc: '2.0', id, method: 'resources/read', params: { uri } });
    const text = response(frames, id)?.result?.contents?.[0]?.text ?? '';
    if (text.includes(expected)) return text;
    await tick(10);
  }
  throw new Error(`Resource ${uri} never contained ${JSON.stringify(expected)}.`);
}

function succeedingRun(result = { backend: 'pi', role: null, sessionId: SESSION, text: 'done' }) {
  return async () => JSON.stringify(result);
}

test('initialize negotiates a supported protocol version and advertises tools, resources and elicitation', async t => {
  const { server, frames } = await harness(t);
  await server.receive({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: { elicitation: {} } },
  });
  const { result } = response(frames, 1);
  assert.equal(result.protocolVersion, '2025-06-18');
  assert.equal(result.serverInfo.name, 'pi-bridge');
  const manifest = JSON.parse(await readFile(join(ROOT, '.claude-plugin', 'plugin.json'), 'utf8'));
  assert.equal(result.serverInfo.version, manifest.version);
  assert.deepEqual(result.capabilities.elicitation, {});
  assert.equal(result.capabilities.resources.listChanged, true);
  assert.equal(result.capabilities.tools.listChanged, false);

  await server.receive({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } });
  assert.equal(response(frames, 2).result.protocolVersion, '2025-06-18');
});

test('tools/list describes the five bridge operations with schemas and annotations', async t => {
  const { server, frames } = await harness(t);
  await initialize(server);
  await server.receive({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  const { tools } = response(frames, 2).result;
  assert.deepEqual(tools.map(tool => tool.name).sort(), [
    'pi_bridge_models', 'pi_bridge_resume', 'pi_bridge_review', 'pi_bridge_sessions', 'pi_bridge_task',
  ]);
  for (const tool of tools) {
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.equal(tool.inputSchema.properties.sessionId.type, 'string');
    assert.equal(typeof tool.annotations.readOnlyHint, 'boolean');
    assert.equal(typeof tool.annotations.openWorldHint, 'boolean');
  }
  const task = tools.find(tool => tool.name === 'pi_bridge_task');
  assert.deepEqual(task.inputSchema.required, ['prompt']);
  assert.deepEqual(task.inputSchema.properties.backend.enum, ['pi', 'omp']);
  assert.equal(task.inputSchema.properties.background.type, 'boolean');
  assert.equal(task.inputSchema.properties.withTranscript.type, 'boolean');
  assert.equal(task.annotations.readOnlyHint, false);
  assert.equal(tools.find(tool => tool.name === 'pi_bridge_review').annotations.readOnlyHint, true);
  assert.equal(tools.find(tool => tool.name === 'pi_bridge_sessions').annotations.readOnlyHint, true);
});

test('requests before the initialized notification fail with the MCP not-initialized code', async t => {
  const { server, frames } = await harness(t);
  await server.receive({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} });
  assert.equal(response(frames, 3).error.code, -32002);
});

test('task delegates through runOperation with owner, read-only defaults and structured results', async t => {
  const calls = [];
  const runOperation = async (operation, args, options) => {
    calls.push({ operation, args, options });
    return JSON.stringify({ backend: 'pi', role: null, sessionId: SESSION, text: 'fixed the bug' });
  };
  const { server, frames, root } = await harness(t, { runOperation });
  await initialize(server);
  await callTool(server, 10, 'pi_bridge_task', { prompt: 'Fix the bug', backend: 'pi', background: false, sessionId: OWNER, cwd: root });

  const { result } = response(frames, 10);
  assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent.sessionId, SESSION);
  assert.equal(result.structuredContent.backend, 'pi');
  assert.match(result.content[0].text, /fixed the bug/u);
  assert.match(result.content[0].text, new RegExp(`pi-bridge session: ${SESSION}`, 'u'));

  const [{ operation, args, options }] = calls;
  assert.equal(operation, 'task');
  assert.deepEqual(args, ['--json', '--backend', 'pi']);
  assert.equal(options.prompt, 'Fix the bug');
  assert.equal(options.owner, OWNER);
  assert.equal(options.cwd, await realpath(root));
  assert.equal(options.readOnly, true);
  assert.ok(options.signal instanceof AbortSignal);
  assert.equal(typeof options.onProgress, 'function');
  assert.equal(typeof options.onJobStarted, 'function');

  await callTool(server, 11, 'pi_bridge_task', { prompt: 'Fix it again', backend: 'pi', background: false }, { sessionId: OWNER });
  assert.equal(calls[1].options.owner, OWNER);
});

test('write access needs the explicit flag and plan mode forces read-only even then', async t => {
  const calls = [];
  const runOperation = async (operation, args, options) => {
    calls.push({ operation, args, options });
    return JSON.stringify({ backend: 'pi', role: null, sessionId: SESSION, text: 'done' });
  };
  const writable = await harness(t, { runOperation, jobs: { ownerContext: async () => ({ readOnly: false }) } });
  await initialize(writable.server);
  await callTool(writable.server, 20, 'pi_bridge_task', { prompt: 'Apply the fix', backend: 'pi', write: true, background: false, sessionId: OWNER });
  assert.equal(calls[0].options.readOnly, false);
  assert.ok(calls[0].args.includes('--write'));

  const planned = await harness(t, { runOperation, jobs: { ownerContext: async () => ({ readOnly: true }) } });
  await initialize(planned.server);
  await callTool(planned.server, 21, 'pi_bridge_task', { prompt: 'Apply the fix', backend: 'pi', write: true, background: false, sessionId: OWNER });
  const { result } = response(planned.frames, 21);
  assert.equal(calls[1].options.readOnly, true);
  assert.equal(calls[1].args.includes('--write'), false);
  assert.match(result.content[0].text, /plan mode keeps this delegation read-only/u);
});

test('tool failures and invalid arguments produce model-visible errors', async t => {
  const failing = await harness(t, {
    runOperation: async () => { throw new Error('pi is not on PATH. Run /pi-bridge:setup for availability.'); },
  });
  await initialize(failing.server);
  await callTool(failing.server, 30, 'pi_bridge_task', { prompt: 'Do work', backend: 'pi', background: false });
  const { result } = response(failing.frames, 30);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /pi is not on PATH/u);
  assert.equal(result.structuredContent, undefined);

  const { server, frames } = await harness(t);
  await initialize(server);
  await callTool(server, 31, 'pi_bridge_missing', {});
  assert.equal(response(frames, 31).error.code, -32602);
  await callTool(server, 32, 'pi_bridge_task', { backend: 'pi' });
  assert.equal(response(frames, 32).error.code, -32602);
  await callTool(server, 33, 'pi_bridge_task', { prompt: 'Do work', backend: 'claude' });
  assert.equal(response(frames, 33).error.code, -32602);
  await callTool(server, 34, 'pi_bridge_task', { prompt: 'Do work', unknown: true });
  assert.equal(response(frames, 34).error.code, -32602);
  await callTool(server, 35, 'pi_bridge_sessions', { cwd: '/definitely/not/a/pi-bridge/workspace' });
  assert.equal(response(frames, 35).result.isError, true);
  assert.match(response(frames, 35).result.content[0].text, /working directory does not exist/u);
});

test('a cancelled request aborts the delegated backend run', async t => {
  let aborted = false;
  const runOperation = (operation, args, options) => new Promise((resolve, reject) => {
    options.signal.addEventListener('abort', () => {
      aborted = true;
      reject(options.signal.reason ?? new Error('aborted'));
    }, { once: true });
  });
  const { server, frames } = await harness(t, { runOperation });
  await initialize(server);
  const running = callTool(server, 40, 'pi_bridge_task', { prompt: 'Cancel me', backend: 'pi', background: false });
  await tick(30);
  await server.receive({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 40 } });
  await running;
  const { result } = response(frames, 40);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /cancelled/u);
  assert.equal(aborted, true);
});

test('progress forwards with the progress token and job resources survive a restart', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pi-bridge-mcp-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runOperation = async (operation, args, options) => {
    options.onJobStarted(CLI_JOB);
    options.onProgress({ progress: 1, total: 4, message: 'Checking pi availability' });
    options.onProgress({ progress: 2, total: 4, message: 'Running pi' });
    return JSON.stringify({ backend: 'pi', role: null, sessionId: SESSION, text: 'all done' });
  };
  const { server, frames } = await harness(t, { runOperation, root });
  await initialize(server);
  await callTool(server, 50, 'pi_bridge_task', { prompt: 'Do it', backend: 'pi', background: false }, { progressToken: 'tok-1' });

  const progress = frames.filter(frame => frame.method === 'notifications/progress');
  assert.equal(progress.length, 2);
  assert.deepEqual(progress[0].params, { progressToken: 'tok-1', progress: 1, total: 4, message: 'Checking pi availability' });
  assert.equal(progress[1].params.progress, 2);

  await server.receive({ jsonrpc: '2.0', id: 51, method: 'resources/list', params: {} });
  const resources = response(frames, 51).result.resources;
  const resultResource = resources.find(resource => resource.uri.endsWith('/result'));
  const logResource = resources.find(resource => resource.uri.endsWith('/log'));
  assert.ok(resultResource);
  assert.match(resultResource.description, new RegExp(`job ${CLI_JOB}`, 'u'));

  await server.receive({ jsonrpc: '2.0', id: 52, method: 'resources/read', params: { uri: resultResource.uri } });
  assert.match(response(frames, 52).result.contents[0].text, /all done/u);
  await server.receive({ jsonrpc: '2.0', id: 53, method: 'resources/read', params: { uri: logResource.uri } });
  const log = response(frames, 53).result.contents[0].text;
  assert.match(log, /Checking pi availability/u);
  assert.match(log, /completed/u);

  const restartFrames = [];
  const restarted = createMcpServer({ write: frame => restartFrames.push(frame), jobs: {}, root });
  t.after(() => restarted.close().catch(() => {}));
  await initialize(restarted);
  await restarted.receive({ jsonrpc: '2.0', id: 54, method: 'resources/list', params: {} });
  assert.ok(response(restartFrames, 54).result.resources.some(resource => resource.uri === resultResource.uri));

  await server.receive({ jsonrpc: '2.0', id: 55, method: 'resources/read', params: { uri: 'pi-bridge://jobs/nope/result' } });
  assert.equal(response(frames, 55).error.code, -32602);
});

test('elicitation fills missing task choices only when the client advertises support', async t => {
  const calls = [];
  const runOperation = async (operation, args, options) => {
    calls.push({ operation, args, options });
    return JSON.stringify({ backend: 'omp', role: null, sessionId: SESSION, text: 'ok' });
  };
  const { server, frames } = await harness(t, { runOperation });
  await initialize(server, { elicitation: true });
  const running = callTool(server, 60, 'pi_bridge_task', { prompt: 'Do it' });
  await waitFor(() => frames.some(frame => frame.method === 'elicitation/create'));
  const ask = frames.find(frame => frame.method === 'elicitation/create');
  assert.deepEqual(ask.params.requestedSchema.properties.backend.enum, ['pi', 'omp']);
  assert.equal(ask.params.requestedSchema.properties.write.type, 'boolean');
  assert.equal(ask.params.requestedSchema.properties.background.type, 'boolean');
  await server.receive({
    jsonrpc: '2.0',
    id: ask.id,
    result: { action: 'accept', content: { backend: 'omp', write: true, background: false } },
  });
  await running;
  assert.deepEqual(calls[0].args, ['--json', '--backend', 'omp', '--write']);
  assert.equal(calls[0].options.readOnly, false);

  const quiet = await harness(t, { runOperation });
  await initialize(quiet.server, { elicitation: false });
  await callTool(quiet.server, 61, 'pi_bridge_task', { prompt: 'Do it', sessionId: OWNER });
  assert.equal(quiet.frames.some(frame => frame.method === 'elicitation/create'), false);
  assert.deepEqual(calls[1].args, ['--json']);
  assert.equal(calls[1].options.readOnly, true);
});

test('configured task and review defaults yield to explicit selectors and execution mode', async t => {
  const calls = [];
  const { server, frames } = await harness(t, {
    defaultBackend: 'omp', reviewExecution: 'background',
    runOperation: async (operation, args, options) => {
      calls.push({ operation, args });
      options.onJobStarted(CLI_JOB);
      return JSON.stringify({ sessionId: SESSION, text: 'done' });
    },
  });
  await initialize(server, { elicitation: true });

  await callTool(server, 62, 'pi_bridge_task', { prompt: 'Inspect', write: false, background: false });
  await callTool(server, 63, 'pi_bridge_task', { prompt: 'Inspect explicitly', backend: 'pi', write: false, background: false });
  await callTool(server, 64, 'pi_bridge_review', { sessionId: OWNER });
  await callTool(server, 65, 'pi_bridge_review', { role: 'pi:reviewer', background: false, sessionId: OWNER });
  await callTool(server, 66, 'pi_bridge_resume', { prompt: 'Follow up', resume: SESSION });

  assert.deepEqual(calls, [
    { operation: 'task', args: ['--json', '--backend', 'omp'] },
    { operation: 'task', args: ['--json', '--backend', 'pi'] },
    { operation: 'review', args: ['--json', '--backend', 'omp'] },
    { operation: 'review', args: ['--json', '--role', 'pi:reviewer'] },
    { operation: 'resume', args: ['--json', SESSION] },
  ]);
  assert.equal(response(frames, 64).result.structuredContent.jobId, CLI_JOB);
  assert.equal(response(frames, 65).result.structuredContent.sessionId, SESSION);
});

test('background tasks return the registered job and resource links while the run continues', async t => {
  const gate = deferred();
  let outbound;
  const runOperation = (operation, args, options) => {
    outbound = options;
    options.onJobStarted(CLI_JOB);
    return new Promise((resolve, reject) => {
      gate.promise.then(() => resolve(JSON.stringify({ backend: 'omp', role: null, sessionId: SESSION, text: 'background done' })));
      options.signal.addEventListener('abort', () => reject(options.signal.reason ?? new Error('aborted')), { once: true });
    });
  };
  const { server, frames } = await harness(t, { runOperation });
  await initialize(server);
  await callTool(server, 70, 'pi_bridge_task', { prompt: 'Background it', backend: 'omp', background: true, sessionId: OWNER });
  const { result } = response(frames, 70);
  const structured = result.structuredContent;
  assert.equal(structured.background, true);
  assert.equal(structured.jobId, CLI_JOB);
  assert.match(structured.resourceUris.result, /^pi-bridge:\/\/jobs\/[0-9a-z-]+\/result$/u);
  assert.match(result.content[0].text, new RegExp(`job: ${CLI_JOB}`, 'u'));
  assert.equal(outbound.signal.aborted, false);

  await server.receive({ jsonrpc: '2.0', id: 71, method: 'resources/read', params: { uri: structured.resourceUris.log } });
  assert.match(response(frames, 71).result.contents[0].text, /started/u);

  gate.resolve();
  const text = await pollResource(server, frames, structured.resourceUris.result, 'background done');
  assert.match(text, new RegExp(`pi-bridge session: ${SESSION}`, 'u'));
  assert.equal(outbound.signal.aborted, false);
});

test('background mode refuses to start without an owner to register the job', async t => {
  const { server, frames } = await harness(t, { runOperation: succeedingRun() });
  await initialize(server);
  await callTool(server, 72, 'pi_bridge_task', { prompt: 'Background it', backend: 'pi', background: true });
  const { result } = response(frames, 72);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Claude Code session/u);
});

test('sessions lists through the shared state helpers and models/review forward their flags', async t => {
  const listed = [];
  const listSessions = async options => {
    listed.push(options);
    return [{ id: SESSION, cwd: '/work', backend: 'omp', role: 'reviewer', readOnly: true, updatedAt: '2026-12-03T00:00:00.000Z', title: 'Review the fix' }];
  };
  const calls = [];
  const runOperation = async (operation, args, options) => {
    calls.push({ operation, args, options });
    if (operation === 'models') {
      return JSON.stringify({ catalogs: [{ backend: 'omp', count: 1, models: [{ id: 'provider/model', thinking: ['high'] }] }] });
    }
    return JSON.stringify({ backend: 'omp', role: 'reviewer', sessionId: SESSION, text: 'one finding' });
  };
  const { server, frames, root } = await harness(t, { listSessions, runOperation });
  await initialize(server);

  await callTool(server, 80, 'pi_bridge_sessions', { query: 'review', limit: 5, cwd: root });
  const sessions = response(frames, 80).result.structuredContent.sessions;
  assert.equal(sessions.length, 1);
  assert.equal(listed[0].root, root);
  assert.equal(listed[0].cwd, await realpath(root));
  assert.equal(listed[0].query, 'review');
  assert.equal(listed[0].limit, 5);
  assert.match(response(frames, 80).result.content[0].text, new RegExp(SESSION, 'u'));

  await callTool(server, 81, 'pi_bridge_models', { query: 'sonnet', backend: 'omp', limit: 10 });
  assert.deepEqual(calls[0].args, ['--json', 'omp', '--limit', '10', 'sonnet']);
  assert.equal(calls[0].operation, 'models');
  assert.match(response(frames, 81).result.content[0].text, /provider\/model \[high\]/u);

  await callTool(server, 82, 'pi_bridge_review', { focus: 'Check recovery paths', backend: 'omp', role: 'omp:reviewer', base: 'main', adversarial: true, background: false });
  assert.equal(calls[1].operation, 'review');
  assert.deepEqual(calls[1].args, ['--json', '--backend', 'omp', '--role', 'omp:reviewer', '--base', 'main', '--adversarial']);
  assert.equal(calls[1].options.prompt, 'Check recovery paths');
  assert.equal(calls[1].options.readOnly, true);
});

test('success records the returned session id in the shared owner state', async t => {
  const updates = [];
  const { server, frames, root } = await harness(t, {
    runOperation: succeedingRun(),
    jobs: { ownerContext: async () => ({ readOnly: false }), updateOwner: async update => { updates.push(update); } },
  });
  await initialize(server);
  await callTool(server, 90, 'pi_bridge_task', { prompt: 'Do it', backend: 'pi', background: false, sessionId: OWNER });
  assert.equal(updates.length, 1);
  assert.deepEqual(updates[0], { root, owner: OWNER, sessionIds: [SESSION] });
  assert.equal(response(frames, 90).result.structuredContent.sessionId, SESSION);
});

test('framing tolerates CRLF, blank lines and unknown notifications while reporting parse errors', async t => {
  const { server, frames } = await harness(t);
  await server.handle('{"jsonrpc":"2.0","id":1,"method":"ping","params":{}}\r\n\nnot-json\n{"jsonrpc":"2.0","method":"notifications/unknown","params":{}}\n');
  assert.deepEqual(response(frames, 1).result, {});
  const parseError = frames.find(frame => frame.error?.code === -32700);
  assert.ok(parseError);
  assert.equal(parseError.id, null);
  assert.equal(frames.filter(frame => frame.method === 'notifications/unknown').length, 0);
});

test('the stdio entry point completes a real handshake and lists tools', async t => {
  const child = spawn(process.execPath, [join(ROOT, 'scripts/mcp-server.mjs')], {
    cwd: ROOT,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => child.kill());
  const frames = [];
  let buffer = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line.trim()) frames.push(JSON.parse(line));
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr += chunk; });

  child.stdin.write(`${JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
  })}\n`);
  await waitFor(() => frames.some(frame => frame.id === 1));
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
  await waitFor(() => frames.some(frame => frame.id === 2));
  const { tools } = frames.find(frame => frame.id === 2).result;
  assert.equal(tools.length, 5);
  assert.equal(stderr, '');
  child.stdin.end();
  await new Promise(resolve => child.once('exit', resolve));
});
