/**
 * Result ZIP builder for the batch synthesis service.
 *
 * Produces the ZIP layout of the Azure batch synthesis API: numbered audio
 * files (`0001.wav`), a `summary.json`, and optional boundary files
 * (`0001.word.json`, `0001.sentence.json`) plus `0001.debug.json`.
 */

import { defaultExtension } from "./audio.js";

interface SummaryResult {
  contents: string[];
  status: string;
  audioFileName: string;
  properties: Record<string, unknown>;
}

/**
 * Build the Azure-format summary.json object.
 */
export function buildSummary(args: {
  jobId: string;
  internalId: string;
  status: string;
  inputContents: string[];
  results: Array<{
    status: string;
    sizeInBytes?: number;
    durationInMilliseconds?: number;
    error?: unknown;
  }>;
  concatenateResult: boolean;
  extension: string;
}): Record<string, unknown> {
  const formatted: SummaryResult[] = [];
  args.results.forEach((result, index) => {
    const audioFileName = args.concatenateResult
      ? `0001${args.extension}`
      : `${String(index + 1).padStart(4, "0")}${args.extension}`;
    const entry: SummaryResult = {
      contents:
        index < args.inputContents.length ? [args.inputContents[index]!] : [],
      status: result.status,
      audioFileName,
      properties:
        result.status === "Succeeded"
          ? {
              sizeInBytes: String(result.sizeInBytes ?? 0),
              durationInMilliseconds: String(result.durationInMilliseconds ?? 0),
            }
          : { error: result.error ?? {} },
    };
    formatted.push(entry);
  });
  return {
    jobID: args.internalId,
    status: args.status,
    results: formatted,
  };
}

interface ZipEntry {
  name: string;
  data: Buffer | string;
}

/**
 * Assemble the results ZIP archive entries (uncompressed, STORE method is
 * handled by the writer in app.ts which uses zlib deflate).
 *
 * audioFiles: one encoded audio buffer per input (or a single buffer
 * when concatenateResult is true).
 */
export function buildZipEntries(args: {
  outputFormat: string;
  concatenateResult: boolean;
  audioFiles: Buffer[];
  wordFiles: string[];
  sentenceFiles: string[];
  summary: Record<string, unknown>;
  debugInfo: unknown[];
  syntheses: unknown[];
}): ZipEntry[] {
  const extension = defaultExtension(args.outputFormat);
  const entries: ZipEntry[] = [];

  const entryName = (index: number, suffix: string): string => {
    const number = args.concatenateResult ? 1 : index + 1;
    return `${String(number).padStart(4, "0")}${suffix}`;
  };

  args.audioFiles.forEach((audioBytes, index) => {
    entries.push({ name: entryName(index, extension), data: audioBytes });
  });

  args.wordFiles.forEach((text, index) => {
    if (text) {
      entries.push({ name: entryName(index, ".word.json"), data: text });
    }
  });

  args.sentenceFiles.forEach((text, index) => {
    if (text) {
      entries.push({ name: entryName(index, ".sentence.json"), data: text });
    }
  });

  args.syntheses.forEach((synthesis, index) => {
    entries.push({
      name: entryName(index, ".debug.json"),
      data: JSON.stringify(synthesis, null, 2),
    });
  });

  entries.push({
    name: "summary.json",
    data: JSON.stringify(args.summary, null, 2),
  });

  // Duplicate the summary at the root name Azure also exposes.
  entries.push({
    name: "debug.json",
    data: JSON.stringify(args.debugInfo, null, 2),
  });

  return entries;
}
