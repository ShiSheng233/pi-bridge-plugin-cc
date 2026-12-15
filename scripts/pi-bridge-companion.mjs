import { execFile } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { formatModel, modelCatalog, selectionFor, withModelOverride } from './models.mjs';
import { markReviewComplete, reviewFingerprint } from './claude-hooks.mjs';
import { cancelJob, listJobs, ownerContext, reapOrphanJob, withJob } from './jobs.mjs';
import { getReview, getReviewSize } from './review.mjs';
import { manageRoles, splitRole } from './roles.mjs';
import { withRpc } from './rpc.mjs';
import { listSessions, withSession } from './state.mjs';
import { withTranscript } from './transcript.mjs';

const exec = promisify(execFile);
const supported = ['pi', 'omp'];
const usage = `pi-bridge
  setup [--json]
  backend
  agents list [pi|omp]
  agents import BACKEND:ROLE [--as NAME]
  agents refresh
  agents remove NAME
  models [pi|omp] [--limit N] [--json] QUERY
  status [JOB_ID] [--json]
  cancel JOB_ID [--json]
  sessions [--all] [--backend pi|omp] [--limit N] [--json] [filter]
  resume ID [--model PROVIDER/ID] [--thinking LEVEL] [--json] <follow-up.txt
  task [--backend pi|omp] [--role NAME] [--write] [--resume ID] [--model PROVIDER/ID] [--thinking LEVEL] [--with-transcript] [--json] <task.txt
  review [--backend pi|omp] [--role BACKEND:ROLE] [--base REF] [--adversarial] [--model PROVIDER/ID] [--thinking LEVEL] [--json] <focus.txt
  review-size [--base REF] [--json]

Status, cancel, sessions, resume, task and review accept --state-dir PATH.
For task, resume and review, --background marks work already launched in the background by the host.`;

async function version(binary, signal) {
  try {
    const { stdout, stderr } = await exec(binary, ['--version'], { signal, timeout: 5000, maxBuffer: 4096 });
    return (stdout || stderr).trim();
  } catch (error) {
    signal.throwIfAborted();
    if (error.code === 'ENOENT') return null;
    throw new Error(`${binary} --version failed: ${error.stderr?.trim() || error.message}`);
  }
}

async function availableBackend(signal) {
  return await version('pi', signal) === null ? 'omp' : 'pi';
}

