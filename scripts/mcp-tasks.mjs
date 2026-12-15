import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { isSameProcess, processIdentity } from './process.mjs';
import { sessionId as uuid } from './state.mjs';

export const MODERN_VERSION = '2026-07-28';
export const TASKS_VERSION = '2025-11-25';
export const TASKS_EXTENSION = 'io.modelcontextprotocol/tasks';
const MAX_TTL = 24 * 60 * 60 * 1000;
const PAGE_SIZE = 50;
const POLL_INTERVAL = 2000;

export class ProtocolError extends Error {
  constructor(code, message, data) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

// A resource URI is public in resources/list. Keep the task ID, which also
// authorizes cancellation on a reconnected stdio client, out of those URIs.
function taskJobId(taskId) {
  return createHash('sha256').update(taskId).digest('hex');
}

export function relatedTask(taskId) {
  return { 'io.modelcontextprotocol/related-task': { taskId } };
}

export function expired(job) {
  return job.status !== 'running' && Date.parse(job.createdAt) + job.task.ttl <= Date.now();
}

function toolResult(job) {
  if (job.protocolError) throw new ProtocolError(job.protocolError.code, job.protocolError.message, job.protocolError.data);
  return {
    content: [{ type: 'text', text: job.error ?? job.result }],
    ...(job.structuredContent ? { structuredContent: job.structuredContent } : {}),
    ...(job.status === 'completed' ? {} : { isError: true }),
  };
}

function describe(job, creating = false) {
  const { taskId, ttl, modern } = job.task;
  const state = {
    taskId,
    status: job.status === 'running' ? (job.inputRequests ? 'input_required' : 'working') : job.status,
    createdAt: job.createdAt,
    lastUpdatedAt: job.finishedAt ?? job.updatedAt ?? job.createdAt,
    ...(job.error || job.progress ? { statusMessage: job.error ?? job.progress } : {}),
  };
  if (!modern) return { ...state, ttl, pollInterval: POLL_INTERVAL };
  const response = { ...state, ttlMs: ttl, pollIntervalMs: POLL_INTERVAL };
  if (creating) return { resultType: 'task', ...response };
  // The extension inlines the tool result, including tool-level errors. Only
  // JSON-RPC errors are failures in this revision of the protocol.
  if (job.protocolError) response.error = job.protocolError;
  else if (job.status === 'completed' || job.status === 'failed') {
    response.status = 'completed';
    response.result = { resultType: 'complete', ...toolResult(job) };
  } else if (job.inputRequests) response.inputRequests = job.inputRequests;
  return response;
}

function invalidTask() {
  return new ProtocolError(-32602, 'Unknown or expired pi-bridge task ID.');
}

let identity;

export class McpTasks {
  constructor(store, notify, resourcesChanged) {
    this.store = store;
    this.notify = notify;
    this.resourcesChanged = resourcesChanged;
    this.scope = randomUUID();
    this.live = new Map();
  }

  async start({ operation, owner, modern, task, signal }, work) {
    if (!modern && (!task || typeof task !== 'object' || Array.isArray(task) ||
      (task.ttl !== undefined && (!Number.isSafeInteger(task.ttl) || task.ttl < 0)))) {
      throw new ProtocolError(-32602, 'task must be an object with an optional non-negative integer ttl in milliseconds.');
    }
    const taskId = randomUUID();
    const job = await this.store.begin({
      id: taskJobId(taskId), operation, owner: owner ?? null,
      task: { taskId, modern, scope: this.scope, ttl: Math.min(task?.ttl ?? MAX_TTL, MAX_TTL),
        pid: process.pid, identity: await (identity ??= processIdentity(process.pid)) },
    });
    const controller = new AbortController();
    const entry = { job, controller, events: new EventTarget() };
    entry.unwatch = this.store.watchCancellation(job, () => this.cancel(entry));
    this.live.set(taskId, entry);
    const initial = describe(job, true);
    entry.run = this.run(entry, signal, work);
    return modern ? initial : { task: initial, _meta: relatedTask(taskId) };
  }

  async run(entry, requestSignal, work) {
    const { controller, job } = entry;
    const { taskId } = job.task;
    let patch;
    try {
      // A 2025 client must see its handle before an associated elicitation.
      if (!job.task.modern) await setImmediate();
      controller.signal.throwIfAborted();
      requestSignal.throwIfAborted();
      const result = await work({ job, signal: controller.signal });
      patch = { status: 'completed', result: result.content[0].text, structuredContent: result.structuredContent };
    } catch (error) {
      const cancelled = requestSignal.aborted || controller.signal.aborted || error?.name === 'AbortError';
      patch = { status: cancelled ? 'cancelled' : 'failed', error: error?.message ?? String(error) };
      if (error instanceof ProtocolError) patch.protocolError = { code: error.code, message: error.message, data: error.data };
    }
    await this.finish(entry, patch);
    if (!entry.storageError) this.live.delete(taskId);
  }

  cancel(entry, reason = new Error('pi-bridge task cancelled.')) {
    entry.controller.abort(reason);
    return this.finish(entry, { status: 'cancelled', error: reason.message });
  }

