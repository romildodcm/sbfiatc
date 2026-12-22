# Plano de Engenharia — Fonia com início imediato e uma única conexão (player + gravação)

## Contexto e Objetivo

As duas páginas de escuta — `/` (`index.html`, mount `/sbfi`) e `/secundary/`
(`secundary/index.html`, mount `/sbfi2`) — têm hoje o **mesmo player inline**,
duplicado linha a linha (mudam só a URL do mount e a config de analytics), e o
gravador compartilhado `radio-recorder.js`, que abre **uma segunda conexão**
com o mesmo mount para manter o pré-roll e gravar o MP3 cru.

Dois problemas relatados:

1. **Demora ~6 s para a fonia tocar** depois de abrir a página ou clicar em
   play (no celular, quase sempre no primeiro toque, porque o autoplay com som
   é recusado).
2. **Duas conexões abertas por ouvinte** enquanto o player toca: uma do
   `<audio>` e outra do gravador (buffer de pré-roll de 2 min). Isso dobra o
   consumo de dados no celular (2 × 32 kbps = 64 kbps) e ocupa **dois slots de
   ouvinte** no Icecast (o `status-json.xsl` mostrava `listeners: 3`, pico 5,
   no momento da medição).

**Objetivo:** o áudio começa a tocar no instante em que o ouvinte autoriza
(abra a página e já esteja tocando mudo no ao vivo; o primeiro toque/clique
libera o som em < 300 ms) e o custo de conexão cai a **uma única conexão por
aba** que alimenta player, waveform, pré-roll e gravação MP3 — sem recodificar
o áudio e mantendo a compatibilidade com iOS/Safari, Android Chrome e desktop.

### Medições feitas em 18/12/2026 (17:19–17:25 UTC, desta máquina)

Rede/servidor:

| Medida | Valor |
|---|---|
| `ic.io.tec.br` | Cloudflare (104.21.66.121 / 172.67.159.229), `server: cloudflare`, `cf-cache-status: DYNAMIC`, HTTP/2 (anuncia `alt-svc: h3`) |
| DNS + TCP + TLS | 0,07 s + 0,10 s + 0,13–0,14 s |
| `/status-json.xsl` | cabeçalhos em **0,32 s**; Icecast **2.4.4**; **só o mount `/sbfi`** publicado (32 kbps, `listeners: 3`, `listener_peak: 5`) |
| `/sbfi2` | **HTTP 404** agora (mount não está no ar; a página secundária está sem fonte neste momento — não é causado por este plano) |
| `/sbfi` cabeçalhos | **0,64–1,14 s** |
| `/sbfi` primeiros bytes de áudio | **1,5–1,8 s** |
| Primeiro bloco recebido | **1,4–6,8 KB** (≈ 0,35–1,7 s de áudio) — **não há burst de 64 KB** |
| Depois do primeiro bloco | vazão em tempo real: **4,1 KB/s** (1,3–1,4 KB a cada ~0,3 s; 32 kbps CBR) |
| Cabeçalhos da resposta | `content-type: audio/mpeg`, `access-control-allow-origin: *`, `cache-control: no-store, no-cache, must-revalidate`, `icy-br: 32` (não exposto por `Access-Control-Expose-Headers` — o JS não lê `icy-br`) |

Comandos usados (repetíveis):

```bash
curl -sS -D - -o /dev/null --max-time 6 \
  "https://ic.io.tec.br/sbfi?z=$(date +%s%3N)" \
  -w 'http=%{http_code} ttfb=%{time_starttransfer} speed=%{speed_download}B/s\n'
curl -s https://ic.io.tec.br/status-json.xsl
```

## Por que o play demora ~6 s (prova no código)

`index.html` (o mesmo trecho está em `secundary/index.html`, +10 linhas):

| Linha | O que faz | Efeito |
|---|---|---|
| 812, 970 | `<audio preload="none">` + `setAttribute('preload','none')` | nada é aberto antes do `load()` explícito |
| 901–906 | `reloadStream()` troca o `<source>` com `?t=&r=&nocache=1` e chama `player.load()` | **conexão nova do zero** |
| 1136–1146 | autoplay ao abrir a página chama `startPlayback()` → `reloadStream()` → `player.play()` | em desktop pode tocar; em mobile o navegador recusa (`NotAllowedError`) e mostra "Toque para ouvir" |
| 1008–1011 | `unlockOnGesture()` (primeiro toque/clique/tecla) chama `startPlayback()` **de novo** | **descarta o que já tinha sido baixado e reabre a conexão** — esse é o maior vilão |
| 1024–1051 | `startPlayback()` → `reloadStream()` (1033) → `player.play()` | paga outra vez TTFB (~0,64–1,14 s) + primeiros bytes (~1,5–1,8 s) |
| — | elemento `<audio>` progressivo num stream sem tamanho: o navegador só dispara `canplay`/`playing` depois de juntar buffer suficiente (na vazão de 4 KB/s isso são alguns segundos) | mais 2–4 s |
| 940–949, 885 | `alignToLiveEdge()` só realinha se `buffered.end - currentTime > 4 s` (com o primeiro bloco de ~1,7 s nunca acontece); `CUSHION_S = 2,5` | não ajuda no início e ainda soma latência quando há buffer |
| 879 | `?t=&r=&nocache=1` desnecessário: o servidor já responde `Cache-Control: no-store` | só atrapalha diagnóstico |

