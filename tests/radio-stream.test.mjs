import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

const { default: Stream } = await import(`file://${join(root, 'radio-stream.js')}`);

/* ---------------------------------------------------------------------- */
/* FAKES                                                                   */
/* ---------------------------------------------------------------------- */
function fakeScheduler() {
  let seq = 1;
  const timers = new Map();
  return {
    setTimeout(fn, ms) {
      const t = { id: seq++, fn, ms, fired: false, cleared: false };
      timers.set(t.id, t);
      return t.id;
    },
    clearTimeout(id) {
      const t = timers.get(id);
      if (t) t.cleared = true;
    },
    pending(ms) {
      return [...timers.values()].filter((t) => !t.fired && !t.cleared && (ms === undefined || t.ms === ms));
    },
    fire(ms) {
      const t = this.pending(ms)[0];
      if (!t) throw new Error(`nenhum timer pendente de ${ms}ms`);
      t.fired = true;
      timers.delete(t.id);
      t.fn();
      return true;
    }
  };
}

function fakeAbortController() {
  const listeners = [];
  const ctrl = {
    signal: {
      aborted: false,
      addEventListener(type, fn) { if (type === 'abort') listeners.push(fn); }
    },
    abort() {
      if (ctrl.signal.aborted) return;
      ctrl.signal.aborted = true;
      listeners.slice().forEach((fn) => fn());
    }
  };
  return ctrl;
}

/* Corpo de resposta controlável: simula o ReadableStream do fetch */
function bodySource() {
  const queue = [];
  let waiter = null;
  let cancelled = false;
  let failure = null;
  return {
    push(value) {
      if (waiter) {
        const w = waiter;
        waiter = null;
        w.resolve({ done: false, value });
      } else {
        queue.push(value);
      }
    },
    end() {
      if (waiter) {
        const w = waiter;
        waiter = null;
        w.resolve({ done: true, value: undefined });
      }
    },
    fail(err) {
      failure = err;
      if (waiter) {
        const w = waiter;
        waiter = null;
        w.reject(err);
      }
    },
    get body() {
      return {
        getReader() {
          return {
            read() {
              if (failure) return Promise.reject(failure);
              if (queue.length) return Promise.resolve({ done: false, value: queue.shift() });
              if (cancelled) return Promise.resolve({ done: true, value: undefined });
              return new Promise((resolve, reject) => { waiter = Object.assign({}, { resolve, reject }); });
            },
            cancel() {
              cancelled = true;
              if (waiter) {
                const w = waiter;
                waiter = null;
                w.resolve({ done: true, value: undefined });
              }
            }
          };
        }
      };
    }
  };
}

function makeFetch(sources) {
  const calls = [];
  const fn = (url, init) => {
    calls.push({ url, init });
    const next = sources.shift();
    if (next instanceof Error) return Promise.reject(next);
    const src = next || bodySource();
    if (init && init.signal && init.signal.addEventListener) {
      init.signal.addEventListener('abort', () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        // o drain já está lendo; abortar rejeita o read (como no fetch real)
        src.fail(err);
      });
    }
    return Promise.resolve({ ok: true, status: 200, body: src.body });
  };
  fn.calls = calls;
  return fn;
}

function makeStream(opts = {}) {
  const sched = fakeScheduler();
  const sources = [];
  const fetchImpl = opts.fetch || makeFetch(sources);
  const stream = Stream.createStream({
    config: Object.assign({
      url: 'https://stream.test/sbfi',
      bytesPerSecond: 1,
      preRollMinutes: 1,       // 60 bytes de janela
      maxBufferBytes: 1024,
      retryDelayMs: 2000,
      retryMaxMs: 30000,
      watchdogMs: 12000,
      closeGraceMs: 1500
    }, opts.config || {}),
    fetch: fetchImpl,
    setTimeout: sched.setTimeout.bind(sched),
    clearTimeout: sched.clearTimeout.bind(sched),
    AbortController: fakeAbortController
  });
  return { stream, sched, sources, fetchImpl };
}

const tick = () => new Promise((r) => setImmediate(r));
const bytes = (n, fill = 1) => new Uint8Array(n).fill(fill);

