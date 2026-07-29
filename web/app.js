(function () {
  "use strict";

  var DEFAULT_STREAM_URL = "https://streamcdnr8-8e7439fdb1694c8da3a0fd63e4dda518.msvdn.net/raiuno1/hls/rai1_1200/chunklist.m3u8?baseuri=%2Fraiuno1%2Fhls%2F&tstart=0&tend=1785402814&tk2=e6bb580a7b032483aeaccf97879c33019d9454022cc507977669b9111d903fbe";
  var query = new URLSearchParams(window.location.search);
  var STREAM_URL = query.get("stream") || DEFAULT_STREAM_URL;
  var proxyParam = (query.get("proxy") || "auto").toLowerCase();
  var NETWORK_MODE = proxyParam === "0" || proxyParam === "direct"
    ? "direct"
    : (proxyParam === "1" || proxyParam === "server" || proxyParam === "proxy" ? "proxy" : "auto");

  var canvas = document.getElementById("videoCanvas");
  var panel = document.getElementById("pipPanel");
  var message = document.getElementById("canvasMessage");
  var liveBadge = document.getElementById("liveBadge");
  var statusText = document.getElementById("statusText");
  var codecText = document.getElementById("codecText");
  var videoInfo = document.getElementById("videoInfo");
  var audioCodecText = document.getElementById("audioCodecText");
  var audioStateText = document.getElementById("audioStateText");
  var audioBufferText = document.getElementById("audioBufferText");
  var segmentCount = document.getElementById("segmentCount");
  var frameCount = document.getElementById("frameCount");
  var fpsText = document.getElementById("fpsText");
  var bufferText = document.getElementById("bufferText");
  var droppedText = document.getElementById("droppedText");
  var logElement = document.getElementById("log");
  var startButton = document.getElementById("startButton");
  var restartButton = document.getElementById("restartButton");
  var stopButton = document.getElementById("stopButton");
  var audioButton = document.getElementById("audioButton");

  var player = null;
  var broadcast = null;
  var logLines = [];
  var position = { x: 3, y: 4 };
  var streamAudioMuted = false;
  var broadcastAudioMuted = false;
  var broadcastMuteMethod = null;
  var previousBroadcastVolume = 100;

  function log(text) {
    var time = new Date().toLocaleTimeString("it-IT", { hour12: false });
    logLines.push("[" + time + "] " + text);
    if (logLines.length > 11) logLines.shift();
    logElement.textContent = logLines.join("\n");
    console.log(text);
  }

  function setStatus(status) {
    statusText.textContent = status;
    var isLive = status === "live";
    liveBadge.style.display = isLive ? "block" : "none";
    message.style.display = isLive ? "none" : "grid";
    if (status === "errore") message.textContent = "Errore: controlla il log";
    else if (status === "fermo") message.textContent = "Streaming fermo";
    else if (status === "attesa keyframe") message.textContent = "Attesa del prossimo keyframe…";
    else if (!isLive) message.textContent = "Connessione allo stream…";
  }

  function updateStats(stats) {
    if (stats.codec) codecText.textContent = stats.codec;
    if (stats.width && stats.height) videoInfo.textContent = stats.width + " × " + stats.height;
    if (stats.audioCodec) {
      var channels = stats.audioChannels ? " · " + stats.audioChannels + "ch" : "";
      var sampleRate = stats.audioSampleRate ? " · " + stats.audioSampleRate + " Hz" : "";
      audioCodecText.textContent = stats.audioCodec + sampleRate + channels;
    }
    if (stats.segments !== undefined) segmentCount.textContent = String(stats.segments);
    if (stats.frames !== undefined) frameCount.textContent = String(stats.frames);
    if (stats.fps !== undefined) fpsText.textContent = stats.fps ? stats.fps.toFixed(1) : "0";
    if (stats.bufferedMs !== undefined) bufferText.textContent = String(stats.bufferedMs) + " ms";
    if (stats.dropped !== undefined) droppedText.textContent = String(stats.dropped);
    if (stats.audioBufferedMs !== undefined) audioBufferText.textContent = String(stats.audioBufferedMs) + " ms";
  }

  function audioComponentType() {
    if (!broadcast) return 1;
    return typeof broadcast.COMPONENT_TYPE_AUDIO === "number" ? broadcast.COMPONENT_TYPE_AUDIO : 1;
  }

  function muteBroadcastAudio() {
    if (!broadcast || broadcastAudioMuted) return;

    try {
      if (typeof broadcast.getVolume === "function") {
        var volume = broadcast.getVolume();
        if (typeof volume === "number" && volume >= 0) previousBroadcastVolume = volume;
      }
      if (typeof broadcast.setVolume === "function") {
        var result = broadcast.setVolume(0);
        if (result !== false) {
          broadcastAudioMuted = true;
          broadcastMuteMethod = "volume";
          log("Audio del canale TV silenziato tramite video/broadcast.setVolume(0)");
          return;
        }
      }
    } catch (error) {
      log("setVolume broadcast non riuscito: " + error.message);
    }

    try {
      if (typeof broadcast.unselectComponent === "function") {
        broadcast.unselectComponent(audioComponentType());
        broadcastAudioMuted = true;
        broadcastMuteMethod = "component";
        log("Componente audio del canale TV deselezionato");
        return;
      }
    } catch (error) {
      log("unselectComponent audio non riuscito: " + error.message);
    }

    log("Il TV non espone un metodo per silenziare separatamente l'audio broadcast");
  }

  function restoreBroadcastAudio() {
    if (!broadcast || !broadcastAudioMuted) return;
    try {
      if (broadcastMuteMethod === "volume" && typeof broadcast.setVolume === "function") {
        broadcast.setVolume(previousBroadcastVolume);
      } else if (broadcastMuteMethod === "component" && typeof broadcast.selectComponent === "function") {
        broadcast.selectComponent(audioComponentType());
      }
      log("Audio del canale TV ripristinato");
    } catch (error) {
      log("Ripristino audio broadcast non riuscito: " + error.message);
    }
    broadcastAudioMuted = false;
    broadcastMuteMethod = null;
  }

  function handleAudioState(info) {
    var state = info && info.state ? info.state : "—";
    audioStateText.textContent = state;

    if (state === "playing") {
      streamAudioMuted = false;
      audioButton.textContent = "Silenzia stream";
      muteBroadcastAudio();
    } else if (state === "muto") {
      streamAudioMuted = true;
      audioButton.textContent = "Attiva audio";
      restoreBroadcastAudio();
    } else if (state === "bloccato") {
      audioButton.textContent = "Attiva audio";
    } else if (state === "fermo" || state === "non supportato" || state === "codec non supportato" || state === "errore") {
      restoreBroadcastAudio();
      audioButton.textContent = "Attiva audio";
    }
  }

  function createPlayer() {
    return new HlsWebCodecsPlayer({
      url: STREAM_URL,
      canvas: canvas,
      networkMode: NETWORK_MODE,
      log: log,
      onStatus: setStatus,
      onStats: updateStats,
      onAudioState: handleAudioState
    });
  }

  async function start() {
    if (player && player.running) {
      await player.resumeAudio();
      return;
    }
    player = createPlayer();
    try {
      await player.start();
    } catch (error) {
      log(error.message);
      setStatus("errore");
    }
  }

  async function stop() {
    if (player) await player.stop();
    restoreBroadcastAudio();
  }

  async function restart() {
    restoreBroadcastAudio();
    if (!player) {
      await start();
      return;
    }
    try {
      await player.restart();
    } catch (error) {
      log(error.message);
      setStatus("errore");
    }
  }

  async function toggleAudio() {
    if (!player) {
      await start();
      return;
    }

    if (streamAudioMuted) {
      player.setAudioMuted(false);
      streamAudioMuted = false;
      await player.resumeAudio();
    } else {
      var resumed = await player.resumeAudio();
      if (resumed && audioStateText.textContent === "playing") {
        player.setAudioMuted(true);
        streamAudioMuted = true;
      }
    }
  }

  function initHbbTv() {
    try {
      var manager = document.getElementById("applicationManager");
      if (manager && manager.getOwnerApplication) {
        var app = manager.getOwnerApplication(document);
        if (app) {
          app.show();
          try { app.privateData.keyset.setValue(0x33f); } catch (_) {}
        }
      }
    } catch (error) {
      log("ApplicationManager HbbTV non disponibile: " + error.message);
    }

    try {
      broadcast = document.getElementById("broadcastVideo");
      if (broadcast && broadcast.bindToCurrentChannel) {
        broadcast.bindToCurrentChannel();
        if (broadcast.setFullScreen) broadcast.setFullScreen(true);
        log("Canale broadcast TV collegato sullo sfondo");
      }
    } catch (error) {
      log("video/broadcast non disponibile: " + error.message);
    }
  }

  function movePanel(dx, dy) {
    position.x = Math.max(0, Math.min(50, position.x + dx));
    position.y = Math.max(0, Math.min(55, position.y + dy));
    panel.style.right = position.x + "vw";
    panel.style.top = position.y + "vh";
  }

  startButton.addEventListener("click", start);
  stopButton.addEventListener("click", stop);
  restartButton.addEventListener("click", restart);
  audioButton.addEventListener("click", toggleAudio);

  document.addEventListener("keydown", function (event) {
    var code = event.keyCode;
    if (code === 403) {
      if (player && player.running) stop(); else start();
      event.preventDefault();
    } else if (code === 404) {
      restart();
      event.preventDefault();
    } else if (code === 405 || code === 13) {
      toggleAudio();
      event.preventDefault();
    } else if (code === 37) {
      movePanel(2, 0);
      event.preventDefault();
    } else if (code === 39) {
      movePanel(-2, 0);
      event.preventDefault();
    } else if (code === 38) {
      movePanel(0, -2);
      event.preventDefault();
    } else if (code === 40) {
      movePanel(0, 2);
      event.preventDefault();
    }
  });

  window.addEventListener("beforeunload", function () {
    restoreBroadcastAudio();
    if (player) player.stop();
  });

  initHbbTv();
  setStatus("connessione");
  start();
}());
