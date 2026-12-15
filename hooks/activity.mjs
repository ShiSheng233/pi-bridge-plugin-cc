const encoder = new TextEncoder();

function clean(text) {
  return text.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, ' ');
}

function apply(card, event) {
  switch (event.type) {
    case 'reset':
      card.preview = '';
      break;
    case 'delta':
      card.preview = (card.preview + clean(event.text)).slice(-4096);
      break;
    case 'start': {
      const tool = { name: clean(event.tool).slice(0, 64), label: clean(event.label ?? '').slice(-160), status: 'running' };
      card.active.set(event.id, tool);
      card.count++;
      break;
    }
    case 'end': {
      const tool = card.active.get(event.id);
      if (!tool) return;
      card.active.delete(event.id);
      tool.status = event.error ? 'failed' : 'done';
      if (event.error) card.errors++;
      card.recent.push(tool);
      if (card.recent.length > 8) card.recent.shift();
      break;
    }
  }
}

function line(text, props = {}) {
  return { type: 'Text', props: { wrap: 'truncate-end', ...props }, children: [text.replaceAll('\n', ' ')] };
}

const colors = { running: 'suggestion', done: 'success', failed: 'error', stopped: 'warning', unknown: 'inactive' };

function draw(card, limit) {
  const count = card.count === 1 ? '1 tool' : `${card.count} tools`;
  const state = card.errors ? `${count} · ${card.errors} failed` : count;
  const children = [line(`${card.title}  ·  ${state}  ·  ${card.description}`, { weight: 'semibold' })];
  const tools = [...card.recent, ...card.active.values()].slice(-limit);
  for (const tool of tools) {
    children.push({ type: 'Text', props: { wrap: 'truncate-middle' }, children: [
      { type: 'Text', props: { color: colors[tool.status] }, children: [tool.status.padEnd(9)] },
      tool.name, ...(tool.label ? [`  ${tool.label}`] : []),
    ] });
  }
  if (card.preview) {
    for (const row of card.preview.trimEnd().split('\n').slice(-3)) children.push(line(row, { wrap: 'truncate-start' }));
  }
  return { type: 'Box', props: { flexDirection: 'column', borderStyle: 'round', borderColor: 'subtle', paddingX: 1 }, children };
}

export function registerActivity(on, { live, history }) {
  on('ui.render', { component: 'AbovePrompt' }, ($, event, next) => {
    if (!live.size || event.props.hasSurvey) return next(event);
    return { type: 'Box', props: { flexDirection: 'column' }, children: Array.from(live.values(), card => draw(card, 3)) };
  });
  function renderTool(event, original) {
    const card = history.get(event.props.tool_use_id);
    if (!card) return original;
    return { type: 'Box', props: { flexDirection: 'column' }, children: [original, draw(card, event.props.isExpanded ? 8 : 3)] };
  }
  on('ui.render', { component: 'ToolUse', props: { tool: 'Agent' } }, async ($, e, next) => renderTool(e, await next(e)));
  on('ui.render', { component: 'ToolUse', props: { tool: 'SendMessage' } }, async ($, e, next) => renderTool(e, await next(e)));
}

export function watchActivity($, { live, history }, agentId, run, role, file) {
  const title = role ? `${run.target.backend}:${role}` : run.target.backend;
  const card = { title: clean(title), description: clean(run.description ?? '').slice(0, 100),
    count: 0, errors: 0, preview: '', active: new Map(), recent: [] };
  live.set(agentId, card);
  $.ui.invalidate('ui.render');
  let offset = 0;
  let reading;
  // Only consume complete records. An unfinished UTF-8 character is read
  // again with the rest of its line on the next refresh.
  async function readUpdates() {
    const text = await $.fs.read(file, { offset, length: 256 * 1024 }).catch(() => '');
    const end = text.lastIndexOf('\n') + 1;
    if (!end) return false;
    const batch = text.slice(0, end);
    offset += encoder.encode(batch).length;
    for (const row of batch.trimEnd().split('\n')) {
      try {
        apply(card, JSON.parse(row));
      } catch {
        $.ui.log('pi-bridge skipped an invalid activity record', { to: 'debug' });
      }
    }
    $.ui.invalidate('ui.render');
    return text.length > end;
  }
  const timer = $.clock.every(100, async () => {
    if (reading) return;
    reading = readUpdates();
    try { await reading; } finally { reading = undefined; }
  });
  return async completed => {
    timer.cancel();
    await reading;
    while (await readUpdates()) { /* drain remaining records */ }
    live.delete(agentId);
    if (run.toolId && card.count) {
      card.preview = '';
      for (const tool of card.active.values()) {
        tool.status = completed ? 'unknown' : 'stopped';
        card.recent.push(tool);
      }
      card.active.clear();
      card.recent = card.recent.slice(-8);
      history.set(run.toolId, card);
      if (history.size > 32) history.delete(history.keys().next().value);
    }
    $.ui.invalidate('ui.render');
  };
}
