/* ==========================================================================
   RADIO RECORDER — grava a fonia ao vivo e baixa um MP3
   --------------------------------------------------------------------------
   Como funciona: o stream do Icecast já é MP3 puro (MPEG-2 Layer III, 32 kbps).
   Em vez de recodificar no navegador — o MediaRecorder não gera MP3 e o
   captureStream não existe no Safari/iOS — este módulo copia os bytes crus da
   MESMA conexão que o player já mantém (radio-stream.js) e, ao parar, corta o
   lixo inicial até o primeiro frame e monta o .mp3.

   Não abre conexão própria: o anel de pré-roll (últimos preRollMinutes) e os
   chunks ao vivo vêm do window.SbfiRadioStream. O gravador só pede a conexão
   quando precisa (`need('recorder', true)`) e avisa quando não precisa mais.

   PRÉ-ROLL: o Icecast não devolve áudio antigo — o máximo que ele entrega de
   saída é o "burst" inicial. Para a gravação incluir o que motivou o clique,
   o radio-stream mantém o anel circular enquanto o player toca (ou enquanto
   a gravação está em andamento). Ao clicar em gravar, o conteúdo do anel
   entra como começo do arquivo e a captura segue ao vivo até parar.
   Como o stream é CBR, bytes são um relógio confiável: a 32 kbps, 2 minutos
   ocupam ~480 KB de memória — nada para o navegador.

   Independe do player para gravar: com o player pausado, o clique em gravar
   pede a conexão só para a gravação (sem pré-roll, porque o anel é limpo na
   pausa).

   Uso: o botão e os elementos de estado precisam existir na página (index.html):
     <button class="record-btn" id="recordBtn" type="button"
       data-label-idle="" data-label-recording="Gravando">
       <span class="material-icons">fiber_manual_record</span>
     </button>
     ...
       <span class="record-label" id="recordLabel"></span>
       <span class="record-counter" id="recordCounter"></span>
   Rótulos vazios em `data-label-idle` significam "não mostrar nada parado".
   e o script ser carregado DEPOIS de /radio-stream.js:
     <script src="/radio-stream.js" defer></script>
     <script src="/radio-recorder.js" defer></script>

   Ajustes opcionais (declarar antes deste script):
     window.SBFI_RADIO_RECORDER = { maxMinutes: 60, streamUrl: '...', filePrefix: 'sbfi2-fonia-' };

     filePrefix troca o começo do nome do MP3 baixado — útil quando existe mais
     de uma página apontando para mounts diferentes (ex.: /secundary -> sbfi2).

   Debug: abrir a página com ?radio_rec_debug=1
   ========================================================================== */
