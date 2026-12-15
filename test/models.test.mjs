import assert from 'node:assert/strict';
import test from 'node:test';
import { formatModel, modelCatalog, selectionFor, withModelOverride } from '../scripts/models.mjs';

function ompSession(initial) {
  let configured = initial;
  return { async command(type, params) {
    switch (type) {
      case 'get_state': return {
        configuredThinkingLevel: configured,
        thinkingLevel: configured === 'auto' ? 'medium' : configured,
      };
      case 'set_thinking_level': configured = params.level; break;
      default: assert.fail(`Unexpected command ${type}`);
    }
  } };
}

test('OMP auto is accepted even when its effective effort is medium', async () => {
  const rpc = ompSession('low');
  const options = { thinking: 'auto', signal: new AbortController().signal };
  const result = await withModelOverride(rpc, options, () => rpc.command('get_state'));
  assert.deepEqual(result, { configuredThinkingLevel: 'auto', thinkingLevel: 'medium' });
  assert.equal((await rpc.command('get_state')).configuredThinkingLevel, 'low');
});

test('a failed persistent turn restores OMP auto instead of pinning its effective effort', async () => {
  const rpc = ompSession('auto');
  const options = { thinking: 'persistent', signal: new AbortController().signal };
  await assert.rejects(withModelOverride(rpc, options, async () => {
    assert.equal((await rpc.command('get_state')).thinkingLevel, 'persistent');
    throw new Error('Turn failed');
  }), /Turn failed/);
  assert.equal((await rpc.command('get_state')).configuredThinkingLevel, 'auto');
});

test('auto and persistent are OMP-only overrides', () => {
  for (const thinking of ['auto', 'persistent']) {
    assert.equal(selectionFor('omp', { thinking }).thinking, thinking);
    assert.throws(() => selectionFor('pi', { thinking }), /Unsupported pi thinking level/);
  }
});

test('OMP model rows retain the native picker’s effort choices', async () => {
  const rpc = { async command() {
    return { total: 1, rows: [{ provider: 'p', id: 'astra', thinking: ['auto', 'high', 'persistent'] }] };
  } };
  const { models } = await modelCatalog(rpc, 'omp', 'astra', 10);
  assert.equal(formatModel(models[0]), 'p/astra [auto, high, persistent]');
});

function piCatalog(models) {
  return { async command(type) {
    if (type === 'get_available_models') return { models };
    assert.fail(`Unexpected command during catalog search: ${type}`);
  } };
}

test('Pi searches labels and applies rank across providers before limiting results', async () => {
  const rpc = piCatalog([
    { provider: 'a', id: 'cached', label: 'HF cache', rank: 1 },
    { provider: 'a', id: 'other', label: 'preset', rank: -5 },
    { provider: 'b', id: 'default', label: 'HF cache' },
    { provider: 'z', id: 'primary', label: 'HF cache', rank: -1 },
    { provider: 'a', id: 'default', label: 'hf CACHE', rank: 0 },
  ]);
  const { count, models } = await modelCatalog(rpc, 'pi', 'hf cache', 3);
  assert.equal(count, 4);
  assert.deepEqual(models.map(item => item.id), ['z/primary', 'a/default', 'b/default']);
  assert.equal(formatModel(models[0]), 'z/primary · HF cache');
});

test('Pi model maps can disable defaults and individually enable xhigh and max', async () => {
  const rpc = piCatalog([
    { provider: 'p', id: 'plain', reasoning: false },
    { provider: 'p', id: 'defaults', reasoning: true },
    { provider: 'p', id: 'advanced', reasoning: true, label: 'preset',
      thinkingLevelMap: { off: null, minimal: null, high: null, xhigh: 'high' } },
    { provider: 'p', id: 'extended', reasoning: true, thinkingLevelMap: { xhigh: null, max: 'max' } },
  ]);
  const { models } = await modelCatalog(rpc, 'pi', 'p/', 10);
  assert.deepEqual(models.map(item => item.thinking), [
    ['low', 'medium', 'xhigh'],
    ['off', 'minimal', 'low', 'medium', 'high'],
    ['off', 'minimal', 'low', 'medium', 'high', 'max'],
    ['off'],
  ]);
  assert.equal(formatModel(models[0]), 'p/advanced · preset [low, medium, xhigh]');
  assert.equal(formatModel(models[3]), 'p/plain');
});
