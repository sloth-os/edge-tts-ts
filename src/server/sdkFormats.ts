/**
 * Output-format negotiation for the SDK websocket protocol.
 *
 * The official Speech SDK asks for `riff-*` output by requesting the
 * matching `raw-*` format and prepending the RIFF header itself.
 * This module maps the wire format strings onto the encodings this service
 * can produce and tells the caller whether a RIFF header must be prepended
 * for the client.
 *
 * MP3 formats map onto the transcoder's MP3 encodings.  Formats that would
 * require codecs this service does not carry (opus/webm/silk/g722/amr) fall
 * back to the closest supported PCM encoding, keeping the SDK's audio
 * playable instead of failing the synthesis.
 */

import * as audio from "./audio.js";

/** The concrete encoding for a negotiated wire format. */
export class NegotiatedFormat {
  /** format string to report to the client */
  readonly wireFormat: string;
  /** format key for audio.transcode* */
  readonly transcodeFormat: string;
  /** True when the client expects headerless PCM */
  readonly hasClientHeader: boolean;

  constructor(wireFormat: string, transcodeFormat: string, hasClientHeader: boolean) {
    this.wireFormat = wireFormat;
    this.transcodeFormat = transcodeFormat;
    this.hasClientHeader = hasClientHeader;
  }

  get isPcm(): boolean {
    return this.transcodeFormat.startsWith("raw-");
  }

  get isMp3(): boolean {
    return this.transcodeFormat.startsWith("audio-");
  }
}

// rate extractor for fallback mapping (e.g. "ogg-24khz-16bit-mono-opus" -> 24000)
const RATE_RE = /(\d+(?:\.\d+)?)khz/i;

// samplerate -> closest raw PCM wire format
const RATE_TO_RAW: Record<number, string> = {
  8000: "raw-8khz-16bit-mono-pcm",
  16000: "raw-16khz-16bit-mono-pcm",
  22050: "raw-22khz-16bit-mono-pcm",
  24000: "raw-24khz-16bit-mono-pcm",
  44100: "raw-44khz-16bit-mono-pcm",
  48000: "raw-48khz-16bit-mono-pcm",
};

/**
 * Map a client-requested wire format onto a supported encoding.
 *
 * Unknown or unsupported-but-parseable formats fall back to headerless
 * 24 kHz PCM (the native edge-tts rate), which every Speech SDK can play.
 */
export function negotiate(wireFormat: string): NegotiatedFormat {
  const fmt = (wireFormat || "").trim().toLowerCase();
  const pcmVariants: Record<string, [string, boolean]> = {
    // PCM (riff = SDK adds the header; raw = headerless)
    "riff-8khz-16bit-mono-pcm": ["raw-8khz-16bit-mono-pcm", true],
    "raw-8khz-16bit-mono-pcm": ["raw-8khz-16bit-mono-pcm", false],
    "riff-16khz-16bit-mono-pcm": ["raw-16khz-16bit-mono-pcm", true],
    "raw-16khz-16bit-mono-pcm": ["raw-16khz-16bit-mono-pcm", false],
    "riff-22khz-16bit-mono-pcm": ["raw-22khz-16bit-mono-pcm", true],
    "raw-22khz-16bit-mono-pcm": ["raw-22khz-16bit-mono-pcm", false],
    "riff-24khz-16bit-mono-pcm": ["raw-24khz-16bit-mono-pcm", true],
    "raw-24khz-16bit-mono-pcm": ["raw-24khz-16bit-mono-pcm", false],
    "riff-44khz-16bit-mono-pcm": ["raw-44khz-16bit-mono-pcm", true],
    "raw-44khz-16bit-mono-pcm": ["raw-44khz-16bit-mono-pcm", false],
    "riff-44100hz-16bit-mono-pcm": ["raw-44100hz-16bit-mono-pcm", true],
    "raw-44100hz-16bit-mono-pcm": ["raw-44100hz-16bit-mono-pcm", false],
    "riff-48khz-16bit-mono-pcm": ["raw-48khz-16bit-mono-pcm", true],
    "raw-48khz-16bit-mono-pcm": ["raw-48khz-16bit-mono-pcm", false],
    // MP3
    "audio-16khz-32kbitrate-mono-mp3": ["audio-16khz-32kbitrate-mono-mp3", false],
    "audio-16khz-64kbitrate-mono-mp3": ["audio-16khz-64kbitrate-mono-mp3", false],
    "audio-16khz-128kbitrate-mono-mp3": ["audio-16khz-128kbitrate-mono-mp3", false],
    "audio-24khz-48kbitrate-mono-mp3": ["audio-24khz-48kbitrate-mono-mp3", false],
    "audio-24khz-96kbitrate-mono-mp3": ["audio-24khz-96kbitrate-mono-mp3", false],
    "audio-24khz-160kbitrate-mono-mp3": ["audio-24khz-160kbitrate-mono-mp3", false],
    "audio-48khz-96kbitrate-mono-mp3": ["audio-48khz-96kbitrate-mono-mp3", false],
    "audio-48khz-192kbitrate-mono-mp3": ["audio-48khz-192kbitrate-mono-mp3", false],
  };
  const mapped = pcmVariants[fmt];
  if (mapped !== undefined) {
    return new NegotiatedFormat(fmt, mapped[0], mapped[1]);
  }

  // Codec families this service cannot produce (opus/webm/silk/g722/amr/
  // siren/mulaw/alaw): fall back to PCM at the closest rate.
  const rate = closestRate(fmt);
  const raw = RATE_TO_RAW[rate] ?? "raw-24khz-16bit-mono-pcm";
  return new NegotiatedFormat(raw, raw, false);
}

function closestRate(fmt: string): number {
  const match = RATE_RE.exec(fmt);
  if (match === null) {
    return 24000;
  }
  const hz = Math.round(parseFloat(match[1]!) * 1000);
  const rates = Object.keys(RATE_TO_RAW).map(Number);
  return rates.reduce((best, r) =>
    Math.abs(r - hz) < Math.abs(best - hz) ? r : best,
  );
}

/**
 * The Content-Type reported on audio chunks for a negotiated format.
 */
export function contentTypeFor(fmt: NegotiatedFormat): string {
  if (fmt.isMp3) {
    return "audio/mpeg";
  }
  return "audio/pcm";
}

export { audio };