Resultado: ~0,1 s de TLS + ~1 s de TTFB + ~1,7 s até o primeiro byte + 2–4 s
de buffer do elemento + (no pior caso) o custo de uma segunda conexão no
gesto ≈ **os ~6 s relatados**.

## A segunda conexão (prova no código)

`radio-recorder.js`:

- 5–23 (cabeçalho) e 51–63 (config): 32 kbps CBR = 4 KB/s; pré-roll de 2 min
  (~480 KB) em memória circular; `maxBufferBytes` 2 MB.
- 321–352 (`setupPlayer`/`onPlayerPlaying`/`onPlayerPaused`): **o player
  disse que está tocando → liga o coletor** (buffer de pré-roll).
- 188–247 (`drain`, `run`, `updateCollector`, `startCollector`): o coletor é
  um `fetch(streamUrl)` próprio, com reconexão e backoff próprios — uma
  **segunda conexão ao mesmo mount** que segue viva enquanto o player toca
  (`buffering`) ou enquanto há gravação (`recording`).
- 254–274 e 399–479: quando o usuário grava, o buffer circular entra como
  começo do arquivo e a captura segue; o MP3 é montado cortando até o
  primeiro frame válido (`findFirstFrame`). **Nada disso precisa de conexão
  própria** — precisa apenas dos bytes, que podem vir da conexão do player.

Hoje, portanto, ouvir no site = 2 conexões simultâneas (2 slots no Icecast e
o dobro de dados). O gravador só não abre conexão quando a página está aberta
e parada.

## Alternativas avaliadas (e por que cada uma fica ou sai)

| # | Abordagem | Conexão única | MP3 cru (sem recodificar) | iOS Safari / PWA | Segundo plano / tela bloqueada | Veredito |
|---|---|---|---|---|---|---|
| A | **`fetch` único → MSE `audio/mpeg` no `<audio>`** (bytes vão para o gravador e para o `SourceBuffer`) | **sim** | **sim** | Safari macOS: reportado suportado (validar no probe); **iOS: sem `MediaSource`** (só `ManagedMediaSource` 17.1+, foco MP4/HLS, e para com a tela bloqueada) | **bom** (é elemento de mídia; Media Session/analyser continuam) | **Adotada** onde o probe confirmar; fallback no resto |
| B | `fetch` único → Web Audio (`decodeAudioData` + agendamento de `AudioBufferSourceNode`) | sim | sim | `decodeAudioData` em MP3 parcial é problemático em Firefox/Safari (relatos de falha/gaps entre blocos) | **ruim no iOS**: o `AudioContext` é suspenso em background/tela bloqueada (WebKit 231105/261554) — rádio para ao bloquear | Rejeitada como caminho principal |
| C | `<audio src>` direto + `captureStream()` + `MediaRecorder` | sim | **não**: vira WebM/Opus (Chrome) ou MP4/AAC (Safari), re-codifica e gasta CPU | `captureStream` não existe no Safari/iOS (já documentado em `radio-recorder.js`: 5–11) | bom | Rejeitada |
| D | Service Worker intercepta o `<audio>` e duplica os bytes para a página | sim | sim | streaming de resposta no SW é frágil no Safari; mexer no SW (network-first) | bom | Rejeitada |
| E | **Manter duas conexões, mas só do jeito de hoje** (coletor ligado enquanto toca) | não | sim | todos | bom | **Fallback** para quem não tem MSE `audio/mpeg` |
| F | Trocar o codec/transporte (Opus/WebRTC/HLS) | — | — | — | — | Fora de escopo (muda o servidor e o perfil de 32 kbps) |

Notas de compatibilidade (fontes):

- **Chrome/Edge/Chromium** (desktop e Android) e **Safari macOS** suportam
  `audio/mpeg` em MSE (Bugzilla 1169485 descreve o suporte do Firefox em
  andamento *"com Chrome e Safari já suportando"*).
- **Firefox** não suporta `audio/mpeg` em MSE nas versões atuais
  (Bugzilla 1367333, sem implementação); a extensão do demuxer MP3 ao MSE
  está em andamento (Bugzilla 1169485, nov/2026). O **probe em tempo de
  execução** decide: no dia que o Firefox responder `true`, ele passa a usar
  a conexão única sozinho.
- **iPhone/iPad Safari** não tem `window.MediaSource`; desde iOS 17.1 há
  `ManagedMediaSource`, mas é voltado a MP4/HLS e, segundo relatos, interrompe
  a reprodução com a tela bloqueada — impróprio para rádio. Continua no
  fallback E.
- No fallback, a gravação continua exatamente como hoje (MP3 cru a partir do
  `fetch`); a diferença é só que no MSE o player deixa de abrir conexão.

## Matriz de compatibilidade (o que cada plataforma ganha)

