/* ==========================================================================
   RADIO PLAYER — player da fonia ao vivo (SBFI / SBFI2)
   --------------------------------------------------------------------------
   Extraído do <script> inline que estava duplicado em index.html e
   secundary/index.html. Mantém o mesmo contrato de interface (#radioPlayer,
   #status, #playButton, strings de status, ícone play/pause, classe
   .needs-gesture) e adiciona o que o plano pede:

   - MODO MSE (conexão única): quando MediaSource suporta audio/mpeg
     (Chrome/Edge/Chromium desktop+Android, Safari macOS), os bytes vêm do
     SbfiRadioStream (radio-stream.js, o único fetch da aba) e são anexados
     num SourceBuffer audio/mpeg. O <audio> não abre conexão de rede.
   - MODO ELEMENT (fallback: Safari iOS/iPadOS, Firefox atual, navegadores
     sem MSE): <audio src="..."> direto, como antes — 2 conexões (a do
     elemento + a do radio-stream, que alimenta o pré-roll/gravador).
   - INÍCIO IMEDIATO: prepare() ao abrir a página (aba visível); autoplay
     mudo quando o navegador recusa autoplay com som; o primeiro gesto só
     desmuta/play — nunca recarrega o stream.
   - CUSHION ADAPTATIVO: começa com 0,4 s, sobe +0,3 s a cada waiting até
     1,5 s; realinhamento ao ao vivo só acima de 6 s (cooldown 30 s).

   Ajustes da página (declarar ANTES deste script):
     window.SBFI_RADIO_PLAYER = { url: 'https://airgateway.iguspotters.com.br/sbfi', mode: 'auto' };

   Query string:
     ?player=mse|element   força o modo (QA)
     ?radio_perf=1         marcos de tempo no console + window.sbfiRadioPlayer.perf()
     ?radio_debug=1        logs do módulo
   ========================================================================== */
