/**
 * edge-tts synthesis worker for the batch synthesis service.
 *
 * Bridges the Azure batch synthesis JSON contract to the edge-tts
 * ``Communicate`` API: SSML is passed through (with prosody overrides from
 * ``synthesisConfig`` injected into the first voice element), PlainText is
 * wrapped in edge-tts's own SSML template, and boundary metadata is
 * collected in Azure's JSON formats (``[nnnn].word.json`` /
 * ``[nnnn].sentence.json``).
 */

import * as crypto from "node:crypto";
import { Communicate } from "../communicate.js";
import * as audio from "./audio.js";
import { ticksToMs } from "./audio.js";
import type { BatchSynthesisConfig, InputKind } from "./schemas.js";

export type Prosody = Record<string, string>;

/**
 * Raised when a single input fails to synthesize.
 */
export class SynthesisError extends Error {
  code: string;
  message: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.message = message;
  }

  toDict(): { code: string; message: string } {
    return { code: this.code, message: this.message };
  }
}

/**
 * Normalize an Azure prosody string to the edge-tts format.
 *
 * Azure accepts both relative (``+10%``, ``-5Hz``) and absolute-ish
 * values; edge-tts requires a signed value with an explicit ``+`` for
 * positives.
 */
export function normalizeProsody(value: string, name: string): string {
  value = String(value).trim();
  if (value === "") {
    throw new SynthesisError("BadRequest", `The ${name} value '${value}' is invalid.`);
  }
  if (value.startsWith("+") || value.startsWith("-")) {
    return value;
  }
  // Bare numbers ("10%", "5Hz") are treated as increases.
  return `+${value}`;
}

/**
 * Extract validated prosody overrides from the synthesis config.
 */
export function prosodyFromConfig(
  configObj: BatchSynthesisConfig | null,
): Prosody {
  if (configObj === null) {
    return {};
  }
  const prosody: Prosody = {};
  for (const name of ["rate", "pitch", "volume"] as const) {
    const value = configObj[name];
    if (value == null) {
      continue;
    }
    try {
      prosody[name] = normalizeProsody(String(value), name);
    } catch {
      throw new SynthesisError(
        "BadRequest",
        `The synthesisConfig.${name} value '${value}' is invalid.`,
      );
    }
  }
  return prosody;
}

const VOICE_NAME_RE = /<voice\b[^>]*\bname\s*=\s*["']([^"']+)["']/i;

/**
 * Return the first voice name declared in an SSML document.
 */
export function extractVoiceFromSsml(ssml: string): string | null {
  const match = VOICE_NAME_RE.exec(ssml);
  return match === null ? null : match[1]!;
}

/**
 * Insert a prosody element carrying synthesisConfig overrides.
 *
 * The overrides are wrapped around the *content* of the first voice
 * element. Any existing prosody on that voice would remain nested and
 * take precedence in edge-tts, which is the same precedence Azure
 * applies for explicit SSML over synthesisConfig.
 */
export function injectProsody(ssml: string, prosody: Prosody): string {
  if (Object.keys(prosody).length === 0) {
    return ssml;
  }
  const attrs = Object.entries(prosody)
    .map(([k, v]) => `${k}="${v}"`)
    .join(" ");
  const openTag = `<prosody ${attrs}>`;
  const closeTag = "</prosody>";
  const voiceRe = /(<voice\b[^>]*>)([\s\S]*?)(<\/voice>)/i;
  return ssml.replace(voiceRe, (_m, g1: string, g2: string, g3: string) =>
    g1 + openTag + g2 + closeTag + g3,
  );
}

/**
 * Extract the spoken text content from an SSML document.
 *
 * Not valid XML is treated as plain text (edge-tts will escape it inside
 * its own SSML template).
 */
