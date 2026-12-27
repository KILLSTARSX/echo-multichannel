import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Regression coverage for the on-demand WAV responder. A previous refactor mixed chunk indexes that
// started at -1 (inside the header) with an array that started at 0, so HTTP returned valid lengths
// but zero PCM. FFmpeg then rejected the stream with "Invalid data found when processing input".
const source = readFileSync(new URL("../index.js", import.meta.url), "utf8");
const start = source.indexOf("function copyRenderedChunks");
const end = source.indexOf("async function readStreamBytes", start);
assert.ok(start >= 0 && end > start, "copyRenderedChunks must be defined before readStreamBytes");
const copyRenderedChunks = new Function(`${source.slice(start, end)}\nreturn copyRenderedChunks;`)();

const HEADER = 68;
const CHUNK_BYTES = 12;
const ranges = (from, count) => Uint8Array.from({ length: count }, (_, i) => from + i);
const chunks = [ranges(101, CHUNK_BYTES), ranges(201, CHUNK_BYTES), ranges(151, CHUNK_BYTES)];
const data = new Uint8Array(chunks.length * CHUNK_BYTES);
chunks.forEach((chunk, i) => data.set(chunk, i * CHUNK_BYTES));

test("response starting with the RIFF header maps rendered chunk 0 to byte 68, never all-zero data", () => {
  const total = HEADER + data.length;
  const header = Uint8Array.from({ length: HEADER }, (_, i) => 0x40 + (i % 16));
  const out = new Uint8Array(total);
  out.set(header);
  const end = total - 1;
  const firstChunk = Math.floor(Math.max(0, 0 - HEADER) / CHUNK_BYTES);
  copyRenderedChunks(out, chunks, firstChunk, 0, end, HEADER, CHUNK_BYTES);
  assert.deepEqual(out.subarray(0, HEADER), header);
  assert.deepEqual(out.subarray(HEADER), data);
  assert.ok(out.subarray(HEADER).some((byte) => byte !== 0));
});

test("range crossing the header/first-chunk boundary copies only the requested bytes", () => {
  const startByte = 70;
  const endByte = 85;
  const out = new Uint8Array(endByte - startByte + 1);
  const firstChunk = Math.floor(Math.max(0, startByte - HEADER) / CHUNK_BYTES);
  copyRenderedChunks(out, chunks.slice(0, 2), firstChunk, startByte, endByte, HEADER, CHUNK_BYTES);
  assert.deepEqual(out, data.subarray(startByte - HEADER, endByte - HEADER + 1));
});

test("seek into the middle of a later chunk maps array index 0 to that chunk's file offset", () => {
  const firstChunk = 1;
  const startByte = HEADER + firstChunk * CHUNK_BYTES + 3;
  const endByte = HEADER + 2 * CHUNK_BYTES + 4;
  const out = new Uint8Array(endByte - startByte + 1);
  copyRenderedChunks(out, chunks.slice(1), firstChunk, startByte, endByte, HEADER, CHUNK_BYTES);
  assert.deepEqual(out, data.subarray(startByte - HEADER, endByte - HEADER + 1));
});
