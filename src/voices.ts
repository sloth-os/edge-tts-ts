/**
 * This module contains functions to list all available voices and a class to
 * find the correct voice based on their attributes.
 */

import { SEC_MS_GEC_VERSION, VOICE_HEADERS, VOICE_LIST } from "./constants.js";
import { DRM } from "./drm.js";
import type { Voice, VoicesManagerFind, VoicesManagerVoice } from "./dataClasses.js";

export interface ListVoicesOptions {
  /** An AbortSignal to cancel the request. */
  signal?: AbortSignal;
}

/**
 * List all available voices and their attributes.
 *
 * This pulls data from the URL used by Microsoft Edge to return a list of
 * all available voices.
 *
 * @returns A list of voices and their attributes.
 */
export async function listVoices(
  options: ListVoicesOptions = {},
): Promise<Voice[]> {
  const url =
    `${VOICE_LIST}&Sec-MS-GEC=${DRM.generateSecMsGec()}` +
    `&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}`;
  let response = await fetch(url, {
    headers: DRM.headersWithMuid(VOICE_HEADERS),
    signal: options.signal,
  });
  if (response.status === 403) {
    // Clock skew: adjust and retry once.
    DRM.handleClientResponseError(response.headers.get("Date"));
    response = await fetch(url, {
      headers: DRM.headersWithMuid(VOICE_HEADERS),
      signal: options.signal,
    });
  }
  if (!response.ok) {
    throw new Error(`Failed to fetch voice list: ${response.status}`);
  }
  const data = (await response.json()) as Record<string, unknown>[];
  for (const voice of data) {
    if (!("VoiceTag" in voice)) {
      voice.VoiceTag = {};
    }
    const tag = voice.VoiceTag as Record<string, unknown>;
    if (!("ContentCategories" in tag)) {
      tag.ContentCategories = [];
    }
    if (!("VoicePersonalities" in tag)) {
      tag.VoicePersonalities = [];
    }
  }
  return data as unknown as Voice[];
}

/**
 * A class to find the correct voice based on their attributes.
 */
export class VoicesManager {
  voices: VoicesManagerVoice[] = [];
  calledCreate = false;

  /**
   * Creates a VoicesManager object and populates it with all available voices.
   */
  static async create(
    customVoices?: Voice[] | null,
  ): Promise<VoicesManager> {
    const self = new VoicesManager();
    const voices = customVoices == null ? await listVoices() : customVoices;
    self.voices = voices.map((voice) => ({
      ...voice,
      Language: voice.Locale.split("-")[0],
    }));
    self.calledCreate = true;
    return self;
  }

  /**
   * Finds all matching voices based on the provided attributes.
   */
  find(kwargs: VoicesManagerFind): VoicesManagerVoice[] {
    if (!this.calledCreate) {
      throw new Error(
        "VoicesManager.find() called before VoicesManager.create()",
      );
    }
    return this.voices.filter((voice) =>
      Object.entries(kwargs).every(([key, value]) => (voice as unknown as Record<string, unknown>)[key] === value),
    );
  }
}
