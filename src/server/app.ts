/**
 * Azure Speech-compatible TTS service backed by edge-tts.
 *
 * Two API surfaces are exposed:
 *
 * 1. The REST **text-to-speech API** (what the official Speech SDKs call
 *    "the REST API"): POST an SSML document, receive audio bytes, plus the
 *    voices/list route.
 * 2. The **SDK websocket protocol** at `/tts/cognitiveservices/websocket/v1`
 *    — the same protocol the official `azure-cognitiveservices-speech`
 *    SpeechSynthesizer speaks, so the SDK works against this service with
 *    `SpeechConfig(endpoint="ws://host:port/tts/cognitiveservices/websocket/v1")`
 *    (or `SpeechConfig(host="ws://host:port", ...)`).
 *
 * The earlier Azure Batch Synthesis API surface (PUT/GET/DELETE
 * /texttospeech/batchsyntheses) is retained for compatibility.
 */

import http from "node:http";
import { randomUUID } from "node:crypto";
import { deflateRawSync, crc32 } from "node:zlib";
import fs from "node:fs";
import path from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import * as audio from "./audio.js";
import * as config from "./config.js";
import * as resultsMod from "./results.js";
import * as sdkSynth from "./sdkSynth.js";
import * as storeMod from "./store.js";
import * as synth from "./synth.js";
import {
  parseBatchSynthesisRequest,
  type BatchSynthesisProperties,
  type BatchSynthesisRequest,
  type JobRecord,
} from "./schemas.js";

const SYNTHESIS_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,62}[a-zA-Z0-9]$/;

export class AzureCompatibleTtsServer {
  readonly store: storeMod.JobStore;
  readonly server: http.Server;
  #wss = new WebSocketServer({ noServer: true });

  constructor(options: Partial<config.ServerConfig> = {}) {
    config.loadConfig(options);
    this.store = new storeMod.JobStore(config.values.outputDir);
    this.server = http.createServer((req, res) => {
      void this.handle(req, res).catch((err: unknown) => {
        this.azureError(res, 500, "InternalServerError", String(err));
      });
    });
    this.server.on("upgrade", (req, socket, head) => {
      this.handleUpgrade(req, socket, head);
    });
  }

  async start(): Promise<void> {
    fs.mkdirSync(config.values.outputDir, { recursive: true });
    fs.mkdirSync(config.values.tmpDir, { recursive: true });
    this.store.load();
    await new Promise<void>((resolve) => {
      this.server.listen(config.values.port, config.values.host, resolve);
    });
    console.info(
      `edge-tts-api listening on http://${config.values.host}:${config.values.port}`,
    );
  }

