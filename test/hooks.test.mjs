import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { markReviewComplete, reviewFingerprint } from '../scripts/claude-hooks.mjs';
import { listJobs, ownerContext, updateOwner, withJob } from '../scripts/jobs.mjs';
import { processIdentity } from '../scripts/process.mjs';

const exec = promisify(execFile);
const script = new URL('../scripts/claude-hooks.mjs', import.meta.url).pathname;
const owner = '11111111-1111-4111-8111-111111111111';

async function temp(t, prefix = 'pi-bridge-hooks-') {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function repo(t) {
  const directory = await temp(t);
  await exec('git', ['init', '-q'], { cwd: directory });
  await writeFile(join(directory, 'a.js'), 'export const one = 1;\n');
  await exec('git', ['add', '.'], { cwd: directory });
  return directory;
}

function runHook(event, input, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, event], {
      env: { ...process.env, PI_BRIDGE_STATE_DIR: '', PI_BRIDGE_CC_SESSION_ID: '', ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify(input));
  });
}

async function seedSession(root, { id, cwd, updatedAt, title }) {
  const directory = join(root, 'sessions', id);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'session.json'), JSON.stringify({ backend: 'omp', cwd, readOnly: true, updatedAt, title, token: {} }));
}

test('SessionStart exports the session ID and injects availability plus five recent sessions', async t => {
  const root = await temp(t);
  const workspace = await temp(t);
  const envFile = join(root, 'env.sh');
  for (let index = 1; index <= 6; index += 1) {
    await seedSession(root, {
      id: `22222222-2222-4222-8222-00000000000${index}`,
      cwd: await realpath(workspace),
      updatedAt: new Date(2026, 0, index).toISOString(),
      title: `task ${index}`,
    });
  }
  const { code, stdout, stderr } = await runHook('SessionStart', {
    session_id: owner,
    transcript_path: '/tmp/transcript.jsonl',
    cwd: workspace,
    source: 'startup',
    hook_event_name: 'SessionStart',
  }, { CLAUDE_PLUGIN_DATA: root, CLAUDE_ENV_FILE: envFile });
  assert.equal(code, 0, stderr);
  const output = JSON.parse(stdout);
  const context = output.hookSpecificOutput.additionalContext;
  assert.match(context, /pi-bridge backends on PATH/u);
  assert.match(context, /task 6/u);
  assert.match(context, /task 2/u);
  assert.doesNotMatch(context, /task 1/u);
  const env = await readFile(envFile, 'utf8');
  assert.match(env, /export PI_BRIDGE_CC_SESSION_ID='11111111-1111-4111-8111-111111111111'/u);
  assert.match(env, /export PI_BRIDGE_CC_TRANSCRIPT_PATH='\/tmp\/transcript\.jsonl'/u);
  const record = await ownerContext({ root, owner });
  assert.equal(record.transcriptPath, '/tmp/transcript.jsonl');
  assert.equal(record.ended, false);
});

test('SessionStart after compaction reinjects attached bridge session IDs', async t => {
  const root = await temp(t);
  const workspace = await temp(t);
  const attached = '33333333-3333-4333-8333-333333333333';
  await updateOwner({ root, owner, sessionIds: [attached] });
  const { stdout } = await runHook('SessionStart', {
    session_id: owner, cwd: workspace, source: 'compact', hook_event_name: 'SessionStart',
  }, { CLAUDE_PLUGIN_DATA: root });
  const context = JSON.parse(stdout).hookSpecificOutput.additionalContext;
  assert.match(context, /just compacted/u);
  assert.match(context, new RegExp(attached, 'u'));
});

test('automatic review hooks are absent unless explicitly enabled', async () => {
  const { register } = await import('../hooks/quick-commands.mjs');
  for (const options of [undefined, { auto_review: false }]) {
    const events = [];
    register(event => events.push(event), options);
    assert.deepEqual(events.filter(event => event.startsWith('classic.')), []);
  }
});