(function (root) {
  'use strict';

  if (root && root.__sbfiRadioPlayerLoaded) return;
  if (root) root.__sbfiRadioPlayerLoaded = true;

  var DEFAULTS = {
    url: 'https://airgateway.iguspotters.com.br/sbfi',
    mode: 'auto',               // auto | mse | element
    playerSel: '#radioPlayer',
    playButtonSel: '#playButton',
    statusSel: '#status',       // null/'' quando a página não tem texto de status
    iconMode: 'material',       // material = troca .material-icons; class = classe .playing + aria-pressed
    gesture: 'any',             // any = primeiro toque/tecla em qualquer ponto; button = só o botão de play
    mediaTitle: '',             // título da sessão de mídia (tela de bloqueio/notificação); vazio = document.title
    cushionStartS: 0.4,
    cushionMaxS: 1.5,
    cushionStepS: 0.3,
    realignOverS: 6,            // buffer à frente maior que isso -> realinha
    realignCooldownMs: 30000,
    bufferKeepS: 30,            // MSE: quanto manter atrás do playhead
    trimEveryMs: 15000,
    waitingDebounceMs: 1500,
    liveConfirmMs: 1000,
    reconnectDelayMs: 3000,
    reconnectMaxMs: 30000,
    stallMs: 15000,
    headScanMax: 16384,
    pendingMaxBytes: 65536,     // fila do MSE enquanto o SourceBuffer ainda não abriu
    perf: false,
    debug: false
  };

  /* ------------------------------------------------------------------ */
  /* HELPERS (exportados para testes)                                    */
  /* ------------------------------------------------------------------ */
  function monotonicNow() {
    try {
      if (typeof performance !== 'undefined' && performance && typeof performance.now === 'function') {
        return performance.now();
      }
    } catch (e) { /* ignora */ }
    return Date.now();
  }

  var bootAt = monotonicNow();

  function isMseSupported(env) {
    env = env || (typeof window !== 'undefined' ? window : {});
    var MS = env.MediaSource || env.WebKitMediaSource;
    if (!MS || typeof MS.isTypeSupported !== 'function') return false;
    try {
      return !!MS.isTypeSupported('audio/mpeg');
    } catch (e) {
      return false;
    }
  }

  function createCushion(opts) {
    opts = opts || {};
    var start = opts.startS !== undefined ? opts.startS : 0.4;
    var max = opts.maxS !== undefined ? opts.maxS : 1.5;
    var step = opts.stepS !== undefined ? opts.stepS : 0.3;
    var value = start;
    return {
      value: function () { return value; },
      start: function () { return start; },
      max: function () { return max; },
      onWaiting: function () {
        value = Math.min(max, Math.round((value + step) * 100) / 100);
        return value;
      },
      reset: function () { value = start; return value; }
    };
  }

  function concatBytes(a, b) {
    var out = new Uint8Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
    return out;
  }

  function copyBytes(bytes) {
    var out = new Uint8Array(bytes.length);
    out.set(bytes, 0);
    return out;
  }

  function readSearch() {
    try { return (typeof location !== 'undefined' && location.search) || ''; } catch (e) { return ''; }
  }

  function readConfig() {
    var page = (typeof window !== 'undefined' && window.SBFI_RADIO_PLAYER) || {};
    var search = readSearch();
    var forced = /[?&]player=(mse|element)(?:&|=|$)/.exec(search);
    var cfg = Object.assign({}, DEFAULTS, page);
    if (forced) cfg.mode = forced[1];
    if (/[?&]radio_perf=1/.test(search)) cfg.perf = true;
    if (/[?&]radio_debug=1/.test(search)) cfg.debug = true;
    return cfg;
  }

  function resolveMode(cfg, search, env) {
    var m = /[?&]player=(mse|element)(?:&|=|$)/.exec(search || '');
    if (m) return m[1];
    if (cfg && (cfg.mode === 'mse' || cfg.mode === 'element')) return cfg.mode;
    return isMseSupported(env) ? 'mse' : 'element';
  }

  /* ------------------------------------------------------------------ */
  /* ESTADO DO MÓDULO                                                    */
  /* ------------------------------------------------------------------ */
  var CONFIG = readConfig();
  var player = null;
  var statusEl = null;
  var playButton = null;
  var stream = null;

  var mode = 'element';
  var engine = null;
  var shouldPlay = false;
  var gestureArmed = false;
  var reconnectAttempts = 0;
  var reconnectTimer = null;
  var engineRestartTimer = null;
  var waitingTimer = null;
  var liveTimer = null;
  var lastProgressAt = 0;
  var lastRealignAt = 0;
  var autoplayDataTried = false;

  // marcos de desempenho
  var perfMarks = [{ name: 'boot', t: 0 }];
  var prepareAt = null;
  var firstChunkAt = null;
  var sourceOpenAt = null;
  var joinAt = null;
  var playingAt = null;
  var audibleAt = null;
  var mutedPlayingAt = null;
  var pendingGestureAt = null;
  var clickToAudibleMs = null;

  function nowMs() { return Math.round(monotonicNow() - bootAt); }

  function perfMark(name) {
    var t = nowMs();
    perfMarks.push({ name: name, t: t });
    if (name === 'prepare') prepareAt = t;
    if (name === 'first-chunk' && firstChunkAt === null) firstChunkAt = t;
    if (name === 'sourceopen') sourceOpenAt = t;
    if (name === 'join' && joinAt === null) joinAt = t;
    if (CONFIG.perf || CONFIG.debug) {
      try { console.log('[player] ' + name + ' +' + t + 'ms'); } catch (e) { /* ignora */ }
    }
    return t;
  }

  function perfSummary() {
    var out = {
      mode: mode,
      marks: perfMarks.slice()
    };
    if (prepareAt !== null) out.prepare_ms = prepareAt;
    if (firstChunkAt !== null && prepareAt !== null) out.first_chunk_ms = firstChunkAt - prepareAt;
    if (sourceOpenAt !== null && prepareAt !== null) out.sourceopen_ms = sourceOpenAt - prepareAt;
    if (joinAt !== null && prepareAt !== null) out.join_ms = joinAt - prepareAt;
    if (playingAt !== null && prepareAt !== null) out.start_ms = playingAt - prepareAt;
    if (mutedPlayingAt !== null && prepareAt !== null) out.muted_playing_ms = mutedPlayingAt - prepareAt;
    if (audibleAt !== null && prepareAt !== null) out.prepare_to_audible_ms = audibleAt - prepareAt;
    if (clickToAudibleMs !== null) out.click_to_audible_ms = clickToAudibleMs;
    out.stream = stream ? stream.stats() : null;
    out.player = {
      paused: player ? player.paused : null,
      muted: player ? player.muted : null,
      readyState: player ? player.readyState : null,
      bufferAhead: bufferAhead()
    };
    return out;
  }

  function perfTable() {
    var rows = perfMarks.map(function (m) { return m.name + '\t+' + m.t + ' ms'; });
    var summary = perfSummary();
    rows.push('---');
    rows.push('mode=' + summary.mode +
      ' start_ms=' + (summary.start_ms !== undefined ? summary.start_ms : '-') +
      ' click_to_audible_ms=' + (summary.click_to_audible_ms !== undefined ? summary.click_to_audible_ms : '-') +
      ' first_chunk_ms=' + (summary.first_chunk_ms !== undefined ? summary.first_chunk_ms : '-') +
      ' connections=' + (summary.stream ? summary.stream.connections : '-'));
    var text = rows.join('\n');
    try { console.log(text); } catch (e) { /* ignora */ }
    return text;
  }

  /* ------------------------------------------------------------------ */
  /* UTILITÁRIOS DE UI/ESTADO                                            */
  /* ------------------------------------------------------------------ */
  function log() {
    if (!CONFIG.debug) return;
    try { console.log.apply(console, ['[player]'].concat(Array.prototype.slice.call(arguments))); } catch (e) { /* ignora */ }
  }

  function setStatus(text, live) {
    if (!statusEl) return;
    statusEl.textContent = text;
    statusEl.classList.toggle('live', !!live);
  }

  function isAudible() {
    return !!(player && !player.paused && !player.muted);
  }

  function bufferedEnd() {
    try {
      var b = player && player.buffered;
      if (!b || !b.length) return 0;
      return b.end(b.length - 1);
    } catch (e) { return 0; }
  }

  function bufferAhead() {
    try {
      if (!player) return 0;
      return Math.max(0, bufferedEnd() - player.currentTime);
    } catch (e) { return 0; }
  }

  // Se o buffer acumulou enquanto esperava o gesto (autoplay bloqueado), o
  // playhead fica no passado: ao liberar o som, pula para o ao vivo.
  function syncToLiveEdge() {
    if (!player || !engine || !engine.cushion) return;
    try {
      var end = bufferedEnd();
      if (!end) return;
      var c = engine.cushion.value();
      if (end - player.currentTime > c + 0.5) {
        player.currentTime = Math.max(0, end - c);
        perfMark('jump-live');
      }
    } catch (e) { /* ignora */ }
  }

  function updatePlayIcon() {
    if (!playButton) return;
    var audible = isAudible();
    // Controles na tela de bloqueio / notificação (Media Session)
    try {
      if (typeof navigator !== 'undefined' && navigator.mediaSession) {
        navigator.mediaSession.playbackState = audible ? 'playing' : 'paused';
      }
    } catch (e) { /* ignora */ }
    if (CONFIG.iconMode === 'class') {
      playButton.classList.toggle('playing', audible);
      playButton.setAttribute('aria-pressed', audible ? 'true' : 'false');
      return;
    }
    var icon = playButton.querySelector('.material-icons');
    if (icon) icon.textContent = audible ? 'pause' : 'play_arrow';
    playButton.classList.toggle('playing', audible);
  }

  // Media Session: título/ícone na tela de bloqueio e ações play/pause do
  // sistema (fone, notificação, tela bloqueada) falando com o mesmo player.
  function mediaPlay() {
    if (!player) return;
    if (!shouldPlay) {
      pendingGestureAt = nowMs();
      perfMark('gesture');
      resumeAfterPause();
      return;
    }
    if (!isAudible()) startAudibleFromGesture();
  }

  function setupMediaSession() {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    try {
      if (typeof MediaMetadata === 'function') {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: CONFIG.mediaTitle || (document && document.title) || 'Fonia ao vivo',
          artist: 'IGU/SBFI ATC',
          album: 'Fonia ao vivo',
          artwork: [{ src: '/favicon/android-chrome-512x512.png', sizes: '512x512', type: 'image/png' }]
        });
      }
      navigator.mediaSession.setActionHandler('play', mediaPlay);
      navigator.mediaSession.setActionHandler('pause', function () { if (player) pauseByUser(); });
      navigator.mediaSession.setActionHandler('stop', function () { if (player) pauseByUser(); });
    } catch (e) { /* ignora */ }
  }

  /* ------------------------------------------------------------------ */
  /* GESTO (desmutar sem recarregar)                                     */
  /* ------------------------------------------------------------------ */
  function disarmGestureUnlock() {
    if (!gestureArmed) return;
    gestureArmed = false;
    if (playButton) playButton.classList.remove('needs-gesture');
    document.removeEventListener('pointerdown', onGesture, true);
    document.removeEventListener('touchstart', onGesture, true);
    document.removeEventListener('keydown', onGesture, true);
  }

  function isPlayButtonEvent(ev) {
    var t = ev && ev.target;
    while (t && t !== document) {
      if (playButton && (t === playButton || (playButton.contains && playButton.contains(t)))) return true;
      t = t.parentNode;
    }
    return false;
  }

  function onGesture(ev) {
    if (isPlayButtonEvent(ev)) return;   // o clique no botão é tratado lá embaixo
    if (!gestureArmed) return;
    startAudibleFromGesture();
  }

  function armGestureUnlock() {
    if (gestureArmed) return;
    gestureArmed = true;
    if (playButton) playButton.classList.add('needs-gesture');
    if (CONFIG.gesture === 'button') return;   // só o clique no botão destrava
    document.addEventListener('pointerdown', onGesture, true);
    document.addEventListener('touchstart', onGesture, true);
    document.addEventListener('keydown', onGesture, true);
  }

  // Precisa rodar DENTRO do gesto (Safari/iOS só libera play síncrono)
  function startAudibleFromGesture() {
    if (!player) return;
    pendingGestureAt = nowMs();
    perfMark('gesture');
    disarmGestureUnlock();
    syncToLiveEdge();
    if (player.muted) player.muted = false;
    if (player.paused) {
      if (!engine) {
        shouldPlay = true;
        buildEngine();   // element: play síncrono; mse: sourceopen assíncrono
        return;
      }
      if (stream) stream.need('player', true);
      handlePlayPromise(player.play());
    } else {
      onAudiblePlaying();   // já tocava mudo: só desmutou
    }
  }

  /* ------------------------------------------------------------------ */
  /* PLAY / PROMISES                                                     */
  /* ------------------------------------------------------------------ */
  function handlePlayPromise(p) {
    if (!p || typeof p.then !== 'function') return;
    p.then(function () {
      if (player.muted) onMutedPlaying();
      else onAudiblePlaying();
    }, onPlayRejected);
  }

  function attemptAudiblePlay() {
    if (!player) return;
    player.muted = false;
    handlePlayPromise(player.play());
  }

  // Alguns navegadores recusam o play() enquanto não há mídia decodificada
  // (readyState < 2). Quando os primeiros dados chegam, tenta de novo com som
  // uma única vez — se o aparelho permitir autoplay, toca sozinho ao abrir.
  function retryAudibleWhenDataReady() {
    if (autoplayDataTried) return;
    if (!shouldPlay || !player || isAudible() || !player.paused) return;
    if (player.readyState < 2) return;
    autoplayDataTried = true;
    perfMark('autoplay-retry');
    attemptAudiblePlay();
  }

  function startMutedPlayback() {
    if (!player || !shouldPlay) return;
    player.muted = true;
    var p = player.play();
    if (!p || typeof p.then !== 'function') { onMutedPlaying(); return; }
    p.then(function () {
      if (player.muted) onMutedPlaying();
      else onAudiblePlaying();
    }, function (err) {
      if (err && err.name === 'AbortError') return;
      perfMark('muted-rejected');
      setStatus('Toque para ouvir');
      updatePlayIcon();
      armGestureUnlock();
    });
  }

  function onPlayRejected(err) {
    if (err && err.name === 'AbortError') return;
    perfMark('play-rejected:' + (err && err.name ? err.name : 'erro'));
    if (err && err.name === 'NotAllowedError') {
      if (shouldPlay) startMutedPlayback();
      return;
    }
    if (!player.muted) setStatus('Falha na conexão');
  }

  function onMutedPlaying() {
    if (!player || !player.muted) return;
    if (mutedPlayingAt === null) { mutedPlayingAt = nowMs(); perfMark('muted-playing'); }
    setStatus('Toque para ouvir');
    updatePlayIcon();
    armGestureUnlock();
  }

  function onAudiblePlaying() {
    if (!player || player.muted || player.paused) return;
    disarmGestureUnlock();
    updatePlayIcon();
    // "audível" só é verdadeiro com dados decodificados (readyState >= 2):
    // num stream lento o play() pode ter sido aceito antes de chegar áudio
    if (player.readyState < 2) return;
    if (audibleAt === null) {
      audibleAt = nowMs();
      perfMark('audible');
    }
    if (playingAt === null) {
      playingAt = nowMs();
      perfMark('playing');
    }
    if (pendingGestureAt !== null) {
      clickToAudibleMs = nowMs() - pendingGestureAt;
      perfMark('click-to-audible:' + clickToAudibleMs);
      pendingGestureAt = null;
    }
    confirmLive();
  }

  /* ------------------------------------------------------------------ */
  /* STATUS (sem piscar)                                                 */
  /* ------------------------------------------------------------------ */
  function scheduleWaiting() {
    clearTimeout(liveTimer); liveTimer = null;
    if (waitingTimer) return;
    waitingTimer = setTimeout(function () {
      waitingTimer = null;
      if (player && !player.paused && !player.muted) setStatus('Aguardando dados...');
    }, CONFIG.waitingDebounceMs);
  }

  function confirmLive() {
    clearTimeout(waitingTimer); waitingTimer = null;
    clearTimeout(liveTimer); liveTimer = null;
    liveTimer = setTimeout(function () {
      liveTimer = null;
      if (isAudible() && shouldPlay && player.readyState >= 2) {
        reconnectAttempts = 0;
        setStatus('AO VIVO', true);
      }
    }, CONFIG.liveConfirmMs);
  }

  /* ------------------------------------------------------------------ */
  /* ENGINE: MODO ELEMENT (fallback)                                     */
  /* ------------------------------------------------------------------ */
  function createElementEngine() {
    var cushion = createCushion({ startS: CONFIG.cushionStartS, maxS: CONFIG.cushionMaxS, stepS: CONFIG.cushionStepS });
    var aligned = false;

    function load() {
      perfMark('el-load');
      aligned = false;
      try {
        player.src = CONFIG.url;
        player.preload = 'auto';
        player.load();
      } catch (err) {
        setStatus('Falha na conexão');
        return;
      }
      if (stream) stream.need('player', true);
      lastProgressAt = Date.now();
      attemptAudiblePlay();   // síncrono quando veio de clique (Safari)
    }

    function alignJoin() {
      if (aligned) return;
      try {
        var buf = player.buffered;
        if (!buf || !buf.length) return;
        var end = buf.end(buf.length - 1);
        if (end - player.currentTime > cushion.value() + 0.25) {
          player.currentTime = Math.max(0, end - cushion.value());
          perfMark('join');
        }
        aligned = true;
      } catch (e) { /* ignora */ }
    }

    var e = {
      kind: 'element',
      cushion: cushion,
      alive: function () { return true; },
      start: function () { load(); },
      reload: function () { load(); },
      onCanPlay: function () {
        alignJoin();   // posiciona no ao vivo mesmo tocando mudo
      },
      onWaiting: function () {
        if (isAudible()) cushion.onWaiting();
      },
      tick: function () {
        if (!shouldPlay || !isAudible()) return;
        var ahead = bufferAhead();
        if (ahead > CONFIG.realignOverS && (lastRealignAt === 0 || (nowMs() - lastRealignAt) > CONFIG.realignCooldownMs)) {
          try {
            player.currentTime = Math.max(0, bufferedEnd() - cushion.value());
            lastRealignAt = nowMs();
            perfMark('realign');
          } catch (err) { /* ignora */ }
        }
        if (lastProgressAt > 0 && (Date.now() - lastProgressAt) > CONFIG.stallMs) {
          scheduleElementReconnect('sem-progresso');
        }
      },
      destroy: function () { /* nada persistente */ }
    };

    return e;
  }

  function scheduleElementReconnect(reason) {
    if (!shouldPlay || mode !== 'element' || reconnectTimer) return;
    reconnectAttempts += 1;
    var delay = Math.min(CONFIG.reconnectDelayMs * Math.pow(2, reconnectAttempts - 1), CONFIG.reconnectMaxMs);
    setStatus('Reconectando...');
    perfMark('reconnect:' + reason);
    reconnectTimer = setTimeout(function () {
      reconnectTimer = null;
      if (!shouldPlay || mode !== 'element' || !engine) return;
      engine.reload();
    }, delay);
  }

  /* ------------------------------------------------------------------ */
  /* ENGINE: MODO MSE (conexão única)                                    */
  /* ------------------------------------------------------------------ */
  function createMseEngine() {
    var cushion = createCushion({ startS: CONFIG.cushionStartS, maxS: CONFIG.cushionMaxS, stepS: CONFIG.cushionStepS });
    var ms = null;
    var sb = null;
    var objectUrl = null;
    var queue = [];
    var queueBytes = 0;
    var aligned = false;
    var head = null;
    var appending = false;
    var sbBusy = false;
    var pendingRetry = null;
    var joined = false;
    var closed = false;
    var unsubChunk = null;
    var unsubEvent = null;
    var gotChunk = false;
    var lastTrimAt = 0;

    // Fila limitada: enquanto o MediaSource não abre (ex.: aba nasce em
    // segundo plano, o Chrome só dispara sourceopen quando fica visível), os
    // chunks ficam esperando aqui. Sem teto a memória cresceria sem limite;
    // descartando os mais antigos, ao abrir anexamos só o trecho recente.
    function enqueue(chunk) {
      queue.push(chunk);
      queueBytes += chunk.length;
      while (queue.length > 1 && queueBytes > CONFIG.pendingMaxBytes) {
        queueBytes -= queue.shift().length;
      }
    }

    function warn(msg, err) {
      if (!CONFIG.debug && !CONFIG.perf) return;
      try { console.warn('[player][mse] ' + msg, err || ''); } catch (e) { /* ignora */ }
    }

    function start() {
      closed = false;
      perfMark('mse-start:' + mode);
      if (!isMseSupported()) {
        fallbackToElement();
        return;
      }
      try {
        var MS = window.MediaSource || window.WebKitMediaSource;
        ms = new MS();
        objectUrl = URL.createObjectURL(ms);
      } catch (err) {
        warn('MediaSource indisponível', err);
        fallbackToElement();
        return;
      }
      ms.addEventListener('sourceopen', onSourceOpen);
      player.src = objectUrl;
      if (stream) {
        unsubChunk = stream.subscribe(onChunk);
        unsubEvent = stream.onEvent(onStreamEvent);
        stream.need('player', true);
      }
      lastProgressAt = Date.now();
      perfMark('mse-src');
    }

    function onSourceOpen() {
      if (closed) return;
      try {
        sb = ms.addSourceBuffer('audio/mpeg');
      } catch (err) {
        warn('addSourceBuffer(audio/mpeg) recusado', err);
        fallbackToElement();
        return;
      }
      perfMark('sourceopen');
      sb.addEventListener('updateend', onUpdateEnd);
      sb.addEventListener('error', onSbError);
      attemptAudiblePlay();
      pump();
    }

    function onChunk(bytes) {
      if (closed || !bytes || !bytes.length) return;
      if (!gotChunk) { gotChunk = true; perfMark('first-chunk'); }
      if (!aligned) {
        head = head ? concatBytes(head, bytes) : copyBytes(bytes);
        var off = (window.SbfiRadioStream && window.SbfiRadioStream.locateFrame)
          ? window.SbfiRadioStream.locateFrame(head) : 0;
        if (off < 0) {
          if (head.length >= CONFIG.headScanMax) {
            warn('sem frame MP3 nos primeiros ' + head.length + ' bytes; seguindo assim mesmo');
            aligned = true;
            enqueue(head);
            head = null;
            pump();
          }
          return;
        }
        aligned = true;
        if (off > 0) perfMark('skip-bytes:' + off);
        var rest = head.subarray(off);
        head = null;
        if (rest.length) enqueue(copyBytes(rest));
        pump();
        return;
      }
      enqueue(bytes);
      pump();
    }

    function pump() {
      if (closed || !sb || appending || sbBusy) return;
      if (!queue.length) return;
      if (ms && ms.readyState !== 'open') return;
      var next = queue.shift();
      queueBytes -= next.length;
      try {
        appending = true;
        sb.appendBuffer(next);
      } catch (err) {
        appending = false;
        handleAppendError(err, next);
      }
    }

    function handleAppendError(err, chunk) {
      if (closed) return;
      var name = err && err.name;
      if (name === 'QuotaExceededError') {
        try {
          if (sb && sb.buffered && sb.buffered.length && !sb.updating) {
            var cut = Math.max(0, player.currentTime - 5);
            if (cut > 0) {
              sbBusy = true;
              pendingRetry = chunk;
              sb.remove(0, cut);
              perfMark('mse-remove-quota');
              return;
            }
          }
        } catch (e2) { /* ignora */ }
      }
      warn('appendBuffer falhou (' + (name || 'erro') + ')', err);
      perfMark('append-error:' + (name || 'erro'));
      pump();
    }

    function onUpdateEnd() {
      appending = false;
      if (closed) return;
      if (pendingRetry) {
        var c = pendingRetry;
        pendingRetry = null;
        sbBusy = false;
        queue.unshift(c);
        queueBytes += c.length;
      }
      sbBusy = false;
      if (!joined) {
        var buf = player.buffered;
        if (buf && buf.length) {
          var end = buf.end(buf.length - 1);
          if (end > 0) {
            joined = true;
            try { player.currentTime = Math.max(0, end - cushion.value()); } catch (e) { /* ignora */ }
            perfMark('join');
            retryAudibleWhenDataReady();
          }
        }
      } else if (player.paused) {
        // esperando gesto (autoplay bloqueado): mantém o playhead no ao vivo
        // para o buffer não crescer sem limite e o som começar sem atraso
        var bufP = player.buffered;
        var endP = bufP && bufP.length ? bufP.end(bufP.length - 1) : 0;
        if (endP - player.currentTime > cushion.value() + 1.5) {
          try { player.currentTime = Math.max(0, endP - cushion.value()); } catch (e) { /* ignora */ }
        }
      }
      pump();
    }

    function onSbError() {
      if (closed) return;
      perfMark('sourcebuffer-error');
      scheduleEngineRestart('sourcebuffer');
    }

    function onStreamEvent(ev) {
      if (closed || mode !== 'mse' || !shouldPlay) return;
      if (ev.type === 'error') {
        setStatus('Reconectando...');
      } else if (ev.type === 'status' && ev.status === 'live') {
        perfMark('stream-live');
        if (isAudible()) confirmLive();
      }
    }

    function tick() {
      if (closed) return;
      var t = Date.now();
      if (sb && !appending && !sbBusy && sb.buffered && sb.buffered.length &&
          player.currentTime > (CONFIG.bufferKeepS + 15) && (t - lastTrimAt) > CONFIG.trimEveryMs) {
        lastTrimAt = t;
        try {
          sbBusy = true;
          sb.remove(0, player.currentTime - CONFIG.bufferKeepS);
        } catch (e) { sbBusy = false; }
      }
      if (!shouldPlay) return;
      if (isAudible()) {
        var ahead = bufferAhead();
        if (ahead > CONFIG.realignOverS && (lastRealignAt === 0 || (nowMs() - lastRealignAt) > CONFIG.realignCooldownMs)) {
          try {
            player.currentTime = Math.max(0, bufferedEnd() - cushion.value());
            lastRealignAt = nowMs();
            perfMark('realign');
          } catch (e) { /* ignora */ }
        }
      }
    }

    function destroy() {
      closed = true;
      if (unsubChunk) { unsubChunk(); unsubChunk = null; }
      if (unsubEvent) { unsubEvent(); unsubEvent = null; }
      queue = [];
      queueBytes = 0;
      head = null;
      if (sb) {
        try { if (sb.updating) sb.abort(); } catch (e) { /* ignora */ }
        sb = null;
      }
      if (ms && ms.readyState === 'open') {
        try { ms.endOfStream(); } catch (e) { /* ignora */ }
      }
      ms = null;
      if (objectUrl) {
        try { URL.revokeObjectURL(objectUrl); } catch (e) { /* ignora */ }
        objectUrl = null;
      }
    }

    return {
      kind: 'mse',
      cushion: cushion,
      alive: function () { return !closed && !!ms && ms.readyState === 'open' && !!sb; },
      start: start,
      reload: function () {
        if (closed) return;
        perfMark('mse-restart');
        scheduleEngineRestart('reload');
      },
      onCanPlay: function () {},
      onWaiting: function () { if (isAudible()) cushion.onWaiting(); },
      tick: tick,
      destroy: destroy
    };
  }

  function fallbackToElement() {
    perfMark('fallback-element');
    mode = 'element';
    destroyEngine();
    engine = createElementEngine();
    engine.start();
  }

  function scheduleEngineRestart(reason) {
    if (!shouldPlay || engineRestartTimer) return;
    perfMark('engine-restart:' + reason);
    destroyEngine();
    setStatus('Conectando...');
    engineRestartTimer = setTimeout(function () {
      engineRestartTimer = null;
      if (!shouldPlay) return;
      buildEngine();
    }, 1500);
  }

  /* ------------------------------------------------------------------ */
  /* CICLO DO PLAYER                                                     */
  /* ------------------------------------------------------------------ */
  function destroyEngine() {
    if (engineRestartTimer) { clearTimeout(engineRestartTimer); engineRestartTimer = null; }
    if (engine) {
      try { engine.destroy(); } catch (e) { /* ignora */ }
      engine = null;
    }
  }

  function buildEngine() {
    destroyEngine();
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    clearTimeout(waitingTimer); waitingTimer = null;
    clearTimeout(liveTimer); liveTimer = null;
    autoplayDataTried = false;
    setStatus('Conectando...');
    lastProgressAt = Date.now();
    engine = (mode === 'mse') ? createMseEngine() : createElementEngine();
    engine.start();
  }

  function prepare() {
    if (shouldPlay) return;
    shouldPlay = true;
    reconnectAttempts = 0;
    perfMark('prepare');
    buildEngine();
  }

  function pauseByUser() {
    shouldPlay = false;
    disarmGestureUnlock();
    clearTimeout(waitingTimer); waitingTimer = null;
    clearTimeout(liveTimer); liveTimer = null;
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (engineRestartTimer) { clearTimeout(engineRestartTimer); engineRestartTimer = null; }
    try { player.pause(); } catch (e) { /* ignora */ }
    if (stream) stream.need('player', false);
    updatePlayIcon();
    setStatus('Disponível');
  }

  function resumeAfterPause() {
    shouldPlay = true;
    reconnectAttempts = 0;
    perfMark('resume:' + mode);
    lastProgressAt = Date.now();
    if (mode === 'element') {
      if (!engine) {
        buildEngine();   // dentro do gesto: play síncrono
      } else {
        engine.reload();
      }
      return;
    }
    // MSE: a mesma MediaSource continua de onde pausou; os bytes novos entram
    // no fim do buffer (MP3 no MSE não tem timestamps — a linha é contínua)
    if (!engine || !engine.alive()) {
      buildEngine();
      return;
    }
    pendingGestureAt = nowMs();
    perfMark('gesture');
    disarmGestureUnlock();
    if (player.muted) player.muted = false;
    if (stream) stream.need('player', true);
    handlePlayPromise(player.play());
  }

  function onPlayButtonClick() {
    perfMark('button-click');
    if (isAudible()) {
      pauseByUser();
      return;
    }
    if (!shouldPlay) {
      // Pausado pelo usuário: retomar (gesto síncrono)
      resumeAfterPause();
      return;
    }
    // Mudo tocando ou esperando gesto: só desmuta/toca, sem recarregar
    startAudibleFromGesture();
  }

  function onOnline() {
    if (!shouldPlay) return;
    if (mode === 'mse') {
      if (stream) stream.kick();
    } else if (engine) {
      reconnectAttempts = 0;
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
      engine.reload();
    }
  }

  function onPageShow(e) {
    if (e && e.persisted && document.visibilityState === 'visible' && !shouldPlay) prepare();
  }

  function onPlayerError() {
    perfMark('media-error');
    if (!shouldPlay) return;
    if (mode === 'element') scheduleElementReconnect('error');
    else scheduleEngineRestart('media');
  }

  // Voltou a ficar visível: se ainda falta som (autoplay bloqueado ou mudo),
  // tenta tocar com som mais uma vez (só se já houver dados decodificados).
  function onVisibleRetry() {
    if (document.visibilityState !== 'visible' || !shouldPlay || !player) return;
    if (isAudible()) return;
    autoplayDataTried = false;
    retryAudibleWhenDataReady();
  }

  function monitor() {
    if (!shouldPlay) return;
    if (engine && engine.tick) engine.tick();
  }

  function attachPlayerEvents() {
    player.addEventListener('canplay', function () {
      if (engine && engine.onCanPlay) engine.onCanPlay();
      if (isAudible()) confirmLive();
      retryAudibleWhenDataReady();
    });

    player.addEventListener('loadeddata', function () {
      retryAudibleWhenDataReady();
    });

    player.addEventListener('playing', function () {
      lastProgressAt = Date.now();
      if (player.muted) {
        perfMark('playing-muted');
        onMutedPlaying();
        return;
      }
      perfMark('playing');
      onAudiblePlaying();
    });

    player.addEventListener('play', function () {
      if (player.muted) {
        perfMark('play-muted');
        updatePlayIcon();
        return;
      }
      disarmGestureUnlock();
      updatePlayIcon();
      confirmLive();
    });

    player.addEventListener('timeupdate', function () {
      lastProgressAt = Date.now();
    });

    player.addEventListener('waiting', function () {
      if (player.muted) return;
      if (engine && engine.onWaiting) engine.onWaiting();
      scheduleWaiting();
    });

    player.addEventListener('stalled', function () {
      if (player.muted) return;
      scheduleWaiting();
    });

    player.addEventListener('pause', function () {
      updatePlayIcon();
      clearTimeout(waitingTimer); waitingTimer = null;
      clearTimeout(liveTimer); liveTimer = null;
      if (!shouldPlay && !gestureArmed) setStatus('Disponível');
    });

    player.addEventListener('error', onPlayerError);

    player.addEventListener('ended', function () {
      perfMark('ended');
      clearTimeout(waitingTimer); waitingTimer = null;
      clearTimeout(liveTimer); liveTimer = null;
      shouldPlay = false;
      if (stream) stream.need('player', false);
      updatePlayIcon();
      setStatus('Transmissão finalizada');
    });

    player.addEventListener('volumechange', function () {
      updatePlayIcon();
      if (!player.muted && !player.paused) {
        disarmGestureUnlock();
        onAudiblePlaying();
      }
    });
  }

  /* ------------------------------------------------------------------ */
  /* INICIALIZAÇÃO                                                       */
  /* ------------------------------------------------------------------ */
  function state() {
    return {
      mode: mode,
      engine: engine ? engine.kind : null,
      shouldPlay: shouldPlay,
      audible: isAudible(),
      muted: player ? player.muted : null,
      paused: player ? player.paused : null,
      status: statusEl ? statusEl.textContent : '',
      readyState: player ? player.readyState : null,
      bufferAhead: bufferAhead(),
      cushion: engine && engine.cushion ? engine.cushion.value() : null,
      gestureArmed: gestureArmed,
      stream: stream ? stream.stats() : null,
      perf: perfSummary()
    };
  }

  function init() {
    player = document.querySelector(CONFIG.playerSel || '#radioPlayer');
    statusEl = CONFIG.statusSel ? document.querySelector(CONFIG.statusSel) : null;
    playButton = CONFIG.playButtonSel ? document.querySelector(CONFIG.playButtonSel) : null;
    if (!player) return;

    stream = window.SbfiRadioStream || null;
    if (stream && stream.configure) stream.configure({ url: CONFIG.url });

    mode = resolveMode(CONFIG, readSearch(), window);
    perfMark('init:' + mode);
    log('modo:', mode, 'url:', CONFIG.url);

    player.volume = 1.0;
    lastProgressAt = Date.now();
    attachPlayerEvents();
    if (playButton) playButton.addEventListener('click', onPlayButtonClick);
    window.addEventListener('online', onOnline);
    window.addEventListener('pageshow', onPageShow);
    setInterval(monitor, 1000);

    if (CONFIG.perf || CONFIG.debug) {
      try { window.sbfiPerf = perfTable; } catch (e) { /* ignora */ }
    }

    // Autoplay: começa já na abertura, inclusive quando a aba nasce em
    // segundo plano (o navegador decide se pode tocar com som; o buffer é
    // preparado do mesmo jeito). Ao voltar a ficar visível, tenta o som de
    // novo se ainda não tiver sido liberado.
    prepare();
    document.addEventListener('visibilitychange', onVisibleRetry);
    setupMediaSession();
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
  }

  var api = {
    DEFAULTS: DEFAULTS,
    state: state,
    perf: perfSummary,
    perfTable: perfTable,
    mode: function () { return mode; },
    prepare: function () { if (!shouldPlay && player) prepare(); },
    pause: function () { if (player) pauseByUser(); },
    resume: function () { if (!shouldPlay && player) resumeAfterPause(); },
    config: CONFIG,
    _helpers: {
      isMseSupported: isMseSupported,
      createCushion: createCushion,
      resolveMode: resolveMode,
      concatBytes: concatBytes
    }
  };

  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.sbfiRadioPlayer = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null));
