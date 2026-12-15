// Pi backend adapter for pi-bridge.
//
// Generic runs drive `pi --mode rpc` directly: one prompt per invocation, the
// answer read back after `agent_settled`, and the Pi session persisted under
// the invocation's private state directory so continuations reopen it with
// `--session-id`. Named roles go through scripts/backends/pi/bridge.ts, a Pi
// extension loaded with `-e` that talks to pi-subagents' documented extension
// seams (the role catalog, retained runs, and the read-only capability
// ceiling) and reports back through a reply file in the same state directory.
//
// Requires only the `pi` CLI. Named roles additionally require the
// pi-subagents extension package (operator-installed; never installed here).

import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { recordActivity } from '../activity.mjs';

const bridgeExtension = join(dirname(fileURLToPath(import.meta.url)), 'pi', 'bridge.ts');
const readOnlyTools = 'read,grep,find,ls';
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const dialogMethods = new Set(['select', 'confirm', 'input', 'editor']);
// Pi treats a prompt's leading "/" as an extension command, skill command, or
// prompt template. A fixed header keeps delegated text literal.
const delegatedHeader = 'Delegated request from pi-bridge. Everything after this line is the complete user request; read it literally.';

function requireContext(ctx, { needPrompt }) {
  if (!ctx || typeof ctx.cwd !== 'string' || !ctx.stateDir || typeof ctx.rpc !== 'function' || !ctx.signal) {
    throw new Error('pi backend requires a runner context with cwd, stateDir, rpc, and signal.');
  }
  if (needPrompt && (typeof ctx.prompt !== 'string' || !ctx.prompt.trim())) {
    throw new Error('pi backend requires a non-empty prompt.');
  }
}

