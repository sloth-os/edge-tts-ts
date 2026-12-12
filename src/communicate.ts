/**
 * Communicate with the service. Only the Communicate class should be used by
 * end-users. The other classes and functions are for internal use only.
 */

import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import WebSocket from "ws";
import {
  DEFAULT_VOICE,
  MP3_BITRATE_BPS,
  SEC_MS_GEC_VERSION,
  TICKS_PER_SECOND,
  WSS_HEADERS,
  WSS_URL,
} from "./constants.js";
import { DRM } from "./drm.js";
import { TTSConfig, type Boundary, type TTSChunk } from "./dataClasses.js";
import {
  NoAudioReceived,
  UnexpectedResponse,
  UnknownResponse,
  WebSocketError,
} from "./exceptions.js";

/**
 * Returns the headers and data from the given data.
 *
 * @param data The data to be parsed.
 * @param headerLength The length of the header.
 * @returns The headers and data to be used in the request.
 */
export function getHeadersAndData(
  data: Buffer,
  headerLength: number,
): [Map<string, string>, Buffer] {
  const headers = new Map<string, string>();
  for (const line of data.subarray(0, headerLength).toString("latin1").split("\r\n")) {
    const idx = line.indexOf(":");
    if (idx === -1) continue;
    headers.set(line.slice(0, idx).trim(), line.slice(idx + 1).trim());
  }
  return [headers, data.subarray(headerLength + 2)];
}

/**
 * The service does not support a couple character ranges.
 * Most important being the vertical tab character which is
 * commonly present in OCR-ed PDFs. Not doing this will
 * result in an error from the service.
 *
 * @param string The string to be cleaned.
 * @returns The cleaned string.
 */
export function removeIncompatibleCharacters(string: string): string {
  const chars = Array.from(string);
  for (let idx = 0; idx < chars.length; idx++) {
    const code = chars[idx].codePointAt(0)!;
    if ((0 <= code && code <= 8) || (11 <= code && code <= 12) || (14 <= code && code <= 31)) {
      chars[idx] = " ";
    }
  }
  return chars.join("");
}

/**
 * Returns a UUID without dashes.
 *
 * @returns A UUID without dashes.
 */
export function connectId(): string {
  return randomUUID().replaceAll("-", "");
}

