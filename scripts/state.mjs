import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { isSameProcess, processIdentity } from './process.mjs';

export const sessionId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

export async function atomicWrite(path, text) {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, text, { mode: 0o600, flag: 'wx' });
    await rename(temp, path);
  } finally {
    await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

export function stateRoot(root) {
  return resolve(root || process.env.PI_BRIDGE_STATE_DIR || process.env.CLAUDE_PLUGIN_DATA ||
    join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'pi-bridge'));
}

function sessionsPath(root) {
  return join(stateRoot(root), 'sessions');
}

async function readSession(stateDir, id) {
  const file = join(stateDir, 'session.json');
  const record = JSON.parse(await readFile(file, 'utf8'));
  if (!record.token || !['pi', 'omp'].includes(record.backend) || typeof record.cwd !== 'string' || typeof record.readOnly !== 'boolean') {
    throw new Error(`Invalid pi-bridge session record ${id}.`);
  }
  return record;
}

export async function listSessions({ root, cwd, all, backend, query, limit }) {
  const directory = sessionsPath(root);
  const entries = await readdir(directory, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const sessions = [];
  const search = query?.toLowerCase();
  for (const entry of entries) {
    if (!entry.isDirectory() || !sessionId.test(entry.name)) continue;
    const stateDir = join(directory, entry.name);
    try {
      const { cwd: workspace, backend: kind, role, readOnly, title, updatedAt } = await readSession(stateDir, entry.name);
      if ((!all && workspace !== cwd) || (backend && backend !== kind)) continue;
      if (search && ![entry.name, workspace, kind, role, title].some(value => value?.toLowerCase().includes(search))) continue;
      sessions.push({ id: entry.name, cwd: workspace, backend: kind, role, readOnly, title,
        updatedAt: updatedAt ?? (await stat(join(stateDir, 'session.json'))).mtime.toISOString() });
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return sessions.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id)).slice(0, limit);
}

async function releaseLease(lock, entry) {
  await unlink(join(lock, entry)).catch(error => { if (error.code !== 'ENOENT') throw error; });
  // A newly acquired lease directory is always populated before publication.
  await rmdir(lock).catch(error => { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error; });
}

async function reclaimLease(lock, owner, jobId, recover) {
  let entries;
  try {
    entries = await readdir(lock);
  } catch (error) {
    if (error.code === 'ENOENT') return true;
    if (error.code !== 'ENOTDIR') throw error;
    if (owner !== undefined) return false; // Legacy PID-only leases have no Claude Code owner.
    try {
      const pid = Number((await readFile(lock, 'utf8')).trim());
      if (pid > 1 ? await isSameProcess(pid) : Date.now() - (await stat(lock)).mtimeMs < 5000) return false;
      await unlink(lock);
    } catch (legacyError) {
      if (!['ENOENT', 'EISDIR', 'EPERM'].includes(legacyError.code)) throw legacyError;
    }
    return true;
  }
  const [entry] = entries;
  if (!entry) return true;
  let lease;
  try {
    lease = JSON.parse(await readFile(join(lock, entry), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return true;
    throw error;
  }
  if ((owner !== undefined && owner !== lease.owner) || (jobId !== undefined && jobId !== lease.jobId) ||
      await isSameProcess(lease.pid, lease.identity)) return false;
  if (lease.owner && lease.jobId) await recover?.(lease);
  await releaseLease(lock, entry);
  return true;
}

export async function releaseOwnerLeases(root, owner, jobId) {
  const directory = sessionsPath(root);
  const entries = await readdir(directory, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  for (const entry of entries) {
    if (entry.isDirectory() && sessionId.test(entry.name)) await reclaimLease(join(directory, entry.name, 'running.lock'), owner, jobId);
  }
}

async function acquireLease(stateDir, key, owner, jobId, recover) {
  const lock = join(stateDir, 'running.lock');
  const entry = randomUUID();
  const temp = join(stateDir, `.lock-${entry}`);
  try {
    await mkdir(temp, { mode: 0o700 });
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`Unknown pi-bridge session ${key}.`);
    throw error;
  }
  try {
    const pid = process.pid;
    await writeFile(join(temp, entry), JSON.stringify({ pid, identity: await processIdentity(pid), owner, jobId }), { mode: 0o600 });
    for (;;) {
      try {
        await rename(temp, lock);
        return () => releaseLease(lock, entry);
      } catch (error) {
        if (!['ENOTEMPTY', 'EEXIST', 'ENOTDIR'].includes(error.code)) throw error;
        if (!await reclaimLease(lock, undefined, undefined, recover)) throw new Error(`pi-bridge session ${key} is already running.`);
      }
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

export async function withSession({ root, id, cwd, backend, role, readOnly, title, owner, jobId, recover, useSavedTarget = false }, run) {
  if (id !== undefined && !sessionId.test(id)) throw new Error('Invalid pi-bridge session ID.');
  const key = id ?? randomUUID();
  const stateDir = join(sessionsPath(root), key);
  const record = join(stateDir, 'session.json');
  if (!id) await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const release = await acquireLease(stateDir, key, owner, jobId, recover);
  try {
    let prior;
    if (id) {
      try {
        prior = await readSession(stateDir, key);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        throw new Error(`pi-bridge session ${id} has no saved backend conversation.`);
      }
      if (useSavedTarget) ({ backend, role, cwd, readOnly } = prior);
      else if (prior.backend !== backend || prior.role !== role || prior.cwd !== cwd || prior.readOnly !== readOnly) {
        throw new Error(`Session ${id} belongs to a different backend, role, worktree or write mode.`);
      }
    }
    const result = await run({ stateDir, resumeToken: prior?.token, cwd, backend, role, readOnly });
    if (result.resumeToken) {
      await atomicWrite(record, JSON.stringify({ backend, role, cwd, readOnly, title: prior?.title ?? title,
        updatedAt: new Date().toISOString(), token: result.resumeToken }));
    }
    return { text: result.text, id: result.resumeToken ? key : undefined, backend, role };
  } finally {
    await release();
  }
}