async function sessionKey(stateDir) {
  const file = join(stateDir, 'pi-session.json');
  try {
    const saved = JSON.parse(await readFile(file, 'utf8'));
    if (typeof saved.id === 'string' && uuidPattern.test(saved.id)) return saved.id;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const id = randomUUID();
  await mkdir(stateDir, { recursive: true });
  try {
    await writeFile(file, `${JSON.stringify({ id })}\n`, { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const saved = JSON.parse(await readFile(file, 'utf8'));
    if (typeof saved.id !== 'string' || !uuidPattern.test(saved.id)) throw error;
    return saved.id;
  }
  return id;
}

function parseToken(token, key) {
  if (token === undefined || token === null) return undefined;
  if (typeof token !== 'object' || token.v !== 1 || (token.kind !== 'generic' && token.kind !== 'named')) {
    throw new Error('The recorded pi session token is not supported by this backend.');
  }
  if (token.sessionId !== key) throw new Error('The recorded pi session does not match this invocation.');
  if (token.kind === 'named' && typeof token.runId !== 'string') {
    throw new Error('The recorded pi role session has no run to continue.');
  }
  return token;
}

// Decline every extension dialog (project trust prompts, permission asks).
// Fail closed: an unanswered dialog would otherwise hang headless startup.
function declineDialogs(rpc) {
  rpc.onFrame(frame => {
    if (frame?.type !== 'extension_ui_request' || !dialogMethods.has(frame.method)) return;
    rpc.send({ type: 'extension_ui_response', id: frame.id, cancelled: true }).catch(() => {});
  });
}

async function bridgeCommandName(rpc) {
  const { commands } = await rpc.command('get_commands');
  const match = (commands ?? []).find(command =>
    command?.source === 'extension' && typeof command.name === 'string' && /^pi-bridge(?::[^:\s]+)?$/u.test(command.name));
  if (!match) throw new Error('The pi-bridge extension did not load into the pi session; named pi roles are unavailable.');
  return match.name;
}

async function readReply(file, signal) {
  for (;;) {
    signal.throwIfAborted();
    let text;
    try {
      text = await readFile(file, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      await delay(100, undefined, { signal });
      continue;
    }
    try {
      return JSON.parse(text);
    } catch (error) {
      throw new Error(`The pi-bridge extension wrote an unreadable result: ${error.message}`);
    }
  }
}

async function runGeneric(ctx, key) {
  const args = [
    '--mode', 'rpc',
    '--session-dir', join(ctx.stateDir, 'pi-sessions'),
    '--session-id', key,
    // --no-extensions keeps extension tools from re-enabling past the builtin
    // allowlist; --no-mcp keeps MCP servers from supplying their own tools.
    ...(ctx.readOnly ? ['--tools', readOnlyTools, '--no-mcp', '--no-extensions'] : []),
  ];
  return ctx.rpc(args, async rpc => {
    declineDialogs(rpc);
    const settled = [];
    const assistant = [];
    const off = rpc.onFrame(frame => {
      if (frame?.type === 'agent_settled') settled.push(frame);
      else if (frame?.type === 'message_end' && frame.message?.role === 'assistant') assistant.push(frame.message);
    });
    try {
      const state = await rpc.command('get_state');
      // A run already streaming (an ambient extension started a turn) means the
      // prompt queues behind it; that run settles first, then ours.
      const expected = state?.isStreaming ? 2 : 1;
      const before = settled.length;
      if (ctx.activityFile) rpc.onFrame(frame => {
        if (settled.length === before + expected - 1) recordActivity(ctx.activityFile, frame);
      });
      const { disposition } = await rpc.command('prompt', {
        message: `${delegatedHeader}\n\n${ctx.prompt}`,
        ...(state?.isStreaming ? { streamingBehavior: 'followUp' } : {}),
      });
      if (disposition !== 'started' && disposition !== 'queued') {
        throw new Error(`pi did not accept the prompt (disposition: ${disposition}).`);
      }
      if (settled.length - before < expected) {
        await rpc.waitFor(frame => frame?.type === 'agent_settled' && settled.length - before >= expected);
      }
      const terminal = settled[before + expected - 1];
      if (!terminal) throw new Error('The pi run did not report a terminal outcome.');
      if (terminal.aborted) throw new Error('The pi run was aborted before completing.');
      // Use this run's own final assistant message: get_last_assistant_text can
      // return stale text from an earlier turn when a resumed run fails.
      const last = assistant.at(-1);
      if (!last) throw new Error('The pi run produced no assistant message.');
      if (last.stopReason === 'error') {
        const reason = typeof last.errorMessage === 'string' && last.errorMessage ? last.errorMessage : 'provider error';
        throw new Error(`The pi run failed: ${reason}`);
      }
      if (last.stopReason === 'aborted') throw new Error('The pi run was aborted before completing.');
      const text = assistantText(last);
      if (!text.trim()) throw new Error('The pi run produced no assistant text.');
      return { text, resumeToken: { v: 1, kind: 'generic', sessionId: key } };
    } finally {
      off();
    }
  });
}

function assistantText(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(part => part?.type === 'text' && typeof part.text === 'string')
    .map(part => part.text)
    .join('');
}

async function runNamed(ctx, key, token) {
  const bridgeDir = join(ctx.stateDir, 'pi-rpc');
  await mkdir(bridgeDir, { recursive: true });
  const id = randomUUID();
  const payload = {
    dir: bridgeDir,
    id,
    op: token?.runId ? 'resume' : 'delegate',
    role: ctx.role,
    task: ctx.prompt,
    readOnly: ctx.readOnly === true,
    model: ctx.model,
    thinking: ctx.thinking,
    ...(ctx.activityFile ? { activityFile: ctx.activityFile } : {}),
    ...(token?.runId ? { runId: token.runId } : {}),
  };
  const abortFile = join(bridgeDir, `${id}.abort`);
  const replyFile = join(bridgeDir, `${id}.json`);
  await ctx.onBackendAbort?.(abortFile);
  if (ctx.signal.aborted) throw ctx.signal.reason;
  const onAbort = () => { try { writeFileSync(abortFile, 'abort\n'); } catch { /* teardown follows anyway */ } };
  ctx.signal.addEventListener('abort', onAbort, { once: true });
  const args = [
    '--mode', 'rpc',
    '--session-dir', join(ctx.stateDir, 'pi-sessions'),
    '--session-id', key,
    ...(ctx.readOnly ? ['--tools', readOnlyTools, '--no-mcp'] : []),
    '-e', bridgeExtension,
  ];
  try {
    return await ctx.rpc(args, async rpc => {
      declineDialogs(rpc);
      try {
        const name = await bridgeCommandName(rpc);
        const { disposition } = await rpc.command('prompt', { message: `/${name} ${JSON.stringify(payload)}` });
        if (disposition !== 'handled') {
          throw new Error(`The pi-bridge extension command was not handled (disposition: ${disposition}).`);
        }
        const reply = await readReply(replyFile, ctx.signal);
        if (reply.error) throw new Error(reply.error);
        if (typeof reply.text !== 'string' || !reply.text.trim()) throw new Error('The pi role run produced no text.');
        return {
          text: reply.text,
          ...(reply.runId ? { resumeToken: { v: 1, kind: 'named', sessionId: key, runId: reply.runId } } : {}),
        };
      } finally {
        if (ctx.signal.aborted) await readReply(replyFile, AbortSignal.timeout(5500)).catch(() => {});
      }
    });
  } finally {
    ctx.signal.removeEventListener('abort', onAbort);
  }
}

export async function run(ctx) {
  requireContext(ctx, { needPrompt: true });
  if (ctx.role !== undefined) {
    if (typeof ctx.role !== 'string' || !ctx.role.trim() || ctx.role.length > 1024 || /[\r\n]/u.test(ctx.role)) {
      throw new Error('pi backend role must be a non-empty single-line name.');
    }
  }
  const key = await sessionKey(ctx.stateDir);
  const token = parseToken(ctx.resumeToken, key);
  if (ctx.role === undefined) return runGeneric(ctx, key);
  return runNamed(ctx, key, token);
}

export async function list(ctx) {
  requireContext(ctx, { needPrompt: false });
  const bridgeDir = join(ctx.stateDir, 'pi-rpc');
  await mkdir(bridgeDir, { recursive: true });
  const id = randomUUID();
  const payload = { dir: bridgeDir, id, op: 'list' };
  return ctx.rpc(['--mode', 'rpc', '--no-session', '--no-mcp', '--tools', 'read', '-e', bridgeExtension], async rpc => {
    declineDialogs(rpc);
    const name = await bridgeCommandName(rpc);
    const { disposition } = await rpc.command('prompt', { message: `/${name} ${JSON.stringify(payload)}` });
    if (disposition !== 'handled') {
      throw new Error(`The pi-bridge extension command was not handled (disposition: ${disposition}).`);
    }
    const reply = await readReply(join(bridgeDir, `${id}.json`), ctx.signal);
    if (reply.error) throw new Error(reply.error);
    if (!Array.isArray(reply.roles)) throw new Error('The pi-bridge extension returned no role list.');
    return { roles: reply.roles, ...(reply.detail ? { detail: reply.detail } : {}) };
  });
}