| Plataforma / navegador | MSE `audio/mpeg` | Estratégia | Conexões durante a escuta |
|---|---|---|---|
| Chrome, Edge, Opera, Samsung Internet, WebView — desktop e Android | sim | **MSE** (conexão única) | **1** |
| Safari macOS | reportado suportado — confirmar com o probe na versão instalada | MSE se `MediaSource.isTypeSupported('audio/mpeg')`; senão fallback | 1 (ou 2 no fallback) |
| Safari iOS/iPadOS (aba e PWA em tela inicial) | não (`MediaSource` ausente; `ManagedMediaSource` não serve) | **fallback** (`<audio src>` + fetch do anel) | 2 |
| Firefox desktop e Android | não hoje; em implementação (1169485) | MSE quando o probe responder sim; senão fallback | 1 quando suportar; 2 até lá |
| Navegador sem MSE ou sem `ReadableStream` | não | fallback; gravador só onde `fetch`+stream existirem (como hoje) | 2 |

Requisitos de reprodução que **não podem regredir em nenhuma linha da
matriz**: tocar com a tela bloqueada / app em segundo plano; retomar após
ligação/desligar de rede; gravar e baixar o MP3; waveform (o
`radio-waveform.js` usa `createMediaElementSource(player)` — no MSE o `src`
é um blob same-origin, então não há taint de CORS; validar em dispositivo);
`keep-awake.js` (TV/Fire Stick); analytics.

## Arquitetura proposta

Modo MSE (conexão única — alvo principal):

```
                    ┌────────────────── radio-stream.js (dono da única conexão) ──────────────────┐
fetch GET /sbfi ───▶│ ReadableStream → chunks → anel circular (pré-roll 2 min, ~480 KB)              │
 (CORS, no-store)   │                        └─ assinantes onChunk (gravador)                         │
                    │                         └─ envio ao SourceBuffer (audio/mpeg)                   │
                    └──────────────────────────────────────────┬─────────────────────────────────────┘
                                                               ▼
                                        <audio id="radioPlayer"> (MediaSource + SourceBuffer)
                                           ├─ radio-waveform.js (AnalyserNode, inalterado no papel)
                                           ├─ radio-analytics.js (eventos do elemento)
                                           └─ alto-falante
                                        radio-recorder.js (lê o anel; monta e baixa o MP3 cru)
```

Modo fallback (Firefox atual / Safari iOS):

```
<audio id="radioPlayer" src="https://ic.io.tec.br/sbfi"> ──▶ alto-falante    (conexão 1)
radio-stream.js (fetch) ──▶ anel circular ──▶ radio-recorder.js             (conexão 2)
```

### Decisões de desenho

1. **Player sai do HTML e vira módulo compartilhado `radio-player.js`.**
   Hoje o script está inline em `index.html` (866–1152) e
   `secundary/index.html` (876–1163) e é idêntico exceto
   `streamUrl` (876 / 886). Vai para `radio-player.js` no padrão do repo
   (IIFE ES5, UMD: `window.SbfiRadioPlayer` no navegador e `module.exports`
   no Node, como `painel/painel-live.js`), com a config declarada antes, no
   mesmo formato dos outros módulos: `window.SBFI_RADIO_PLAYER = { url:
   'https://ic.io.tec.br/sbfi' }` (e `/sbfi2` na secundária). APIs públicas
   de `radio-recorder.js` e `radio-analytics.js` não mudam de nome.

2. **`radio-stream.js` é a dona da conexão `fetch`** (sempre — nos dois modos).
   Responsabilidades: `fetch(streamUrl, { mode:'cors', cache:'no-store' })`
   com `AbortController`, leitura por `ReadableStream`, **anel circular** de
   pré-roll (a janela de 2 min hoje em `radio-recorder.js` 83–183 migra para
   cá), lista de assinantes (`subscribe({onChunk, onStatus, onError})`),
   reconexão com **um único backoff** (3 s → 6 s → 12 s → 24 s → 30 s, como o
   player já usa) e estado (`connecting` / `live` / `retrying` / `idle`).
   Regra de vida da conexão (uma só): aberta enquanto `precisa = tocando ||
   gravando || preparando com aba visível`; pausa longa (>1,5 s, igual ao
   debounce atual do gravador) e sem gravação → fecha e limpa o anel.
   Constantes de bitrate continuam 4096 B/s (o `icy-br` não é legível por CORS
   sem `Access-Control-Expose-Headers`; opcionalmente pedir esse header no
   servidor não muda nada no cliente).

3. **`radio-recorder.js` deixa de abrir conexão.** Saem `drain`/`run`/
   `startCollector`/`stopCollector`/`collectController`/reconexão própria
   (188–247) e os listeners de player que ligavam o coletor (321–352); fica o
   que é específico do gravador: botão, rótulos, contador, pré-roll do anel
   (`SbfiRadioStream.ring()`), `findFirstFrame`/`assemble`/`download`,
   `maxMinutes`/`minBytes`, `beforeunload`, `track()` e a API pública
   (`start`, `stop`, `isRecording`, `stats`, `buffer`, `config`). Continua
   apanhando os mesmos bytes — MP3 sem recodificação.

