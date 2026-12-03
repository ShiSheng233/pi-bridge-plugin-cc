import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const sessionId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

export async function atomicWrite(path, text) {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, text, { mode: 0o600, flag: 'wx' });
    await rename(temp, path);
  } finally {
    await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

function sessionsPath(root) {
  return join(resolve(root || process.env.PI_BRIDGE_STATE_DIR || process.env.CLAUDE_PLUGIN_DATA ||
    join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'pi-bridge')), 'sessions');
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

export async function withSession({ root, id, cwd, backend, role, readOnly, title, useSavedTarget = false }, run) {
  if (id !== undefined && !sessionId.test(id)) throw new Error('Invalid pi-bridge session ID.');
  const key = id ?? randomUUID();
  const stateDir = join(sessionsPath(root), key);
  const record = join(stateDir, 'session.json');
  const lock = join(stateDir, 'running.lock');
  if (!id) await mkdir(stateDir, { recursive: true, mode: 0o700 });
  let lease;
  try {
    lease = await open(lock, 'wx', 0o600);
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`Unknown pi-bridge session ${key}.`);
    if (error.code === 'EEXIST') throw new Error(`pi-bridge session ${key} is already running (lock: ${lock}).`);
    throw error;
  }
  try {
    await lease.writeFile(`${process.pid}\n`);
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
    await lease.close();
    await unlink(lock);
  }
}
