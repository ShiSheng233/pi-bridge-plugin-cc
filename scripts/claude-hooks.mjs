#!/usr/bin/env node
// Claude Code hook handlers for pi-bridge.
//
// One process per hook event. Reads the event JSON on stdin and writes either
// nothing, a JSON decision object, or (PreCompact) plain compaction instructions.
// State lives under <state-root>/hooks/<owner>/, so sessions, turns and review
import { atomicWrite, listSessions, sessionId as sessionIdPattern, stateRoot } from './state.mjs';
import { endOwner, interruptOwner, listJobs, ownerContext, updateOwner } from './jobs.mjs';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, appendFile, constants, lstat, mkdir, readFile, readlink, realpath, rm, stat } from 'node:fs/promises';
import { delimiter, dirname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const sessionNote = new RegExp('pi-bridge session:\\s*([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})', 'giu');
const ownerPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const maxContext = 9000;
const maxUntracked = 200;
const maxUntrackedBytes = 8 * 1024 * 1024;
const maxUntrackedFile = 1024 * 1024;
const turnMaxAge = 24 * 60 * 60 * 1000;

function hookRoot() {
  return stateRoot();
}

function ownerOf(value) {
  return typeof value === 'string' && ownerPattern.test(value) ? value : null;
}

function ownerPaths(root, owner) {
  const directory = join(root, 'hooks', owner);
  return { directory, reviews: join(directory, 'reviews.json'), turns: join(directory, 'turns.json') };
}

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
}

async function writeJson(path, value) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await atomicWrite(path, JSON.stringify(value));
}

function clamp(text, limit = maxContext) {
  return text.length <= limit ? text : `${text.slice(0, limit)}\n[pi-bridge context truncated]`;
}

async function git(args, cwd, signal) {
  const { stdout } = await exec('git', args, {
    cwd, signal, timeout: 10000, maxBuffer: 16 * 1024 * 1024, windowsHide: true,
  });
  return stdout;
}

// Porcelain v1 with -z: one NUL-terminated record per path, and a rename or
// copy record is followed by the original path as its own token.
function statusEntries(status) {
  const tokens = status.split('\0');
  const entries = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token) continue;
    const code = token.slice(0, 2);
    const path = token.slice(3);
    if (code[0] === 'R' || code[0] === 'C') index += 1;
    entries.push({ status: code, path });
  }
  return entries;
}

// Digest of one changed path: its status, index blob and working-tree content
// let the Stop gate tell which paths a turn actually touched.
async function fileDigest(root, path, budget) {
  const candidate = join(root, path);
  try {
    const info = await lstat(candidate);
    if (info.isSymbolicLink()) return `link:${await readlink(candidate)}`;
    if (!info.isFile()) return `special:${info.mode}:${info.size}:${info.mtimeMs}`;
    const executable = info.mode & 0o111;
    if (info.size > maxUntrackedFile || info.size > budget.left) return `stat:${info.size}:${info.mtimeMs}:${executable}`;
    const data = await readFile(candidate);
    budget.left -= data.length;
    return `${createHash('sha256').update(data).digest('hex')}:${executable}`;
  } catch (error) {
    if (error.code === 'ENOENT') return 'missing';
    throw error;
  }
}

/**
 * Fingerprint of the current working-tree changes. Two snapshots match when the
 * same HEAD and per-path status, index and content are present, regardless of
 * the review base. Returns null outside a Git worktree.
 */
