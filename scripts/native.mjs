import { access, readFile, unlink } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { agentSession } from './jobs.mjs';
import { isSameProcess, processIdentity } from './process.mjs';
import { atomicWrite, sessionId, stateRoot } from './state.mjs';

// The mod holds the request until the agent ends. Its removal also cancels a
// Bash process that Claude moved to the background after agent.call returned.
export async function runNative(file, args, controller, runOperation) {
  if (!sessionId.test(basename(file)) || basename(dirname(file)) !== 'direct') throw new Error('Invalid native request path.');
  const root = stateRoot(process.env.PI_BRIDGE_STATE_DIR || dirname(dirname(file)));
  const { owner, agentId, resume, prompt, readOnly, live } = JSON.parse(await readFile(file, 'utf8'));
  const activityFile = live ? `${file}.events` : undefined;
  const output = `${file}.result`;
  const worker = { pid: process.pid, identity: await processIdentity(process.pid) };
  await atomicWrite(output, JSON.stringify(worker));
  const timer = setInterval(() => {
    access(file).catch(() => controller.abort(new Error('pi-bridge agent cancelled.')));
  }, 500);
  timer.unref();
  try {
    if (Buffer.byteLength(prompt) > 1024 * 1024) throw new Error('Input exceeds 1 MiB. Reference larger inputs by path.');
    const binding = await agentSession({ root, owner, agentId, resume });
    if (binding.id) args.push('--resume', binding.id);
    args.push('--state-dir', root, '--json');
    if (activityFile) await atomicWrite(activityFile, '');
    const result = JSON.parse(await runOperation('task', args, {
      owner, prompt, readOnly, nativeResume: resume, signal: controller.signal, activityFile,
    }));
    await binding.save(result.sessionId);
    await atomicWrite(output, JSON.stringify(result));
  } catch (error) {
    await atomicWrite(output, JSON.stringify({ error: error.message }));
  } finally {
    clearInterval(timer);
    await access(file).catch(async error => {
      if (error.code !== 'ENOENT') throw error;
      for (const path of [output, activityFile]) {
        if (path) await unlink(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
      }
    });
  }
}

// Leave long waits outside the turn.step hook's own execution budget. This
// process observes the original worker and never launches or retries a task.
export async function waitNative(file, signal) {
  const output = `${file}.result`;
  for (let attempt = 0; ; attempt++) {
    const raw = await readFile(output, 'utf8').catch(error => {
      if (error.code !== 'ENOENT' || attempt >= 20) throw error;
    });
    if (raw) {
      const { pid, identity } = JSON.parse(raw);
      if (!pid) return;
      if (!(await isSameProcess(pid, identity))) {
        if (JSON.parse(await readFile(output, 'utf8')).pid) throw new Error('The pi-bridge worker exited without a result.');
        return;
      }
    }
    await delay(500, undefined, { signal });
  }
}