4. **MSE no `<audio id="radioPlayer">` quando o probe permitir.**
   `probe()` = `window.MediaSource && MediaSource.isTypeSupported('audio/mpeg')`
   (mais `try { addSourceBuffer('audio/mpeg') }` numa MediaSource descartável,
   para pegar o caso "diz sim e lança na hora"). Se sim: `player.src =
   URL.createObjectURL(mediaSource)` (o `<source>` do HTML sai de cena);
   `addSourceBuffer('audio/mpeg')`; fila de `appendBuffer` serializada por
   `updateend` (nunca duas operações ao mesmo tempo); **o primeiro append
   começa no primeiro frame MP3 válido** — reaproveitar `findFirstFrame`
   como helper compartilhado, porque o começo da conexão pode trazer bytes
   fora de frame e o parser do MSE rejeitaria o bloco; a partir daí os chunks
   são anexados como chegam (o parser do MSE remonta frames parciais sozinho).
   MP3 não tem timestamps: a linha do tempo é a duração decodificada
   acumulada — reconectar e anexar o novo trecho continua a reprodução sem
   salto, sem `endOfStream`.
   Memória: `sourceBuffer.remove(0, currentTime - 30)` a cada 15 s; em
   `QuotaExceededError`, remover até `currentTime - 5` e repetir o append.
   `?player=mse|element` força o modo (QA/testes).

5. **Cushion adaptativo no lugar dos limiares fixos.** `CUSHION_S = 2,5`,
   `JOIN_REALIGN_OVER_S = 4` e `MAX_DRIFT_S = 20` (885–893) saem. No lugar:
   começa a tocar com **0,4 s** de buffer à frente (`buffered.end - current
   cushion`), cada `waiting`/`stalled` em reprodução soma +0,3 s ao alvo até
   o teto de **1,5 s**; realinhar ao ao vivo (pular para `buffered.end -
   cushion`) quando o atraso passar de **6 s**, no máximo 1× a cada 30 s.
   Meta de latência ao vivo em regime: ≤ 2 s. No modo MSE, o alinhamento é
   `player.currentTime = buffered.end - cushion` (seek dentro do buffer é
   imediato, não abre conexão). No modo `element` o comportamento continua o
   de hoje, com o mesmo cushion adaptativo quando houver buffer.

6. **Início imediato: preparar ao abrir, destravar no gesto — sem recarregar.**
   `prepare()` separado de `audible()`:
   - aba visível (mesma regra do `autoplayFirstVisible`, 1136–1146): abre a
     conexão (radio-stream) imediatamente e já posiciona o ao vivo; no modo
     MSE já anexa e tenta `player.play()`.
   - se o navegador aceitar autoplay com som (desktop com engajamento),
     toca normalmente, como hoje;
   - se recusar (`NotAllowedError`): **`player.muted = true` e tenta
     `play()` de novo** — autoplay mudo é permitido, então a fonia já está
     *tocando* (muda) no ponto ao vivo e o buffer está formado; status
     "Toque para ouvir" (string atual);
   - no primeiro gesto (`pointerdown`/`touchstart`/`keydown` em qualquer
     ponto, mesma semântica de hoje em `unlockOnGesture`, 1008–1011, ou o
     botão de play): apenas **`player.muted = false` + `play()` se pausado**;
     `reloadStream()` **não** existe mais nesse caminho (nem no play/pause).
   - `<link rel="preconnect" href="https://ic.io.tec.br" crossorigin>` no
     `<head>` das duas páginas; a URL do mount perde o cache-buster
     (`?t=&r=&nocache=1`) — o servidor já manda `no-store`.
   - Pausa do usuário: para a conexão (e o anel) como hoje; retomar = nova
     conexão (e o preconnect já pagou DNS/TLS).

7. **`radio-waveform.js` precisa parar de desmutar o player.** Hoje
   `startGraph()` (336–344) faz `player.muted = false` no `play`/`playing` —
   isso anularia o autoplay mudo e o som sairia sem gesto em navegador que
   só permitia mudo. Passa a: criar o grafo só com `!player.muted` (regra que
   o próprio arquivo já documenta em 284–294 e 336–338), não mexer em
   `player.muted`, e rodar a animação parada enquanto mudo/parado. Nada mais
   muda no desenho.

8. **`radio-analytics.js`: mudo não é escuta.** O módulo escuta `play` no
   elemento (692–699); com o autoplay mudo ele contaria um play e somaria
   tempo de escuta antes do usuário pedir. Regra nova: **play/escuta só
   contam quando `!player.muted`** (transição de `volumechange`/desmute içada
   em gesto encerra o "click→audível"); `radio_error`/`buffer` continuam
   como hoje. Parâmetros novos (opcionais): `player_mode` (`mse`/`element`),
   `start_ms` (prepare → primeiro `playing`), `click_to_audible_ms`
   (gesto → som). Atualizar `docs/ga4-eventos.md`.

9. **Instrumentação de desempenho `?radio_perf=1`.** No `radio-player.js` e
   no `radio-stream.js`: marcos com `performance.now()` — `t_boot`,
   `t_prepare`, `t_headers`, `t_first_chunk`, `t_first_append`,
   `t_canplay`, `t_playing`, `t_audible`, `t_goto_click` — impressos em
   tabela no console e acessíveis por `window.sbfiPerf()`; contador de
   conexões abertas (`SbfiRadioStream.stats().connections`). Serve para a
   linha de base (tarefa 0) e para os critérios de aceite abaixo.

