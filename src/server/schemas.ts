/**
 * Schemas for the Azure Batch Synthesis API compatible service.
 *
 * Field names, shapes, and default values mirror the Azure Speech service
 * "Text to Speech Batch Synthesis API" (api-version 2024-04-01) so that
 * clients written against the Azure API work against this service unchanged.
 */

export type InputKind = "PlainText" | "SSML";

/** A single text or SSML input. */
export interface BatchSynthesisInput {
  content: string;
  description?: string;
  id?: string;
}

/** Text-to-speech configuration for plain text input. */
export interface BatchSynthesisConfig {
  voice: string;
  style?: string;
  rate?: string;
  pitch?: string;
  volume?: string;
  backgroundAudio?: unknown;
  [key: string]: unknown;
}

/** Detailed properties of a batch synthesis task. */
export interface BatchSynthesisProperties {
  timeToLiveInHours: number;
  outputFormat: string;
  concatenateResult: boolean;
  decompressOutputFiles: boolean;
  wordBoundaryEnabled: boolean;
  sentenceBoundaryEnabled: boolean;
  destinationContainerUrl?: string;
  destinationPath?: string;
  // Read-only outputs; populated on completion.
  sizeInBytes?: number;
  succeededAudioCount?: number;
  failedAudioCount?: number;
  durationInMilliseconds?: number;
  billingDetails?: { neuralCharacters: number };
  error?: { code: string; message: string };
}

/** Request body for creating a batch synthesis job. */
export interface BatchSynthesisRequest {
  inputKind: InputKind;
  inputs: BatchSynthesisInput[];
  synthesisConfig?: BatchSynthesisConfig;
  customVoices?: Record<string, string>;
  description?: string;
  properties?: Partial<BatchSynthesisProperties>;
}

/** The internal job record (persisted subset + in-memory extras). */
export interface JobRecord {
  id: string;
  status: string;
  createdDateTime: string;
  lastActionDateTime: string;
  inputKind: InputKind;
  customVoices: Record<string, string>;
  properties: BatchSynthesisProperties;
  description?: string;
  synthesisConfig?: BatchSynthesisConfig;
  // In-memory only (not persisted):
  _inputs?: BatchSynthesisInput[];
  _properties?: BatchSynthesisProperties;
  _voice?: string;
  // Populated when the job finishes:
  outputs?: { result: string; summary?: string };
}

/**
 * Parse and validate a batch synthesis request body.
 *
 * @throws Error with an Azure-style message when invalid.
 */
export function parseBatchSynthesisRequest(
  body: unknown,
): BatchSynthesisRequest {
  if (typeof body !== "object" || body === null) {
    throw new BadRequest("The request body is invalid.");
  }
  const req = body as Record<string, unknown>;
  if (req.inputKind !== "PlainText" && req.inputKind !== "SSML") {
    throw new BadRequest("The inputKind is invalid.");
  }
  if (!Array.isArray(req.inputs) || req.inputs.length === 0) {
    throw new BadRequest("The inputs is required.");
  }
  for (const input of req.inputs as unknown[]) {
    if (typeof input !== "object" || input === null) {
      throw new BadRequest("The inputs is invalid.");
    }
    if (typeof (input as { content?: unknown }).content !== "string") {
      throw new BadRequest("The inputs.content is required.");
    }
  }
  return body as BatchSynthesisRequest;
}

/** An Azure-contract error. */
export class BadRequest extends Error {}
