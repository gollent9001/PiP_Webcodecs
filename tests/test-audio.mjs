import fs from "node:fs";
import vm from "node:vm";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const source = fs.readFileSync(path.join(root, "web", "ts-demuxer.js"), "utf8");
const context = { globalThis: {}, console };
context.globalThis.globalThis = context.globalThis;
vm.runInNewContext(source, context);

const tools = context.globalThis.AdtsTools;
assert.ok(tools, "AdtsTools non esportato");

const frameLength = 11;
const frame = new Uint8Array([
  0xff,
  0xf1,
  0x4c,
  0x80 | ((frameLength >>> 11) & 0x03),
  (frameLength >>> 3) & 0xff,
  ((frameLength & 0x07) << 5) | 0x1f,
  0xfc,
  1, 2, 3, 4
]);

const header = tools.parseHeader(frame, 0);
assert.ok(header, "Header ADTS non riconosciuto");
assert.equal(header.codec, "mp4a.40.2");
assert.equal(header.sampleRate, 48000);
assert.equal(header.numberOfChannels, 2);
assert.equal(header.frameLength, frameLength);
assert.equal(header.samplesPerFrame, 1024);
console.log("Test utility AAC/ADTS superati");
