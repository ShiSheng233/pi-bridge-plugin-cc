#!/usr/bin/env node
/**
 * pi-bridge MCP server (stdio).
 *
 * Exposes the pi-bridge companion operations as MCP tools so Claude Code can
 * delegate to local Pi and Oh My Pi sessions without a Bash hop. The server
 * speaks newline-delimited JSON-RPC 2.0 (the MCP stdio transport), depends on
 * nothing outside this checkout, and delegates every backend run through the
 * companion's exported `runOperation` so sessions, owner context, cancellation
 * and transcripts share one implementation.
 *
 * Each task/resume/review run is persisted under `<state root>/mcp/jobs/` and
 * published as `pi-bridge://jobs/<id>/result` and `pi-bridge://jobs/<id>/log`
 * resources. The file store outlives the process, so the result is still
 * available (and @-mentionable) after the MCP server restarts.
 */
import { randomUUID } from 'node:crypto';
import { unwatchFile, watchFile } from 'node:fs';
import { appendFile, mkdir, readFile, readdir, realpath, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { McpTasks, MODERN_VERSION, ProtocolError, TASKS_EXTENSION, TASKS_VERSION, expired, relatedTask } from './mcp-tasks.mjs';
import { formatModel } from './models.mjs';
import { atomicWrite, listSessions, sessionId as sessionIdPattern, stateRoot } from './state.mjs';

export const SERVER_NAME = 'pi-bridge';
export const LATEST_PROTOCOL_VERSION = TASKS_VERSION;

const SUPPORTED_PROTOCOL_VERSIONS = [LATEST_PROTOCOL_VERSION, '2025-06-18', '2025-03-26', '2024-11-05'];
const TASK_EXTENSIONS = { [TASKS_EXTENSION]: {} };
const PROTOCOL_VERSION = 'io.modelcontextprotocol/protocolVersion';
const CLIENT_CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities';
const MAX_JOBS = 200;
const MAX_RESOURCE_JOBS = 50;
const JOB_ID = /^[0-9a-z-]+$/u;
const RESOURCE_URI = /^pi-bridge:\/\/jobs\/([0-9a-z-]+)\/(result|log)$/u;

const pluginVersion = await readFile(new URL('../.claude-plugin/plugin.json', import.meta.url), 'utf8')
  .then(text => JSON.parse(text).version ?? '0.0.0')
  .catch(() => '0.0.0');

const serverInfo = { name: SERVER_NAME, version: pluginVersion };
const instructions = 'Delegate coding work to the local Pi and Oh My Pi CLIs. Use pi_bridge_task for a new delegation, pi_bridge_review for a read-only review of Git changes, and pi_bridge_sessions to find saved conversations. Continue a run with pi_bridge_resume using the pi-bridge session ID in its result. Delegations are read-only unless write=true.';

export { stateRoot };

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

function parseJsonObject(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function titleFrom(text) {
  return String(text ?? '').trim().split(/\r?\n/u, 1)[0].slice(0, 100).replace(/[\p{Cc}]/gu, ' ');
}

function jobIdOf(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    const candidate = value.jobId ?? value.id;
    if (typeof candidate === 'string') return candidate;
  }
  return undefined;
}

function sessionText(sessions) {
  return sessions.map(item => `${item.id}  ${item.backend}${item.role ? `:${item.role}` : ''}  ${item.readOnly ? 'read-only' : 'write enabled'}  ${item.updatedAt}\n  ${item.cwd}${item.title ? ` — ${item.title}` : ''}`).join('\n') || 'No matching pi-bridge sessions.';
}

function modelText(catalogs) {
  return catalogs.map(({ backend, count, models, error }) => {
    if (error) return `${backend}: ${error}`;
    return [`${backend}: ${count} matching model(s)${count > models.length ? ` (showing ${models.length})` : ''}`,
      ...models.map(item => `  ${formatModel(item)}`)].join('\n');
  }).join('\n\n') || 'No matching models.';
}

const sessionIdField = {
  type: 'string',
  description: 'Claude Code session UUID. Written authoritatively by the pi-bridge hooks; also used to scope owner state and plan-mode read-only enforcement.',
};

const cwdField = {
  type: 'string',
  description: 'Working directory for this run. Written authoritatively by the pi-bridge hooks (for example after /cd); defaults to the MCP server launch directory.',
};

const backendField = {
  type: 'string',
  enum: ['pi', 'omp'],
  description: 'Local backend CLI: pi or omp. When omitted, the server asks the client (if it supports elicitation) or lets the companion choose the default.',
};

const modelField = { type: 'string', description: 'Exact provider/model ID to run this delegation with.' };
const thinkingField = { type: 'string', description: 'Thinking effort level advertised by the selected model.' };

const backgroundField = {
  type: 'boolean',
  description: 'Return immediately with the registered job ID and result/log resource URIs while the backend keeps running. Cancel with /pi-bridge:cancel JOB_ID.',
};
const withTranscriptField = {
  type: 'boolean',
  description: 'Include a summary of the current Claude Code conversation as context. Never sent unless true.',
};

export const tools = [
  {
    name: 'pi_bridge_task',
    execution: { taskSupport: 'optional' },
    title: 'Delegate a task to Pi or Oh My Pi',
    description: 'Run a delegated coding task with a local Pi or OMP CLI in the current workspace. Read-only by default: set write=true only when the user explicitly authorized edits. The result includes the pi-bridge session ID that continues the conversation later.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: sessionIdField,
        cwd: cwdField,
        prompt: { type: 'string', description: 'The complete delegated task: goal, constraints, relevant files and acceptance conditions.' },
        backend: backendField,
        role: { type: 'string', description: 'Named backend specialist role, as listed by `/pi-bridge:agents list` for that backend.' },
        resume: { type: 'string', description: 'pi-bridge session ID to continue. Keeps the original backend, role, worktree and write mode; prefer pi_bridge_resume for follow-ups.' },
        write: { type: 'boolean', description: 'Allow the backend to edit files. Requires explicit user authorization; plan mode keeps the run read-only.' },
        withTranscript: withTranscriptField,
        background: backgroundField,
        model: modelField,
        thinking: thinkingField,
      },
      required: ['prompt'],
      additionalProperties: false,
    },
    annotations: { title: 'Delegate a task to Pi or Oh My Pi', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  {
    name: 'pi_bridge_resume',
    execution: { taskSupport: 'optional' },
    title: 'Continue a pi-bridge conversation',
    description: 'Continue a saved Pi or OMP conversation by ID. The companion restores the original backend, specialist, worktree and write mode, so no mode field is accepted.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: sessionIdField,
        cwd: cwdField,
        prompt: { type: 'string', description: 'The follow-up message for the saved conversation.' },
        resume: { type: 'string', description: 'pi-bridge session ID returned by an earlier task or review.' },
        model: modelField,
        thinking: thinkingField,
        background: backgroundField,
      },
      required: ['prompt', 'resume'],
      additionalProperties: false,
    },
    annotations: { title: 'Continue a pi-bridge conversation', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  {
    name: 'pi_bridge_sessions',
    title: 'Find pi-bridge sessions',
    description: 'List saved Pi and OMP conversations from this or earlier Claude Code sessions. Metadata only: no backend process runs.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: sessionIdField,
        cwd: cwdField,
        query: { type: 'string', description: 'Text filter matched against session ID, worktree, backend, role and saved title.' },
        all: { type: 'boolean', description: 'Include sessions from other working directories.' },
        backend: backendField,
        limit: { type: 'integer', minimum: 1, maximum: 1000, description: 'Maximum sessions to return. Defaults to 20.' },
      },
      additionalProperties: false,
    },
    annotations: { title: 'Find pi-bridge sessions', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'pi_bridge_review',
    execution: { taskSupport: 'optional' },
    title: 'Review Git changes with Pi or Oh My Pi',
    description: 'Ask a local Pi or OMP backend to review the current Git changes in read-only mode. The backend gets staged, unstaged and untracked change data; the run cannot edit files.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: sessionIdField,
        cwd: cwdField,
        focus: { type: 'string', description: 'Optional review focus, e.g. a risk area or specific finding to verify.' },
        backend: backendField,
        role: { type: 'string', description: 'Named backend specialist as BACKEND:ROLE, or ROLE together with backend.' },
        base: { type: 'string', description: 'Review the working tree against the merge base of HEAD and this ref.' },
        adversarial: { type: 'boolean', description: 'Focus on assumptions, failure paths and recovery behavior.' },
        model: modelField,
        thinking: thinkingField,
        background: backgroundField,
      },
      additionalProperties: false,
    },
    annotations: { title: 'Review Git changes with Pi or Oh My Pi', readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: 'pi_bridge_models',
    title: 'Search Pi and Oh My Pi models',
    description: 'Search the configured Pi and OMP model catalogs by name, ID or provider. Returns exact provider/model IDs for pi_bridge_task, pi_bridge_resume and pi_bridge_review.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: sessionIdField,
        cwd: cwdField,
        query: { type: 'string', description: 'Model name, ID, provider or Pi label to search for.' },
        backend: backendField,
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Maximum matches per backend. Defaults to 20.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    annotations: { title: 'Search Pi and Oh My Pi models', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

const plainTools = tools.map(({ execution, ...tool }) => tool);

function validate(schema, args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw new ProtocolError(-32602, 'Tool arguments must be an object.');
  }
  for (const key of Object.keys(args)) {
    if (!(key in schema.properties)) throw new ProtocolError(-32602, `Unknown argument '${key}'.`);
  }
  for (const [key, spec] of Object.entries(schema.properties)) {
    const value = args[key];
    if (value === undefined) {
      if (schema.required?.includes(key)) throw new ProtocolError(-32602, `Missing required argument '${key}'.`);
      continue;
    }
    if (spec.type === 'string') {
      if (typeof value !== 'string') throw new ProtocolError(-32602, `Argument '${key}' must be a string.`);
      if (!value.trim()) throw new ProtocolError(-32602, `Argument '${key}' must not be empty.`);
    } else if (spec.type === 'boolean') {
      if (typeof value !== 'boolean') throw new ProtocolError(-32602, `Argument '${key}' must be a boolean.`);
    } else if (spec.type === 'integer') {
      if (!Number.isInteger(value)) throw new ProtocolError(-32602, `Argument '${key}' must be an integer.`);
      if (spec.minimum !== undefined && value < spec.minimum) throw new ProtocolError(-32602, `Argument '${key}' must be at least ${spec.minimum}.`);
      if (spec.maximum !== undefined && value > spec.maximum) throw new ProtocolError(-32602, `Argument '${key}' must be at most ${spec.maximum}.`);
    }
    if (spec.enum && !spec.enum.includes(value)) throw new ProtocolError(-32602, `Argument '${key}' must be one of: ${spec.enum.join(', ')}.`);
  }
  return args;
}

class JobStore {
  constructor(root) {
    this.dir = join(stateRoot(root), 'mcp', 'jobs');
  }

  async begin(record) {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const job = {
      id: record.id ?? `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`,
      status: 'running',
      createdAt: new Date().toISOString(),
      ...record,
    };
    await this.save(job);
    await this.log(job.id, `started${job.owner ? ` owner=${job.owner}` : ''}${job.title ? ` title=${JSON.stringify(job.title)}` : ''}`);
    return job;
  }

  async save(job) {
    await atomicWrite(join(this.dir, `${job.id}.json`), JSON.stringify(job, null, 2));
  }

  async load(id) {
    try {
      return JSON.parse(await readFile(join(this.dir, `${id}.json`), 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    }
  }

  async requestCancellation(job) {
    await writeFile(join(this.dir, `${job.id}.cancel`), '', { mode: 0o600 });
  }

  watchCancellation(job, cancel) {
    const path = join(this.dir, `${job.id}.cancel`);
    const listener = stat => { if (stat.nlink) cancel(); };
    watchFile(path, { interval: 250, persistent: false }, listener);
    return () => unwatchFile(path, listener);
  }

  async log(id, text) {
    await appendFile(join(this.dir, `${id}.log`), `${text}\n`, { mode: 0o600 }).catch(() => {});
  }

  async finish(job, patch) {
    Object.assign(job, patch, { finishedAt: new Date().toISOString() });
    await this.save(job);
    await this.log(job.id, `${job.status}${job.error ? `: ${job.error}` : ''}`);
    if (job.task) await unlink(join(this.dir, `${job.id}.cancel`)).catch(() => {});
    await this.prune();
  }

  async prune() {
    const names = (await readdir(this.dir).catch(() => [])).filter(name => name.endsWith('.json'));
    if (names.length <= MAX_JOBS) return;
    const records = await Promise.all(names.map(async name => {
      try {
        const job = JSON.parse(await readFile(join(this.dir, name), 'utf8'));
        if (job.task && !expired(job)) return undefined;
        return { name, createdAt: String(job.createdAt ?? '') };
      } catch {
        return { name, createdAt: '' };
      }
    })).then(records => records.filter(Boolean));
    records.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
    for (const { name } of records.slice(0, names.length - MAX_JOBS)) {
      await unlink(join(this.dir, name)).catch(() => {});
      await unlink(join(this.dir, name.replace(/\.json$/u, '.log'))).catch(() => {});
    }
  }

  async list() {
    const names = await readdir(this.dir).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const jobs = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      try {
        jobs.push(JSON.parse(await readFile(join(this.dir, name), 'utf8')));
      } catch {
        // A torn record is replaced by the next run of that job; skip it.
      }
    }
    return jobs.sort((left, right) => String(right.createdAt ?? '').localeCompare(String(left.createdAt ?? '')));
  }

  async read(id, part) {
    if (!JOB_ID.test(id)) throw new ProtocolError(-32602, `Invalid pi-bridge resource ID '${id}'.`);
    const job = await this.load(id);
    if (!job) throw new ProtocolError(-32602, `Unknown pi-bridge resource 'pi-bridge://jobs/${id}/${part}'.`);
    if (part === 'result') {
      if (typeof job.result === 'string') return job.result;
      if (job.error) return `${job.status}: ${job.error}`;
      return `${job.status}: no result recorded yet.`;
    }
    return readFile(join(this.dir, `${id}.log`), 'utf8').catch(() => `${job.operation} ${job.status}: no log recorded.`);
  }
}

let companionModule;
let jobsModule;

export function createMcpServer(options = {}) {
  const root = stateRoot(options.root);
  const store = options.store ?? new JobStore(root);
  const write = options.write ?? (frame => {
    try {
      process.stdout.write(`${JSON.stringify(frame)}\n`);
    } catch {
      // A closed client is handled by the read loop; losing a frame is fine.
    }
  });
  const jobs = options.jobs ?? {
    load: () => jobsModule ??= import('./jobs.mjs').catch(() => ({})),
  };
  const listSessionsImpl = options.listSessions ?? listSessions;
  const defaultBackend = ['pi', 'omp'].includes(options.defaultBackend) ? options.defaultBackend : undefined;

  const calls = new Map();
  const pending = new Map();
  const backgroundControllers = new Set();
  const backgroundRuns = new Set();
  const toolsByName = new Map(tools.map(tool => [tool.name, tool]));
  const subscriptions = new Map();
  const tasks = new McpTasks(store, notify, resourcesChanged);

  let initialized = false;
  let legacyTasks = false;
  let clientCapabilities = {};
  let requestSeq = 0;
  let progressSeq = 0;
  let buffer = '';

  async function jobsApi() {
    if (typeof jobs.load === 'function') return jobs.load();
    return jobs;
  }

  function notify(method, params) {
    write({ jsonrpc: '2.0', method, params });
  }

  function resourcesChanged(modern) {
    if (!modern) notify('notifications/resources/list_changed', {});
    for (const _meta of subscriptions.values()) notify('notifications/resources/list_changed', { _meta });
  }

  async function listen(params, { id, signal }) {
    const _meta = { 'io.modelcontextprotocol/subscriptionId': id };
    const notifications = {};
    if (params.notifications?.resourcesListChanged === true) {
      subscriptions.set(id, _meta);
      notifications.resourcesListChanged = true;
    }
    notify('notifications/subscriptions/acknowledged', { _meta, notifications });
    await new Promise(resolvePromise => signal.addEventListener('abort', resolvePromise, { once: true }));
    subscriptions.delete(id);
    return { _meta };
  }

  function request(method, params, signal) {
    const id = `pi-bridge-${++requestSeq}`;
    return new Promise((resolvePromise, rejectPromise) => {
      if (signal?.aborted) {
        rejectPromise(signal.reason ?? new Error('pi-bridge request cancelled.'));
        return;
      }
      const onAbort = () => {
        pending.delete(id);
        rejectPromise(signal.reason ?? new Error('pi-bridge request cancelled.'));
      };
      const finish = value => {
        signal?.removeEventListener('abort', onAbort);
        return value;
      };
      pending.set(id, {
        resolve: value => { finish(); resolvePromise(value); },
        reject: error => { finish(); rejectPromise(error); },
      });
      signal?.addEventListener('abort', onAbort, { once: true });
      write({ jsonrpc: '2.0', id, method, params });
    });
  }

  function metaOwner(meta) {
    if (!meta || typeof meta !== 'object') return undefined;
    for (const key of ['pi-bridge/sessionId', 'sessionId', 'claude/sessionId']) {
      const value = typeof meta[key] === 'string' ? meta[key].trim() : '';
      if (sessionIdPattern.test(value)) return value;
    }
    return undefined;
  }

  function ownerFor(args, meta) {
    const declared = typeof args.sessionId === 'string' ? args.sessionId.trim() : '';
    if (sessionIdPattern.test(declared)) return declared;
    return metaOwner(meta) ?? nonEmpty(process.env.CLAUDE_CODE_SESSION_ID) ?? nonEmpty(process.env.PI_BRIDGE_CC_SESSION_ID);
  }

  async function contextFor(owner) {
    if (!owner) return {};
    const api = await jobsApi();
    if (typeof api.ownerContext !== 'function') return {};
    try {
      const context = await api.ownerContext({ root, owner });
      return context && typeof context === 'object' ? context : {};
    } catch {
      // No recorded owner state (or an older state layout) means no overrides.
      return {};
    }
  }

  async function recordSession(owner, sessionId) {
    if (!owner || !sessionId) return;
    const api = await jobsApi();
    if (typeof api.updateOwner !== 'function') return;
    await api.updateOwner({ root, owner, sessionIds: [sessionId] }).catch(() => {});
  }

  function planReadOnly(context) {
    return context?.readOnly === true || process.env.PI_BRIDGE_CC_READ_ONLY === '1';
  }

  async function resolveRunOperation() {
    if (typeof options.runOperation === 'function') return options.runOperation;
    companionModule ??= import('./pi-bridge-companion.mjs').catch(error => {
      throw new Error(`Could not load the pi-bridge companion: ${messageOf(error)}`);
    });
    const module = await companionModule;
    if (typeof module.runOperation !== 'function') {
      throw new Error('The pi-bridge companion does not export runOperation. Reinstall or update the plugin scripts.');
    }
    return module.runOperation;
  }

  async function workspace(requested) {
    const directory = typeof requested === 'string' && requested.trim() ? requested.trim() : process.cwd();
    return realpath(directory).catch(error => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw new Error(`The requested working directory does not exist: ${directory}`);
      throw error;
    });
  }

  function progressReporter(progressToken, job, signal) {
    return info => {
      const update = typeof info === 'string' ? { message: info } : (info ?? {});
      const progress = Number.isFinite(update.progress) ? update.progress : ++progressSeq;
      const total = Number.isFinite(update.total) ? update.total : undefined;
      const message = update.message ? String(update.message) : undefined;
      const jobId = jobIdOf(update.jobId);
      if (signal.aborted) return;
      if (jobId && job) job.jobId = jobId;
      if (job?.task && message) {
        job.progress = message;
        job.updatedAt = new Date().toISOString();
      }
      if (job) {
        const detail = [message ?? `progress ${progress}${total !== undefined ? `/${total}` : ''}`,
          jobId ? `job=${jobId}` : undefined].filter(Boolean).join(' ');
        void store.log(job.id, `${new Date().toISOString()} ${detail}`);
      }
      if (progressToken === undefined || job?.task?.modern) return;
      notify('notifications/progress', {
        ...(job?.task ? { _meta: relatedTask(job.task.taskId) } : {}),
        progressToken,
        progress,
        ...(total !== undefined ? { total } : {}),
        ...(message ? { message } : {}),
      });
    };
  }

  function shapeDelegation(output) {
    const parsed = parseJsonObject(output);
    if (!parsed) return { text: output, structured: undefined };
    const text = typeof parsed.text === 'string' ? parsed.text : output;
    const sessionLine = parsed.sessionId ? `\n\npi-bridge session: ${parsed.sessionId}` : '';
    return {
      text: `${text}${sessionLine}`,
      structured: {
        backend: parsed.backend ?? null,
        role: parsed.role ?? null,
        sessionId: parsed.sessionId ?? null,
        text,
      },
    };
  }

  function toolResult({ text, structured }) {
    return {
      content: [{ type: 'text', text: text || '(no output)' }],
      ...(structured ? { structuredContent: structured } : {}),
    };
  }

  async function runJob({ operation, title, owner, backend, role, readOnly, context, planNote = '', background = false }, work) {
    const { task, signal, progressToken, modern } = context;
    const detach = !task && background;
    if (detach && !owner) throw new Error('Background delegation needs a Claude Code session with job tracking; run it in the foreground instead.');
    const fields = { operation, title: title || undefined, owner: owner ?? null, backend: backend ?? null, role: role ?? null, readOnly: readOnly ?? null };
    const job = task ? Object.assign(task.job, fields) : await store.begin(fields);
    const controller = detach ? new AbortController() : undefined;
    if (controller) backgroundControllers.add(controller);
    const runSignal = controller?.signal ?? signal;
    const onProgress = progressReporter(detach ? undefined : progressToken, job, runSignal);
    const started = detach ? Promise.withResolvers() : undefined;
    const execute = (async () => {
      try {
        runSignal.throwIfAborted();
        const shaped = shapeDelegation(await work({ onProgress, signal: runSignal, background: detach || Boolean(task),
          onJobStarted: value => {
            const jobId = jobIdOf(value);
            if (jobId) {
              job.jobId = jobId;
              started?.resolve(jobId);
            }
          } }));
        runSignal.throwIfAborted();
        if (planNote) shaped.text += planNote;
        const sessionId = shaped.structured?.sessionId ?? undefined;
        Object.assign(job, {
          sessionId: sessionId ?? null,
          backend: shaped.structured?.backend ?? job.backend,
          role: shaped.structured?.role ?? job.role,
        });
        if (!task) await store.finish(job, { status: 'completed', result: shaped.text });
        await recordSession(owner, sessionId);
        if (!task) resourcesChanged(modern);
        return toolResult(shaped);
      } catch (error) {
        if (task) throw error;
        await store.finish(job, {
          status: runSignal.aborted ? 'cancelled' : 'failed',
          error: messageOf(error),
        }).catch(() => {});
        resourcesChanged(modern);
        throw error;
      } finally {
        if (controller) backgroundControllers.delete(controller);
      }
    })();
    if (!detach) return execute;
    backgroundRuns.add(execute);
    execute.then(() => backgroundRuns.delete(execute), () => backgroundRuns.delete(execute));
    const settled = execute.then(() => { throw new Error(`pi-bridge ${operation} finished before its job registration was reported.`); });
    const jobId = await Promise.race([started.promise, settled]);
    return backgroundToolResult(job, jobId);
  }

  function backgroundToolResult(job, jobId) {
    const uris = { result: `pi-bridge://jobs/${job.id}/result`, log: `pi-bridge://jobs/${job.id}/log` };
    const text = [
      `pi-bridge ${job.operation} started in the background.`,
      `job: ${jobId}`,
      `result: ${uris.result}`,
      `log: ${uris.log}`,
      'Read the result or log resource when it finishes; cancel with /pi-bridge:cancel JOB_ID.',
    ].join('\n');
    return toolResult({
      text,
      structured: { jobId, background: true, resourceUris: uris, sessionId: null, backend: job.backend, role: job.role, text },
    });
  }

  async function elicitTaskChoices({ backend, write, background }, context) {
    const { task, modern, signal, inputResponses } = context;
    const needBackend = backend === undefined;
    const needWrite = write === undefined;
    const needBackground = background === undefined;
    if (!needBackend && !needWrite && !needBackground) return { backend, write, background };
    const properties = {};
    if (needBackend) {
      properties.backend = {
        type: 'string',
        title: 'Backend',
        description: 'Local CLI that runs the delegated task.',
        enum: ['pi', 'omp'],
        enumNames: ['Pi', 'Oh My Pi'],
      };
    }
    if (needWrite) {
      properties.write = {
        type: 'boolean',
        title: 'Write access',
        description: 'Allow the backend to edit files in this workspace. Leave off for analysis.',
        default: false,
      };
    }
    if (needBackground) {
      properties.background = {
        type: 'boolean',
        title: 'Run in background',
        description: 'Return immediately with the job and resource links while the backend keeps running; cancel from /pi-bridge:status.',
        default: false,
      };
    }
    const message = needBackend ? 'Which local backend should run this delegated task?'
      : needWrite ? 'Should this delegated task be allowed to edit files?'
        : 'Run this delegated task in the background?';
    let response;
    try {
      const params = { mode: 'form', message, requestedSchema: { type: 'object', properties, required: Object.keys(properties) } };
      if (task) response = await tasks.elicit(task.job, params, signal, request);
      else if (modern) {
        if (!inputResponses?.choices) return { resultType: 'input_required', inputRequests: { choices: { method: 'elicitation/create', params } } };
        response = inputResponses.choices;
      } else response = await request('elicitation/create', params, signal);
    } catch (error) {
      if (signal.aborted) throw error;
      return { backend, write, background };
    }
    if (response?.action === 'cancel') throw new Error('Delegation setup was dismissed. Call again with backend, write and background set explicitly.');
    if (response?.action === 'accept') {
      if (needBackend && ['pi', 'omp'].includes(response.content?.backend)) backend = response.content.backend;
      if (needWrite && typeof response.content?.write === 'boolean') write = response.content.write;
      if (needBackground && typeof response.content?.background === 'boolean') background = response.content.background;
    }
    return { backend, write, background };
  }

  async function delegate(operation, args, { cwd, prompt, signal, owner, readOnly, onProgress, onJobStarted, background = false }) {
    const run = await resolveRunOperation();
    return run(operation, args, {
      cwd, prompt, signal, owner, readOnly, onProgress, onJobStarted, background,
    });
  }


  async function runTask(args, context) {
    const owner = ownerFor(args, context.meta);
    const info = await contextFor(owner);
    let backend = args.backend ?? (args.role || args.resume ? undefined : defaultBackend);
    let write = args.write;
    let background = context.task ? true : args.background;
    const elicitation = context.capabilities.elicitation;
    if (elicitation && (elicitation.form || !elicitation.url)) {
      const choices = await elicitTaskChoices({ backend, write, background }, context);
      if (choices.resultType === 'input_required') return choices;
      ({ backend, write, background } = choices);
    }
    const restricted = planReadOnly(info);
    const readOnly = restricted ? true : write !== true;
    const cli = ['--json'];
    if (backend) cli.push('--backend', backend);
    if (args.role) cli.push('--role', args.role);
    if (!readOnly) cli.push('--write');
    if (args.resume) cli.push('--resume', args.resume);
    if (args.model) cli.push('--model', args.model);
    if (args.thinking) cli.push('--thinking', args.thinking);
    if (args.withTranscript) cli.push('--with-transcript');
    const planNote = restricted && write === true
      ? '\n\npi-bridge: plan mode keeps this delegation read-only.'
      : '';
    return runJob({
      operation: 'task', title: titleFrom(args.prompt), owner, backend: backend ?? null, role: args.role ?? null, readOnly,
      context, planNote, background: background === true,
    }, async run => delegate('task', cli, {
      cwd: await workspace(args.cwd), prompt: args.prompt, owner, readOnly, ...run,
    }));
  }

  async function runResume(args, context) {
    const cli = ['--json', args.resume];
    if (args.model) cli.push('--model', args.model);
    if (args.thinking) cli.push('--thinking', args.thinking);
    const owner = ownerFor(args, context.meta);
    return runJob({
      operation: 'resume', title: `Resume ${args.resume}`, owner, backend: null, role: null, readOnly: null,
      context, background: args.background === true,
    }, async run => delegate('resume', cli, {
      cwd: await workspace(args.cwd), prompt: args.prompt, owner, ...run,
    }));
  }

  async function runReview(args, context) {
    let role = args.role;
    if (role && !role.includes(':')) {
      if (!args.backend) throw new Error('A review role without a backend prefix needs backend=pi or backend=omp.');
      role = `${args.backend}:${role}`;
    }
    const backend = args.backend ?? (role ? undefined : defaultBackend);
    const cli = ['--json'];
    if (backend) cli.push('--backend', backend);
    if (role) cli.push('--role', role);
    if (args.base) cli.push('--base', args.base);
    if (args.adversarial) cli.push('--adversarial');
    if (args.model) cli.push('--model', args.model);
    if (args.thinking) cli.push('--thinking', args.thinking);
    const owner = ownerFor(args, context.meta);
    return runJob({
      operation: 'review',
      title: `Review${args.base ? ` against ${args.base}` : ''}${args.adversarial ? ' (adversarial)' : ''}`,
      owner, backend: backend ?? role?.split(':', 1)[0] ?? null, role, readOnly: true,
      context,
      background: args.background ?? (options.reviewExecution === 'background'),
    }, async run => delegate('review', cli, {
      cwd: await workspace(args.cwd), prompt: args.focus ?? '', owner, readOnly: true, ...run,
    }));
  }

  async function runSessions(args) {
    const sessions = await listSessionsImpl({
      root: options.root,
      cwd: await workspace(args.cwd),
      all: args.all === true,
      backend: args.backend,
      query: args.query,
      limit: args.limit ?? 20,
    });
    return toolResult({ text: sessionText(sessions), structured: { sessions } });
  }

  async function runModels(args, context) {
    const cli = ['--json'];
    if (args.backend) cli.push(args.backend);
    if (args.limit !== undefined) cli.push('--limit', String(args.limit));
    cli.push(args.query);
    const owner = ownerFor(args, context.meta);
    const output = await delegate('models', cli, {
      cwd: await workspace(args.cwd), prompt: '', signal: context.signal, owner,
      onProgress: progressReporter(context.progressToken, undefined, context.signal),
    });
    const parsed = parseJsonObject(output);
    const catalogs = parsed?.catalogs ?? [];
    return toolResult({ text: modelText(catalogs), structured: { catalogs } });
  }

  async function callTool(name, args, context) {
    switch (name) {
      case 'pi_bridge_task': return runTask(args, context);
      case 'pi_bridge_resume': return runResume(args, context);
      case 'pi_bridge_sessions': return runSessions(args);
      case 'pi_bridge_review': return runReview(args, context);
      case 'pi_bridge_models': return runModels(args, context);
      default: throw new ProtocolError(-32602, `Unknown tool '${name}'.`);
    }
  }

  async function resourcesList() {
    const entries = [];
    for (const job of (await store.list()).slice(0, MAX_RESOURCE_JOBS)) {
      const label = job.title ? `${job.operation}: ${job.title}` : job.operation;
      const status = job.status;
      entries.push({
        uri: `pi-bridge://jobs/${job.id}/result`,
        name: `${label} (${status})`,
        description: `pi-bridge ${job.operation} result${job.backend ? ` from ${job.backend}` : ''}${job.sessionId ? `; session ${job.sessionId}` : ''}${job.jobId ? `; job ${job.jobId}` : ''}${job.owner ? `; owner ${job.owner.slice(0, 8)}` : ''}.`,
        mimeType: 'text/plain',
      });
      entries.push({
        uri: `pi-bridge://jobs/${job.id}/log`,
        name: `${label} (log)`,
        description: `pi-bridge ${job.operation} progress log (${status})${job.jobId ? `; job ${job.jobId}` : ''}.`,
        mimeType: 'text/plain',
      });
    }
    return { resources: entries };
  }

  async function resourcesRead(uri) {
    const match = typeof uri === 'string' ? RESOURCE_URI.exec(uri) : null;
    if (!match) throw new ProtocolError(-32602, `Unknown resource URI '${uri}'.`);
    const text = await store.read(match[1], match[2]);
    return { contents: [{ uri, mimeType: 'text/plain', text }] };
  }

  async function initialize(params) {
    clientCapabilities = params?.capabilities && typeof params.capabilities === 'object' ? params.capabilities : {};
    const requested = params?.protocolVersion;
    const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : LATEST_PROTOCOL_VERSION;
    legacyTasks = protocolVersion === TASKS_VERSION;
    return {
      protocolVersion,
      capabilities: {
        ...(legacyTasks ? { tasks: { list: {}, cancel: {}, requests: { tools: { call: {} } } } } : {}),
        tools: { listChanged: false },
        resources: { subscribe: false, listChanged: true },
        elicitation: {},
        logging: {},
      },
      serverInfo, instructions,
    };
  }

  async function dispatch(method, params, context) {
    const { modern, capabilities, meta } = context;
    if (!modern && !initialized && method !== 'initialize' && method !== 'ping') throw new ProtocolError(-32002, 'Server not initialized.');
    const extension = capabilities.extensions?.[TASKS_EXTENSION];
    const hasExtension = extension !== null && typeof extension === 'object' && !Array.isArray(extension);
    if (modern && !hasExtension && (['tasks/get', 'tasks/cancel', 'tasks/update'].includes(method) ||
      (method === 'subscriptions/listen' && params.notifications?.taskIds))) {
      throw new ProtocolError(-32021, 'Missing required client capability', { requiredCapabilities: { extensions: TASK_EXTENSIONS } });
    }
    switch (method) {
      case 'initialize': return initialize(params);
      case 'ping': return {};
      case 'server/discover':
        if (modern) return {
          supportedVersions: [MODERN_VERSION], instructions,
          capabilities: { tools: {}, resources: { listChanged: true }, extensions: TASK_EXTENSIONS },
        };
        break;
      case 'subscriptions/listen':
        if (modern) return listen(params, context);
        break;
      case 'tools/list': return { tools: !modern && legacyTasks ? tools : plainTools };
      case 'tools/call': {
        const tool = toolsByName.get(params?.name);
        if (!tool) throw new ProtocolError(-32602, `Unknown tool '${params?.name}'.`);
        const requested = !modern && legacyTasks && params.task !== undefined;
        if (requested && !tool.execution) throw new ProtocolError(-32601, `Tool '${tool.name}' does not support tasks.`);
        const args = validate(tool.inputSchema, params?.arguments ?? {});
        const native = modern && hasExtension && tool.execution &&
          (args.background ?? (tool.name !== 'pi_bridge_review' || options.reviewExecution !== 'wait'));
        if (requested || native) {
          return tasks.start({
            operation: tool.name.slice('pi_bridge_'.length), owner: ownerFor(args, meta),
            modern, task: requested ? params.task : undefined, signal: context.signal,
          }, task => callTool(tool.name, args, { ...context, task, signal: task.signal }));
        }
        try {
          return await callTool(tool.name, args, context);
        } catch (error) {
          if (error instanceof ProtocolError) throw error;
          return { content: [{ type: 'text', text: messageOf(error) }], isError: true };
        }
      }
      case 'tasks/get':
      case 'tasks/result':
      case 'tasks/list':
      case 'tasks/update':
      case 'tasks/cancel':
        if (modern ? method !== 'tasks/list' && method !== 'tasks/result' : legacyTasks && method !== 'tasks/update') {
          return tasks.dispatch(method, params, { modern, owner: metaOwner(meta), signal: context.signal });
        }
        break;
      case 'resources/list': return resourcesList();
      case 'resources/read': return resourcesRead(params?.uri);
      case 'resources/templates/list': return { resourceTemplates: [] };
      case 'logging/setLevel': return {};
    }
    throw new ProtocolError(-32601, `Method not found: ${method}`);
  }

  function errorFrame(id, code, message, data) {
    return { jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data ? { data } : {}) } };
  }

  async function receive(message) {
    if (Array.isArray(message)) {
      await Promise.all(message.map(item => receive(item)));
      return;
    }
    if (!message || typeof message !== 'object') {
      write(errorFrame(null, -32600, 'Invalid request.'));
      return;
    }
    const { id, method, params } = message;
    if (method === undefined) {
      const entry = id !== undefined ? pending.get(id) : undefined;
      if (!entry) return;
      pending.delete(id);
      if (message.error) entry.reject(new Error(message.error.message ?? 'MCP request failed.'));
      else entry.resolve(message.result);
      return;
    }
    if (id === undefined || id === null) {
      if (method === 'notifications/initialized') {
        initialized = true;
      } else if (method === 'notifications/cancelled') {
        calls.get(params?.requestId)?.abort(new Error('pi-bridge request cancelled.'));
      }
      return;
    }
    const controller = new AbortController();
    calls.set(id, controller);
    try {
      const meta = params?._meta;
      const revision = meta?.[PROTOCOL_VERSION];
      const modern = revision !== undefined || meta?.[CLIENT_CAPABILITIES] !== undefined || method === 'server/discover';
      if (revision !== undefined && revision !== MODERN_VERSION) {
        throw new ProtocolError(-32022, 'Unsupported protocol version', { supported: [MODERN_VERSION], requested: revision });
      }
      const capabilities = modern ? meta?.[CLIENT_CAPABILITIES] : clientCapabilities;
      if (modern && (!revision || !capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities))) {
        throw new ProtocolError(-32602, 'Missing MCP protocol version or client capabilities.');
      }
      const result = await dispatch(method, params, { id, signal: controller.signal, meta, modern, capabilities,
        progressToken: meta?.progressToken, inputResponses: params?.inputResponses });
      if (modern) {
        result.resultType ??= 'complete';
        result._meta = { 'io.modelcontextprotocol/serverInfo': serverInfo, ...result._meta };
      }
      write({ jsonrpc: '2.0', id, result });
    } catch (error) {
      if (error instanceof ProtocolError) {
        write(errorFrame(id, error.code, error.message, error.data));
      } else if (controller.signal.aborted) {
        write(errorFrame(id, -32800, messageOf(controller.signal.reason ?? error)));
      } else {
        write(errorFrame(id, -32603, messageOf(error)));
      }
    } finally {
      calls.delete(id);
    }
  }

  async function handle(chunk) {
    buffer += chunk;
    const work = [];
    let index;
    while ((index = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        write(errorFrame(null, -32700, 'Parse error.'));
        continue;
      }
      work.push(receive(message));
    }
    await Promise.all(work);
  }


  async function close(reason) {
    const abortReason = reason instanceof Error ? reason : new Error('pi-bridge MCP server shutting down.');
    for (const controller of calls.values()) controller.abort(abortReason);
    calls.clear();
    for (const controller of backgroundControllers) controller.abort(abortReason);
    backgroundControllers.clear();
    await tasks.close(abortReason);
    if (backgroundRuns.size) await Promise.allSettled([...backgroundRuns]);
  }

  return { receive, handle, close, notify, request };
}

