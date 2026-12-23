import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (name) => readFileSync(join(root, name), 'utf8');

test('runtime do site aponta para os streams no domínio do air-gateway', () => {
  const files = [
    'index.html',
    'secundary/index.html',
    'painel/index.html',
    'radio-player.js',
    'radio-stream.js',
    'radio-recorder.js',
    'radio-analytics.js',
  ];
  for (const name of files) {
    const text = read(name);
    assert.match(text, /airgateway\.iguspotters\.com\.br\/(sbfi|sbfi2)/, `${name} sem URL nova de stream`);
    assert.doesNotMatch(text, /ic\.iguspotters\.com\.br/, `${name} ainda referencia o host antigo`);
  }
  assert.match(read('secundary/index.html'), /airgateway\.iguspotters\.com\.br\/sbfi2/);
});

test('sw.js v26 nunca cacheia os streams (host novo e antigo da transição)', () => {
  const sw = read('sw.js');
  assert.match(sw, /const CACHE_NAME = 'sbfi-atc-v26';/);
  assert.match(sw, /const STREAM_HOSTS = \[[\s\S]*airgateway\.iguspotters\.com\.br[\s\S]*ic\.iguspotters\.com\.br[\s\S]*\];/);
  assert.match(sw, /return STREAM_HOSTS\.some\(host => url\.includes\(host\)\)/);
});