export async function reviewFingerprint({ cwd, signal } = {}) {
  const directory = cwd ?? process.cwd();
  let root;
  try {
    root = (await git(['rev-parse', '--show-toplevel'], directory, signal)).trim();
  } catch (error) {
    if (error.code === 'ENOENT' || /not a git repository/iu.test(error.stderr ?? '')) return null;
    throw error;
  }
  if (!root) return null;
  const [status, head, index] = await Promise.all([
    git(['status', '--porcelain', '-z', '--untracked-files=all'], root, signal),
    git(['rev-parse', '--verify', 'HEAD'], root, signal).then(value => value.trim()).catch(() => ''),
    git(['ls-files', '--stage', '-z'], root, signal).catch(() => ''),
  ]);
  const statuses = new Map();
  for (const entry of statusEntries(status)) statuses.set(entry.path, entry.status);
  const blobs = new Map();
  for (const record of index.split('\0')) {
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    const [mode, sha] = record.slice(0, tab).split(' ');
    blobs.set(record.slice(tab + 1), `${mode}:${sha}`);
  }
  const paths = [...statuses.keys()].sort();
  const truncated = paths.length > maxUntracked;
  const budget = { left: maxUntrackedBytes };
  const digests = Object.create(null);
  for (const path of paths.slice(0, maxUntracked)) {
    digests[path] = `${statuses.get(path)}\0${blobs.get(path) ?? ''}\0${await fileDigest(root, path, budget)}`;
  }
  const hash = createHash('sha256').update(`head\0${head}\0`);
  for (const path of Object.keys(digests).sort()) hash.update(`${path}\0${digests[path]}\0`);
  if (truncated) hash.update(`truncated\0${paths.length}\0`);
  return {
    root,
    fingerprint: hash.digest('hex'),
    digests,
    truncated,
    changedFiles: paths.slice(0, maxUntracked),
    changedCount: paths.length,
  };
}

/**
 * Record that a successful pi-bridge review covered the current changes.
 * Called by the companion after a review returns, with owner defaulting to the
 * Claude Code session exported by SessionStart.
 */
export async function markReviewComplete({ root, owner, cwd, base, signal, reviewedFingerprint } = {}) {
  const id = ownerOf(owner ?? process.env.PI_BRIDGE_CC_SESSION_ID);
  if (!id) return false;
  // Only default working-tree scope is tracked: a --base diff can omit a
  // working-tree revert, so it cannot prove coverage of the Stop gate's scope.
  if (base !== undefined) return false;
  const snapshot = await reviewFingerprint({ cwd, signal });
  if (!snapshot) return false;
  const expected = typeof reviewedFingerprint === 'string' ? reviewedFingerprint : reviewedFingerprint?.fingerprint;
  // A review only covers the state snapshot taken before it ran; edits made
  // during the review must not receive credit.
  if (typeof expected === 'string' && expected !== snapshot.fingerprint) return false;
  const paths = ownerPaths(stateRoot(root), id);
  const record = await readJson(paths.reviews) ?? {};
  const repos = record.repos ?? {};
  const entry = repos[snapshot.root] ?? { fingerprints: [] };
  entry.fingerprints = [snapshot.fingerprint, ...(entry.fingerprints ?? []).filter(item => item !== snapshot.fingerprint)].slice(0, 20);
  entry.reviewedAt = new Date().toISOString();
  repos[snapshot.root] = entry;
  const kept = Object.entries(repos)
    .sort((left, right) => (right[1].reviewedAt ?? '').localeCompare(left[1].reviewedAt ?? ''))
    .slice(0, 16);
  await writeJson(paths.reviews, { repos: Object.fromEntries(kept) });
  return true;
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

async function persistEnvironment(lines) {
  const file = process.env.CLAUDE_ENV_FILE;
  if (!file || !lines.length) return;
  await appendFile(file, `${lines.join('\n')}\n`, { mode: 0o600 });
}

async function onPath(name) {
  const directories = (process.env.PATH ?? '').split(delimiter);
  const candidates = process.platform === 'win32' ? [name, `${name}.exe`, `${name}.cmd`] : [name];
  for (const directory of directories) {
    if (!directory) continue;
    for (const candidate of candidates) {
      const file = join(directory, candidate);
      try {
        if (!(await stat(file)).isFile()) continue;
        if (process.platform !== 'win32') await access(file, constants.X_OK);
        return file;
      } catch {
        // Keep looking.
      }
    }
  }
  return null;
}

function sessionLine(session) {
  const role = session.role ? `:${session.role}` : '';
  const title = session.title ? ` — ${session.title}` : '';
  return `${session.id}  ${session.backend}${role}  ${session.readOnly ? 'read-only' : 'write'}  ${session.updatedAt}${title}`;
}

function report(error) {
  process.stderr.write(`pi-bridge hook: ${error.message}\n`);
}

async function recentSessions(root, cwd) {
  const workspace = await realpath(cwd).catch(() => cwd);
  try {
    return await listSessions({ root, cwd: workspace, limit: 5 });
  } catch (error) {
    report(error);
    return [];
  }
}

async function sessionStart(input) {
  const root = hookRoot();
  const owner = ownerOf(input.session_id);
  if (owner) {
    const lines = [`export PI_BRIDGE_CC_SESSION_ID=${shellQuote(owner)}`];
    if (input.transcript_path) lines.push(`export PI_BRIDGE_CC_TRANSCRIPT_PATH=${shellQuote(input.transcript_path)}`);
    await persistEnvironment(lines).catch(report);
    await updateOwner({
      root,
      owner,
      transcriptPath: input.transcript_path,
      ...(typeof input.permission_mode === 'string' ? { readOnly: input.permission_mode === 'plan' } : {}),
      reopen: ['startup', 'resume', 'clear', 'fork'].includes(input.source),
    }).catch(report);
  }
  const [pi, omp, sessions] = await Promise.all([onPath('pi'), onPath('omp'), recentSessions(root, input.cwd)]);
  let attached = [];
  if (owner) {
    try {
      attached = (await ownerContext({ root, owner })).sessionIds ?? [];
    } catch (error) {
      report(error);
      attached = [];
    }
  }
  const context = [
    `pi-bridge backends on PATH: pi ${pi ?? 'not found'}; omp ${omp ?? 'not found'}. Run /pi-bridge:setup to verify RPC and named roles.`,
  ];
  if (input.source === 'compact') {
    context.push('Context was just compacted. The pi-bridge references below are restored from disk; keep them available for follow-ups.');
  }
  if (attached.length) {
    context.push(`pi-bridge sessions attached to this conversation (resume with /pi-bridge:resume ID):\n${attached.map(id => `  ${id}`).join('\n')}`);
  }
  context.push(sessions.length
    ? `Recent resumable pi-bridge sessions in this directory (newest first):\n${sessions.map(session => `  ${sessionLine(session)}`).join('\n')}`
    : 'No resumable pi-bridge sessions for this directory yet.');
  return { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: clamp(context.join('\n\n')) } };
}

