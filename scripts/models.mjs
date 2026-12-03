const commonLevels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

export function modelSelector(model) {
  return `${model.provider}/${model.id}`;
}

export function selectionFor(backend, { model, thinking }) {
  if (model !== undefined && !/^[^/\s]+\/[^\s]+$/u.test(model)) {
    throw new Error('--model requires an exact provider/model-id from /pi-bridge:models. Use --thinking separately.');
  }
  if (thinking === 'inherit') return { model, thinking: undefined };
  if (thinking !== undefined && !commonLevels.includes(thinking) && !(backend === 'omp' && thinking === 'auto')) {
    throw new Error(`Unsupported ${backend} thinking level: ${thinking}. Choose ${['inherit', ...commonLevels, ...(backend === 'omp' ? ['auto'] : [])].join(', ')}.`);
  }
  return { model, thinking };
}

export async function modelCatalog(rpc, backend, query, limit) {
  if (backend === 'omp') {
    const { rows, total } = await rpc.command('get_model_picker', { query, limit });
    return { count: total, models: rows.map(item => ({ id: modelSelector(item), name: item.name,
      reasoning: item.thinking?.some(level => level !== 'off' && level !== 'auto') ?? false, thinking: item.thinking })) };
  }
  const { models } = await rpc.command('get_available_models');
  const matches = models.map(item => ({ id: modelSelector(item), name: item.name, reasoning: item.reasoning === true }))
    .filter(item => `${item.id} ${item.name ?? ''}`.toLowerCase().includes(query.toLowerCase()))
    .sort((left, right) => left.id.localeCompare(right.id));
  return { count: matches.length, models: matches.slice(0, limit) };
}

export async function withModelOverride(rpc, { model, thinking, signal }, run) {
  if (model === undefined && thinking === undefined) return run();
  const previous = await rpc.command('get_state');
  let changed = false;
  try {
    if (model !== undefined) {
      const separator = model.indexOf('/');
      const selected = await rpc.command('set_model', { provider: model.slice(0, separator), modelId: model.slice(separator + 1) });
      changed = true;
      if (modelSelector(selected) !== model) throw new Error(`The backend returned ${modelSelector(selected)} for ${model}.`);
    }
    if (thinking !== undefined) {
      await rpc.command('set_thinking_level', { level: thinking });
      changed = true;
      const state = await rpc.command('get_state');
      if (state.thinkingLevel !== thinking) {
        throw new Error(`Requested thinking level ${thinking} resolved to ${state.thinkingLevel ?? 'an unknown level'} for ${model ?? 'the active model'}.`);
      }
    }
    return await run();
  } finally {
    if (changed && !signal.aborted) {
      if (model !== undefined && previous.model) {
        await rpc.command('set_model', { provider: previous.model.provider, modelId: previous.model.id });
      }
      if (previous.thinkingLevel !== undefined) {
        await rpc.command('set_thinking_level', { level: previous.thinkingLevel });
      }
    }
  }
}