  async stop(): Promise<void> {
    this.#wss.close();
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
    });
  }

  private handleUpgrade(
    req: http.IncomingMessage,
    socket: import("node:stream").Duplex,
    head: Buffer,
  ): void {
    const url = new URL(req.url ?? "/", "http://localhost");
    const pathName = url.pathname;
    if (
      pathName !== "/tts/cognitiveservices/websocket/v1" &&
      pathName !== "/cognitiveservices/websocket/v1"
    ) {
      socket.destroy();
      return;
    }
    this.#wss.handleUpgrade(req, socket, head, (ws: WebSocket) => {
      void sdkSynth.handleSdkWebsocket(ws);
    });
  }

  private azureError(
    res: http.ServerResponse,
    status: number,
    code: string,
    message: string,
  ): void {
    if (res.headersSent) {
      res.end();
      return;
    }
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { code, message } }));
  }

  private baseUrl(req: http.IncomingMessage): string {
    if (config.values.baseUrl) {
      return config.values.baseUrl.replace(/\/$/, "");
    }
    const host = req.headers.host ?? `${config.values.host}:${config.values.port}`;
    return `http://${host}`;
  }

  private resultUrl(req: http.IncomingMessage, jobId: string): string {
    return (
      `${this.baseUrl(req)}/texttospeech/batchsyntheses/${jobId}` +
      "/files/results.zip"
    );
  }

  private summaryUrl(req: http.IncomingMessage, record: JobRecord): string | null {
    if (record.properties.decompressOutputFiles) {
      return (
        `${this.baseUrl(req)}/texttospeech/batchsyntheses/${record.id}` +
        "/files/summary.json"
      );
    }
    return null;
  }

  /** Serialize an internal job record into the Azure response shape. */
  apiModel(
    record: JobRecord,
    req: http.IncomingMessage,
  ): Record<string, unknown> {
    const response: Record<string, unknown> = {
      id: record.id,
      status: record.status,
      createdDateTime: record.createdDateTime,
      lastActionDateTime: record.lastActionDateTime,
      inputKind: record.inputKind,
      customVoices: record.customVoices || {},
      properties: record.properties,
    };
    if (record.description != null) {
      response.description = record.description;
    }
    if (record.synthesisConfig != null) {
      response.synthesisConfig = record.synthesisConfig;
    }
    if (record.status === storeMod.STATUS_SUCCEEDED) {
      const outputs: Record<string, string> = {
        result: this.resultUrl(req, record.id),
      };
      const summary = this.summaryUrl(req, record);
      if (summary != null) {
        outputs.summary = summary;
      }
      response.outputs = outputs;
    }
    return response;
  }

  private async handle(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    const pathName = url.pathname;
    const method = req.method ?? "GET";

    if (method === "GET" && pathName === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }

    // Azure text-to-speech REST API (api-version-less, like the real service).
    if (
      method === "GET" &&
      (pathName === "/tts/cognitiveservices/voices/list" ||
        pathName === "/cognitiveservices/voices/list")
    ) {
      return this.listVoicesRest(res);
    }

    if (method === "POST" && pathName === "/cognitiveservices/v1") {
      return this.textToSpeechRest(req, res);
    }

    const filesMatch =
      /^\/texttospeech\/batchsyntheses\/([^/]+)\/files\/([^/]+)$/.exec(pathName);
    if (filesMatch != null) {
      return this.handleResultFile(
        req,
        res,
        url,
        filesMatch[1]!,
        filesMatch[2]!,
      );
    }

    const batchMatch =
      /^\/texttospeech\/batchsyntheses(?:\/([^/]+))?$/.exec(pathName);
    if (batchMatch != null) {
      return this.handleBatch(req, res, url, batchMatch[1] ?? null);
    }

    this.azureError(res, 404, "NotFound", "Not found.");
  }

  private async listVoicesRest(res: http.ServerResponse): Promise<void> {
    try {
      const voices = await synth.gatherVoices();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(this.azureVoices(voices)));
    } catch (exc) {
      this.azureError(
        res,
        502,
        "ServiceUnavailable",
        `Failed to fetch the voice list: ${exc}`,
      );
    }
  }

  private azureVoices(
    edgeVoices: Record<string, any>[],
  ): Record<string, any>[] {
    /** Map the edge-tts voice list onto the Azure voices/list shape. */
    const out: Record<string, any>[] = [];
    for (const voice of edgeVoices) {
      const friendly = voice.FriendlyName ?? "";
      const display =
        friendly.split(" Online")[0]?.replace("Microsoft ", "") ||
        voice.ShortName ||
        "";
      const entry: Record<string, any> = {
        Name: voice.Name ?? "",
        DisplayName: display,
        LocalName: display,
        ShortName: voice.ShortName ?? "",
        Gender: voice.Gender ?? "Unknown",
        Locale: voice.Locale ?? "",
        LocaleName: voice.LocaleName ?? "",
        SampleRateHertz: "24000",
        VoiceType: "Neural",
        Status: voice.Status ?? "GA",
        WordsPerMinute: "150",
      };
      // Optional detail fields when edge-tts exposes them.
      const voiceTag = voice.VoiceTag ?? {};
      const contentCategories = voiceTag.ContentCategories ?? [];
      if (contentCategories.length > 0) {
        entry.StyleList = [];
        entry.VoiceTag = {
          ContentCategories: contentCategories,
          VoicePersonalities: voiceTag.VoicePersonalities ?? [],
        };
      }
      out.push(entry);
    }
    return out;
  }

  private async textToSpeechRest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    /** The classic REST text-to-speech endpoint: SSML in, audio out. */
    const contentType = req.headers["content-type"] ?? "";
    if (contentType && !contentType.includes("ssml+xml")) {
      this.azureError(
        res,
        415,
        "UnsupportedMediaType",
        `The Content-Type must be application/ssml+xml. Received: '${contentType}'.`,
      );
      return;
    }
    const outputFormat = req.headers["x-microsoft-outputformat"] as
      | string
      | undefined;
    if (outputFormat === undefined || outputFormat === "") {
      this.azureError(
        res,
        400,
        "BadRequest",
        "The X-Microsoft-OutputFormat header is required.",
      );
      return;
    }
    if (!audio.isSupported(outputFormat)) {
      this.azureError(
        res,
        400,
        "BadRequest",
        `The output format '${outputFormat}' is invalid or unsupported.`,
      );
      return;
    }
    const ssml = (await readBody(req)).toString("utf-8");
    if (!ssml.trim()) {
      this.azureError(
        res,
        400,
        "BadRequest",
        "The request body must contain SSML.",
      );
      return;
    }

    const voice = synth.extractVoiceFromSsml(ssml);
    try {
      const result = await synth.synthesizeOne(ssml, {
        inputKind: "SSML",
        voice: voice ?? "",
      });
      const encoded = await audio.transcode(result.mp3, outputFormat);
      let media = "audio/mpeg";
      if (outputFormat.startsWith("riff-")) {
        media = "audio/wav";
      } else if (outputFormat.startsWith("raw-")) {
        media = "application/octet-stream";
      }
      res.writeHead(200, {
        "Content-Type": media,
        "Content-Length": encoded.length,
      });
      res.end(encoded);
    } catch (exc) {
      if (exc instanceof synth.SynthesisError) {
        this.azureError(res, 400, exc.code, exc.message);
      } else {
        this.azureError(res, 500, "InternalServerError", String(exc));
      }
    }
  }

  private checkApiVersion(res: http.ServerResponse, url: URL): boolean {
    const apiVersion = url.searchParams.get("api-version") ?? "";
    if (!config.SUPPORTED_API_VERSIONS.includes(apiVersion as any)) {
      this.azureError(
        res,
        400,
        "BadRequest",
        `The api-version '${apiVersion}' is invalid. Supported versions: ${config.SUPPORTED_API_VERSIONS.join(", ")}.`,
      );
      return false;
    }
    return true;
  }

  private async handleBatch(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
    synthesisId: string | null,
  ): Promise<void> {
    if (!this.checkApiVersion(res, url)) {
      return;
    }
    const method = req.method ?? "GET";

    if (synthesisId != null && !SYNTHESIS_ID_RE.test(synthesisId)) {
      this.azureError(
        res,
        400,
        "BadRequest",
        "The id is invalid. It must be 3-64 characters long, contain " +
          "only numbers, letters, hyphens, underscores, and dots, and " +
          "start and end with a letter or number.",
      );
      return;
    }

    if (method === "PUT" && synthesisId != null) {
      return this.createBatchSynthesis(req, res, synthesisId);
    }
    if (method === "GET" && synthesisId != null) {
      return this.getBatchSynthesis(req, res, synthesisId);
    }
    if (method === "DELETE" && synthesisId != null) {
      return this.deleteBatchSynthesis(res, synthesisId);
    }
    if (method === "GET" && synthesisId == null) {
      return this.listBatchSyntheses(req, res, url);
    }
    res.writeHead(405);
    res.end();
  }

  private async createBatchSynthesis(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    synthesisId: string,
  ): Promise<void> {
    const contentLength = Number(req.headers["content-length"] ?? 0);
    if (contentLength > config.MAX_PAYLOAD_BYTES) {
      this.azureError(
        res,
        413,
        "BadRequest",
        "The request payload is too large. The maximum JSON payload size is 2 megabytes.",
      );
      return;
    }

    let body: BatchSynthesisRequest;
    try {
      body = parseBatchSynthesisRequest(
        JSON.parse((await readBody(req)).toString("utf-8")),
      );
    } catch (exc) {
      this.azureError(
        res,
        400,
        "BadRequest",
        `The request body is invalid. ${exc instanceof Error ? exc.message : ""}`.trim(),
      );
      return;
    }

    if (body.inputs.length > config.MAX_INPUTS) {
      this.azureError(
        res,
        400,
        "BadRequest",
        "The number of requested text inputs exceeded the limit of 10,000.",
      );
      return;
    }

    let voice: string | null = null;
    if (body.inputKind === "PlainText") {
      if (body.synthesisConfig == null || !body.synthesisConfig.voice) {
        this.azureError(
          res,
          400,
          "BadRequest",
          "The synthesisConfig voice property is required for PlainText input.",
        );
        return;
      }
      voice = body.synthesisConfig.voice;
    } else if (body.inputKind === "SSML" && body.synthesisConfig != null) {
      voice = body.synthesisConfig.voice ?? null;
    }

    const outputFormat =
      body.properties?.outputFormat ?? config.DEFAULT_OUTPUT_FORMAT;
    if (outputFormat && !audio.isSupported(outputFormat)) {
      this.azureError(
        res,
        400,
        "BadRequest",
        `The outputFormat '${outputFormat}' is unsupported or invalid. Provide a valid format value, or leave outputFormat empty to use the default setting.`,
      );
      return;
    }

    const existing = this.store.get(synthesisId);
    if (existing != null) {
      if (!storeMod.TERMINAL_STATUSES.includes(existing.status)) {
        this.azureError(
          res,
          409,
          "Conflict",
          `A batch synthesis job with id '${synthesisId}' already exists and is not finished.`,
        );
        return;
      }
      this.store.delete(synthesisId);
    }

    const now = storeMod.utcNowIso();
    const properties: BatchSynthesisProperties = {
      timeToLiveInHours: body.properties?.timeToLiveInHours ?? 744,
      outputFormat,
      concatenateResult: body.properties?.concatenateResult ?? false,
      decompressOutputFiles: body.properties?.decompressOutputFiles ?? false,
      wordBoundaryEnabled: body.properties?.wordBoundaryEnabled ?? false,
      sentenceBoundaryEnabled: body.properties?.sentenceBoundaryEnabled ?? false,
    };
    const record: JobRecord = {
      id: synthesisId,
      status: storeMod.STATUS_NOT_STARTED,
      createdDateTime: now,
      lastActionDateTime: now,
      inputKind: body.inputKind,
      customVoices: body.customVoices ?? {},
      properties,
      description: body.description,
      synthesisConfig: body.synthesisConfig,
      _inputs: body.inputs,
      _voice: voice ?? undefined,
    };

    this.store.create(record);

    // Fire-and-forget background synthesis.
    void this.runJob(record.id).catch((err: unknown) => {
      this.store.update(record.id, {
        status: storeMod.STATUS_FAILED,
        lastActionDateTime: storeMod.utcNowIso(),
      });
      console.error(`job ${record.id} failed:`, err);
    });

    res.writeHead(201, {
      "Content-Type": "application/json",
      "Operation-Location": this.resultUrl(req, synthesisId),
    });
    res.end(JSON.stringify(this.apiModel(record, req)));
  }

  private getBatchSynthesis(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    synthesisId: string,
  ): void {
    const record = this.store.get(synthesisId);
    if (record == null) {
      this.azureError(res, 404, "NotFound", "The specified entity cannot be found.");
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(this.apiModel(record, req)));
  }

  private deleteBatchSynthesis(
    res: http.ServerResponse,
    synthesisId: string,
  ): void {
    if (this.store.get(synthesisId) == null) {
      this.azureError(res, 404, "NotFound", "The specified entity cannot be found.");
      return;
    }
    this.store.delete(synthesisId);
    res.writeHead(204);
    res.end();
  }

  private listBatchSyntheses(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
  ): void {
    const skip = Math.max(0, Number(url.searchParams.get("skip") ?? 0));
    const maxpagesize = Math.min(
      100,
      Math.max(1, Number(url.searchParams.get("maxpagesize") ?? 100)),
    );
    const jobs = this.store
      .allJobs()
      .sort((a, b) => b.createdDateTime.localeCompare(a.createdDateTime));
    const page = jobs.slice(skip, skip + maxpagesize);
    const body: Record<string, unknown> = {
      value: page.map((record) => this.apiModel(record, req)),
    };
    if (skip + maxpagesize < jobs.length) {
      body.nextLink =
        `${this.baseUrl(req)}/texttospeech/batchsyntheses` +
        `?skip=${skip + maxpagesize}&maxpagesize=${maxpagesize}` +
        `&api-version=${url.searchParams.get("api-version") ?? ""}`;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  }

  private async handleResultFile(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
    synthesisId: string,
    fileName: string,
  ): Promise<void> {
    if (!this.checkApiVersion(res, url)) {
      return;
    }
    const record = this.store.get(synthesisId);
    if (record == null) {
      this.azureError(res, 404, "NotFound", "The specified entity cannot be found.");
      return;
    }
    if (record.status !== storeMod.STATUS_SUCCEEDED) {
      this.azureError(res, 404, "NotFound", "The synthesis job has not succeeded.");
      return;
    }
    if (fileName !== "results.zip" && fileName !== "summary.json") {
      this.azureError(res, 404, "NotFound", "The specified file cannot be found.");
      return;
    }
    const filePath = path.join(this.store.jobDir(synthesisId), fileName);
    if (!fs.existsSync(filePath)) {
      this.azureError(res, 404, "NotFound", "The specified file cannot be found.");
      return;
    }
    const mediaType =
      fileName === "results.zip" ? "application/zip" : "application/json";
    const data = fs.readFileSync(filePath);
    res.writeHead(200, {
      "Content-Type": mediaType,
      "Content-Length": data.length,
    });
    res.end(data);
  }

  /**
   * Synthesize all inputs of a job, then assemble the results ZIP.
   */
  async runJob(jobId: string): Promise<void> {
    const record = this.store.get(jobId);
    if (record == null) {
      return;
    }
    const inputs = record._inputs ?? [];
    const props = record.properties;
    const outputFormat = props.outputFormat;
    const contents = inputs.map((item) => item.content);

    const prosody = synth.prosodyFromConfig(record.synthesisConfig ?? null);

    this.store.update(jobId, {
      status: storeMod.STATUS_RUNNING,
      lastActionDateTime: storeMod.utcNowIso(),
    });

    // index -> artifacts of a succeeded input
    const artifacts = new Map<number, SynthesisArtifact>();
    const failures = new Map<number, { code: string; message: string }>();

    const concurrency = Math.max(1, config.values.concurrency);
    let cursor = 0;
    const workers = Array.from(
      { length: Math.min(concurrency, Math.max(1, contents.length)) },
      async () => {
        while (true) {
          const index = cursor++;
          if (index >= contents.length) break;
          try {
            const result = await synth.synthesizeOne(contents[index]!, {
              inputKind: record.inputKind,
              voice: record._voice ?? "",
              prosody,
              wordBoundary: props.wordBoundaryEnabled,
              sentenceBoundary: props.sentenceBoundaryEnabled,
            });
            const encoded = await audio.transcode(result.mp3, outputFormat);
            const [durationMs] = await audio.probe(result.mp3);
            artifacts.set(index, {
              audio: encoded,
              sizeInBytes: encoded.length,
              durationInMilliseconds: durationMs,
              word: result.wordJson.length > 0 ? JSON.stringify(result.wordJson, null, 2) : "",
              sentence:
                result.sentenceJson.length > 0
                  ? JSON.stringify(result.sentenceJson, null, 2)
                  : "",
            });
          } catch (exc) {
            if (exc instanceof synth.SynthesisError) {
              failures.set(index, exc.toDict());
            } else {
              failures.set(index, {
                code: "InternalServerError",
                message: `Synthesis failed: ${exc}`,
              });
            }
          }
        }
      },
    );
    await Promise.all(workers);

    const succeededIndices = [...artifacts.keys()].sort((a, b) => a - b);
    const succeeded = succeededIndices.length;
    const failed = failures.size;
    let totalSize = 0;
    let totalDurationMs = 0;
    for (const i of succeededIndices) {
      const a = artifacts.get(i)!;
      totalSize += a.sizeInBytes;
      totalDurationMs += a.durationInMilliseconds;
    }

    let audioFiles: Buffer[];
    let wordFiles: string[];
    let sentenceFiles: string[];
    if (props.concatenateResult && succeeded > 0) {
      const artifactList = succeededIndices.map((i) => artifacts.get(i)!);
      audioFiles = [await concatEncoded(artifactList.map((a) => a.audio), outputFormat)];
      wordFiles = [mergeBoundaryJson(artifactList.map((a) => a.word))];
      sentenceFiles = [mergeBoundaryJson(artifactList.map((a) => a.sentence))];
      totalSize = audioFiles[0]!.length;
    } else {
      audioFiles = succeededIndices.map((i) => artifacts.get(i)!.audio);
      wordFiles = succeededIndices.map((i) => artifacts.get(i)!.word);
      sentenceFiles = succeededIndices.map((i) => artifacts.get(i)!.sentence);
    }

    const perInput = contents.map((_, index) => {
      const artifact = artifacts.get(index);
      if (artifact != null) {
        return {
          index,
          status: storeMod.STATUS_SUCCEEDED,
          sizeInBytes: artifact.sizeInBytes,
          durationInMilliseconds: artifact.durationInMilliseconds,
        };
      }
      return {
        index,
        status: storeMod.STATUS_FAILED,
        error: failures.get(index),
      };
    });

    // Azure marks the job failed when any input fails.
    const status =
      failed === 0 ? storeMod.STATUS_SUCCEEDED : storeMod.STATUS_FAILED;
    const internalId = storeMod.newInternalId();

    const summary = resultsMod.buildSummary({
      jobId,
      internalId,
      status,
      inputContents: contents,
      results: perInput.map((entry) => ({
        status: entry.status,
        sizeInBytes: entry.sizeInBytes,
        durationInMilliseconds: entry.durationInMilliseconds,
        error: entry.error,
      })),
      concatenateResult: props.concatenateResult,
      extension: audio.defaultExtension(outputFormat),
    });

    const zipBytes = zipFromEntries(
      resultsMod.buildZipEntries({
        outputFormat,
        concatenateResult: props.concatenateResult,
        audioFiles,
        wordFiles,
        sentenceFiles,
        summary,
        debugInfo: perInput,
        syntheses: perInput.map((entry) => ({
          id: randomUUID(),
          status: entry.status,
          ...(entry.status === storeMod.STATUS_FAILED
            ? { error: entry.error }
            : {}),
        })),
      }),
    );

    const jobDir = this.store.jobDir(jobId);
    fs.mkdirSync(jobDir, { recursive: true });
    fs.writeFileSync(path.join(jobDir, "results.zip"), zipBytes);
    fs.writeFileSync(
      path.join(jobDir, "summary.json"),
      JSON.stringify(summary, null, 2),
    );

    const newProperties: BatchSynthesisProperties = {
      ...props,
      sizeInBytes: totalSize,
      succeededAudioCount: succeeded,
      failedAudioCount: failed,
      durationInMilliseconds: totalDurationMs,
      billingDetails: {
        neuralCharacters: contents.reduce((sum, c) => sum + c.length, 0),
      },
    };
    if (failures.size > 0) {
      newProperties.error = failures.get(Math.min(...failures.keys()));
    }

    this.store.update(jobId, {
      status,
      lastActionDateTime: storeMod.utcNowIso(),
      properties: newProperties,
    });
  }
}

