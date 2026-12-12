/**
 * SDK websocket synthesis session.
 *
 * One websocket connection runs one synthesis turn: parse the Azure Speech
 * Service message flow (speech.config -> synthesis.context -> ssml), pipe the
 * text through edge-tts, and stream the audio back in the negotiated format
 * with word/sentence boundary metadata.
 *
 * The client speaks the official Speech SDK protocol, so no SDK
 * modifications are required.
 */

import { Communicate, type CommunicateOptions } from "../communicate.js";
import * as audio from "./audio.js";
import * as protocol from "./protocol.js";
import * as sdkFormats from "./sdkFormats.js";
import type { WebSocket } from "ws";

/** How much audio to send per binary frame (the SDK is happy with 4 KiB+). */
const AUDIO_CHUNK_SIZE = 4096;

/** A synthesis failure that is reported to the client as turn error. */
export class SdkSynthesisError extends Error {
  closeCode: number;

  constructor(message: string, closeCode = 1011) {
    super(message);
    this.closeCode = closeCode;
  }
}

const VOICE_NAME_RE =
  /<voice\b[^>]*\bname\s*=\s*["']([^"']+)["']/i;

interface Prosody {
  rate?: string;
  pitch?: string;
  volume?: string;
}

/**
 * Extract (text, prosody) from an SSML document.
 *
 * The Speech SDK wraps plain text in a full SSML document with a single
 * <voice>. Prosody elements (rate/pitch/volume set through
 * SpeechConfig or SpeechSynthesizer APIs) are honored.
 */
export function extractRequest(ssml: string): [string, Prosody | null] {
  // Lightweight regex extraction: gather text nodes and prosody attributes.
  // (The Speech SDK sends well-formed SSML with text inside elements; a
  // full XML parser is not needed to pull out the spoken text and the
  // outermost prosody attributes.)
  try {
    let text = "";
    const prosody: Prosody = {};

    // Collect text runs: anything between ">" and "<" that is not whitespace-only
    // after unescaping, plus text outside any tag (plain passthrough).
    let last = 0;
    for (const match of ssml.matchAll(/<[^>]*>/g)) {
      const between = ssml.slice(last, match.index);
      if (between.trim() !== "" || /[^<>&]/.test(between)) {
        text += between;
      }
      last = match.index + match[0].length;
    }
    text += ssml.slice(last);

    // Outermost prosody attributes (only the first prosody counts).
    const prosodyMatch = /<prosody\b([^>]*)>/i.exec(ssml);
    if (prosodyMatch !== null) {
      for (const attr of ["rate", "pitch", "volume"] as const) {
        const value = new RegExp(`\\b${attr}\\s*=\\s*["']([^"']*)["']`, "i").exec(
          prosodyMatch[1] ?? "",
        );
        if (value !== null && value[1] !== "") {
          prosody[attr] = value[1]!;
        }
      }
    }

    // Unescape basic XML entities in the extracted text.
    text = text
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">")
      .replaceAll("&quot;", '"')
      .replaceAll("&apos;", "'")
      .replaceAll("&amp;", "&");

    return [text, Object.keys(prosody).length > 0 ? prosody : null];
  } catch {
    return [ssml, null];
  }
}

/** Extract the first voice name declared in an SSML document. */
export function extractVoiceFromSsml(ssml: string): string | null {
  const match = VOICE_NAME_RE.exec(ssml);
  return match === null ? null : match[1]!;
}

// Azure SSML named rate constants -> percentage (see "Adjust prosody":
// x-slow 0.5, slow 0.64, medium 1, fast 1.55, x-fast 2).
const NAMED_RATES: Record<string, string> = {
  "x-slow": "-50%",
  slow: "-36%",
  medium: "+0%",
  fast: "+55%",
  "x-fast": "+100%",
};

// A plain multiplier: "1", "1.25", "0.5" (an Azure-accepted rate form).
const MULTIPLIER_RE = /^[+-]?\d+(?:\.\d+)?$/;

/**
 * Coerce an SSML prosody value to edge-tts's signed form.
 *
 * Azure SSML accepts a plain multiplier (`rate="1.25"`), a bare
 * percentage (`rate="25%"`), a signed percentage (`+25%`/`-50%`),
 * and named constants (`x-slow`..`x-fast`); edge-tts only accepts a
 * signed percentage (rate/volume) or signed Hz (pitch). Multipliers and
 * named rates are converted to their percentage equivalent; percentages
 * gain the explicit `+`.
 */
