/**
 * SubMaker module is used to generate subtitles from WordBoundary and
 * SentenceBoundary events.
 */

import { compose, type Subtitle } from "./srtComposer.js";
import type { TTSChunk } from "./dataClasses.js";

/**
 * SubMaker is used to generate subtitles from WordBoundary and
 * SentenceBoundary messages.
 */
export class SubMaker {
  cues: Subtitle[] = [];
  #type: "WordBoundary" | "SentenceBoundary" | null = null;

  /**
   * Feed a WordBoundary or SentenceBoundary message to the SubMaker object.
   *
   * @param msg The WordBoundary or SentenceBoundary message.
   * @throws ValueError If the message type is invalid.
   */
  feed(msg: TTSChunk): void {
    if (msg.type !== "WordBoundary" && msg.type !== "SentenceBoundary") {
      throw new Error(
        "Invalid message type, expected 'WordBoundary' or 'SentenceBoundary'.",
      );
    }

    if (this.#type == null) {
      this.#type = msg.type;
    } else if (this.#type !== msg.type) {
      throw new Error(`Expected message type '${this.#type}', but got '${msg.type}'.`);
    }

    this.cues.push({
      index: this.cues.length + 1,
      // 100-ns ticks to microseconds, then to milliseconds
      start: msg.offset / 10 / 1000,
      end: (msg.offset + msg.duration) / 10 / 1000,
      content: msg.text,
    });
  }

  /**
   * Get the SRT formatted subtitles from the SubMaker object.
   *
   * @returns The SRT formatted subtitles.
   */
  getSrt(): string {
    return compose(this.cues);
  }

  toString(): string {
    return this.getSrt();
  }
}
