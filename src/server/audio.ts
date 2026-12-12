/**
 * Audio transcoding for the TTS service.
 *
 * Edge TTS always produces `audio-24khz-48kbitrate-mono-mp3` (24 kHz mono
 * MP3 at 48 kbps CBR). The Azure API lets clients pick an output format such
 * as `riff-24khz-16bit-mono-pcm` or `audio-24khz-96kbitrate-mono-mp3`. This
 * module converts the synthesized MP3 into the requested format.
 */

import { MPEGDecoder } from "mpg123-decoder";
import * as lamejs from "@breezystack/lamejs";

/** Number of 100-nanosecond ticks per second (Azure/edge-tts time unit). */
export const TICKS_PER_SECOND = 10_000_000;

/** WAV-style formats (RIFF): raw PCM 16-bit mono. */
const RIFF_FORMATS: Record<string, number> = {
  "riff-8khz-16bit-mono-pcm": 8000,
  "riff-16khz-16bit-mono-pcm": 16000,
  "riff-22khz-16bit-mono-pcm": 22050,
  "riff-24khz-16bit-mono-pcm": 24000,
  "riff-44khz-16bit-mono-pcm": 44100,
  "riff-48khz-16bit-mono-pcm": 48000,
};

/** Raw (headerless) PCM formats. */
const RAW_FORMATS: Record<string, number> = {
  "raw-8khz-16bit-mono-pcm": 8000,
  "raw-16khz-16bit-mono-pcm": 16000,
  "raw-22khz-16bit-mono-pcm": 22050,
  "raw-24khz-16bit-mono-pcm": 24000,
  "raw-44khz-16bit-mono-pcm": 44100,
  "raw-48khz-16bit-mono-pcm": 48000,
};

/** MP3 formats: bitrate in bits per second. */
const MP3_FORMATS: Record<string, [number, number]> = {
  "audio-16khz-32kbitrate-mono-mp3": [16000, 32000],
  "audio-16khz-64kbitrate-mono-mp3": [16000, 64000],
  "audio-16khz-128kbitrate-mono-mp3": [16000, 128000],
  "audio-24khz-48kbitrate-mono-mp3": [24000, 48000],
  "audio-24khz-96kbitrate-mono-mp3": [24000, 96000],
  "audio-24khz-160kbitrate-mono-mp3": [24000, 160000],
  "audio-48khz-96kbitrate-mono-mp3": [48000, 96000],
  "audio-48khz-192kbitrate-mono-mp3": [48000, 192000],
};

/** Return all output formats this service can produce. */
export function supportedFormats(): string[] {
  return [
    ...Object.keys(RIFF_FORMATS),
    ...Object.keys(RAW_FORMATS),
    ...Object.keys(MP3_FORMATS),
  ].sort();
}

/** Return true if the given output format string is supported. */
export function isSupported(fmt: string): boolean {
  return (
    fmt in RIFF_FORMATS ||
    fmt in RAW_FORMATS ||
    fmt in MP3_FORMATS ||
    fmt === "webm-24khz-16bit-mono-opus" // accepted, decoded to PCM
  );
}

/** Samplerate of a raw or riff format string (24000 when unknown). */
export function rawSamplerate(fmt: string): number {
  if (fmt in RAW_FORMATS) {
    return RAW_FORMATS[fmt];
  }
  if (fmt in RIFF_FORMATS) {
    return RIFF_FORMATS[fmt];
  }
  return 24000;
}

/** Return the conventional file extension for an output format. */
export function defaultExtension(fmt: string): string {
  if (fmt in RIFF_FORMATS) {
    return ".wav";
  }
  if (fmt in RAW_FORMATS) {
    return ".pcm";
  }
  if (fmt === "webm-24khz-16bit-mono-opus") {
    return ".webm";
  }
  return ".mp3";
}

/**
 * Resample mono samples with linear interpolation.
 *
 * The synthesized audio is 24 kHz and targets are 8-48 kHz, so linear
 * interpolation is sufficient and dependency-free.
 */
export function resample(samples: Float32Array, srcRate: number, dstRate: number): Float32Array {
  if (srcRate === dstRate || samples.length === 0) {
    return samples;
  }
  const duration = samples.length / srcRate;
  const nOut = Math.max(1, Math.round(duration * dstRate));
  const out = new Float32Array(nOut);
  for (let i = 0; i < nOut; i++) {
    const srcPos = (i * (samples.length - 1)) / (nOut - 1);
    const i0 = Math.floor(srcPos);
    const i1 = Math.min(i0 + 1, samples.length - 1);
    const frac = srcPos - i0;
    out[i] = samples[i0] * (1 - frac) + samples[i1] * frac;
  }
  return out;
}

/** Convert float32 samples in [-1, 1] to int16 with clipping. */
export function toPcm16(samples: Float32Array): Int16Array {
  const pcm = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const clipped = Math.max(-1, Math.min(1, samples[i]));
    pcm[i] = Math.round(clipped * 32767);
  }
  return pcm;
}

/** Write mono int16 PCM as a RIFF/WAVE file. */
export function writeRiff(pcm: Int16Array, samplerate: number): Buffer {
  const dataSize = pcm.length * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(samplerate, 24);
  buf.writeUInt32LE(samplerate * 2, 28); // byte rate
  buf.writeUInt16LE(2, 32); // block align
  buf.writeUInt16LE(16, 34); // bits per sample
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < pcm.length; i++) {
    buf.writeInt16LE(pcm[i], 44 + i * 2);
  }
  return buf;
}