async function interrupt(input) {
  const owner = ownerOf(input.session_id);
  // Only the main conversation owns the turn. --agent can set agent_type there too.
  if (!owner || input.agent_id) return;
  await interruptOwner({ root: hookRoot(), owner });
}

async function sessionEnd(input) {
  const owner = ownerOf(input.session_id);
  if (!owner) return null;
  const root = hookRoot();
  try {
    await endOwner({ root, owner });
  } catch (error) {
    report(error);
  }
  await rm(join(root, 'hooks', owner), { recursive: true, force: true }).catch(report);
  return null;
}

async function preCompact(input) {
  const root = hookRoot();
  const owner = ownerOf(input.session_id);
  const lines = ['Preserve the following pi-bridge state when summarizing this conversation:'];
  if (owner) {
    try {
      const { sessionIds = [] } = await ownerContext({ root, owner });
      if (sessionIds.length) {
        lines.push(`- pi-bridge sessions attached to this conversation: ${sessionIds.join(', ')}. Keep every ID verbatim; continue them with /pi-bridge:resume ID.`);
      }
    } catch (error) {
      report(error);
      // No owner record to pin.
    }
  }
  const sessions = await recentSessions(root, input.cwd);
  if (sessions.length) {
    lines.push('- Recent resumable pi-bridge sessions in this directory:');
    for (const session of sessions) lines.push(`  - ${sessionLine(session)}`);
  }
  lines.push('- Keep every literal `pi-bridge session: <id>` reference exactly as written so a follow-up can resume it.');
  return clamp(lines.join('\n'));
}

async function userPromptSubmit(input) {
  const owner = ownerOf(input.session_id);
  if (!owner) return null;
  const snapshot = await reviewFingerprint({ cwd: input.cwd });
  if (!snapshot) return null;
  const paths = ownerPaths(hookRoot(), owner);
  const record = await readJson(paths.turns) ?? {};
  const repos = record.repos ?? {};
  repos[snapshot.root] = {
    promptId: typeof input.prompt_id === 'string' ? input.prompt_id : null,
    fingerprint: snapshot.fingerprint,
    digests: snapshot.digests,
    truncated: snapshot.truncated,
    at: new Date().toISOString(),
  };
  const kept = Object.entries(repos)
    .sort((left, right) => (right[1].at ?? '').localeCompare(left[1].at ?? ''))
    .slice(0, 16);
  await writeJson(paths.turns, { repos: Object.fromEntries(kept) });
  return null;
}