10. **Sem dependência nova, ES5/UMD, service worker atualizado.**
    `sw.js`: `CACHE_NAME` v23 → **v24**; incluir `/radio-player.js` e
    `/radio-stream.js` em `STATIC_RESOURCES` (`isNoCacheUrl` já passa
    `ic.io.tec.br` direto pela rede e `isCodeUrl` já é network-first para
    `.js`). Nada de cache para o stream.

11. **Servidor do Icecast (fora deste repo, diagnóstico).** O maior ganho que
    sobra depois do cliente é o **burst inicial**: hoje chegam só 1,4–6,8 KB
    de uma vez e o resto pinga em tempo real. Aumentar/ativar `burst-size`
    (32–64 KB = 8–16 s) faria o áudio chegar quase todo no TTFB e o
    alinhamento ao vivo descarta o passado; o início frio cairia de ~2,5 s
    para ~1,2–1,5 s (dominado pelo TTFB observado de 0,64–1,14 s em `/sbfi`,
    contra 0,32 s no `/status-json.xsl` — vale investigar Cloudflare/túnel
    vs. Icecast). Nada no plano depende disso; é tarefa de diagnóstico com
    comando pronto na tarefa 7. Opcional: `Access-Control-Expose-Headers:
    icy-br` (permite ler o bitrate do header em vez da constante 4096 B/s).
    Se o Icecast for reiniciado para isso, o `stream_start` muda — avisar
    quem usa o painel.

## Fora de escopo

- Mudar codec/bitrate do Icecast, trocar Icecast, WebRTC/HLS, app Android.
- Layout visual das páginas, tema, tipografia, botão de gravação, tooltip,
  `keep-awake.js` (TV/Fire Stick), painel `/painel` (LED).
- Publicar o mount `/sbfi2` (hoje fora do ar, 404) ou mexer no servidor além
  do diagnóstico da tarefa 7.
- Media Session API / controles na tela de bloqueio (pode virar plano depois;
  o elemento de mídia que usamos já é compatível com isso).
- Mais de uma aba compartilhando a mesma conexão (SharedWorker/BroadcastChannel)
  — cada aba pode ter a sua conexão única.

## Decomposição em Tarefas

0. **[Task] Linha de base com instrumentação (`?radio_perf=1`)**
   - Descrição: adicionar os marcos de tempo (decisão 9) sem mudar o
     comportamento atual; criar a planilha de medição (Chrome desktop,
     Android Chrome, iPhone Safari — Wi-Fi e 4G; aba visível) com: tempo até
     o som depois do gesto, tempo total ao abrir, número de conexões por aba
     (aba Network do DevTools) e `listeners` no `status-json.xsl`.
   - Critérios de aceite: [ ] `?radio_perf=1` mostra a tabela de marcos;
     [ ] planilha preenchida com o estado **antes** (≥ 3 medições por
     dispositivo); [ ] `node --test tests/` verde.
   - Depende de: —

1. **[Task] Extrair o player inline para `radio-player.js` (refactor puro)**
   - Descrição: criar `radio-player.js` UMD com todo o script das linhas
     866–1152 de `index.html`; nas duas páginas declarar
     `window.SBFI_RADIO_PLAYER = { url: '…/sbfi' | '…/sbfi2' }` antes de
     `<script src="/radio-player.js" defer>`; remover o inline; `sw.js` v24
     com o arquivo novo. Nenhuma mudança de comportamento nem de string de
     status.
   - Critérios de aceite: [ ] `diff` do comportamento: mesmos eventos, ícone,
     strings de status, reconexão, autoplay e páginas (abrir/ouvir/gravar nos
     dois mounts); [ ] página secundária continua com `sbfi2`; [ ] `sw.js` v24
     e `radio-player.js` em `STATIC_RESOURCES`; [ ] `node --test tests/` verde;
     [ ] `grep -c "getElementById('radioPlayer')" index.html secundary/index.html`
     = 1 cada (só o elemento, sem script).
   - Depende de: 0

2. **[Story] `radio-stream.js` + gravador como consumidor (sem conexão
   própria) + testes Node**
   - Descrição: criar `radio-stream.js` (decisão 2) com `open({url})`,
     `subscribe`, `ring`, `stats`, `stop`, backoff único e injeção de
     `fetch`/`now`/`setTimeout` para teste; migrar o anel de pré-roll do
     `radio-recorder.js` (83–183) e remover `drain`/`run`/coletor
     (186–247) e os hooks de player do gravador (321–352); gravador passa a
     ler `SbfiRadioStream`. Ainda **sem** MSE: o player segue como hoje
     (`<audio src>`), então nesta fase ainda há 2 conexões (1 do elemento +
     1 do radio-stream) — a unificação acontece na tarefa 3.
   - Critérios de aceite: [ ] `grep -n "fetch(" radio-recorder.js` não
     retorna nada; [ ] gravação gera arquivo com o mesmo tamanho/início
     (primeiro frame) que o código atual para as mesmas fixture (teste Node
     com bytes MP3 sintéticos); [ ] pré-roll de 2 min e contador do arquivo
     idênticos aos de hoje; [ ] `tests/radio-stream.test.mjs` cobre: fan-out
     para 1 e 2 assinantes, corte da janela circular, reconexão com backoff
     sem duplicar conexão, `stop()` aborta e limpa, `stats().connections`;
     [ ] `node --test tests/` verde.
   - Depende de: 1

