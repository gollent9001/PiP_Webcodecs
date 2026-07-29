# HbbTV WebCodecs Live PiP

## Versione 1.3 — video e audio WebCodecs

Player HLS live che usa i decoder nativi esposti dal browser/TV tramite **WebCodecs**:

- `VideoDecoder` per H.264/AVC;
- `AudioDecoder` per AAC in ADTS;
- `AudioContext` per inviare il PCM decodificato all'uscita audio del dispositivo.

Non contiene FFmpeg, WebAssembly, decoder software o un secondo elemento HTML `<video>` per lo stream PiP.

```text
M3U8 → segmenti MPEG-TS → demux JavaScript
      ├─ H.264 → EncodedVideoChunk → VideoDecoder → canvas
      └─ AAC   → EncodedAudioChunk → AudioDecoder → AudioContext
```

Il clock audio viene usato come riferimento per il video, così audio e immagini restano sincronizzati.

## Avvio

Richiede Node.js 18 o successivo.

```bash
make serve
```

Poi aprire:

```text
http://localhost:8080
```

`localhost` è considerato un contesto sicuro dai browser desktop. Per un TV reale, WebCodecs normalmente richiede HTTPS.

## Attivazione dell'audio

I browser possono bloccare l'avvio automatico di `AudioContext`. Se il pannello mostra **Audio: bloccato**, premere:

- il pulsante **Attiva audio**;
- **OK** sul telecomando;
- il tasto **GIALLO**.

Quando l'audio dello stream PiP comincia a suonare, l'applicazione prova a silenziare l'audio del canale broadcast sottostante tramite:

1. `video/broadcast.setVolume(0)`;
2. `unselectComponent(COMPONENT_TYPE_AUDIO)` come fallback.

Alla chiusura o all'arresto dello stream, l'audio broadcast viene ripristinato.

## Comandi telecomando

- **ROSSO**: avvia / ferma;
- **VERDE**: riavvia;
- **GIALLO** oppure **OK**: attiva / silenzia l'audio dello stream;
- **FRECCE**: sposta il riquadro PiP.

## URL dello stream

L'URL predefinito si trova in `web/app.js`, nella variabile:

```javascript
var DEFAULT_STREAM_URL = "...";
```

È anche possibile sovrascriverlo dalla query string:

```text
http://localhost:8080/?stream=<URL_CODIFICATO>
```

Modalità di rete:

```text
?proxy=auto
?proxy=direct
?proxy=server
```

Il link firmato incluso scade il **30 luglio 2026 alle 11:13:34 (Europe/Rome)**. Dopo tale data deve essere sostituito.

## Formati supportati

Video MPEG-TS:

- H.264/AVC, stream type `0x1B`;
- input WebCodecs Annex-B;
- fallback AVCC con configurazione `avcC`.

Audio MPEG-TS:

- AAC con trasporto ADTS, stream type `0x0F`;
- frame ADTS inviati direttamente a `AudioDecoder`;
- codec tipico `mp4a.40.2`.

Non sono ancora supportati AAC-LATM, AC-3, E-AC-3, SAMPLE-AES o DRM.

## CORS e proxy

In modalità `auto` il player tenta prima il download diretto dal browser. Se il CDN non autorizza CORS, passa al proxy same-origin incluso in `server.mjs`.

Su GitHub Codespaces il proxy usa l'indirizzo IP del datacenter. Alcuni CDN possono rifiutarlo. In quel caso eseguire il server localmente sulla stessa rete del PC o del TV.

Header opzionali del proxy:

```bash
PROXY_REFERER=https://www.raiplay.it/ \
PROXY_ORIGIN=https://www.raiplay.it \
make serve
```

## Controllo compatibilità

Nella console:

```javascript
window.isSecureContext
"VideoDecoder" in window
"EncodedVideoChunk" in window
"AudioDecoder" in window
"EncodedAudioChunk" in window
"AudioContext" in window || "webkitAudioContext" in window
```

Il fatto che le API esistano non garantisce che il TV supporti H.264 e AAC con quei profili. Il progetto usa `isConfigSupported()` prima di configurare entrambi i decoder.

## Test

```bash
make test
```

I test controllano le utility H.264, il parser AAC/ADTS e il parser delle playlist HLS.