interface SynthesisArtifact {
  audio: Buffer;
  sizeInBytes: number;
  durationInMilliseconds: number;
  word: string;
  sentence: string;
}

/**
 * Concatenate already-encoded audio chunks into one buffer.
 *
 * Chunks are decoded to PCM, joined sample-accurately, and re-encoded in
 * the target format (works uniformly for WAV, raw PCM, and MP3).
 */
async function concatEncoded(chunks: Buffer[], outputFormat: string): Promise<Buffer> {
  if (chunks.length === 1) {
    return chunks[0]!;
  }
  const decoded = await Promise.all(chunks.map((chunk) => audio.decodeToPcm(chunk)));
  const rate = decoded[0]![1];
  const total = decoded.reduce((sum, [samples]) => sum + samples.length, 0);
  const joined = new Float32Array(total);
  let offset = 0;
  for (const [samples] of decoded) {
    joined.set(samples, offset);
    offset += samples.length;
  }
  return audio.transcodeMp3FromPcm(joined, rate, outputFormat);
}

/**
 * Merge per-input boundary JSON arrays into one concatenated text.
 */
function mergeBoundaryJson(jsonTexts: string[]): string {
  if (!jsonTexts.some((t) => t)) {
    return "";
  }
  const merged: unknown[] = [];
  for (const text of jsonTexts) {
    if (text) {
      merged.push(...(JSON.parse(text) as unknown[]));
    }
  }
  return merged.length > 0 ? JSON.stringify(merged, null, 2) : "";
}

/** Minimal ZIP writer (deflate entries + central directory). */
function zipFromEntries(
  entries: Array<{ name: string; data: Buffer | string }>,
): Buffer {
  const chunks: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const data = Buffer.isBuffer(entry.data)
      ? entry.data
      : Buffer.from(entry.data, "utf-8");
    const name = Buffer.from(entry.name, "utf-8");
    const compressed = deflateRawSync(data);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); // local file header signature
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0, 6); // flags
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt32LE(crc >>> 0, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    chunks.push(local, name, compressed);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(crc >>> 0, 16);
    cd.writeUInt32LE(compressed.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, name);

    offset += local.length + name.length + compressed.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, centralBuf, end]);
}

async function readBody(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}