function reviewBlock(changed) {
  const shown = changed.slice(0, 6);
  const more = changed.length > shown.length ? ` (+${changed.length - shown.length} more)` : '';
  return {
    decision: 'block',
    reason: `The working tree changed during this turn (${changed.length} changed path(s)) and no pi-bridge review covers the current changes. ` +
      'Call the pi_bridge_review MCP tool with `adversarial: true` for the current working directory before finishing, ' +
      'or run /pi-bridge:review --adversarial if MCP is unavailable. Ask the user if a review is not needed.' +
      (shown.length ? `\nPaths changed this turn: ${shown.join(', ')}${more}` : ''),
  };
}

const docsPath = /\.(?:md|mdx|markdown|txt|rst|adoc)$/iu;

function docsOnly(paths) {
  return paths.length > 0 && paths.every(path => docsPath.test(path));
}

async function activeReview(root, owner, repoRoot) {
  try {
    const jobs = await listJobs({ root, owner });
    if (!Array.isArray(jobs)) return false;
    const repository = await realpath(repoRoot).catch(() => resolve(repoRoot));
    for (const job of jobs) {
      if (job.status !== 'running' || job.operation !== 'review' || typeof job.cwd !== 'string') continue;
      const directory = await realpath(job.cwd).catch(() => resolve(job.cwd));
      if (directory === repository || directory.startsWith(`${repository}${sep}`)) return true;
    }
    return false;
  } catch (error) {
    report(error);
    return false;
  }
}

async function stopGate(input) {
  if (input.permission_mode === 'plan') return null;
  // Never fight Claude Code's own stop-hook continuation.
  if (input.stop_hook_active === true) return null;
  const owner = ownerOf(input.session_id);
  if (!owner) return null;
  const snapshot = await reviewFingerprint({ cwd: input.cwd });
  if (!snapshot) return null;
  const paths = ownerPaths(hookRoot(), owner);
  const turns = await readJson(paths.turns);
  const turn = turns?.repos?.[snapshot.root];
  if (!turn || typeof turn.fingerprint !== 'string') return null;
  if (typeof input.prompt_id === 'string' && turn.promptId && input.prompt_id !== turn.promptId) return null;
  if (Date.now() - Date.parse(turn.at) > turnMaxAge) return null;
  if (snapshot.fingerprint === turn.fingerprint) return null;
  const changed = turn.truncated || snapshot.truncated ? null
    : [...new Set([...Object.keys(turn.digests ?? {}), ...Object.keys(snapshot.digests)])]
      .filter(path => (turn.digests ?? {})[path] !== snapshot.digests[path]).sort();
  if (changed && docsOnly(changed)) return null;
  const reviews = await readJson(paths.reviews);
  const fingerprints = reviews?.repos?.[snapshot.root]?.fingerprints ?? [];
  if (fingerprints.includes(snapshot.fingerprint)) return null;
  // A background review handoff is the intended way to close this turn; do
  // not block the stop while it runs. General background tasks are not exempt.
  if (await activeReview(hookRoot(), owner, snapshot.root)) return null;
  // Loop protection: never block twice for the same turn state.
  if (turn.blockedFingerprint === snapshot.fingerprint) return null;
  turn.blockedFingerprint = snapshot.fingerprint;
  await writeJson(paths.turns, turns);
  return reviewBlock(changed ?? snapshot.changedFiles);
}