3. **[Story] Modo MSE no player (conexão única) + início imediato**
   - Descrição: implementar no `radio-player.js`: `probe()` (decisão 4),
     modo `mse` com `MediaSource`/`SourceBuffer('audio/mpeg')`, primeiro
     append no primeiro frame (helper compartilhado com o gravador), fila de
     append por `updateend`, `remove()` periódico, recuperação de
     `QuotaExceededError`, reconexão contínua; cushion adaptativo
     (decisão 5); `prepare()`/autoplay mudo/destrave sem reload
     (decisão 6); preconnect e remoção do cache-buster nas duas páginas;
     `?player=mse|element`; modo `element` mantém o caminho atual (será
     acelerado na tarefa 4).
   - Critérios de aceite: [ ] Chrome desktop e Android Chrome: com a página
     tocando, **1 conexão** para `ic.io.tec.br` na aba e **+1 `listeners`**
     no `/status-json.xsl` por aba (gravando ou não); [ ] gravação durante a
     reprodução não adiciona conexão; [ ] **gesto após pré-buffer (aba aberta
     ≥ 3 s): som em ≤ 300 ms** (`click_to_audible_ms`); [ ] **início frio
     (gesto imediato) ≤ 2,5 s** em Wi-Fi/4G bom (medido 10×, p50 e p95);
     [ ] status/ícone/strings idênticos aos de hoje; [ ] waveform anima com o
     RMS real; [ ] trocar rede (offline→online) reconecta sozinho e mantém
     1 conexão; [ ] memória estável por 30 min (buffer removido, sem crescer);
     [ ] `node --test tests/` verde (inclui teste do `probe` com
     `isTypeSupported` falso/verdadeiro e do alinhamento de primeiro frame).
   - Depende de: 2

4. **[Task] Modo `element` (fallback) rápido — Safari iOS e Firefox**
   - Descrição: no caminho sem MSE: `preload="auto"`, `prepare()` ao abrir
     (mesma regra de visibilidade), autoplay mudo + destrave **sem**
     `reloadStream()`, preconnect, sem cache-buster, cushion adaptativo
     (decisão 5 adaptada: alinhar quando `buffered.end - currentTime >
     cushion`). Manter as 2 conexões (elemento + radio-stream do anel) —
     documentar que é o esperado.
   - Critérios de aceite: [ ] iPhone Safari (aba e PWA em tela inicial) e
     Firefox desktop: primeiro toque depois da página aberta → som em ≤ 2,5 s
     (Wi-Fi/4G bom, p50/p95 em 10 medições); [ ] toca com tela bloqueada e em
     segundo plano; [ ] pausa/retomada, reconexão e gravação funcionam;
     [ ] contagem de conexões = 2 por aba (documentado);
     [ ] `?player=element` no Chrome reproduz o mesmo comportamento do
     fallback (para testar sem iPhone).
   - Depende de: 3

5. **[Task] Waveform, analytics, docs e service worker**
   - Descrição: `radio-waveform.js` sem desmutar (decisão 7); `radio-analytics.js`
     só conta escuta audível, novos parâmetros `player_mode`/`start_ms`/
     `click_to_audible_ms` (decisão 8); `docs/ga4-eventos.md` atualizado;
     comentários de cabeçalho de `radio-player.js`, `radio-stream.js`,
     `radio-recorder.js`; criar `docs/engenharia/fonia-conexao-unica/README.md`
     com o mapa arquivo → papel, a tabela de modos e o resumo das medições.
   - Critérios de aceite: [ ] abrir a página com autoplay mudo e sair sem
     tocar não gera `radio_play`/tempo de escuta; [ ] ao desmutar, dispara o
     play com `click_to_audible_ms` e `player_mode`; [ ] waveform em volume
     real só depois de desmutar; [ ] `sw.js` v24 com todos os arquivos;
     [ ] README do plano publicado na branch.
   - Depende de: 4

6. **[Task] Matriz de dispositivos e aceite final**
   - Descrição: rodar o checklist da seção "Matriz de testes manuais" em
     aparelhos reais e anexar o resultado (com datas e versões) ao README do
     plano; abrir PR **somente quando solicitado** (ver Definition of Done).
   - Critérios de aceite: [ ] checklist preenchido em iPhone, Android,
     Chrome desktop, Safari macOS e Firefox; [ ] nenhum item "não pode
     regredir" falhando; [ ] números finais comparados com a linha de base
     da tarefa 0.
   - Depende de: 5

7. **[Task, fora do repo] Icecast: burst-size e diagnóstico do TTFB**
   - Descrição: no servidor do Icecast (cloudflared em casa), verificar o
     `burst-size` do mount `/sbfi` e testar com o `curl` acima antes/depois;
     comparar TTFB de `/sbfi` (0,64–1,14 s) com `/status-json.xsl` (0,32 s)
     para separar custo de túnel/Cloudflare de custo do Icecast. Opcional:
     `Access-Control-Expose-Headers: icy-br`.
   - Critérios de aceite: [ ] registrar configuração atual e valores
     medidos; [ ] se alterar, repetir 3 medições do `curl` e uma medição de
     início frio no cliente; [ ] anotar a recomendação no README do plano.
   - Depende de: — (paralelo; não bloqueia 0–6)

