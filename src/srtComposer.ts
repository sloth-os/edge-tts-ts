/**
 * A tiny library for composing SRT files.
 *
 * Based on https://github.com/cdown/srt with parsing, subtitle modifying
 * functionality and Python 2 support removed. This is because of
 * https://github.com/rany2/edge-tts/issues/383.
 *
 * Copyright (c) 2014-2023 Christopher Down
 * Copyright (c) 2025- rany <rany@riseup.net>
 *
 * This file is licensed under the MIT License (MIT).
 * See the LICENSE-MIT file for details.
 */

export interface Subtitle {
  /** The SRT index for this subtitle. */
  index: number | null;
  /** The time that the subtitle should start being shown, in milliseconds. */
  start: number;
  /** The time that the subtitle should stop being shown, in milliseconds. */
  end: number;
  /**
   * The subtitle content. Should not contain OS-specific
   * line separators, only \n.
   */
  content: string;
}

const MULTI_WS_REGEX = /\n\n+/;

/**
 * Remove illegal content from a content block. Illegal content includes:
 *
 * * Blank lines
 * * Starting or ending with a blank line
 *
 * @param content The content to make legal.
 * @returns The legalised content.
 */
export function makeLegalContent(content: string): string {
  // Optimisation: Usually the content we get is legally valid. Do a quick
  // check to see if we really need to do anything here. This saves time from
  // generating legal_content by about 50%.
  if (content && content[0] !== "\n" && !content.includes("\n\n")) {
    return content;
  }
  return content.replace(/^[\n]+|[\n]+$/g, "").replaceAll(MULTI_WS_REGEX, "\n");
}

/**
 * Convert a time in milliseconds to an SRT timestamp.
 *
 * @param ms The time in milliseconds.
 * @returns The timestamp in SRT format.
 */
export function msToSrtTimestamp(ms: number): string {
  const msecs = Math.floor(ms % 1000);
  const totalSeconds = Math.floor(ms / 1000);
  const secs = totalSeconds % 60;
  const mins = Math.floor(totalSeconds / 60) % 60;
  const hrs = Math.floor(totalSeconds / 3600);
  const pad = (n: number, w: number) => String(n).padStart(w, "0");
  return `${pad(hrs, 2)}:${pad(mins, 2)}:${pad(secs, 2)},${pad(msecs, 3)}`;
}

/**
 * Convert the current subtitle to an SRT block.
 *
 * @param subtitle The subtitle to convert.
 * @param eol The end of line string to use (default "\n").
 * @returns The metadata of the current subtitle as an SRT formatted subtitle block.
 */
export function subtitleToSrt(subtitle: Subtitle, eol?: string): string {
  let outputContent = makeLegalContent(subtitle.content);

  if (eol == null) {
    eol = "\n";
  } else if (eol !== "\n") {
    outputContent = outputContent.replaceAll("\n", eol);
  }

  return (
    `${subtitle.index ?? 0}${eol}` +
    `${msToSrtTimestamp(subtitle.start)} --> ${msToSrtTimestamp(subtitle.end)}${eol}` +
    `${outputContent}${eol}${eol}`
  );
}

/**
 * Reorder subtitles to be sorted by start time order, and rewrite the indexes
 * to be in that same order.
 *
 * If skip=true, subtitles will also be skipped if they are considered not to
 * be useful. Currently, the conditions to be considered "not useful" are as
 * follows:
 *
 * - Content is empty, or only whitespace
 * - The start time is negative
 * - The start time is equal to or later than the end time
 *
 * @param subtitles Subtitle objects in any order.
 * @param startIndex The index to start from.
 * @param skip Whether to skip subtitles considered not useful.
 * @returns The sorted subtitles.
 */
export function* sortAndReindex(
  subtitles: Iterable<Subtitle>,
  startIndex = 1,
  skip = true,
): Generator<Subtitle> {
  const sorted = [...subtitles].sort((a, b) => a.start - b.start || a.end - b.end);
  let skippedSubs = 0;
  let subNum = startIndex;
  for (const subtitle of sorted) {
    if (skip) {
      if (
        !subtitle.content.trim() ||
        subtitle.start < 0 ||
        subtitle.start >= subtitle.end
      ) {
        skippedSubs += 1;
        continue;
      }
    }
    yield { ...subtitle, index: subNum - skippedSubs };
    subNum += 1;
  }
}

/**
 * Convert an iterator of Subtitle objects to a string of joined SRT blocks.
 *
 * @param subtitles The subtitles to convert to SRT blocks.
 * @param reindex Whether to reindex subtitles based on start time.
 * @param startIndex If reindexing, the index to start reindexing from.
 * @param eol The end of line string to use (default "\n").
 * @returns A single SRT formatted string, with each input Subtitle represented
 *          as an SRT block.
 */
export function compose(
  subtitles: Iterable<Subtitle>,
  reindex = true,
  startIndex = 1,
  eol?: string,
): string {
  const iterable = reindex ? sortAndReindex(subtitles, startIndex) : subtitles;
  return [...iterable].map((s) => subtitleToSrt(s, eol)).join("");
}