export function normalizeProsody(value: string): string {
  value = value.trim();

  if (value in NAMED_RATES) {
    value = NAMED_RATES[value]!;
  }

  if (value.endsWith("%")) {
    const number = value.slice(0, -1);
    if (number.startsWith("-")) {
      return `-${number.replace(/^[+-]/, "")}%`;
    }
    return `+${number.replace(/^[+-]/, "")}%`;
  }

  if (MULTIPLIER_RE.test(value)) {
    const multiplier = Number(value);
    const pct = Math.round((multiplier - 1) * 100);
    return `${pct >= 0 ? "+" : ""}${pct}%`;
  }

  return value;
}

interface BoundaryEvent {
  type: "WordBoundary" | "SentenceBoundary";
  offset: number;
  duration: number;
  text: string;
}

/**
 * Run one synthesis through edge-tts. Returns (mp3, boundary_events).
 *
 * boundary_events: `[{"type", "offset", "duration", "text"}, ...]`
 * with offsets/durations in 100-ns ticks.
 */
export async function synthesize(
  ssml: string,
  voiceHint: string | null,
  prosody: Prosody | null,
  boundary: "WordBoundary" | "SentenceBoundary" | null,
): Promise<[Buffer, BoundaryEvent[]]> {
  const [text, ssmlProsody] = extractRequest(ssml);
  const effectiveProsody: Record<string, string> = {};
  for (const source of [ssmlProsody, prosody]) {
    if (source != null) {
      for (const [key, value] of Object.entries(source)) {
        if (value != null) {
          effectiveProsody[key] = normalizeProsody(value);
        }
      }
    }
  }

  let voice = voiceHint;
  if (voice == null || voice === "") {
    const match = extractVoiceFromSsml(ssml);
    voice = match ?? "en-US-JennyNeural";
  }

  const trimmed = text.trim();
  const finalText = trimmed === "" ? " " : trimmed;

  const tts = new Communicate(finalText, voice, {
    ...effectiveProsody,
    ...(boundary !== null ? { boundary } : {}),
  } as CommunicateOptions);
  const chunks: Buffer[] = [];
  const events: BoundaryEvent[] = [];
  for await (const chunk of tts.stream()) {
    if (chunk.type === "audio") {
      chunks.push(Buffer.from(chunk.data));
    } else if (boundary !== null && chunk.type === boundary) {
      events.push({
        type: chunk.type,
        offset: chunk.offset,
        duration: chunk.duration,
        text: chunk.text,
      });
    }
  }
  if (chunks.length === 0) {
    throw new SdkSynthesisError("No audio was received from edge-tts.");
  }
  return [Buffer.concat(chunks), events];
}

/**
 * Yield the synthesized audio in the negotiated format and its total ticks.
 */
export async function transcodeStream(
  mp3: Buffer,
  fmt: sdkFormats.NegotiatedFormat,
): Promise<[Buffer[], number]> {
  const [samples, rate] = await audio.decodeToPcm(mp3);
  const totalTicks = Math.floor((samples.length * audio.TICKS_PER_SECOND) / rate);

  if (fmt.isPcm) {
    const dstRate = audio.rawSamplerate(fmt.transcodeFormat);
    const pcm = audio.toPcm16(audio.resample(samples, rate, dstRate));
    const bytes = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    const chunks: Buffer[] = [];
    for (let i = 0; i < bytes.length; i += AUDIO_CHUNK_SIZE) {
      chunks.push(bytes.subarray(i, i + AUDIO_CHUNK_SIZE));
    }
    return [chunks, totalTicks];
  }

  // MP3 target formats (no client-side header).
  const encoded = audio.transcodeMp3FromPcm(samples, rate, fmt.transcodeFormat);
  const chunks: Buffer[] = [];
  for (let i = 0; i < encoded.length; i += AUDIO_CHUNK_SIZE) {
    chunks.push(encoded.subarray(i, i + AUDIO_CHUNK_SIZE));
  }
  return [chunks, totalTicks];
}

/**
 * Serve one Speech SDK synthesis session.
 */
