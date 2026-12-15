import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isSameProcess, processIdentity, signalProcessGroup } from './process.mjs';
import { atomicWrite, releaseOwnerLeases, sessionId, stateRoot } from './state.mjs';

function ownerPath(root, owner) {
  if (typeof owner !== 'string' || !owner) throw new Error('No Claude Code session is associated with this pi-bridge call.');
  return join(stateRoot(root), 'claude', createHash('sha256').update(owner).digest('hex'));
}

async function readOptional(path) {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function agentSession({ root, owner, agentId, resume }) {
  const directory = join(ownerPath(root, owner), 'agents');
  const path = join(directory, createHash('sha256').update(agentId).digest('hex'));
  const id = await readOptional(path);
  if (resume && !id) throw new Error('This agent has no saved pi-bridge conversation. Start a new task or use /pi-bridge:resume with a session ID.');
  if (!resume && id) throw new Error('This agent already has a saved pi-bridge conversation.');
  return {
    id,
    async save(next) {
      if (next === id) return;
      if (!next) return unlink(path);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await atomicWrite(path, next);
    },
  };
}

async function entries(path) {
  return readdir(path).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
}

export async function ownerContext({ root, owner }) {
  if (!owner) return { sessionIds: [], readOnly: undefined, transcriptPath: undefined, ended: false };
  const directory = ownerPath(root, owner);
  const [sessionIds, readOnly, transcriptPath, ended] = await Promise.all([
    entries(join(directory, 'sessions')),
    readOptional(join(directory, 'plan')),
    readOptional(join(directory, 'transcript')),
    readOptional(join(directory, 'ended')),
  ]);
  return { sessionIds: sessionIds.filter(id => sessionId.test(id)),
    readOnly: readOnly === undefined ? undefined : readOnly === '1', transcriptPath, ended: ended !== undefined };
}

export async function updateOwner({ root, owner, transcriptPath, readOnly, sessionIds = [], reopen }) {
  const directory = ownerPath(root, owner);
  const sessions = join(directory, 'sessions');
  await mkdir(sessions, { mode: 0o700, recursive: true });
  const writes = sessionIds.filter(id => sessionId.test(id)).map(id => writeFile(join(sessions, id), '', { mode: 0o600 }));
  if (transcriptPath) writes.push(atomicWrite(join(directory, 'transcript'), transcriptPath));
  if (typeof readOnly === 'boolean') writes.push(atomicWrite(join(directory, 'plan'), readOnly ? '1' : '0'));
  if (reopen) writes.push(unlink(join(directory, 'ended')).catch(error => { if (error.code !== 'ENOENT') throw error; }));
  await Promise.all(writes);
}

async function jobIds(directory) {
  return (await entries(directory)).filter(id => sessionId.test(id));
}

async function loadJob(directory) {
  const raw = await readOptional(join(directory, 'job.json'));
  return raw === undefined ? undefined : JSON.parse(raw);
}

export async function listJobs({ root, owner, id }) {
  if (id !== undefined && !sessionId.test(id)) throw new Error('Invalid pi-bridge job ID.');
  if (!owner) return [];
  const paths = join(ownerPath(root, owner), 'jobs');
  const ids = id ? [id] : await jobIds(paths);
  const jobs = await Promise.all(ids.map(async id => {
    const directory = join(paths, id);
    const job = await loadJob(directory);
    if (!job) return undefined;
    const { pid, identity, ...publicJob } = job;
    if (job.status === 'running') {
      if (!await isSameProcess(pid, identity)) publicJob.status = 'interrupted';
      else if (await readOptional(join(directory, 'cancel')) !== undefined) publicJob.status = 'cancelling';
    }
    return publicJob;
  }));
  return jobs.filter(Boolean).sort((a, b) => b.startedAt.localeCompare(a.startedAt) || a.id.localeCompare(b.id));
}

export async function withJob({ root, owner, operation, cwd, background = false, signal, onJobStarted }, run) {
  if (!owner) return run({ signal });
  const parent = ownerPath(root, owner);
  const id = randomUUID();
  const directory = join(parent, 'jobs', id);
  const ended = join(parent, 'ended');
  const jobFile = join(directory, 'job.json');
  const cancelFile = join(directory, 'cancel');
  if (await readOptional(ended) !== undefined) throw new Error('This Claude Code session has ended.');
  const job = { id, operation, cwd, background, pid: process.pid, identity: await processIdentity(process.pid),
    status: 'running', startedAt: new Date().toISOString() };
  await mkdir(directory, { mode: 0o700, recursive: true });
  await atomicWrite(jobFile, JSON.stringify(job));
  const cancel = new AbortController();
  const jobSignal = AbortSignal.any([signal, cancel.signal]);
  async function check() {
    if (await readOptional(cancelFile) !== undefined || await readOptional(ended) !== undefined) {
      cancel.abort(new DOMException('pi-bridge job cancelled.', 'AbortError'));
    }
  }
  const timer = setInterval(() => void check().catch(error => cancel.abort(error)), 250);
  timer.unref();
  try {
    await check();
    jobSignal.throwIfAborted();
    onJobStarted?.(id);
    const result = await run({
      id,
      signal: jobSignal,
      onBackend: async pid => {
        if (pid) await atomicWrite(join(directory, 'backend'), JSON.stringify({ pid, identity: await processIdentity(pid) }));
      },
      onBackendAbort: file => atomicWrite(join(directory, 'backend-abort'), file),
      onSession: async session => {
        if (!session) return;
        job.sessionId = session;
        await updateOwner({ root, owner, sessionIds: [session] });
      },
    });
    job.status = 'completed';
    return result;
  } catch (error) {
    job.status = jobSignal.aborted ? 'cancelled' : 'failed';
    job.error = error.message;
    throw error;
  } finally {
    clearInterval(timer);
    job.finishedAt = new Date().toISOString();
    await atomicWrite(jobFile, JSON.stringify(job));
    if (await readOptional(ended) !== undefined) await rm(directory, { recursive: true, force: true });
  }
}

async function stopBackend(directory, abortGrace = 5500) {
  const raw = await readOptional(join(directory, 'backend'));
  if (!raw) return;
  const backend = JSON.parse(raw);
  const abortFile = await readOptional(join(directory, 'backend-abort'));
  if (abortFile && await isSameProcess(backend.pid, backend.identity)) {
    await writeFile(abortFile, 'abort\n', { mode: 0o600 }).catch(error => { if (error.code !== 'ENOENT') throw error; });
    for (let elapsed = 0; elapsed < abortGrace; elapsed += 500) {
      await delay(500);
      if (!await isSameProcess(backend.pid, backend.identity)) return;
    }
  }
  await signalProcessGroup(backend, 'SIGTERM');
  if (await isSameProcess(backend.pid, backend.identity)) {
    await delay(300);
    await signalProcessGroup(backend, 'SIGKILL');
  }
}

export async function reapOrphanJob({ root, owner, jobId }) {
  if (!sessionId.test(jobId)) return;
  await stopBackend(join(ownerPath(root, owner), 'jobs', jobId));
}

export async function cancelJob({ root, owner, id, foregroundOnly = false }) {
  if (!sessionId.test(id ?? '')) throw new Error('Specify a job ID from /pi-bridge:status.');
  const directory = join(ownerPath(root, owner), 'jobs', id);
  const job = await loadJob(directory);
  if (foregroundOnly && (!job || job.background)) return;
  if (!job) throw new Error(`No job ${id} belongs to this Claude Code session.`);
  if (job.status !== 'running') return { id, status: job.status };
  try {
    await writeFile(join(directory, 'cancel'), '', { mode: 0o600 });
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`Job ${id} has already ended.`);
    throw error;
  }
  if (!await isSameProcess(job.pid, job.identity)) {
    await stopBackend(directory);
    await releaseOwnerLeases(root, owner, id);
    return { id, status: 'interrupted' };
  }
  return { id, status: 'cancelling' };
}

