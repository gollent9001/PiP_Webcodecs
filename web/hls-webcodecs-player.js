(function (global) {
  "use strict";

  function sleep(milliseconds) {
    return new Promise(function (resolve) { setTimeout(resolve, milliseconds); });
  }

  function parseAttributeList(text) {
    var output = {};
    var regex = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/gi;
    var match;
    while ((match = regex.exec(text))) {
      var value = match[2];
      if (value[0] === '"' && value[value.length - 1] === '"') value = value.slice(1, -1);
      output[match[1].toUpperCase()] = value;
    }
    return output;
  }

  function resolveUrl(value, baseUrl) {
    return new URL(value, baseUrl).href;
  }

  function parsePlaylist(text, playlistUrl) {
    var lines = text.replace(/\r/g, "").split("\n");
    var variants = [];
    var segments = [];
    var mediaSequence = 0;
    var targetDuration = 4;
    var duration = null;
    var key = null;
    var discontinuity = false;
    var pendingVariant = null;
    var endList = false;

    for (var i = 0; i < lines.length; i += 1) {
      var line = lines[i].trim();
      if (!line) continue;
      if (line.indexOf("#EXT-X-STREAM-INF:") === 0) {
        pendingVariant = parseAttributeList(line.slice(18));
      } else if (line.indexOf("#EXT-X-MEDIA-SEQUENCE:") === 0) {
        mediaSequence = Number(line.slice(22)) || 0;
      } else if (line.indexOf("#EXT-X-TARGETDURATION:") === 0) {
        targetDuration = Number(line.slice(22)) || targetDuration;
      } else if (line.indexOf("#EXTINF:") === 0) {
        duration = Number(line.slice(8).split(",")[0]);
      } else if (line.indexOf("#EXT-X-KEY:") === 0) {
        var attrs = parseAttributeList(line.slice(11));
        key = {
          method: attrs.METHOD || "NONE",
          uri: attrs.URI ? resolveUrl(attrs.URI, playlistUrl) : null,
          iv: attrs.IV || null
        };
      } else if (line === "#EXT-X-DISCONTINUITY") {
        discontinuity = true;
      } else if (line === "#EXT-X-ENDLIST") {
        endList = true;
      } else if (line[0] !== "#") {
        if (pendingVariant) {
          variants.push({
            url: resolveUrl(line, playlistUrl),
            bandwidth: Number(pendingVariant.BANDWIDTH || 0),
            codecs: pendingVariant.CODECS || ""
          });
          pendingVariant = null;
        } else {
          segments.push({
            sequence: mediaSequence + segments.length,
            url: resolveUrl(line, playlistUrl),
            duration: Number.isFinite(duration) ? duration : targetDuration,
            key: key ? Object.assign({}, key) : null,
            discontinuity: discontinuity
          });
          duration = null;
          discontinuity = false;
        }
      }
    }

    return {
      variants: variants,
      segments: segments,
      targetDuration: targetDuration,
      endList: endList
    };
  }

  function ivFromSequence(sequence) {
    var iv = new Uint8Array(16);
    var value = sequence;
    for (var i = 15; i >= 0 && value > 0; i -= 1) {
      iv[i] = value & 0xff;
      value = Math.floor(value / 256);
    }
    return iv;
  }

  function parseIv(text, sequence) {
    if (!text) return ivFromSequence(sequence);
    var hex = text.replace(/^0x/i, "").padStart(32, "0").slice(-32);
    var iv = new Uint8Array(16);
    for (var i = 0; i < 16; i += 1) iv[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return iv;
  }

  function clockNow() {
    return global.performance && typeof global.performance.now === "function"
      ? global.performance.now()
      : Date.now();
  }

  function requestPaint(callback) {
    if (typeof global.requestAnimationFrame === "function") {
      return global.requestAnimationFrame(callback);
    }
    return global.setTimeout(function () { callback(clockNow()); }, 16);
  }

  function cancelPaint(handle) {
    if (typeof global.cancelAnimationFrame === "function") global.cancelAnimationFrame(handle);
    else global.clearTimeout(handle);
  }

  function CanvasRenderer(canvas, onFrame, mediaClock) {
    this.canvas = canvas;
    this.context = canvas.getContext("2d", { alpha: false, desynchronized: true });
    this.onFrame = onFrame || function () {};
    this.mediaClock = mediaClock || function () { return null; };
    this.queue = [];
    this.stopped = false;
    this.mediaAnchor = null;
    this.wallAnchor = null;
    this.paintHandle = null;
    this.lastQueuedTimestamp = null;
    this.lastRenderedTimestamp = null;
    this.rendered = 0;
    this.dropped = 0;
    this.framesSinceFps = 0;
    this.fpsWindowStart = clockNow();
    this.fps = 0;
    this.startupLeadMs = 160;
    this.highWaterFrames = 38;
    this.highWaterUs = 1400000;
    this.hardLimitFrames = 90;
    this.hardLimitUs = 3200000;
  }

  CanvasRenderer.prototype._bufferedUs = function () {
    if (this.queue.length < 2) return 0;
    return Math.max(0, this.queue[this.queue.length - 1].timestamp - this.queue[0].timestamp);
  };

  CanvasRenderer.prototype.bufferedMilliseconds = function () {
    return Math.round(this._bufferedUs() / 1000);
  };

  CanvasRenderer.prototype.isSaturated = function () {
    return this.queue.length >= this.highWaterFrames || this._bufferedUs() >= this.highWaterUs;
  };

  CanvasRenderer.prototype._closeQueue = function () {
    while (this.queue.length) {
      try { this.queue.shift().close(); } catch (_) {}
    }
  };

  CanvasRenderer.prototype.resetClock = function (clearQueuedFrames) {
    this.mediaAnchor = null;
    this.wallAnchor = null;
    this.lastQueuedTimestamp = null;
    this.lastRenderedTimestamp = null;
    if (clearQueuedFrames) this._closeQueue();
  };

  CanvasRenderer.prototype.stop = function () {
    this.stopped = true;
    if (this.paintHandle !== null) cancelPaint(this.paintHandle);
    this.paintHandle = null;
    this._closeQueue();
    this.resetClock(false);
  };

  CanvasRenderer.prototype._schedulePaint = function () {
    var self = this;
    if (this.stopped || this.paintHandle !== null) return;
    this.paintHandle = requestPaint(function (now) {
      self.paintHandle = null;
      self._paint(now);
      self._schedulePaint();
    });
  };

  CanvasRenderer.prototype._dropOldest = function () {
    var frame = this.queue.shift();
    if (!frame) return;
    try { frame.close(); } catch (_) {}
    this.dropped += 1;
  };

  CanvasRenderer.prototype.enqueue = function (frame) {
    if (this.stopped) {
      frame.close();
      return;
    }

    if (this.lastQueuedTimestamp !== null && frame.timestamp + 500000 < this.lastQueuedTimestamp) {
      this.resetClock(true);
    }

    if (!this.queue.length || frame.timestamp >= this.queue[this.queue.length - 1].timestamp) {
      this.queue.push(frame);
    } else {
      var insertAt = this.queue.length;
      while (insertAt > 0 && this.queue[insertAt - 1].timestamp > frame.timestamp) insertAt -= 1;
      this.queue.splice(insertAt, 0, frame);
    }
    this.lastQueuedTimestamp = frame.timestamp;

    var forcedCatchUp = false;
    while (this.queue.length > this.hardLimitFrames || this._bufferedUs() > this.hardLimitUs) {
      this._dropOldest();
      forcedCatchUp = true;
    }
    if (forcedCatchUp && this.queue.length) {
      this.mediaAnchor = this.queue[0].timestamp;
      this.wallAnchor = clockNow() + 60;
    }

    this._schedulePaint();
  };

  CanvasRenderer.prototype._draw = function (frame, now) {
    var width = frame.displayWidth || frame.codedWidth;
    var height = frame.displayHeight || frame.codedHeight;
    if (width && height && (this.canvas.width !== width || this.canvas.height !== height)) {
      this.canvas.width = width;
      this.canvas.height = height;
    }

    this.context.drawImage(frame, 0, 0, this.canvas.width, this.canvas.height);
    this.lastRenderedTimestamp = frame.timestamp;
    this.rendered += 1;
    this.framesSinceFps += 1;

    var elapsed = now - this.fpsWindowStart;
    if (elapsed >= 1000) {
      this.fps = Math.round((this.framesSinceFps * 10000) / elapsed) / 10;
      this.framesSinceFps = 0;
      this.fpsWindowStart = now;
    }

    this.onFrame({
      width: width,
      height: height,
      timestamp: frame.timestamp,
      fps: this.fps,
      bufferedMs: this.bufferedMilliseconds(),
      dropped: this.dropped,
      queuedFrames: this.queue.length
    });
    frame.close();
  };

  CanvasRenderer.prototype._paint = function (now) {
    if (this.stopped || !this.queue.length) return;

    var externalTimestamp = this.mediaClock();
    var targetTimestamp;

    if (externalTimestamp !== null && Number.isFinite(externalTimestamp)) {
      targetTimestamp = externalTimestamp;
    } else {
      if (this.mediaAnchor === null) {
        this.mediaAnchor = this.queue[0].timestamp;
        this.wallAnchor = now + this.startupLeadMs;
        return;
      }
      if (now < this.wallAnchor) return;
      targetTimestamp = this.mediaAnchor + ((now - this.wallAnchor) * 1000);
    }

    var firstTimestamp = this.queue[0].timestamp;
    if (firstTimestamp > targetTimestamp + 900000) {
      if (externalTimestamp === null) {
        this.mediaAnchor = firstTimestamp;
        this.wallAnchor = now + 40;
      }
      return;
    }

    var selected = null;
    while (this.queue.length && this.queue[0].timestamp <= targetTimestamp + 5000) {
      if (selected) {
        try { selected.close(); } catch (_) {}
        this.dropped += 1;
      }
      selected = this.queue.shift();
    }

    if (selected) this._draw(selected, now);
  };

  function AudioRenderer(options) {
    options = options || {};
    this.log = options.log || function () {};
    this.onState = options.onState || function () {};
    this.onStats = options.onStats || function () {};
    this.context = null;
    this.gain = null;
    this.sources = new Set();
    this.pending = [];
    this.pendingDurationUs = 0;
    this.mediaAnchorUs = null;
    this.contextAnchorSec = null;
    this.lastScheduledEnd = 0;
    this.playingNotified = false;
    this.muted = false;
    this.stopped = false;
    this.dropped = 0;
  }

  AudioRenderer.prototype._createContext = function () {
    if (this.context) return;
    var AudioContextClass = global.AudioContext || global.webkitAudioContext;
    if (!AudioContextClass) throw new Error("Web Audio AudioContext non disponibile");
    try {
      this.context = new AudioContextClass({ latencyHint: "interactive" });
    } catch (_) {
      this.context = new AudioContextClass();
    }
    this.gain = this.context.createGain();
    this.gain.gain.value = this.muted ? 0 : 1;
    this.gain.connect(this.context.destination);
  };

  AudioRenderer.prototype.start = async function () {
    this.stopped = false;
    this._createContext();
    try {
      await this.context.resume();
    } catch (_) {}
    if (this.context.state === "running") {
      this.onState({ state: "ready" });
      this._schedulePending();
      return true;
    }
    this.onState({ state: "bloccato" });
    return false;
  };

  AudioRenderer.prototype.resume = async function () {
    this._createContext();
    await this.context.resume();
    if (this.context.state === "running") {
      this.onState({ state: "ready" });
      this._schedulePending();
      return true;
    }
    return false;
  };

  AudioRenderer.prototype.setMuted = function (muted) {
    this.muted = !!muted;
    if (this.gain && this.context) {
      this.gain.gain.setValueAtTime(this.muted ? 0 : 1, this.context.currentTime);
    }
    this.onState({ state: this.muted ? "muto" : (this.playingNotified ? "playing" : "ready") });
  };

  AudioRenderer.prototype._toAudioBuffer = function (audioData) {
    this._createContext();
    var buffer = this.context.createBuffer(
      audioData.numberOfChannels,
      audioData.numberOfFrames,
      audioData.sampleRate
    );
    for (var channel = 0; channel < audioData.numberOfChannels; channel += 1) {
      audioData.copyTo(buffer.getChannelData(channel), {
        planeIndex: channel,
        format: "f32-planar"
      });
    }
    return buffer;
  };

  AudioRenderer.prototype._scheduleItem = function (item) {
    if (!this.context || this.context.state !== "running" || this.stopped) return false;

    var now = this.context.currentTime;
    if (this.mediaAnchorUs === null) {
      this.mediaAnchorUs = item.timestamp;
      this.contextAnchorSec = now + 0.18;
      this.lastScheduledEnd = this.contextAnchorSec;
    }

    var startAt = this.contextAnchorSec + ((item.timestamp - this.mediaAnchorUs) / 1000000);
    if (startAt < now - 0.10) {
      this._stopSources();
      this.mediaAnchorUs = item.timestamp;
      this.contextAnchorSec = now + 0.08;
      startAt = this.contextAnchorSec;
      this.lastScheduledEnd = startAt;
      this.dropped += 1;
    }

    var source = this.context.createBufferSource();
    source.buffer = item.buffer;
    source.connect(this.gain);
    var self = this;
    source.onended = function () { self.sources.delete(source); };
    source.start(Math.max(startAt, now + 0.005));
    this.sources.add(source);
    this.lastScheduledEnd = Math.max(this.lastScheduledEnd, startAt + item.buffer.duration);

    if (!this.playingNotified) {
      this.playingNotified = true;
      this.onState({ state: "playing" });
    }
    this.onStats({ bufferedMs: this.bufferedMilliseconds(), dropped: this.dropped });
    return true;
  };

  AudioRenderer.prototype._schedulePending = function () {
    if (!this.context || this.context.state !== "running" || !this.pending.length) return;
    var pending = this.pending;
    this.pending = [];
    this.pendingDurationUs = 0;
    this.mediaAnchorUs = null;
    this.contextAnchorSec = null;
    this.lastScheduledEnd = 0;
    for (var i = 0; i < pending.length; i += 1) this._scheduleItem(pending[i]);
  };

  AudioRenderer.prototype.enqueue = function (audioData) {
    if (this.stopped) {
      audioData.close();
      return;
    }

    var item;
    try {
      item = {
        timestamp: audioData.timestamp,
        duration: audioData.duration || Math.round((audioData.numberOfFrames / audioData.sampleRate) * 1000000),
        buffer: this._toAudioBuffer(audioData)
      };
    } finally {
      audioData.close();
    }

    if (!this.context || this.context.state !== "running") {
      this.pending.push(item);
      this.pendingDurationUs += item.duration;
      while (this.pendingDurationUs > 650000 && this.pending.length > 1) {
        var removed = this.pending.shift();
        this.pendingDurationUs -= removed.duration;
        this.dropped += 1;
      }
      this.onStats({ bufferedMs: Math.round(this.pendingDurationUs / 1000), dropped: this.dropped });
      return;
    }

    this._scheduleItem(item);
  };

  AudioRenderer.prototype._stopSources = function () {
    this.sources.forEach(function (source) {
      try { source.stop(); } catch (_) {}
    });
    this.sources.clear();
  };

  AudioRenderer.prototype.currentMediaTimeUs = function () {
    if (!this.context || this.context.state !== "running" || this.mediaAnchorUs === null) return null;
    return this.mediaAnchorUs + ((this.context.currentTime - this.contextAnchorSec) * 1000000);
  };

  AudioRenderer.prototype.bufferedMilliseconds = function () {
    if (!this.context) return Math.round(this.pendingDurationUs / 1000);
    return Math.max(0, Math.round((this.lastScheduledEnd - this.context.currentTime) * 1000));
  };

  AudioRenderer.prototype.isSaturated = function () {
    return this.bufferedMilliseconds() > 1700;
  };

  AudioRenderer.prototype.reset = function () {
    this._stopSources();
    this.pending = [];
    this.pendingDurationUs = 0;
    this.mediaAnchorUs = null;
    this.contextAnchorSec = null;
    this.lastScheduledEnd = 0;
    this.playingNotified = false;
  };

  AudioRenderer.prototype.stop = async function () {
    this.stopped = true;
    this.reset();
    if (this.context) {
      try { await this.context.close(); } catch (_) {}
    }
    this.context = null;
    this.gain = null;
    this.onState({ state: "fermo" });
  };

  function HlsWebCodecsPlayer(options) {
    options = options || {};
    this.url = options.url;
    this.canvas = options.canvas;
    this.networkMode = options.networkMode || (options.useProxy === false ? "direct" : "auto");
    this.activeTransport = null;
    this.transportLogged = null;
    this.log = options.log || function () {};
    this.onStatus = options.onStatus || function () {};
    this.onStats = options.onStats || function () {};
    this.onAudioState = options.onAudioState || function () {};
    this.running = false;
    this.generation = 0;
    this.decoder = null;
    this.audioDecoder = null;
    this.decoderMode = null;
    this.codec = null;
    this.audioCodec = null;
    this.sps = null;
    this.pps = null;
    this.waitingForKey = true;
    this.lastSequence = null;
    this.keyCache = new Map();
    this.frames = 0;
    this.segments = 0;
    this.lastVideoPts = null;
    this.videoPtsEpoch = 0;
    this.lastAudioPts = null;
    this.audioPtsEpoch = 0;
    this.renderer = null;
    this.audioRenderer = null;
    this.demuxer = null;
    this.decodeChain = Promise.resolve();
    this.audioDecodeChain = Promise.resolve();
    this.pipelineGeneration = 0;
    this.audioAvailable = "AudioDecoder" in global && "EncodedAudioChunk" in global;
  }

  HlsWebCodecsPlayer.prototype._networkUrl = function (url, transport) {
    return transport === "proxy" ? "/proxy?url=" + encodeURIComponent(url) : url;
  };

  HlsWebCodecsPlayer.prototype._responseError = async function (response, kind, url, transport) {
    var detail = "";
    try {
      detail = (await response.clone().text()).replace(/\s+/g, " ").trim().slice(0, 260);
    } catch (_) {}
    var via = transport === "proxy" ? "proxy server" : "browser diretto";
    return new Error((kind || "Risorsa") + " HTTP " + response.status + " via " + via +
      (detail ? " — " + detail : "") + " — " + url);
  };

  HlsWebCodecsPlayer.prototype._fetchWithTransport = async function (url, kind, transport) {
    var response;
    try {
      response = await fetch(this._networkUrl(url, transport), {
        cache: "no-store",
        mode: transport === "proxy" ? "same-origin" : "cors",
        credentials: "omit"
      });
    } catch (error) {
      var label = transport === "proxy" ? "proxy server" : "browser diretto/CORS";
      throw new Error((kind || "Risorsa") + " non raggiungibile via " + label +
        " — " + error.message + " — " + url);
    }
    if (!response.ok) throw await this._responseError(response, kind, url, transport);
    if (this.transportLogged !== transport) {
      this.transportLogged = transport;
      this.log("Trasporto rete attivo: " + (transport === "proxy" ? "proxy same-origin" : "richiesta diretta dal browser"));
    }
    this.activeTransport = transport;
    return response;
  };

  HlsWebCodecsPlayer.prototype._fetch = async function (url, kind) {
    if (this.networkMode === "direct") return this._fetchWithTransport(url, kind, "direct");
    if (this.networkMode === "proxy") return this._fetchWithTransport(url, kind, "proxy");

    var first = this.activeTransport || "direct";
    var second = first === "direct" ? "proxy" : "direct";
    var firstError;
    try {
      return await this._fetchWithTransport(url, kind, first);
    } catch (error) {
      firstError = error;
    }

    try {
      return await this._fetchWithTransport(url, kind, second);
    } catch (secondError) {
      throw new Error(
        (kind || "Risorsa") + " non accessibile con nessuno dei due percorsi. " +
        "Primo tentativo: " + firstError.message + " | Secondo tentativo: " + secondError.message
      );
    }
  };

  HlsWebCodecsPlayer.prototype._fetchText = async function (url) {
    return (await this._fetch(url, "Playlist")).text();
  };

  HlsWebCodecsPlayer.prototype._fetchBytes = async function (url, kind) {
    return new Uint8Array(await (await this._fetch(url, kind)).arrayBuffer());
  };

  HlsWebCodecsPlayer.prototype._decryptSegment = async function (bytes, keyInfo, sequence) {
    if (!keyInfo || keyInfo.method === "NONE") return bytes;
    if (keyInfo.method !== "AES-128") throw new Error("Cifratura HLS non supportata: " + keyInfo.method);
    if (!global.crypto || !global.crypto.subtle) throw new Error("Web Crypto non disponibile per AES-128");
    if (!keyInfo.uri) throw new Error("URI della chiave AES-128 assente");

    var rawKey = this.keyCache.get(keyInfo.uri);
    if (!rawKey) {
      rawKey = await this._fetchBytes(keyInfo.uri, "Chiave AES");
      if (rawKey.length !== 16) throw new Error("Chiave AES-128 non lunga 16 byte");
      this.keyCache.set(keyInfo.uri, rawKey);
    }

    var cryptoKey = await global.crypto.subtle.importKey("raw", rawKey, { name: "AES-CBC" }, false, ["decrypt"]);
    var clear = await global.crypto.subtle.decrypt({
      name: "AES-CBC",
      iv: parseIv(keyInfo.iv, sequence)
    }, cryptoKey, bytes);
    return new Uint8Array(clear);
  };

  HlsWebCodecsPlayer.prototype._unwrapPts = function (pts, kind) {
    var lastKey = kind === "audio" ? "lastAudioPts" : "lastVideoPts";
    var epochKey = kind === "audio" ? "audioPtsEpoch" : "videoPtsEpoch";
    if (pts === null || pts === undefined) {
      return this[lastKey] === null ? 0 : this[lastKey] + (kind === "audio" ? 1920 : 3600);
    }
    if (this[lastKey] !== null) {
      var currentWrapped = this[lastKey] - this[epochKey];
      if (pts < currentWrapped - 4294967296) this[epochKey] += 8589934592;
    }
    this[lastKey] = pts + this[epochKey];
    return this[lastKey];
  };

  HlsWebCodecsPlayer.prototype._createDemuxer = function () {
    var self = this;
    this.demuxer = new global.TsAvDemuxer({
      onAccessUnit: function (unit) { self._decodeAccessUnit(unit); },
      onAudioFrame: function (frame) { self._decodeAudioFrame(frame); },
      onInfo: function (info) {
        if (info.type === "video" && info.codec !== "H.264/AVC") {
          self.log("PMT: " + info.codec + " non supportato da questo progetto");
        } else if (info.type === "video") {
          self.log("PMT: video H.264 trovato sul PID " + info.pid);
        } else if (info.type === "audio") {
          if (info.codec === "AAC/ADTS") self.log("PMT: audio AAC/ADTS trovato sul PID " + info.pid);
          else self.log("PMT: " + info.codec + " non supportato; serve AAC/ADTS");
        }
      },
      onWarning: function (message) { self.log("TS: " + message); }
    });
  };

  HlsWebCodecsPlayer.prototype._decoderConfigCandidates = function (codec, sps, pps) {
    var candidates = [
      {
        mode: "annexb",
        config: {
          codec: codec,
          hardwareAcceleration: "prefer-hardware",
          optimizeForLatency: true,
          avc: { format: "annexb" }
        }
      },
      {
        mode: "annexb",
        config: {
          codec: codec,
          optimizeForLatency: true,
          avc: { format: "annexb" }
        }
      }
    ];

    var avcC = global.H264Tools.makeAvcC(sps, pps);
    if (avcC) {
      candidates.push({
        mode: "avcc",
        config: {
          codec: codec,
          description: avcC,
          hardwareAcceleration: "prefer-hardware",
          optimizeForLatency: true
        }
      });
      candidates.push({
        mode: "avcc",
        config: {
          codec: codec,
          description: avcC,
          optimizeForLatency: true
        }
      });
    }
    return candidates;
  };

  HlsWebCodecsPlayer.prototype._ensureDecoder = async function (expectedGeneration) {
    if (this.decoder || !this.sps || expectedGeneration !== this.pipelineGeneration) return;
    var self = this;
    var codec = global.H264Tools.codecFromSps(this.sps);
    var candidates = this._decoderConfigCandidates(codec, this.sps, this.pps);
    var selected = null;

    for (var i = 0; i < candidates.length; i += 1) {
      try {
        if (typeof VideoDecoder.isConfigSupported === "function") {
          var support = await VideoDecoder.isConfigSupported(candidates[i].config);
          if (expectedGeneration !== this.pipelineGeneration) return;
          if (!support.supported) continue;
          selected = { mode: candidates[i].mode, config: support.config || candidates[i].config };
        } else {
          selected = candidates[i];
        }
        break;
      } catch (error) {
        this.log("Config WebCodecs video rifiutata: " + error.message);
      }
    }

    if (expectedGeneration !== this.pipelineGeneration) return;
    if (!selected) throw new Error("Il decoder H.264 WebCodecs del TV non accetta Annex-B né AVCC");

    var decoder = new VideoDecoder({
      output: function (frame) {
        if (!self.running || expectedGeneration !== self.pipelineGeneration || !self.renderer) {
          frame.close();
          return;
        }
        self.renderer.enqueue(frame);
      },
      error: function (error) {
        if (expectedGeneration !== self.pipelineGeneration) return;
        self.log("VideoDecoder: " + error.message);
        self.onStatus("errore decoder");
      }
    });
    decoder.configure(selected.config);
    if (expectedGeneration !== this.pipelineGeneration) {
      try { decoder.close(); } catch (_) {}
      return;
    }

    this.decoder = decoder;
    this.decoderMode = selected.mode;
    this.codec = codec;
    this.waitingForKey = true;
    this.onStats({ codec: codec + " · " + selected.mode.toUpperCase() });
    this.log("Decoder video nativo configurato: " + codec + " / " + selected.mode.toUpperCase());
  };

  HlsWebCodecsPlayer.prototype._ensureAudioDecoder = async function (frame, expectedGeneration) {
    if (this.audioDecoder || expectedGeneration !== this.pipelineGeneration) return;
    if (!this.audioAvailable) {
      this.onAudioState({ state: "non supportato" });
      return;
    }

    var self = this;
    var codecCandidates = [frame.codec, "mp4a.40.2"];
    var selected = null;
    for (var i = 0; i < codecCandidates.length; i += 1) {
      var config = {
        codec: codecCandidates[i],
        sampleRate: frame.sampleRate,
        numberOfChannels: frame.numberOfChannels
      };
      try {
        if (typeof AudioDecoder.isConfigSupported === "function") {
          var support = await AudioDecoder.isConfigSupported(config);
          if (expectedGeneration !== this.pipelineGeneration) return;
          if (!support.supported) continue;
          selected = support.config || config;
        } else {
          selected = config;
        }
        break;
      } catch (error) {
        this.log("Config WebCodecs audio rifiutata: " + error.message);
      }
    }

    if (!selected) {
      this.audioAvailable = false;
      this.onAudioState({ state: "codec non supportato" });
      this.log("Il decoder audio WebCodecs non accetta AAC/ADTS");
      return;
    }

    var decoder = new AudioDecoder({
      output: function (audioData) {
        if (!self.running || expectedGeneration !== self.pipelineGeneration || !self.audioRenderer) {
          audioData.close();
          return;
        }
        self.audioRenderer.enqueue(audioData);
      },
      error: function (error) {
        if (expectedGeneration !== self.pipelineGeneration) return;
        self.log("AudioDecoder: " + error.message);
        self.onAudioState({ state: "errore decoder" });
      }
    });
    decoder.configure(selected);
    if (expectedGeneration !== this.pipelineGeneration) {
      try { decoder.close(); } catch (_) {}
      return;
    }

    this.audioDecoder = decoder;
    this.audioCodec = selected.codec;
    this.onStats({
      audioCodec: selected.codec,
      audioSampleRate: frame.sampleRate,
      audioChannels: frame.numberOfChannels
    });
    this.onAudioState({ state: "decoder pronto" });
    this.log("Decoder audio nativo configurato: " + selected.codec + " · " +
      frame.sampleRate + " Hz · " + frame.numberOfChannels + " canali");
  };

  HlsWebCodecsPlayer.prototype._decodeAccessUnit = function (unit) {
    var self = this;
    var pipelineGeneration = this.pipelineGeneration;
    if (!this.running) return;
    if (unit.sps) this.sps = unit.sps;
    if (unit.pps) this.pps = unit.pps;

    this.decodeChain = this.decodeChain.then(async function () {
      if (!self.running || pipelineGeneration !== self.pipelineGeneration) return;
      await self._ensureDecoder(pipelineGeneration);
      if (!self.running || pipelineGeneration !== self.pipelineGeneration || !self.decoder) return;
      if (self.waitingForKey && !unit.key) return;
      if (unit.key && self.waitingForKey) {
        self.waitingForKey = false;
        self.onStatus("live");
      }

      while (self.running && pipelineGeneration === self.pipelineGeneration &&
        (self.decoder.decodeQueueSize > 6 || (self.renderer && self.renderer.isSaturated()))) {
        await sleep(6);
      }
      if (!self.running || pipelineGeneration !== self.pipelineGeneration ||
        !self.decoder || self.decoder.state !== "configured") return;

      var pts90k = self._unwrapPts(unit.pts, "video");
      var timestampUs = Math.max(0, Math.round((pts90k / 90000) * 1000000));
      var chunkData = self.decoderMode === "avcc" ? global.H264Tools.annexBToAvcc(unit.data) : unit.data;
      if (!chunkData.length) return;

      self.decoder.decode(new EncodedVideoChunk({
        type: unit.key ? "key" : "delta",
        timestamp: timestampUs,
        data: chunkData
      }));
    }).catch(function (error) {
      if (pipelineGeneration !== self.pipelineGeneration || !self.running) return;
      self.log("Decode access unit video: " + error.message);
      self.onStatus("errore");
    });
  };

  HlsWebCodecsPlayer.prototype._decodeAudioFrame = function (frame) {
    var self = this;
    var pipelineGeneration = this.pipelineGeneration;
    if (!this.running || !this.audioAvailable) return;

    this.audioDecodeChain = this.audioDecodeChain.then(async function () {
      if (!self.running || pipelineGeneration !== self.pipelineGeneration) return;
      await self._ensureAudioDecoder(frame, pipelineGeneration);
      if (!self.running || pipelineGeneration !== self.pipelineGeneration || !self.audioDecoder) return;

      while (self.running && pipelineGeneration === self.pipelineGeneration &&
        (self.audioDecoder.decodeQueueSize > 10 || (self.audioRenderer && self.audioRenderer.isSaturated()))) {
        await sleep(5);
      }
      if (!self.running || pipelineGeneration !== self.pipelineGeneration ||
        !self.audioDecoder || self.audioDecoder.state !== "configured") return;

      var pts90k = self._unwrapPts(frame.pts, "audio");
      var timestampUs = Math.max(0, Math.round((pts90k / 90000) * 1000000));
      var durationUs = Math.round((frame.samplesPerFrame / frame.sampleRate) * 1000000);
      self.audioDecoder.decode(new EncodedAudioChunk({
        type: "key",
        timestamp: timestampUs,
        duration: durationUs,
        data: frame.data
      }));
    }).catch(function (error) {
      if (pipelineGeneration !== self.pipelineGeneration || !self.running) return;
      self.log("Decode frame audio: " + error.message);
      self.onAudioState({ state: "errore" });
    });
  };

  HlsWebCodecsPlayer.prototype._loadEffectivePlaylist = async function () {
    var url = this.url;
    var text = await this._fetchText(url);
    var parsed = parsePlaylist(text, url);
    if (parsed.variants.length) {
      parsed.variants.sort(function (a, b) { return b.bandwidth - a.bandwidth; });
      var chosen = parsed.variants[0];
      this.log("Master playlist: scelta variante " + (chosen.bandwidth || "?") + " bit/s");
      url = chosen.url;
      text = await this._fetchText(url);
      parsed = parsePlaylist(text, url);
    }
    return { url: url, parsed: parsed };
  };

  HlsWebCodecsPlayer.prototype._resetPipeline = async function (reason) {
    this.log("Reset pipeline: " + reason);
    if (this.decoder) {
      try { this.decoder.close(); } catch (_) {}
      this.decoder = null;
    }
    if (this.audioDecoder) {
      try { this.audioDecoder.close(); } catch (_) {}
      this.audioDecoder = null;
    }
    if (this.renderer) this.renderer.resetClock(true);
    if (this.audioRenderer) this.audioRenderer.reset();
    this.decoderMode = null;
    this.codec = null;
    this.audioCodec = null;
    this.sps = null;
    this.pps = null;
    this.waitingForKey = true;
    this.lastVideoPts = null;
    this.videoPtsEpoch = 0;
    this.lastAudioPts = null;
    this.audioPtsEpoch = 0;
    this.decodeChain = Promise.resolve();
    this.audioDecodeChain = Promise.resolve();
    this.pipelineGeneration += 1;
    this._createDemuxer();
  };

  HlsWebCodecsPlayer.prototype.resumeAudio = async function () {
    if (!this.audioRenderer) return false;
    try {
      var resumed = await this.audioRenderer.resume();
      if (resumed) this.log("Uscita audio attivata");
      return resumed;
    } catch (error) {
      this.log("Attivazione audio: " + error.message);
      this.onAudioState({ state: "bloccato" });
      return false;
    }
  };

  HlsWebCodecsPlayer.prototype.setAudioMuted = function (muted) {
    if (this.audioRenderer) this.audioRenderer.setMuted(muted);
  };

  HlsWebCodecsPlayer.prototype.start = async function () {
    if (this.running) return;
    if (!global.isSecureContext) {
      this.log("Avviso: origine non sicura. Su molti browser WebCodecs è esposto solo via HTTPS o localhost.");
    }
    if (!("VideoDecoder" in global) || !("EncodedVideoChunk" in global)) {
      throw new Error("WebCodecs VideoDecoder non è disponibile. Usa HTTPS/localhost e verifica il supporto del TV.");
    }

    this.running = true;
    this.generation += 1;
    this.pipelineGeneration += 1;
    var generation = this.generation;
    this.frames = 0;
    this.segments = 0;
    this.lastSequence = null;
    this.activeTransport = null;
    this.transportLogged = null;
    this.keyCache.clear();

    var self = this;
    this.audioRenderer = new AudioRenderer({
      log: this.log,
      onState: function (state) { self.onAudioState(state); },
      onStats: function (stats) {
        self.onStats({ audioBufferedMs: stats.bufferedMs, audioDropped: stats.dropped });
      }
    });
    try {
      var audioStarted = await this.audioRenderer.start();
      if (!audioStarted) this.log("Audio bloccato dall'autoplay: premi OK oppure il pulsante Attiva audio");
    } catch (error) {
      this.audioAvailable = false;
      this.log("Uscita audio non disponibile: " + error.message);
      this.onAudioState({ state: "non supportato" });
    }

    this.renderer = new CanvasRenderer(this.canvas, function (info) {
      self.frames += 1;
      self.onStats({
        frames: self.frames,
        width: info.width,
        height: info.height,
        fps: info.fps,
        bufferedMs: info.bufferedMs,
        dropped: info.dropped,
        queuedFrames: info.queuedFrames
      });
    }, function () {
      return self.audioRenderer ? self.audioRenderer.currentMediaTimeUs() : null;
    });

    this._createDemuxer();
    this.onStatus("connessione");
    this.log("WebCodecs video" + (this.audioAvailable ? " e audio" : "") + " disponibili. Apertura playlist live…");

    try {
      while (this.running && generation === this.generation) {
        var effective = await this._loadEffectivePlaylist();
        var parsed = effective.parsed;
        if (!parsed.segments.length) throw new Error("Playlist senza segmenti");

        var newSegments;
        if (this.lastSequence === null) {
          newSegments = parsed.segments.slice(Math.max(0, parsed.segments.length - 1));
          this.log("Aggancio al live edge: ultimo segmento disponibile");
        } else {
          newSegments = parsed.segments.filter(function (segment) {
            return segment.sequence > self.lastSequence;
          });
        }

        if (newSegments.length > 3) {
          var skipped = newSegments.length - 2;
          newSegments = newSegments.slice(-2);
          await this._resetPipeline("recupero live edge, saltati " + skipped + " segmenti arretrati");
        }

        for (var i = 0; i < newSegments.length && this.running; i += 1) {
          var segment = newSegments[i];
          if (segment.discontinuity) await this._resetPipeline("EXT-X-DISCONTINUITY");
          var encrypted = await this._fetchBytes(segment.url, "Segmento");
          var clear = await this._decryptSegment(encrypted, segment.key, segment.sequence);
          this.demuxer.pushSegment(clear);
          this.lastSequence = segment.sequence;
          this.segments += 1;
          this.onStats({ segments: this.segments });
          this.onStatus(this.waitingForKey ? "attesa keyframe" : "live");
        }

        if (parsed.endList && !newSegments.length) break;
        var waitMs = Math.max(450, Math.min(2500, parsed.targetDuration * 450));
        await sleep(waitMs);
      }
    } catch (error) {
      if (this.running && generation === this.generation) {
        this.log("ERRORE: " + error.message);
        this.onStatus("errore");
        throw error;
      }
    }
  };

  HlsWebCodecsPlayer.prototype.stop = async function () {
    if (!this.running && !this.decoder && !this.audioDecoder) return;
    this.running = false;
    this.generation += 1;
    this.pipelineGeneration += 1;
    if (this.demuxer) this.demuxer.flush();
    if (this.decoder) {
      try {
        if (this.decoder.state === "configured") await this.decoder.flush();
      } catch (_) {}
      try { this.decoder.close(); } catch (_) {}
      this.decoder = null;
    }
    if (this.audioDecoder) {
      try {
        if (this.audioDecoder.state === "configured") await this.audioDecoder.flush();
      } catch (_) {}
      try { this.audioDecoder.close(); } catch (_) {}
      this.audioDecoder = null;
    }
    if (this.renderer) this.renderer.stop();
    if (this.audioRenderer) await this.audioRenderer.stop();
    this.onStatus("fermo");
  };

  HlsWebCodecsPlayer.prototype.restart = async function () {
    await this.stop();
    await sleep(80);
    return this.start();
  };

  global.HlsWebCodecsPlayer = HlsWebCodecsPlayer;
  global.HlsPlaylistParser = { parse: parsePlaylist };
}(window));