## Riscos e Mitigações

| Risco | Mitigação |
|---|---|
| **Safari iOS e Firefox não têm MSE `audio/mpeg`** — ficam com 2 conexões | Fallback preservado e testado (tarefa 4); o probe passa a usar MSE sozinho quando o navegador suportar (ex.: Firefox após o Bug 1169485) |
| **Autoplay mudo recusado** (iOS em modo de baixo consumo/dados) | A conexão e o buffer continuam sendo preparados; no gesto só desmuta/toca, sem recarregar — o pior caso é o início frio, não 6 s; testar em aparelho real |
| **`radio-waveform.js` desmutar antes do gesto** (`startGraph`, 336–344) | Tarefa 5: não mexer em `player.muted`; grafo só com áudio audível; animação parada como fallback |
| **Primeiro bloco do stream com bytes fora de frame** — parser MSE rejeita | Primeiro append cortado no primeiro frame válido (`findFirstFrame` reaproveitado); log do que foi cortado; teste com fixture com lixo inicial |
| **MSE: memória crescendo / `QuotaExceededError`** | `remove()` periódico e recuperação com novo `remove` antes de reanexar; monitorar 30 min no aceite 3 |
| **MSE + `createMediaElementSource` (waveform)** | `src` é blob same-origin (sem taint); grafo já tem fallback de animação; validar em dispositivo (matriz) |
| **`telemetry` contando play mudo / tempo de escuta antecipado** | Regra de decisão 8 + critério na tarefa 5 |
| **Duas reconexões em paralelo (player e gravador) após a unificação** | Conexão única no `radio-stream` com um só `AbortController`/backoff; remover reconexão própria do player no modo MSE e do gravador; teste de reconexão no aceite 2 |
| **Cache do service worker servindo JS antigo** | `CACHE_NAME` → v24 + `isCodeUrl` já é network-first; reload de segurança do player continua igual |
| **Consumo de dados ao abrir a página sem pedir** (autoplay mudo = 32 kbps) | Mesmo consumo de hoje ao tentar autoplay; aba oculta não inicia (`autoplayFirstVisible`); pausa do usuário fecha a conexão |
| **`/sbfi2` está 404 agora** | Fora do escopo; mencionado no README; não confundir falha do mount com regressão do player (testes do player usarão o mount `/sbfi` e `?demo` não existe para player) |
| **Tela bloqueada no iOS com `ManagedMediaSource`** | Não usamos MMS: iPhone fica no fallback com `<audio>` (fala: não regredir) |

## Matriz de testes manuais (tarefa 6)

Para cada linha, marcar: início frio (s), gesto após pré-buffer (ms), conexões
por aba (Network / `listeners`), gravação (arquivo toca? tamanho?), waveform
(RMS real?), tela bloqueada/segundo plano (continua?), toggle de rede
(reconecta?), pausa/retomada, e modo (`?player=mse|element`).

| Dispositivo / navegador | Modo esperado | Conexões esperadas | Status |
|---|---|---|---|
| Android Chrome (aba e PWA) | MSE | 1 | — |
| iPhone Safari (aba) | element | 2 | — |
| iPhone PWA tela inicial | element | 2 | — |
| Chrome desktop | MSE | 1 | — |
| Safari macOS | MSE se probe=sim; senão element | 1 ou 2 | — |
| Firefox desktop | element (hoje) / MSE quando suportar | 2 (hoje) | — |
| Android Chrome com `?player=element` | element | 2 | — |
| Chrome desktop com `?player=element` | element | 2 | — |

## Critérios numéricos (o que "resolvido" significa)

- Gesto depois de a página estar aberta e preparada: **som em ≤ 300 ms**.
- Início frio no Chrome/Android (MSE, Wi-Fi/4G bom): **≤ 2,5 s** — cai para
  **≤ 1,5 s** se o burst do Icecast for ativado (tarefa 7).
- Fallback (iPhone/Firefox, Wi-Fi/4G bom): **≤ 2,5 s** no primeiro toque
  depois do preparo.
- Conexões por aba tocando: **1** no MSE, **2** no fallback (esperado e
  documentado); gravar não adiciona conexão.
- Latência ao vivo em regime: **≤ 2 s** (`buffered.end - currentTime`).
- Sem regressão em: background/tela bloqueada, gravação MP3, waveform,
  reconexão, tema, keep-awake, PWA/offline do shell.

## Definition of Done

- [ ] `radio-player.js`, `radio-stream.js` e `radio-recorder.js` sem conexão
      duplicada no modo MSE; `node --test tests/` verde.
- [ ] Chrome desktop e Android Chrome: 1 conexão por aba tocando (gravando
      ou não), som ≤ 300 ms após gesto com pré-buffer, início frio ≤ 2,5 s.
- [ ] iPhone Safari (aba e PWA) e Firefox: fallback com início rápido,
      tocando com tela bloqueada e gravando igual a hoje.
- [ ] `?player=mse|element` e `?radio_perf=1` funcionando; analytics não
      conta play mudo e registra `player_mode`/`click_to_audible_ms`.