async function readPrompt(signal) {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  let length = 0;
  const cancel = () => process.stdin.destroy(signal.reason);
  signal.throwIfAborted();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    for await (const chunk of process.stdin) {
      length += chunk.length;
      if (length > 1024 * 1024) throw new Error('Input exceeds 1 MiB. Reference larger inputs by path.');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, length).toString('utf8');
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

function resultText({ text, id, backend, role }, json) {
  if (json) return JSON.stringify({ backend, role, sessionId: id, text }, null, 2);
  return id ? `${text}\n\npi-bridge session: ${id}` : text;
}

function listingLimit(value, fallback, max = 1000) {
  if (value === undefined) return fallback;
  if (!/^\d+$/u.test(value) || Number(value) < 1 || Number(value) > max) throw new Error(`--limit must be between 1 and ${max}.`);
  return Number(value);
}

const backendsOptions = { backend: { type: 'string' }, json: { type: 'boolean' } };
const stateOptions = { 'state-dir': { type: 'string' }, json: { type: 'boolean' } };
const runOptions = { ...stateOptions, model: { type: 'string' }, thinking: { type: 'string' }, background: { type: 'boolean' } };

export async function runOperation(operation, args, {
  cwd: directory = process.cwd(), prompt: suppliedPrompt, signal = new AbortController().signal,
  owner = process.env.PI_BRIDGE_CC_SESSION_ID || process.env.CLAUDE_CODE_SESSION_ID,
  readOnly = false, background = false, onProgress, onJobStarted, nativeResume = false, activityFile,
} = {}) {
  signal.throwIfAborted();
  const cwd = await realpath(directory);
  const input = activeSignal => suppliedPrompt ?? readPrompt(activeSignal);
  async function job(values, run) {
    const root = values['state-dir'];
    const ownerState = await ownerContext({ root, owner });
    const forceReadOnly = readOnly || ownerState.readOnly || process.env.PI_BRIDGE_CC_READ_ONLY === '1';
    return withJob({ root, owner, operation, cwd, signal, onJobStarted, background: background || values.background === true }, async active => {
      const progress = (value, message) => onProgress?.({ progress: value, total: 4, message, jobId: active.id });
      progress(0, `Preparing pi-bridge ${operation}`);
      const lease = { root, owner, jobId: active.id, recover: stale => reapOrphanJob({ root, ...stale }) };
      const result = await run({ ...active, progress, lease, forceReadOnly, transcriptPath: ownerState.transcriptPath });
      progress(4, `pi-bridge ${operation} complete`);
      return result;
    });
  }
  function load(backend) {
    return backend === 'pi' ? import('./backends/pi.mjs') : import('./backends/omp.mjs');
  }
  function context(backend, stateDir, innerSignal = signal, workspace = cwd, override, activity = {}) {
    return { cwd: workspace, stateDir, signal: innerSignal, onBackendAbort: activity.onBackendAbort,
      rpc: (argv, callback) => withRpc(backend, argv, { cwd: workspace, signal: innerSignal,
        onSpawn: activity.onBackend, abortGrace: activity.abortGrace }, rpc => {
        if (onProgress) {
          let events = 0;
          let updates = 0;
          rpc.onFrame(frame => {
            let message;
            if (backend === 'omp' && frame.type === 'advisor_catchup_start') {
              message = `Waiting for OMP advisor review${frame.advisors?.length ? ` (${frame.advisors.join(', ')})` : ''}`;
            } else if (backend === 'omp' && frame.type === 'advisor_catchup_end') {
              message = 'OMP advisor wait ended';
            } else if ((frame.type === 'agent_start' || frame.type === 'tool_execution_start') && events < 10) {
              events++;
              message = `${backend} is working`;
            }
            if (message) activity.progress?.(3 - 1 / (++updates + 1), message);
          });
        }
        return override ? withModelOverride(rpc, { ...override, signal: innerSignal }, () => callback(rpc)) : callback(rpc);
      }) };
  }

  async function runSession({ stateDir, cwd: workspace, backend, role, readOnly, resumeToken }, prompt, values, active) {
    const { signal, progress, forceReadOnly } = active;
    progress(1, `Checking ${backend} availability`);
    if (await version(backend, signal) === null) throw new Error(`${backend} is not on PATH. Run /pi-bridge:setup for availability.`);
    const { model, thinking } = selectionFor(backend, values);
    if (role && (model !== undefined || thinking !== undefined)) {
      if (resumeToken) throw new Error('A named role keeps its original model configuration on resume. Start a new task to change it.');
      if (!model) throw new Error('Specify --model with --thinking to override a named role.');
      if (thinking === 'auto') throw new Error('Named OMP roles use an explicit thinking level with --model.');
    }
    const adapter = await load(backend);
    progress(2, `Running ${backend}${role ? `:${role}` : ''}`);
    const ctx = context(backend, stateDir, signal, workspace, role ? undefined : { model, thinking },
      backend === 'pi' && role ? { ...active, abortGrace: 5500 } : active);
    return adapter.run({ ...ctx, prompt, role, readOnly: Boolean(readOnly || forceReadOnly), resumeToken, model, thinking, activityFile });
  }

  async function list(backend) {
    if (!supported.includes(backend)) throw new Error(`Unknown backend ${backend}. Choose pi or omp.`);
    let stateDir;
    try {
      if (await version(backend, signal) === null) return { backend, roles: [], detail: 'CLI not found on PATH' };
      const probeSignal = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
      stateDir = await mkdtemp(join(tmpdir(), 'pi-bridge-roles-'));
      const adapter = await load(backend);
      const catalog = await adapter.list(context(backend, stateDir, probeSignal));
      return { ...catalog, backend };
    } catch (error) {
      signal.throwIfAborted();
      return { backend, roles: [], detail: `role discovery failed: ${error.message}` };
    } finally {
      if (stateDir) await rm(stateDir, { recursive: true, force: true });
    }
  }

  async function setup(backend) {
    let installed;
    try {
      installed = await version(backend, signal);
      if (installed === null) return { backend, version: null, rpc: false, detail: 'CLI not found on PATH' };
      const probeSignal = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
      const argv = ['--mode', 'rpc', '--no-session', '--no-tools', '--no-extensions'];
      if (backend === 'pi') argv.push('--no-mcp');
      await context(backend, undefined, probeSignal).rpc(argv, rpc => rpc.command('get_state'));
      const { detail, roles } = await list(backend);
      return { backend, version: installed, rpc: true, roles: roles.length, detail };
    } catch (error) {
      signal.throwIfAborted();
      return { backend, version: installed, rpc: false, detail: error.message };
    }
  }

  if (operation === 'backend') {
    parseArgs({ args });
    return availableBackend(signal);
  }

  if (operation === 'setup') {
    const { values } = parseArgs({ args, options: { json: { type: 'boolean' } } });
    const backends = await Promise.all(supported.map(setup));
    if (values.json) return JSON.stringify({ backends }, null, 2);
    return backends.map(({ backend, version, rpc, roles, detail }) => {
      if (!rpc) return `${backend}: ${detail}`;
      return `${backend} ${version}: RPC responds; ${roles} named role(s)${detail ? ` (${detail})` : ''}`;
    }).join('\n');
  }

  if (operation === 'agents') {
    const { values, positionals } = parseArgs({ args, options: { as: { type: 'string' } }, allowPositionals: true });
    const [action = 'list', value, ...rest] = positionals;
    if (rest.length || (values.as && action !== 'import') || (action === 'refresh' && value) || (action === 'remove' && !value)) {
      throw new Error('Usage: agents list [pi|omp] | import BACKEND:ROLE [--as NAME] | refresh | remove NAME');
    }
    return manageRoles({ operation: action, value, alias: values.as, cwd, list });
  }

  if (operation === 'status' || operation === 'cancel') {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: stateOptions });
    const [id] = positionals;
    if (positionals.length > 1) throw new Error('Specify at most one job ID.');
    const scope = { root: values['state-dir'], owner, id };
    if (operation === 'cancel') {
      const result = await cancelJob(scope);
      return values.json ? JSON.stringify(result, null, 2) : `${result.id}  ${result.status}`;
    }
    const jobs = await listJobs(scope);
    if (values.json) return JSON.stringify({ jobs }, null, 2);
    return jobs.map(item => `${item.id}  ${item.status}  ${item.operation}  ${item.startedAt}` +
      (item.sessionId ? `\n  pi-bridge session: ${item.sessionId}` : '') + (item.error ? `\n  ${item.error}` : '')).join('\n') ||
      'No matching pi-bridge jobs for this Claude Code session.';
  }

  if (operation === 'review-size') {
    const { values } = parseArgs({ args, options: { base: { type: 'string' }, json: { type: 'boolean' } } });
    const size = await getReviewSize({ cwd, base: values.base, signal });
    if (values.json) return JSON.stringify(size, null, 2);
    if (!size.hasChanges) return 'No changes in the requested review scope.';
    return `${size.files} path(s) in scope, ${size.untrackedFiles} untracked. ${size.shortstat}\n${size.status}`.trimEnd();
  }

  if (operation === 'sessions') {
    const { values, positionals } = parseArgs({ args, allowPositionals: true,
      options: { ...stateOptions, ...backendsOptions, all: { type: 'boolean' }, limit: { type: 'string' } } });
    if (values.backend && !supported.includes(values.backend)) throw new Error('Choose pi or omp for --backend.');
    const sessions = await listSessions({ root: values['state-dir'], cwd, all: values.all, backend: values.backend,
      query: positionals.join(' '), limit: listingLimit(values.limit, 20) });
    if (values.json) return JSON.stringify({ sessions }, null, 2);
    return sessions.map(item => `${item.id}  ${item.backend}${item.role ? `:${item.role}` : ''}  ${item.readOnly ? 'read-only' : 'write enabled'}  ${item.updatedAt}\n  ${item.cwd}${item.title ? ` — ${item.title}` : ''}`).join('\n') || 'No matching pi-bridge sessions.';
  }

  if (operation === 'resume') {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: runOptions });
    if (positionals.length !== 1) throw new Error('Specify one session ID from /pi-bridge:sessions.');
    return job(values, async active => {
      const prompt = await input(active.signal);
      if (!prompt.trim()) throw new Error('Pass the follow-up message on stdin.');
      const result = await withSession({ ...active.lease, id: positionals[0], useSavedTarget: true }, async target => {
        const workspace = await realpath(target.cwd).catch(error => {
          if (error.code === 'ENOENT') throw new Error(`The saved worktree no longer exists: ${target.cwd}`);
          throw error;
        });
        if (workspace !== target.cwd) throw new Error(`The saved worktree path now resolves elsewhere: ${target.cwd}`);
        return runSession(target, prompt, values, active);
      });
      await active.onSession?.(result.id);
      return resultText(result, values.json);
    });
  }

  if (operation === 'models') {
    const { values, positionals } = parseArgs({ args, allowPositionals: true,
      options: { json: { type: 'boolean' }, limit: { type: 'string' } } });
    const backends = supported.includes(positionals[0]) ? [positionals.shift()] : supported;
    const query = positionals.join(' ').trim();
    if (!query) throw new Error('Enter a model name, ID, Pi label, or provider to search. Example: /pi-bridge:models omp sonnet');
    const limit = listingLimit(values.limit, 20, 50);
    const catalogs = await Promise.all(backends.map(async backend => {
      try {
        if (await version(backend, signal) === null) return { backend, error: 'CLI not found on PATH' };
        const argv = ['--mode', 'rpc', '--no-session', ...(backend === 'pi' ? ['--no-mcp'] : ['--no-ui'])];
        const innerSignal = AbortSignal.any([signal, AbortSignal.timeout(20000)]);
        const catalog = await context(backend, undefined, innerSignal).rpc(argv, rpc => modelCatalog(rpc, backend, query, limit));
        return { backend, ...catalog };
      } catch (error) {
        signal.throwIfAborted();
        return { backend, error: error.message };
      }
    }));
    if (values.json) return JSON.stringify({ catalogs }, null, 2);
    return catalogs.map(({ backend, count, models, error }) => {
      if (error) return `${backend}: ${error}`;
      return [`${backend}: ${count} matching model(s)${count > models.length ? ` (showing ${models.length})` : ''}`,
        ...models.map(item => `  ${formatModel(item)}`)].join('\n');
    }).join('\n\n');
  }

  if (operation !== 'task' && operation !== 'review') throw new Error(`Unknown command ${operation}. Run with --help.`);
  const review = operation === 'review';
  const { values } = parseArgs({ args, options: {
    ...runOptions, ...backendsOptions, role: { type: 'string' },
    ...(review ? { base: { type: 'string' }, adversarial: { type: 'boolean' } } : {
      write: { type: 'boolean' }, resume: { type: 'string' }, 'with-transcript': { type: 'boolean' },
    }),
  } });
  let backend = values.backend;
  let role = values.role;
  if (review && role !== undefined) {
    const target = splitRole(role);
    if (backend && backend !== target.backend) throw new Error('--backend and --role specify different backends.');
    backend = target.backend;
    role = target.role;
  }
  if (!backend && !review && (role || values.resume)) throw new Error('Specify --backend when using task with --role or --resume.');
  if (backend && !supported.includes(backend)) throw new Error(`Unknown backend ${backend}. Choose pi or omp.`);
  const root = values['state-dir'];
  return job(values, async active => {
    const { signal } = active;
    const request = await input(signal);
    const reviewedFingerprint = review && owner && !values.base ? await reviewFingerprint({ cwd, signal }) : undefined;
    const prompt = review ? await getReview({ cwd, base: values.base, focus: request.trim(), adversarial: values.adversarial, signal }) : request;
    if (review && prompt === null) {
      const text = 'No changes in the requested review scope.';
      return values.json ? JSON.stringify({ text }, null, 2) : text;
    }
    if (!prompt.trim()) throw new Error('Pass the delegated task on stdin.');
    const delegatedPrompt = values['with-transcript'] ? await withTranscript(prompt,
      active.transcriptPath || process.env.PI_BRIDGE_CC_TRANSCRIPT_PATH) : prompt;
    if (!backend) backend = await availableBackend(signal);
    const readOnly = !values.write || Boolean(!values.resume && active.forceReadOnly);
    const title = review ? `Review${values.base ? ` against ${values.base}` : ''}${values.adversarial ? ' (adversarial)' : ''}`
      : prompt.trim().split(/\r?\n/u, 1)[0].slice(0, 100).replace(/[\p{Cc}]/gu, ' ');
    const result = await withSession({ ...active.lease, id: values.resume, cwd, backend, role, readOnly, title,
      useSavedTarget: nativeResume }, target => {
      if (nativeResume && (target.cwd !== cwd || target.backend !== backend || (role && target.role !== role) ||
          (values.write && target.readOnly))) {
        throw new Error('A follow-up must keep the original worktree, backend, role and write mode.');
      }
      return runSession(target, delegatedPrompt, values, active);
    });
    await active.onSession?.(result.id);
    if (reviewedFingerprint) await markReviewComplete({ root, owner, cwd, signal, reviewedFingerprint });
    return resultText(result, values.json);
  });
}

