/* ==========================================================================
   RADIO STREAM — dona da única conexão com o Icecast
   --------------------------------------------------------------------------
   Um só fetch (CORS, no-store) por aba alimenta todos os consumidores:

     - anel circular com o pré-roll (últimos preRollMinutes do áudio)
       -> pré-roll + gravação em MP3 cru (radio-recorder.js)
     - assinantes de chunk (onChunk), usados pelo player no modo MSE
       (radio-player.js -> SourceBuffer audio/mpeg)

   O gravador e o player NÃO abrem conexão própria; eles apenas pedem a
   conexão com `need('player', true/false)` / `need('recorder', true/false)`
   e recebem os bytes daqui. A conexão fica de pé enquanto algum consumidor
   precisar (e fecha, limpando o anel, depois de `closeGraceMs` sem ninguém).

   Reconexão é responsabilidade deste módulo: um único AbortController, um
   único backoff (2s -> 4s -> 8s -> 16s -> 30s), watchdog de dados parados
   (12s sem chunk aborta e reconecta) e `kick()` para forçar nova tentativa
   quando o aparelho volta a ficar online.

   Sem dependência: roda no navegador (window.SbfiRadioStream) e no Node
   (module.exports) — os testes usam createStream({fetch, setTimeout, ...}).
   ========================================================================== */