export async function main({ input = process.stdin, output = process.stdout } = {}) {
  const safeWrite = frame => {
    try {
      output.write(`${JSON.stringify(frame)}\n`);
    } catch {
      // The client is gone; the read loop ends the process.
    }
  };
  const server = createMcpServer({
    write: safeWrite,
    defaultBackend: process.env.PI_BRIDGE_DEFAULT_BACKEND,
    reviewExecution: process.env.PI_BRIDGE_REVIEW_EXECUTION,
  });
  const pendingWork = new Set();
  let stopped = false;

  input.setEncoding('utf8');
  input.on('data', chunk => {
    const work = server.handle(chunk).catch(error => safeWrite({ jsonrpc: '2.0', id: null, error: { code: -32603, message: messageOf(error) } }));
    pendingWork.add(work);
    void work.finally(() => pendingWork.delete(work));
  });
  input.on('end', async () => {
    await server.close(new Error('The MCP client closed the connection.'));
    await Promise.allSettled([...pendingWork]);
  });
  input.on('error', () => {});

  const stop = signal => {
    if (stopped) return;
    stopped = true;
    void server.close(new Error(`Received ${signal}.`)).finally(() => process.exit(0));
  };
  process.once('SIGINT', () => stop('SIGINT'));
  process.once('SIGTERM', () => stop('SIGTERM'));

  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