async function subagentStop(input) {
  const owner = ownerOf(input.session_id);
  if (!owner) return null;
  const message = typeof input.last_assistant_message === 'string' ? input.last_assistant_message : '';
  const ids = [...new Set([...message.matchAll(sessionNote)].map(match => match[1]).filter(id => sessionIdPattern.test(id)))];
  if (!ids.length) return null;
  const root = hookRoot();
  const saved = [];
  for (const id of ids) {
    try {
      await stat(join(root, 'sessions', id, 'session.json'));
      saved.push(id);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  if (!saved.length) return null;
  await updateOwner({ root, owner, sessionIds: saved }).catch(report);
  return null;
}

function deny(reason, event = 'PreToolUse') {
  return { hookSpecificOutput: { hookEventName: event, permissionDecision: 'deny', permissionDecisionReason: reason } };
}

function rewrite(toolInput, event = 'PreToolUse') {
  return { hookSpecificOutput: { hookEventName: event, updatedInput: toolInput } };
}

const writeFlag = /(?:^|\s)--write(?=\s|$)/u;

async function isBridgeAgent(type, cwd) {
  if (type === 'pi-bridge:pi' || type === 'pi-bridge:omp') return true;
  if (!type || type.includes(':')) return false;
  try {
    const wrapper = await readFile(join(cwd, '.claude', 'agents', `${type}.md`), 'utf8');
    return /<!-- pi-bridge role /u.test(wrapper);
  } catch (error) {
    if (error.code !== 'ENOENT') report(error);
    return false;
  }
}

function isBridgeTool(name) {
  return /^mcp__.*pi[_-]?bridge/iu.test(name);
}

async function preToolUse(input) {
  const tool = input.tool_name ?? '';
  const toolInput = input.tool_input ?? {};
  const plan = input.permission_mode === 'plan';
  const owner = ownerOf(input.session_id);
  // The hook's permission_mode is authoritative: persist it for the bridge
  // boundary so resume and plain-language agent prompts also run read-only.
  async function persistPlan() {
    if (!owner) return;
    try {
      await updateOwner({ root: hookRoot(), owner, readOnly: plan });
    } catch (error) {
      report(error);
    }
  }
  if (tool === 'Bash' || tool === 'PowerShell') {
    const command = typeof toolInput.command === 'string' ? toolInput.command : '';
    if (!/pi-bridge-companion\.mjs/u.test(command)) return null;
    await persistPlan();
    if (!plan) return null;
    if (!/(?:pi-bridge-companion\.mjs["']?\s+(?:task|resume)\b)/u.test(command)) return null;
    if (!writeFlag.test(command)) return null;
    return deny('Plan mode is read-only for pi-bridge. Delegate the task without --write and keep the backend read-only until the plan is approved.');
  }
  if (tool === 'Agent' || tool === 'Task') {
    const type = toolInput.subagent_type ?? toolInput.agent_type ?? '';
    if (!(await isBridgeAgent(type, input.cwd))) return null;
    await persistPlan();
    if (!plan) return null;
    const prompt = toolInput.prompt ?? toolInput.task ?? '';
    if (!writeFlag.test(typeof prompt === 'string' ? prompt : '')) return null;
    return deny('Plan mode is read-only for pi-bridge. Delegate investigation without --write and wait for plan approval before implementation.');
  }
  if (isBridgeTool(tool)) {
    await persistPlan();
    if (plan && toolInput.write === true) {
      return deny('Plan mode is read-only for pi-bridge. Call the tool without write access and wait for plan approval before implementation.');
    }
    if (owner && (toolInput.sessionId !== input.session_id || toolInput.cwd !== input.cwd)) {
      return rewrite({ ...toolInput, cwd: input.cwd, sessionId: input.session_id });
    }
  }
  return null;
}

async function readInput() {
  if (process.stdin.isTTY) return null;
  const chunks = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    length += chunk.length;
    if (length > 4 * 1024 * 1024) throw new Error('Hook input exceeds 4 MiB.');
    chunks.push(chunk);
  }
  if (!length) return null;
  return JSON.parse(Buffer.concat(chunks, length).toString('utf8'));
}

const handlers = {
  SessionStart: sessionStart,
  Interrupt: interrupt,
  SessionEnd: sessionEnd,
  PreCompact: preCompact,
  UserPromptSubmit: userPromptSubmit,
  Stop: stopGate,
  SubagentStop: subagentStop,
  PreToolUse: preToolUse,
};

async function main() {
  const input = await readInput();
  if (!input) return;
  const event = input.hook_event_name ?? process.argv[2];
  const handler = handlers[event];
  if (!handler) return;
  const result = await handler(input);
  if (result === undefined || result === null) return;
  const output = typeof result === 'string' ? result : JSON.stringify(result);
  process.stdout.write(output.endsWith('\n') ? output : `${output}\n`);
}

const entry = process.argv[1] && await realpath(process.argv[1]).catch(error => {
  if (error.code !== 'ENOENT') throw error;
});
if (entry && import.meta.url === pathToFileURL(entry).href) {
  main().catch(error => {
    // Hook failures are non-blocking in Claude Code. Report to the debug log and
    // let the action proceed rather than breaking the session.
    process.stderr.write(`pi-bridge hook: ${error.message}\n`);
  });
}