export async function handleSdkWebsocket(websocket: WebSocket): Promise<void> {
  let context: protocol.SynthesisContext | null = null;
  let requestId: string | null = null;
  let fmt = sdkFormats.negotiate("");

  websocket.on("message", (data: Buffer, isBinary: boolean) => {
    void handleIncoming(data, isBinary);
  });
  websocket.on("close", () => {
    context = null;
  });

  async function handleIncoming(data: Buffer, isBinary: boolean): Promise<void> {
    try {
      const incoming = isBinary
        ? protocol.parseBinaryMessage(data)
        : protocol.parseTextMessage(data);
      const path = incoming.path;

      if (path === protocol.PATH_SPEECH_CONFIG) {
        // Client info; nothing to answer.
        return;
      }

      if (path === protocol.PATH_TELEMETRY) {
        // The SDK logs telemetry after each turn; acknowledge by
        // ignoring (Azure answers nothing either).
        return;
      }

      if (path === protocol.PATH_SYNTHESIS_CONTEXT) {
        context = protocol.SynthesisContext.fromPayload(incoming.text ?? "");
        requestId = incoming.requestId ?? null;
        fmt = sdkFormats.negotiate(context.outputFormat);
        return;
      }

      if (path === protocol.PATH_SYNTHESIS_CONTROL) {
        // {"action": "stop"} — best effort: drop the connection.
        websocket.close();
        return;
      }

      if (path === protocol.PATH_SSML) {
        if (context === null || requestId === null) {
          throw new SdkSynthesisError(
            "ssml received before synthesis.context",
            1002,
          );
        }
        await runTurn(websocket, requestId, context, fmt, incoming.text ?? "");
        return;
      }

      // Unknown paths are ignored.
    } catch (error) {
      if (error instanceof SdkSynthesisError) {
        await closeSafely(websocket, error.closeCode, String(error));
      } else {
        await closeSafely(websocket, 1011, "internal error");
      }
    }
  }
}

/**
 * Execute one synthesis turn: turn.start ... turn.end.
 */
export async function runTurn(
  websocket: WebSocket,
  requestId: string,
  context: protocol.SynthesisContext,
  fmt: sdkFormats.NegotiatedFormat,
  ssml: string,
): Promise<void> {
  let boundary: "WordBoundary" | "SentenceBoundary" | null = null;
  if (context.wordBoundaryEnabled || context.punctuationBoundaryEnabled) {
    boundary = "WordBoundary";
  } else if (context.sentenceBoundaryEnabled) {
    boundary = "SentenceBoundary";
  }

  websocket.send(
    protocol.makeTextMessage(
      protocol.PATH_TURN_START,
      requestId,
      "application/json; charset=utf-8",
      protocol.turnStartBody("edge-tts-api"),
    ),
  );

  const streamId = "edge-tts-stream-0001";
  websocket.send(
    protocol.makeTextMessage(
      protocol.PATH_RESPONSE,
      requestId,
      "application/json; charset=utf-8",
      protocol.responseBody(streamId, sdkFormats.contentTypeFor(fmt)),
    ),
  );

  const [mp3, events] = await synthesize(ssml, null, null, boundary);
  const [chunks, totalTicks] = await transcodeStream(mp3, fmt);

  // Stream audio chunks.
  for (const chunk of chunks) {
    websocket.send(
      protocol.makeBinaryMessage(
        protocol.PATH_AUDIO,
        requestId,
        sdkFormats.contentTypeFor(fmt),
        chunk,
      ),
    );
  }

  // Boundary metadata (Azure sends boundaries interleaved with audio; the
  // SDK accepts them before turn.end as well).
  if (events.length > 0) {
    const entries = events.map((event) =>
      protocol.boundaryMetadata(event.type, event.text, event.offset, event.duration),
    );
    websocket.send(
      protocol.makeTextMessage(
        protocol.PATH_AUDIO_METADATA,
        requestId,
        "application/json; charset=utf-8",
        JSON.stringify({ Metadata: entries }),
      ),
    );
  }

  if (context.sessionEndEnabled) {
    websocket.send(
      protocol.makeTextMessage(
        protocol.PATH_AUDIO_METADATA,
        requestId,
        "application/json; charset=utf-8",
        JSON.stringify({
          Metadata: [protocol.sessionEndMetadata(totalTicks)],
        }),
      ),
    );
  }

  websocket.send(
    protocol.makeTextMessage(protocol.PATH_TURN_END, requestId, undefined, ""),
  );
}

async function closeSafely(
  websocket: WebSocket,
  code: number,
  reason: string,
): Promise<void> {
  try {
    websocket.close(code, reason);
  } catch {
    // pass
  }
}