test('Stop blocks once for unreviewed turn changes, then accepts a successful review', async t => {
  const root = await temp(t);
  const workspace = await repo(t);
  const { register } = await import('../hooks/quick-commands.mjs');
  const hooks = new Map();
  register((event, handler) => {
    if (event.startsWith('classic.')) hooks.set(event, handler);
  }, { auto_review: true });
  const api = {
    plugin: { root: new URL('../', import.meta.url).pathname },
    process: {
      hookEnv: async () => ({ ...process.env, CLAUDE_PLUGIN_DATA: root, PI_BRIDGE_STATE_DIR: '' }),
      run: (argv, { cwd, env, stdin, timeoutMs }) => new Promise((resolve, reject) => {
        const child = execFile(argv[0], argv.slice(1), { cwd, env, timeout: timeoutMs }, (error, stdout, stderr) => {
          if (error) reject(error);
          else resolve({ exitCode: 0, stdout, stderr });
        });
        child.stdin.end(stdin);
      }),
    },
  };
  const invoke = (event, input) => hooks.get(`classic.${event}`)(api, { ...input, hook_event_name: event }, async () => ({}));
  const prompt = { session_id: owner, cwd: workspace, prompt_id: 'prompt-1', permission_mode: 'default' };
  await invoke('UserPromptSubmit', { ...prompt, prompt: 'edit' });
  await writeFile(join(workspace, 'a.js'), 'two\n');
  const blocked = await invoke('Stop', prompt);
  assert.match(blocked.block, /\/pi-bridge:review --adversarial/u);
  assert.deepEqual(await invoke('Stop', { ...prompt, stop_hook_active: true }), {});
  assert.equal(await markReviewComplete({ root, owner, cwd: workspace }), true);
  assert.deepEqual(await invoke('Stop', prompt), {});
});

test('review credit is limited to the snapshotted default scope', async t => {
  const root = await temp(t);
  const workspace = await repo(t);
  const snapshot = await reviewFingerprint({ cwd: workspace });
  await writeFile(join(workspace, 'a.js'), 'changed\n');
  assert.equal(await markReviewComplete({ root, owner, cwd: workspace, reviewedFingerprint: snapshot }), false);
  assert.equal(await markReviewComplete({ root, owner, cwd: workspace, base: 'main' }), false);
  const current = await reviewFingerprint({ cwd: workspace });
  assert.equal(await markReviewComplete({ root, owner, cwd: workspace, reviewedFingerprint: current }), true);
});

test('Stop exempts docs-only turns and matches the current prompt ID', async t => {
  const root = await temp(t);
  const workspace = await repo(t);
  const env = { CLAUDE_PLUGIN_DATA: root };
  const prompt = { session_id: owner, cwd: workspace, prompt_id: 'prompt-docs', permission_mode: 'default' };
  await runHook('UserPromptSubmit', { ...prompt, prompt: 'write docs', hook_event_name: 'UserPromptSubmit' }, env);
  await writeFile(join(workspace, 'README.md'), '# docs\n');
  const stop = await runHook('Stop', { ...prompt, hook_event_name: 'Stop' }, env);
  assert.equal(stop.stdout, '');
  assert.equal((await runHook('Stop', { ...prompt, prompt_id: 'other', hook_event_name: 'Stop' }, env)).stdout, '');
});

