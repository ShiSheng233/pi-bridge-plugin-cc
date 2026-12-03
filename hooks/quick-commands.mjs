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

export function register(on) {
  on('command.run', { command: 'pi-bridge:status' }, runQuickCommand);
  on('command.run', { command: 'pi-bridge:cancel' }, runQuickCommand);
  on('command.run', { command: 'pi-bridge:sessions' }, runQuickCommand);
}