(function () {
  'use strict';

  if (window.__sbfiRadioRecorderLoaded) return;
  window.__sbfiRadioRecorderLoaded = true;

  var CONFIG = Object.assign({
    streamUrl: 'https://airgateway.iguspotters.com.br/sbfi',
    filePrefix: 'sbfi-fonia-',   // começo do nome do MP3 baixado
    maxMinutes: 240,        // trava de segurança (~14 MB por hora, em 32 kbps)
    minBytes: 4096,         // abaixo disso foi curto demais (~1s) para valer arquivo
    maxRetries: 5,          // falhas seguidas da conexão enquanto grava -> para
    // Quanto do que já tocou entra na gravação (o "pré-roll")
    preRollMinutes: 2,
    bytesPerSecond: 4096,    // 32 kbps -> 4 KB/s: é o relógio do buffer circular
    maxBufferBytes: 2097152, // teto de segurança se o stream subir de bitrate
    debug: /[?&]radio_rec_debug=1/.test(window.location.search),
  }, window.SBFI_RADIO_RECORDER || {});

  var LABEL_IDLE = 'Gravar Fonia ATC';
  var LABEL_RECORDING = 'Gravando Fonia ATC';
  var ARIA_IDLE = 'Gravar a fonia (MP3)';
  var ARIA_RECORDING = 'Parar a gravação e baixar o MP3';

  var btn = null;
  var label = null;
  var counter = null;
  var player = null;
  var stream = null;
  var recording = false;
  var chunks = [];              // arquivo em construção (pré-roll + ao vivo)
  var totalBytes = 0;
  var startedAt = 0;
  var tickTimer = null;
  var msgTimer = null;
  var preRollBytesIncluded = 0; // quanto de pré-roll entrou na gravação atual
  var unsubChunk = null;
  var unsubEvent = null;

  /* ------------------------------------------------------------------ */
  /* UTILITÁRIOS                                                         */
  /* ------------------------------------------------------------------ */
  function log() {
    if (!CONFIG.debug) return;
    console.log.apply(console, ['[gravador]'].concat(Array.prototype.slice.call(arguments)));
  }

  // Reaproveita o módulo de métricas (radio-analytics.js), se estiver na página
  function track(name, params) {
    try {
      var m = window.sbfiRadioAnalytics;
      if (m && typeof m.track === 'function') m.track(name, params, true);
    } catch (e) { /* métricas nunca devem quebrar o gravador */ }
  }

  function pad(n) { return String(n).padStart(2, '0'); }

  function formatTime(ms) {
    var total = Math.floor(ms / 1000);
    var h = Math.floor(total / 3600);
    var m = Math.floor((total % 3600) / 60);
    var s = total % 60;
    return (h > 0 ? h + ':' + pad(m) : pad(m)) + ':' + pad(s);
  }

  function formatSize(bytes) {
    if (bytes < 1048576) return Math.round(bytes / 1024) + ' KB';
    return (bytes / 1048576).toFixed(1) + ' MB';
  }

  function fileName() {
    var d = new Date();
    return CONFIG.filePrefix + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) +
      '-' + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds()) + '.mp3';
  }

  function msOf(bytes) {
    return Math.round(bytes / CONFIG.bytesPerSecond * 1000);
  }

  /* ------------------------------------------------------------------ */
  /* FONTE: RADIO-STREAM (conexão única da aba)                          */
  /* ------------------------------------------------------------------ */
  // Cada pedaço que chega, se houver gravação em andamento, vai para o arquivo.
  function onChunk(bytes) {
    if (!recording || !bytes || !bytes.length) return;
    chunks.push(bytes);
    totalBytes += bytes.length;
  }

  function onStreamEvent(ev) {
    if (!recording || !ev) return;
    if (ev.type === 'error') {
      log('falha na conexão (' + ev.failures + '/' + CONFIG.maxRetries + '):', ev.message);
      if (ev.failures > CONFIG.maxRetries) {
        // Gravar sem conexão não faz sentido; o buffer é conveniência
        stop(true, 'A conexão caiu e não voltou');
      }
    }
  }

  function bufferState() {
    var st = stream ? stream.stats() : null;
    return {
      collecting: !!(st && st.active),
      buffering: !!(player && !player.paused),
      bytes: stream ? stream.ringBytes() : 0,
      seconds: stream ? stream.ringSeconds() : 0,
      targetSeconds: CONFIG.preRollMinutes * 60,
    };
  }

  /* ------------------------------------------------------------------ */
  /* MONTAGEM DO ARQUIVO                                                 */
  /* ------------------------------------------------------------------ */
  // Compatível com o helper do radio-stream; mantido aqui para o módulo
  // continuar testável sozinho.
  function findFirstFrame(b) {
    var limit = Math.min(b.length - 4, 8192);
    for (var i = 0; i < limit; i++) {
      if (b[i] !== 0xff || (b[i + 1] & 0xe0) !== 0xe0) continue;
      var version = (b[i + 1] >> 3) & 3;   // 3=MPEG1, 2=MPEG2, 0=MPEG2.5
      var layer = (b[i + 1] >> 1) & 3;     // 1=Layer III
      var bitrate = (b[i + 2] >> 4) & 15;
      var sampleRate = (b[i + 2] >> 2) & 3;
      if (version !== 1 && layer === 1 && bitrate > 0 && bitrate < 15 && sampleRate !== 3) return i;
    }
    return 0;
  }

  function assemble() {
    var buf = new Uint8Array(totalBytes);
    var off = 0;
    chunks.forEach(function (c) { buf.set(c, off); off += c.length; });
    var start = findFirstFrame(buf);
    if (start > 0) log('cortando ' + start + ' bytes iniciais fora de frame');
    return start > 0 ? buf.subarray(start) : buf;
  }

  function download(bytes) {
    var name = fileName();
    var blob = new Blob([bytes], { type: 'audio/mpeg' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () {
      URL.revokeObjectURL(url);
      a.remove();
    }, 60000);
    log('download:', name, formatSize(bytes.length));
  }

  /* ------------------------------------------------------------------ */
  /* INTERFACE                                                           */
  /* ------------------------------------------------------------------ */
  function setup() {
    btn = document.getElementById('recordBtn');
    label = document.getElementById('recordLabel');
    counter = document.getElementById('recordCounter');
    if (!btn) {
      log('sem #recordBtn na página: gravador não iniciado');
      return;
    }

    stream = window.SbfiRadioStream || null;
    if (!stream) {
      log('sem SbfiRadioStream na página: gravador não iniciado');
      return;
    }
    // O anel de pré-roll e a conexão são do radio-stream; passa os ajustes
    stream.configure({
      url: CONFIG.streamUrl,
      preRollMinutes: CONFIG.preRollMinutes,
      bytesPerSecond: CONFIG.bytesPerSecond,
      maxBufferBytes: CONFIG.maxBufferBytes
    });
    unsubChunk = stream.subscribe(onChunk);
    unsubEvent = stream.onEvent(onStreamEvent);
    player = document.getElementById('radioPlayer');

    // Rótulos vêm do HTML (data-label-*), com fallback
    if (btn.dataset.labelIdle !== undefined) LABEL_IDLE = btn.dataset.labelIdle;
    if (btn.dataset.labelRecording) LABEL_RECORDING = btn.dataset.labelRecording;
    // aria-label também pode vir do HTML, para páginas em outro idioma
    if (btn.dataset.ariaIdle) ARIA_IDLE = btn.dataset.ariaIdle;
    if (btn.dataset.ariaRecording) ARIA_RECORDING = btn.dataset.ariaRecording;

    btn.addEventListener('click', onButtonClick);
    setUi(false);
    log('gravador pronto');
  }

  function setLabel(text) {
    if (label) label.textContent = text;
  }

  function setUi(state) {
    if (!btn) return;
    btn.classList.toggle('recording', state);
    // Sem title: quem explica o botão é o tooltip estilizado (.record-tip)
    btn.setAttribute('aria-label', state ? ARIA_RECORDING : ARIA_IDLE);
    setLabel(state ? LABEL_RECORDING : LABEL_IDLE);
    if (label) label.classList.remove('warn');
    if (counter) counter.textContent = '';
  }

  // O contador mostra o tempo TOTAL do arquivo, não só o que falta gravar: o
  // pré-roll já entra na conta desde o primeiro segundo, que é exatamente o
  // que o arquivo vai ter quando for baixado.
  function tick() {
    if (!recording || !counter) return;
    var elapsed = Date.now() - startedAt;
    counter.textContent = formatTime(elapsed + msOf(preRollBytesIncluded));
    if (elapsed > CONFIG.maxMinutes * 60000) stop(true, 'Limite de ' + CONFIG.maxMinutes + ' min atingido');
  }

  // Mostra o resultado por alguns segundos no próprio rótulo da faixa
  function flash(message, ms) {
    if (!label) return;
    clearTimeout(msgTimer);
    setLabel(message);
    label.classList.add('warn');
    msgTimer = setTimeout(function () {
      label.classList.remove('warn');
      // Durante a gravação o rótulo precisa voltar para "Gravando"
      setLabel(recording ? LABEL_RECORDING : LABEL_IDLE);
    }, ms || 4000);
  }

  /* ------------------------------------------------------------------ */
  /* CONTROLE                                                            */
  /* ------------------------------------------------------------------ */
  function onButtonClick() {
    if (recording) stop(false);
    else start();
  }

  function start() {
    if (recording) return;

    // O que já está no anel entra como começo do arquivo: é justamente o
    // trecho que motivou o clique. Menos que uns poucos frames não vale nada.
    var seed = stream ? stream.ring() : [];
    var seedBytes = stream ? stream.ringBytes() : 0;
    if (seedBytes < 512) { seed = []; seedBytes = 0; }

    recording = true;
    chunks = seed;
    totalBytes = seedBytes;
    preRollBytesIncluded = seedBytes;
    startedAt = Date.now();

    setUi(true);
    tick();
    tickTimer = setInterval(tick, 1000);
    stream.need('recorder', true);   // garante a conexão mesmo com o player parado
    log('gravação iniciada' +
      (preRollBytesIncluded ? ' com ' + formatTime(msOf(preRollBytesIncluded)) + ' de pré-roll' : ''));
    track('radio_record_start', {
      trigger: 'button',
      pre_roll_seconds: Math.round(msOf(preRollBytesIncluded) / 1000)
    });

    // Avisa na própria faixa que o passado entrou (no celular não existe hover,
    // então o tooltip sozinho não daria conta)
    if (preRollBytesIncluded > 3 * CONFIG.bytesPerSecond) {
      flash('Inclui ' + formatTime(msOf(preRollBytesIncluded)) + ' anteriores', 3500);
    }
  }

  function stop(automatic, message) {
    if (!recording) return;
    recording = false;

    clearInterval(tickTimer);
    tickTimer = null;
    setUi(false);
    stream.need('recorder', false);   // a conexão só fica se o player ainda precisa

    var elapsed = Date.now() - startedAt;
    var totalMs = elapsed + msOf(preRollBytesIncluded);
    log('gravação parada:', formatTime(elapsed), formatSize(totalBytes),
      preRollBytesIncluded ? 'pré-roll ' + formatTime(msOf(preRollBytesIncluded)) : '',
      message || '');

    if (totalBytes < CONFIG.minBytes) {
      flash(message || 'Gravação muito curta');
      track('radio_record_stop', {
        record_seconds: Math.round(elapsed / 1000),
        record_bytes: totalBytes,
        ended_by: automatic ? 'auto' : 'user',
        discarded: 'curta'
      });
      chunks = [];
      totalBytes = 0;
      preRollBytesIncluded = 0;
      return;
    }

    var bytes = assemble();
    download(bytes);
    track('radio_record_stop', {
      record_seconds: Math.round(elapsed / 1000),
      pre_roll_seconds: Math.round(msOf(preRollBytesIncluded) / 1000),
      file_seconds: Math.round(totalMs / 1000),
      record_bytes: bytes.length,
      file_kb: Math.round(bytes.length / 1024),
      ended_by: automatic ? 'auto' : 'user'
    });

    if (message) flash(message);
    else flash('Salvo: ' + formatTime(totalMs) + ' · ' + formatSize(bytes.length));

    chunks = [];
    totalBytes = 0;
    preRollBytesIncluded = 0;
  }

  function beforeUnload(e) {
    if (!recording) return;
    // O navegador mostra o diálogo genérico "sair do site?" (o texto não é nosso)
    e.preventDefault();
    e.returnValue = '';
    return '';
  }

  window.addEventListener('beforeunload', beforeUnload);

  /* ------------------------------------------------------------------ */
  /* INICIALIZAÇÃO                                                       */
  /* ------------------------------------------------------------------ */
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', setup);
  } else {
    setup();
  }

  // API pública (testes/automação/atalhos)
  window.sbfiRadioRecorder = {
    start: start,
    stop: function () { stop(false); },
    isRecording: function () { return recording; },
    stats: function () {
      return {
        bytes: totalBytes,
        seconds: recording ? (Date.now() - startedAt) / 1000 : 0,
        chunks: chunks.length,
        preRollBytes: preRollBytesIncluded,
        preRollSeconds: Math.round(msOf(preRollBytesIncluded) / 1000)
      };
    },
    buffer: bufferState,
    config: CONFIG,
    _assemble: assemble,
    _findFirstFrame: findFirstFrame
  };
})();
