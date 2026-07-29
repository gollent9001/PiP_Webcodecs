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
const tools = context.globalThis.H264Tools;

assert.ok(tools, "H264Tools non esportato");
const annexB = new Uint8Array([
  0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x1e, 0xaa,
  0, 0, 1, 0x68, 0xce, 0x06, 0xe2,
  0, 0, 1, 0x65, 0x88, 0x84
]);
const inspection = tools.inspectAccessUnit(annexB);
assert.equal(inspection.key, true);
assert.equal(inspection.hasVcl, true);
assert.equal(inspection.sps[0] & 0x1f, 7);
assert.equal(inspection.pps[0] & 0x1f, 8);
assert.equal(tools.codecFromSps(inspection.sps), "avc1.42E01E");
const avcc = tools.annexBToAvcc(annexB);
assert.ok(avcc.length > annexB.length - 12);
const description = tools.makeAvcC(inspection.sps, inspection.pps);
assert.equal(description[0], 1);
console.log("Test utility H.264 superati");
