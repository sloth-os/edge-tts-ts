/**
 * Azure Speech Service text-to-speech websocket protocol.
 *
 * Implements the wire protocol spoken by the official Speech SDKs (and the
 * Azure `/tts/cognitiveservices/websocket/v1` endpoint):
 *
 * - Text frames:  `"Header: value\r\n...\r\n\r\nbody"`
 * - Binary frames: 2-byte big-endian header length + headers + payload
 *
 * Message parsing/serialization mirrors the SDK's WebsocketMessageFormatter.
 */

// Azure Speech Service websocket message paths.
export const PATH_SPEECH_CONFIG = "speech.config";
export const PATH_SYNTHESIS_CONTEXT = "synthesis.context";
export const PATH_SSML = "ssml";
export const PATH_TURN_START = "turn.start";
export const PATH_TURN_END = "turn.end";
export const PATH_RESPONSE = "response";
export const PATH_AUDIO = "audio";
export const PATH_AUDIO_METADATA = "audio.metadata";
export const PATH_TELEMETRY = "telemetry";
export const PATH_SYNTHESIS_CONTROL = "synthesis.control";

/** One decoded websocket message (headers + body). */
export interface SpeechMessage {
  path: string;
  requestId?: string;
  contentType?: string;
  /** body of a text message */
  text?: string;
  /** body of a binary message */
  data?: Buffer;
}

function parseHeaders(headerText: string): Map<string, string> {
  /** Parse `Key:Value` lines (the wire format has no space after colon). */
  const headers = new Map<string, string>();
  for (const line of headerText.split("\r\n")) {
    if (!line) continue;
    const idx = line.indexOf(":");
    if (idx === -1) continue;
    headers.set(line.slice(0, idx).trim().toLowerCase(), line.slice(idx + 1).trim());
  }
  return headers;
}

/**
 * Decode a text websocket frame into a SpeechMessage.
 */
export function parseTextMessage(payload: string | Buffer): SpeechMessage {
  const text = typeof payload === "string" ? payload : payload.toString("utf-8");
  const sep = text.indexOf("\r\n\r\n");
  const headerText = sep === -1 ? text : text.slice(0, sep);
  const body = sep === -1 ? "" : text.slice(sep + 4);
  const headers = parseHeaders(headerText);
  return {
    path: headers.get("path") ?? "",
    requestId: headers.get("x-requestid"),
    contentType: headers.get("content-type"),
    text: body,
  };
}

/**
 * Decode a binary websocket frame into a SpeechMessage.
 *
 * Layout: 2-byte big-endian header length, headers, then the payload.
 */
export function parseBinaryMessage(payload: Buffer): SpeechMessage {
  if (payload.length < 2) {
    throw new Error("binary message too short to contain a header length");
  }
  const headerLength = payload.readUInt16BE(0);
  if (payload.length < 2 + headerLength) {
    throw new Error("binary message shorter than its declared header");
  }
  const headerText = payload
    .subarray(2, 2 + headerLength)
    .toString("utf-8");
  const headers = parseHeaders(headerText);
  return {
    path: headers.get("path") ?? "",
    requestId: headers.get("x-requestid"),
    contentType: headers.get("content-type"),
    data: payload.subarray(2 + headerLength),
  };
}

function serializeHeaders(
  path: string,
  requestId?: string,
  contentType?: string,
): string {
  const parts: string[] = [];
  if (requestId) {
    parts.push(`X-RequestId:${requestId}\r\n`);
  }
  parts.push(`Path:${path}\r\n`);
  if (contentType) {
    parts.push(`Content-Type:${contentType}\r\n`);
  }
  return parts.join("");
}

/**
 * Serialize a text websocket frame.
 */
export function makeTextMessage(
  path: string,
  requestId?: string,
  contentType?: string,
  body = "",
): string {
  return serializeHeaders(path, requestId, contentType) + "\r\n" + body;
}

/**
 * Serialize a binary websocket frame.
 */
export function makeBinaryMessage(
  path: string,
  requestId?: string,
  contentType?: string,
  body: Buffer = Buffer.alloc(0),
): Buffer {
  const headers = Buffer.from(
    serializeHeaders(path, requestId, contentType),
    "utf-8",
  );
  const length = Buffer.alloc(2);
  length.writeUInt16BE(headers.length, 0);
  return Buffer.concat([length, headers, body]);
}

/** Parsed `synthesis.context` payload. */
export class SynthesisContext {
  outputFormat = "audio-24khz-48kbitrate-mono-mp3";
  wordBoundaryEnabled = false;
  sentenceBoundaryEnabled = false;
  punctuationBoundaryEnabled = false;
  bookmarkEnabled = false;
  visemeEnabled = false;
  sessionEndEnabled = true;
  language = "";
  raw: Record<string, unknown> = {};

  static fromPayload(payload: string): SynthesisContext {
    const ctx = new SynthesisContext();
    let doc: Record<string, any>;
    try {
      doc = JSON.parse(payload) as Record<string, any>;
    } catch {
      doc = {};
    }
    ctx.raw = doc;
    const synthesis = doc.synthesis ?? {};
    const audioOptions = synthesis.audio?.metadataOptions ?? {};
    ctx.outputFormat =
      synthesis.audio?.outputFormat || "audio-24khz-48kbitrate-mono-mp3";
    ctx.wordBoundaryEnabled = Boolean(audioOptions.wordBoundaryEnabled);
    ctx.sentenceBoundaryEnabled = Boolean(audioOptions.sentenceBoundaryEnabled);
    ctx.punctuationBoundaryEnabled = Boolean(
      audioOptions.punctuationBoundaryEnabled,
    );
    ctx.bookmarkEnabled = Boolean(audioOptions.bookmarkEnabled);
    ctx.visemeEnabled = Boolean(audioOptions.visemeEnabled);
    ctx.sessionEndEnabled = Boolean(audioOptions.sessionEndEnabled ?? true);
    ctx.language = synthesis.language?.locale || "";
    return ctx;
  }
}

/**
 * Build one audio.metadata entry for a word/sentence boundary.
 *
 * `boundaryType` is "WordBoundary" or "SentenceBoundary"; the SDK maps
 * these onto SpeechSynthesisBoundaryType.Word / Sentence.
 */
export function boundaryMetadata(
  boundaryType: string,
  text: string,
  offsetTicks: number,
  durationTicks: number,
): Record<string, unknown> {
  const boundary =
    boundaryType === "SentenceBoundary" ? "Sentence" : "Word";
  return {
    Type: boundaryType,
    Data: {
      Offset: Math.trunc(offsetTicks),
      Duration: Math.trunc(durationTicks),
      text: { Text: text, Length: text.length, BoundaryType: boundary },
    },
  };
}

/** Build the SessionEnd metadata entry (audio duration in ticks). */
export function sessionEndMetadata(totalTicks: number): Record<string, unknown> {
  return {
    Type: "SessionEnd",
    Data: { Offset: Math.trunc(totalTicks) },
  };
}

export function turnStartBody(serviceTag: string): string {
  return JSON.stringify({ context: { serviceTag } });
}

export function responseBody(streamId: string, contentType: string): string {
  return JSON.stringify({
    audio: { type: `no,${contentType}`, streamId },
    context: { serviceTag: "edge-tts-api" },
  });
}
