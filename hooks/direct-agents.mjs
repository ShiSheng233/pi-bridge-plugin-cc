import { registerActivity, watchActivity } from './activity.mjs';

const backends = new Map([['pi-bridge:pi', 'pi'], ['pi-bridge:omp', 'omp']]);

async function targetFor($, event) {
  const name = event.subagentType;
  if (event.fork || event.isTeammate || event.workflow) return;
  const backend = backends.get(name);
  if (backend) {
    if (event.provider.plugin.split('@')[0] === $.plugin.name) return { backend };
    return;
  }
  if (event.provider.plugin !== 'project' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(name)) return;
  const relative = `.claude/agents/${name}.md`;
  const root = await $.session.root();
  let file = `${root}/${relative}`;
  let text = await $.fs.read(file).catch(() => undefined);
  if (text === undefined) {
    // An import lives at the Git root even when Claude started in a subdirectory.
    const parent = (await $.fs.ancestors({ names: [relative] })).at(-1);
    if (!parent) return;
    file = `${parent.dir}/${relative}`;
    text = await $.fs.read(file);
  }
  const metadata = text.match(/^---\n[\s\S]*?\n---\n\n<!-- pi-bridge role (.+) -->\n/u)?.[1];
  if (!metadata) return;
  const role = JSON.parse(metadata);
  if (!['pi', 'omp'].includes(role.backend) || !validRole(role.role)) throw new Error(`Invalid role in ${file}.`);
  return role;
}

function validRole(name) {
  return typeof name === 'string' && name.trim() === name && name.length > 0 && !/[\r\n\0]/u.test(name);
}

// Only the leading options are control data. Never interpret flags inside the assignment.
function assignment(text, target) {
  const options = new Map();
  let prompt = text;
  for (;;) {
    const flag = /^\s*(--[\w-]*)(?=\s|$)/u.exec(prompt);
    if (!flag) break;
    const key = flag[1];
    prompt = prompt.slice(flag[0].length).trimStart();
    if (key === '--') break;
    if (options.has(key)) throw new Error(`Duplicate option ${key}.`);
    if (key === '--write' || key === '--with-transcript') {
      options.set(key, true);
      continue;
    }
    if (!['--role', '--model', '--thinking', '--backend'].includes(key)) throw new Error(`Unknown option ${key}. Use -- before literal task text.`);
    const value = /^(?:'([^']*)'|"([^"]*)"|([^'"\s]\S*))(?=\s|$)/u.exec(prompt);
    const arg = value?.[1] ?? value?.[2] ?? value?.[3];
    if (!arg || arg.startsWith('--') || /[\0\r\n]/u.test(arg)) throw new Error(`Missing or invalid value for ${key}.`);
    options.set(key, arg);
    prompt = prompt.slice(value[0].length).trimStart();
  }
  if (!prompt.trim()) throw new Error('Pass a task after the pi-bridge options.');
  const backend = target.backend;
  if (options.has('--backend') && options.get('--backend') !== backend) throw new Error('The backend must match the selected agent.');
  const role = options.get('--role')?.replace(new RegExp(`^${backend}:`, 'u'), '') ?? target.role;
  if (role !== undefined && (!validRole(role) || /^(pi|omp):/u.test(role) || (target.role && target.role !== role))) {
    throw new Error('The role must match the selected agent.');
  }
  options.set('--backend', backend);
  if (role) options.set('--role', role);
  return { prompt, options };
}

