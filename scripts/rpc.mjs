import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const stderrLimit = 8192;
const processGroups = process.platform !== 'win32';

async function settleWithin(promise, ms) {
  let timer;
  try {
    await Promise.race([promise, new Promise(resolve => { timer = setTimeout(resolve, ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

export async function withRpc(binary, args, { cwd, signal, onSpawn, abortGrace = 500 }, callback) {
  signal.throwIfAborted();
  const child = spawn(binary, args, {
    cwd,
    detached: processGroups,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const listeners = new Set();
  const waiters = new Set();
  let failure;
  let stderr = '';
  let exited = false;
  let errorWhenStopped;
  const stopped = new Promise((_, reject) => { errorWhenStopped = reject; });
  stopped.catch(() => {});

  function fail(error) {
    if (failure) return;
    failure = error;
    errorWhenStopped(error);
    for (const waiter of waiters) waiter.reject(error);
    waiters.clear();
  }

  child.stderr.setEncoding('utf8').on('data', chunk => {
    stderr = (stderr + chunk).slice(-stderrLimit);
  });
  child.once('error', error => fail(new Error(`Could not start ${binary}: ${error.message}`)));
  child.once('exit', () => { exited = true; });
  child.once('close', (code, termination) => {
    const diagnostic = stderr.trim();
    fail(new Error(`${binary} exited before replying (${termination ?? code}).${diagnostic ? `\n${diagnostic}` : ''}`));
  });
  // The write callback handles EPIPE for individual requests.
  child.stdin.on('error', () => {});

  function dispatch(line) {
    if (!line.trim() || failure) return;
    try {
      const frame = JSON.parse(line);
      if (!frame || typeof frame !== 'object' || Array.isArray(frame)) {
        throw new Error('expected a JSON object');
      }
      for (const listener of listeners) listener(frame);
      for (const waiter of waiters) {
        if (!waiter.predicate(frame)) continue;
        waiters.delete(waiter);
        waiter.resolve(frame);
      }
    } catch (error) {
      fail(new Error(`Invalid ${binary} RPC stream: ${error.message}`));
    }
  }

  // JSON strings can contain Unicode line separators. Only LF ends an RPC frame.
  let pending = '';
  child.stdout.setEncoding('utf8').on('data', chunk => {
    pending += chunk;
    let start = 0;
    let end;
    while ((end = pending.indexOf('\n', start)) !== -1) {
      dispatch(pending.slice(start, end));
      start = end + 1;
    }
    if (start) pending = pending.slice(start);
  });

  function waitFor(predicate) {
    const result = new Promise((resolve, reject) => {
      if (failure) reject(failure);
      else waiters.add({ predicate, resolve, reject });
    });
    result.catch(() => {});
    return result;
  }

  function send(frame) {
    return new Promise((resolve, reject) => {
      const line = `${JSON.stringify(frame)}\n`;
      child.stdin.write(line, error => error ? reject(error) : resolve());
    });
  }

  const rpc = {
    waitFor,
    send,
    onFrame(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async command(type, params = {}, id = randomUUID()) {
      if (failure) throw failure;
      const reply = waitFor(frame => frame.type === 'response' && frame.command === type && frame.id === id);
      await send({ ...params, type, id });
      const response = await reply;
      if (!response.success) throw new Error(`${binary} ${type}: ${response.error ?? 'request failed'}`);
      return response.data;
    },
  };

  function terminate(termination) {
    if (!child.pid || (!processGroups && exited)) return;
    try {
      if (processGroups) process.kill(-child.pid, termination);
      else child.kill(termination);
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  }

  let work;
  function cancel() {
    // Let named-role adapters stop their work, including tasks outside the process group.
    void send({ type: 'abort', id: randomUUID() }).catch(() => {});
    fail(signal.reason);
  }
  signal.addEventListener('abort', cancel, { once: true });
  try {
    work = Promise.resolve().then(async () => {
      if (onSpawn) await onSpawn(child.pid);
      signal.throwIfAborted();
      return callback(rpc);
    });
    return await Promise.race([work, stopped]);
  } finally {
    signal.removeEventListener('abort', cancel);
    if (signal.aborted) {
      // Give RPC abort and adapter cleanup a bounded interval before signaling the process group.
      await settleWithin(work.catch(() => {}), abortGrace);
    }
    fail(new Error(`${binary} RPC session closed`));
    child.stdin.end();
    if (child.pid && !exited) await settleWithin(new Promise(resolve => child.once('exit', resolve)), 200);
    terminate('SIGTERM');
    if (child.pid && !exited) await settleWithin(new Promise(resolve => child.once('exit', resolve)), 300);
    if (processGroups || !exited) terminate('SIGKILL');
    child.stdout.destroy();
    child.stderr.destroy();
  }
}
