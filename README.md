# edge-tts-ts

A pure TypeScript port of [edge-tts](https://pypi.org/project/edge-tts/) (the
Microsoft Edge online text-to-speech client) and
[edge-tts-api](https://github.com/sloth-os/edge-tts-api) (an Azure
Speech-compatible TTS service wrapping it).

Two layers, both usable from other projects directly:

- **`edge-tts-api`** (this package, root export) — the TTS client library:
  `Communicate`, `listVoices`, `VoicesManager`, `SubMaker` (SRT subtitles),
  DRM token generation. Zero runtime dependencies beyond `ws`.
- **`edge-tts-api/server`** — an Azure Speech-compatible HTTP + websocket
  service: REST TTS, voices/list, the official Speech SDK websocket
  protocol, and the legacy batch synthesis API.

## Install

```bash
npm install edge-tts-api
```

Requires Node.js 20.15+ (uses `node:test`, `fetch`, `crypto`).

## Library usage

```ts
import { Communicate, listVoices, SubMaker } from "edge-tts-api";
import { writeFile } from "node:fs/promises";

// List voices (300+).
const voices = await listVoices();
console.log(voices[0].ShortName); // e.g. "en-US-JennyNeural"

// Synthesize speech (streams chunks).
const tts = new Communicate("The rainbow has seven colors.", "en-US-JennyNeural");
const audioChunks: Buffer[] = [];
const submaker = new SubMaker();
for await (const chunk of tts.stream()) {
  if (chunk.type === "audio") {
    audioChunks.push(Buffer.from(chunk.data));
  } else {
    // WordBoundary / SentenceBoundary chunks (100-ns tick offsets)
    submaker.feed(chunk);
  }
}
await writeFile("output.mp3", Buffer.concat(audioChunks));
console.log(submaker.getSrt()); // SRT subtitles

// Or simply:
await new Communicate("Hello world", "en-US-JennyNeural").save("hello.mp3", "hello.json");
```

### Communicate options

```ts
new Communicate(text, voice, {
  rate: "+10%",       // default "+0%"
  volume: "+0%",
  pitch: "+2Hz",      // default "+0Hz"
  boundary: "WordBoundary", // or "SentenceBoundary" (default)
});
```

## Server usage

```bash
# CLI (installed as a bin)
edge-tts-server --host 0.0.0.0 --port 8000

# or programmatically
npx edge-tts-server
```

```ts
import { AzureCompatibleTtsServer } from "edge-tts-api/server";

const server = new AzureCompatibleTtsServer({
  host: "127.0.0.1",
  port: 8000,
  concurrency: 4,         // parallel synthesis workers
  outputDir: "./output",  // job store + result ZIPs
});
await server.start();
```

### Endpoints

- `GET /health` — liveness probe.
- `GET /cognitiveservices/voices/list` — Azure voices/list JSON shape.
- `POST /cognitiveservices/v1` — the classic REST TTS contract: SSML in
  (Content-Type `application/ssml+xml`), audio out
  (`X-Microsoft-OutputFormat` header selects the format).
- `ws://host/tts/cognitiveservices/websocket/v1` (and
  `ws://host/cognitiveservices/websocket/v1`) — the official Speech SDK
  synthesis protocol, so `azure-cognitiveservices-speech` SDK clients work
  against this service unmodified.
- `PUT/GET/DELETE /texttospeech/batchsyntheses/{id}?api-version=2024-04-01`
  — the legacy Azure batch synthesis API (result ZIP + summary.json).

### Configuration

| Env var | Default | Meaning |
| --- | --- | --- |
| `EDGE_TTS_API_HOST` | `127.0.0.1` | Bind host |
| `EDGE_TTS_API_PORT` | `8000` | Bind port |
| `EDGE_TTS_API_CONCURRENCY` | `4` | Parallel synthesis workers |
| `EDGE_TTS_API_OUTPUT_DIR` | `./output` | Job store + result ZIPs |

### Output formats

edge-tts synthesizes `audio-24khz-48kbitrate-mono-mp3` natively; the service
transcodes to the requested Azure format (no ffmpeg needed):

- `riff-{8,16,22,24,44,48}khz-16bit-mono-pcm` (`.wav`)
- `raw-{...}khz-16bit-mono-pcm` (`.pcm`)
- `audio-{16,24,48}khz-{32..192}kbitrate-mono-mp3` (`.mp3`)

Over the SDK websocket the Speech SDK requests Riff formats as the matching
raw format and prepends the RIFF header itself; formats needing codecs the
service does not carry (opus/webm/silk/g722/amr) fall back to the closest
playable PCM rate.

## Errors

Errors use the Azure contract:

```json
{"error": {"code": "BadRequest", "message": "The inputs is required."}}
```

## Differences from Azure

- No authentication is required (set a reverse proxy with a key check if you
  expose it publicly).
- `destinationContainerUrl` is accepted but ignored — results are served from
  this service at `outputs.result` instead of Azure Blob Storage.
- `billingDetails.neuralCharacters` counts input characters (no billing happens).
- Synthesis runs through Microsoft Edge's free read-aloud endpoint, so it is
  subject to that service's limits and availability. Some networks (e.g.
  datacenters) are blocked by Microsoft with HTTP 403.

## Development

```bash
npm install
npm run build
npm test          # unit + server tests (live voice list)
npm run example   # synthesize a sample (requires non-blocked network)
```

## License

GPL-3.0 (matching the upstream edge-tts / edge-tts-api projects).
