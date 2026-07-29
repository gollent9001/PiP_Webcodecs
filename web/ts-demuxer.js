(function (global) {
  "use strict";

  function concatUint8Arrays(parts) {
    var total = 0;
    for (var i = 0; i < parts.length; i += 1) total += parts[i].length;
    var output = new Uint8Array(total);
    var offset = 0;
    for (var j = 0; j < parts.length; j += 1) {
      output.set(parts[j], offset);
      offset += parts[j].length;
    }
    return output;
  }

  function parsePts(bytes, offset) {
    if (offset + 5 > bytes.length) return null;
    return ((bytes[offset] & 0x0e) * 536870912) +
      (bytes[offset + 1] * 4194304) +
      ((bytes[offset + 2] & 0xfe) * 16384) +
      (bytes[offset + 3] * 128) +
      ((bytes[offset + 4] & 0xfe) / 2);
  }

  function findStartCode(data, from) {
    for (var i = from; i + 3 < data.length; i += 1) {
      if (data[i] === 0 && data[i + 1] === 0) {
        if (data[i + 2] === 1) return { index: i, length: 3 };
        if (data[i + 2] === 0 && data[i + 3] === 1) return { index: i, length: 4 };
      }
    }
    return null;
  }

  function splitAnnexB(data) {
    var units = [];
    var start = findStartCode(data, 0);
    while (start) {
      var next = findStartCode(data, start.index + start.length);
      var end = next ? next.index : data.length;
      if (end > start.index + start.length) {
        units.push(data.subarray(start.index + start.length, end));
      }
      start = next;
    }
    return units;
  }

  function annexBToAvcc(data) {
    var units = splitAnnexB(data);
    var total = 0;
    for (var i = 0; i < units.length; i += 1) total += 4 + units[i].length;
    var output = new Uint8Array(total);
    var offset = 0;
    for (var j = 0; j < units.length; j += 1) {
      var length = units[j].length;
      output[offset] = (length >>> 24) & 0xff;
      output[offset + 1] = (length >>> 16) & 0xff;
      output[offset + 2] = (length >>> 8) & 0xff;
      output[offset + 3] = length & 0xff;
      output.set(units[j], offset + 4);
      offset += 4 + length;
    }
    return output;
  }

  function nalType(nal) {
    return nal.length ? nal[0] & 0x1f : -1;
  }

  function inspectAccessUnit(data) {
    var units = splitAnnexB(data);
    var sps = null;
    var pps = null;
    var key = false;
    var hasVcl = false;
    for (var i = 0; i < units.length; i += 1) {
      var type = nalType(units[i]);
      if (type === 7) sps = new Uint8Array(units[i]);
      if (type === 8) pps = new Uint8Array(units[i]);
      if (type === 5) key = true;
      if (type === 1 || type === 5) hasVcl = true;
    }
    return { units: units, sps: sps, pps: pps, key: key, hasVcl: hasVcl };
  }

  function codecFromSps(sps) {
    if (!sps || sps.length < 4) return "avc1.42E01E";
    function hex(value) { return value.toString(16).padStart(2, "0").toUpperCase(); }
    return "avc1." + hex(sps[1]) + hex(sps[2]) + hex(sps[3]);
  }

  function makeAvcC(sps, pps) {
    if (!sps || sps.length < 4 || !pps || !pps.length) return null;
    var size = 11 + sps.length + pps.length;
    var output = new Uint8Array(size);
    var offset = 0;
    output[offset++] = 1;
    output[offset++] = sps[1];
    output[offset++] = sps[2];
    output[offset++] = sps[3];
    output[offset++] = 0xff;
    output[offset++] = 0xe1;
    output[offset++] = (sps.length >>> 8) & 0xff;
    output[offset++] = sps.length & 0xff;
    output.set(sps, offset);
    offset += sps.length;
    output[offset++] = 1;
    output[offset++] = (pps.length >>> 8) & 0xff;
    output[offset++] = pps.length & 0xff;
    output.set(pps, offset);
    return output;
  }

  var ADTS_SAMPLE_RATES = [
    96000, 88200, 64000, 48000, 44100, 32000, 24000,
    22050, 16000, 12000, 11025, 8000, 7350
  ];

  function parseAdtsHeader(data, offset) {
    offset = offset || 0;
    if (offset + 7 > data.length) return null;
    if (data[offset] !== 0xff || (data[offset + 1] & 0xf6) !== 0xf0) return null;

    var protectionAbsent = data[offset + 1] & 0x01;
    var profile = (data[offset + 2] >> 6) & 0x03;
    var sampleRateIndex = (data[offset + 2] >> 2) & 0x0f;
    var sampleRate = ADTS_SAMPLE_RATES[sampleRateIndex] || 0;
    var channelConfig = ((data[offset + 2] & 0x01) << 2) | ((data[offset + 3] >> 6) & 0x03);
    var frameLength = ((data[offset + 3] & 0x03) << 11) |
      (data[offset + 4] << 3) |
      ((data[offset + 5] >> 5) & 0x07);
    var rawBlocks = data[offset + 6] & 0x03;
    var headerLength = protectionAbsent ? 7 : 9;

    if (!sampleRate || !channelConfig || frameLength < headerLength) return null;

    var objectType = profile + 1;
    return {
      objectType: objectType,
      codec: "mp4a.40." + objectType,
      sampleRate: sampleRate,
      numberOfChannels: channelConfig,
      frameLength: frameLength,
      headerLength: headerLength,
      samplesPerFrame: 1024 * (rawBlocks + 1)
    };
  }

  function TsAvDemuxer(options) {
    options = options || {};
    this.onAccessUnit = options.onAccessUnit || function () {};
    this.onAudioFrame = options.onAudioFrame || function () {};
    this.onInfo = options.onInfo || function () {};
    this.onWarning = options.onWarning || function () {};
    this.pmtPid = null;
    this.videoPid = null;
    this.videoStreamType = null;
    this.audioPid = null;
    this.audioStreamType = null;
    this.videoPesParts = [];
    this.audioPesParts = [];
    this.audioRemainder = new Uint8Array(0);
    this.audioRemainderPts = null;
    this.lastContinuity = new Map();
  }

  TsAvDemuxer.prototype.reset = function () {
    this.pmtPid = null;
    this.videoPid = null;
    this.videoStreamType = null;
    this.audioPid = null;
    this.audioStreamType = null;
    this.videoPesParts = [];
    this.audioPesParts = [];
    this.audioRemainder = new Uint8Array(0);
    this.audioRemainderPts = null;
    this.lastContinuity.clear();
  };

  TsAvDemuxer.prototype.pushSegment = function (input) {
    var data = input instanceof Uint8Array ? input : new Uint8Array(input);
    var offset = 0;

    while (offset + 188 <= data.length) {
      if (data[offset] !== 0x47) {
        var recovered = -1;
        for (var scan = offset + 1; scan < Math.min(offset + 188, data.length); scan += 1) {
          if (data[scan] === 0x47 && scan + 188 < data.length && data[scan + 188] === 0x47) {
            recovered = scan;
            break;
          }
        }
        if (recovered < 0) {
          this.onWarning("Sincronismo MPEG-TS perso");
          break;
        }
        offset = recovered;
      }

      this._parsePacket(data.subarray(offset, offset + 188));
      offset += 188;
    }

    this.flush();
  };

  TsAvDemuxer.prototype._parsePacket = function (packet) {
    var transportError = (packet[1] & 0x80) !== 0;
    var payloadStart = (packet[1] & 0x40) !== 0;
    var pid = ((packet[1] & 0x1f) << 8) | packet[2];
    var adaptationControl = (packet[3] >> 4) & 0x03;
    var continuity = packet[3] & 0x0f;

    if (transportError || adaptationControl === 0) return;

    var hasPayload = adaptationControl === 1 || adaptationControl === 3;
    if (hasPayload) {
      var previous = this.lastContinuity.get(pid);
      if (previous !== undefined && ((previous + 1) & 0x0f) !== continuity && !payloadStart) {
        this.onWarning("Discontinuità nei pacchetti TS, PID " + pid);
      }
      this.lastContinuity.set(pid, continuity);
    }

    var cursor = 4;
    if (adaptationControl === 2 || adaptationControl === 3) {
      var adaptationLength = packet[cursor];
      cursor += 1 + adaptationLength;
    }
    if (!hasPayload || cursor >= 188) return;

    var payload = packet.subarray(cursor);
    if (pid === 0) {
      this._parsePat(payload, payloadStart);
    } else if (this.pmtPid !== null && pid === this.pmtPid) {
      this._parsePmt(payload, payloadStart);
    } else if (this.videoPid !== null && pid === this.videoPid) {
      if (payloadStart) {
        this._flushVideo();
        this.videoPesParts = [new Uint8Array(payload)];
      } else if (this.videoPesParts.length) {
        this.videoPesParts.push(new Uint8Array(payload));
      }
    } else if (this.audioPid !== null && pid === this.audioPid) {
      if (payloadStart) {
        this._flushAudio();
        this.audioPesParts = [new Uint8Array(payload)];
      } else if (this.audioPesParts.length) {
        this.audioPesParts.push(new Uint8Array(payload));
      }
    }
  };

  TsAvDemuxer.prototype._sectionStart = function (payload, payloadStart) {
    if (!payloadStart || !payload.length) return -1;
    var pointer = payload[0];
    var start = 1 + pointer;
    return start < payload.length ? start : -1;
  };

  TsAvDemuxer.prototype._parsePat = function (payload, payloadStart) {
    var start = this._sectionStart(payload, payloadStart);
    if (start < 0 || payload[start] !== 0x00 || start + 8 > payload.length) return;
    var sectionLength = ((payload[start + 1] & 0x0f) << 8) | payload[start + 2];
    var end = Math.min(start + 3 + sectionLength - 4, payload.length);
    for (var cursor = start + 8; cursor + 4 <= end; cursor += 4) {
      var programNumber = (payload[cursor] << 8) | payload[cursor + 1];
      if (programNumber !== 0) {
        var newPmtPid = ((payload[cursor + 2] & 0x1f) << 8) | payload[cursor + 3];
        if (this.pmtPid !== newPmtPid) {
          this.pmtPid = newPmtPid;
          this.onInfo({ type: "pmt", pid: newPmtPid });
        }
        return;
      }
    }
  };

  TsAvDemuxer.prototype._parsePmt = function (payload, payloadStart) {
    var start = this._sectionStart(payload, payloadStart);
    if (start < 0 || payload[start] !== 0x02 || start + 12 > payload.length) return;
    var sectionLength = ((payload[start + 1] & 0x0f) << 8) | payload[start + 2];
    var programInfoLength = ((payload[start + 10] & 0x0f) << 8) | payload[start + 11];
    var cursor = start + 12 + programInfoLength;
    var end = Math.min(start + 3 + sectionLength - 4, payload.length);

    while (cursor + 5 <= end) {
      var streamType = payload[cursor];
      var elementaryPid = ((payload[cursor + 1] & 0x1f) << 8) | payload[cursor + 2];
      var esInfoLength = ((payload[cursor + 3] & 0x0f) << 8) | payload[cursor + 4];

      if ((streamType === 0x1b || streamType === 0x24) && this.videoPid === null) {
        this.videoPid = elementaryPid;
        this.videoStreamType = streamType;
        this.onInfo({
          type: "video",
          pid: elementaryPid,
          codec: streamType === 0x1b ? "H.264/AVC" : "H.265/HEVC"
        });
      } else if ((streamType === 0x0f || streamType === 0x11) && this.audioPid === null) {
        this.audioPid = elementaryPid;
        this.audioStreamType = streamType;
        this.onInfo({
          type: "audio",
          pid: elementaryPid,
          codec: streamType === 0x0f ? "AAC/ADTS" : "AAC/LATM"
        });
      }

      cursor += 5 + esInfoLength;
    }
  };

  TsAvDemuxer.prototype._parsePes = function (parts) {
    if (!parts.length) return null;
    var pes = concatUint8Arrays(parts);
    if (pes.length < 9 || pes[0] !== 0 || pes[1] !== 0 || pes[2] !== 1) return null;
    var ptsFlags = (pes[7] >> 6) & 0x03;
    var headerLength = pes[8];
    var payloadOffset = 9 + headerLength;
    if (payloadOffset >= pes.length) return null;
    return {
      pts: (ptsFlags === 2 || ptsFlags === 3) ? parsePts(pes, 9) : null,
      dts: ptsFlags === 3 ? parsePts(pes, 14) : ((ptsFlags === 2) ? parsePts(pes, 9) : null),
      elementary: pes.subarray(payloadOffset)
    };
  };

  TsAvDemuxer.prototype._flushVideo = function () {
    if (!this.videoPesParts.length) return;
    var parsed = this._parsePes(this.videoPesParts);
    this.videoPesParts = [];
    if (!parsed) return;

    var firstStart = findStartCode(parsed.elementary, 0);
    if (!firstStart) return;
    var annexB = new Uint8Array(parsed.elementary.subarray(firstStart.index));
    var inspection = inspectAccessUnit(annexB);
    if (!inspection.hasVcl) return;

    this.onAccessUnit({
      data: annexB,
      pts: parsed.pts,
      dts: parsed.dts,
      key: inspection.key,
      sps: inspection.sps,
      pps: inspection.pps
    });
  };

  TsAvDemuxer.prototype._flushAudio = function () {
    if (!this.audioPesParts.length) return;
    var parsed = this._parsePes(this.audioPesParts);
    this.audioPesParts = [];
    if (!parsed) return;

    if (this.audioStreamType !== 0x0f) {
      this.onWarning("AAC LATM rilevato: questa versione supporta AAC in ADTS");
      return;
    }

    var data = this.audioRemainder.length
      ? concatUint8Arrays([this.audioRemainder, parsed.elementary])
      : new Uint8Array(parsed.elementary);
    var pts = this.audioRemainder.length && this.audioRemainderPts !== null
      ? this.audioRemainderPts
      : parsed.pts;
    var offset = 0;
    var nextPts = pts;

    while (offset + 7 <= data.length) {
      var header = parseAdtsHeader(data, offset);
      if (!header) {
        offset += 1;
        continue;
      }
      if (offset + header.frameLength > data.length) break;

      var frame = new Uint8Array(data.subarray(offset, offset + header.frameLength));
      this.onAudioFrame({
        data: frame,
        pts: nextPts,
        codec: header.codec,
        sampleRate: header.sampleRate,
        numberOfChannels: header.numberOfChannels,
        samplesPerFrame: header.samplesPerFrame
      });

      if (nextPts !== null && nextPts !== undefined) {
        nextPts += (header.samplesPerFrame * 90000) / header.sampleRate;
      }
      offset += header.frameLength;
    }

    this.audioRemainder = offset < data.length
      ? new Uint8Array(data.subarray(offset))
      : new Uint8Array(0);
    this.audioRemainderPts = this.audioRemainder.length ? nextPts : null;

    if (this.audioRemainder.length > 32768) {
      this.onWarning("Resto audio ADTS anomalo, scartato");
      this.audioRemainder = new Uint8Array(0);
      this.audioRemainderPts = null;
    }
  };

  TsAvDemuxer.prototype.flush = function () {
    this._flushVideo();
    this._flushAudio();
  };

  global.H264Tools = {
    splitAnnexB: splitAnnexB,
    annexBToAvcc: annexBToAvcc,
    inspectAccessUnit: inspectAccessUnit,
    codecFromSps: codecFromSps,
    makeAvcC: makeAvcC
  };
  global.AdtsTools = {
    parseHeader: parseAdtsHeader,
    sampleRates: ADTS_SAMPLE_RATES.slice()
  };
  global.TsAvDemuxer = TsAvDemuxer;
  global.TsH264Demuxer = TsAvDemuxer;
}(typeof window !== "undefined" ? window : globalThis));