export async function interruptOwner({ root, owner }) {
  // Snapshot the jobs once. Claude can start the next turn while this hook runs.
  const ids = await jobIds(join(ownerPath(root, owner), 'jobs'));
  await Promise.all(ids.map(id => cancelJob({ root, owner, id, foregroundOnly: true })));
}

export async function endOwner({ root, owner }) {
  const directory = ownerPath(root, owner);
  const paths = join(directory, 'jobs');
  await mkdir(directory, { mode: 0o700, recursive: true });
  await writeFile(join(directory, 'ended'), '', { mode: 0o600 });
  const ids = await jobIds(paths);
  const deadline = Date.now() + 750;
  await Promise.all(ids.map(async id => {
    const jobDirectory = join(paths, id);
    let job = await loadJob(jobDirectory);
    while (job?.status === 'running') {
      if (!await isSameProcess(job.pid, job.identity)) {
        // Claude Code's default SessionEnd hook budget is 1.5 seconds.
        await stopBackend(jobDirectory, 500);
        break;
      }
      // A live worker sees the end marker and owns its own backend cleanup.
      if (Date.now() >= deadline) return;
      await delay(75);
      job = await loadJob(jobDirectory);
    }
    await rm(jobDirectory, { recursive: true, force: true });
  }));
  await releaseOwnerLeases(root, owner);
}