const quickOperations = new Set(['status', 'cancel', 'sessions']);

function quickArguments(text) {
  const args = [];
  let word = '';
  let started = false;
  let quote;
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (character === '\\' && quote !== "'") {
      if (++index === text.length) throw new Error('Incomplete escape in command arguments.');
      word += text[index];
    } else if (quote) {
      if (character === quote) quote = undefined;
      else word += character;
    } else if (character === '"' || character === "'") {
      quote = character;
    } else if (/\s/u.test(character)) {
      if (started) args.push(word);
      word = '';
      started = false;
      continue;
    } else {
      word += character;
    }
    started = true;
  }
  if (quote) throw new Error('Unclosed quote in command arguments.');
  if (started) args.push(word);
  return args;
}

async function cli() {
  let [operation = '--help', ...args] = process.argv.slice(2);
  if (operation === '--help' || operation === '-h') {
    console.log(usage);
    return;
  }
  const controller = new AbortController();
  const owner = process.env.PI_BRIDGE_CC_SESSION_ID || process.env.CLAUDE_CODE_SESSION_ID;
  function stop() { controller.abort(new Error('pi-bridge task cancelled.')); }
  for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(name, stop);
  process.stdout.on('error', stop);
  process.stdout.once('close', stop);
  try {
    if (operation === 'wait-native' || (operation === 'task' && args[0] === '--native')) {
      const { runNative, waitNative } = await import('./native.mjs');
      if (operation === 'wait-native') await waitNative(args[0], controller.signal);
      else await runNative(args[1], args.slice(2), controller, runOperation);
      return;
    }
    if (operation === 'quick') {
      if (args.length !== 1 || !quickOperations.has(args[0])) throw new Error('Invalid quick command.');
      [operation] = args;
      args = quickArguments(await readPrompt(controller.signal));
    }
    const onJobStarted = !process.argv.includes('--json') ? id => console.error(`pi-bridge job: ${id}`) : undefined;
    console.log(await runOperation(operation, args, { signal: controller.signal, owner, onJobStarted }));
  } catch (error) {
    console.error(`pi-bridge: ${error.message}`);
    process.exitCode = 1;
  } finally {
    for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.removeListener(name, stop);
  }
}

const entry = process.argv[1] && await realpath(process.argv[1]).catch(error => {
  if (error.code !== 'ENOENT') throw error;
});
if (entry && import.meta.url === pathToFileURL(entry).href) await cli();
