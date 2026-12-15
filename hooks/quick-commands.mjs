import { register as registerDirectAgents } from './direct-agents.mjs';

async function runQuickCommand($, event, next) {
  try {
    const env = await $.process.hookEnv();
    const operation = event.command.slice('pi-bridge:'.length);
    const result = await $.process.run(['node', `${$.plugin.root}/scripts/pi-bridge-companion.mjs`, 'quick', operation], {
      env: { ...env, PI_BRIDGE_CC_SESSION_ID: env.CLAUDE_CODE_SESSION_ID || await $.session.id() },
      stdin: event.args,
    });
    return { text: (result.exitCode ? result.stderr || result.stdout : result.stdout).trim(),
      isTextDisplayOnly: true, exitCode: result.exitCode };
  } catch {
    return next(event);
  }
}

async function runReviewHook($, event) {
  const env = await $.process.hookEnv();
  const { exitCode, stdout } = await $.process.run(
    ['node', `${$.plugin.root}/scripts/claude-hooks.mjs`, event.hook_event_name],
    { cwd: event.cwd, env, stdin: JSON.stringify(event), timeoutMs: 60000 },
  );
  return exitCode === 0 && stdout.trim() ? JSON.parse(stdout) : null;
}

async function captureReviewBaseline($, event, next) {
  await runReviewHook($, event);
  return next(event);
}

async function checkReviewCoverage($, event, next) {
  const result = await next(event);
  if (result.block || result.preventContinuation) return result;
  const decision = await runReviewHook($, event);
  return decision?.decision === 'block' ? { ...result, block: decision.reason } : result;
}

export function register(on, options) {
  registerDirectAgents(on, options);
  on('command.run', { command: 'pi-bridge:status' }, runQuickCommand);
  on('command.run', { command: 'pi-bridge:cancel' }, runQuickCommand);
  on('command.run', { command: 'pi-bridge:sessions' }, runQuickCommand);
  if (options?.auto_review === true) {
    on('classic.UserPromptSubmit', captureReviewBaseline);
    on('classic.Stop', checkReviewCoverage);
  }
}
