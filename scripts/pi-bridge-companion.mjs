import { execFile } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { modelCatalog, selectionFor, withModelOverride } from './models.mjs';
import { getReview } from './review.mjs';
import { manageRoles, splitRole } from './roles.mjs';
import { withRpc } from './rpc.mjs';
import { listSessions, withSession } from './state.mjs';

const exec = promisify(execFile);
const supported = ['pi', 'omp'];
const usage = `pi-bridge
  setup [--json]
  agents list [pi|omp]
  agents import BACKEND:ROLE [--as NAME]
  agents refresh
  agents remove NAME
  models [pi|omp] [--limit N] [--json] QUERY
  sessions [--all] [--backend pi|omp] [--limit N] [--json] [filter]
  resume ID [--model PROVIDER/ID] [--thinking LEVEL] [--json] <follow-up.txt
  task --backend pi|omp [--role NAME] [--write] [--resume ID] [--model PROVIDER/ID] [--thinking LEVEL] [--json] <task.txt
  review [--backend pi|omp] [--role BACKEND:ROLE] [--base REF] [--adversarial] [--model PROVIDER/ID] [--thinking LEVEL] [--json] <focus.txt

Sessions, resume, task and review accept --state-dir PATH.`;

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
const modelOptions = { model: { type: 'string' }, thinking: { type: 'string' } };

async function main(operation, args, signal) {
  const cwd = await realpath(process.cwd());
  function load(backend) {
    return backend === 'pi' ? import('./backends/pi.mjs') : import('./backends/omp.mjs');
  }
  function context(backend, stateDir, innerSignal = signal, workspace = cwd, override) {
    return { cwd: workspace, stateDir, signal: innerSignal, rpc: (argv, callback) => withRpc(backend, argv, { cwd: workspace, signal: innerSignal },
      rpc => override ? withModelOverride(rpc, { ...override, signal: innerSignal }, () => callback(rpc)) : callback(rpc)) };
  }

  async function runSession({ stateDir, cwd: workspace, backend, role, readOnly, resumeToken }, prompt, values) {
    if (await version(backend, signal) === null) throw new Error(`${backend} is not on PATH. Run /pi-bridge:setup for availability.`);
    const { model, thinking } = selectionFor(backend, values);
    if (role && (model !== undefined || thinking !== undefined)) {
      if (resumeToken) throw new Error('A named role keeps its original model configuration on resume. Start a new task to change it.');
      if (!model) throw new Error('Specify --model with --thinking to override a named role.');
      if (thinking === 'auto') throw new Error('Named OMP roles use an explicit thinking level with --model.');
    }
    const adapter = await load(backend);
    const ctx = context(backend, stateDir, signal, workspace, role ? undefined : { model, thinking });
    return adapter.run({ ...ctx, prompt, role, readOnly, resumeToken, model, thinking });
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
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { ...stateOptions, ...modelOptions } });
    if (positionals.length !== 1) throw new Error('Specify one session ID from /pi-bridge:sessions.');
    const prompt = await readPrompt(signal);
    if (!prompt.trim()) throw new Error('Pass the follow-up message on stdin.');
    const result = await withSession({ root: values['state-dir'], id: positionals[0], useSavedTarget: true }, async target => {
      const workspace = await realpath(target.cwd).catch(error => {
        if (error.code === 'ENOENT') throw new Error(`The saved worktree no longer exists: ${target.cwd}`);
        throw error;
      });
      if (workspace !== target.cwd) throw new Error(`The saved worktree path now resolves elsewhere: ${target.cwd}`);
      return runSession(target, prompt, values);
    });
    return resultText(result, values.json);
  }

  if (operation === 'models') {
    const { values, positionals } = parseArgs({ args, allowPositionals: true,
      options: { json: { type: 'boolean' }, limit: { type: 'string' } } });
    const backends = supported.includes(positionals[0]) ? [positionals.shift()] : supported;
    const query = positionals.join(' ').trim();
    if (!query) throw new Error('Enter a model name, ID, or provider to search. Example: /pi-bridge:models omp sonnet');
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
        ...models.map(item => `  ${item.id}${item.thinking?.length ? ` [${item.thinking.join(', ')}]` : item.reasoning ? ' [thinking]' : ''}`)].join('\n');
    }).join('\n\n');
  }

  if (operation !== 'task' && operation !== 'review') throw new Error(`Unknown command ${operation}. Run with --help.`);
  const review = operation === 'review';
  const { values } = parseArgs({ args, options: {
    ...stateOptions, ...backendsOptions, ...modelOptions, role: { type: 'string' },
    ...(review ? { base: { type: 'string' }, adversarial: { type: 'boolean' } } : {
      write: { type: 'boolean' }, resume: { type: 'string' },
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
  if (!backend && !review) throw new Error('task requires --backend pi or omp.');
  if (backend && !supported.includes(backend)) throw new Error(`Unknown backend ${backend}. Choose pi or omp.`);
  const input = await readPrompt(signal);
  const prompt = review ? await getReview({ cwd, base: values.base, focus: input.trim(), adversarial: values.adversarial, signal }) : input;
  if (review && prompt === null) {
    const text = 'No changes in the requested review scope.';
    return values.json ? JSON.stringify({ text }, null, 2) : text;
  }
  if (!prompt.trim()) throw new Error('Pass the delegated task on stdin.');
  if (!backend) backend = await version('pi', signal) === null ? 'omp' : 'pi';
  const readOnly = !values.write;
  const title = review ? `Review${values.base ? ` against ${values.base}` : ''}${values.adversarial ? ' (adversarial)' : ''}`
    : prompt.trim().split(/\r?\n/u, 1)[0].slice(0, 100).replace(/[\p{Cc}]/gu, ' ');
  const result = await withSession({ root: values['state-dir'], id: values.resume, cwd, backend, role, readOnly, title },
    target => runSession(target, prompt, values));
  return resultText(result, values.json);
}

const [operation = '--help', ...args] = process.argv.slice(2);
if (operation === '--help' || operation === '-h') {
  console.log(usage);
} else {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error('pi-bridge task timed out after 9 minutes.')), 9 * 60 * 1000);
  timeout.unref();
  function stop() { controller.abort(new Error('pi-bridge task cancelled.')); }
  for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(name, stop);
  process.stdout.on('error', stop);
  process.stdout.once('close', stop);
  try {
    console.log(await main(operation, args, controller.signal));
  } catch (error) {
    console.error(`pi-bridge: ${error.message}`);
    process.exitCode = 1;
  } finally {
    clearTimeout(timeout);
    for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.removeListener(name, stop);
  }
}