(function (root) {
  'use strict';

  var DEFAULTS = {
    url: 'https://airgateway.iguspotters.com.br/sbfi',
    bytesPerSecond: 4096,     // 32 kbps CBR: é o relógio do anel de pré-roll
    preRollMinutes: 2,
    maxBufferBytes: 2097152,  // teto de segurança se o bitrate subir
    retryDelayMs: 2000,
    retryMaxMs: 30000,
    watchdogMs: 12000,        // sem chunk por isso -> conexão considerada travada
    closeGraceMs: 1500,       // espera antes de fechar quando ninguém precisa
    debug: false
  };

  // Primeiro frame MPEG Layer III válido (0xFF 0xE0..., Layer III, bitrate e
  // sample rate válidos). Devolve -1 se não achar — diferencia "achou na
  // posição 0" de "não achou".
  function locateFrame(b) {
    if (!b || b.length < 4) return -1;
    var limit = Math.min(b.length - 4, 16384);
    for (var i = 0; i < limit; i++) {
      if (b[i] !== 0xff || (b[i + 1] & 0xe0) !== 0xe0) continue;
      var version = (b[i + 1] >> 3) & 3;   // 3=MPEG1, 2=MPEG2, 0=MPEG2.5
      var layer = (b[i + 1] >> 1) & 3;     // 1=Layer III
      var bitrate = (b[i + 2] >> 4) & 15;
      var sampleRate = (b[i + 2] >> 2) & 3;
      if (version !== 1 && layer === 1 && bitrate > 0 && bitrate < 15 && sampleRate !== 3) return i;
    }
    return -1;
  }

  // Compatível com o cortador do gravador: devolve 0 quando não acha
  function findFirstFrame(b) {
    var i = locateFrame(b);
    return i < 0 ? 0 : i;
  }

  function createStream(env) {
    env = env || {};
    var cfg = Object.assign({}, DEFAULTS, env.config || {});
    var fetchFn = env.fetch || (typeof fetch === 'function' ? fetch : null);
    var setT = env.setTimeout || function (fn, ms) { return setTimeout(fn, ms); };
    var clearT = env.clearTimeout || function (id) { clearTimeout(id); };
    var AbortImpl = env.AbortController || (typeof AbortController !== 'undefined' ? AbortController : null);

    var needs = {};          // { player: true, recorder: true }
    var active = false;
    var status = 'idle';     // idle | connecting | live | retrying
    var controller = null;
    var reader = null;
    var retryTimer = null;
    var watchdogTimer = null;
    var closeTimer = null;
    var runSeq = 0;
    var failures = 0;
    var connections = 0;
    var bytesReceived = 0;
    var chunksReceived = 0;
    var lastError = '';
    var chunkSubs = [];
    var eventSubs = [];

    var ring = [];
    var ringBytes = 0;

    function log() {
      if (!cfg.debug || typeof console === 'undefined') return;
      console.log.apply(console, ['[stream]'].concat(Array.prototype.slice.call(arguments)));
    }

    function emit(ev) {
      eventSubs.slice().forEach(function (fn) {
        try { fn(ev); } catch (e) { /* assinante nunca derruba a conexão */ }
      });
    }

    function setStatus(s) {
      if (status === s) return;
      status = s;
      emit({ type: 'status', status: s });
    }

    /* ------------------------------------------------------------------ */
    /* ANEL CIRCULAR (pré-roll)                                            */
    /* ------------------------------------------------------------------ */
    function ringLimit() {
      return Math.round(cfg.preRollMinutes * 60 * cfg.bytesPerSecond);
    }

    function trimRing() {
      var limite = ringLimit();
      while (ring.length > 1 && (ringBytes > limite || ringBytes > cfg.maxBufferBytes)) {
        ringBytes -= ring[0].length;
        ring.shift();
      }
    }

    function clearRing() {
      ring = [];
      ringBytes = 0;
    }

    function msOf(bytes) {
      return Math.round(bytes / cfg.bytesPerSecond * 1000);
    }

    function feed(bytes) {
      if (!bytes || !bytes.length) return;
      ring.push(bytes);
      ringBytes += bytes.length;
      trimRing();
      bytesReceived += bytes.length;
      chunksReceived += 1;
      failures = 0;
      lastError = '';
      if (status === 'connecting') setStatus('live');
      chunkSubs.slice().forEach(function (fn) {
        try { fn(bytes); } catch (e) { /* ignora */ }
      });
    }

    /* ------------------------------------------------------------------ */
    /* CONEXÃO                                                             */
    /* ------------------------------------------------------------------ */
    function clearWatchdog() {
      if (watchdogTimer) { clearT(watchdogTimer); watchdogTimer = null; }
    }

    function resetWatchdog() {
      clearWatchdog();
      watchdogTimer = setT(function () {
        watchdogTimer = null;
        if (!active) return;
        lastError = 'sem dados (timeout)';
        if (controller) { try { controller.abort(); } catch (e) { /* ignora */ } }
      }, cfg.watchdogMs);
    }

    function clearRetry() {
      if (retryTimer) { clearT(retryTimer); retryTimer = null; }
    }

    function stopReader() {
      clearWatchdog();
      if (reader) {
        try { reader.cancel(); } catch (e) { /* ignora */ }
        reader = null;
      }
      if (controller) {
        try { controller.abort(); } catch (e) { /* ignora */ }
        controller = null;
      }
    }

    function drain(signal) {
      if (!fetchFn) return Promise.reject(new Error('fetch indisponível'));
      return fetchFn(cfg.url, { mode: 'cors', cache: 'no-store', signal: signal }).then(function (res) {
        if (!res.ok || !res.body) throw new Error('HTTP ' + res.status + ' sem corpo');
        var rd = res.body.getReader();
        reader = rd;
        resetWatchdog();
        function pump() {
          return rd.read().then(function (r) {
            if (r.done) return;
            feed(r.value);
            resetWatchdog();
            return pump();
          });
        }
        return pump();
      });
    }

    function scheduleRetry() {
      if (!active) return;
      failures += 1;
      var delay = Math.min(cfg.retryDelayMs * Math.pow(2, failures - 1), cfg.retryMaxMs);
      setStatus('retrying');
      emit({ type: 'error', message: lastError || 'falha na conexão', failures: failures, retryInMs: delay });
      log('falha (' + failures + '): ' + (lastError || '?') + ' -> retry em ' + delay + 'ms');
      clearRetry();
      retryTimer = setT(function () {
        retryTimer = null;
        if (!active) return;
        startRun();
      }, delay);
    }

    function startRun() {
      if (!active) return;
      var myRun = ++runSeq;
      stopReader();
      controller = AbortImpl ? new AbortImpl() : null;
      connections += 1;
      lastError = '';
      setStatus('connecting');
      var signal = controller ? controller.signal : undefined;
      drain(signal).then(function () {
        if (!active || myRun !== runSeq) return;
        lastError = 'stream encerrado';
        scheduleRetry();
      }, function (e) {
        if (!active || myRun !== runSeq) return;
        if (!lastError) lastError = (e && e.message) ? e.message : 'falha na conexão';
        scheduleRetry();
      });
    }

    function hasNeeds() {
      return Object.keys(needs).some(function (k) { return !!needs[k]; });
    }

    function shutdown() {
      active = false;
      runSeq += 1;          // invalida promises pendentes
      clearRetry();
      stopReader();
      clearRing();
      failures = 0;
      lastError = '';
      setStatus('idle');
      emit({ type: 'close' });
      log('conexão fechada');
    }

    function scheduleClose() {
      if (closeTimer) return;
      closeTimer = setT(function () {
        closeTimer = null;
        if (hasNeeds()) return;
        shutdown();
      }, cfg.closeGraceMs);
    }

    /* ------------------------------------------------------------------ */
    /* API                                                                 */
    /* ------------------------------------------------------------------ */
    function need(who, on) {
      if (on) {
        needs[who] = true;
        if (closeTimer) { clearT(closeTimer); closeTimer = null; }
        if (!active) {
          active = true;
          failures = 0;
          startRun();
        } else if (status === 'retrying' && !retryTimer) {
          startRun();
        }
      } else {
        delete needs[who];
        if (active && !hasNeeds()) scheduleClose();
      }
    }

    // Força nova tentativa agora quando o aparelho volta online
    function kick() {
      if (!active || status !== 'retrying') return;
      clearRetry();
      startRun();
    }

    function subscribe(fn) {
      if (typeof fn !== 'function') return function () {};
      chunkSubs.push(fn);
      return function () {
        var i = chunkSubs.indexOf(fn);
        if (i >= 0) chunkSubs.splice(i, 1);
      };
    }

    function onEvent(fn) {
      if (typeof fn !== 'function') return function () {};
      eventSubs.push(fn);
      return function () {
        var i = eventSubs.indexOf(fn);
        if (i >= 0) eventSubs.splice(i, 1);
      };
    }

    function configure(partial) {
      if (!partial) return cfg;
      Object.assign(cfg, partial);
      return cfg;
    }

    function stop() {
      if (closeTimer) { clearT(closeTimer); closeTimer = null; }
      shutdown();
    }

    return {
      configure: configure,
      need: need,
      kick: kick,
      subscribe: subscribe,
      onEvent: onEvent,
      ring: function () { return ring.slice(); },
      ringBytes: function () { return ringBytes; },
      ringSeconds: function () { return Math.round(msOf(ringBytes) / 1000); },
      clearRing: clearRing,
      stop: stop,
      stats: function () {
        return {
          active: active,
          status: status,
          url: cfg.url,
          failures: failures,
          connections: connections,
          bytesReceived: bytesReceived,
          chunksReceived: chunksReceived,
          subscribers: chunkSubs.length,
          needs: Object.keys(needs).filter(function (k) { return needs[k]; }),
          lastError: lastError,
          ringBytes: ringBytes,
          ringSeconds: Math.round(msOf(ringBytes) / 1000)
        };
      }
    };
  }

  /* ---------------------------------------------------------------------- */
  /* CONFIG DA PÁGINA (declarada antes dos scripts)                          */
  /* ---------------------------------------------------------------------- */
  function readPageConfig() {
    if (typeof window === 'undefined') return {};
    var s = window.SBFI_RADIO_STREAM || {};
    var p = window.SBFI_RADIO_PLAYER || {};
    var r = window.SBFI_RADIO_RECORDER || {};
    var out = Object.assign({}, s);
    if (!out.url) out.url = p.url || r.streamUrl || undefined;
    if (out.preRollMinutes === undefined && r.preRollMinutes !== undefined) out.preRollMinutes = r.preRollMinutes;
    if (out.bytesPerSecond === undefined && r.bytesPerSecond !== undefined) out.bytesPerSecond = r.bytesPerSecond;
    if (out.maxBufferBytes === undefined && r.maxBufferBytes !== undefined) out.maxBufferBytes = r.maxBufferBytes;
    if (out.debug === undefined) {
      out.debug = !!(window.location && /[?&]radio_stream_debug=1/.test(window.location.search));
    }
    Object.keys(out).forEach(function (k) { if (out[k] === undefined) delete out[k]; });
    return out;
  }

  var singleton = createStream({ config: readPageConfig() });

  var api = {
    DEFAULTS: DEFAULTS,
    createStream: createStream,
    locateFrame: locateFrame,
    findFirstFrame: findFirstFrame,
    configure: function (partial) { return singleton.configure(partial); },
    need: function (who, on) { return singleton.need(who, on); },
    kick: function () { return singleton.kick(); },
    subscribe: function (fn) { return singleton.subscribe(fn); },
    onEvent: function (fn) { return singleton.onEvent(fn); },
    ring: function () { return singleton.ring(); },
    ringBytes: function () { return singleton.ringBytes(); },
    ringSeconds: function () { return singleton.ringSeconds(); },
    clearRing: function () { return singleton.clearRing(); },
    stats: function () { return singleton.stats(); },
    stop: function () { return singleton.stop(); }
  };

  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.SbfiRadioStream = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null));
