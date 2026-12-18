import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

const { default: Player } = await import(`file://${join(root, 'radio-player.js')}`);
const { isMseSupported, createCushion, resolveMode, concatBytes } = Player._helpers;

test('isMseSupported usa MediaSource.isTypeSupported("audio/mpeg")', () => {
  assert.equal(isMseSupported({}), false);
  assert.equal(isMseSupported({ MediaSource: {} }), false);
  assert.equal(isMseSupported({ MediaSource: { isTypeSupported: () => false } }), false);
  assert.equal(isMseSupported({ MediaSource: { isTypeSupported: (t) => t === 'audio/mpeg' } }), true);
  assert.equal(
    isMseSupported({ MediaSource: { isTypeSupported: () => { throw new Error('boom'); } } }),
    false
  );
  // Safari antigo expõe WebKitMediaSource
  assert.equal(isMseSupported({ WebKitMediaSource: { isTypeSupported: () => true } }), true);
});

test('resolveMode: query ?player= manda em tudo', () => {
  const cfg = { mode: 'auto' };
  const withMse = { MediaSource: { isTypeSupported: () => true } };
  const withoutMse = {};

  assert.equal(resolveMode(cfg, '?player=element', withMse), 'element');
  assert.equal(resolveMode(cfg, '?player=mse', withoutMse), 'mse');
  assert.equal(resolveMode(cfg, '?radio_perf=1', withMse), 'mse');
  assert.equal(resolveMode(cfg, '', withMse), 'mse');
  assert.equal(resolveMode(cfg, '', withoutMse), 'element');
  assert.equal(resolveMode({ mode: 'element' }, '', withMse), 'element');
  assert.equal(resolveMode({ mode: 'mse' }, '', withoutMse), 'mse');
});

test('createCushion: começa em 0,4 s e sobe 0,3 s por waiting até 1,5 s', () => {
  const c = createCushion({ startS: 0.4, maxS: 1.5, stepS: 0.3 });
  assert.equal(c.value(), 0.4);
  assert.equal(c.onWaiting(), 0.7);
  assert.equal(c.onWaiting(), 1.0);
  assert.equal(c.onWaiting(), 1.3);
  assert.equal(c.onWaiting(), 1.5);
  assert.equal(c.onWaiting(), 1.5);   // teto
  assert.equal(c.reset(), 0.4);
  assert.equal(c.value(), 0.4);
});

test('concatBytes junta dois Uint8Array sem perder bytes', () => {
  const out = concatBytes(new Uint8Array([1, 2]), new Uint8Array([3, 4, 5]));
  assert.deepEqual(Array.from(out), [1, 2, 3, 4, 5]);
});

test('API pública do player expõe state/perf/mode sem DOM', () => {
  assert.equal(typeof Player.state, 'function');
  assert.equal(typeof Player.perf, 'function');
  assert.equal(typeof Player.mode, 'function');
  // sem init no DOM, mode continua o default do módulo
  assert.equal(Player.mode(), 'element');
});