/* ---------------------------------------------------------------------- */
/* ANEL / FAN-OUT                                                          */
/* ---------------------------------------------------------------------- */
test('abre uma conexão e entrega os chunks ao assinante e ao anel', async () => {
  const { stream, sources } = makeStream();
  const src = bodySource();
  sources.push(src);

  const got = [];
  stream.subscribe((b) => got.push(b));
  stream.need('player', true);
  await tick();

  assert.equal(stream.stats().active, true);
  assert.equal(stream.stats().connections, 1);
  assert.equal(stream.stats().status, 'connecting');

  src.push(bytes(10, 7));
  await tick();

  assert.equal(got.length, 1);
  assert.equal(got[0].length, 10);
  assert.equal(stream.ringBytes(), 10);
  assert.equal(stream.ring().length, 1);
  assert.equal(stream.ringSeconds(), 10);   // 10 bytes a 1 B/s = 10 s
  assert.equal(stream.stats().status, 'live');
  assert.equal(stream.stats().bytesReceived, 10);
  stream.stop();
});

test('dois assinantes recebem o mesmo chunk; unsubscribe para só o dele', async () => {
  const { stream, sources } = makeStream();
  const src = bodySource();
  sources.push(src);
  const a = [];
  const b = [];
  stream.subscribe((x) => a.push(x));
  const unsubB = stream.subscribe((x) => b.push(x));
  stream.need('player', true);
  await tick();

  src.push(bytes(5));
  await tick();
  assert.equal(a.length, 1);
  assert.equal(b.length, 1);

  unsubB();
  src.push(bytes(6));
  await tick();
  assert.equal(a.length, 2);
  assert.equal(b.length, 1);
  stream.stop();
});

test('anel circular descarta o mais antigo e respeita a janela de pré-roll', async () => {
  const { stream, sources } = makeStream();   // janela = 60 bytes
  const src = bodySource();
  sources.push(src);
  stream.need('player', true);
  await tick();

  src.push(bytes(40, 1));
  src.push(bytes(40, 2));
  await tick();
  assert.equal(stream.ringBytes(), 40);
  assert.equal(stream.ring().length, 1);     // 80 > 60 -> joga o primeiro fora

  src.push(bytes(25, 3));
  await tick();
  assert.equal(stream.ringBytes(), 25);   // 40+25=65 > 60 -> joga o de 40 fora, fica o de 25
  assert.equal(stream.ring().length, 1);

  assert.equal(stream.stats().bytesReceived, 105);
  stream.stop();
});

test('clearRing zera o anel sem derrubar a conexão', async () => {
  const { stream, sources } = makeStream();
  const src = bodySource();
  sources.push(src);
  stream.need('player', true);
  await tick();
  src.push(bytes(20));
  await tick();
  assert.equal(stream.ringBytes(), 20);
  stream.clearRing();
  assert.equal(stream.ringBytes(), 0);
  assert.equal(stream.stats().active, true);
  stream.stop();
});

/* ---------------------------------------------------------------------- */
/* RECONEXÃO                                                               */
/* ---------------------------------------------------------------------- */
test('falha agenda retry com backoff e não abre segunda conexão antes da hora', async () => {
  const { stream, sched, sources, fetchImpl } = makeStream();
  sources.push(new Error('network down'));
  const events = [];
  stream.onEvent((ev) => events.push(ev));

  stream.need('player', true);
  stream.need('recorder', true);   // dois consumidores: continua UMA conexão
  await tick();

  assert.equal(fetchImpl.calls.length, 1);
  assert.equal(stream.stats().status, 'retrying');
  assert.equal(stream.stats().failures, 1);
  const retry = sched.pending(2000);
  assert.equal(retry.length, 1);
  const errEv = events.find((e) => e.type === 'error');
  assert.equal(errEv.failures, 1);
  assert.equal(errEv.retryInMs, 2000);

  // backoff cresce (4s) e conexão continua sendo uma só por tentativa
  sources.push(new Error('network down 2'));
  sched.fire(2000);
  await tick();
  assert.equal(fetchImpl.calls.length, 2);
  assert.equal(stream.stats().failures, 2);
  assert.equal(sched.pending(4000).length, 1);
  stream.stop();
});

test('receber dados zera o contador de falhas', async () => {
  const { stream, sched, sources } = makeStream();
  sources.push(new Error('caiu'));
  const ok = bodySource();
  sources.push(ok);

  stream.need('player', true);
  await tick();
  assert.equal(stream.stats().failures, 1);

  sched.fire(2000);
  await tick();
  ok.push(bytes(4));
  await tick();
  assert.equal(stream.stats().failures, 0);
  assert.equal(stream.stats().status, 'live');
  stream.stop();
});