test('PreToolUse denies write delegation in plan mode only', async t => {
  const root = await temp(t);
  const workspace = await temp(t);
  const env = { CLAUDE_PLUGIN_DATA: root };
  const session = owner;
  const command = 'node "${CLAUDE_PLUGIN_ROOT}/scripts/pi-bridge-companion.mjs" task --backend omp --write < task.txt';
  const denied = await runHook('PreToolUse', {
    session_id: session, cwd: workspace, permission_mode: 'plan', tool_name: 'Bash', tool_input: { command }, hook_event_name: 'PreToolUse',
  }, env);
  assert.equal(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecision, 'deny');
  assert.equal((await ownerContext({ root, owner })).readOnly, true);
  const readOnly = await runHook('PreToolUse', {
    session_id: session, cwd: workspace, permission_mode: 'plan', tool_name: 'Bash',
    tool_input: { command: command.replace(' --write', '') }, hook_event_name: 'PreToolUse',
  }, env);
  assert.equal(readOnly.stdout, '');
  const outsidePlan = await runHook('PreToolUse', {
    session_id: session, cwd: workspace, permission_mode: 'default', tool_name: 'Bash', tool_input: { command }, hook_event_name: 'PreToolUse',
  }, env);
  assert.equal(outsidePlan.stdout, '');
  assert.equal((await ownerContext({ root, owner })).readOnly, false);
  const review = await runHook('PreToolUse', {
    session_id: session, cwd: workspace, permission_mode: 'plan', tool_name: 'Bash',
    tool_input: { command: command.replace('task --backend omp --write', 'review --adversarial --write') }, hook_event_name: 'PreToolUse',
  }, env);
  assert.equal(review.stdout, '');
  const agent = await runHook('PreToolUse', {
    session_id: session, cwd: workspace, permission_mode: 'plan', tool_name: 'Agent',
    tool_input: { subagent_type: 'pi-bridge:pi', prompt: 'implement the fix with --write' }, hook_event_name: 'PreToolUse',
  }, env);
  assert.equal(JSON.parse(agent.stdout).hookSpecificOutput.permissionDecision, 'deny');
  await mkdir(join(workspace, '.claude', 'agents'), { recursive: true });
  await writeFile(join(workspace, '.claude', 'agents', 'omp-reviewer.md'), '---\nname: omp-reviewer\n---\n\n<!-- pi-bridge role reviewer -->\n');
  const wrapper = await runHook('PreToolUse', {
    session_id: session, cwd: workspace, permission_mode: 'plan', tool_name: 'Agent',
    tool_input: { subagent_type: 'omp-reviewer', prompt: 'implement --write' }, hook_event_name: 'PreToolUse',
  }, env);
  assert.equal(JSON.parse(wrapper.stdout).hookSpecificOutput.permissionDecision, 'deny');
});

test('Stop skips while a pi-bridge review job runs in the repository', async t => {
  const root = await temp(t);
  const workspace = await repo(t);
  const env = { CLAUDE_PLUGIN_DATA: root };
  const prompt = { session_id: owner, cwd: workspace, prompt_id: 'prompt-job', permission_mode: 'default' };
  await runHook('UserPromptSubmit', { ...prompt, prompt: 'edit', hook_event_name: 'UserPromptSubmit' }, env);
  await writeFile(join(workspace, 'a.js'), 'export const two = 2;\n');
  const jobs = join(root, 'claude', createHash('sha256').update(owner).digest('hex'), 'jobs', '77777777-7777-4777-8777-777777777777');
  await mkdir(jobs, { recursive: true });
  await writeFile(join(jobs, 'job.json'), JSON.stringify({
    id: '77777777-7777-4777-8777-777777777777',
    operation: 'review',
    cwd: workspace,
    pid: process.pid,
    identity: await processIdentity(process.pid),
    status: 'running',
    startedAt: new Date().toISOString(),
  }));
  assert.equal((await runHook('Stop', { ...prompt, hook_event_name: 'Stop' }, env)).stdout, '');
});

test('PreToolUse rewrites bridge MCP session IDs and enforces plan read-only', async t => {
  const root = await temp(t);
  const workspace = await temp(t);
  const env = { CLAUDE_PLUGIN_DATA: root };
  const base = { session_id: owner, cwd: workspace, tool_name: 'mcp__pi-bridge__pi_bridge_task', hook_event_name: 'PreToolUse' };
  const rewrites = await runHook('PreToolUse', {
    ...base, permission_mode: 'default', tool_input: { prompt: 'inspect', sessionId: 'spoofed' },
  }, env);
  const rewritten = JSON.parse(rewrites.stdout).hookSpecificOutput.updatedInput;
  assert.equal(rewritten.sessionId, owner);
  assert.equal(rewritten.cwd, workspace);
  assert.equal((await ownerContext({ root, owner })).readOnly, false);
  const writeDenied = await runHook('PreToolUse', {
    ...base, permission_mode: 'plan', tool_input: { prompt: 'edit', write: true },
  }, env);
  assert.equal(JSON.parse(writeDenied.stdout).hookSpecificOutput.permissionDecision, 'deny');
  assert.equal((await ownerContext({ root, owner })).readOnly, true);
  const resume = await runHook('PreToolUse', {
    ...base, permission_mode: 'plan', tool_name: 'mcp__pi-bridge__pi_bridge_resume', tool_input: { prompt: 'continue' },
  }, env);
  assert.equal(JSON.parse(resume.stdout).hookSpecificOutput.updatedInput.sessionId, owner);
});