export function extractTextFromSsml(ssml: string): string {
  const textRe = />([^<]+)</g;
  // Fast path: if the string does not look like XML, return as-is.
  if (!ssml.includes("<")) {
    return ssml;
  }
  try {
    let out = "";
    // Strip all tags, keeping their inner text.
    for (const match of ssml.matchAll(textRe)) {
      out += match[1] ?? "";
    }
    // Also account for text after the last '>' when there is no trailing tag.
    const lastGt = ssml.lastIndexOf(">");
    if (lastGt !== -1 && lastGt + 1 < ssml.length) {
      out += ssml.slice(lastGt + 1);
    }
    return out;
  } catch {
    return ssml;
  }
}

export interface SynthesisArtifacts {
  audio: Buffer;
  sizeInBytes: number;
  durationInMilliseconds: number;
  word: string;
  sentence: string;
}

export interface SynthesizeOneResult {
  mp3: Buffer;
  wordJson: Array<{ Text: string; AudioOffset: number; Duration: number }>;
  sentenceJson: Array<{ Text: string; AudioOffset: number; Duration: number }>;
}

/**
 * Synthesize one input and return (mp3_bytes, word_json, sentence_json).
 *
 * Boundary entries use the Azure format:
 * ``{"Text": str, "AudioOffset": int_ms, "Duration": int_ms}``.
 */
export async function synthesizeOne(
  content: string,
  options: {
    inputKind: InputKind;
    voice: string;
    prosody?: Prosody;
    wordBoundary?: boolean;
    sentenceBoundary?: boolean;
  },
): Promise<SynthesizeOneResult> {
  const {
    inputKind,
    voice,
    prosody = {},
    wordBoundary = false,
    sentenceBoundary = false,
  } = options;

  let boundary: "WordBoundary" | "SentenceBoundary" | null = null;
  if (wordBoundary) {
    boundary = "WordBoundary";
  } else if (sentenceBoundary) {
    boundary = "SentenceBoundary";
  }

  let effectiveContent = content;
  let text = content;
  let effectiveVoice = voice;

  if (inputKind === "SSML") {
    const ssmlText = extractTextFromSsml(content);
    text = ssmlText.trim() !== "" ? ssmlText : content;
    // Prosody overrides for SSML input are injected into the document.
    if (Object.keys(prosody).length > 0) {
      effectiveContent = injectProsody(content, prosody);
    }
    effectiveVoice =
      voice || extractVoiceFromSsml(effectiveContent) || "";
  }

  const trimmed = text.trim();
  text = trimmed === "" ? " " : trimmed;

  if (effectiveVoice === "") {
    throw new SynthesisError(
      "BadRequest",
      "The synthesisConfig.voice property is required.",
    );
  }

  const ttsOptions: Record<string, unknown> = {
    ...(inputKind === "SSML" ? {} : prosody),
  };
  if (boundary !== null) {
    ttsOptions.boundary = boundary;
  }

  const tts = new Communicate(text, effectiveVoice, ttsOptions);

  const audioChunks: Buffer[] = [];
  const boundaries: Array<{ Text: string; AudioOffset: number; Duration: number }> = [];
  for await (const chunk of tts.stream()) {
    if (chunk.type === "audio") {
      audioChunks.push(Buffer.from(chunk.data));
    } else if (boundary !== null && chunk.type === boundary) {
      boundaries.push({
        Text: chunk.text,
        AudioOffset: ticksToMs(chunk.offset),
        Duration: ticksToMs(chunk.duration),
      });
    }
  }

  if (audioChunks.length === 0) {
    throw new SynthesisError(
      "InternalServerError",
      "No audio was received from edge-tts.",
    );
  }

  const mp3 = Buffer.concat(audioChunks);
  if (boundary === "WordBoundary") {
    return { mp3, wordJson: boundaries, sentenceJson: [] };
  }
  return { mp3, wordJson: [], sentenceJson: boundaries };
}

/**
 * Return the edge-tts voice list (used for voice validation).
 */
export async function gatherVoices(): Promise<Record<string, unknown>[]> {
  const { listVoices } = await import("../voices.js");
  return (await listVoices()) as unknown as Record<string, unknown>[];
}

/**
 * Unique id for a synthesis sub-request (debug info).
 */
export function connectId(): string {
  return crypto.randomUUID();
}