- [ ] `sw.js` v24 com os arquivos novos; `docs/ga4-eventos.md` e README do
      plano atualizados; checklist da matriz de dispositivos preenchido.
- [ ] Branch local `plan/fonia-conexao-unica` com commits locais; **push e
      PR somente quando o Romildo solicitar**.

## Notas da implementação (18/12/2026)

Implementação local na branch `plan/fonia-conexao-unica`; ver também
`docs/engenharia/fonia-conexao-unica/README.md` (mapa dos arquivos e como testar).

- **Autoplay mudo no Chrome real**: `play()` de `<audio>` mesmo com `muted=true`
  foi recusado com `NotAllowedError` sem gesto no Chrome com perfil limpo (a
  isenção de autoplay mudo não cobriu elemento de áudio). O fluxo ficou:
  `prepare()` já conecta, bufferiza e posiciona no ao vivo; status "Toque para
  ouvir"; o primeiro gesto só desmuta/toca. Medido no clique: **6–79 ms** até o
  som no modo MSE (buffer já formado, sem recarregar). O fallback mudo continua
  implementado para navegadores que o permitam.
- **MSE com MP3 sem timestamps**: ao anexar enquanto o player está pausado à
  espera do gesto, o playhead é mantido no ao vivo (`currentTime ≈ buffered.end
  - cushion`) e `syncToLiveEdge()` refaz o alinhamento antes do `play()` do
  gesto — sem isso o buffer acumulava e o som começava dezenas de segundos
  atrasado (observado: 15 s).
- **Instrumentação fiel**: `audible`/`click_to_audible_ms` só são marcados com
  `readyState >= 2` (o `play()` do elemento pode resolver antes de chegar
  áudio; no fallback element o som real só veio junto com o primeiro chunk).
- **Medições locais (Chrome, 18/12/2026)**: preparo 0,8–1,7 s até o primeiro
  chunk; `listeners` +1 por aba em MSE (2 → 3) e +2 no fallback (2 → 4);
  gravação sem conexão extra (listeners inalterados; MP3 começa em
  `ff f2 42 c4`, MPEG-2 L3); pausa fecha a conexão (volta a 2) e retoma em
  ~1,6 s; `/secundary/` com `sbfi2` 404 fica em "Reconectando..." sem erros de JS.
- **Testes**: `node --test "tests/*.test.mjs"` → 38 passando (23 do painel,
  5 do player, 10 do radio-stream).
- **Pendente**: matriz em aparelhos reais (tarefa 6), `burst-size` do Icecast
  (tarefa 7), push/PR só quando solicitado.
- **Autoplay ao abrir**: além de tentar com som no `prepare()`, o player tenta
  de novo uma vez quando os primeiros dados ficam prontos (`autoplay-retry`).
  Com autoplay liberado pelo navegador toca sozinho ao abrir (validado em
  Chrome com `--autoplay-policy=no-user-gesture-required`: `audible` em
  1,67 s, 1 conexão, sem gesto). Onde o navegador bloqueia (Chrome sem
  interação/MEI, Safari padrão, mobile) não existe API que force som sem
  gesto: fica em `Toque para ouvir` com o buffer pronto e o primeiro
  toque/clique em qualquer lugar toca em 6–37 ms.
- **`/painel` com a mesma estratégia**: passou a carregar `radio-stream.js` e
  `radio-player.js` com config própria (`#playBtn`, `iconMode: 'class'`,
  `statusSel: null`, `gesture: 'button'` para as setas ← → não destravarem o
  som); o player simples que morava em `painel/painel.js` (`startAudio`,
  `stopAudio`, retry de `error`, `STREAM_URL`, `wantPlay`) foi removido e o
  `radio-recorder.js` do painel lê o mesmo anel. Medido local: preparo abre 1
  conexão; clique no play → som em 42–126 ms; gravar sem conexão extra (MP3
  `ff f2 42 c4`); pausa fecha a conexão; `?demo=arrival` intacto; com autoplay
  liberado toca sozinho ao abrir (`audible@1,9 s`, 1 conexão).
- **Segundo plano ("background") + Media Session**: o `prepare()` passou a
  rodar mesmo com a aba oculta (antes esperava `visibilityState === 'visible'`),
  e a aba visível tenta o som de novo (`onVisibleRetry`). Tocando, a aba em
  segundo plano continua tocando (medido: 12 s oculto, `currentTime` 4,55 →
  16,55 s, buffer 0,9–1,4 s, 1 conexão). Aba que nasce oculta: o fetch do
  `radio-stream` já conecta e enche o anel, mas o Chrome só dispara
  `sourceopen` do `MediaSource` quando a aba fica visível — a fila do MSE foi
  limitada (`pendingMaxBytes: 65536`, descarta os chunks antigos) para a
  memória não crescer; ao ficar visível, entra no ao vivo com `realign`
  (corrigido o cooldown inicial: `lastRealignAt === 0`) e, com autoplay
  liberado, toca sozinho (~1,2 s depois de visível). Media Session: título por
  página (`mediaTitle`), artista, ícone, `playbackState` e handlers
  `play`/`pause`/`stop` para tela de bloqueio/notificação/fone.
