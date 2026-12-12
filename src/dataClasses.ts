/** Data models for edge-tts. */

import { EdgeTTSException } from "./exceptions.js";

export type Boundary = "WordBoundary" | "SentenceBoundary";

export class TTSConfig {
  voice: string;
  rate: string;
  volume: string;
  pitch: string;
  boundary: Boundary;

  /**
   * Represents the internal TTS configuration for edge-tts's Communicate class.
   *
   * @param voice The voice to use.
   * @param rate The rate modifier.
   * @param volume The volume modifier.
   * @param pitch The pitch modifier.
   * @param boundary The boundary type.
   */
  constructor(
    voice: string,
    rate: string,
    volume: string,
    pitch: string,
    boundary: Boundary,
  ) {
    // Possible values for voice are:
    // - Microsoft Server Speech Text to Speech Voice (cy-GB, NiaNeural)
    // - cy-GB-NiaNeural
    // - fil-PH-AngeloNeural
    // Always send the first variant as that is what Microsoft Edge does.
    if (typeof voice !== "string") {
      throw new TypeError("voice must be str");
    }
    const match = voice.match(/^([a-z]{2,})-([A-Z]{2,})-(.+Neural)$/);
    if (match !== null) {
      let region = match[2];
      let name = match[3];
      if (name.includes("-")) {
        region = `${region}-${name.slice(0, name.indexOf("-"))}`;
        name = name.slice(name.indexOf("-") + 1);
      }
      this.voice =
        "Microsoft Server Speech Text to Speech Voice" +
        ` (${match[1]}-${region}, ${name})`;
    } else {
      this.voice = voice;
    }

    this.voice = TTSConfig.validateStringParam(
      "voice",
      this.voice,
      /^Microsoft Server Speech Text to Speech Voice \(.+,.+\)$/,
    );
    this.rate = TTSConfig.validateStringParam("rate", rate, /^[+-]\d+%$/);
    this.volume = TTSConfig.validateStringParam("volume", volume, /^[+-]\d+%$/);
    this.pitch = TTSConfig.validateStringParam("pitch", pitch, /^[+-]\d+Hz$/);
    this.boundary = boundary;

    if (this.boundary !== "WordBoundary" && this.boundary !== "SentenceBoundary") {
      throw new EdgeTTSException(
        `Invalid boundary '${this.boundary}'.`,
      );
    }
  }

  /**
   * Validates the given string parameter based on type and pattern.
   *
   * @param paramName The name of the parameter.
   * @param paramValue The value of the parameter.
   * @param pattern The pattern to validate the parameter against.
   * @returns The validated parameter.
   */
  static validateStringParam(
    paramName: string,
    paramValue: string,
    pattern: RegExp,
  ): string {
    if (typeof paramValue !== "string") {
      throw new TypeError(`${paramName} must be str`);
    }
    if (!pattern.test(paramValue)) {
      throw new EdgeTTSException(`Invalid ${paramName} '${paramValue}'.`);
    }
    return paramValue;
  }
}

/** TTS chunk data. */
export type TTSChunk =
  | {
      type: "audio";
      /** Raw audio data bytes (only for audio). */
      data: Uint8Array;
    }
  | {
      type: "WordBoundary" | "SentenceBoundary";
      /** Duration in 100-nanosecond ticks (only for boundaries). */
      duration: number;
      /** Offset in 100-nanosecond ticks (only for boundaries). */
      offset: number;
      /** The text of the boundary (only for boundaries). */
      text: string;
    };

/** VoiceTag data. */
export interface VoiceTag {
  ContentCategories: string[];
  VoicePersonalities: string[];
}

/** Voice data. */
export interface Voice {
  Name: string;
  ShortName: string;
  Gender: "Female" | "Male";
  Locale: string;
  SuggestedCodec: string;
  FriendlyName: string;
  Status: "Deprecated" | "GA" | "Preview";
  VoiceTag: VoiceTag;
}

/** Voice data for VoicesManager. */
export interface VoicesManagerVoice extends Voice {
  Language: string;
}

export interface VoicesManagerFind {
  Gender?: "Female" | "Male";
  Locale?: string;
  Language?: string;
}
