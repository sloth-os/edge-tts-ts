import { test } from "node:test";
import assert from "node:assert/strict";
import {
  supportedFormats,
  isSupported,
  rawSamplerate,
  defaultExtension,
  ticksToMs,
  pcmDurationMs,
  writeRiff,
  toPcm16,
  resample,
  encodeMp3,
  decodeToPcm,
  transcode,
  TICKS_PER_SECOND,
} from "../dist/server/audio.js";

test("supported formats list", () => {
  const formats = supportedFormats();
  assert.ok(formats.includes("riff-24khz-16bit-mono-pcm"));
  assert.ok(formats.includes("raw-16khz-16bit-mono-pcm"));
  assert.ok(formats.includes("audio-24khz-48kbitrate-mono-mp3"));
});

test("isSupported", () => {
  assert.equal(isSupported("riff-24khz-16bit-mono-pcm"), true);
  assert.equal(isSupported("raw-16khz-16bit-mono-pcm"), true);
  assert.equal(isSupported("audio-24khz-48kbitrate-mono-mp3"), true);
  assert.equal(isSupported("webm-24khz-16bit-mono-opus"), true);
  assert.equal(isSupported("bogus-format"), false);
});

test("raw samplerate", () => {
  assert.equal(rawSamplerate("raw-16khz-16bit-mono-pcm"), 16000);
  assert.equal(rawSamplerate("riff-44khz-16bit-mono-pcm"), 44100);
  assert.equal(rawSamplerate("unknown"), 24000);
});

test("default extension", () => {
  assert.equal(defaultExtension("riff-24khz-16bit-mono-pcm"), ".wav");
  assert.equal(defaultExtension("raw-16khz-16bit-mono-pcm"), ".pcm");
  assert.equal(defaultExtension("audio-24khz-48kbitrate-mono-mp3"), ".mp3");
});

test("ticks to ms", () => {
  assert.equal(ticksToMs(TICKS_PER_SECOND), 1000);
  assert.equal(ticksToMs(0), 0);
});

test("pcm duration", () => {
  assert.equal(pcmDurationMs(24000, 24000), 1000);
});

test("writeRiff produces a valid WAV header", () => {
  const pcm = new Int16Array(2400);
  const wav = writeRiff(pcm, 24000);
  assert.equal(wav.subarray(0, 4).toString(), "RIFF");
  assert.equal(wav.subarray(8, 12).toString(), "WAVE");
  assert.equal(wav.readUInt32LE(24), 24000); // sample rate
  assert.equal(wav.readUInt16LE(34), 16); // bits per sample
  assert.equal(wav.length, 44 + 2400 * 2);
});

test("toPcm16 clips", () => {
  const pcm = toPcm16(new Float32Array([0.5, -0.5, 2.0, -2.0]));
  assert.equal(pcm[0], Math.round(0.5 * 32767));
  assert.equal(pcm[1], Math.round(-0.5 * 32767));
  assert.equal(pcm[2], 32767);
  assert.equal(pcm[3], -32767);
});

test("resample doubles rate", () => {
  const samples = new Float32Array(2400);
  samples.fill(0.5);
  const out = resample(samples, 24000, 48000);
  assert.equal(out.length, 4800);
  assert.ok(Math.abs(out[100] - 0.5) < 1e-6);
});

test("mp3 encode/decode roundtrip", async () => {
  const pcm = new Int16Array(24000);
  for (let i = 0; i < pcm.length; i++) {
    pcm[i] = Math.round(Math.sin((2 * Math.PI * 440 * i) / 24000) * 10000);
  }
  const mp3 = encodeMp3(pcm, 24000, 48000);
  assert.ok(mp3.length > 1000);
  const [decoded, rate] = await decodeToPcm(mp3);
  assert.equal(rate, 24000);
  // decoded should be roughly the same length
  assert.ok(Math.abs(decoded.length - 24000) < 2400);
});

test("transcode to riff", async () => {
  const pcm = new Int16Array(4800);
  const mp3 = encodeMp3(pcm, 24000, 48000);
  const wav = await transcode(mp3, "riff-24khz-16bit-mono-pcm");
  assert.equal(wav.subarray(0, 4).toString(), "RIFF");
});

test("transcode to raw pcm", async () => {
  const pcm = new Int16Array(4800);
  for (let i = 0; i < pcm.length; i++) {
    pcm[i] = Math.round(Math.sin((2 * Math.PI * 440 * i) / 24000) * 10000);
  }
  const mp3 = encodeMp3(pcm, 24000, 48000);
  const raw = await transcode(mp3, "raw-16khz-16bit-mono-pcm");
  // no RIFF header
  assert.notEqual(raw.subarray(0, 4).toString(), "RIFF");
  // int16 mono samples at 16 kHz; the MP3 decode includes encoder frame
  // padding (~1.3x), so allow a generous window around 2 * 3200
  assert.ok(raw.length > 2 * 2000 && raw.length < 2 * 5000, `raw len ${raw.length}`);
});

test("transcode rejects unknown format", async () => {
  const mp3 = encodeMp3(new Int16Array(100), 24000, 48000);
  await assert.rejects(() => transcode(mp3, "not-a-format"));
});