  finish(entry, patch) {
    // Set the terminal state synchronously. Cancellation can win while the
    // backend is unwinding, and the subsequent outcome must not replace it.
    if (entry.finishing) return entry.finishing;
    const { job } = entry;
    entry.unwatch();
    delete job.progress;
    delete job.inputRequests;
    entry.finishing = this.store.finish(job, patch).catch(error => {
      // If the disk is full, keep the failure observable to this client. A
      // background save rejection must not take down the stdio process.
      const message = `Could not persist pi-bridge task: ${error.message}`;
      entry.storageError = true;
      if (job.status !== 'cancelled') Object.assign(job, { status: 'failed', error: message, protocolError: { code: -32603, message } });
    }).then(() => {
      this.resourcesChanged(job.task.modern);
      if (!job.task.modern) this.notify('notifications/tasks/status', describe(job));
    }).finally(() => entry.events.dispatchEvent(new Event('done')));
    return entry.finishing;
  }

  async elicit(job, params, signal, request) {
    const { modern, taskId } = job.task;
    const entry = this.live.get(taskId);
    signal.throwIfAborted();
    job.inputRequests = { choices: { method: 'elicitation/create', params } };
    job.updatedAt = new Date().toISOString();
    try {
      if (!modern) {
        this.notify('notifications/tasks/status', describe(job));
        return await request('elicitation/create', { ...params, _meta: relatedTask(taskId) }, signal);
      }
      const [event] = await once(entry.events, 'choices', { signal });
      return event.detail;
    } finally {
      if (!signal.aborted) {
        delete job.inputRequests;
        job.updatedAt = new Date().toISOString();
        if (!modern) this.notify('notifications/tasks/status', describe(job));
      }
    }
  }

  accessible(job, modern, owner) {
    if (!job?.task || job.task.modern !== modern || expired(job)) return false;
    if (owner && job.owner && owner !== job.owner) return false;
    // Legacy listing is scoped to the originating client or its known owner.
    return modern || job.task.scope === this.scope || (owner && owner === job.owner);
  }

  async lookup(taskId, modern, owner, record) {
    if (typeof taskId !== 'string' || !uuid.test(taskId)) throw invalidTask();
    const entry = this.live.get(taskId);
    if (entry?.finishing) await entry.finishing;
    const job = entry?.job ?? record ?? await this.store.load(taskJobId(taskId));
    if (!this.accessible(job, modern, owner)) throw invalidTask();
    if (job.status === 'running' && job.task.scope !== this.scope && !await isSameProcess(job.task.pid, job.task.identity)) {
      const error = 'The pi-bridge MCP server exited before this task finished.';
      await this.store.finish(job, { status: 'failed', error, protocolError: { code: -32603, message: error } });
    }
    return job;
  }

  async list(cursor, owner) {
    const jobs = (await this.store.list()).filter(job => this.accessible(job, false, owner));
    const start = cursor === undefined ? 0 : jobs.findIndex(job => job.task.taskId === cursor) + 1;
    if (cursor !== undefined && !start) throw new ProtocolError(-32602, 'Unknown or expired task cursor.');
    const page = jobs.slice(start, start + PAGE_SIZE);
    const tasks = await Promise.all(page.map(async job => describe(await this.lookup(job.task.taskId, false, owner, job))));
    return { tasks, ...(start + PAGE_SIZE < jobs.length ? { nextCursor: tasks.at(-1).taskId } : {}) };
  }

  async dispatch(method, params, { modern, owner, signal }) {
    if (method === 'tasks/list') return this.list(params?.cursor, owner);
    const taskId = params?.taskId;
    let job = await this.lookup(taskId, modern, owner);
    const entry = this.live.get(taskId);
    if (method === 'tasks/get') return describe(job);
    if (method === 'tasks/update') {
      const inputs = params.inputResponses;
      if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs)) throw new ProtocolError(-32602, 'Expected task inputResponses.');
      if (entry?.job.inputRequests && inputs.choices !== undefined) {
        if (!['accept', 'decline', 'cancel'].includes(inputs.choices?.action)) throw new ProtocolError(-32602, 'Invalid elicitation response.');
        entry.events.dispatchEvent(new CustomEvent('choices', { detail: inputs.choices }));
      }
      return {};
    }
    if (method === 'tasks/cancel') {
      if (job.status !== 'running') {
        if (modern) return {};
        throw new ProtocolError(-32602, `Cannot cancel a task in terminal status '${job.status}'.`);
      }
      if (entry) await this.cancel(entry);
      else await this.store.requestCancellation(job);
      if (modern) return {};
    } else if (job.status === 'running' && entry) {
      await once(entry.events, 'done', { signal });
    }
    while (job.status === 'running') {
      await delay(POLL_INTERVAL, undefined, { signal });
      job = await this.lookup(taskId, modern, owner);
    }
    if (method === 'tasks/cancel') {
      if (job.status !== 'cancelled') throw new ProtocolError(-32602, 'The task finished before cancellation.');
      return describe(job);
    }
    return { ...toolResult(job), _meta: relatedTask(taskId) };
  }

  async close(reason) {
    await Promise.allSettled([...this.live.values()].map(async entry => {
      await this.cancel(entry, reason);
      await entry.run;
    }));
  }
}