/** Encode int16 mono PCM to MP3 at the given bitrate. */
export function encodeMp3(pcm: Int16Array, samplerate: number, bitrate: number): Buffer {
  const encoder = new lamejs.Mp3Encoder(1, samplerate, bitrate);
  const blockSize = 1152;
  const chunks: Buffer[] = [];
  for (let i = 0; i < pcm.length; i += blockSize) {
    const block = pcm.subarray(i, i + blockSize);
    const encoded = encoder.encodeBuffer(block);
    if (encoded.length > 0) {
      chunks.push(Buffer.from(encoded));
    }
  }
  const flush = encoder.flush();
  if (flush.length > 0) {
    chunks.push(Buffer.from(flush));
  }
  return Buffer.concat(chunks);
}

/**
 * Remove a leading ID3v2 tag if present.
 */
function stripId3(mp3: Buffer): Buffer {
  if (mp3.length >= 10 && mp3.subarray(0, 3).toString("latin1") === "ID3") {
    const b = mp3.subarray(6, 10);
    const size =
      ((b[0] & 0x7f) << 21) | ((b[1] & 0x7f) << 14) | ((b[2] & 0x7f) << 7) | (b[3] & 0x7f);
    const end = 10 + size;
    if (end < mp3.length) {
      return mp3.subarray(end);
    }
  }
  return mp3;
}

/**
 * Decode MP3 bytes to float32 mono samples and a sample rate.
 */
export async function decodeToPcm(
  mp3Bytes: Buffer,
): Promise<[Float32Array, number]> {
  const decoder = new MPEGDecoder();
  try {
    await decoder.ready;
    const { channelData, sampleRate } = await decoder.decode(
      new Uint8Array(stripId3(mp3Bytes)),
    );
    const left = channelData[0] as Float32Array;
    // Sum to mono if stereo (edge-tts output is mono already).
    if (channelData.length > 1) {
      const mono = new Float32Array(left.length);
      for (let i = 0; i < left.length; i++) {
        let sum = 0;
        for (const ch of channelData) {
          sum += ch[i] as number;
        }
        mono[i] = sum / channelData.length;
      }
      return [mono, sampleRate];
    }
    return [new Float32Array(left), sampleRate];
  } finally {
    decoder.free();
  }
}

/** Convert 100-ns ticks to whole milliseconds. */
export function ticksToMs(ticks: number): number {
  return Math.round((ticks / TICKS_PER_SECOND) * 1000);
}

/** Duration in milliseconds of PCM samples at a given rate. */
export function pcmDurationMs(numSamples: number, samplerate: number): number {
  return Math.round((numSamples * 1000) / samplerate);
}

/** Return (duration_ms, num_samples) of decoded MP3 audio. */
export async function probe(
  mp3Bytes: Buffer,
): Promise<[number, number]> {
  const [samples, rate] = await decodeToPcm(mp3Bytes);
  return [pcmDurationMs(samples.length, rate), samples.length];
}

/**
 * Transcode synthesized MP3 bytes to the requested output format.
 *
 * Unknown formats raise ValueError.
 */
export async function transcode(
  mp3Bytes: Buffer,
  outputFormat: string,
): Promise<Buffer> {
  if (!isSupported(outputFormat)) {
    throw new Error(`Unsupported output format: ${outputFormat}`);
  }
  const [samples, srcRate] = await decodeToPcm(mp3Bytes);

  if (outputFormat in RIFF_FORMATS) {
    const dstRate = RIFF_FORMATS[outputFormat]!;
    const pcm = toPcm16(resample(samples, srcRate, dstRate));
    return writeRiff(pcm, dstRate);
  }

  if (outputFormat in RAW_FORMATS) {
    const dstRate = RAW_FORMATS[outputFormat]!;
    return Buffer.from(toPcm16(resample(samples, srcRate, dstRate)).buffer);
  }

  if (outputFormat in MP3_FORMATS) {
    const [dstRate, bitrate] = MP3_FORMATS[outputFormat]!;
    const resampled = resample(samples, srcRate, dstRate);
    const pcm = toPcm16(resampled);
    return encodeMp3(pcm, dstRate, bitrate);
  }

  // webm-24khz-16bit-mono-opus: accepted but produced as 24 kHz PCM.
  const pcm = toPcm16(resample(samples, srcRate, 24000));
  return Buffer.from(pcm.buffer);
}

/**
 * Encode float32 mono PCM samples in the requested output format.
 */
export function transcodeMp3FromPcm(
  samples: Float32Array,
  srcRate: number,
  outputFormat: string,
): Buffer {
  if (!isSupported(outputFormat)) {
    throw new Error(`Unsupported output format: ${outputFormat}`);
  }
  if (outputFormat in RIFF_FORMATS) {
    const rate = RIFF_FORMATS[outputFormat]!;
    return writeRiff(toPcm16(resample(samples, srcRate, rate)), rate);
  }
  if (outputFormat in RAW_FORMATS) {
    const rate = RAW_FORMATS[outputFormat]!;
    return Buffer.from(toPcm16(resample(samples, srcRate, rate)).buffer);
  }
  if (outputFormat in MP3_FORMATS) {
    const [dstRate, bitrate] = MP3_FORMATS[outputFormat]!;
    return encodeMp3(toPcm16(resample(samples, srcRate, dstRate)), dstRate, bitrate);
  }
  // webm/opus: best-effort PCM
  return Buffer.from(toPcm16(resample(samples, srcRate, 24000)).buffer);
}
