const commonLevels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const ompLevels = [...commonLevels, 'persistent', 'auto'];

export function modelSelector(model) {
  return `${model.provider}/${model.id}`;
}

export function selectionFor(backend, { model, thinking }) {
  if (model !== undefined && !/^[^/\s]+\/[^\s]+$/u.test(model)) {
    throw new Error('--model requires an exact provider/model-id from /pi-bridge:models. Use --thinking separately.');
  }
  if (thinking === 'inherit') return { model, thinking: undefined };
  const levels = backend === 'omp' ? ompLevels : commonLevels;
  if (thinking !== undefined && !levels.includes(thinking)) {
    throw new Error(`Unsupported ${backend} thinking level: ${thinking}. Choose inherit, ${levels.join(', ')}.`);
  }
  return { model, thinking };
}

// Pi's get_available_thinking_levels covers only the active model. Apply the same
// getSupportedThinkingLevels rules (pi-ai 1.10.0, models.ts) to the catalog snapshot.
function piThinkingLevels({ reasoning, thinkingLevelMap }) {
  if (!reasoning) return ['off'];
  return commonLevels.filter(level => {
    const mapped = thinkingLevelMap?.[level];
    if (mapped === null) return false;
    if (level === 'xhigh' || level === 'max') return mapped !== undefined;
    return true;
  });
}

export function formatModel({ id, label, thinking, reasoning }) {
  const title = label ? `${id} · ${label}` : id;
  if (!thinking) return reasoning ? `${title} [thinking]` : title;
  return thinking.some(level => level !== 'off') ? `${title} [${thinking.join(', ')}]` : title;
}

export async function modelCatalog(rpc, backend, query, limit) {
  if (backend === 'omp') {
    const { rows, total } = await rpc.command('get_model_picker', { query, limit });
    return { count: total, models: rows.map(item => ({ id: modelSelector(item), name: item.name,
      reasoning: item.thinking?.some(level => level !== 'off' && level !== 'auto') ?? false, thinking: item.thinking })) };
  }
  const { models } = await rpc.command('get_available_models');
  const term = query.toLowerCase();
  const matches = [];
  for (const item of models) {
    const id = modelSelector(item);
    if (`${id} ${item.name ?? ''} ${item.label ?? ''}`.toLowerCase().includes(term)) matches.push({ id, item });
  }
  matches.sort((a, b) => (a.item.rank ?? 0) - (b.item.rank ?? 0) || a.id.localeCompare(b.id));
  return { count: matches.length, models: matches.slice(0, limit).map(({ id, item }) => ({
    id, name: item.name, label: item.label, rank: item.rank,
    reasoning: item.reasoning === true, thinking: piThinkingLevels(item),
  })) };
}

function configuredLevel(state) {
  // OMP resolves auto to a concrete thinkingLevel. Older RPCs and Pi only report that field.
  return state.configuredThinkingLevel ?? state.thinkingLevel;
}

export async function withModelOverride(rpc, { model, thinking, signal }, run) {
  if (model === undefined && thinking === undefined) return run();
  const previous = await rpc.command('get_state');
  const previousLevel = configuredLevel(previous);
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
      const resolved = configuredLevel(await rpc.command('get_state'));
      if (resolved !== thinking) {
        throw new Error(`Requested thinking level ${thinking} resolved to ${resolved ?? 'an unknown level'} for ${model ?? 'the active model'}.`);
      }
    }
    return await run();
  } finally {
    if (changed && !signal.aborted) {
      if (model !== undefined && previous.model) {
        await rpc.command('set_model', { provider: previous.model.provider, modelId: previous.model.id });
      }
      if (previousLevel !== undefined) {
        await rpc.command('set_thinking_level', { level: previousLevel });
      }
    }
  }
}
