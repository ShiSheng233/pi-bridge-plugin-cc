import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export async function processIdentity(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  if (process.platform === 'linux') {
    try {
      const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      return fields[0] === 'Z' ? null : fields[19];
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ESRCH') return null;
      throw error;
    }
  }
  if (process.platform !== 'win32') {
    try {
      const { stdout } = await exec('ps', ['-p', String(pid), '-o', 'lstart=', '-o', 'stat='], { env: { ...process.env, LC_ALL: 'C' } });
      const fields = stdout.trim().split(/\s+/u);
      return fields.length < 6 || fields.at(-1).startsWith('Z') ? null : fields.slice(0, -1).join(' ');
    } catch (error) {
      if (error.code === 1 && !error.stdout.trim()) return null;
      throw error;
    }
  }
  try {
    process.kill(pid, 0);
    return String(pid);
  } catch (error) {
    if (error.code === 'ESRCH') return null;
    if (error.code === 'EPERM') return String(pid);
    throw error;
  }
}

export function isSameProcess(pid, identity) {
  return processIdentity(pid).then(current => current !== null && (identity == null || current === identity));
}

export async function signalProcessGroup({ pid, identity }, signal) {
  if (!identity || process.platform === 'win32' || !(await isSameProcess(pid, identity))) return;
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}