test('SubagentStop persists only validated bridge session IDs', async t => {
  const root = await temp(t);
  const workspace = await temp(t);
  const persisted = '44444444-4444-4444-8444-444444444444';
  const missing = '99999999-9999-4999-8999-999999999999';
  await mkdir(join(root, 'sessions', persisted), { recursive: true });
  await writeFile(join(root, 'sessions', persisted, 'session.json'), JSON.stringify({ backend: 'omp', cwd: workspace, readOnly: true, token: {} }));
  await runHook('SubagentStop', {
    session_id: owner,
    cwd: workspace,
    agent_id: 'agent-1',
    agent_type: 'pi-bridge:pi',
    last_assistant_message: `done\n\npi-bridge session: ${persisted}\npi-bridge session: ${missing}\npi-bridge session: not-a-session`,
    hook_event_name: 'SubagentStop',
  }, { CLAUDE_PLUGIN_DATA: root });
  const record = await ownerContext({ root, owner });
  assert.deepEqual(record.sessionIds, [persisted]);
});

test('PreCompact prints session IDs as compaction instructions', async t => {
  const root = await temp(t);
  const workspace = await temp(t);
  const attached = '55555555-5555-4555-8555-555555555555';
  await updateOwner({ root, owner, sessionIds: [attached] });
  const { stdout } = await runHook('PreCompact', {
    session_id: owner, cwd: workspace, trigger: 'auto', hook_event_name: 'PreCompact',
  }, { CLAUDE_PLUGIN_DATA: root });
  assert.match(stdout, /Preserve the following pi-bridge state/u);
  assert.match(stdout, new RegExp(attached, 'u'));
  assert.match(stdout, /pi-bridge session: <id>/u);
});

test('Interrupt cancels only the main conversation’s foreground turn and keeps the owner open', async t => {
  const root = await temp(t);
  const env = { CLAUDE_PLUGIN_DATA: root, PI_BRIDGE_CC_SESSION_ID: owner };
  const input = {
    hook_event_name: 'Interrupt', session_id: owner, cwd: root, permission_mode: 'default',
    transcript_path: join(root, 'transcript.jsonl'), source: 'user', reason: 'stop', via: 'terminal',
  };
  await updateOwner({ root, owner, readOnly: true, transcriptPath: input.transcript_path });
  const before = await ownerContext({ root, owner });
  const options = { root, owner, operation: 'review', cwd: root, signal: new AbortController().signal };
  await assert.rejects(withJob(options, async ({ signal }) => {
    for (const scope of [{ agent_id: 'agent-1' }, { session_id: 'another-owner' }, { session_id: undefined }]) {
      await runHook('Interrupt', { ...input, ...scope }, env);
      assert.equal((await listJobs({ root, owner }))[0].status, 'running');
    }
    const result = await runHook('Interrupt', { ...input, agent_type: 'reviewer' }, env);
    assert.deepEqual(result, { code: 0, stdout: '', stderr: '' });
    await delay(2000, undefined, { signal });
  }), { name: 'AbortError' });
  assert.equal((await listJobs({ root, owner }))[0].status, 'cancelled');
  assert.deepEqual(await ownerContext({ root, owner }), before);
});

test('SessionEnd ends the owner and removes hook state', async t => {
  const root = await temp(t);
  const workspace = await temp(t);
  await updateOwner({ root, owner, sessionIds: ['66666666-6666-4666-8666-666666666666'] });
  await mkdir(join(root, 'hooks', owner), { recursive: true });
  await writeFile(join(root, 'hooks', owner, 'turns.json'), '{}');
  const { code, stdout } = await runHook('SessionEnd', {
    session_id: owner, cwd: workspace, reason: 'other', hook_event_name: 'SessionEnd',
  }, { CLAUDE_PLUGIN_DATA: root });
  assert.equal(code, 0);
  assert.equal(stdout, '');
  assert.equal((await ownerContext({ root, owner })).ended, true);
  await assert.rejects(access(join(root, 'hooks', owner)));
});
