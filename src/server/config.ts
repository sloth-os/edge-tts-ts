/** Shared configuration for the edge-tts-api service. */

import os from "node:os";
import path from "node:path";

export interface ServerConfig {
  host: string;
  port: number;
  concurrency: number;
  outputDir: string;
  tmpDir: string;
  baseUrl?: string;
}

export const values: ServerConfig = {
  host: process.env.EDGE_TTS_API_HOST ?? "127.0.0.1",
  port: Number(process.env.EDGE_TTS_API_PORT ?? "8000"),
  concurrency: Number(process.env.EDGE_TTS_API_CONCURRENCY ?? "4"),
  outputDir: process.env.EDGE_TTS_API_OUTPUT_DIR ?? "output",
  tmpDir:
    process.env.EDGE_TTS_API_TMP_DIR ?? path.join(os.tmpdir(), "edge-tts-api"),
  baseUrl: process.env.EDGE_TTS_API_BASE_URL,
};

/** Load configuration, applying overrides (used by the CLI). */
export function loadConfig(overrides: Partial<ServerConfig> = {}): void {
  Object.assign(values, overrides);
  if (process.env.EDGE_TTS_API_HOST != null && overrides.host == null) {
    values.host = process.env.EDGE_TTS_API_HOST;
  }
  if (process.env.EDGE_TTS_API_PORT != null && overrides.port == null) {
    values.port = Number(process.env.EDGE_TTS_API_PORT);
  }
}

/** Maximum JSON payload size accepted by the Azure batch synthesis API. */
export const MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;

/** The Azure API supports up to 10000 inputs per job. */
export const MAX_INPUTS = 10000;

/**
 * Supported api-version values. The service implements the 2024-04-01
 * (GA) Azure batch synthesis API shape.
 */
export const SUPPORTED_API_VERSIONS = ["2024-04-01"] as const;

/**
 * Default output format used when the requested one is unsupported.
 * edge-tts always synthesizes audio-24khz-48kbitrate-mono-mp3; the service
 * transcodes to the requested format afterwards.
 */
export const EDGE_NATIVE_FORMAT = "audio-24khz-48kbitrate-mono-mp3";
export const DEFAULT_OUTPUT_FORMAT = "riff-24khz-16bit-mono-pcm";