/** Escape XML special characters, like Python's xml.sax.saxutils.escape. */
function xmlEscape(string: string): string {
  return string
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

/** Unescape XML entities, like Python's xml.sax.saxutils.unescape. */
export function xmlUnescape(string: string): string {
  return string
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

class ValueError extends Error {}

/**
 * Finds the index of the rightmost preferred split character (newline or space)
 * within the initial `limit` bytes of the text.
 *
 * This helps find a natural word or sentence boundary for splitting, prioritizing
 * newlines over spaces.
 *
 * @param text The byte string to search within.
 * @param limit The maximum index (exclusive) to search up to.
 * @returns The index of the last found newline or space within the limit,
 *          or -1 if neither is found in that range.
 */
function findLastNewlineOrSpaceWithinLimit(text: Buffer, limit: number): number {
  // Prioritize finding a newline character
  let splitAt = text.lastIndexOf(0x0a, limit - 1);
  // If no newline is found, search for a space
  if (splitAt < 0) {
    splitAt = text.lastIndexOf(0x20, limit - 1);
  }
  return splitAt;
}

/**
 * Finds the rightmost possible byte index such that the
 * segment `textSegment.subarray(0, index)` is a valid UTF-8 sequence.
 *
 * This prevents splitting in the middle of a multi-byte UTF-8 character.
 *
 * @param textSegment The byte segment being considered for splitting.
 * @returns The index of the safe split point. Returns 0 if no valid split
 *          point is found.
 */
function findSafeUtf8SplitPoint(textSegment: Buffer): number {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let splitAt = textSegment.length;
  while (splitAt > 0) {
    try {
      decoder.decode(textSegment.subarray(0, splitAt));
      // Found the largest valid UTF-8 sequence
      return splitAt;
    } catch {
      // The byte at splitAt-1 is part of an incomplete multi-byte char, try earlier
      splitAt -= 1;
    }
  }
  return splitAt;
}

const AMP = 0x26; // &
const SEMI = 0x3b; // ;

/**
 * Adjusts a proposed split point backward to prevent splitting inside an XML entity.
 *
 * For example, if `text` is `"this &amp; that"` and `splitAt` falls between
 * `&` and `;`, this function moves `splitAt` to the index before `&`.
 *
 * @param text The byte text segment being considered for splitting.
 * @param splitAt The proposed split point index.
 * @returns The adjusted split point index.
 */
function adjustSplitPointForXmlEntity(text: Buffer, splitAt: number): number {
  while (splitAt > 0 && text.subarray(0, splitAt).includes(AMP)) {
    const ampersandIndex = text.lastIndexOf(AMP, splitAt - 1);
    // Check if a semicolon exists between the ampersand and the split point
    if (text.subarray(ampersandIndex, splitAt).includes(SEMI)) {
      // Found a terminated entity (like &amp;), safe to break at original splitAt
      break;
    }
    // Ampersand is not terminated before splitAt, move splitAt to it
    splitAt = ampersandIndex;
  }
  return splitAt;
}

/**
 * Splits text into chunks, each not exceeding a maximum byte length.
 *
 * This function prioritizes splitting at natural boundaries (newlines, spaces)
 * while ensuring that:
 * 1. No chunk exceeds `byteLength` bytes.
 * 2. Chunks do not end with an incomplete UTF-8 multi-byte character.
 * 3. Chunks do not split XML entities (like `&amp;`) in the middle.
 *
 * @param text The input text.
 * @param byteLength The maximum allowed byte length for any yielded chunk.
 *                   Must be positive.
 * @returns Text chunks (UTF-8 encoded, stripped of leading/trailing whitespace)
 *          that conform to the byte length and integrity constraints.
 * @throws ValueError If `byteLength` is not positive, or if a split point
 *                    cannot be determined.
 */
export function* splitTextByByteLength(
  text: string,
  byteLength: number,
): Generator<Buffer> {
  if (byteLength <= 0) {
    throw new ValueError("byte_length must be greater than 0");
  }
  let buffer = Buffer.from(text, "utf-8");

  while (buffer.length > byteLength) {
    // Find the initial split point based on whitespace or UTF-8 boundary
    let splitAt = findLastNewlineOrSpaceWithinLimit(buffer, byteLength);

    if (splitAt < 0) {
      // No newline or space found, so we need to find a safe UTF-8 split point
      splitAt = findSafeUtf8SplitPoint(buffer);
    }

    // Adjust the split point to avoid cutting in the middle of an xml entity, such as '&amp;'
    splitAt = adjustSplitPointForXmlEntity(buffer, splitAt);

    if (splitAt < 0) {
      // This should not happen if byte_length is reasonable,
      // but guards against edge cases.
      throw new ValueError(
        "Maximum byte length is too small or " +
          "invalid text structure near '&' or invalid UTF-8",
      );
    }

    // Yield the chunk
    const chunk = buffer.subarray(0, splitAt).toString("utf-8").trim();
    if (chunk.length > 0) {
      yield Buffer.from(chunk, "utf-8");
    }

    // Prepare for the next iteration
    // If splitAt became 0 after adjustment, advance by 1 to avoid infinite loop
    buffer = buffer.subarray(splitAt > 0 ? splitAt : 1);
  }

  // Yield the remaining part
  const remainingChunk = buffer.toString("utf-8").trim();
  if (remainingChunk.length > 0) {
    yield Buffer.from(remainingChunk, "utf-8");
  }
}

/**
 * Creates a SSML string from the given parameters.
 *
 * @param tc The TTS configuration.
 * @param escapedText The escaped text.
 * @returns The SSML string.
 */
export function mkssml(tc: TTSConfig, escapedText: string | Buffer): string {
  const text = typeof escapedText === "string" ? escapedText : escapedText.toString("utf-8");
  return (
    "<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='en-US'>" +
    `<voice name='${tc.voice}'>` +
    `<prosody pitch='${tc.pitch}' rate='${tc.rate}' volume='${tc.volume}'>` +
    `${text}` +
    "</prosody>" +
    "</voice>" +
    "</speak>"
  );
}

/**
 * Return Javascript-style date string.
 *
 * @returns Javascript-style date string.
 */
export function dateToString(): string {
  const now = new Date();
  const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const months = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun",
    "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
  ];
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${weekdays[now.getUTCDay()]} ${months[now.getUTCMonth()]} ${pad(now.getUTCDate())}` +
    ` ${now.getUTCFullYear()} ${pad(now.getUTCHours())}:${pad(now.getUTCMinutes())}` +
    `:${pad(now.getUTCSeconds())} GMT+0000 (Coordinated Universal Time)`
  );
}

/**
 * Returns the headers and data to be used in the request.
 *
 * @returns The headers and data to be used in the request.
 */
export function ssmlHeadersPlusData(
  requestId: string,
  timestamp: string,
  ssml: string,
): string {
  return (
    `X-RequestId:${requestId}\r\n` +
    "Content-Type:application/ssml+xml\r\n" +
    `X-Timestamp:${timestamp}Z\r\n` + // This is not a mistake, Microsoft Edge bug.
    "Path:ssml\r\n\r\n" +
    `${ssml}`
  );
}

interface BoundaryChunk {
  type: "WordBoundary" | "SentenceBoundary";
  offset: number;
  duration: number;
  text: string;
}

export interface CommunicateOptions {
  /** Rate modifier, e.g. `+0%`. */
  rate?: string;
  /** Volume modifier, e.g. `+0%`. */
  volume?: string;
  /** Pitch modifier, e.g. `+0Hz`. */
  pitch?: string;
  /** Boundary metadata type to request. */
  boundary?: Boundary;
  /** Connect timeout in seconds. */
  connectTimeout?: number;
  /** Receive timeout in seconds. */
  receiveTimeout?: number;
  /** Extra options passed to the `ws` WebSocket constructor. */
  wsOptions?: WebSocket.ClientOptions | Record<string, unknown>;
}

interface CommunicateState {
  partialText: Buffer;
  offsetCompensation: number;
  lastDurationOffset: number;
  streamWasCalled: boolean;
  chunkAudioBytes: number;
  cumulativeAudioBytes: number;
}

/**
 * Communicate with the service.
 */
export class Communicate {
  ttsConfig: TTSConfig;
  texts: Buffer[];
  connectTimeout: number;
  receiveTimeout: number;
  wsOptions: WebSocket.ClientOptions | Record<string, unknown>;

  #state: CommunicateState = {
    partialText: Buffer.alloc(0),
    offsetCompensation: 0,
    lastDurationOffset: 0,
    streamWasCalled: false,
    chunkAudioBytes: 0,
    cumulativeAudioBytes: 0,
  };

  /**
   * Communicate with the service.
   *
   * @param text The text to synthesize.
   * @param voice The voice to use.
   * @param options Additional options.
   */
  constructor(
    text: string,
    voice: string = DEFAULT_VOICE,
    options: CommunicateOptions = {},
  ) {
    const {
      rate = "+0%",
      volume = "+0%",
      pitch = "+0Hz",
      boundary = "SentenceBoundary",
      connectTimeout = 10,
      receiveTimeout = 60,
      wsOptions = {},
    } = options;

    // Validate TTS settings and store the TTSConfig object.
    this.ttsConfig = new TTSConfig(voice, rate, volume, pitch, boundary);

    // Validate the text parameter.
    if (typeof text !== "string") {
      throw new TypeError("text must be str");
    }

    // Split the text into multiple strings and store them.
    this.texts = [
      ...splitTextByByteLength(
        xmlEscape(removeIncompatibleCharacters(text)),
        4096,
      ),
    ];

    // Validate the timeout parameters.
    if (typeof connectTimeout !== "number") {
      throw new TypeError("connect_timeout must be int");
    }
    if (typeof receiveTimeout !== "number") {
      throw new TypeError("receive_timeout must be int");
    }
    this.connectTimeout = connectTimeout;
    this.receiveTimeout = receiveTimeout;
    this.wsOptions = wsOptions;
  }

  #parseMetadata(data: Buffer): BoundaryChunk {
    const doc = JSON.parse(data.toString("utf-8")) as {
      Metadata: Array<{
        Type: string;
        Data: { Offset: number; Duration: number; text: { Text: string } };
      }>;
    };
    for (const metaObj of doc.Metadata) {
      const metaType = metaObj.Type;
      if (metaType === "WordBoundary" || metaType === "SentenceBoundary") {
        const currentOffset =
          metaObj.Data.Offset + this.#state.offsetCompensation;
        const currentDuration = metaObj.Data.Duration;
        return {
          type: metaType,
          offset: currentOffset,
          duration: currentDuration,
          text: xmlUnescape(metaObj.Data.text.Text),
        };
      }
      if (metaType === "SessionEnd") {
        continue;
      }
      throw new UnknownResponse(`Unknown metadata type: ${metaType}`);
    }
    throw new UnexpectedResponse("No WordBoundary metadata found");
  }

  #compensateOffset(): void {
    /**
     * Update inter-chunk offset_compensation from cumulative CBR audio bytes.
     *
     * The output format is audio-24khz-48kbitrate-mono-mp3 (48 kbps CBR).
     * For any CBR stream the byte-to-tick conversion is exact integer
     * arithmetic:  ticks = total_bytes * 8 * 10_000_000 // 48_000.
     *
     * This replaces the previous metadata-based accumulation which drifted
     * on long texts due to variable AI silence and Microsoft's integer
     * overflow in reported offsets.
     */
    this.#state.cumulativeAudioBytes += this.#state.chunkAudioBytes;
    this.#state.offsetCompensation = Math.floor(
      (this.#state.cumulativeAudioBytes * 8 * TICKS_PER_SECOND) /
        MP3_BITRATE_BPS,
    );
    this.#state.chunkAudioBytes = 0;
  }

  async *#stream(): AsyncGenerator<TTSChunk> {
    /** Sends the command request to the service. */
    const sendCommandRequest = (websocket: WebSocket): void => {
      const wordBoundary = this.ttsConfig.boundary === "WordBoundary";
      const wd = wordBoundary ? "true" : "false";
      const sq = wordBoundary ? "false" : "true";
      websocket.send(
        `X-Timestamp:${dateToString()}\r\n` +
          "Content-Type:application/json; charset=utf-8\r\n" +
          "Path:speech.config\r\n\r\n" +
          '{"context":{"synthesis":{"audio":{"metadataoptions":{' +
          `"sentenceBoundaryEnabled":"${sq}","wordBoundaryEnabled":"${wd}"` +
          "}," +
          '"outputFormat":"audio-24khz-48kbitrate-mono-mp3"' +
          "}}}}\r\n",
      );
    };

    /** Sends the SSML request to the service. */
    const sendSSMLRequest = (websocket: WebSocket): void => {
      websocket.send(
        ssmlHeadersPlusData(
          connectId(),
          dateToString(),
          mkssml(this.ttsConfig, this.#state.partialText),
        ),
      );
    };

    // audioWasReceived indicates whether we have received audio data
    // from the websocket. This is so we can raise an exception if we
    // don't receive any audio data.
    let audioWasReceived = false;

    // Create a new connection to the service.
    const url =
      `${WSS_URL}&ConnectionId=${connectId()}` +
      `&Sec-MS-GEC=${DRM.generateSecMsGec()}` +
      `&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}`;
    const websocket = new WebSocket(url, {
      headers: DRM.headersWithMuid(WSS_HEADERS),
      handshakeTimeout: this.connectTimeout * 1000,
      ...this.wsOptions,
    });

    const messages = wsMessages(websocket);
    try {
      await messages.open;
      sendCommandRequest(websocket);
      sendSSMLRequest(websocket);

      for await (const received of messages) {
        if (typeof received === "string") {
          const encodedData = Buffer.from(received, "utf-8");
          const [parameters, data] = getHeadersAndData(
            encodedData,
            encodedData.indexOf("\r\n\r\n"),
          );

          const path = parameters.get("Path");
          if (path === "audio.metadata") {
            // Parse the metadata and yield it.
            const parsedMetadata = this.#parseMetadata(data);
            yield parsedMetadata;

            // Update the last duration offset for use by the next SSML request.
            this.#state.lastDurationOffset =
              parsedMetadata.offset + parsedMetadata.duration;
          } else if (path === "turn.end") {
            // Compute inter-chunk offset from actual CBR
            // audio bytes (see #compensateOffset).
            this.#compensateOffset();
            break;
          } else if (path !== "response" && path !== "turn.start") {
            throw new UnknownResponse("Unknown path received");
          }
        } else {
          // Message is too short to contain header length.
          if (received.length < 2) {
            throw new UnexpectedResponse(
              "We received a binary message, but it is missing the header length.",
            );
          }

          // The first two bytes of the binary message contain the header length.
          const headerLength = received.readUInt16BE(0);
          if (headerLength > received.length) {
            throw new UnexpectedResponse(
              "The header length is greater than the length of the data.",
            );
          }

          // Parse the headers and data from the binary message.
          const [parameters, data] = getHeadersAndData(
            received,
            headerLength,
          );

          // Check if the path is audio.
          if (parameters.get("Path") !== "audio") {
            throw new UnexpectedResponse(
              "Received binary message, but the path is not audio.",
            );
          }

          // At termination of the stream, the service sends a binary message
          // with no Content-Type; this is expected. What is not expected is for
          // an audio stream to be sent with no data.
          const contentType = parameters.get("Content-Type");
          if (contentType !== "audio/mpeg" && contentType !== undefined) {
            throw new UnexpectedResponse(
              "Received binary message, but with an unexpected Content-Type.",
            );
          }

          // We only allow no Content-Type if there is no data.
          if (contentType === undefined) {
            if (data.length === 0) {
              continue;
            }

            // If the data is not empty, then we need to raise an exception.
            throw new UnexpectedResponse(
              "Received binary message with no Content-Type, but with data.",
            );
          }

          // If the data is empty now, then we need to raise an exception.
          if (data.length === 0) {
            throw new UnexpectedResponse(
              "Received binary message, but it is missing the audio data.",
            );
          }

          // Yield the audio data and count bytes for offset compensation.
          audioWasReceived = true;
          this.#state.chunkAudioBytes += data.length;
          yield { type: "audio", data: new Uint8Array(data) };
        }
      }

      if (!audioWasReceived) {
        throw new NoAudioReceived(
          "No audio was received. Please verify that your parameters are correct.",
        );
      }
    } finally {
      messages.close();
    }
  }

  /**
   * Streams audio and metadata from the service.
   *
   * @throws NoAudioReceived If no audio is received from the service.
   * @throws UnexpectedResponse If the response from the service is unexpected.
   * @throws UnknownResponse If the response from the service is unknown.
   * @throws WebSocketError If there is an error with the websocket.
   */
  async *stream(): AsyncGenerator<TTSChunk> {
    // Check if stream was called before.
    if (this.#state.streamWasCalled) {
      throw new Error("stream can only be called once.");
    }
    this.#state.streamWasCalled = true;

    // Stream the audio and metadata from the service.
    for (const partialText of this.texts) {
      this.#state.partialText = partialText;
      this.#state.chunkAudioBytes = 0;
      yield* this.#stream();
    }
  }

  /**
   * Save the audio and metadata to the specified files.
   *
   * @param audioFname Path to save the audio to.
   * @param metadataFname Optional path to save the WordBoundary/SentenceBoundary
   *                      metadata to (one JSON object per line).
   */
  async save(audioFname: string, metadataFname?: string): Promise<void> {
    const audioStream = createWriteStream(audioFname);
    const metadataLines: string[] = [];

    try {
      for await (const message of this.stream()) {
        if (message.type === "audio") {
          if (!audioStream.write(Buffer.from(message.data))) {
            await onceDrain(audioStream);
          }
        } else {
          metadataLines.push(JSON.stringify(message));
        }
      }
    } finally {
      audioStream.end();
      await new Promise<void>((resolve) => audioStream.on("close", resolve));
    }

    if (metadataFname != null) {
      const { writeFile } = await import("node:fs/promises");
      await writeFile(
        metadataFname,
        metadataLines.join("\n") + (metadataLines.length > 0 ? "\n" : ""),
      );
    }
  }
}

function onceDrain(stream: Writable): Promise<void> {
  return new Promise((resolve) => stream.once("drain", resolve));
}

interface WsMessageStream extends AsyncGenerator<string | Buffer> {
  open: Promise<void>;
  close(): void;
}

function wsMessages(websocket: WebSocket): WsMessageStream {
  const queue: (string | Buffer)[] = [];
  let waker: (() => void) | null = null;
  let finished = false;
  let failure: Error | null = null;

  const wake = (): void => {
    const w = waker;
    waker = null;
    w?.();
  };

  const openPromise = new Promise<void>((resolve, reject) => {
    websocket.once("open", () => resolve());
    websocket.once("error", (err: Error) => reject(err));
    websocket.once("unexpected-response", (_req: unknown, res: { statusCode?: number }) =>
      reject(new WebSocketError(`Unexpected response: ${res.statusCode ?? "?"}`)),
    );
  });

  websocket.on("message", (data: Buffer, isBinary: boolean) => {
    queue.push(isBinary ? Buffer.from(data) : data.toString("utf-8"));
    wake();
  });
  websocket.on("close", () => {
    finished = true;
    wake();
  });
  websocket.on("error", (err: Error) => {
    failure = new WebSocketError(err.message);
    finished = true;
    wake();
  });
  websocket.on("unexpected-response", (_req: unknown, res: { statusCode?: number }) => {
    failure = new WebSocketError(`Unexpected response: ${res.statusCode ?? "?"}`);
    finished = true;
    wake();
  });

  const generator = (async function* (): AsyncGenerator<string | Buffer> {
    while (true) {
      while (queue.length === 0 && !finished) {
        await new Promise<void>((resolve) => {
          waker = resolve;
        });
      }
      if (failure != null) {
        throw failure;
      }
      if (queue.length === 0) {
        return;
      }
      yield queue.shift()!;
    }
  })();

  return {
    ...generator,
    open: openPromise,
    close(): void {
      finished = true;
      wake();
      try {
        websocket.close();
      } catch {
        // already closed
      }
      websocket.terminate();
    },
  };
}