function quote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function execute($, event, run, signal, activity) {
  const { prompt, options } = assignment(run.prompt, run.target);
  if (run.plan && options.has('--write')) throw new Error('Plan mode is read-only for pi-bridge.');
  if (run.background) options.set('--background', true);
  const owner = await $.session.id();
  const script = `${$.plugin.root}/scripts/pi-bridge-companion.mjs`;
  const file = `${run.data}/direct/${event.turnId}`;
  const args = ['node', quote(script), 'task', '--native', quote(file)];
  for (const [flag, value] of options) {
    args.push(flag);
    if (value !== true) args.push(quote(value));
  }
  const live = (await $.session.surfaces()).length > 0;
  const request = { owner, agentId: event.agentId, resume: run.resume, readOnly: run.plan, prompt, live };
  const claim = await $.fs.write(file, JSON.stringify(request), { ifVersion: 0 });
  if (!claim.isSet) throw new Error('This agent turn already started.');
  let finish;
  let completed = false;
  try {
    if (live) finish = watchActivity($, activity, event.agentId, run, options.get('--role'), `${file}.events`);
    const input = { command: args.join(' '), timeout: 600000, run_in_background: false,
      description: `Run ${run.target.backend} ${options.has('--write') ? 'with write access' : run.resume ? 'on the saved conversation' : 'read-only'}` };
    const call = await $.agent.call({ agentId: event.agentId, tool: 'Bash', input }, { signal });
    if (signal.aborted || call.result?.interrupted) throw new Error('Task cancelled.');
    if (call.deny !== undefined || call.isError) throw new Error(call.deny ?? call.text ?? 'Bash failed.');
    if (call.result.backgroundTaskId) {
      // Claude can move even a foreground Bash call to the background. Only observe it here.
      const watcher = $.process.spawn({ argv: ['node', script, 'wait-native', file] });
      let message = '';
      for (;;) {
        const chunk = await watcher.next();
        if (chunk.done) {
          if (chunk.value.code !== 0) throw new Error(message.trim() || 'Lost contact with the background task.');
          break;
        }
        if (chunk.value.stream === 'stderr') message += chunk.value.text;
      }
    }
    const result = JSON.parse(await $.fs.read(`${file}.result`));
    if (result.error !== undefined) throw new Error(result.error);
    if (typeof result.text !== 'string') throw new Error('The pi-bridge worker exited without a result.');
    completed = true;
    return result.sessionId ? `${result.text}\n\npi-bridge session: ${result.sessionId}` : result.text;
  } finally {
    if (finish) await finish(completed);
    await $.fs.remove(file);
    await $.fs.remove(`${file}.result`).catch(() => {});
    if (live) await $.fs.remove(`${file}.events`).catch(() => {});
  }
}

export function register(on, options) {
  const mode = options?.agent_execution ?? 'auto';
  if (mode === 'wrapper') return;
  const pending = new Map();
  const activity = { live: new Map(), history: new Map() };
  registerActivity(on, activity);
  on('agent.spawn', async ($, event, next) => {
    let target;
    try {
      target = await targetFor($, event);
    } catch (error) {
      return { deny: `pi-bridge: ${error.message}` };
    }
    if (!target) return next(event);
    const env = await $.process.hookEnv().catch(() => undefined);
    if (!env?.CLAUDE_PLUGIN_DATA) {
      return mode === 'direct' ? { deny: 'pi-bridge: Direct execution requires a plugin data directory.' } : next(event);
    }
    const result = await next(event);
    if (result.agentId) pending.set(result.agentId, { target, data: env.CLAUDE_PLUGIN_DATA, prompt: event.prompt, resume: Boolean(event.resume),
      toolId: event.tool_use_id, description: event.description, plan: event.permissionMode === 'plan', background: event.background });
    return result;
  });
  on('turn.step', async function* ($, event, next) {
    const run = pending.get(event.agentId);
    if (!run) return yield* next(event);
    pending.delete(event.agentId);
    let answer;
    try {
      answer = await execute($, event, run, next.signal, activity);
    } catch (error) {
      // Throwing out of a mod would make Claude run the wrapper and repeat the task.
      answer = `pi-bridge: ${error.message}`;
    }
    yield { kind: 'text', index: 0, text: answer };
    yield { kind: 'stop', stopReason: 'end_turn', usage: null };
    return { turnId: event.turnId, index: event.index, answer, toolUses: [], stopReason: 'end_turn', usage: null };
  });
}