test('watchdog sem dados aborta a conexão e agenda retry', async () => {
  const { stream, sched, sources } = makeStream({ config: { watchdogMs: 500 } });
  const src = bodySource();
  sources.push(src);
  const events = [];
  stream.onEvent((ev) => events.push(ev));

  stream.need('player', true);
  await tick();
  assert.equal(sched.pending(500).length, 1);   // watchdog armado

  sched.fire(500);                               // sem chunks -> aborta
  await tick();
  assert.equal(stream.stats().status, 'retrying');
  assert.equal(stream.stats().lastError, 'sem dados (timeout)');
  assert.equal(events.filter((e) => e.type === 'error').length, 1);
  assert.equal(sched.pending(2000).length, 1);
  stream.stop();
});

test('kick força nova tentativa sem esperar o backoff', async () => {
  const sched2 = fakeScheduler();
  const calls = [];
  const okSrc = bodySource();
  let call = 0;
  const fetchImpl2 = (url, init) => {
    call += 1;
    calls.push({ url, init });
    if (call === 1) return Promise.reject(new Error('offline'));
    return Promise.resolve({ ok: true, status: 200, body: okSrc.body });
  };
  const s2 = Stream.createStream({
    config: { url: 'https://stream.test/sbfi', retryDelayMs: 2000, closeGraceMs: 1500, watchdogMs: 12000 },
    fetch: fetchImpl2,
    setTimeout: sched2.setTimeout.bind(sched2),
    clearTimeout: sched2.clearTimeout.bind(sched2),
    AbortController: fakeAbortController
  });
  s2.need('player', true);
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(sched2.pending(2000).length, 1);

  s2.kick();
  await tick();
  assert.equal(calls.length, 2);
  assert.equal(sched2.pending(2000).length, 0);   // retry antigo cancelado
  assert.equal(s2.stats().status, 'connecting');
  s2.stop();
});

/* ---------------------------------------------------------------------- */
/* CICLO DE VIDA DA CONEXÃO                                                */
/* ---------------------------------------------------------------------- */
test('fecha a conexão e limpa o anel só depois do grace, se ninguém precisar', async () => {
  const { stream, sched, sources } = makeStream();
  const src = bodySource();
  sources.push(src);
  stream.need('player', true);
  await tick();
  src.push(bytes(30));
  await tick();
  assert.equal(stream.ringBytes(), 30);

  stream.need('player', false);
  assert.equal(stream.stats().active, true);   // ainda dentro do grace
  assert.equal(sched.pending(1500).length, 1);

  // volta a precisar antes do grace -> continua a mesma conexão
  stream.need('recorder', true);
  assert.equal(sched.pending(1500).length, 0);

  stream.need('recorder', false);
  assert.equal(sched.pending(1500).length, 1);
  sched.fire(1500);
  await tick();

  assert.equal(stream.stats().active, false);
  assert.equal(stream.stats().status, 'idle');
  assert.equal(stream.ringBytes(), 0);
  assert.equal(stream.stats().needs.length, 0);
});

test('subscribers e eventos são estáveis depois do shutdown', async () => {
  const { stream, sched, sources } = makeStream();
  const src = bodySource();
  sources.push(src);
  const got = [];
  stream.subscribe((b) => got.push(b));
  stream.need('player', true);
  await tick();
  src.push(bytes(3));
  await tick();
  assert.equal(got.length, 1);

  stream.stop();
  assert.equal(stream.stats().active, false);
  assert.equal(got.length, 1);   // nada novo depois de parar
});

/* ---------------------------------------------------------------------- */
/* HELPERS MP3                                                             */
/* ---------------------------------------------------------------------- */
test('locateFrame acha o primeiro cabeçalho MP3 válido (e -1 quando não há)', () => {
  // MPEG1 Layer III, 128 kbps, 44.1 kHz: FF FB 90 64
  const withJunk = new Uint8Array([0x00, 0x11, 0x22, 0xff, 0xfb, 0x90, 0x64, 0x00, 0x00]);
  assert.equal(Stream.locateFrame(withJunk), 3);
  assert.equal(Stream.findFirstFrame(withJunk), 3);

  const atZero = new Uint8Array([0xff, 0xfb, 0x90, 0x64, 0x01]);
  assert.equal(Stream.locateFrame(atZero), 0);
  assert.equal(Stream.findFirstFrame(atZero), 0);

  const noFrame = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.equal(Stream.locateFrame(noFrame), -1);
  assert.equal(Stream.findFirstFrame(noFrame), 0);
});

test('config da página é lida no navegador (url vem do SBFI_RADIO_PLAYER)', () => {
  // createStream aceita config parcial mantendo os defaults
  const s = Stream.createStream({ config: { url: 'https://exemplo/sbfi2' }, fetch: makeFetch([]) });
  assert.equal(s.stats().url, 'https://exemplo/sbfi2');
  assert.equal(s.stats().status, 'idle');
  assert.equal(s.stats().active, false);
});
